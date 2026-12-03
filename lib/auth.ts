import { cookies } from 'next/headers';
import { safeEqual } from './safe-equal';
import { ADMIN_TOKEN_MAX_AGE_S, issueAdminToken, verifyAdminToken } from './admin-token';

const COOKIE = 'jb_admin';
const MAX_AGE = ADMIN_TOKEN_MAX_AGE_S; // 12h, also enforced on the server (lib/admin-token.ts)

// The cookie carries its issue time, signed with the password, so it can be
// verified without a session table. If DASHBOARD_ADMIN_PASSWORD rotates, all
// existing cookies become invalid automatically.
export async function isAdminAuthed(): Promise<boolean> {
  const password = process.env.DASHBOARD_ADMIN_PASSWORD;
  if (!password) return false;
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (!token) return false;
  return verifyAdminToken(token, password);
}

export async function adminLogin(submitted: string): Promise<boolean> {
  const password = process.env.DASHBOARD_ADMIN_PASSWORD;
  if (!password) return false;
  if (!safeEqual(submitted, password)) return false;
  const jar = await cookies();
  jar.set(COOKIE, issueAdminToken(password), {
    httpOnly: true,
    sameSite: 'lax',
    secure: true,
    maxAge: MAX_AGE,
    path: '/',
  });
  return true;
}

export async function adminLogout(): Promise<void> {
  const jar = await cookies();
  jar.delete(COOKIE);
}
