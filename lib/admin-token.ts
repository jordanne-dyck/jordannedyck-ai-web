import { createHmac } from 'crypto';
import { safeEqual } from './safe-equal';

// The admin cookie: "<issued-at ms>.<HMAC(password, 'admin-ok:' + issued-at)>".
// The server rejects it 12 hours after issue, whatever the browser does with
// maxAge, so a copied cookie stops working on its own. Rotating
// DASHBOARD_ADMIN_PASSWORD still invalidates every cookie at once.
// Before 2026-12 the cookie was HMAC(password, 'admin-ok') with no time in it
// (JOA.14); those cookies fail to parse, so each holder logs in once more.
export const ADMIN_TOKEN_MAX_AGE_S = 60 * 60 * 12;
// Allowance for a clock that runs slightly behind the one that issued it.
const SKEW_MS = 60_000;

function mac(password: string, issuedAt: number): string {
  return createHmac('sha256', password).update(`admin-ok:${issuedAt}`).digest('hex');
}

export function issueAdminToken(password: string, now = Date.now()): string {
  return `${now}.${mac(password, now)}`;
}

export function verifyAdminToken(token: string, password: string, now = Date.now()): boolean {
  const m = /^(\d{1,15})\.([0-9a-f]{64})$/.exec(token);
  if (!m) return false;
  const issuedAt = Number(m[1]);
  if (issuedAt > now + SKEW_MS) return false;
  if (now - issuedAt > ADMIN_TOKEN_MAX_AGE_S * 1000) return false;
  return safeEqual(m[2], mac(password, issuedAt));
}
