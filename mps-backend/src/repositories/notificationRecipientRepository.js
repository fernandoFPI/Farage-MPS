import pool from '../config/db.js';

function mapRow(r) {
  const isUser = r.user_id != null;
  return {
    id: r.id,
    isUser,
    userId: r.user_id ?? null,
    // For a registered user the live account email/name is shown, so it follows profile changes
    email: isUser ? r.user_email : r.email,
    name: isUser ? r.user_name : (r.name ?? null),
    roleName: r.role_name ?? null,
    isActive: r.is_active,
    userInactive: isUser ? r.user_is_active === false : false,
    createdAt: r.created_at,
  };
}

const SELECT = `
  SELECT n.id, n.user_id, n.email, n.name, n.is_active, n.created_at,
         u.email AS user_email, u.full_name AS user_name, u.is_active AS user_is_active, ro.name AS role_name
  FROM cycle_notification_recipients n
  LEFT JOIN users u ON u.id = n.user_id
  LEFT JOIN roles ro ON ro.id = u.role_id`;

export async function findAll() {
  const { rows } = await pool.query(`${SELECT} ORDER BY n.created_at ASC`);
  return rows.map(mapRow);
}

export async function findById(id) {
  const { rows } = await pool.query(`${SELECT} WHERE n.id = $1`, [id]);
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function addUser(userId, createdByUserId) {
  const { rows } = await pool.query(
    `INSERT INTO cycle_notification_recipients (user_id, created_by_user_id) VALUES ($1, $2) RETURNING id`,
    [userId, createdByUserId],
  );
  return findById(rows[0].id);
}

export async function addEmail(email, name, createdByUserId) {
  const { rows } = await pool.query(
    `INSERT INTO cycle_notification_recipients (email, name, created_by_user_id) VALUES ($1, $2, $3) RETURNING id`,
    [email, name || null, createdByUserId],
  );
  return findById(rows[0].id);
}

export async function setActive(id, isActive) {
  await pool.query(`UPDATE cycle_notification_recipients SET is_active = $2 WHERE id = $1`, [id, isActive]);
  return findById(id);
}

export async function remove(id) {
  const { rowCount } = await pool.query(`DELETE FROM cycle_notification_recipients WHERE id = $1`, [id]);
  return rowCount > 0;
}

// Addresses that should receive the next notification: active entries only, a registered user
// only while their account is active and has an email.
export async function findActiveAddresses() {
  const { rows } = await pool.query(`
    SELECT COALESCE(u.email, n.email) AS email, COALESCE(u.full_name, n.name) AS name
    FROM cycle_notification_recipients n
    LEFT JOIN users u ON u.id = n.user_id
    WHERE n.is_active
      AND (n.user_id IS NULL OR u.is_active IS NOT FALSE)
      AND COALESCE(u.email, n.email) IS NOT NULL`);
  const seen = new Set();
  return rows.filter(r => {
    const k = r.email.trim().toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
