// Unit tests for the admin cookie (lib/admin-token.ts) and safeEqual: npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { register } from 'node:module';

// lib/ imports siblings without an extension; add .ts, as in monitor.test.mjs.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('./') && !/\\.[cm]?[jt]s$/.test(spec) && ctx.parentURL?.includes('/lib/')) {
    return next(spec + '.ts', ctx);
  }
  return next(spec, ctx);
}`),
);

const { issueAdminToken, verifyAdminToken, ADMIN_TOKEN_MAX_AGE_S } = await import('../lib/admin-token.ts');
const { safeEqual } = await import('../lib/safe-equal.ts');

const PW = 'test-password';
const T = Date.UTC(2026, 11, 3, 12);
const HOUR = 3_600_000;

test('a fresh token verifies, and two logins get different cookies', () => {
  const a = issueAdminToken(PW, T);
  assert.equal(verifyAdminToken(a, PW, T), true);
  assert.notEqual(a, issueAdminToken(PW, T + 1000));
});

test('the server rejects a token 12 hours after issue (JOA.14)', () => {
  const t = issueAdminToken(PW, T);
  assert.equal(ADMIN_TOKEN_MAX_AGE_S, 12 * 3600);
  assert.equal(verifyAdminToken(t, PW, T + 12 * HOUR), true);
  assert.equal(verifyAdminToken(t, PW, T + 12 * HOUR + 1), false);
});

test('a token from the future, a moved issue time, or another password is rejected', () => {
  assert.equal(verifyAdminToken(issueAdminToken(PW, T + 2 * 60_000), PW, T), false);
  const [, sig] = issueAdminToken(PW, T).split('.');
  assert.equal(verifyAdminToken(`${T + HOUR}.${sig}`, PW, T + HOUR), false);
  assert.equal(verifyAdminToken(issueAdminToken('other', T), PW, T), false);
});

test('the pre-2026-12 cookie, HMAC(password, "admin-ok"), no longer verifies', () => {
  const old = createHmac('sha256', PW).update('admin-ok').digest('hex');
  assert.equal(verifyAdminToken(old, PW, T), false);
  assert.equal(verifyAdminToken('', PW, T), false);
  assert.equal(verifyAdminToken('garbage.value', PW, T), false);
});

test('safeEqual compares strings of any length without throwing', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual('', 'x'), false);
});
