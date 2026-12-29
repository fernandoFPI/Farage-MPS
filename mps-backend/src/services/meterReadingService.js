import * as readingRepo from '../repositories/meterReadingRepository.js';
import * as cycleRepo from '../repositories/billingCycleRepository.js';
import * as cpRepo from '../repositories/contractPrinterRepository.js';
import * as printerRepo from '../repositories/printerRepository.js';
import * as contractRepo from '../repositories/contractRepository.js';
import {
  calculatePSGNet,
  calculateBillableUsage,
  validateUsage,
} from './netCalculationService.js';
import { syncCityStatus } from './cityCycleStatusService.js';
import { cycleLockedError } from '../utils/cycleLockGuard.js';
import { getPrevQuarterEndDate, usesQuarterEndBaseline } from '../utils/invoiceRulesEngine.js';

const VALID_SOURCES = ['odoo', 'xsm', 'manual'];

// Attach excess + billable to a single reading object (for GET endpoints)
async function attachUsage(reading) {
  try {
    if (!reading) return reading;

    const cycle = await cycleRepo.findById(reading.billingCycleId);
    if (!cycle) {
      // Orphaned reading — cycle was deleted; return with zeroed usage
      return { ...reading, contractType: 'osg', billableBw: 0, billableColor: 0, isBaseline: true };
    }

    // Use the contract already embedded in the cycle (same source the billing breakdown uses)
    const contractType = cycle.contract?.contractMode ?? 'osg';
    const invoiceRules = cycle.contract?.invoiceRules ?? {};

    let prevReading;
    if (usesQuarterEndBaseline(invoiceRules)) {
      const targetDate = getPrevQuarterEndDate(invoiceRules.contractStartDate, cycle.periodEnd);
      prevReading = await readingRepo.getPreviousQuarterEndCycleReading(
        reading.printerId, cycle.id, targetDate,
      );
    } else {
      prevReading = await readingRepo.getPreviousCycleReading(
        reading.printerId, cycle.id, cycle.periodStart,
      );
    }
    const previousExcess = prevReading
      ? { excessBw: prevReading.excessBw, excessColor: prevReading.excessColor }
      : null;

    const currentExcess = { excessBw: reading.excessBw, excessColor: reading.excessColor };
    const billable = calculateBillableUsage(currentExcess, previousExcess);

    // For PSG: also expose derived net values
    let psgNet = {};
    if (contractType === 'psg') {
      const previousRaw = prevReading
        ? { a4Bw: prevReading.a4Bw, a3Bw: prevReading.a3Bw, a4Color: prevReading.a4Color, a3Color: prevReading.a3Color, xls: prevReading.xls }
        : { a4Bw: 0, a3Bw: 0, a4Color: 0, a3Color: 0, xls: 0 };
      const net = calculatePSGNet(
        { a4Bw: reading.a4Bw, a3Bw: reading.a3Bw, a4Color: reading.a4Color, a3Color: reading.a3Color, xls: reading.xls },
        previousRaw,
      );
      psgNet = { a4BwNet: net.a4BwNet, a3BwNet: net.a3BwNet, a4ColorNet: net.a4ColorNet, a3ColorNet: net.a3ColorNet };
    }
    // PSG Simple exposes direct A4 counter values
    if (contractType === 'psg_simple') {
      psgNet = { a4BwNet: reading.a4Bw, a4ColorNet: reading.a4Color };
    }

    return { ...reading, contractType, ...psgNet, ...billable };
  } catch (err) {
    // Never crash the entire list — return reading with zero usage on error
    console.error(`attachUsage error for reading ${reading?.id}:`, err.message);
    return { ...reading, billableBw: 0, billableColor: 0, isBaseline: true, usageError: true };
  }
}

export async function listReadings(query) {
  const readings = await readingRepo.findAll({
    printerId: query.printerId,
    billingCycleId: query.billingCycleId,
    source: query.source,
    customerId: query.customerId,
  });
  // attachUsage runs 2 extra DB queries per reading (cycle lookup + prev reading).
  // Only run it when scoped to a specific cycle — the billing cycle detail page
  // needs billableBw/billableColor and the result set is bounded (one row per printer).
  // Unfiltered and customer-only lists skip it: the list page shows raw counters only.
  if (query.billingCycleId) {
    return Promise.all(readings.map(attachUsage));
  }
  return readings;
}

export async function getReadingById(id) {
  const reading = await readingRepo.findById(id);
  if (!reading) {
    const err = new Error('Reading not found');
    err.status = 404;
    throw err;
  }
  return attachUsage(reading);
}

export async function getReadingPhotos(id) {
  const photos = await readingRepo.getPhotosByReadingId(id);
  if (photos === null) {
    const err = new Error('Reading not found');
    err.status = 404;
    throw err;
  }
  return photos;
}

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB base64-decoded
const MAX_PHOTOS = 5;

// opts.allowLowerCounters: only the admin "pass draft" path sets this. A counter lower than the previous
// reading is then accepted, but the reading is flagged and the reason says so.
export async function createReading(body, userId, opts = {}) {
  const { printerId, billingCycleId, source, a4Bw, a3Bw, a4Color, a3Color } = body;
  const readAt = body.readAt ?? new Date().toISOString();

  // 1. Required fields
  if (!printerId || !billingCycleId || !source ||
      a4Bw == null || a3Bw == null || a4Color == null || a3Color == null) {
    const err = new Error('printerId, billingCycleId, source, a4Bw, a3Bw, a4Color, and a3Color are required');
    err.status = 400;
    throw err;
  }

  // 1a. Validate photos
  const rawPhotos = Array.isArray(body.photos) ? body.photos : [];
  if (rawPhotos.length > MAX_PHOTOS) {
    const err = new Error(`Maximum ${MAX_PHOTOS} photos allowed`);
    err.status = 400;
    throw err;
  }
  const photos = rawPhotos.map((p, i) => {
    if (!p.mimeType || !p.data) {
      const err = new Error(`Photo ${i + 1}: mimeType and data are required`);
      err.status = 400;
      throw err;
    }
    if (!ALLOWED_MIME_TYPES.includes(p.mimeType)) {
      const err = new Error(`Photo ${i + 1}: unsupported mime type ${p.mimeType}`);
      err.status = 400;
      throw err;
    }
    const cleanData = p.data.replace(/^data:[^;]+;base64,/, '');
    const sizeBytes = Math.ceil((cleanData.length * 3) / 4);
    if (sizeBytes > MAX_PHOTO_SIZE_BYTES) {
      const err = new Error(`Photo ${i + 1}: exceeds 5 MB limit`);
      err.status = 400;
      throw err;
    }
    return { id: crypto.randomUUID(), mimeType: p.mimeType, data: cleanData };
  });

  // 2. Validate source
  if (!VALID_SOURCES.includes(source)) {
    const err = new Error('source must be odoo, xsm, or manual');
    err.status = 400;
    throw err;
  }

  // 3. Get billing cycle
  const cycle = await cycleRepo.findById(billingCycleId);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 400;
    throw err;
  }

  // 4. Validate cycle is writable
  if (cycle.isLocked) throw cycleLockedError();
  if (!['open', 'pending_confirmation'].includes(cycle.status)) {
    const err = new Error('Billing cycle is closed');
    err.status = 400;
    throw err;
  }

  // 4a. Check submission lock — block if another user has an active lock on this printer
  const now = new Date();
  const activeLock = (cycle.lockedPrinters ?? []).find(
    l => l.printerId === printerId && new Date(l.expiresAt) > now && l.lockedBy !== userId,
  );
  if (activeLock) {
    const err = new Error('Printer is being submitted by another engineer');
    err.status = 423;
    err.lockInfo = { lockedBy: activeLock.lockedByName, expiresAt: activeLock.expiresAt };
    throw err;
  }

  // 5. Verify printer is assigned to this contract; get contract mode
  const assignment = await cpRepo.findByPrinterAndContract(printerId, cycle.contractId);
  if (!assignment) {
    const err = new Error('Printer is not assigned to this contract');
    err.status = 400;
    throw err;
  }
  const contract = await contractRepo.findById(cycle.contractId);
  const contractType = contract?.contractMode ?? 'osg';

  // 6. xls defaults to 0; force color=0 for BW-only printers
  const printer = await printerRepo.findById(printerId);
  const isBwOnly = printer?.isBwOnly ?? false;
  const a4ColorFinal = isBwOnly ? 0 : (a4Color ?? 0);
  const a3ColorFinal = isBwOnly ? 0 : (a3Color ?? 0);
  const xls = isBwOnly ? 0 : (body.xls ?? 0);

  // 7. Previous reading — when the excess accumulates over the quarter, reference the last cycle of
  // the previous quarter; otherwise (incl. quarterly fixed charge + monthly excess) the previous cycle.
  let prevReading;
  if (usesQuarterEndBaseline(contract?.invoiceRules)) {
    const targetDate = getPrevQuarterEndDate(contract.invoiceRules.contractStartDate, cycle.periodEnd);
    prevReading = await readingRepo.getPreviousQuarterEndCycleReading(printerId, cycle.id, targetDate);
  } else {
    prevReading = await readingRepo.getPreviousCycleReading(printerId, cycle.id, cycle.periodStart);
  }

  // 7b. Guard: counter values must not be lower than the previous reading.
  // Counters are odometer-style — they only go up. A lower value means a
  // mis-keyed entry. Skip for baseline cycles (they establish the starting point).
  let counterOverrideNote = null;
  if (prevReading && !cycle.isBaseline) {
    const violations = [];
    if (a4Bw < prevReading.a4Bw)
      violations.push(`A4 BW (entered: ${a4Bw.toLocaleString()}, previous: ${prevReading.a4Bw.toLocaleString()})`);
    if (a3Bw < prevReading.a3Bw)
      violations.push(`A3 BW (entered: ${a3Bw.toLocaleString()}, previous: ${prevReading.a3Bw.toLocaleString()})`);
    if (!isBwOnly && a4ColorFinal < prevReading.a4Color)
      violations.push(`A4 Color (entered: ${a4ColorFinal.toLocaleString()}, previous: ${prevReading.a4Color.toLocaleString()})`);
    if (!isBwOnly && a3ColorFinal < prevReading.a3Color)
      violations.push(`A3 Color (entered: ${a3ColorFinal.toLocaleString()}, previous: ${prevReading.a3Color.toLocaleString()})`);
    if (violations.length > 0 && opts.allowLowerCounters) {
      counterOverrideNote = `Counter lower than the previous reading, accepted by an admin — ${violations.join('; ')}`;
    } else if (violations.length > 0) {
      const err = new Error(
        `Reading rejected: counter values cannot be lower than the previous reading — ${violations.join('; ')}`,
      );
      err.status = 400;
      err.clientCode = 'COUNTER_LOWER';
      throw err;
    }
  }

  // 8. Calculate cumulative excess to store — absolute counter values, never the period delta.
  // Billing time subtracts consecutive stored values to derive period usage.
  let storedExcessBw, storedExcessColor;
  if (contractType === 'osg') {
    storedExcessBw    = a4Bw + a3Bw;
    storedExcessColor = a4ColorFinal + a3ColorFinal;
  } else if (contractType === 'psg_simple') {
    storedExcessBw    = a4Bw;
    storedExcessColor = a4ColorFinal;
  } else {
    // PSG: Step 1 net derivation applied to current counters only (absolute, not delta)
    const a4BwNet    = a4Bw    - a3Bw;
    const a3BwNet    = a3Bw;
    const a4ColorNet = (a4ColorFinal - xls) - a3ColorFinal;
    const a3ColorNet = a3ColorFinal;
    storedExcessBw    = a4BwNet + a3BwNet;
    storedExcessColor = a4ColorNet + a3ColorNet;
  }

  const currentExcess  = { excessBw: storedExcessBw, excessColor: storedExcessColor };
  const previousExcess = prevReading
    ? { excessBw: prevReading.excessBw, excessColor: prevReading.excessColor }
    : null;

  // 9. Billable = growth in cumulative excess since last reading (0 if this is the baseline)
  const billable = calculateBillableUsage(currentExcess, previousExcess);

  // 10. Validate against last 3 stored excesses
  const recentReadings     = await readingRepo.getRecentReadings(printerId, cycle.periodStart, 3);
  const historicalExcesses = recentReadings.map(r => ({ excessBw: r.excessBw, excessColor: r.excessColor }));
  const validation         = validateUsage(currentExcess, historicalExcesses);
  // An accepted lower counter is always flagged so it stays visible in the cycle.
  const isFlagged  = !validation.valid || !!counterOverrideNote;
  const flagReason = [validation.valid ? null : validation.reason, counterOverrideNote].filter(Boolean).join(' | ') || null;

  // 11. Insert with stored excess
  const lockAcquiredAt = body.lockAcquiredAt ?? null;
  const submittedAt = new Date();
  const submissionDurationSeconds = lockAcquiredAt
    ? Math.round((submittedAt - new Date(lockAcquiredAt)) / 1000)
    : null;

  const reading = await readingRepo.create({
    printerId,
    billingCycleId,
    submittedByUserId: userId,
    source,
    a4Bw,
    a3Bw,
    a4Color: a4ColorFinal,
    a3Color: a3ColorFinal,
    xls,
    excessBw:    storedExcessBw,
    excessColor: storedExcessColor,
    readAt,
    photos,
    lockAcquiredAt,
    submissionDurationSeconds,
    flagged:    isFlagged,
    flagReason,
  });

  // 12. Auto-release the lock for this printer after successful submission
  const updatedLocks = (cycle.lockedPrinters ?? []).filter(l => l.printerId !== printerId);
  await cycleRepo.updateLockedPrinters(billingCycleId, updatedLocks);

  // 13. Sync city status (non-blocking — never fail the submission)
  syncCityStatus(billingCycleId).catch(() => {});

  return {
    ...reading,
    ...billable,
    flagged:    isFlagged,
    flagReason,
  };
}

export async function deleteReading(id) {
  const reading = await readingRepo.findById(id);
  if (!reading) {
    const err = new Error('Reading not found');
    err.status = 404;
    throw err;
  }

  const cycle = await cycleRepo.findById(reading.billingCycleId);
  if (cycle?.isLocked) throw cycleLockedError();
  if (!cycle || cycle.status !== 'open') {
    const err = new Error('Cannot delete reading from a closed billing cycle');
    err.status = 400;
    throw err;
  }

  const billingCycleId = reading.billingCycleId;
  await readingRepo.deleteById(id);

  // Sync city status after deletion (non-blocking)
  syncCityStatus(billingCycleId).catch(() => {});

  return { message: 'Reading deleted' };
}

export async function updateReading(id, body) {
  const { a4Bw, a3Bw, a4Color, a3Color, readAt } = body;

  const reading = await readingRepo.findById(id);
  if (!reading) {
    const err = new Error('Reading not found');
    err.status = 404;
    throw err;
  }

  const cycle = await cycleRepo.findById(reading.billingCycleId);
  if (cycle?.isLocked) throw cycleLockedError();
  if (!cycle || !['open', 'pending_confirmation'].includes(cycle.status)) {
    const err = new Error('Billing cycle is not editable');
    err.status = 400;
    throw err;
  }

  const contract = await contractRepo.findById(cycle.contractId);
  const contractType = contract?.contractMode ?? 'osg';

  const printer = await printerRepo.findById(reading.printerId);
  const isBwOnly = printer?.isBwOnly ?? false;
  const a4ColorFinal = isBwOnly ? 0 : (a4Color ?? 0);
  const a3ColorFinal = isBwOnly ? 0 : (a3Color ?? 0);
  const xls = isBwOnly ? 0 : (body.xls ?? 0);

  // Cumulative excess — absolute counter values, same logic as createReading
  let storedExcessBw, storedExcessColor;
  if (contractType === 'osg') {
    storedExcessBw    = a4Bw + a3Bw;
    storedExcessColor = a4ColorFinal + a3ColorFinal;
  } else if (contractType === 'psg_simple') {
    storedExcessBw    = a4Bw;
    storedExcessColor = a4ColorFinal;
  } else {
    const a4BwNet    = a4Bw    - a3Bw;
    const a3BwNet    = a3Bw;
    const a4ColorNet = (a4ColorFinal - xls) - a3ColorFinal;
    const a3ColorNet = a3ColorFinal;
    storedExcessBw    = a4BwNet + a3BwNet;
    storedExcessColor = a4ColorNet + a3ColorNet;
  }

  const updated = await readingRepo.updateById(id, {
    a4Bw, a3Bw, a4Color: a4ColorFinal, a3Color: a3ColorFinal, xls,
    excessBw:    storedExcessBw,
    excessColor: storedExcessColor,
    readAt:      readAt ?? reading.readAt,
  });

  const laterCycles = await cycleRepo.findLaterConfirmedCycles(cycle.contractId, cycle.periodStart);
  const result = await attachUsage(updated);

  if (laterCycles.length > 0) {
    return {
      warning: true,
      warningMessage: 'A later billing cycle for this printer is already confirmed or invoiced. Editing this reading will not automatically update that cycle. You may need to reopen and recalculate it manually.',
      data: result,
    };
  }

  return result;
}

export async function getPreviousReading(printerId, beforeDate, cycleId, cycleStart) {
  if (cycleId && cycleStart) {
    const cycle = await cycleRepo.findById(cycleId);
    const invoiceRules = cycle?.contract?.invoiceRules ?? {};
    if (usesQuarterEndBaseline(invoiceRules)) {
      const targetDate = getPrevQuarterEndDate(invoiceRules.contractStartDate, cycle.periodEnd);
      return readingRepo.getPreviousQuarterEndCycleReading(printerId, cycleId, targetDate);
    }
    return readingRepo.getPreviousReadingByCycle(printerId, cycleId, cycleStart);
  }
  return readingRepo.getPreviousReading(printerId, beforeDate);
}

export async function bulkDeleteReadings(ids, confirmDelete) {
  if (!Array.isArray(ids) || ids.length === 0) {
    const err = new Error('ids must be a non-empty array');
    err.status = 400;
    throw err;
  }
  if (ids.length > 100) {
    const err = new Error('Cannot bulk delete more than 100 readings at once');
    err.status = 400;
    throw err;
  }

  const rows = await readingRepo.findManyByIds(ids);
  const found = new Set(rows.map(r => r.id));
  const missing = ids.filter(id => !found.has(id));
  if (missing.length > 0) {
    const err = new Error(`Readings not found: ${missing.join(', ')}`);
    err.status = 404;
    throw err;
  }

  if (rows.some(r => r.cycle_is_locked)) throw cycleLockedError();

  const invoicedIds = rows.filter(r => r.cycle_status === 'invoiced').map(r => r.id);
  if (invoicedIds.length > 0) {
    const err = new Error('Cannot delete readings from invoiced billing cycles');
    err.status = 400;
    throw err;
  }

  const confirmedIds = rows.filter(r => r.cycle_status === 'confirmed').map(r => r.id);
  if (confirmedIds.length > 0 && !confirmDelete) {
    const err = new Error(`${confirmedIds.length} reading(s) belong to confirmed billing cycles. Pass confirmDelete: true to proceed.`);
    err.status = 409;
    err.confirmedCount = confirmedIds.length;
    throw err;
  }

  const deleted = await readingRepo.deleteManyByIds(ids);
  return { deleted };
}
