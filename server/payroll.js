'use strict';
/**
 * Payroll module: every rate and tax band comes from settings entered by a
 * manager/CEO. Nothing about SSNIT or PAYE is hard-coded here.
 *
 * Settings are stored in AppData under 'payrollSettings';
 * saved payslips under 'payrollRuns'.
 */

const SETTINGS_KEY = 'payrollSettings';
const RUNS_KEY = 'payrollRuns';
const ALLOWANCE_KEYS = ['transport', 'housing', 'professional'];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const isPct = (v) => Number.isFinite(v) && v >= 0 && v <= 100;

/* ---------- validation ---------- */

function validateSettings(input) {
  const body = input || {};
  const ssnit = body.ssnit || {};
  const employeeRate = Number(ssnit.employeeRate);
  const employerRate = Number(ssnit.employerRate);
  if (!isPct(employeeRate)) throw new Error('SSNIT employee rate must be between 0 and 100.');
  if (!isPct(employerRate)) throw new Error('SSNIT employer rate must be between 0 and 100.');
  const base = ssnit.base === 'gross' ? 'gross' : 'basic';

  const bands = Array.isArray(body.payeBands) ? body.payeBands : [];
  if (!bands.length) throw new Error('Add at least one PAYE band.');
  const payeBands = bands.map((b, i) => {
    const rate = Number(b.rate);
    if (!isPct(rate)) throw new Error(`PAYE band ${i + 1}: rate must be between 0 and 100.`);
    const last = i === bands.length - 1;
    if (last) return { width: null, rate };
    const width = Number(b.width);
    if (!Number.isFinite(width) || width <= 0) {
      throw new Error(`PAYE band ${i + 1}: enter the amount of income this band covers (more than 0). Only the last band is left open-ended.`);
    }
    return { width: round2(width), rate };
  });

  const taxableAllowances = {};
  ALLOWANCE_KEYS.concat('other').forEach((k) => {
    taxableAllowances[k] = Boolean(body.taxableAllowances && body.taxableAllowances[k]);
  });

  return { ssnit: { employeeRate, employerRate, base }, payeBands, taxableAllowances };
}

/* ---------- calculation (pure, easy to test) ---------- */

function computePaye(taxableIncome, bands) {
  let remaining = taxableIncome;
  let tax = 0;
  const breakdown = [];
  for (const band of bands) {
    if (remaining <= 0) break;
    const slice = band.width == null ? remaining : Math.min(remaining, band.width);
    const amount = round2((slice * band.rate) / 100);
    breakdown.push({ income: round2(slice), rate: band.rate, tax: amount });
    tax += amount;
    remaining -= slice;
  }
  return { tax: round2(tax), breakdown };
}

function calculatePayslip(input, settings) {
  const basic = money(input.basic);
  const overtime = money(input.overtime);
  const loan = money(input.loan);
  const extraEarnings = money(input.extraEarnings);       // bonus, commission, etc. (custom rows)
  const otherAllowances = money(input.otherAllowances);   // custom allowance rows
  const otherDeductions = money(input.otherDeductions);   // union fee, advance recovery, etc.
  const allowances = {};
  ALLOWANCE_KEYS.forEach((k) => {
    allowances[k] = money(input.allowances && input.allowances[k]);
  });

  const totalAllowances = round2(ALLOWANCE_KEYS.reduce((s, k) => s + allowances[k], 0) + otherAllowances);
  const grossPay = round2(basic + overtime + extraEarnings);

  const ssnitBase = settings.ssnit.base === 'gross' ? grossPay : basic;
  const employeeSsnit = round2((ssnitBase * settings.ssnit.employeeRate) / 100);
  const employerSsnit = round2((ssnitBase * settings.ssnit.employerRate) / 100);

  const taxableAllowances = round2(
    ALLOWANCE_KEYS.reduce((s, k) => s + (settings.taxableAllowances[k] ? allowances[k] : 0), 0)
      + (settings.taxableAllowances.other ? otherAllowances : 0),
  );
  const taxableIncome = round2(Math.max(0, grossPay + taxableAllowances - employeeSsnit));
  const paye = computePaye(taxableIncome, settings.payeBands);

  // 'loan' is kept for the standalone payslip page; the accounting slip sends all
  // manually typed deductions (loan included) as otherDeductions.
  const totalDeductions = round2(employeeSsnit + paye.tax + loan + otherDeductions);
  const rawNet = round2(grossPay + totalAllowances - totalDeductions);

  return {
    basic, overtime, grossPay, allowances, totalAllowances,
    ssnitBase: round2(ssnitBase),
    ssnitEmployeeRate: settings.ssnit.employeeRate,
    employeeSsnit, employerSsnit,
    taxableIncome, paye: paye.tax, payeBreakdown: paye.breakdown,
    loan, otherDeductions, totalDeductions,
    netPay: rawNet < 0 ? 0 : rawNet,
    deductionsExceedPay: rawNet < 0,
    employerCost: round2(grossPay + totalAllowances + employerSsnit),
  };
}

/* ---------- routes ---------- */

function mountPayrollRoutes(app, deps) {
  const { ensureAuthenticated, ensureRole, AppData, createError, logActivity, nowIso } = deps;
  const guard = [ensureAuthenticated, ensureRole('accounting')]; // CEO + Manager

  async function read(key, fallback) {
    const doc = await AppData.findOne({ key }).lean();
    return doc && doc.data != null ? doc.data : fallback;
  }
  async function write(key, data) {
    await AppData.updateOne({ key }, { key, data }, { upsert: true });
    if (typeof deps.broadcastRealtimeUpdate === 'function') {
      deps.broadcastRealtimeUpdate({ key, source: null });
    }
  }
  async function requireSettings() {
    const settings = await read(SETTINGS_KEY, null);
    if (!settings) {
      throw createError(409, 'Payroll settings have not been set up yet. A manager must enter the SSNIT rates and PAYE bands first.');
    }
    return settings;
  }

  app.get('/api/payroll/settings', ...guard, async (_req, res, next) => {
    try {
      res.json({ settings: await read(SETTINGS_KEY, null) });
    } catch (e) { next(e); }
  });

  app.put('/api/payroll/settings', ...guard, async (req, res, next) => {
    try {
      let clean;
      try { clean = validateSettings(req.body); } catch (e) { throw createError(400, e.message); }
      const settings = {
        ...clean,
        updatedAt: nowIso(),
        updatedBy: (req.user && (req.user.email || req.user.name)) || 'unknown',
      };
      await write(SETTINGS_KEY, settings);
      await logActivity({ req, action: 'update', entityType: 'payrollSettings', entityId: 'payrollSettings' });
      res.json({ ok: true, settings });
    } catch (e) { next(e); }
  });

  app.post('/api/payroll/calculate', ...guard, async (req, res, next) => {
    try {
      const settings = await requireSettings();
      res.json({ result: calculatePayslip(req.body || {}, settings) });
    } catch (e) { next(e); }
  });

  app.get('/api/payroll/runs', ...guard, async (_req, res, next) => {
    try {
      res.json({ runs: await read(RUNS_KEY, []) });
    } catch (e) { next(e); }
  });

  app.post('/api/payroll/runs', ...guard, async (req, res, next) => {
    try {
      const body = req.body || {};
      const employeeName = String(body.employeeName || '').trim();
      const period = String(body.period || '').trim();
      if (!employeeName || !period) throw createError(400, 'Employee name and pay period are required.');

      const settings = await requireSettings();
      const runs = await read(RUNS_KEY, []);
      const employeeId = String(body.employeeId || '').trim();
      const clash = runs.some((r) => r.period.toLowerCase() === period.toLowerCase()
        && (employeeId ? r.employeeId === employeeId : r.employeeName.toLowerCase() === employeeName.toLowerCase()));
      if (clash) throw createError(409, `A payslip for ${employeeName} for ${period} has already been saved.`);

      const maxNum = runs.reduce((m, r) => {
        const x = /^PAY-(\d+)$/.exec(r.runId || '');
        return x ? Math.max(m, Number(x[1])) : m;
      }, 0);
      const run = {
        runId: `PAY-${String(maxNum + 1).padStart(4, '0')}`,
        employeeName, employeeId, period,
        position: String(body.position || '').trim(),
        department: String(body.department || '').trim(),
        input: {
          basic: money(body.basic), overtime: money(body.overtime), loan: money(body.loan),
          allowances: body.allowances || {},
        },
        result: calculatePayslip(body, settings),
        settingsUsed: settings, // keeps old payslips unchanged when rates change later
        createdAt: nowIso(),
        createdBy: (req.user && (req.user.email || req.user.name)) || 'unknown',
      };
      await write(RUNS_KEY, [...runs, run]);
      await logActivity({ req, action: 'create', entityType: 'payrollRuns', entityId: run.runId });
      res.status(201).json({ ok: true, run });
    } catch (e) { next(e); }
  });
}

module.exports = { mountPayrollRoutes, calculatePayslip, validateSettings, computePaye };
