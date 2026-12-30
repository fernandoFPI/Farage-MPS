import nodemailer from 'nodemailer';

// Generic SMTP, so any provider works (Microsoft 365, Gmail, a company mail server, SendGrid/Mailgun SMTP...).
// Configured only through environment variables; credentials are never stored in the database.
//   SMTP_HOST     required   e.g. smtp.office365.com
//   SMTP_PORT     optional   default 587 (465 for implicit TLS)
//   SMTP_SECURE   optional   "true" = implicit TLS (port 465). Default: STARTTLS when the server offers it.
//   SMTP_USER / SMTP_PASS    optional (some internal relays need no login)
//   MAIL_FROM     required   e.g. "MPS Billing <billing@company.com>"
//   APP_URL       optional   public address of the app, used for the link in the email

let transporter = null;
let transporterKey = '';

export function isMailConfigured() {
  return !!(process.env.SMTP_HOST && process.env.MAIL_FROM);
}

export function getMailFrom() {
  return process.env.MAIL_FROM || null;
}

function getTransporter() {
  const key = [process.env.SMTP_HOST, process.env.SMTP_PORT, process.env.SMTP_SECURE, process.env.SMTP_USER].join('|');
  if (transporter && key === transporterKey) return transporter;
  const secure = String(process.env.SMTP_SECURE).toLowerCase() === 'true';
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || (secure ? 465 : 587),
    secure,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? '' } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  transporterKey = key;
  return transporter;
}

// Sends one message. Throws when the mail server refuses or cannot be reached.
export async function sendMail({ to, subject, text, html }) {
  if (!isMailConfigured()) {
    throw new Error('Email is not configured on the server (SMTP_HOST / MAIL_FROM are missing)');
  }
  return getTransporter().sendMail({ from: process.env.MAIL_FROM, to, subject, text, html });
}
