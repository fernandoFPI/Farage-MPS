import pool from '../config/db.js';

function mapRow(r) {
  if (!r) return null;
  return {
    host: r.host,
    port: r.port,
    security: r.security,
    username: r.username ?? '',
    passwordEnc: r.password_enc ?? null,
    mailFrom: r.mail_from,
    appUrl: r.app_url ?? '',
    updatedAt: r.updated_at,
    updatedByUserId: r.updated_by_user_id ?? null,
    updatedByName: r.updated_by_name ?? null,
  };
}

export async function get() {
  const { rows } = await pool.query(
    `SELECT m.*, u.full_name AS updated_by_name
     FROM mail_settings m LEFT JOIN users u ON u.id = m.updated_by_user_id
     WHERE m.id = 1`,
  );
  return mapRow(rows[0]);
}

// passwordEnc: undefined keeps the stored password, null clears it, a string replaces it
export async function save({ host, port, security, username, passwordEnc, mailFrom, appUrl }, userId) {
  await pool.query(
    `INSERT INTO mail_settings (id, host, port, security, username, password_enc, mail_from, app_url, updated_at, updated_by_user_id)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, NOW(), $8)
     ON CONFLICT (id) DO UPDATE SET
       host = $1, port = $2, security = $3, username = $4,
       password_enc = CASE WHEN $9::boolean THEN $5 ELSE mail_settings.password_enc END,
       mail_from = $6, app_url = $7, updated_at = NOW(), updated_by_user_id = $8`,
    [host, port, security, username || null, passwordEnc ?? null, mailFrom, appUrl || null, userId, passwordEnc !== undefined],
  );
  return get();
}

export async function remove() {
  await pool.query('DELETE FROM mail_settings WHERE id = 1');
}
