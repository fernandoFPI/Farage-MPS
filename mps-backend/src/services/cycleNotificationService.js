import * as cycleRepo from '../repositories/billingCycleRepository.js';
import * as eventRepo from '../repositories/cycleEventRepository.js';
import * as recipientRepo from '../repositories/notificationRecipientRepository.js';
import * as settingsRepo from '../repositories/systemSettingsRepository.js';
import * as mailSettingsRepo from '../repositories/mailSettingsRepository.js';
import { getMailConfig, sendMail } from './emailService.js';
import { encryptSecret } from '../utils/secretBox.js';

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

function cycleLink(appUrl, cycleId) {
  const base = (appUrl || '').trim().replace(/\/+$/, '');
  return base ? `${base}/billing-cycles/${cycleId}` : null;
}

// ── Message ─────────────────────────────────────────────────────────────────

function buildCycleMessage(cycle, confirmedByName, appUrl) {
  const customer = cycle.contract?.customer?.name?.trim() ?? 'Unknown customer';
  const contractNo = cycle.contract?.officialContractNumber || cycle.contract?.contractNumber || '';
  // cycleName's month comes padded from TO_CHAR ("August    2026"), so collapse the spaces
  const period = (cycle.cycleName?.split('—')[1] ?? '').replace(/\s+/g, ' ').trim();
  const range = [fmtDay(cycle.periodStart), fmtDay(cycle.periodEnd)].filter(Boolean).join(' to ');
  const link = cycleLink(appUrl, cycle.id);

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

    const cfg = await getMailConfig();
    if (!cfg.configured || cfg.passwordUnreadable) {
      await eventRepo.add(cycleId, 'notification_failed', confirmedByUserId, {
        recipients: recipients.length,
        error: cfg.passwordUnreadable ? 'The saved mail password must be entered again' : 'Email is not configured',
      });
      return { skipped: 'not_configured' };
    }

    const cycle = await cycleRepo.findById(cycleId);
    if (!cycle) return { skipped: 'cycle_not_found' };
    const message = buildCycleMessage(cycle, cycle.confirmedByName, cfg.appUrl);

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
  const cfg = await getMailConfig();
  return {
    enabled,
    configured: cfg.configured && !cfg.passwordUnreadable,
    from: cfg.from || null,
    linkConfigured: !!cfg.appUrl,
    source: cfg.source,
    passwordUnreadable: cfg.passwordUnreadable,
  };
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

// Sends a sample message (tagged [TEST]) to the address the admin typed, or to the admin's own account email.
// Admin-only; the fixed sample text is the only thing that can be sent.
export async function sendTestEmail(admin, to) {
  const cfg = await getMailConfig();
  if (!cfg.configured) throw httpError(400, 'Email is not configured yet. Enter the mail server details first.');
  if (cfg.passwordUnreadable) throw httpError(400, 'The saved mail password must be entered again.');
  const target = String(to ?? '').trim() || admin?.email;
  if (!target) throw httpError(400, 'Enter the email address to send the test to');
  if (!EMAIL_RE.test(target)) throw httpError(400, 'Enter a valid email address to send the test to');
  const message = buildCycleMessage(
    {
      id: '00000000-0000-0000-0000-000000000000',
      cycleName: 'Example Customer — December 2026',
      contract: { customer: { name: 'Example Customer' }, contractNumber: 'TEST-001' },
      periodStart: new Date(), periodEnd: new Date(),
    },
    admin.fullName,
    cfg.appUrl,
  );
  let info;
  try {
    info = await sendMail({ to: target, ...message, subject: `[TEST] ${message.subject}` });
  } catch (err) {
    throw httpError(502, `The mail server rejected the message: ${String(err.message).slice(0, 200)}`);
  }
  // What the mail server actually answered, to help trace a message that never arrives.
  // "Accepted" only means the server took the message, not that it reached the inbox.
  return {
    sentTo: target,
    host: cfg.host,
    port: cfg.port,
    envelopeFrom: info?.envelope?.from ?? null,
    accepted: info?.accepted ?? [],
    rejected: info?.rejected ?? [],
    messageId: info?.messageId ?? null,
    serverReply: String(info?.response ?? '').slice(0, 300),
  };
}

// ── Mail server settings (admin) ────────────────────────────────────────────

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const FROM_RE = /[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/;
const SECURITY = ['starttls', 'ssl', 'none'];

// What the settings form shows. The password is never included, only whether one is saved.
export async function getMailSettings() {
  const cfg = await getMailConfig();
  const saved = cfg.source === 'database' ? await mailSettingsRepo.get() : null;
  return {
    source: cfg.source,
    host: cfg.host,
    port: cfg.port,
    security: cfg.secure ? 'ssl' : (cfg.ignoreTLS ? 'none' : 'starttls'),
    username: cfg.user,
    hasPassword: cfg.source === 'database' ? !!saved?.passwordEnc : !!cfg.pass,
    passwordUnreadable: cfg.passwordUnreadable,
    from: cfg.from,
    appUrl: cfg.appUrl,
    updatedAt: saved?.updatedAt ?? null,
    updatedByName: saved?.updatedByName ?? null,
  };
}

export async function saveMailSettings(body, adminId) {
  const b = body ?? {};
  const host = String(b.host ?? '').trim();
  const port = Number(b.port);
  const security = String(b.security ?? 'starttls');
  const username = String(b.username ?? '').trim();
  const mailFrom = String(b.from ?? '').trim();
  const appUrl = String(b.appUrl ?? '').trim();

  if (!host || host.length > 255 || !HOST_RE.test(host)) throw httpError(400, 'Enter the mail server address, for example smtp.office365.com');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'Port must be a number between 1 and 65535');
  if (!SECURITY.includes(security)) throw httpError(400, 'Choose a security type');
  if (username.length > 255) throw httpError(400, 'Username is too long');
  if (!mailFrom || mailFrom.length > 255 || /[\r\n]/.test(mailFrom) || !FROM_RE.test(mailFrom)) {
    throw httpError(400, 'Enter a valid "From" address, for example billing@company.com');
  }
  if (appUrl && (appUrl.length > 255 || !/^https?:\/\/[^\s]+$/i.test(appUrl))) {
    throw httpError(400, 'The app address must start with https:// (or http://)');
  }

  let passwordEnc; // undefined = keep the saved password
  if (b.clearPassword === true) passwordEnc = null;
  else if (typeof b.password === 'string' && b.password !== '') passwordEnc = encryptSecret(b.password);

  await mailSettingsRepo.save({ host, port, security, username, passwordEnc, mailFrom, appUrl }, adminId);
  return getMailSettings();
}

// Forget the saved details; the server falls back to its environment variables
export async function resetMailSettings() {
  await mailSettingsRepo.remove();
  return getMailSettings();
}
