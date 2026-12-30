import nodemailer from 'nodemailer';
import * as mailSettingsRepo from '../repositories/mailSettingsRepository.js';
import { decryptSecret } from '../utils/secretBox.js';

// Generic SMTP, so any provider works (Microsoft 365, Gmail, a company mail server, SendGrid/Mailgun SMTP...).
// Where the details come from:
//   1. Saved by an admin in the app (table mail_settings; the password is stored encrypted), else
//   2. environment variables: SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, MAIL_FROM, APP_URL

let transporter = null;
let transporterKey = '';

// Resolves the effective configuration. `configured` is false when host or from address is missing.
export async function getMailConfig() {
  const saved = await mailSettingsRepo.get();
  if (saved?.host) {
    const pass = saved.passwordEnc ? decryptSecret(saved.passwordEnc) : '';
    return {
      source: 'database',
      host: saved.host,
      port: saved.port,
      secure: saved.security === 'ssl',
      requireTLS: saved.security === 'starttls',
      ignoreTLS: saved.security === 'none',
      user: saved.username || '',
      pass: pass ?? '',
      passwordUnreadable: !!saved.passwordEnc && pass === null,
      from: saved.mailFrom,
      appUrl: (saved.appUrl || '').trim(),
      configured: !!saved.mailFrom,
    };
  }
  const secure = String(process.env.SMTP_SECURE).toLowerCase() === 'true';
  const host = process.env.SMTP_HOST || '';
  return {
    source: host ? 'environment' : 'none',
    host,
    port: Number(process.env.SMTP_PORT) || (secure ? 465 : 587),
    secure,
    requireTLS: false,
    ignoreTLS: false,
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    passwordUnreadable: false,
    from: process.env.MAIL_FROM || '',
    appUrl: (process.env.APP_URL || '').trim(),
    configured: !!(host && process.env.MAIL_FROM),
  };
}

function getTransporter(cfg) {
  const key = JSON.stringify([cfg.host, cfg.port, cfg.secure, cfg.requireTLS, cfg.ignoreTLS, cfg.user, cfg.pass]);
  if (transporter && key === transporterKey) return transporter;
  transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTLS,
    ignoreTLS: cfg.ignoreTLS,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  transporterKey = key;
  return transporter;
}

// Sends one message. Throws when the mail server refuses or cannot be reached.
export async function sendMail({ to, subject, text, html }) {
  const cfg = await getMailConfig();
  if (!cfg.configured) {
    throw new Error('Email is not configured: enter the mail server details in Settings > Email Notifications');
  }
  if (cfg.passwordUnreadable) {
    throw new Error('The saved mail password can no longer be read (the server secret changed). Enter the password again in Settings > Email Notifications');
  }
  return getTransporter(cfg).sendMail({ from: cfg.from, to, subject, text, html });
}
