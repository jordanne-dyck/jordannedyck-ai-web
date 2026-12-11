// Cut-offs used by the dashboard and the "what to fix" list.
// Change them here only; every query and page reads these.

// The two match cut-offs are set from prod's distribution of top_similarity
// (the best chunk's score): 149 answered prod turns, 2026-09-12 to 2026-12-11,
// p10 / p50 / p90 = 0.689 / 0.720 / 0.754, measured 2026-12-11. They replace
// the 0.8 / 0.7 placeholders of 2026-10-14. Re-measure after any re-embed: a
// new index moves the whole distribution.
// Best chunk at or above this (about p90) counts as a strong knowledge-base match.
export const STRONG_MATCH = 0.74;
// Best chunk below this (p10) counts as a weak match (probably a KB gap).
export const WEAK_MATCH = 0.69;

// Still the placeholders of 2026-10-14, not yet set from prod data.
// A search slower than this is flagged as slow.
export const SLOW_SEARCH_MS = 2000;
// A follow-up this soon after an answer, worded like the question before it,
// counts as a rephrase (the first answer probably missed).
export const REPHRASE_SECONDS = 60;

// Quality alerts over the last 24 hours, read by the Checkly abuse check via
// /api/health?deep=1 (quality24h.breaches). Also placeholders. Nothing alerts
// until at least QUALITY_MIN_ANSWERED questions were answered, so one bad
// turn on a quiet day does not page anyone.
export const QUALITY_MIN_ANSWERED = 5;
export const QUALITY_MAX_EMPTY_RATE = 0.3;
export const QUALITY_MAX_GAP_RATE = 0.4;
export const QUALITY_MAX_NOT_GROUNDED_RATE = 0.2;

// Spend this calendar month (UTC) at or above this raises the admin banner and
// fails the Checkly abuse check. Estimated from token counts for jordbot
// traffic only, so it reads lower than OpenAI's bill, which also covers evals.
export const MONTHLY_SPEND_ALERT_USD = 10;
