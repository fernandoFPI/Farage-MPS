import * as cycleRepo from '../repositories/billingCycleRepository.js';
import * as readingRepo from '../repositories/meterReadingRepository.js';
import * as contractGroupRepo from '../repositories/contractGroupRepository.js';
import * as consumableReadingRepo from '../repositories/consumableReadingRepository.js';
import * as performanceRepo from '../repositories/performanceRepository.js';
import pool from '../config/db.js';
import {
  calculateBillableUsage,
  validateUsage,
  calculateOSGBilling,
  calculatePSGBilling,
  calculatePSGNet,
  calculatePSGSimpleBilling,
  calculateGroupedMinVolumeBilling,
} from './netCalculationService.js';
import { canConfirmCycle } from './cityCycleStatusService.js';
import { applyInvoiceRules, getPrevQuarterEndDate, usesQuarterEndBaseline } from '../utils/invoiceRulesEngine.js';
import { assertCycleNotLocked } from '../utils/cycleLockGuard.js';
import * as eventRepo from '../repositories/cycleEventRepository.js';
import { stockRequiredFor } from './stockReviewService.js';
import { notifyCycleConfirmed } from './cycleNotificationService.js';

const BAGHDAD_OFFSET_MS = 3 * 60 * 60 * 1000;

function toBaghdadMonthKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const baghdad = new Date(date.getTime() + BAGHDAD_OFFSET_MS);
  const year = baghdad.getUTCFullYear();
  const month = String(baghdad.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function applyBreakdownStyle(breakdown, style, quarterNumber, quarterlyFixedCharge) {
  if (style !== 'quarterly_total' || !breakdown?.length) return breakdown;
  const label = quarterNumber ? `Q${quarterNumber} Total` : 'Quarter Total';
  return [{
    cycleId:          null,
    cycleName:        label,
    periodStart:      breakdown[0].periodStart,
    periodEnd:        breakdown[breakdown.length - 1].periodEnd,
    billableBw:       breakdown.reduce((s, m) => s + (m.billableBw    ?? 0), 0),
    billableColor:    breakdown.reduce((s, m) => s + (m.billableColor ?? 0), 0),
    excessBw:         breakdown.reduce((s, m) => s + (m.excessBw      ?? 0), 0),
    excessColor:      breakdown.reduce((s, m) => s + (m.excessColor   ?? 0), 0),
    bwCost:           breakdown.reduce((s, m) => s + m.bwCost, 0),
    colorCost:        breakdown.reduce((s, m) => s + m.colorCost, 0),
    fixedCharge:      quarterlyFixedCharge,
    total:            breakdown.reduce((s, m) => s + m.bwCost + m.colorCost, 0) + quarterlyFixedCharge,
    isCurrentCycle:   true,
    isQuarterlyTotal: true,
  }];
}

export async function listCycles(query, user) {
  const params = {
    contractId: query.contractId,
    status:     query.status,
    locked:     query.locked === 'true' ? true : query.locked === 'false' ? false : undefined,
  };
  if (user?.role?.name === 'odoo_integration') {
    params.status = 'confirmed';
    params.excludeInvoiced = true;
  }
  return cycleRepo.findAll(params);
}

export async function createCycle({ contractId, periodStart, periodEnd }, userId) {
  if (!contractId || !periodStart || !periodEnd) {
    const err = new Error('contractId, periodStart, and periodEnd are required');
    err.status = 400;
    throw err;
  }

  if (new Date(periodEnd) <= new Date(periodStart)) {
    const err = new Error('periodEnd must be after periodStart');
    err.status = 400;
    throw err;
  }

  const contractOk = await cycleRepo.contractActiveExists(contractId);
  if (!contractOk) {
    const err = new Error('Contract not found or not active');
    err.status = 400;
    throw err;
  }

  const duplicate = await cycleRepo.cycleExists(contractId, periodStart);
  if (duplicate) {
    const err = new Error('Billing cycle already exists for this period');
    err.status = 409;
    throw err;
  }

  return cycleRepo.create({ contractId, periodStart, periodEnd, specialistUserId: userId });
}

export async function updateCyclePeriod(id, { periodStart, periodEnd }) {
  if (!periodStart || !periodEnd) {
    const err = new Error('periodStart and periodEnd are required');
    err.status = 400;
    throw err;
  }
  if (new Date(periodEnd) <= new Date(periodStart)) {
    const err = new Error('periodEnd must be after periodStart');
    err.status = 400;
    throw err;
  }

  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status === 'invoiced') {
    const err = new Error('Cannot edit the period of an invoiced cycle');
    err.status = 409;
    throw err;
  }
  if (cycle.isCancelled) {
    const err = new Error('Cannot edit the period of a cancelled cycle');
    err.status = 409;
    throw err;
  }
  await assertCycleNotLocked(cycle);

  const taken = await cycleRepo.periodStartTaken(cycle.contractId, periodStart, id);
  if (taken) {
    const err = new Error('Another billing cycle for this contract already starts on that date');
    err.status = 409;
    throw err;
  }

  return cycleRepo.updatePeriod(id, periodStart, periodEnd);
}

export async function getCycleById(id) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  const now = new Date();
  return {
    ...cycle,
    lockedPrinters: (cycle.lockedPrinters ?? []).filter(l => new Date(l.expiresAt) > now),
  };
}

export async function lockPrinter(id, printerId, user) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }

  const now = new Date();
  const existingLock = (cycle.lockedPrinters ?? []).find(l => l.printerId === printerId);

  if (existingLock && new Date(existingLock.expiresAt) > now && existingLock.lockedBy !== user.id) {
    const err = new Error('Printer is being submitted by another engineer');
    err.status = 423;
    err.lockInfo = { lockedBy: existingLock.lockedByName, expiresAt: existingLock.expiresAt };
    throw err;
  }

  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  const newLock = {
    printerId,
    lockedBy: user.id,
    lockedByName: user.fullName,
    lockedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  const updatedLocks = [
    ...(cycle.lockedPrinters ?? []).filter(l => l.printerId !== printerId),
    newLock,
  ];
  await cycleRepo.updateLockedPrinters(id, updatedLocks);
  return { message: 'Printer locked', expiresAt: expiresAt.toISOString(), lockedAt: now.toISOString() };
}

export async function unlockPrinter(id, printerId, userId) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  const updatedLocks = (cycle.lockedPrinters ?? []).filter(
    l => !(l.printerId === printerId && l.lockedBy === userId),
  );
  await cycleRepo.updateLockedPrinters(id, updatedLocks);
  return { message: 'Lock released' };
}

// A locked cycle serves its frozen snapshot instead of recomputing (ignoreLock is only for taking
// that snapshot). The status is the one thing refreshed: confirmed → invoiced must still show.
async function buildBillingCycleSummary(id, { applyGroupAdjustment = true, ignoreLock = false } = {}) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.isLocked && !ignoreLock) {
    const snap = await cycleRepo.getLockedSnapshot(id);
    if (snap?.raw) return { ...snap.raw, status: cycle.status };
  }

  // One row per printer — most recent reading — with printer details
  const printers = await readingRepo.findAllWithPrinterInfo(id, cycle.contractId);

  // Baseline cycles carry no charges — return immediately with zeroed values
  if (cycle.isBaseline) {
    return {
      cycleId:                cycle.id,
      cycleName:              cycle.cycleName,
      contractNumber:         cycle.contract.contractNumber,
      officialContractNumber: cycle.contract.officialContractNumber ?? null,
      customerName:           cycle.contract.customer.name,
      periodStart:            cycle.periodStart,
      periodEnd:              cycle.periodEnd,
      status:                 cycle.status,
      isBaseline:             true,
      printers: printers.map(p => ({
        ...p,
        excessBw:      0,
        excessColor:   0,
        billableBw:    0,
        billableColor: 0,
        isBaseline:    true,
        flagged:       false,
      })),
      billing: { total: 0, isBaseline: true },
      grandTotal: 0,
    };
  }

  // Contract mode is the single source of truth for OSG vs PSG
  const contractMode = cycle.contract?.contractMode ?? 'osg';
  const isPsgContract     = contractMode === 'psg';
  const isPsgSimpleContract = contractMode === 'psg_simple';
  const isPsgAny          = isPsgContract || isPsgSimpleContract;

  const printerResults = [];
  const printerEntries = [];
  // Default OSG group — printers with no price override
  const osgDefaultBillable = { billableBw: 0, billableColor: 0 };
  const osgDefaultSerialNumbers = [];
  let osgDefaultAllBwOnly = true;
  // One entry per OSG printer that has any price override
  const osgOverrides = [];
  const psgBillable  = { billableBw: 0, billableColor: 0 };
  const psgBreakdown = { a4BwUsage: 0, a3BwUsage: 0, a4ColorUsage: 0, a3ColorUsage: 0 };

  for (const reading of printers) {

    // Previous cycle supplies the raw starting counters.
    // Contracts whose excess accumulates over the quarter reference the last reading of the previous
    // quarter instead of the previous month (see usesQuarterEndBaseline).
    const invoiceRulesForPrev = cycle.contract?.invoiceRules ?? {};
    let prevReading;
    if (usesQuarterEndBaseline(invoiceRulesForPrev)) {
      const targetDate = getPrevQuarterEndDate(invoiceRulesForPrev.contractStartDate, cycle.periodEnd);
      prevReading = await readingRepo.getPreviousQuarterEndCycleReading(
        reading.printerId, cycle.id, targetDate,
      );
    } else {
      prevReading = await readingRepo.getPreviousCycleReading(
        reading.printerId, cycle.id, cycle.periodStart,
      );
    }
    const currentExcess  = { excessBw: reading.excessBw, excessColor: reading.excessColor };
    const previousExcess = prevReading
      ? { excessBw: prevReading.excessBw, excessColor: prevReading.excessColor }
      : null;

    // All types store cumulative excess — subtract consecutive values to get period usage.
    const billable = calculateBillableUsage(currentExcess, previousExcess);

    // Validate against last 3 stored excesses for this printer
    const recentReadings     = await readingRepo.getRecentReadings(reading.printerId, cycle.periodStart, 3);
    const historicalExcesses = recentReadings.map(r => ({ excessBw: r.excessBw, excessColor: r.excessColor }));
    const validation         = validateUsage(currentExcess, historicalExcesses);

    // Populated inside the PSG branch when prevReading exists — used for perPrinterPsgBreakdown below
    let psgNet = null;

    if (!isPsgAny) {
      const hasOverride = reading.printerFixedCharge != null || reading.printerBwPrice != null || reading.printerColorPrice != null
        || reading.printerOverrideMinBwPages != null || reading.printerOverrideMinColorPages != null;
      if (hasOverride) {
        osgOverrides.push({
          printerId:             reading.printerId,
          serialNumber:          reading.serialNumber,
          model:                 reading.model,
          isBwOnly:              reading.isBwOnly,
          billable,
          fixedCharge:           reading.printerFixedCharge,
          bwPrice:               reading.printerBwPrice,
          colorPrice:            reading.printerColorPrice,
          overrideMinBwPages:    reading.printerOverrideMinBwPages,
          overrideMinColorPages: reading.printerOverrideMinColorPages,
        });
      } else {
        osgDefaultBillable.billableBw    += billable.billableBw;
        osgDefaultBillable.billableColor += billable.billableColor;
        osgDefaultSerialNumbers.push(reading.serialNumber);
        if (!reading.isBwOnly) osgDefaultAllBwOnly = false;
      }
    } else if (isPsgSimpleContract) {
      psgBillable.billableBw    += billable.billableBw;
      psgBillable.billableColor += billable.billableColor;
    } else {
      // PSG: re-derive per-category breakdown to split A4 vs A3 correctly
      psgBillable.billableBw    += billable.billableBw;
      psgBillable.billableColor += billable.billableColor;
      if (prevReading) {
        const previousRaw = { a4Bw: prevReading.a4Bw, a3Bw: prevReading.a3Bw, a4Color: prevReading.a4Color, a3Color: prevReading.a3Color, xls: prevReading.xls };
        psgNet = calculatePSGNet(
          { a4Bw: reading.a4Bw, a3Bw: reading.a3Bw, a4Color: reading.a4Color, a3Color: reading.a3Color, xls: reading.xls },
          previousRaw,
        );
        psgBreakdown.a4BwUsage    += Math.max(0, psgNet.excessA4Bw);
        psgBreakdown.a3BwUsage    += Math.max(0, psgNet.excessA3Bw);
        psgBreakdown.a4ColorUsage += Math.max(0, psgNet.excessA4Color);
        psgBreakdown.a3ColorUsage += Math.max(0, psgNet.excessA3Color);
      }
      // baseline (no prevReading) → contributes 0 to all breakdown buckets
    }

    const isFlagged  = !validation.valid || (billable.negativeFlag ?? false);
    const flagReason = !validation.valid
      ? validation.reason
      : (billable.negativeFlag ? 'Negative billable usage — possible meter reset or duplicate reading' : null);

    const printerContractType = isPsgSimpleContract ? 'psg_simple' : isPsgContract ? 'psg' : 'osg';
    const hasOverride = !isPsgAny && (
      reading.printerFixedCharge != null || reading.printerBwPrice != null || reading.printerColorPrice != null
      || reading.printerOverrideMinBwPages != null || reading.printerOverrideMinColorPages != null
    );

    printerResults.push({
      printerId:    reading.printerId,
      serialNumber: reading.serialNumber,
      model:        reading.model,
      isBwOnly:     reading.isBwOnly ?? false,
      contractType: printerContractType,
      fixedCharge:  reading.printerFixedCharge ?? null,
      bwPrice:      reading.printerBwPrice     ?? null,
      colorPrice:   reading.printerColorPrice  ?? null,
      overrideMinBwPages:    reading.printerOverrideMinBwPages    ?? null,
      overrideMinColorPages: reading.printerOverrideMinColorPages ?? null,
      effectiveMinBwPages:   reading.printerOverrideMinBwPages    ?? cycle.contract.minBwPages    ?? null,
      effectiveMinColorPages:reading.printerOverrideMinColorPages ?? cycle.contract.minColorPages ?? null,
      excessBw:     reading.excessBw,
      excessColor:  reading.excessColor,
      billableBw:   billable.billableBw,
      billableColor: billable.billableColor,
      isBaseline:   billable.isBaseline,
      flagged:      isFlagged,
      flagReason,
    });

    // Build entry for invoice rules engine — use calculatePSGNet values so A3 is not double-counted in a4ColorUsage
    const perPrinterPsgBreakdown = isPsgContract && psgNet
      ? {
          a4BwUsage:    Math.max(0, psgNet.excessA4Bw),
          a3BwUsage:    Math.max(0, psgNet.excessA3Bw),
          a4ColorUsage: Math.max(0, psgNet.excessA4Color),
          a3ColorUsage: Math.max(0, psgNet.excessA3Color),
        }
      : { a4BwUsage: 0, a3BwUsage: 0, a4ColorUsage: 0, a3ColorUsage: 0 };

    printerEntries.push({
      printerId:    reading.printerId,
      serialNumber: reading.serialNumber,
      model:        reading.model,
      isBwOnly:     reading.isBwOnly ?? false,
      city:         reading.city     ?? null,
      location:     reading.location ?? null,
      contractType: printerContractType,
      hasOverride,
      billable:     { billableBw: billable.billableBw, billableColor: billable.billableColor },
      psgBreakdown: perPrinterPsgBreakdown,
      priceOverride: {
        fixedCharge:           reading.printerFixedCharge           ?? null,
        bwPrice:               reading.printerBwPrice               ?? null,
        colorPrice:            reading.printerColorPrice            ?? null,
        overrideMinBwPages:    reading.printerOverrideMinBwPages    ?? null,
        overrideMinColorPages: reading.printerOverrideMinColorPages ?? null,
      },
    });
  }

  // Aggregate totals across all printers
  const allOsgBillableBw    = osgDefaultBillable.billableBw    + osgOverrides.reduce((s, o) => s + o.billable.billableBw,    0);
  const allOsgBillableColor = osgDefaultBillable.billableColor + osgOverrides.reduce((s, o) => s + o.billable.billableColor, 0);

  const totals = {
    totalBillableBw:    allOsgBillableBw    + psgBillable.billableBw,
    totalBillableColor: allOsgBillableColor + psgBillable.billableColor,
  };

  // Route through invoice rules engine — handles grouping + frequency rules
  const { invoices, grandTotal, rulesMeta } = applyInvoiceRules({
    printers: printerEntries,
    contract: cycle.contract,
    cycle,
  });

  const quarterlyBreakdownStyle = cycle.contract.invoiceRules?.quarterlyBreakdownStyle ?? 'monthly';

  // Quarterly breakdown — fetch and price all cycles in the quarter when fixed charge covers multiple periods
  let quarterlyBreakdown = null;
  let quarterlyFixedCharge = null;
  if (rulesMeta.isFixedChargeDue && rulesMeta.fixedChargeMultiplier > 1 && rulesMeta.quarterStartDate) {
    const toPeriodStr = v => {
      const d = v instanceof Date ? v : new Date(v);
      const baghdad = new Date(d.getTime() + BAGHDAD_OFFSET_MS);
      return `${baghdad.getUTCFullYear()}-${String(baghdad.getUTCMonth() + 1).padStart(2, '0')}-${String(baghdad.getUTCDate()).padStart(2, '0')}`;
    };
    // Quarter membership (like the due-calculation itself) is keyed on periodEnd,
    // not periodStart — a cycle is identified by the month it ends in. Using
    // periodStart here excluded the true first month of the quarter whenever a
    // cycle's period drifted across a month boundary, and mislabeled the rest.
    const currentPeriodStr = toPeriodStr(cycle.periodEnd);
    const baseFixedCharge  = Number(cycle.contract.fixedCharge) || 0;
    const bwPrice          = Number(cycle.contract.bwPrice)     || 0;
    const colorPrice       = Number(cycle.contract.colorPrice)  || 0;

    // All non-deleted cycles for this contract within the quarter, ordered chronologically
    const { rows: quarterCycleRows } = await pool.query(
      `SELECT bc.id, bc.period_start, bc.period_end,
              TO_CHAR(bc.period_end, 'Mon YYYY') AS cycle_month
       FROM billing_cycles bc
       WHERE bc.contract_id = $1
         AND bc.period_end >= $2
         AND bc.period_end <= $3
         AND bc.deleted_at IS NULL
       ORDER BY bc.period_end ASC`,
      [cycle.contractId, rulesMeta.quarterStartDate, currentPeriodStr],
    );

    // Pre-fetch readings for all quarter cycles once — reused by both main and override breakdowns
    const cycleReadingsCache = new Map();
    await Promise.all(quarterCycleRows.map(async qCycle => {
      const readings = await readingRepo.findAllWithPrinterInfo(qCycle.id, cycle.contractId);
      cycleReadingsCache.set(qCycle.id, readings);
    }));

    // Every row's usage must be measured from the SAME quarter-start baseline the
    // main total uses (getPrevQuarterEndDate) — not from the row immediately
    // before it. A minimum-volume threshold applies once per quarter to the
    // CUMULATIVE total, so pricing each row independently (as if it had its own
    // minimum) silently skipped the minimum on every row and never reconciled
    // with the already-correct grand total. Instead, price the cumulative
    // total-to-date at each row and diff consecutive rows — for per_click
    // contracts (no minimum) this is mathematically identical to the old
    // per-row math, so only minimum_volume contracts actually change.
    const quarterBaselineTarget = getPrevQuarterEndDate(cycle.contract.invoiceRules?.contractStartDate, cycle.periodEnd);
    const printerIds = [...new Set(printers.map(p => p.printerId))];
    const baselineByPrinter = new Map();
    await Promise.all(printerIds.map(async printerId => {
      const baseline = await readingRepo.getPreviousQuarterEndCycleReading(printerId, cycle.id, quarterBaselineTarget);
      baselineByPrinter.set(printerId, baseline ? { excessBw: baseline.excessBw, excessColor: baseline.excessColor } : null);
    }));

    // Main breakdown — aggregate all printers
    let prevCumMain = { bwCost: 0, colorCost: 0 };
    let prevCumMainQty = { bw: 0, color: 0, excessBw: 0, excessColor: 0 };
    const rawBreakdown = quarterCycleRows.map(qCycle => {
      const readings = cycleReadingsCache.get(qCycle.id);

      let cumBw = 0, cumColor = 0;
      for (const reading of readings) {
        const billable = calculateBillableUsage(
          { excessBw: reading.excessBw, excessColor: reading.excessColor },
          baselineByPrinter.get(reading.printerId),
        );
        cumBw    += billable.billableBw;
        cumColor += billable.billableColor;
      }
      const priced  = calculateOSGBilling({ billableBw: cumBw, billableColor: cumColor }, cycle.contract);
      const cumCost = { bwCost: priced.bwCost ?? 0, colorCost: priced.colorCost ?? 0 };
      const totalBwCost    = cumCost.bwCost    - prevCumMain.bwCost;
      const totalColorCost = cumCost.colorCost - prevCumMain.colorCost;
      prevCumMain = cumCost;

      // per_click has no minimum, so every billable page is already "excess"
      const cumExcessBw    = priced.bwExcess    ?? cumBw;
      const cumExcessColor = priced.colorExcess ?? cumColor;
      const rowBillableBw    = cumBw         - prevCumMainQty.bw;
      const rowBillableColor = cumColor      - prevCumMainQty.color;
      const rowExcessBw      = cumExcessBw   - prevCumMainQty.excessBw;
      const rowExcessColor   = cumExcessColor - prevCumMainQty.excessColor;
      prevCumMainQty = { bw: cumBw, color: cumColor, excessBw: cumExcessBw, excessColor: cumExcessColor };

      return {
        cycleId:        qCycle.id,
        cycleName:      qCycle.cycle_month?.trim() ?? toPeriodStr(qCycle.period_end),
        periodStart:    toPeriodStr(qCycle.period_start),
        periodEnd:      toPeriodStr(qCycle.period_end),
        billableBw:     rowBillableBw,
        billableColor:  rowBillableColor,
        excessBw:       rowExcessBw,
        excessColor:    rowExcessColor,
        bwCost:         totalBwCost,
        colorCost:      totalColorCost,
        fixedCharge:    baseFixedCharge,
        total:          totalBwCost + totalColorCost + baseFixedCharge,
        isCurrentCycle: qCycle.id === cycle.id,
      };
    });

    quarterlyFixedCharge = baseFixedCharge * rulesMeta.fixedChargeMultiplier;
    quarterlyBreakdown   = applyBreakdownStyle(rawBreakdown, quarterlyBreakdownStyle, rulesMeta.quarterNumber, quarterlyFixedCharge);

    // Per-printer override breakdowns — augment each osg_override invoice
    for (const inv of invoices) {
      if (inv.type !== 'osg_override') continue;
      const pe = printerEntries.find(p => p.printerId === inv.printerId);
      if (!pe) continue;

      const oBwPrice    = Number(pe.priceOverride?.bwPrice    ?? cycle.contract.bwPrice    ?? 0);
      const oColorPrice = Number(pe.priceOverride?.colorPrice ?? cycle.contract.colorPrice ?? 0);
      const oFixed      = Number(pe.priceOverride?.fixedCharge ?? cycle.contract.fixedCharge ?? 0);
      const oMinBw      = Number(pe.priceOverride?.overrideMinBwPages    ?? cycle.contract.minBwPages    ?? 0);
      const oMinColor   = Number(pe.priceOverride?.overrideMinColorPages ?? cycle.contract.minColorPages ?? 0);
      const oContract   = { billingType: cycle.contract.billingType, bwPrice: oBwPrice, colorPrice: oColorPrice, minBwPages: oMinBw, minColorPages: oMinColor, fixedCharge: 0 };

      let prevCumOverride = { bwCost: 0, colorCost: 0 };
      let prevCumOverrideQty = { bw: 0, color: 0, excessBw: 0, excessColor: 0 };
      const rawOverride = quarterCycleRows.map(qCycle => {
        const readings = cycleReadingsCache.get(qCycle.id);
        const pr = readings.find(r => r.printerId === inv.printerId);

        let bwCost = 0, colorCost = 0;
        let billableBw = 0, billableColor = 0, excessBw = 0, excessColor = 0;
        if (pr) {
          const billable = calculateBillableUsage(
            { excessBw: pr.excessBw, excessColor: pr.excessColor },
            baselineByPrinter.get(inv.printerId),
          );
          const priced  = calculateOSGBilling({ billableBw: billable.billableBw, billableColor: billable.billableColor }, oContract);
          const cumCost = { bwCost: priced.bwCost ?? 0, colorCost: priced.colorCost ?? 0 };
          bwCost    = cumCost.bwCost    - prevCumOverride.bwCost;
          colorCost = cumCost.colorCost - prevCumOverride.colorCost;
          prevCumOverride = cumCost;

          const cumExcessBw    = priced.bwExcess    ?? billable.billableBw;
          const cumExcessColor = priced.colorExcess ?? billable.billableColor;
          billableBw    = billable.billableBw    - prevCumOverrideQty.bw;
          billableColor = billable.billableColor - prevCumOverrideQty.color;
          excessBw      = cumExcessBw    - prevCumOverrideQty.excessBw;
          excessColor   = cumExcessColor - prevCumOverrideQty.excessColor;
          prevCumOverrideQty = { bw: billable.billableBw, color: billable.billableColor, excessBw: cumExcessBw, excessColor: cumExcessColor };
        }
        return {
          cycleId:        qCycle.id,
          cycleName:      qCycle.cycle_month?.trim() ?? toPeriodStr(qCycle.period_end),
          periodStart:    toPeriodStr(qCycle.period_start),
          periodEnd:      toPeriodStr(qCycle.period_end),
          billableBw,
          billableColor,
          excessBw,
          excessColor,
          bwCost,
          colorCost,
          fixedCharge:    oFixed,
          total:          bwCost + colorCost + oFixed,
          isCurrentCycle: qCycle.id === cycle.id,
        };
      });

      const oQFixedCharge = oFixed * rulesMeta.fixedChargeMultiplier;
      inv.quarterlyBreakdown   = applyBreakdownStyle(rawOverride, quarterlyBreakdownStyle, rulesMeta.quarterNumber, oQFixedCharge);
      inv.quarterlyFixedCharge = oQFixedCharge;
    }
  }

  // ── Post-process: quarterlyBreakdownStyle adjustments ─────────────────────
  const isQuarterEnd = rulesMeta.isFixedChargeDue && rulesMeta.fixedChargeMultiplier > 1;

  let finalGrandTotal = grandTotal;
  let finalInvoices   = invoices;

  if (isQuarterEnd && quarterlyBreakdownStyle === 'quarterly_total' && quarterlyBreakdown?.length) {
    // Quarter-end + quarterly_total: each invoice reflects its full-quarter amounts
    finalInvoices = invoices.map(inv => {
      const invQb     = inv.quarterlyBreakdown ?? quarterlyBreakdown;
      const invQFixed = inv.quarterlyFixedCharge ?? quarterlyFixedCharge ?? 0;
      const invBwTotal    = invQb.reduce((s, m) => s + m.bwCost,    0);
      const invColorTotal = invQb.reduce((s, m) => s + m.colorCost, 0);
      return {
        ...inv,
        billing: {
          ...inv.billing,
          bwCost:      invBwTotal,
          colorCost:   invColorTotal,
          fixedCharge: invQFixed,
          total:       invBwTotal + invColorTotal + invQFixed,
        },
      };
    });
    finalGrandTotal = finalInvoices.reduce((s, inv) => s + inv.billing.total, 0);
  } else if (!isQuarterEnd && quarterlyBreakdownStyle === 'quarterly_total') {
    // Non-quarter-end + quarterly_total: nothing invoiced yet this quarter
    finalGrandTotal = 0;
  }

  // ── invoicingNote: machine-readable instruction for Odoo ─────────────────
  const fmtIsoDate = d => {
    if (!d) return '';
    const [y, m, dy] = String(d).slice(0, 10).split('-');
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return `${parseInt(dy, 10)} ${months[parseInt(m, 10) - 1]} ${y}`;
  };
  const { quarterNumber, quarterStartDate, quarterEndDate, nextFixedChargeDate } = rulesMeta;

  let invoicingNote;
  if (isQuarterEnd && quarterlyBreakdownStyle === 'quarterly_total') {
    invoicingNote = `Invoice covers full Q${quarterNumber} — ${fmtIsoDate(quarterStartDate)} to ${fmtIsoDate(quarterEndDate)}`;
  } else if (isQuarterEnd) {
    invoicingNote = 'Invoice covers current month only — quarterly breakdown shown for reference';
  } else if (quarterlyBreakdownStyle === 'quarterly_total') {
    invoicingNote = nextFixedChargeDate
      ? `No invoice this month — charges accumulate until ${fmtIsoDate(nextFixedChargeDate)}`
      : 'No invoice this month — charges accumulate until quarter end';
  } else {
    invoicingNote = nextFixedChargeDate
      ? `Monthly invoice — fixed charge deferred to ${fmtIsoDate(nextFixedChargeDate)}`
      : 'Monthly invoice';
  }

  return {
    cycleId:                    cycle.id,
    cycleName:                  cycle.cycleName,
    contractNumber:             cycle.contract.contractNumber,
    officialContractNumber:     cycle.contract.officialContractNumber ?? null,
    serviceType:                cycle.contract.serviceType ?? null,
    customerName:               cycle.contract.customer.name,
    periodStart:                cycle.periodStart,
    periodEnd:                  cycle.periodEnd,
    status:                     cycle.status,
    printers:                   printerResults,
    totals,
    invoices:                   finalInvoices,
    rulesMeta:                  { ...rulesMeta, quarterlyBreakdownStyle, invoicingNote },
    quarterlyBreakdown,
    quarterlyFixedCharge,
    quarterlyBreakdownStyle,
    billing:                    { billingType: cycle.contract.billingType, total: finalGrandTotal },
    grandTotal:                 finalGrandTotal,
  };
}

async function applyContractGroupBilling(summary, cycle) {
  const groups = await contractGroupRepo.findByContractId(cycle.contractId);
  const groupMeta = groups[0];
  if (!groupMeta) return summary;
  if (cycle.contract?.contractMode !== 'osg' || cycle.contract?.billingType !== 'minimum_volume') {
    return summary;
  }

  const group = await contractGroupRepo.findById(groupMeta.id);
  if (!group?.members?.length) return summary;

  const targetMonthKey = toBaghdadMonthKey(cycle.periodStart);
  const rawMemberSummaries = [];

  for (const member of group.members) {
    const memberCycles = await cycleRepo.findAll({ contractId: member.contractId });
    const memberCycle = memberCycles.find(c => toBaghdadMonthKey(c.periodStart) === targetMonthKey);

    if (!memberCycle) {
      rawMemberSummaries.push({
        contractId: member.contractId,
        contractNumber: member.contractNumber,
        customerName: member.customerName,
        cycleId: null,
        cycleName: null,
        billableBw: 0,
        billableColor: 0,
        fixedCharge: 0,
        bwPrice: 0,
        colorPrice: 0,
        minBwPages: 0,
        minColorPages: 0,
      });
      continue;
    }

    const memberSummary = memberCycle.id === cycle.id
      ? summary
      : await buildBillingCycleSummary(memberCycle.id, { applyGroupAdjustment: false });
    const memberCycleDetail = await cycleRepo.findById(memberCycle.id);

    rawMemberSummaries.push({
      contractId: member.contractId,
      contractNumber: member.contractNumber,
      customerName: member.customerName,
      cycleId: memberCycle.id,
      cycleName: memberSummary.cycleName,
      billableBw: memberSummary.totals?.totalBillableBw ?? 0,
      billableColor: memberSummary.totals?.totalBillableColor ?? 0,
      fixedCharge: Number(memberCycleDetail?.contract?.fixedCharge) || 0,
      bwPrice: Number(memberCycleDetail?.contract?.bwPrice) || 0,
      colorPrice: Number(memberCycleDetail?.contract?.colorPrice) || 0,
      minBwPages: Number(memberCycleDetail?.contract?.minBwPages) || 0,
      minColorPages: Number(memberCycleDetail?.contract?.minColorPages) || 0,
    });
  }

  const grouped = calculateGroupedMinVolumeBilling(rawMemberSummaries, {
    groupMinBw: group.groupMinBw,
    groupMinColor: group.groupMinColor,
  });

  const memberIndex = rawMemberSummaries.findIndex(m => m.contractId === cycle.contractId);
  if (memberIndex === -1) return summary;

  const memberSource = rawMemberSummaries[memberIndex];
  const memberGrouped = grouped.contracts[memberIndex];
  const billing = {
    billingType: 'minimum_volume',
    bwPages: memberSource.billableBw,
    bwMinimum: memberSource.minBwPages,
    bwExcess: memberGrouped.bwExcess ?? 0,
    bwPrice: memberSource.bwPrice,
    bwCost: memberGrouped.bwCost ?? 0,
    colorPages: memberSource.billableColor,
    colorMinimum: memberSource.minColorPages,
    colorExcess: memberGrouped.colorExcess ?? 0,
    colorPrice: memberSource.colorPrice,
    colorCost: memberGrouped.colorCost ?? 0,
    fixedCharge: memberSource.fixedCharge,
    total: memberGrouped.total,
    isGroupedContract: true,
    groupName: group.name,
    groupMinBw: group.groupMinBw,
    groupMinColor: group.groupMinColor,
    pooledBwExcess: grouped.pooledBwExcess ?? 0,
    pooledColorExcess: grouped.pooledColorExcess ?? 0,
    isBreachingContract: memberGrouped.isBreachingContract,
  };

  return {
    ...summary,
    invoices: [{ type: 'group_minimum_volume', billing }],
    billing: { billingType: 'minimum_volume', total: billing.total, isGroupedContract: true, groupName: group.name },
    grandTotal: billing.total,
  };
}

export async function getBillingCycleSummary(id, { ignoreLock = false } = {}) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.isLocked && !ignoreLock) {
    const snap = await cycleRepo.getLockedSnapshot(id);
    // `final` is only stored when contract-group billing changed the raw summary
    if (snap?.raw) return { ...(snap.final ?? snap.raw), status: cycle.status };
  }
  const summary = await buildBillingCycleSummary(id, { applyGroupAdjustment: false, ignoreLock });
  if (summary.isBaseline) return summary;
  return applyContractGroupBilling(summary, cycle);
}

// Everything a locked cycle must keep serving: the summary (raw + group-adjusted), the audit
// export and the Odoo export. Built with ignoreLock so a re-snapshot sees live figures, and with
// readOnly so taking a snapshot never triggers the Odoo export's "mark orders pending" write.
export async function buildCycleSnapshot(id) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  const raw   = await buildBillingCycleSummary(id, { applyGroupAdjustment: false, ignoreLock: true });
  const final = raw.isBaseline ? raw : await applyContractGroupBilling(raw, cycle);
  const [audit, odoo] = await Promise.all([
    getAuditExportData(id, { ignoreLock: true }),
    getOdooExportData(id, { ignoreLock: true, readOnly: true }),
  ]);
  return {
    version: 1,
    takenAt: new Date().toISOString(),
    raw,
    final: final === raw ? null : final,
    audit,
    odoo,
  };
}

// ── Status transitions ──────────────────────────────────────────────────────

export async function confirmCycle(id, userId = null) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  // pending_quarterly → confirmed only when group is unlinked (handled by cycleGroupService)
  if (!['open', 'pending_confirmation'].includes(cycle.status)) {
    const err = new Error('Invalid status transition');
    err.status = 400;
    throw err;
  }
  const { canConfirm, reason } = await canConfirmCycle(id);
  if (!canConfirm) {
    const err = new Error(`Cannot confirm cycle — ${reason}`);
    err.status = 400;
    throw err;
  }
  // The cycle's customer stock must have been reviewed (confirmed) first
  if (stockRequiredFor(cycle) && !cycle.stockConfirmedAt) {
    const err = new Error('Cannot confirm cycle — the customer stock has not been confirmed yet. Review and confirm it in the Stock review section first.');
    err.status = 400;
    throw err;
  }
  const confirmed = await cycleRepo.update(id, { status: 'confirmed', confirmedAt: new Date(), confirmedByUserId: userId });
  await eventRepo.add(id, 'cycle_confirmed', userId, {});
  // "Ready to issue" email to the configured recipients. Fire and forget: it never throws and a
  // mail problem must not delay or undo the confirmation (the outcome is logged on the cycle).
  void notifyCycleConfirmed(id, userId);
  return confirmed;
}

export async function disputeCycle(id, { disputeNote }) {
  if (!disputeNote) {
    const err = new Error('disputeNote is required');
    err.status = 400;
    throw err;
  }

  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status === 'pending_quarterly') {
    const err = new Error('Pending quarterly cycles cannot be disputed individually');
    err.status = 400;
    throw err;
  }
  if (!['open', 'pending_confirmation'].includes(cycle.status)) {
    const err = new Error('Invalid status transition');
    err.status = 400;
    throw err;
  }
  return cycleRepo.update(id, { status: 'disputed', disputeNote });
}

export async function reopenCycle(id) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status !== 'disputed') {
    const err = new Error('Invalid status transition');
    err.status = 400;
    throw err;
  }
  return cycleRepo.update(id, { status: 'open', disputeNote: null });
}

export async function unconfirmCycle(id, userId = null) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status === 'invoiced') {
    const err = new Error('Cannot unconfirm an invoiced cycle');
    err.status = 400;
    throw err;
  }
  // Unconfirming reopens the cycle for edits, which a locked cycle must not allow
  await assertCycleNotLocked(cycle);
  if (cycle.status !== 'confirmed') {
    const err = new Error(`Cycle is not confirmed — current status is "${cycle.status}"`);
    err.status = 400;
    throw err;
  }
  const reopened = await cycleRepo.update(id, { status: 'open', confirmedAt: null, confirmedByUserId: null });
  await eventRepo.add(id, 'cycle_unconfirmed', userId, {});
  return reopened;
}

export async function setManualBillingAmount(id, amount) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status === 'invoiced') {
    const err = new Error('Cannot edit an invoiced cycle');
    err.status = 400;
    throw err;
  }
  await assertCycleNotLocked(cycle);
  return cycleRepo.updateManualBillingAmount(id, amount);
}

export async function getGroupSummary(id) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.groupPosition !== 3) {
    const err = new Error('Group summary is only available for the invoicing cycle (position 3)');
    err.status = 400;
    throw err;
  }
  if (!cycle.cycleGroupId) {
    const err = new Error('This cycle is not part of a group');
    err.status = 400;
    throw err;
  }

  const groupCycles = await cycleRepo.findByCycleGroupId(cycle.cycleGroupId);
  const summaries = await Promise.all(groupCycles.map(c => getBillingCycleSummary(c.id)));

  const grandTotal = summaries.reduce((s, sm) => s + (sm.billing?.total ?? 0), 0);
  const combinedInvoice = cycle.contract?.combinedInvoice ?? false;

  const cyclesData = summaries.map((sm, i) => ({
    cycleName: sm.cycleName,
    cycleId: groupCycles[i].id,
    groupPosition: groupCycles[i].groupPosition,
    billing: sm.billing,
    invoices: sm.invoices,
    total: sm.billing?.total ?? 0,
  }));

  return {
    groupId:                cycle.cycleGroupId,
    contractNumber:         cycle.contract.contractNumber,
    officialContractNumber: cycle.contract.officialContractNumber ?? null,
    customerName:           cycle.contract.customer.name,
    currency: cycle.contract.currency ?? 'IQD',
    combinedInvoice,
    cycles: combinedInvoice
      ? cyclesData.map(c => ({ cycleName: c.cycleName, total: c.total }))
      : cyclesData,
    grandTotal,
    billing: { total: grandTotal },
  };
}

export async function getCancelledCycles() {
  return cycleRepo.findAllCancelled();
}

export async function softDeleteCycle(id, userId) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status === 'invoiced') {
    const err = new Error('Cannot delete an invoiced billing cycle');
    err.status = 400;
    throw err;
  }
  await assertCycleNotLocked(cycle);
  if (cycle.cycleGroupId) {
    const err = new Error('Cannot delete a cycle that is part of a quarterly group');
    err.status = 400;
    throw err;
  }
  await cycleRepo.softDelete(id, userId);
  return { message: 'Billing cycle moved to recycle bin' };
}

export async function getDeletedCycles() {
  return cycleRepo.findAllDeleted();
}

export async function restoreCycle(id) {
  const restored = await cycleRepo.restore(id);
  if (!restored) {
    const err = new Error('Deleted billing cycle not found');
    err.status = 404;
    throw err;
  }
  return { message: 'Billing cycle restored' };
}

export async function hardDeleteCycle(id) {
  const deleted = await cycleRepo.hardDeleteCancelledById(id);
  if (!deleted) {
    const err = new Error('Cancelled billing cycle not found');
    err.status = 404;
    throw err;
  }
  return { message: 'Billing cycle permanently deleted' };
}

export async function cancelCycle(id, userId) {
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status === 'invoiced') {
    const err = new Error('Cannot cancel an invoiced billing cycle');
    err.status = 400;
    throw err;
  }
  await assertCycleNotLocked(cycle);
  await cycleRepo.cancelById(id, userId);
  return { message: 'Billing cycle cancelled' };
}

export async function markInvoiced(id, body) {
  const { odooInvoiceId } = body;

  if (!odooInvoiceId) {
    const err = new Error('odooInvoiceId is required');
    err.status = 400;
    throw err;
  }

  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }

  if (cycle.status !== 'confirmed') {
    const err = new Error(`Cannot mark as invoiced — cycle status is "${cycle.status}". Only confirmed cycles can be invoiced.`);
    err.status = 400;
    throw err;
  }

  if (cycle.odooInvoiceId) {
    const err = new Error(`This cycle is already invoiced with Odoo invoice ID: ${cycle.odooInvoiceId}`);
    err.status = 409;
    throw err;
  }

  const updated = await cycleRepo.update(id, {
    status: 'invoiced',
    odooInvoiceId,
    invoicedAt: new Date(),
  });

  try {
    await pool.query(
      `INSERT INTO invoice_logs (billing_cycle_id, success, odoo_invoice_id, attempt_number)
       VALUES ($1, true, $2, 1)`,
      [id, odooInvoiceId],
    );
  } catch (e) {
    console.error('Could not write invoice log:', e.message);
  }

  // Sync tracking: if no orders tracked yet (old single-SO flow), record as synced.
  // If the new callback flow already populated odoo_orders, leave it untouched.
  try {
    const { rows: [raw] } = await pool.query(
      `SELECT odoo_orders FROM billing_cycles WHERE id = $1`, [id],
    );
    if (!raw?.odoo_orders?.length) {
      await pool.query(
        `UPDATE billing_cycles SET odoo_orders = $1, odoo_status = 'synced' WHERE id = $2`,
        [JSON.stringify([{
          orderType:    'all',
          status:       'synced',
          odooRef:      odooInvoiceId,
          errorCode:    null,
          errorMessage: null,
          syncedAt:     new Date().toISOString(),
        }]), id],
      );
    }
  } catch (e) {
    console.error('Could not update odoo sync status:', e.message);
  }

  // An issued invoice's figures must never move on their own: freeze them now.
  // Best-effort — the cycle is already invoiced, so a snapshot failure must not fail the call.
  try {
    const { autoLockCycle } = await import('./cycleLockService.js');
    await autoLockCycle(id);
  } catch (e) {
    console.error('Could not auto-lock invoiced cycle:', e.message);
  }

  return {
    message: 'Billing cycle marked as invoiced',
    cycleId: id,
    odooInvoiceId,
    invoicedAt: updated.invoicedAt,
    cycleName: updated.cycleName,
  };
}

export async function setBaseline(id, { isBaseline }, userId) {
  if (typeof isBaseline !== 'boolean') {
    const err = new Error('isBaseline must be boolean');
    err.status = 400;
    throw err;
  }
  const cycle = await cycleRepo.findById(id);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }
  if (cycle.status === 'invoiced') {
    const err = new Error('Cannot change baseline status of an invoiced cycle');
    err.status = 400;
    throw err;
  }
  await assertCycleNotLocked(cycle);
  return cycleRepo.setBaseline(id, isBaseline, userId);
}

// ── Audit export ─────────────────────────────────────────────────────────────

export async function getAuditExportData(cycleId, { ignoreLock = false } = {}) {
  const cycle = await cycleRepo.findById(cycleId);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }

  if (cycle.isLocked && !ignoreLock) {
    const snap = await cycleRepo.getLockedSnapshot(cycleId);
    if (snap?.audit) {
      return {
        ...snap.audit,
        exportedAt: new Date().toISOString(),
        header: { ...snap.audit.header, status: cycle.status },
      };
    }
  }

  const [summary, rawReadings, consumables] = await Promise.all([
    getBillingCycleSummary(cycleId, { ignoreLock }),
    readingRepo.findAllWithEngineerForOdoo(cycleId, cycle.contractId),
    consumableReadingRepo.findAll({ billingCycleId: cycleId }),
  ]);

  const consumableByPrinter = new Map();
  for (const cr of consumables) {
    if (!consumableByPrinter.has(cr.printerId)) consumableByPrinter.set(cr.printerId, cr);
  }

  const invoiceRulesForPrev = cycle.contract?.invoiceRules ?? {};
  const isQuarterly = usesQuarterEndBaseline(invoiceRulesForPrev);

  const toPeriodStr = v => {
    const d = v instanceof Date ? v : new Date(v);
    const baghdad = new Date(d.getTime() + BAGHDAD_OFFSET_MS);
    return `${baghdad.getUTCFullYear()}-${String(baghdad.getUTCMonth() + 1).padStart(2, '0')}-${String(baghdad.getUTCDate()).padStart(2, '0')}`;
  };

  const printers = await Promise.all(rawReadings.map(async (reading) => {
    const sp = summary.printers?.find(p => p.printerId === reading.printerId);

    let prevReading;
    if (isQuarterly) {
      const targetDate = getPrevQuarterEndDate(invoiceRulesForPrev.contractStartDate, cycle.periodEnd);
      prevReading = await readingRepo.getPreviousQuarterEndCycleReading(reading.printerId, cycleId, targetDate);
    } else {
      prevReading = await readingRepo.getPreviousCycleReading(reading.printerId, cycleId, cycle.periodStart);
    }

    const a4Bw    = prevReading ? Math.max(0, reading.a4Bw    - prevReading.a4Bw)    : 0;
    const a3Bw    = prevReading ? Math.max(0, reading.a3Bw    - prevReading.a3Bw)    : 0;
    const a4Color = prevReading ? Math.max(0, reading.a4Color - prevReading.a4Color)  : 0;
    const a3Color = prevReading ? Math.max(0, reading.a3Color - prevReading.a3Color)  : 0;

    const cr = consumableByPrinter.get(reading.printerId) ?? null;
    const printerInvoice = summary.invoices?.find(
      inv => inv.type === 'osg_override' && inv.printerId === reading.printerId,
    );

    return {
      serialNumber:      reading.serialNumber,
      model:             reading.model,
      city:              reading.city     ?? '',
      location:          reading.location ?? '',
      engineer:          reading.engineerName ?? '',
      isBwOnly:          reading.isBwOnly ?? false,
      submittedAt:       reading.readAt ?? null,
      prevSubmittedAt:   prevReading?.readAt ?? null,
      prevCounters:      prevReading
        ? { a4Bw: prevReading.a4Bw, a4Color: prevReading.a4Color, a3Bw: prevReading.a3Bw, a3Color: prevReading.a3Color }
        : null,
      currCounters:      { a4Bw: reading.a4Bw, a4Color: reading.a4Color, a3Bw: reading.a3Bw, a3Color: reading.a3Color },
      pagesUsed:         { a4Bw, a3Bw, a4Color, a3Color, totalBw: a4Bw + a3Bw, totalColor: a4Color + a3Color },
      effectiveMinBw:    sp?.effectiveMinBwPages    ?? null,
      effectiveMinColor: sp?.effectiveMinColorPages ?? null,
      billableBw:        sp?.billableBw    ?? 0,
      billableColor:     sp?.billableColor ?? 0,
      hasOverride:       !!printerInvoice,
      printerBilling:    printerInvoice?.billing ?? null,
      flagged:           sp?.flagged    ?? false,
      flagReason:        sp?.flagReason ?? null,
      consumables: cr ? {
        k:         cr.kPct,
        c:         cr.cPct,
        m:         cr.mPct,
        y:         cr.yPct,
        r1:        cr.r1Pct,
        r2:        cr.r2Pct,
        r3:        cr.r3Pct,
        r4:        cr.r4Pct,
        wasteTone: cr.wasteTonePct,
      } : null,
    };
  }));

  return {
    exportedAt: new Date().toISOString(),
    header: {
      customerName:           cycle.contract?.customer?.name ?? '',
      contractNumber:         cycle.contract?.contractNumber ?? '',
      officialContractNumber: cycle.contract?.officialContractNumber ?? null,
      period:                 cycle.cycleName ?? '',
      periodStart:            toPeriodStr(cycle.periodStart),
      periodEnd:              toPeriodStr(cycle.periodEnd),
      currency:               cycle.contract?.currency ?? 'IQD',
      status:                 cycle.status,
    },
    contract: {
      contractMode:  cycle.contract?.contractMode ?? 'osg',
      fixedCharge:   Number(cycle.contract?.fixedCharge)   || 0,
      bwPrice:       Number(cycle.contract?.bwPrice)       || 0,
      colorPrice:    Number(cycle.contract?.colorPrice)    || 0,
      minBwPages:    Number(cycle.contract?.minBwPages)    || 0,
      minColorPages: Number(cycle.contract?.minColorPages) || 0,
    },
    printers,
    invoices:            summary.invoices ?? [],
    grandTotal:          summary.grandTotal ?? 0,
    manualBillingAmount: cycle.manualBillingAmount ?? null,
  };
}

// ── Odoo order-line builders ─────────────────────────────────────────────────

const MONTH_NAMES_EN = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function toPeriodLabel(value) {
  const d = value instanceof Date ? value : new Date(value);
  const baghdad = new Date(d.getTime() + BAGHDAD_OFFSET_MS);
  return `${MONTH_NAMES_EN[baghdad.getUTCMonth()]} ${baghdad.getUTCFullYear()}`;
}

// Converts one invoice group (from applyInvoiceRules) into flat order lines.
// Returns [] when charges are deferred or zero — callers omit empty SOs automatically.
function buildInvoiceOrderLines(invoice, periodLabel, customerName) {
  const lines = [];
  const b = invoice.billing;
  const sn = invoice.serialNumber ?? null;
  const snLabel = sn
    ? ` — SN#${sn}`
    : invoice.serialNumbers?.length
      ? ` — ${invoice.serialNumbers.map(s => `SN#${s}`).join(', ')}`
      : '';
  const baseDesc = `${customerName}${snLabel} — ${periodLabel}`;

  // PSG (non-simple): A4 and A3 page lines — split mode not applicable to PSG
  if (b.billingType === 'psg') {
    if ((b.totalA4 ?? 0) > 0 && (b.a4Price ?? 0) > 0) {
      lines.push({ type: 'a4_pages', serialNumber: sn, description: `A4 Pages — ${baseDesc}`, qty: b.totalA4, unitPrice: b.a4Price, subtotal: b.a4Cost });
    }
    if ((b.totalA3 ?? 0) > 0 && (b.a3Price ?? 0) > 0) {
      lines.push({ type: 'a3_pages', serialNumber: sn, description: `A3 Pages — ${baseDesc}`, qty: b.totalA3, unitPrice: b.a3Price, subtotal: b.a3Cost });
    }
    return lines;
  }

  // Fixed charge — zeroed and flagged as fixedChargeDeferred when not the billing month
  if (!b.fixedChargeDeferred && (b.fixedCharge ?? 0) > 0) {
    lines.push({
      type:        'fixed_charge',
      serialNumber: sn,
      description: `Fixed Charge — ${baseDesc}`,
      qty:         1,
      unitPrice:   b.fixedCharge,
      subtotal:    b.fixedCharge,
    });
  }

  // Click charges — zeroed and flagged as excessDeferred when not the excess billing month
  if (!b.excessDeferred) {
    // per_click → bwUnits; minimum_volume → bwExcess; psg_simple → bwUnits
    const bwQty       = b.bwUnits ?? b.bwExcess ?? 0;
    const bwUnitPrice = b.bwPrice ?? b.a4Price ?? 0;
    if (bwQty > 0 && (b.bwCost ?? 0) > 0) {
      lines.push({
        type:        'bw_clicks',
        serialNumber: sn,
        description: `BW Impressions — ${baseDesc}`,
        qty:         bwQty,
        unitPrice:   bwUnitPrice,
        subtotal:    b.bwCost,
      });
    }

    if (!invoice.allBwOnly) {
      const colorQty       = b.colorUnits ?? b.colorExcess ?? 0;
      const colorUnitPrice = b.colorPrice ?? b.a4Price ?? 0;
      if (colorQty > 0 && (b.colorCost ?? 0) > 0) {
        lines.push({
          type:        'color_clicks',
          serialNumber: sn,
          description: `Color Impressions — ${baseDesc}`,
          qty:         colorQty,
          unitPrice:   colorUnitPrice,
          subtotal:    b.colorCost,
        });
      }
    }
  }

  return lines;
}

// Groups flat lines into sale-order buckets based on the contract's odooOrderSplit rule.
// SOs with no lines or zero subtotal are omitted — this naturally handles deferred
// quarters (e.g. fixed-charge month not due → fixed SO empty → dropped).
function groupIntoOrders(allLines, splitMode, periodLabel) {
  const defs =
    splitMode === 'fixed_separate'
      ? [
          { orderType: 'fixed_charge', types: ['fixed_charge'],                                        label: `Fixed Charges — ${periodLabel}` },
          { orderType: 'clicks',       types: ['bw_clicks', 'color_clicks', 'a4_pages', 'a3_pages'],  label: `Usage Charges — ${periodLabel}` },
        ]
      : splitMode === 'all_separate'
      ? [
          { orderType: 'fixed_charge',  types: ['fixed_charge'],               label: `Fixed Charges — ${periodLabel}` },
          { orderType: 'bw_clicks',     types: ['bw_clicks', 'a4_pages'],      label: `BW Impressions — ${periodLabel}` },
          { orderType: 'color_clicks',  types: ['color_clicks', 'a3_pages'],   label: `Color Impressions — ${periodLabel}` },
        ]
      : [
          { orderType: 'all', types: ['fixed_charge', 'bw_clicks', 'color_clicks', 'a4_pages', 'a3_pages'], label: `Billing — ${periodLabel}` },
        ];

  const orders = [];
  for (const def of defs) {
    const lines    = allLines.filter(l => def.types.includes(l.type));
    const subtotal = lines.reduce((s, l) => s + l.subtotal, 0);
    if (lines.length === 0 || subtotal === 0) continue;
    orders.push({ orderType: def.orderType, label: def.label, subtotal, lines });
  }
  return orders;
}

// ── Odoo export ─────────────────────────────────────────────────────────────

// Exporting a confirmed cycle's orders marks them 'pending' on the cycle (Odoo then reports back).
async function markOdooOrdersPending(cycleId, orders) {
  const pendingEntries = orders.map(o => ({
    orderType:    o.orderType,
    status:       'pending',
    odooRef:      null,
    errorCode:    null,
    errorMessage: null,
    syncedAt:     null,
  }));
  await pool.query(
    `UPDATE billing_cycles SET odoo_orders = $1, odoo_status = 'pending' WHERE id = $2`,
    [JSON.stringify(pendingEntries), cycleId],
  );
}

// ignoreLock: build from live data even if the cycle is locked (used to take a snapshot).
// readOnly:   skip the 'mark orders pending' write (a snapshot must not have side effects).
export async function getOdooExportData(cycleId, { ignoreLock = false, readOnly = false } = {}) {
  const cycle = await cycleRepo.findById(cycleId);
  if (!cycle) {
    const err = new Error('Billing cycle not found');
    err.status = 404;
    throw err;
  }

  if (cycle.isLocked && !ignoreLock) {
    const snap = await cycleRepo.getLockedSnapshot(cycleId);
    if (snap?.odoo) {
      const orders = snap.odoo.billing?.orders ?? [];
      if (!readOnly && orders.length > 0 && cycle.status === 'confirmed') {
        await markOdooOrdersPending(cycleId, orders);
      }
      return {
        ...snap.odoo,
        exportedAt: new Date().toISOString(),
        cycle: { ...snap.odoo.cycle, status: cycle.status },
      };
    }
  }

  const summary = await getBillingCycleSummary(cycleId, { ignoreLock });

  const rawReadings = await readingRepo.findAllWithEngineerForOdoo(cycleId, cycle.contractId);

  const [consumables, engineerPerformance] = await Promise.all([
    consumableReadingRepo.findAll({ billingCycleId: cycleId }),
    performanceRepo.getEngineersByCycle(cycleId),
  ]);

  const consumableByPrinter = new Map();
  for (const cr of consumables) {
    if (!consumableByPrinter.has(cr.printerId)) consumableByPrinter.set(cr.printerId, cr);
  }

  const invoiceRulesForPrev = cycle.contract?.invoiceRules ?? {};
  const isQuarterly = usesQuarterEndBaseline(invoiceRulesForPrev);

  const printers = await Promise.all(rawReadings.map(async (reading) => {
    const summaryPrinter = summary.printers?.find(p => p.printerId === reading.printerId);

    let prevReading;
    if (isQuarterly) {
      const targetDate = getPrevQuarterEndDate(invoiceRulesForPrev.contractStartDate, cycle.periodEnd);
      prevReading = await readingRepo.getPreviousQuarterEndCycleReading(
        reading.printerId, cycleId, targetDate,
      );
    } else {
      prevReading = await readingRepo.getPreviousCycleReading(
        reading.printerId, cycleId, cycle.periodStart,
      );
    }

    const a4Bw    = prevReading ? Math.max(0, reading.a4Bw    - prevReading.a4Bw)    : 0;
    const a3Bw    = prevReading ? Math.max(0, reading.a3Bw    - prevReading.a3Bw)    : 0;
    const a4Color = prevReading ? Math.max(0, reading.a4Color - prevReading.a4Color)  : 0;
    const a3Color = prevReading ? Math.max(0, reading.a3Color - prevReading.a3Color)  : 0;

    const cr = consumableByPrinter.get(reading.printerId) ?? null;

    return {
      id:           reading.printerId,
      serialNumber: reading.serialNumber,
      model:        reading.model,
      isBwOnly:     reading.isBwOnly ?? false,
      engineer: {
        id:   reading.engineerId,
        name: reading.engineerName,
      },
      pagesUsed:  { a4Bw, a3Bw, a4Color, a3Color },
      billable:   {
        bw:    summaryPrinter?.billableBw    ?? 0,
        color: summaryPrinter?.billableColor ?? 0,
      },
      toner: cr ? {
        c:  cr.cPct,
        m:  cr.mPct,
        y:  cr.yPct,
        k:  cr.kPct,
        r1: cr.r1Pct,
        r2: cr.r2Pct,
        r3: cr.r3Pct,
        r4: cr.r4Pct,
      } : null,
      flagged:    summaryPrinter?.flagged    ?? false,
      flagReason: summaryPrinter?.flagReason ?? null,
    };
  }));

  const toPeriodStr = v => {
    const d = v instanceof Date ? v : new Date(v);
    const baghdad = new Date(d.getTime() + BAGHDAD_OFFSET_MS);
    return `${baghdad.getUTCFullYear()}-${String(baghdad.getUTCMonth() + 1).padStart(2, '0')}-${String(baghdad.getUTCDate()).padStart(2, '0')}`;
  };

  return {
    exportedAt: new Date().toISOString(),
    cycle: {
      id:          cycle.id,
      name:        cycle.cycleName,
      periodStart: toPeriodStr(cycle.periodStart),
      periodEnd:   toPeriodStr(cycle.periodEnd),
      status:      cycle.status,
    },
    contract: {
      id:                     cycle.contractId,
      contractNumber:         cycle.contract.contractNumber,
      officialContractNumber: cycle.contract.officialContractNumber ?? null,
      serviceType:            cycle.contract.serviceType ?? null,
      contractMode:           cycle.contract.contractMode ?? 'osg',
      currency:               cycle.contract.currency ?? 'IQD',
      odoo_company:           cycle.contract.odooCompany ?? null,
    },
    customer: {
      id:   cycle.contract.customer.id,
      name: cycle.contract.customer.name,
    },
    billing: {
      totalBillableBw:    summary.totals?.totalBillableBw    ?? 0,
      totalBillableColor: summary.totals?.totalBillableColor ?? 0,
      grandTotal:  (['LS', 'LO'].includes(cycle.contract.serviceType) && cycle.manualBillingAmount != null)
        ? cycle.manualBillingAmount
        : (summary.grandTotal ?? 0),
      orders: await (async () => {
        const splitMode    = cycle.contract.invoiceRules?.odooOrderSplit ?? 'single';
        const periodLabel  = toPeriodLabel(cycle.periodStart);
        const customerName = cycle.contract.customer.name;
        const allLines     = (summary.invoices ?? []).flatMap(inv => buildInvoiceOrderLines(inv, periodLabel, customerName));
        const orders       = groupIntoOrders(allLines, splitMode, periodLabel);

        if (!readOnly && orders.length > 0 && cycle.status === 'confirmed') {
          await markOdooOrdersPending(cycleId, orders);
        }

        return orders;
      })(),
    },
    printers,
    engineerPerformance,
  };
}
