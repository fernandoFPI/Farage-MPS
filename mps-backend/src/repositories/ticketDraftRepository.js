import pool from '../config/db.js';

const REFUSED_COLUMNS = `d.refused_at, d.refused_reason, d.refused_by_user_id, ru.full_name AS refused_by_name`;
const REFUSED_JOIN = `LEFT JOIN users ru ON ru.id = d.refused_by_user_id`;

function refusalOf(r) {
  return {
    refusedAt: r.refused_at ?? null,
    refusedReason: r.refused_reason ?? null,
    refusedByUserId: r.refused_by_user_id ?? null,
    refusedByName: r.refused_by_name ?? null,
  };
}

// List view: never returns the payload (it carries base64 photos).
export async function findSummariesByCycle(billingCycleId) {
  const { rows } = await pool.query(
    `SELECT d.id, d.printer_id, d.saved_by_user_id, u.full_name AS saved_by_name,
            d.created_at, d.updated_at,
            COALESCE(jsonb_array_length(d.payload->'photos'), 0) AS photo_count,
            CASE WHEN d.payload->'stock'->>'unavailable' = 'true'
                 THEN NULLIF(btrim(d.payload->'stock'->>'reason'), '') END AS stock_reason,
            ${REFUSED_COLUMNS}
     FROM ticket_drafts d
     JOIN users u ON u.id = d.saved_by_user_id
     ${REFUSED_JOIN}
     WHERE d.billing_cycle_id = $1
     ORDER BY d.updated_at DESC`,
    [billingCycleId],
  );
  return rows.map(r => ({
    id: r.id,
    printerId: r.printer_id,
    savedByUserId: r.saved_by_user_id,
    savedByName: r.saved_by_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    photoCount: Number(r.photo_count),
    stockReason: r.stock_reason ?? null,
    ...refusalOf(r),
  }));
}

// Admin list: every draft on a writable cycle, across customers. Never returns the payload's photos.
// stock_covered = stock for the printer's location is already recorded against the draft's cycle.
export async function findAllOpen() {
  const { rows } = await pool.query(
    `SELECT d.id, d.billing_cycle_id, d.printer_id, d.saved_by_user_id, u.full_name AS saved_by_name,
            d.created_at, d.updated_at,
            COALESCE(jsonb_array_length(d.payload->'photos'), 0) AS photo_count,
            CASE WHEN d.payload->'stock'->>'unavailable' = 'true'
                 THEN NULLIF(btrim(d.payload->'stock'->>'reason'), '') END AS stock_reason,
            d.payload->'form' AS form,
            (d.payload->'stock'->>'unavailable' = 'true') AS stock_unavailable,
            (jsonb_typeof(d.payload->'stock'->'fields') = 'object'
               AND d.payload->'stock'->'fields' <> '{}'::jsonb) AS has_stock_fields,
            TO_CHAR(bc.period_end, 'Mon YYYY') AS cycle_name,
            co.id AS contract_id, co.contract_number, cu.name AS customer_name,
            p.serial_number, p.model, p.city, p.location,
            EXISTS (
              SELECT 1 FROM customer_storage_history h
              JOIN customer_storage cs ON cs.id = h.customer_storage_id
              WHERE h.billing_cycle_id = d.billing_cycle_id
                AND cs.customer_id = co.customer_id
                AND COALESCE(cs.location, '') = btrim(COALESCE(p.location, ''))
            ) AS stock_covered,
            ${REFUSED_COLUMNS}
     FROM ticket_drafts d
     JOIN users u ON u.id = d.saved_by_user_id
     ${REFUSED_JOIN}
     JOIN billing_cycles bc ON bc.id = d.billing_cycle_id
     JOIN contracts co ON co.id = bc.contract_id
     JOIN customers cu ON cu.id = co.customer_id
     JOIN printers p ON p.id = d.printer_id
     WHERE bc.deleted_at IS NULL AND bc.status IN ('open', 'pending_confirmation')
     ORDER BY d.updated_at DESC`,
  );
  return rows.map(r => ({
    id: r.id,
    billingCycleId: r.billing_cycle_id,
    printerId: r.printer_id,
    savedByUserId: r.saved_by_user_id,
    savedByName: r.saved_by_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    photoCount: Number(r.photo_count),
    stockReason: r.stock_reason ?? null,
    form: r.form ?? {},
    stockUnavailable: r.stock_unavailable === true,
    hasStockFields: r.has_stock_fields === true,
    cycleName: r.cycle_name,
    contractId: r.contract_id,
    contractNumber: r.contract_number,
    customerName: r.customer_name,
    serialNumber: r.serial_number,
    model: r.model,
    city: r.city,
    location: r.location,
    stockCovered: r.stock_covered,
    ...refusalOf(r),
  }));
}

export async function findOne(billingCycleId, printerId) {
  const { rows } = await pool.query(
    `SELECT d.id, d.billing_cycle_id, d.printer_id, d.saved_by_user_id, u.full_name AS saved_by_name,
            d.payload, d.created_at, d.updated_at, ${REFUSED_COLUMNS}
     FROM ticket_drafts d
     JOIN users u ON u.id = d.saved_by_user_id
     ${REFUSED_JOIN}
     WHERE d.billing_cycle_id = $1 AND d.printer_id = $2`,
    [billingCycleId, printerId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    billingCycleId: r.billing_cycle_id,
    printerId: r.printer_id,
    savedByUserId: r.saved_by_user_id,
    savedByName: r.saved_by_name,
    payload: r.payload,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...refusalOf(r),
  };
}

// Saving a draft again (the engineer fixing it) clears any earlier refusal.
export async function upsert({ billingCycleId, printerId, userId, payload }) {
  await pool.query(
    `INSERT INTO ticket_drafts (billing_cycle_id, printer_id, saved_by_user_id, payload)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (billing_cycle_id, printer_id)
     DO UPDATE SET payload = EXCLUDED.payload, saved_by_user_id = EXCLUDED.saved_by_user_id, updated_at = NOW(),
                   refused_at = NULL, refused_by_user_id = NULL, refused_reason = NULL`,
    [billingCycleId, printerId, userId, JSON.stringify(payload)],
  );
}

export async function markRefused(billingCycleId, printerId, userId, reason) {
  const { rowCount } = await pool.query(
    `UPDATE ticket_drafts
     SET refused_at = NOW(), refused_by_user_id = $3, refused_reason = $4
     WHERE billing_cycle_id = $1 AND printer_id = $2`,
    [billingCycleId, printerId, userId, reason],
  );
  return rowCount > 0;
}

export async function deleteByCycleAndPrinter(billingCycleId, printerId) {
  const { rowCount } = await pool.query(
    `DELETE FROM ticket_drafts WHERE billing_cycle_id = $1 AND printer_id = $2`,
    [billingCycleId, printerId],
  );
  return rowCount > 0;
}

// Locations (customer_storage.location, '' = main branch) that already have a
// stock submission recorded against this cycle.
export async function findStockLocationsForCycle(billingCycleId, customerId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT cs.location
     FROM customer_storage_history h
     JOIN customer_storage cs ON cs.id = h.customer_storage_id
     WHERE h.billing_cycle_id = $1 AND cs.customer_id = $2`,
    [billingCycleId, customerId],
  );
  return rows.map(r => r.location ?? '');
}
