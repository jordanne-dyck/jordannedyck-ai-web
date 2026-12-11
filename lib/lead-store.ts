import { pool } from './db';
import type { NotifyResult } from './notify';
import {
  leadStats,
  overLeadLimit,
  SUSPECTED_BOT_ERROR,
  SUSPECTED_BOT_PER_DAY,
  type LeadInput,
  type LeadRow,
  type LeadStats,
  type LeadStatus,
} from './leads';

// Database side of the concierge leads (lib/leads.ts, db/schema.sql `leads`).

// Whether leads.suspected_bot exists. Dev has it; prod gets it with Peter's
// next migration. Until then a suspected-bot lead is recognised by its
// notify_error (SUSPECTED_BOT_ERROR), which it is stored with either way.
// Found: kept for good. Missing: checked again after 5 minutes, so the
// migration is picked up without a restart.
let hasSuspectedColumn: boolean | null = null;
let checkedAt = 0;

async function suspectedColumn(): Promise<boolean> {
  if (hasSuspectedColumn === true) return true;
  if (hasSuspectedColumn === false && Date.now() - checkedAt < 5 * 60_000) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'leads' AND column_name = 'suspected_bot'`,
  );
  hasSuspectedColumn = rows.length > 0;
  checkedAt = Date.now();
  return hasSuspectedColumn;
}

// SQL that is TRUE for a suspected-bot lead, for a WHERE or a SELECT on `leads`.
// With the column, the marker still counts: a lead trapped in the minutes
// between the migration and this process noticing the column has only the
// marker. Clearing a lead removes both.
export async function suspectedBotSql(): Promise<string> {
  const marker = `COALESCE(notify_error = '${SUSPECTED_BOT_ERROR}', FALSE)`;
  return (await suspectedColumn()) ? `(suspected_bot OR ${marker})` : marker;
}

export type InsertLeadResult =
  | { ok: true; id: string }
  | { ok: false; limit: 'visitor' | 'email' | 'site' | 'suspected_bot' };

// Counts and insert in one transaction, under an advisory lock, so two
// requests at once can't both slip under a limit. A synthetic lead (the
// monitoring check, x-monitor-token) skips the limits, isn't counted by them,
// and is deleted after 7 days by the next synthetic insert.
//
// A suspected-bot lead (lead.suspectedBot) is stored flagged, with
// notify_error SUSPECTED_BOT_ERROR. It is not counted by the visitor, email and
// site limits, so the trap can't use up a person's allowance, and has its own
// site-wide cap, SUSPECTED_BOT_PER_DAY; past it the result is
// limit 'suspected_bot' and nothing is stored.
export async function insertLead(
  lead: LeadInput,
  ipHash: string,
  opts: { synthetic?: boolean } = {},
): Promise<InsertLeadResult> {
  const synthetic = opts.synthetic === true;
  const column = await suspectedColumn();
  const suspect = await suspectedBotSql();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('leads_insert'))");
    if (synthetic) {
      await client.query(`DELETE FROM leads WHERE is_synthetic AND created_at < NOW() - INTERVAL '7 days'`);
    }
    const { rows } = await client.query<{ visitor: number; email: number; site: number; suspected: number }>(
      `SELECT COUNT(*) FILTER (WHERE ip_hash = $1 AND NOT ${suspect})::int AS visitor,
              COUNT(*) FILTER (WHERE email = $2 AND NOT ${suspect})::int   AS email,
              COUNT(*) FILTER (WHERE NOT ${suspect})::int                  AS site,
              COUNT(*) FILTER (WHERE ${suspect})::int                      AS suspected
         FROM leads
        WHERE created_at > NOW() - INTERVAL '24 hours' AND NOT is_synthetic`,
      [ipHash, lead.email],
    );
    const counts = rows[0] ?? { visitor: 0, email: 0, site: 0, suspected: 0 };
    const limit = synthetic
      ? null
      : lead.suspectedBot
        ? counts.suspected >= SUSPECTED_BOT_PER_DAY ? 'suspected_bot' as const : null
        : overLeadLimit(counts);
    if (limit) {
      await client.query('ROLLBACK');
      return { ok: false, limit };
    }
    const values = [
      lead.name, lead.email, lead.purpose, lead.project, lead.note, lead.draftedBy, lead.edited, ipHash, synthetic,
      lead.suspectedBot ? SUSPECTED_BOT_ERROR : null,
    ];
    const ins = await client.query<{ id: string }>(
      column
        ? `INSERT INTO leads (name, email, purpose, project, note, drafted_by, edited, consent_at, ip_hash, is_synthetic, notify_error, suspected_bot)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, $9, $10, $11)
           RETURNING id::text`
        : `INSERT INTO leads (name, email, purpose, project, note, drafted_by, edited, consent_at, ip_hash, is_synthetic, notify_error)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, $9, $10)
           RETURNING id::text`,
      column ? [...values, lead.suspectedBot] : values,
    );
    await client.query('COMMIT');
    return { ok: true, id: ins.rows[0].id };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

type DbLead = {
  id: string;
  created_at: Date;
  name: string;
  email: string;
  purpose: string | null;
  project: string | null;
  note: string;
  drafted_by: string | null;
  edited: boolean;
  status: LeadStatus;
  status_at: Date | null;
  replied_at: Date | null;
  notified_at: Date | null;
  notify_error: string | null;
  suspected_bot: boolean;
};

const toRow = (r: DbLead): LeadRow => ({
  id: r.id,
  createdAt: r.created_at.toISOString(),
  name: r.name,
  email: r.email,
  purpose: r.purpose,
  project: r.project,
  note: r.note,
  draftedBy: r.drafted_by,
  edited: r.edited,
  status: r.status,
  statusAt: r.status_at?.toISOString() ?? null,
  repliedAt: r.replied_at?.toISOString() ?? null,
  notifiedAt: r.notified_at?.toISOString() ?? null,
  notifyError: r.notify_error,
  suspectedBot: r.suspected_bot,
});

// Every real lead still held: the table is small (a 30-a-day cap, kept 365
// days). Synthetic leads from the monitoring check are left out. Suspected-bot
// leads are listed, but left out of the pilot numbers until cleared.
export async function getLeads(): Promise<{ rows: LeadRow[]; stats: LeadStats }> {
  const suspect = await suspectedBotSql();
  const { rows } = await pool.query<DbLead>(
    `SELECT id::text, created_at, name, email, purpose, project, note, drafted_by, edited,
            status, status_at, replied_at, notified_at, notify_error, ${suspect} AS suspected_bot
       FROM leads
      WHERE NOT is_synthetic
      ORDER BY created_at DESC`,
  );
  const leads = rows.map(toRow);
  return { rows: leads, stats: leadStats(leads.filter((l) => !l.suspectedBot)) };
}

// "Not a bot" in /dashboard/admin/leads: clears the flag and returns what the
// two emails need, or null if the lead isn't (or is no longer) suspected. One
// UPDATE, so a double click can't send the emails twice. notify_error is
// cleared too; the caller records the send with recordNotify().
export async function clearSuspectedBot(
  id: string,
): Promise<{ name: string; email: string; note: string; purpose: string | null; project: string | null } | null> {
  const column = await suspectedColumn();
  const suspect = await suspectedBotSql();
  const { rows } = await pool.query<{ name: string; email: string; note: string; purpose: string | null; project: string | null }>(
    `UPDATE leads
        SET notify_error = NULL${column ? ', suspected_bot = FALSE' : ''}
      WHERE id = $1 AND NOT is_synthetic AND ${suspect}
      RETURNING name, email, note, purpose, project`,
    [id],
  );
  return rows[0] ?? null;
}

// The first move off 'new' is her reply, and fixes the reply time.
export async function setLeadStatus(id: string, status: LeadStatus): Promise<void> {
  await pool.query(
    `UPDATE leads
        SET status = $2,
            status_at = NOW(),
            replied_at = CASE WHEN replied_at IS NULL AND $2 <> 'new' THEN NOW() ELSE replied_at END
      WHERE id = $1`,
    [id, status],
  );
}

// The visitor (jb_sid) who sent a lead, for the traffic dashboard's conversion
// count. A separate statement, not part of the insert: until the migration adds
// leads.session_id this fails, and the lead itself must not.
export async function linkLeadVisitor(id: string, sessionId: string): Promise<void> {
  try {
    await pool.query(`UPDATE leads SET session_id = $2 WHERE id = $1`, [id, sessionId]);
  } catch (err) {
    console.warn('lead visitor link skipped:', (err as Error).message);
  }
}

// What lib/notify.ts notifyLead() did for a lead. notified_at and confirmed_at
// are set once and kept; notify_error holds the latest failure, or NULL.
export async function recordNotify(id: string, r: NotifyResult): Promise<void> {
  await pool.query(
    `UPDATE leads
        SET notified_at  = CASE WHEN $2 THEN COALESCE(notified_at, NOW()) ELSE notified_at END,
            confirmed_at = CASE WHEN $3 THEN COALESCE(confirmed_at, NOW()) ELSE confirmed_at END,
            notify_error = $4
      WHERE id = $1`,
    [id, r.notified, r.confirmed, r.error],
  );
}

// For /api/health?deep=1 and the Checkly lead checks. `unnotified`: real leads
// still New whose email to Jordanne never went out, 10 minutes on. Moving one
// off New clears it, so it stops alerting once she has dealt with it.
// Suspected-bot leads are counted apart (`suspectedBot24h`), not as real leads
// and not as unnotified: their email is held back by design. A rise in
// suspectedBot24h means the trap may be catching people.
export type LeadPipelineStats = {
  real24h: number;
  synthetic24h: number;
  syntheticNotified24h: number;
  unnotified: number;
  suspectedBot24h: number;
};

export async function getLeadPipelineStats(): Promise<LeadPipelineStats> {
  const suspect = await suspectedBotSql();
  const { rows } = await pool.query<LeadPipelineStats>(
    `SELECT COUNT(*) FILTER (WHERE NOT is_synthetic AND NOT ${suspect}
                               AND created_at > NOW() - INTERVAL '24 hours')::int                      AS "real24h",
            COUNT(*) FILTER (WHERE is_synthetic AND created_at > NOW() - INTERVAL '24 hours')::int     AS "synthetic24h",
            COUNT(*) FILTER (WHERE is_synthetic AND notified_at IS NOT NULL
                               AND created_at > NOW() - INTERVAL '24 hours')::int                      AS "syntheticNotified24h",
            COUNT(*) FILTER (WHERE NOT is_synthetic AND NOT ${suspect} AND notified_at IS NULL AND status = 'new'
                               AND created_at < NOW() - INTERVAL '10 minutes')::int                    AS unnotified,
            COUNT(*) FILTER (WHERE NOT is_synthetic AND ${suspect}
                               AND created_at > NOW() - INTERVAL '24 hours')::int                      AS "suspectedBot24h"
       FROM leads`,
  );
  return rows[0];
}
