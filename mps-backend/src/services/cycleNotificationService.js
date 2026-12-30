import * as cycleRepo from '../repositories/billingCycleRepository.js';
import * as eventRepo from '../repositories/cycleEventRepository.js';
import * as recipientRepo from '../repositories/notificationRecipientRepository.js';
import * as settingsRepo from '../repositories/systemSettingsRepository.js';
import { isMailConfigured, sendMail, getMailFrom } from './emailService.js';

export const ENABLED_SETTING = 'cycle_confirm_email_enabled';

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtDay(d) {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function cycleLink(cycleId) {
  const base = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  return base ? `${base}/billing-cycles/${cycleId}` : null;
}

// ── Message ─────────────────────────────────────────────────────────────────

function buildCycleMessage(cycle, confirmedByName) {
  const customer = cycle.contract?.customer?.name?.trim() ?? 'Unknown customer';
  const contractNo = cycle.contract?.officialContractNumber || cycle.contract?.contractNumber || '';
  // cycleName's month comes padded from TO_CHAR ("August    2026"), so collapse the spaces
  const period = (cycle.cycleName?.split('—')[1] ?? '').replace(/\s+/g, ' ').trim();
  const range = [fmtDay(cycle.periodStart), fmtDay(cycle.periodEnd)].filter(Boolean).join(' to ');
  const link = cycleLink(cycle.id);

  const rows = [
    ['Customer', customer],
    ['Contract', contractNo],
    ['Cycle', period],
    ['Period', range],
    ['Confirmed by', confirmedByName || ''],
  ].filter(([, v]) => v);

  const text = [
    'A billing cycle has been confirmed and is ready to issue.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(link ? ['', `Open the cycle: ${link}`] : []),
    '',
    '— MPS Billing (automatic notification)',
  ].join('\n');

  const html = `<!DOCTYPE html><html><body style="font-family:Segoe UI,Arial,sans-serif;color:#1f2937;font-size:14px">
<p style="font-size:16px;margin:0 0 12px"><strong>Billing cycle confirmed — ready to issue</strong></p>
<table style="border-collapse:collapse">
${rows.map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#6b7280">${escapeHtml(k)}</td><td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>`).join('\n')}
</table>
${link ? `<p style="margin:16px 0"><a href="${escapeHtml(link)}" style="background:#2563eb;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none">Open the cycle</a></p>` : ''}
<p style="color:#9ca3af;font-size:12px;margin-top:24px">MPS Billing — automatic notification</p>
</body></html>`;

  return { subject: `Cycle confirmed — ${customer}${period ? ` · ${period}` : ''}`, text, html };
}

// ── Sending (called after a cycle is confirmed; never throws) ───────────────

export async function notifyCycleConfirmed(cycleId, confirmedByUserId) {
  try {
    const enabled = (await settingsRepo.get(ENABLED_SETTING))?.value !== 'false';
    if (!enabled) return { skipped: 'disabled' };

    const recipients = await recipientRepo.findActiveAddresses();
    if (recipients.length === 0) return { skipped: 'no_recipients' };

    if (!isMailConfigured()) {
      await eventRepo.add(cycleId, 'notification_failed', confirmedByUserId, {
        recipients: recipients.length,
        error: 'Email is not configured on the server',
      });
      return { skipped: 'not_configured' };
    }

    const cycle = await cycleRepo.findById(cycleId);
    if (!cycle) return { skipped: 'cycle_not_found' };
    const message = buildCycleMessage(cycle, cycle.confirmedByName);

    // One message per recipient so addresses are not exposed to each other
    const results = await Promise.allSettled(recipients.map(r => sendMail({ to: r.email, ...message })));
    const failed = [];
    results.forEach((res, i) => {
      if (res.status === 'rejected') failed.push({ email: recipients[i].email, error: String(res.reason?.message ?? res.reason).slice(0, 200) });
    });
    const sent = recipients.length - failed.length;

    await eventRepo.add(cycleId, sent > 0 ? 'notification_sent' : 'notification_failed', confirmedByUserId, {
      sent,
      failed: failed.length,
      ...(failed.length ? { failures: failed } : {}),
    });
    if (failed.length) console.error(`[cycle-email] cycle ${cycleId}: ${failed.length} of ${recipients.length} failed`, failed);
    return { sent, failed: failed.length };
  } catch (err) {
    console.error('[cycle-email] notification failed:', err.message);
    return { error: err.message };
  }
}

// ── Recipient management (admin) ────────────────────────────────────────────

export async function getStatus() {
  const enabled = (await settingsRepo.get(ENABLED_SETTING))?.value !== 'false';
  return { enabled, configured: isMailConfigured(), from: getMailFrom(), linkConfigured: !!(process.env.APP_URL || '').trim() };
}

export const listRecipients = () => recipientRepo.findAll();

export async function addRecipient({ userId, email, name }, adminId) {
  try {
    if (userId) return await recipientRepo.addUser(userId, adminId);
    const clean = String(email ?? '').trim();
    if (!EMAIL_RE.test(clean)) throw httpError(400, 'Enter a valid email address');
    return await recipientRepo.addEmail(clean, String(name ?? '').trim().slice(0, 255), adminId);
  } catch (err) {
    if (err.code === '23505') throw httpError(409, 'This person is already on the list');
    if (err.code === '23503') throw httpError(404, 'User not found');
    throw err;
  }
}

export async function setRecipientActive(id, isActive) {
  const row = await recipientRepo.setActive(id, isActive);
  if (!row) throw httpError(404, 'Recipient not found');
  return row;
}

export async function removeRecipient(id) {
  if (!(await recipientRepo.remove(id))) throw httpError(404, 'Recipient not found');
}

// Sends a sample to the admin's own address only, so the endpoint cannot be used to mail anyone else
export async function sendTestEmail(admin) {
  if (!isMailConfigured()) throw httpError(400, 'Email is not configured on the server yet (SMTP_HOST / MAIL_FROM)');
  if (!admin?.email) throw httpError(400, 'Your account has no email address');
  const message = buildCycleMessage(
    {
      id: '00000000-0000-0000-0000-000000000000',
      cycleName: 'Example Customer — December 2026',
      contract: { customer: { name: 'Example Customer' }, contractNumber: 'TEST-001' },
      periodStart: new Date(), periodEnd: new Date(),
    },
    admin.fullName,
  );
  try {
    await sendMail({ to: admin.email, ...message, subject: `[TEST] ${message.subject}` });
  } catch (err) {
    throw httpError(502, `The mail server rejected the message: ${String(err.message).slice(0, 200)}`);
  }
  return { sentTo: admin.email };
}
