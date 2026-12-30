import crypto from 'crypto';

// Encrypts small secrets (the SMTP password) for storage in the database.
// AES-256-GCM; the key is derived from JWT_SECRET, so no extra server setting is needed.
// If JWT_SECRET changes, old values can no longer be decrypted and must be entered again.

function key() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set');
  return Buffer.from(crypto.hkdfSync('sha256', secret, 'mps-secret-box', 'mail-settings-v1', 32));
}

export function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64')}`;
}

// Returns the plain text, or null when the value cannot be decrypted (wrong key / corrupted)
export function decryptSecret(stored) {
  try {
    if (!stored?.startsWith('v1:')) return null;
    const raw = Buffer.from(stored.slice(3), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
