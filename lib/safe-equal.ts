import { createHash, timingSafeEqual } from 'crypto';

// Constant-time string comparison for secrets (admin password, monitor token).
// Both sides are hashed first, so the comparison takes the same time whatever
// their lengths: an early return on a length mismatch would tell a caller how
// long the secret is (JOA.14).
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
