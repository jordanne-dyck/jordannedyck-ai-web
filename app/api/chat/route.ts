import { openai } from '@ai-sdk/openai';
import { createUIMessageStream, createUIMessageStreamResponse, streamText, toUIMessageStream } from 'ai';
import { NextRequest, NextResponse } from 'next/server';
import { getClientIp, hashIp } from '@/lib/ip';
import { getOrCreateSessionId } from '@/lib/session';
import { checkRateLimit, type RateLimitResult } from '@/lib/rate-limit';
import { logChatEvent, type ChatEvent } from '@/lib/logging';
import { estimateCostUsd } from '@/lib/cost';
import { isMonitorRequest, smokeRun } from '@/lib/monitor';
import {
  parseChatInput, parseSource, parseClientId, parseTimelineShown, parseStoryShown, parseProjectSlug, MAX_USER_MESSAGE_CHARS,
  type ChatMessage,
} from '@/lib/chat-input';
import { buildSystemPrompt } from '@/lib/system-prompt';
import { backendUrl } from '@/lib/backend';
import { freeLabels, paidLabels, redactPii } from '@/lib/classify';
import { pickProject, predictProject } from '@/lib/projects';
import {
  asksForOverview, asksForTimeline, FIXED_LEAD, isTimelineReplay, TIMELINE_REPLAY, timelineFor, withoutTimelineMarker,
} from '@/lib/timeline';
import { asksForBuildStory, storyFromCard, storyLead, STORY_REPLAY, withoutStoryMarker } from '@/lib/build-story';
import { gateSentence } from '@/lib/release-gate';
import { asksForInstructions, FIXED_REFUSAL } from '@/lib/prompt-request';
import { PROMPT_VERSION } from '@/lib/prompt-version';
import { buildSources, citationLabels, parseCitations, stripCitationsTransform } from '@/lib/citations';
import { rewriteQuery, REWRITE_MODEL } from '@/lib/query-rewrite';
import { withCiteReminder } from '@/lib/cite-reminder';
import { keepSignedTurns, signTurn } from '@/lib/turn-signature';
import { fileCount, type TraceData } from '@/lib/trace';
import type { ChatUIMessage, RetrievalData } from '@/lib/chat-message';
import { engineEvents, fetchEngine, type EngineDone, type EngineMeta } from '@/lib/answer-engine';

const MODEL = 'gpt-4o';

// The build story's lead, with the latest release's gate result fixed in at
// build time (next.config.ts, lib/release-gate.ts).
const STORY_LEAD_WITH_GATE = storyLead(gateSentence(process.env.RELEASE_GATE));

// A hung backend or model ends in the error state, not an endless loader.
// An answer is at most 1000 tokens, which gpt-4o streams well inside a minute.
const SEARCH_TIMEOUT_MS = 10_000;
const ANSWER_TIMEOUT = { firstChunkMs: 20_000, totalMs: 60_000 };

// The SDK's own timeout.firstChunkMs never fires with openai.chat: the
// provider's doStream waits for the first output chunk before the SDK arms
// that timer (ai 7.0.154, @ai-sdk/openai 4.0.103; tested 2026-11-01). This
// one starts with the call, so it also covers a connection or response that
// never starts. Cleared by the first text, or when the call ends.
function firstChunkDeadline(ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`First chunk timeout of ${ms}ms exceeded`, 'TimeoutError')),
    ms,
  );
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

// The event fields that stay empty whenever no answer was generated.
const NO_RESPONSE = {
  responseText: null,
  promptTokens: null,
  completionTokens: null,
  costUsd: null,
  timeToFirstTokenMs: null,
};

// Sent to the client as a data-retrieval part so the e2e eval runner
// (jordannedyck-ai/run_e2e.py) and the Checkly chat check can see what was
// retrieved. Only written when EMIT_RETRIEVAL is set or the request carries a
// valid x-monitor-token, so production visitors never see knowledge-base
// filenames, chunk ids or text. Since E.2 (2026-11-01) visitors do see the
// titles of the sources an answer cites, and since 2026-11-04 each chunk's
// section heading, through the data-sources part (buildSources in
// lib/citations.ts), and nothing else about the chunks.
type RetrievalAnnotation = RetrievalData;

type SearchResult = {
  content: string;
  similarity: number;
  metadata: { filename?: string; category?: string; chunk_id?: string; title?: string };
};

// Stored with the event. Only indexVersion is sent to the client, as data-index.
type RetrievalMeta = {
  // KB category of the best match: the free topic label (decided 2026-10-14).
  topCategory: string | null;
  // Reported by the backend's /search once it exposes one; null until then.
  indexVersion: string | null;
  // The retrieval method /search reports, e.g. "hybrid-lock3-bm25-rrf60";
  // null from backends that predate it. Hybrid search left index_version
  // unchanged, so this is what traces a ranker change in chat_events.
  ranker: string | null;
};

async function searchExperience(
  query: string,
): Promise<{
  context: string;
  retrieval: RetrievalAnnotation;
  meta: RetrievalMeta;
  // Set when /search failed or timed out. The caller then sends the visitor
  // the error state instead of an answer the model wrote without sources.
  failure?: string;
}> {
  const apiUrl = backendUrl();
  const noMeta: RetrievalMeta = { topCategory: null, indexVersion: null, ranker: null };
  try {
    const response = await fetch(`${apiUrl}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, n_results: 5 }),
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });

    // A non-200 is a failure, not an empty result: Flask error bodies are JSON
    // with no `results`, so without this they logged as 'empty' and the model
    // answered without sources (#13).
    if (!response.ok) {
      console.error('Search error: HTTP', response.status);
      return {
        context: 'Unable to search knowledge base.',
        retrieval: { query, status: 'error', chunks: [] },
        meta: noMeta,
        failure: `search: http_${response.status}`,
      };
    }

    const data: { results?: SearchResult[]; index_version?: string; ranker?: string } =
      await response.json();
    const indexVersion = typeof data.index_version === 'string' ? data.index_version : null;
    const ranker = typeof data.ranker === 'string' ? data.ranker : null;

    if (data.results && data.results.length > 0) {
      // Only id and title: no relevance score, category or file path, which do
      // not help the model and can leak into answers. On the same prompt this
      // layout cited better than the old one (eval 2026-10-21/22). MUST MATCH
      // search_experience() in jordannedyck-ai/run_eval.py, source format "labelled".
      const context = data.results
        .map((r, i) =>
          `### Result ${i + 1}\n` +
          `**Id**: ${r.metadata.chunk_id}\n` +
          `**Title**: ${r.metadata.title}\n\n` +
          `${r.content}\n\n---`
        )
        .join('\n\n');
      const chunks = data.results.map((r) => ({
        chunk_id: r.metadata.chunk_id ?? null,
        filename: r.metadata.filename ?? null,
        title: r.metadata.title ?? null,
        similarity: Math.round(r.similarity * 10000) / 10000,
        content: r.content,
      }));
      const best = data.results.reduce((a, b) => (b.similarity > a.similarity ? b : a));
      return {
        context,
        retrieval: { query, status: 'ok', chunks },
        meta: { topCategory: best.metadata.category ?? null, indexVersion, ranker },
      };
    }

    return {
      context: 'No relevant information found.',
      retrieval: { query, status: 'empty', chunks: [] },
      meta: { ...noMeta, indexVersion, ranker },
    };
  } catch (error) {
    console.error('Search error:', error);
    return {
      context: 'Unable to search knowledge base.',
      retrieval: { query, status: 'error', chunks: [] },
      meta: noMeta,
      failure: `search: ${error instanceof Error ? error.name : 'error'}`,
    };
  }
}

// Every row goes through here: visitors' emails and phone numbers are
// replaced before storage (decided 2026-10-14), and the row is labelled.
function logRedacted(event: ChatEvent): Promise<string | null> {
  const q = redactPii(event.query);
  const r = event.responseText == null ? null : redactPii(event.responseText);
  const pii = q.found || r?.found;
  return logChatEvent({
    ...event,
    query: q.text,
    responseText: r ? r.text : null,
    flags: pii ? { ...event.flags, pii: true } : event.flags,
  });
}

export async function POST(req: NextRequest) {
  const requestStart = Date.now();
  const body = await req.json().catch(() => null);
  const input = parseChatInput(body);
  if (!input.ok && input.status === 400) {
    return NextResponse.json({ error: input.reason }, { status: 400 });
  }

  const ip = getClientIp(req);
  const ipHash = hashIp(ip);
  const { sessionId } = await getOrCreateSessionId();
  const userAgent = req.headers.get('user-agent');
  const isSynthetic = isMonitorRequest(req);
  // A post-release smoke run's tag, spread into every row's flags.
  const smoke = smokeRun(req);
  const smokeFlag = smoke ? { smoke } : {};
  const source = parseSource(body);
  const clientId = parseClientId(body);
  const query = input.lastUserContent;
  // An overview question gets the timeline as its answer, inside Jordanne's
  // fixed lead, every time it is asked, even if already shown this visit
  // (decided 2026-11-04). The model is not called for it.
  const timelineExplicit = asksForTimeline(query);
  const timelineLead = asksForOverview(query);
  const timelineReplay = isTimelineReplay(query, parseTimelineShown(body));
  // A question about how this site was built gets the build story inside
  // Jordanne's fixed lead, or the short replay once it has shown this visit
  // (decided 2026-11-08). So does the ai-resume card's "How did she build it?",
  // from that card only. The model is not called for it.
  const storyCard = storyFromCard(parseProjectSlug(body), query);
  const storyAsked = storyCard || asksForBuildStory(query);
  const storyReplay = storyAsked && parseStoryShown(body);
  // A request to see the bot's own instructions gets a fixed refusal, with no
  // model call (decided 2026-11-05).
  const instructionsAsked = asksForInstructions(query);
  const elapsed = () => Date.now() - requestStart;

  // Shared by the two early exits, which never reach retrieval.
  const rejectedEvent = {
    sessionId, ipHash, userAgent,
    // Stored truncated: a rejected request may be oversize.
    query: query.slice(0, MAX_USER_MESSAGE_CHARS),
    queryLength: query.length,
    model: MODEL,
    turnIndex: input.turnIndex,
    isSynthetic,
    source,
    clientId,
    promptVersion: PROMPT_VERSION,
    ...NO_RESPONSE,
  };

  // Monitor requests skip the rate limit so Checkly never trips it.
  // Fails open: with Postgres down the check throws, and every chat used to
  // return a bare 500. chat_events can't be written then either, and
  // /api/health reports db:false (decided 2026-11-02).
  const uncounted = { allowed: true as const, hourly: null, daily: null };
  const limit = isSynthetic
    ? uncounted
    : await checkRateLimit(ipHash).catch((error) => {
        console.error('Rate limit check failed, allowing request:', error);
        return uncounted;
      });
  if (!limit.allowed) {
    logRedacted({
      ...rejectedEvent,
      latencyMs: elapsed(),
      error: `rate_limited:${limit.reason}`,
      rateLimited: true,
      flags: { ...freeLabels(query, null), ...smokeFlag },
    });
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
  }

  if (!input.ok) {
    logRedacted({
      ...rejectedEvent,
      latencyMs: elapsed(),
      error: 'rejected:oversize',
      rateLimited: false,
      flags: { ...freeLabels(query, null), ...smokeFlag, oversize: true, oversize_reason: input.reason },
    });
    return NextResponse.json(
      { error: 'Message or conversation too long. Please start a new conversation.' },
      { status: 413 },
    );
  }

  // Earlier answers reach the rewrite and the model only if this server signed
  // them for this session; forged or edited ones are dropped here, before
  // anything reads them (lib/turn-signature.ts).
  const { turnIndex } = input;
  const { messages, unsigned } = keepSignedTurns(input.messages, sessionId);

  // ANSWER_ENGINE=python: the backend's /chat answers every turn, including
  // the build story, which it decides and this route words.
  if (process.env.ANSWER_ENGINE === 'python') {
    return answerFromEngine({
      requestStart, query, messages, unsigned, droppedRoles: input.droppedRoles, turnIndex,
      timelineShown: parseTimelineShown(body),
      storyShown: parseStoryShown(body),
      project: parseProjectSlug(body),
      sessionId, ipHash, userAgent, isSynthetic, smokeFlag, source, clientId, limit,
    });
  }

  // Follow-ups are searched on a standalone rewrite; `query` stays the
  // visitor's own words for logging and labels.
  const rewrite = await rewriteQuery(messages);
  const searchStart = Date.now();
  const { context, retrieval, meta, failure } = await searchExperience(rewrite.query);
  const retrievalMs = Date.now() - searchStart;

  // What happened to this question so far, for the page (lib/trace.ts). The
  // counts were taken before this question, so it is added to them.
  const rewritten = rewrite.status === 'ok' && rewrite.query.trim().toLowerCase() !== query.trim().toLowerCase()
    ? rewrite.query
    : null;
  const trace: TraceData = {
    hourly: limit.allowed && limit.hourly !== null ? limit.hourly + 1 : null,
    daily: limit.allowed && limit.daily !== null ? limit.daily + 1 : null,
    chars: query.length,
    rewritten,
    search: retrieval.status,
    passages: retrieval.chunks.length,
    files: fileCount(retrieval.chunks),
    searchMs: retrievalMs,
    answer: 'model',
  };

  const systemPrompt = buildSystemPrompt(context);
  // Only the model sees the reminder; the rewrite, labels and log use `messages`.
  const reminded = withCiteReminder(messages);

  let firstTokenAt: number | null = null;

  const baseEvent = {
    sessionId,
    ipHash,
    userAgent,
    query,
    queryLength: query.length,
    source,
    clientId,
    promptVersion: PROMPT_VERSION,
    indexVersion: meta.indexVersion,
    retrievalMs,
    topicTags: meta.topCategory ? [meta.topCategory] : null,
    model: MODEL,
    turnIndex,
    retrievalStatus: retrieval.status,
    chunkIds: retrieval.chunks
      .map((c) => c.chunk_id)
      .filter((id): id is string => id !== null),
    topSimilarity: retrieval.chunks.length
      ? Math.max(...retrieval.chunks.map((c) => c.similarity))
      : null,
    isSynthetic,
    flags: {
      ...smokeFlag,
      ...(input.droppedRoles.length ? { dropped_roles: input.droppedRoles } : {}),
      ...(unsigned ? { unsigned_assistant_turns: unsigned } : {}),
      // In flags rather than a column, so no schema change. Absent when
      // /search reported none.
      ...(meta.ranker ? { ranker: meta.ranker } : {}),
      // prompt_version hashes the system prompt only, so the reminder is
      // recorded here. Absent on first turns, which never get it.
      ...(reminded.added ? { cite_reminder: true } : {}),
      // Logged so retrieval can be audited. time_to_first_token_ms already
      // includes `ms`; turn_index > 1 picks out the follow-ups.
      query_rewrite: {
        status: rewrite.status,
        ...(rewrite.status === 'skipped'
          ? {}
          : {
              // Redacted like query, which holds the same visitor text.
              query: redactPii(rewrite.query).text,
              ms: rewrite.ms,
              model: REWRITE_MODEL,
              cost_usd: rewrite.costUsd,
            }),
      },
    },
  };

  const logFailure = (err: unknown) =>
    logRedacted({
      ...baseEvent,
      ...NO_RESPONSE,
      flags: { ...baseEvent.flags, ...freeLabels(query, null) },
      latencyMs: elapsed(),
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      rateLimited: false,
    });

  // A fixed answer, with no model call: the refusal for a request to see the
  // instructions (which wins over an overview), or for an overview question
  // the fixed lead and the timeline, or the replay, or for a build question
  // the story's lead and trace. Retrieval still ran, so the
  // row records what an answer would have had; a failed search doesn't matter
  // here. Skipping it would leave retrieval_status null, which drops the row
  // from the dashboard's answered counts. model is null, and
  // flags.fixed_refusal, flags.timeline_lead or flags.story_lead tells these
  // rows apart from generated answers.
  const fixed: {
    id: string;
    answer: string;
    timeline: boolean;
    story?: true;
    flags: Record<string, unknown>;
  } | null = instructionsAsked
    ? { id: 'refusal', answer: FIXED_REFUSAL, timeline: false, flags: { fixed_refusal: true } }
    : timelineLead
      ? {
          id: 'lead',
          answer: timelineReplay ? TIMELINE_REPLAY : FIXED_LEAD,
          timeline: true,
          flags: {
            timeline: timelineExplicit ? 'explicit' : 'overview',
            timeline_lead: timelineReplay ? 'replay' : 'fixed',
          },
        }
      : storyAsked
        ? {
            id: 'story',
            answer: storyReplay ? STORY_REPLAY : STORY_LEAD_WITH_GATE,
            timeline: false,
            story: true,
            flags: {
              story: storyCard ? 'card' : 'asked',
              story_lead: storyReplay ? 'replay' : 'fixed',
            },
          }
        : null;
  if (fixed) {
    const { answer } = fixed;
    const text = withoutStoryMarker(withoutTimelineMarker(answer));
    return createUIMessageStreamResponse({
      stream: createUIMessageStream<ChatUIMessage>({
        execute: async ({ writer }) => {
          writer.write({ type: 'start' });
          if (process.env.EMIT_RETRIEVAL || isSynthetic) {
            writer.write({ type: 'data-retrieval', data: retrieval });
          }
          writer.write({ type: 'data-trace', id: 'trace', data: { ...trace, answer: 'fixed' } });
          writer.write({ type: 'data-index', data: { index_version: meta.indexVersion }, transient: true });
          writer.write({ type: 'text-start', id: fixed.id });
          writer.write({ type: 'text-delta', id: fixed.id, delta: answer });
          writer.write({ type: 'text-end', id: fixed.id });
          // Signed as sent, placeholder included, so a follow-up keeps it.
          const sig = signTurn(sessionId, answer);
          if (sig) writer.write({ type: 'data-turn-sig', data: { sig } });
          firstTokenAt = Date.now();
          // No citations, so no sources listed; the part is still sent, as on
          // every answer.
          writer.write({ type: 'data-sources', data: buildSources([], retrieval.chunks) });
          if (fixed.timeline) {
            writer.write({ type: 'data-timeline', data: { explicit: true } });
          }
          if (fixed.story) {
            const from = storyCard ? 'card' : source === 'button' ? 'chip' : 'typed';
            writer.write({ type: 'data-story', data: { from, replay: storyReplay } });
          }
          const rowId = await logRedacted({
            ...baseEvent,
            ...NO_RESPONSE,
            model: null,
            flags: {
              ...baseEvent.flags,
              ...freeLabels(query, text),
              ...fixed.flags,
            },
            citedChunkIds: [],
            responseText: text,
            latencyMs: elapsed(),
            timeToFirstTokenMs: firstTokenAt - requestStart,
            error: null,
            rateLimited: false,
          });
          if (rowId && !isSynthetic) {
            writer.write({ type: 'data-event', data: { id: rowId } });
            // Moderation and off-topic only: no chunks, so no grounding judge
            // of text the model didn't write.
            const userTurns = messages.filter((m) => m.role === 'user');
            void paidLabels({
              rowId,
              query,
              previousQuery: userTurns.length > 1 ? userTurns[userTurns.length - 2].content : null,
              answer: text,
              segments: [],
              chunks: [],
            });
          }
          writer.write({ type: 'finish' });
        },
      }),
    });
  }

  // With no retrieved context the model answers from nothing and invents
  // facts (dev, 2026-11-01: a made-up Loblaw role, no sources, judge skipped).
  if (failure) {
    await logFailure(new Error(failure));
    return createUIMessageStreamResponse({
      stream: createUIMessageStream<ChatUIMessage>({
        execute: ({ writer }) => {
          writer.write({ type: 'start' });
          writer.write({ type: 'error', errorText: 'Search is unavailable.' });
          writer.write({ type: 'finish' });
        },
      }),
    });
  }

  try {
    const stream = createUIMessageStream<ChatUIMessage>({
      execute: async ({ writer }) => {
        // The start part goes first so the data parts below join the same
        // assistant message as the text.
        writer.write({ type: 'start' });
        if (process.env.EMIT_RETRIEVAL || isSynthetic) {
          writer.write({ type: 'data-retrieval', data: retrieval });
        }
        writer.write({ type: 'data-trace', id: 'trace', data: trace });
        writer.write({ type: 'data-index', data: { index_version: meta.indexVersion }, transient: true });
        // Resolved once onFinish has written its parts, or the call failed.
        // The finish part is sent after it, so the event id is never late.
        let isSettled = false;
        let settle = () => {};
        const settled = new Promise<void>((resolve) => { settle = () => { isSettled = true; resolve(); }; });
        // Set once the failure row is written. A mid-stream provider error
        // calls onError and then still calls onEnd, which must not write a
        // second, "successful" row with the partial text.
        let failed = false;
        // The answer with its [chunk-id] citations, which the visitor's stream
        // and onFinish's `text` no longer carry.
        const cited = { raw: '' };
        const firstChunk = firstChunkDeadline(ANSWER_TIMEOUT.firstChunkMs);
        const result = streamText({
          // Chat Completions, as with AI SDK v4 and run_eval.py; the v7
          // provider's default is the Responses API.
          model: openai.chat(MODEL),
          system: systemPrompt,
          messages: reminded.messages,
          // For the cite reminder, which the SDK otherwise rejects. Safe:
          // parseChatInput dropped every system turn the client sent.
          allowSystemInMessages: true,
          temperature: 0.7,
          maxOutputTokens: 1000,
          abortSignal: firstChunk.signal,
          timeout: { totalMs: ANSWER_TIMEOUT.totalMs },
          experimental_transform: stripCitationsTransform(cited),
          onChunk: ({ chunk }) => {
            if (firstTokenAt === null && chunk.type === 'text-delta') {
              firstTokenAt = Date.now();
              firstChunk.clear();
            }
          },
          onEnd: async ({ text: streamed, usage }) => {
            firstChunk.clear();
            try {
              if (failed) return;
              // The timeline and story placeholders are for the page only. The
              // model can still copy one from an earlier fixed lead in the history.
              const text = withoutStoryMarker(withoutTimelineMarker(streamed));
              const raw = withoutStoryMarker(withoutTimelineMarker(cited.raw));
              const promptTokens = usage.inputTokens ?? null;
              const completionTokens = usage.outputTokens ?? null;
              const { segments, citedIds } = parseCitations(raw);
              // Signs the text the visitor received (citations stripped, any
              // timeline placeholder kept), which is what page.tsx sends back,
              // so this answer can go back to the model next turn. Written
              // before the database insert, so a slow insert can't hold it back.
              const sig = signTurn(sessionId, streamed);
              if (sig) writer.write({ type: 'data-turn-sig', data: { sig } });
              // Same id: replaces the trace sent before the text.
              if (firstTokenAt !== null) {
                writer.write({ type: 'data-trace', id: 'trace', data: { ...trace, firstWordMs: firstTokenAt - requestStart } });
              }
              if (process.env.EMIT_RETRIEVAL || isSynthetic) {
                writer.write({ type: 'data-citations', data: { answer: raw, segments } });
              }
              // Every request: titles, headings and numbers only, so the client
              // can mark cited sentences and list the sources under the answer.
              writer.write({ type: 'data-sources', data: buildSources(segments, retrieval.chunks) });
              // The project card under the answer. Only the slug leaves the
              // server, never the filename or chunk id it was picked from.
              const project = pickProject(segments.flatMap((s) => s.ids), retrieval.chunks);
              // Logged only: the card a pick from retrieval alone, before the
              // answer exists, would show. Compared with project_card to decide
              // whether the model can be told about the card in advance.
              const predicted = predictProject(retrieval.chunks);
              if (project) {
                writer.write({ type: 'data-project', data: { slug: project } });
              }
              // The career timeline, in place of the project card (overview
              // questions, which always show it, never get here). The page
              // shows it once per page, or every time for a question about
              // where she worked before (timelineFor).
              const timeline = timelineFor(query, citedIds, retrieval.chunks);
              if (timeline) {
                writer.write({ type: 'data-timeline', data: { explicit: timeline.explicit } });
              }
              const rowId = await logRedacted({
                ...baseEvent,
                flags: {
                  ...baseEvent.flags,
                  ...freeLabels(query, text),
                  ...(project ? { project_card: project } : {}),
                  ...(predicted ? { project_predicted: predicted } : {}),
                  // Sent, not necessarily shown: the page decides, unless explicit.
                  ...(timeline ? { timeline: timeline.reason, ...(timeline.explicit ? { timeline_explicit: true } : {}) } : {}),
                  citations: {
                    ...citationLabels(segments, retrieval.chunks),
                    // Redacted like response_text, which holds the same answer
                    // without its citations.
                    answer: redactPii(raw).text,
                  },
                },
                citedChunkIds: citedIds,
                responseText: text,
                promptTokens,
                completionTokens,
                costUsd:
                  promptTokens != null && completionTokens != null
                    ? estimateCostUsd(MODEL, promptTokens, completionTokens)
                    : null,
                latencyMs: elapsed(),
                timeToFirstTokenMs: firstTokenAt ? firstTokenAt - requestStart : null,
                error: null,
                rateLimited: false,
              });
              // The row id lets the visitor rate this answer (POST /api/feedback,
              // which also checks the jb_sid cookie). Not sent to Checkly, which
              // never rates, so the monitor stream is unchanged.
              if (rowId && !isSynthetic) {
                writer.write({ type: 'data-event', data: { id: rowId } });
              }
              // Paid labels run after the insert and update the row. Skipped for
              // Checkly's test chats, which would only pay to label a fixed question.
              if (rowId && !isSynthetic) {
                const userTurns = messages.filter((m) => m.role === 'user');
                void paidLabels({
                  rowId,
                  query,
                  previousQuery: userTurns.length > 1 ? userTurns[userTurns.length - 2].content : null,
                  answer: text,
                  segments,
                  chunks: retrieval.chunks,
                });
              }
            } finally {
              settle();
            }
          },
          onError: async ({ error }) => {
            firstChunk.clear();
            failed = true;
            await logFailure(error);
            settle();
          },
          // Only ANSWER_TIMEOUT aborts the call. The SDK ends the stream without
          // an error part; this one puts the visitor's page in its error state.
          onAbort: async () => {
            firstChunk.clear();
            failed = true;
            writer.write({ type: 'error', errorText: 'The answer timed out.' });
            await logFailure(new Error('timeout'));
            settle();
          },
        });

        writer.merge(toUIMessageStream({ stream: result.stream, sendStart: false, sendFinish: false }));
        // A provider stream that closes with no parts rejects finishReason
        // without calling onEnd, onError or onAbort, so settled would never
        // resolve and the visitor would wait on the loader. Only a rejection
        // ends this wait early: a resolved finishReason can come before onEnd
        // has written its parts.
        const rejected = result.finishReason.then(() => new Promise<void>(() => {}), () => {});
        await Promise.race([settled, rejected]);
        // A normal error also rejects it; give onError time to settle first.
        if (!isSettled) await Promise.race([settled, new Promise((r) => setTimeout(r, 1000))]);
        if (!isSettled) {
          firstChunk.clear();
          failed = true;
          writer.write({ type: 'error', errorText: 'The answer failed.' });
          await logFailure(new Error('model stream closed with no parts'));
        }
        writer.write({ type: 'finish' });
      },
    });
    return createUIMessageStreamResponse({ stream });
  } catch (err) {
    logFailure(err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

// Backstop for a backend that stops sending. The engine has its own limits
// (rewrite, a 10 s search, 20 s to the first chunk, 60 s in all), so this
// fires only when the backend itself hangs.
const ENGINE_TIMEOUT_MS = 90_000;

// ANSWER_ENGINE=python: one turn answered by the backend's POST /chat
// (engine/chat.py), sent to the page as the same parts the pipeline above
// sends. The rate limit, signed turns and input checks have already run; the
// row, PII redaction, paid labels and the data-event part stay here.
function answerFromEngine(ctx: {
  requestStart: number;
  query: string;
  messages: ChatMessage[];
  unsigned: number;
  droppedRoles: string[];
  turnIndex: number;
  timelineShown: boolean;
  storyShown: boolean;
  project: string | null;
  sessionId: string;
  ipHash: string;
  userAgent: string | null;
  isSynthetic: boolean;
  smokeFlag: { smoke?: string };
  source: ChatEvent['source'];
  clientId: string | null;
  limit: RateLimitResult;
}) {
  const { requestStart, query, messages, sessionId, isSynthetic } = ctx;
  const elapsed = () => Date.now() - requestStart;
  const emitRetrieval = !!process.env.EMIT_RETRIEVAL || isSynthetic;

  // The row's fields that don't depend on the answer. Before the engine's meta
  // arrives only the visitor's side is known.
  let baseEvent: Omit<
    ChatEvent,
    'responseText' | 'promptTokens' | 'completionTokens' | 'costUsd' | 'latencyMs' | 'timeToFirstTokenMs' | 'error' | 'rateLimited'
  > = {
    sessionId,
    ipHash: ctx.ipHash,
    userAgent: ctx.userAgent,
    query,
    queryLength: query.length,
    source: ctx.source,
    clientId: ctx.clientId,
    model: MODEL,
    turnIndex: ctx.turnIndex,
    isSynthetic,
    flags: {
      ...ctx.smokeFlag,
      answer_engine: 'python',
      ...(ctx.droppedRoles.length ? { dropped_roles: ctx.droppedRoles } : {}),
      ...(ctx.unsigned ? { unsigned_assistant_turns: ctx.unsigned } : {}),
    },
  };
  const logFailure = (reason: string) =>
    logRedacted({
      ...baseEvent,
      ...NO_RESPONSE,
      flags: { ...baseEvent.flags, ...freeLabels(query, null) },
      latencyMs: elapsed(),
      error: reason.slice(0, 500),
      rateLimited: false,
    });

  return createUIMessageStreamResponse({
    stream: createUIMessageStream<ChatUIMessage>({
      execute: async ({ writer }) => {
        writer.write({ type: 'start' });
        const fail = async (reason: string, message: string) => {
          writer.write({ type: 'error', errorText: message });
          await logFailure(reason);
          writer.write({ type: 'finish' });
        };

        let response: Response;
        try {
          // Retried once on a stale keep-alive socket (a restarted backend pod).
          response = await fetchEngine(`${backendUrl()}/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messages, timeline_shown: ctx.timelineShown, story_shown: ctx.storyShown, project: ctx.project,
            }),
            signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
          });
        } catch (error) {
          console.error('Answer engine error:', error);
          return fail(`engine: ${error instanceof Error ? error.name : 'error'}`, 'The answer failed.');
        }
        if (!response.ok || !response.body) {
          console.error('Answer engine error: HTTP', response.status);
          return fail(`engine: http_${response.status}`, 'The answer failed.');
        }

        let meta: EngineMeta | null = null;
        let trace: TraceData | null = null;
        let firstTokenAt: number | null = null;
        // What the visitor received, which is what gets signed.
        let streamed = '';

        const finish = async (meta: EngineMeta, done: EngineDone) => {
          const id = meta.fixed ?? 'text';
          // The build story: the engine decided it and sent no text. The words
          // are the site's (lib/build-story.ts; option D, decided 2026-11-09).
          const story = meta.fixed === 'story'
            ? { replay: done.flags.story_lead === 'replay', card: done.flags.story === 'card' }
            : null;
          if (story) {
            const words = story.replay ? STORY_REPLAY : STORY_LEAD_WITH_GATE;
            firstTokenAt = Date.now();
            writer.write({ type: 'text-start', id });
            writer.write({ type: 'text-delta', id, delta: words });
            streamed = words;
          } else if (firstTokenAt === null) {
            firstTokenAt = Date.now();
            writer.write({ type: 'text-start', id });
          }
          writer.write({ type: 'text-end', id });
          // The story placeholder is for the page only; the engine strips the
          // timeline one. The model can still copy one from an earlier answer.
          const text = withoutStoryMarker(story ? streamed : done.answer ?? '');
          const raw = done.answer_cited === null ? null : withoutStoryMarker(done.answer_cited);
          // Signs the text the visitor received (citations stripped, any
          // placeholder kept), which is what page.tsx sends back next turn.
          const sig = signTurn(sessionId, streamed);
          if (sig) writer.write({ type: 'data-turn-sig', data: { sig } });
          if (trace && !meta.fixed) {
            writer.write({ type: 'data-trace', id: 'trace', data: { ...trace, firstWordMs: firstTokenAt - requestStart } });
          }
          if (raw !== null && emitRetrieval) {
            writer.write({ type: 'data-citations', data: { answer: raw, segments: done.segments } });
          }
          writer.write({ type: 'data-sources', data: done.sources });
          if (done.project) writer.write({ type: 'data-project', data: { slug: done.project } });
          // explicit, as the engine sent it: true for a fixed overview reply and
          // for a past-jobs question, which the page shows every time.
          const timelineExplicit = done.timeline?.explicit ?? false;
          if (done.timeline) writer.write({ type: 'data-timeline', data: { explicit: timelineExplicit } });
          if (story) {
            const from = story.card ? 'card' : ctx.source === 'button' ? 'chip' : 'typed';
            writer.write({ type: 'data-story', data: { from, replay: story.replay } });
          }
          const rowId = await logRedacted({
            ...baseEvent,
            flags: {
              ...baseEvent.flags,
              ...done.free_labels,
              ...done.flags,
              ...(done.project ? { project_card: done.project } : {}),
              ...(done.project_predicted ? { project_predicted: done.project_predicted } : {}),
              ...(done.timeline && !meta.fixed
                ? { timeline: done.timeline.reason, ...(timelineExplicit ? { timeline_explicit: true } : {}) }
                : {}),
              ...(raw !== null ? { citations: { ...done.citation_labels, answer: redactPii(raw).text } } : {}),
            },
            citedChunkIds: done.cited_ids,
            responseText: text,
            promptTokens: done.usage?.prompt_tokens ?? null,
            completionTokens: done.usage?.completion_tokens ?? null,
            costUsd: done.cost_usd,
            latencyMs: elapsed(),
            timeToFirstTokenMs: firstTokenAt - requestStart,
            error: null,
            rateLimited: false,
          });
          // Not sent to Checkly, which never rates; paid labels skip its chats.
          if (rowId && !isSynthetic) {
            writer.write({ type: 'data-event', data: { id: rowId } });
            const userTurns = messages.filter((m) => m.role === 'user');
            void paidLabels({
              rowId,
              query,
              previousQuery: userTurns.length > 1 ? userTurns[userTurns.length - 2].content : null,
              answer: text,
              // A fixed reply: moderation and off-topic only, no grounding judge.
              segments: meta.fixed ? [] : done.segments,
              chunks: meta.fixed ? [] : meta.retrieval.chunks,
            });
          }
          writer.write({ type: 'finish' });
        };

        try {
          for await (const event of engineEvents(response.body)) {
            if (event.type === 'meta') {
              meta = event;
              const { rewrite, retrieval } = meta;
              baseEvent = {
                ...baseEvent,
                promptVersion: meta.prompt_version,
                indexVersion: meta.index_version,
                retrievalMs: meta.retrieval_ms,
                topicTags: meta.top_category ? [meta.top_category] : null,
                model: meta.model,
                retrievalStatus: retrieval.status,
                chunkIds: retrieval.chunks.map((c) => c.chunk_id).filter((id): id is string => id !== null),
                topSimilarity: retrieval.chunks.length ? Math.max(...retrieval.chunks.map((c) => c.similarity)) : null,
                flags: {
                  ...baseEvent.flags,
                  ...(meta.ranker ? { ranker: meta.ranker } : {}),
                  ...(meta.cite_reminder ? { cite_reminder: true } : {}),
                  query_rewrite: {
                    status: rewrite.status,
                    ...(rewrite.status === 'skipped'
                      ? {}
                      : {
                          // Redacted like query, which holds the same visitor text.
                          query: redactPii(rewrite.query).text,
                          ms: rewrite.ms,
                          model: rewrite.model,
                          cost_usd: rewrite.cost_usd,
                        }),
                  },
                },
              };
              if (emitRetrieval) writer.write({ type: 'data-retrieval', data: retrieval });
              writer.write({ type: 'data-index', data: { index_version: meta.index_version }, transient: true });
              // A failed search ends in the error state with no trace, as in
              // the pipeline above, unless the reply is fixed and doesn't need it.
              if (retrieval.status !== 'error' || meta.fixed) {
                trace = {
                  hourly: ctx.limit.allowed && ctx.limit.hourly !== null ? ctx.limit.hourly + 1 : null,
                  daily: ctx.limit.allowed && ctx.limit.daily !== null ? ctx.limit.daily + 1 : null,
                  chars: query.length,
                  rewritten:
                    rewrite.status === 'ok' && rewrite.query.trim().toLowerCase() !== query.trim().toLowerCase()
                      ? rewrite.query
                      : null,
                  search: retrieval.status,
                  passages: retrieval.chunks.length,
                  files: fileCount(retrieval.chunks),
                  searchMs: meta.retrieval_ms,
                  answer: meta.fixed ? 'fixed' : 'model',
                };
                writer.write({ type: 'data-trace', id: 'trace', data: trace });
              }
            } else if (event.type === 'text') {
              if (!meta) throw new Error('text before meta');
              const id = meta.fixed ?? 'text';
              if (firstTokenAt === null) {
                firstTokenAt = Date.now();
                writer.write({ type: 'text-start', id });
              }
              streamed += event.delta;
              writer.write({ type: 'text-delta', id, delta: event.delta });
            } else if (event.type === 'error') {
              if (meta && firstTokenAt !== null) writer.write({ type: 'text-end', id: meta.fixed ?? 'text' });
              return fail(event.reason, event.message);
            } else if (event.type === 'done') {
              if (!meta) throw new Error('done before meta');
              return finish(meta, event);
            }
          }
          throw new Error('stream ended without done');
        } catch (error) {
          console.error('Answer engine error:', error);
          const timedOut = error instanceof Error && error.name === 'TimeoutError';
          return fail(
            timedOut ? 'timeout' : `engine: ${error instanceof Error ? error.message : 'error'}`,
            timedOut ? 'The answer timed out.' : 'The answer failed.',
          );
        }
      },
    }),
  });
}
