'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { OWNER_COOKIE } from '@/lib/visit';
import { redirect } from 'next/navigation';
import { adminLogin, adminLogout, isAdminAuthed } from '@/lib/auth';
import { clearSuspectedBot, recordNotify, setLeadStatus } from '@/lib/lead-store';
import { isLeadId, isLeadStatus } from '@/lib/leads';
import { purposeOf, REPLY_TIME } from '@/lib/concierge';
import { notifyLead } from '@/lib/notify';
import { claimLoginAttempt, currentIpHash, settleLoginAttempt } from '@/lib/admin-login-limit';

export async function loginAction(formData: FormData) {
  const ipHash = await currentIpHash();
  // Claimed and counted before the password, so a locked-out IP learns nothing
  // from guessing, and parallel guesses can't all slip under the limit.
  const claim = await claimLoginAttempt(ipHash);
  if (claim.locked) {
    redirect('/dashboard/admin?error=locked');
  }
  const password = String(formData.get('password') ?? '');
  const ok = await adminLogin(password);
  await settleLoginAttempt(claim, ok);
  if (!ok) {
    redirect('/dashboard/admin?error=1');
  }
  redirect('/dashboard/admin');
}

export async function logoutAction() {
  await adminLogout();
  redirect('/dashboard/admin');
}

// /dashboard/admin/traffic: leave this browser out of the traffic counts, or
// count it again. Sets jb_owner for a year; /api/visit marks its rows is_owner.
// Visits from before the cookie was set stay counted.
export async function setOwnerAction(formData: FormData) {
  if (!(await isAdminAuthed())) redirect('/dashboard/admin');
  const jar = await cookies();
  if (formData.get('exclude') === '1') {
    jar.set(OWNER_COOKIE, '1', { httpOnly: true, sameSite: 'lax', secure: true, maxAge: 60 * 60 * 24 * 365, path: '/' });
  } else {
    jar.delete(OWNER_COOKIE);
  }
  revalidatePath('/dashboard/admin/traffic');
}

// /dashboard/admin/leads: a lead's status. Checked here too, since a server
// action can be called without the page.
export async function setLeadStatusAction(formData: FormData) {
  if (!(await isAdminAuthed())) redirect('/dashboard/admin');
  const id = String(formData.get('id') ?? '');
  const status = formData.get('status');
  if (!isLeadId(id) || !isLeadStatus(status)) return;
  await setLeadStatus(id, status);
  revalidatePath('/dashboard/admin/leads');
}

// /dashboard/admin/leads: "Not a bot" on a lead the trap caught (lib/leads.ts
// TRAP_FIELD). Clears the flag, then sends the two emails the route held back:
// the copy to Jordanne and the visitor's confirmation.
export async function clearSuspectedBotAction(formData: FormData) {
  if (!(await isAdminAuthed())) redirect('/dashboard/admin');
  const id = String(formData.get('id') ?? '');
  if (!isLeadId(id)) return;
  const lead = await clearSuspectedBot(id);
  if (lead) {
    const sent = await notifyLead(
      { id, name: lead.name, email: lead.email, note: lead.note, purposeLabel: purposeOf(lead.purpose)?.label ?? null, project: lead.project },
      { replyTime: REPLY_TIME, synthetic: false },
    );
    await recordNotify(id, sent);
    if (sent.error) console.error('Lead notify failed:', id, sent.error);
  }
  revalidatePath('/dashboard/admin/leads');
}
