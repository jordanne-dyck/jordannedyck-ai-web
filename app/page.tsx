'use client';

import { useChat } from '@ai-sdk/react';
import { APICallError, DefaultChatTransport } from 'ai';
import { useState, useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { Github, Linkedin, Mail, Phone } from 'lucide-react';
import { SUGGESTED_QUESTIONS } from '@/lib/suggested-questions';
import { CATS } from '@/lib/cats';
import { initAnalytics, track, clientId } from '@/lib/analytics';
import { Feedback } from '@/app/components/Feedback';
import type { ChatUIMessage } from '@/lib/chat-message';
import { sourceLabel, type SourcesData } from '@/lib/citations';
import { placeMarkers, SOURCE_HREF, SOURCE_NEXT_HREF } from '@/lib/citation-markers';
import { FilmEffects } from '@/app/components/FilmEffects';
import { ProjectCard, ProjectPanel } from '@/app/components/ProjectCard';
import { projectBySlug, type Project } from '@/lib/projects';
import { Timeline } from '@/app/components/Timeline';
import { showsTimeline, splitAtTimeline, withoutTimelineMarker } from '@/lib/timeline';
import { AnswerTrace, BuildStory } from '@/app/components/BuildStory';
import { splitAtStory, STORY_CARD } from '@/lib/build-story';
import type { TraceData } from '@/lib/trace';
import { ConciergePanel, formEnabled } from '@/app/components/Concierge';
import { conciergeTrigger } from '@/lib/concierge';
import './home.css';

const ReactMarkdown = dynamic(() => import('react-markdown'), { ssr: false });

// Read only from event handlers; outside the component so the React
// compiler's purity rule does not mistake a click handler for render code.
const now = () => Date.now();
const randomCat = () => CATS[Math.floor(Math.random() * CATS.length)];

// The logged row id, from the data-event part the chat route sends once the
// answer is stored. Absent for answers that were not logged.
function rowIdOf(message: ChatUIMessage): string | null {
  for (const p of message.parts) {
    if (p.type === 'data-event') return p.data.id;
  }
  return null;
}

// The cited sources, from the data-sources part sent once the answer is
// complete. Absent while streaming and from answers made before E.2.
function sourcesOf(message: ChatUIMessage): SourcesData | null {
  for (const p of message.parts) {
    if (p.type === 'data-sources') return p.data;
  }
  return null;
}

// The project card to show under an answer, from the data-project part the
// chat route sends when the answer cites one of her project files.
function projectOf(message: ChatUIMessage): Project | null {
  for (const p of message.parts) {
    if (p.type === 'data-project') return projectBySlug(p.data.slug);
  }
  return null;
}

// The answer's signature, from the data-turn-sig part. Sent back with the
// answer so the server keeps it in the conversation (lib/turn-signature.ts).
function sigOf(message: ChatUIMessage): string | undefined {
  for (const p of message.parts) {
    if (p.type === 'data-turn-sig') return p.data.sig;
  }
  return undefined;
}

const textOf = (message: ChatUIMessage) =>
  message.parts.map(p => (p.type === 'text' ? p.text : '')).join('');

// /api/chat takes plain { role, content } turns (lib/chat-input.ts), the same
// body Checkly and the eval runners send, plus source and clientId. Answers
// also carry their signature; `content` must stay the exact text it signs.
const transport = new DefaultChatTransport<ChatUIMessage>({
  api: '/api/chat',
  prepareSendMessagesRequest: ({ messages, body }) => ({
    body: {
      ...body,
      messages: messages.map(m => ({ role: m.role, content: textOf(m), sig: sigOf(m) })),
    },
  }),
});

// The timeline part: null when the answer has none, otherwise whether the
// question asked for it.
function timelineOf(message: ChatUIMessage): { explicit: boolean } | null {
  for (const p of message.parts) {
    if (p.type === 'data-timeline') return { explicit: p.data.explicit };
  }
  return null;
}

// The build story part: null when the answer has none.
function storyOf(message: ChatUIMessage): { from: 'chip' | 'typed' | 'card'; replay: boolean } | null {
  for (const p of message.parts) {
    if (p.type === 'data-story') return p.data;
  }
  return null;
}
// The trace part (lib/trace.ts): what happened to the question. Null on
// answers from before it existed.
function traceOf(message: ChatUIMessage): TraceData | null {
  for (const p of message.parts) {
    if (p.type === 'data-trace') return p.data;
  }
  return null;
}
// Whether the build story has shown this visit, so asking again gets the replay.
const STORY_KEY = 'jb_story_shown';

const EMAIL = 'jordanne.dyck@gmail.com';
const LINKEDIN = 'https://www.linkedin.com/in/jordannedyck/';
// Her contact card (public/), offered beside the address in the footer.
const VCARD = '/jordanne-dyck.vcf';
const GITHUB = 'https://github.com/jordanne-dyck';
const PHONE = '647-454-2244';

// LinkedIn and GitHub as icons. The aria-label is the link's name for screen readers.
function Socials({ onClick }: { onClick: (channel: 'linkedin' | 'github') => void }) {
  return (
    <>
      <a className="icon" href={LINKEDIN} target="_blank" rel="noopener noreferrer" aria-label="LinkedIn" onClick={() => onClick('linkedin')}>
        <Linkedin aria-hidden="true" />
      </a>
      <a className="icon" href={GITHUB} target="_blank" rel="noopener noreferrer" aria-label="GitHub" onClick={() => onClick('github')}>
        <Github aria-hidden="true" />
      </a>
    </>
  );
}
const NAME_LINES = ['Jordanne Dyck'];
const HIGHLIGHTS = ['Sr. Product Manager', 'Human + digital, at scale', 'DECIEM', 'Loblaw Digital'];

// Sizes the name so its widest line fills the block. Measured on a still copy,
// because the letters are mid-animation when this runs.
function fitName(el: HTMLElement) {
  const cs = getComputedStyle(el);
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;font-size:100px;letter-spacing:-0.035em';
  probe.style.fontFamily = cs.fontFamily;
  probe.style.fontVariationSettings = cs.fontVariationSettings;
  document.body.append(probe);
  const w = Math.max(...NAME_LINES.map(t => { probe.textContent = t; return probe.scrollWidth; }));
  probe.remove();
  const inner = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  el.style.fontSize = `${(100 * (inner - 4)) / w}px`;
}

// A pile of cat photos that grows while jordbot thinks.
type Cat = { src: string; r: string; x: string; y: string; key: number };
let catKey = 0;
const newCat = (): Cat => {
  const rand = (a: number, b: number) => (Math.random() * (b - a) + a).toFixed(1);
  return { src: randomCat(), r: `${rand(-12, 12)}deg`, x: `${rand(-14, 14)}px`, y: `${rand(-10, 10)}px`, key: catKey++ };
};

function CatLoader() {
  const [cats, setCats] = useState<Cat[]>(() => [newCat()]);
  useEffect(() => {
    const t = setInterval(() => setCats(prev => [...prev, newCat()].slice(-8)), 380);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="cat-stack" role="status" aria-label="Loading response">
      {cats.map(c => (
        // eslint-disable-next-line @next/next/no-img-element -- already-small webp, stacked and rotated
        <img key={c.key} src={c.src} alt="" style={{ '--r': c.r, '--x': c.x, '--y': c.y } as CSSProperties} />
      ))}
    </div>
  );
}

// Standard chat scrolling: a new question moves to the top of the screen and
// the answer fills the space under it. The spacer at the end of the log holds
// that space open, so nothing shifts as the cats give way to the answer.
// Returns where the newest question sits when pinned, or null before the first.
function fitSpacer(log: HTMLElement, spacer: HTMLElement, composer: HTMLElement, bar: HTMLElement) {
  const users = log.querySelectorAll<HTMLElement>('.msg.user');
  const last = users[users.length - 1];
  if (!last) {
    spacer.style.height = '0px';
    return null;
  }
  // Just under the sticky name bar.
  const target = last.getBoundingClientRect().top + scrollY - bar.offsetHeight - 16;
  const spacerTop = spacer.getBoundingClientRect().top + scrollY;
  const padBottom = parseFloat(getComputedStyle(log).paddingBottom);
  // Tall enough that the composer stays at the bottom of the screen, not
  // halfway up it with the footer showing below.
  const h = Math.max(0, target + innerHeight - composer.offsetHeight - padBottom - spacerTop);
  spacer.style.height = `${h}px`;
  return target;
}

export default function Home() {
  // When the current answer was requested, for stream_completed/abandoned timing.
  const sentAt = useRef<number | null>(null);
  // The last question's body, sent again by Retry so a retried question keeps
  // its source, project and what the page had already shown.
  const lastBody = useRef<Record<string, unknown>>({});

  const [input, setInput] = useState('');
  const { messages, status, sendMessage, error, regenerate } = useChat<ChatUIMessage>({
    transport,
    onFinish: ({ isError, isAbort, isDisconnect }) => {
      if (isError || isAbort || isDisconnect) return;
      if (sentAt.current !== null) {
        track({ name: 'stream_completed', props: { ms_elapsed: now() - sentAt.current } });
        sentAt.current = null;
      }
    },
    // A failed answer is logged server-side; it is not an abandon.
    onError: () => {
      sentAt.current = null;
    },
  });
  const isLoading = status === 'submitted' || status === 'streaming';

  useEffect(() => {
    initAnalytics();
    // Closing or leaving the tab mid-answer. sendBeacon survives the unload.
    const onPageHide = () => {
      if (sentAt.current !== null) {
        track(
          { name: 'stream_abandoned', props: { ms_elapsed: now() - sentAt.current } },
          { beacon: true },
        );
        sentAt.current = null;
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  const rootRef = useRef<HTMLDivElement>(null);
  const blockRef = useRef<HTMLElement>(null);
  const nameRef = useRef<HTMLHeadingElement>(null);
  const photoRef = useRef<HTMLImageElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const questionsSeen = useRef(0);
  const [usedPrompts, setUsedPrompts] = useState<Set<number>>(new Set());
  // One switch stops all motion: the band, grain, dust (WCAG 2.2.2).
  const [paused, setPaused] = useState(false);
  const [openProject, setOpenProject] = useState<Project | null>(null);
  // The card that opened the panel, kept after closing so focus can go back to it.
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  // The concierge panel, and the button that opened it. `conciergeKey`
  // starts each opening fresh, so a note drafted earlier isn't reused for a
  // longer conversation.
  const [conciergeOpen, setConciergeOpen] = useState(false);
  const [conciergeOpener, setConciergeOpener] = useState<HTMLElement | null>(null);
  const [conciergeKey, setConciergeKey] = useState(0);
  // Where the lead form is on, the privacy line says notes sent with it are kept.
  const [leadForm, setLeadForm] = useState(false);
  useEffect(() => {
    formEnabled().then(setLeadForm);
  }, []);
  // The project the panel was opened from, named in the note.
  const [conciergeProject, setConciergeProject] = useState<Project | null>(null);
  const [storyBefore] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try { return sessionStorage.getItem(STORY_KEY); } catch { return null; }
  });

  // The first-screen button: take the visitor to the chat, cursor in the box.
  const askJordbot = () => {
    track({ name: 'hero_ask_clicked', props: {} });
    chatRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    inputRef.current?.focus({ preventScroll: true });
  };
  const contact = (where: 'hero' | 'after_answer' | 'footer', channel: 'email' | 'linkedin' | 'github' | 'phone' | 'vcard') =>
    track({ name: 'contact_clicked', props: { where, channel } });
  const retry = () => {
    track({ name: 'answer_retried', props: {} });
    sentAt.current = now();
    regenerate({ body: { ...lastBody.current, clientId: clientId() } });
  };
  // Every question goes through here, so Retry can resend the same body.
  // `clientId` joins the row to its PostHog session.
  const send = (text: string, body: Record<string, unknown>) => {
    lastBody.current = body;
    sendMessage({ text }, { body: { ...body, clientId: clientId() } });
  };

  // Name block: a different cat on every visit, the name fitted to the width,
  // the photo drifting up on scroll, and the sticky name bar once it is gone.
  useEffect(() => {
    const block = blockRef.current, name = nameRef.current, photo = photoRef.current, root = rootRef.current;
    if (!block || !name || !photo || !root) return;
    photo.src = randomCat();
    const fit = () => fitName(name);
    document.fonts.ready.then(fit);
    addEventListener('resize', fit);

    const onScroll = () => {
      photo.style.transform = `translateY(${Math.min(scrollY, block.offsetHeight) * -0.12}px)`;
    };
    addEventListener('scroll', onScroll, { passive: true });

    const io = new IntersectionObserver(([e]) => root.classList.toggle('scrolled', !e.isIntersecting), { threshold: 0.05 });
    io.observe(block);
    return () => { removeEventListener('resize', fit); removeEventListener('scroll', onScroll); io.disconnect(); };
  }, []);

  // Refit the spacer on every change to the log, before paint. A new question
  // scrolls to the top once; the answer then streams in below it without the
  // page following it, so the reader isn't dragged along mid-sentence.
  useLayoutEffect(() => {
    const log = logRef.current, spacer = spacerRef.current, composer = composerRef.current, bar = barRef.current;
    if (!log || !spacer || !composer || !bar) return;
    const target = fitSpacer(log, spacer, composer, bar);
    const questions = messages.filter(m => m.role === 'user').length;
    // Instant, before paint. A smooth scroll is cancelled while the cats load
    // (seen in Chromium), and the intro vanishing on the first question is a
    // jump anyway.
    if (questions > questionsSeen.current && target !== null) scrollTo({ top: target, behavior: 'instant' });
    questionsSeen.current = questions;
  }, [messages, isLoading, error]);

  // The screen height and the composer height change without the log changing.
  useEffect(() => {
    const log = logRef.current, spacer = spacerRef.current, composer = composerRef.current, bar = barRef.current;
    if (!log || !spacer || !composer || !bar) return;
    const fit = () => fitSpacer(log, spacer, composer, bar);
    const ro = new ResizeObserver(fit);
    ro.observe(composer);
    addEventListener('resize', fit);
    return () => { ro.disconnect(); removeEventListener('resize', fit); };
  }, []);

  const allPrompts = SUGGESTED_QUESTIONS;

  const visiblePrompts = allPrompts.filter((_, index) => !usedPrompts.has(index));

  const handlePromptClick = (prompt: string, index: number) => {
    setUsedPrompts(prev => new Set([...prev, index]));
    track({ name: 'chip_clicked', props: { index, text: prompt } });
    track({ name: 'message_sent', props: { source: 'chip' } });
    sentAt.current = now();
    // `source` lets the dashboard count button questions (site-monitoring plan, 2026-10-14).
    // `clientId` joins the row to its PostHog session (Phase 2).
    send(prompt, { source: 'button', timelineShown: !!timelineMsg, storyShown: !!storyMsg });
  };

  // The timeline shows under the first answer on the page that carries it.
  // Later answers show it only when the question asked for it (showsTimeline).
  // Sent with each question as timelineShown, so asking for it again gets the
  // short replay.
  const timelineMsg = messages.find(m => m.role === 'assistant' && timelineOf(m))?.id ?? null;
  // The build story shows under every answer that carries it; this only decides
  // whether the next ask gets the full lead or the replay.
  const storyMsg =
    storyBefore ?? messages.find(m => m.role === 'assistant' && storyOf(m))?.id ?? null;
  useEffect(() => {
    if (!storyMsg || storyBefore) return;
    try { sessionStorage.setItem(STORY_KEY, storyMsg); } catch {}
  }, [storyMsg, storyBefore]);

  const showProject = (project: Project, el: HTMLElement, from: 'card' | 'timeline' = 'card') => {
    track({ name: 'project_opened', props: { slug: project.slug, from } });
    setOpener(el);
    setOpenProject(project);
  };
  // A question from the panel is a button question, like a suggested one.
  const askAboutProject = (question: string, index: number) => {
    const project = openProject;
    setOpenProject(null);
    if (!project || isLoading) return;
    track({ name: 'project_question_clicked', props: { slug: project.slug, index } });
    track({ name: 'message_sent', props: { source: 'project' } });
    sentAt.current = now();
    // `project` lets the ai-resume card's "How did she build it?" open the build story.
    send(question, { source: 'button', timelineShown: !!timelineMsg, storyShown: !!storyMsg, project: project.slug });
  };

  // The cats stand in until the first words of the answer arrive. The
  // assistant message exists from the stream's start, before any text.
  const last = messages[messages.length - 1];
  const waiting = isLoading && (last?.role === 'user' || (last !== undefined && !textOf(last)));
  const answered = !isLoading && !error && messages.some(m => m.role === 'assistant');
  // Whether the last answer offers Jordanne more prominently: a question for
  // her herself, or one jordbot answered without a source (lib/concierge.ts).
  const lastAnswer = answered ? messages.findLast(m => m.role === 'assistant') : undefined;
  const lastQuestion = messages.findLast(m => m.role === 'user');
  const trigger = lastAnswer && lastQuestion
    ? conciergeTrigger({
        query: textOf(lastQuestion),
        citedCount: sourcesOf(lastAnswer)?.sources.length ?? null,
        timeline: !!timelineOf(lastAnswer) || !!storyOf(lastAnswer),
      })
    : null;
  const openConcierge = (el: HTMLElement | null, from: 'after_answer' | 'footer' | 'link' | 'bar' | 'hero' | 'error' | 'project' | 'story', project: Project | null = null) => {
    track({ name: 'concierge_opened', props: { trigger: from === 'after_answer' ? (trigger ?? 'none') : 'none', from } });
    setConciergeProject(project);
    setConciergeOpener(el);
    setConciergeKey(k => k + 1);
    setConciergeOpen(true);
  };
  // Arriving from the About page's "Talk to the human" (/?talk): open the
  // panel straight away, then drop the parameter so a reload doesn't reopen it.
  useEffect(() => {
    if (!new URLSearchParams(location.search).has('talk')) return;
    // The parameter goes once the panel opens, not before: React's dev mode
    // runs this twice, cancelling the first frame.
    const id = requestAnimationFrame(() => {
      history.replaceState(null, '', location.pathname + location.hash);
      openConcierge(null, 'link');
    });
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);
  // The conversation as the note's source: plain turns, without the timeline's placeholder.
  const turns = messages
    .map(m => ({ role: m.role === 'user' ? 'user' as const : 'assistant' as const, content: withoutTimelineMarker(textOf(m)) }))
    .filter(t => t.content.trim());
  return (
    <div className="home" ref={rootRef} data-chatting={messages.length > 0 || undefined} data-paused={paused || undefined}>
      <div className="bar" ref={barRef}>
        <span className="who" aria-hidden="true">Jordanne Dyck</span>
        <button type="button" className="label" aria-haspopup="dialog" onClick={e => openConcierge(e.currentTarget, 'bar')}>Contact</button>
      </div>

      <header className="name-block" ref={blockRef}>
        <div className="hero-top">
          <p>I build DTC products that bridge human and digital moments at scale. Ask my AI anything about my work.</p>
          <button type="button" className="ask" onClick={askJordbot}>Ask jordbot <span aria-hidden="true">↓</span></button>
        </div>
        <div className="name-photo" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element -- picked at random after load, so it can't be server-rendered */}
          <img ref={photoRef} alt="" className="absolute inset-0 w-full h-full" />
        </div>
        <h1 className="name" ref={nameRef} aria-label="Jordanne Dyck">
          {NAME_LINES.map((line, li) => (
            <span className="line" key={line} aria-hidden="true">
              {line.split('').map((c, ci) => (
                <span className="ch" key={ci} style={{ '--i': NAME_LINES.slice(0, li).join('').length + ci } as CSSProperties}>{c === ' ' ? ' ' : c}</span>
              ))}
            </span>
          ))}
        </h1>
      </header>

      <section className="highlights" aria-label="Highlights">
        <div className="row" aria-hidden="true">
          {[0, 1].flatMap(copy => HIGHLIGHTS.map(t => (
            <span key={`${copy}-${t}`} className="contents"><span className="t">{t}</span><i className="sep" /></span>
          )))}
        </div>
        <p className="sr-only">Sr. Product Manager. DTC products that bridge human and digital moments at scale. DECIEM, Loblaw Digital.</p>
        <nav className="name-links" aria-label="Site">
          <Link href="/about">About</Link>
          {/* Email and phone as icons, in line with LinkedIn and GitHub. Email
              opens the concierge panel (Jordanne, 2026-11-08). */}
          <button type="button" className="icon" aria-label="Email Jordanne" aria-haspopup="dialog" onClick={e => openConcierge(e.currentTarget, 'hero')}>
            <Mail aria-hidden="true" />
          </button>
          <a className="icon" href={`tel:${PHONE.replace(/-/g, '')}`} aria-label={`Call ${PHONE}`} onClick={() => contact('hero', 'phone')}>
            <Phone aria-hidden="true" />
          </a>
          <Socials onClick={ch => contact('hero', ch)} />
          <span className="label">Sr. Product Manager</span>
          <button type="button" className="label pause" aria-pressed={paused} onClick={() => setPaused(p => !p)}>
            {paused ? 'Play motion' : 'Pause motion'}
          </button>
        </nav>
      </section>

      <main className="chat" ref={chatRef}>
        {messages.length === 0 && (
          <div className="intro">
            <h2>Ask me anything<br />about Jordanne&apos;s work.</h2>
            <p>
              I answer from her resume and project notes. Pick a question below or ask your own.
            </p>
          </div>
        )}

        {/* ph-mask: session replay records this area's layout, not its words. */}
        <div className="log ph-mask" ref={logRef} role="log" aria-live="polite" aria-atomic="false">
          {messages.map(message => {
            const text = textOf(message);
            // An answer that has not started, or failed before any text.
            if (message.role !== 'user' && !text) return null;
            const sources = message.role === 'user' ? null : sourcesOf(message);
            const titleOf = new Map(sources?.sources.map(s => [s.n, sourceLabel(s)]));
            const sourceId = (n: number) => `${message.id}-source-${n}`;
            // The timeline takes the project card's place (decided 2026-11-04),
            // inside the answer where it marks the spot, otherwise after it.
            const timeline = message.role === 'user' ? null : timelineOf(message);
            const showTimeline = showsTimeline(timeline, message.id, timelineMsg);
            const timelineEl = timeline && showTimeline
              ? <Timeline
                  explicit={timeline.explicit}
                  paused={paused}
                  // Still streaming: the text arriving above it would push
                  // a clip that had started out of view.
                  ready={!(isLoading && message.id === messages[messages.length - 1]?.id)}
                  onOpenProject={(p, el) => showProject(p, el, 'timeline')}
                />
              : null;
            // The build story's trace plays where its marker sits in the fixed
            // lead, and shows the text after it once it reaches the writing stop.
            const story = message.role === 'user' ? null : storyOf(message);
            const trace = message.role === 'user' ? null : traceOf(message);
            const arrived = !(isLoading && message.id === messages[messages.length - 1]?.id);
            const storyEl = (rest: ReactNode) => story
              ? <BuildStory
                  from={story.from}
                  replay={story.replay}
                  paused={paused}
                  ready={arrived}
                  trace={trace}
                  onTalk={el => openConcierge(el, 'story')}
                >
                  {rest}
                </BuildStory>
              : null;
            const shown = sources ? placeMarkers(text, sources.segments).text : text;
            const [before, after] = story ? splitAtStory(shown) : splitAtTimeline(shown);
            const markdown = (body: string) => (
                    <ReactMarkdown
                      // Model output never loads images: an image URL is
                      // the markdown exfiltration path.
                      disallowedElements={['img']}
                      components={{
                        a: ({ node: _node, ...props }) => {
                          // A marker placeMarkers inserted: a superscript
                          // that jumps to its line in the sources list. A
                          // "next" marker directly follows another: "1,2".
                          const next = props.href?.startsWith(SOURCE_NEXT_HREF);
                          const prefix = next ? SOURCE_NEXT_HREF : SOURCE_HREF;
                          const n = props.href?.startsWith(prefix)
                            ? Number(props.href.slice(prefix.length))
                            : NaN;
                          const title = titleOf.get(n);
                          if (title) {
                            return (
                              <sup className={next ? 'cite cite-next' : 'cite'}>
                                <a href={`#${sourceId(n)}`} title={title} aria-label={`Source ${n}: ${title}`}>{n}</a>
                              </sup>
                            );
                          }
                          return <a className="underline" {...props} target="_blank" rel="noopener noreferrer" />;
                        },
                        p:({ node: _node, ...props }) => (
                          <p className="my-3 first:mt-0 last:mb-0" {...props} />
                        ),
                        ul: ({ node: _node, ...props }) => (
                          <ul className="my-3 ml-6 list-disc space-y-2 first:mt-0 last:mb-0" {...props} />
                        ),
                        li: ({ node: _node, ...props }) => <li {...props} />,
                        h2: ({ node: _node, ...props }) => (
                          <h2 className="text-lg mt-4 mb-2 first:mt-0" {...props} />
                        ),
                        h3: ({ node: _node, ...props }) => (
                          <h3 className="text-base mt-3 mb-1.5 first:mt-0" {...props} />
                        ),
                      }}
                    >
                      {body}
                    </ReactMarkdown>
            );
            return (
              <div key={message.id} className={`msg ${message.role === 'user' ? 'user' : 'ai'}`}>
                <span className="label">{message.role === 'user' ? 'You' : 'jordbot'}</span>
                {message.role === 'user' ? (
                  text
                ) : (
                  <div
                    className="ai-message"
                    onCopy={() => track({ name: 'answer_copied', props: {} })}
                  >
                    {markdown(before)}
                    {after !== null && (story ? storyEl(markdown(after)) : (
                      <>
                        {timelineEl}
                        {markdown(after)}
                      </>
                    ))}
                    {sources && sources.sources.length > 0 && (
                      <div className="sources">
                        <span className="label">Sources</span>
                        <ol>
                          {sources.sources.map(s => (
                            <li key={s.n} id={sourceId(s.n)} value={s.n}>{sourceLabel(s)}</li>
                          ))}
                        </ol>
                      </div>
                    )}
                    {/* The build story shows its trace open, above. */}
                    {trace && !story && arrived && <AnswerTrace trace={trace} />}
                    {(() => {
                      const rowId = rowIdOf(message);
                      return rowId ? <Feedback rowId={rowId} /> : null;
                    })()}
                    {(() => {
                      if (showTimeline) return after === null ? timelineEl : null;
                      // Under the story, the ai-resume card with the code and
                      // docs, unless the question came from that card.
                      const project = story
                        ? (story.from === 'card' ? null : projectBySlug(STORY_CARD.slug))
                        : projectOf(message);
                      return project ? <ProjectCard project={project} onOpen={el => showProject(project, el)} /> : null;
                    })()}
                  </div>
                )}
              </div>
            );
          })}
          {waiting && <CatLoader />}
          {error && !isLoading && (
            <div className="msg ai failed" role="alert">
              <span className="label">jordbot</span>
              {/* A 429 from /api/chat: retrying now would only be refused again. */}
              {APICallError.isInstance(error) && error.statusCode === 429 ? (
                <>You&apos;ve asked a lot of questions in a short time, so jordbot is taking a break. Come back later, or{' '}</>
              ) : (
                <>That answer didn&apos;t come through. <button type="button" onClick={retry}>Try again</button>, or{' '}</>
              )}
              <button type="button" aria-haspopup="dialog" onClick={e => openConcierge(e.currentTarget, 'error')}>talk to Jordanne</button>.
            </div>
          )}
          {answered && (
            <p className={trigger ? 'after-answer prompt' : 'after-answer'}>
              {trigger === 'intent'
                ? 'That one is for Jordanne herself.'
                : trigger === 'uncited'
                  ? "jordbot couldn't find that in her sources."
                  : 'Want to talk to Jordanne?'}{' '}
              <button type="button" className="talk" aria-haspopup="dialog" onClick={e => openConcierge(e.currentTarget, 'after_answer')}>
                Talk to Jordanne →
              </button>
              <Socials onClick={ch => contact('after_answer', ch)} />
            </p>
          )}
          <div ref={spacerRef} aria-hidden="true" />
        </div>

        <div className="composer" ref={composerRef}>
          {visiblePrompts.length > 0 && (
            <div className="chips" role="group" aria-label="Suggested questions">
              <span className="label chips-label">Try asking</span>
              {visiblePrompts.slice(0, 3).map(prompt => (
                <button
                  type="button"
                  key={prompt}
                  onClick={() => handlePromptClick(prompt, allPrompts.indexOf(prompt))}
                  disabled={isLoading}
                >
                  {prompt}
                </button>
              ))}
            </div>
          )}
          <form
            onSubmit={(e) => {
              // The box stays usable while an answer streams, so focus and the
              // phone keyboard aren't lost; sending waits for the answer.
              e.preventDefault();
              if (isLoading || !input.trim()) return;
              track({ name: 'message_sent', props: { source: 'typed' } });
              sentAt.current = now();
              send(input, { source: 'typed', timelineShown: !!timelineMsg, storyShown: !!storyMsg });
              setInput('');
            }}
            aria-label="Chat with AI assistant"
          >
            <input
              ref={inputRef}
              value={input}
              onChange={e => setInput(e.target.value)}
              placeholder="Ask about experience, projects, skills..."
              maxLength={2000}
              autoComplete="off"
              aria-label="Your question"
            />
            <button type="submit" disabled={isLoading || !input.trim()}>Send</button>
          </form>
          {/* Retention matches k8s/prod/retention-cronjob.yaml (180 days for
              chats and page_views/site_events, 365 for notes sent to Jordanne) and backup-cronjob.yaml (14
              nightly dumps). Change them together. */}
          <p className="fine label">
            It can get things wrong. Check anything important with Jordanne.
            {messages.length === 0 && <> Chats, and which pages you visit, are kept 180 days to improve the site.{leadForm && <> A note you send Jordanne, with your name and email, is kept 1 year so she can reply.</>} Backups, up to 14 days more.</>}
          </p>
        </div>
      </main>

      <footer id="contact">
        {/* The concierge panel, not a bare mailto (Jordanne, 2026-11-05). The
            address stays in the row below for visitors who'd rather write themselves. */}
        <div className="big">
          <button type="button" aria-haspopup="dialog" onClick={e => openConcierge(e.currentTarget, 'footer')}>Talk to the human →</button>
        </div>
        <div className="rule" />
        {/* Contact links stay on one line on phones; the page link goes under them */}
        <nav className="frow" aria-label="Contact links">
          <span className="fcontact">
            {/* The address as text, not a link: sending goes through the panel
                above, and the card saves her details (Jordanne, 2026-11-08). */}
            <span className="email">{EMAIL}</span>
            <a href={VCARD} download onClick={() => contact('footer', 'vcard')}>Save contact</a>
            <a href={`tel:${PHONE.replace(/-/g, '')}`} onClick={() => contact('footer', 'phone')}>{PHONE}</a>
            <Socials onClick={ch => contact('footer', ch)} />
          </span>
          <Link href="/about">About</Link>
        </nav>
        <div className="frow small label">
          <span>© 2026 Jordanne Dyck</span>
        </div>
      </footer>

      <ProjectPanel project={openProject} opener={opener} onClose={() => setOpenProject(null)} onAsk={askAboutProject} onOpenProject={setOpenProject}
        onTalk={p => {
          // One dialog at a time: the project panel closes, then the concierge opens.
          setOpenProject(null);
          requestAnimationFrame(() => openConcierge(opener, 'project', p));
        }}
      />
      <ConciergePanel
        key={conciergeKey}
        open={conciergeOpen}
        opener={conciergeOpener}
        trigger={conciergeProject ? null : trigger}
        turns={turns}
        project={conciergeProject}
        onClose={() => setConciergeOpen(false)}
      />
      <FilmEffects paused={paused} />
    </div>
  );
}
