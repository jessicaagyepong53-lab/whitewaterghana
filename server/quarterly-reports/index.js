/* ═══════════════════════════════════════════════════════════════════
   QUARTERLY REPORTS MODULE — ROUTES + MAILER + SCHEDULER
   ───────────────────────────────────────────────────────────────────
   Mirrors the dependency-injection pattern already used by
   mountAssistantRoutes(app, deps) in server.js, so wiring this in is
   a two-line change there.

   CEO/Manager only, matching every other financial module in the app
   (Accounting, Reports). Uses req.user, which attachUser() already
   populates on every request before this module's routes run.
   ═══════════════════════════════════════════════════════════════════ */

const nodemailer = require('nodemailer');
const cron = require('node-cron');
const crypto = require('crypto');

const {
  justCompletedQuarter,
  quarterLabel,
  buildQuarterlyAnalysis,
  justCompletedYear,
  yearLabel,
  buildAnnualAnalysis,
  checkPeriodAvailability,
} = require('./analysis');
const { buildQuarterlyReportPDF, buildAnnualReportPDF } = require('./pdf');
const {
  resolveDiscountRate,
  setManualOverride,
  clearManualOverride,
  readConfig,
  writeConfig,
} = require('./discount-rate');

function isManagerOrCeo(user, specialAccessOverrides) {
  if (!user) return false;
  const role = String(user.role || '').trim().toLowerCase();
  if (role === 'ceo' || role === 'manager') return true;
  const overrides = (specialAccessOverrides && specialAccessOverrides[String(user.email || '').toLowerCase()]) || [];
  return overrides.includes('ceo');
}

// ── Review & approval sign-off ──
// Reviewed by is always the CEO. Prepared by is whoever generated the
// report manually (the logged-in user), or the CEO when the report is
// generated automatically by the cron. Dates are the generation date.
const CEO_EMAIL = 'ceo9@whitewaterghana.com';

function displayRole(role) {
  const r = String(role || '').trim();
  if (!r) return 'User';
  if (r.toLowerCase() === 'ceo') return 'CEO';
  return r.charAt(0).toUpperCase() + r.slice(1).toLowerCase();
}

function initialsOf(name) {
  const parts = String(name || '').split(/[\s.\-_]+/).filter(Boolean);
  if (!parts.length) return '';
  return parts.slice(0, 3).map((part) => part.charAt(0).toUpperCase()).join('');
}

// Ghana is on UTC all year (Africa/Accra), so the UTC date is the Accra date.
function formatSignoffDate(date) {
  const d = date instanceof Date ? date : new Date();
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd} / ${mm} / ${d.getUTCFullYear()}`;
}

async function buildSignoff({ User }, generatedBy) {
  let ceoDoc = null;
  if (User) {
    try { ceoDoc = await User.findOne({ email: CEO_EMAIL }).lean(); } catch (_error) { ceoDoc = null; }
  }
  const ceoName = (ceoDoc && ceoDoc.name) || 'CEO';
  const reviewer = { name: ceoName, role: 'CEO', initials: initialsOf(ceoName) };

  const generatorName = generatedBy && (generatedBy.name || generatedBy.email);
  const preparer = generatorName
    ? { name: generatorName, role: displayRole(generatedBy.role), initials: initialsOf(generatorName) }
    : { ...reviewer };

  return { preparer, reviewer, dateText: formatSignoffDate(new Date()) };
}

// Company mailbox: sends the reports and, by default, receives them too.
// A recipient saved via PUT /api/reports/quarterly/config always replaces this default.
const COMPANY_EMAIL = 'whitewaterwellscompanyltd@gmail.com';
const MAIL_SENDER = () => process.env.GMAIL_USER || COMPANY_EMAIL;

function buildMailTransport() {
  const gmailUser = MAIL_SENDER();
  const gmailAppPassword = process.env.GMAIL_APP_PASSWORD;
  if (!gmailUser || !gmailAppPassword) {
    throw new Error('GMAIL_USER and GMAIL_APP_PASSWORD environment variables must be set to send quarterly reports.');
  }
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: gmailUser, pass: gmailAppPassword },
  });
}

async function resolveRecipients(AppData) {
  const config = await readConfig(AppData);
  const fromConfig = Array.isArray(config.recipientEmails) ? config.recipientEmails.filter(Boolean) : [];
  if (fromConfig.length) return fromConfig;
  const fromEnv = String(process.env.REPORT_RECIPIENT_EMAILS || '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (fromEnv.length) return fromEnv;
  return [COMPANY_EMAIL];
}

/* ── Record Vault archiving ───────────────────────────────────────────
   Every generated report is saved into Record Vault → Financial Reports
   BEFORE the email is attempted, so a lapsed Gmail app password, a
   missing recipient config, or any other mail failure can never cause a
   report to simply not exist anywhere. The vault entry is written with
   emailed:false first, then patched with the real outcome once the send
   attempt (succeeds or fails) — so even a hard crash mid-send still
   leaves an honest "not emailed" record behind rather than nothing.
   Deliberately reads/writes the same 'ww_record_vault' AppData document
   server.js uses, in the same shape the vault UI already expects
   (fileId/fileName/category/uploadDate/... plus the report-specific
   periodLabel/summary/emailed/recipients/emailError fields).
   ═══════════════════════════════════════════════════════════════════ */

const RECORD_VAULT_KEY = 'ww_record_vault';

async function readVaultData(AppData) {
  const doc = await AppData.findOne({ key: RECORD_VAULT_KEY }).lean();
  const data = (doc && doc.data && typeof doc.data === 'object') ? doc.data : {};
  return {
    companyDocuments: Array.isArray(data.companyDocuments) ? data.companyDocuments : [],
    receipts: Array.isArray(data.receipts) ? data.receipts : [],
    financialReports: Array.isArray(data.financialReports) ? data.financialReports : [],
    folders: Array.isArray(data.folders) ? data.folders : [],
  };
}

async function writeVaultData(AppData, data, broadcastRealtimeUpdate) {
  await AppData.updateOne({ key: RECORD_VAULT_KEY }, { key: RECORD_VAULT_KEY, data }, { upsert: true });
  if (typeof broadcastRealtimeUpdate === 'function') {
    broadcastRealtimeUpdate({ key: RECORD_VAULT_KEY, source: 'quarterly-reports' });
  }
}

function findOrCreateReportYearFolder(vaultData, category, year, section, nowIso) {
  const reportFolderName = category === 'Quarterly Report'
    ? 'Quarterly Reports'
    : category === 'Annual Report'
      ? 'Annual Reports'
      : '';
  const numericYear = Number(year);
  if (!reportFolderName || !Number.isInteger(numericYear) || numericYear < 1900 || numericYear > 9999) return null;

  const findOrCreateFolder = (name, parentFolderId) => {
    const existing = vaultData.folders.find((folder) => (
      String(folder.section || '') === section
      && String(folder.parentFolderId || '') === String(parentFolderId || '')
      && String(folder.name || '') === name
    ));
    if (existing) return existing.folderId;

    const folder = {
      folderId: crypto.randomUUID(),
      section,
      name,
      parentFolderId: parentFolderId || null,
      createdAt: nowIso(),
    };
    vaultData.folders.push(folder);
    return folder.folderId;
  };

  const reportFolderId = findOrCreateFolder(reportFolderName, null);
  return findOrCreateFolder(String(numericYear), reportFolderId);
}

function organizeExistingReportFolders(vaultData, section, nowIso) {
  for (const report of vaultData.financialReports) {
    const year = Number(report.year);
    if (!Number.isInteger(year) || year < 1900 || year > 9999) continue;
    const folderId = findOrCreateReportYearFolder(vaultData, report.category, year, section, nowIso);
    if (folderId && String(report.folderId || '') !== folderId) report.folderId = folderId;
  }
}

async function archiveReportToVault({ AppData, getGridFSBucket, broadcastRealtimeUpdate, nowIso }, {
  pdfBuffer, fileName, category, periodLabel, year, summary,
}) {
  if (typeof getGridFSBucket !== 'function') {
    // GridFS wasn't wired up for this deployment — don't let a missing
    // dependency crash report generation, just skip the archive step.
    console.warn('[Reports] getGridFSBucket not available — skipping Record Vault archive.');
    return null;
  }

  const bucket = getGridFSBucket();
  const uploadStream = bucket.openUploadStream(fileName, {
    contentType: 'application/pdf',
    metadata: { section: 'financialReports', uploadedBy: 'System (auto-generated)', uploadedAt: nowIso() },
  });
  await new Promise((resolve, reject) => {
    uploadStream.on('error', reject);
    uploadStream.on('finish', resolve);
    uploadStream.end(pdfBuffer);
  });

  const vaultData = await readVaultData(AppData);
  organizeExistingReportFolders(vaultData, 'financialReports', nowIso);
  const folderId = findOrCreateReportYearFolder(vaultData, category, year, 'financialReports', nowIso);

  const record = {
    fileId: String(uploadStream.id),
    fileName,
    storageFileName: fileName,
    category,
    uploadDate: nowIso(),
    uploadedBy: 'System (auto-generated)',
    fileSize: pdfBuffer.length,
    contentType: 'application/pdf',
    folderId,
    periodLabel,
    year,
    summary,
    emailed: false,
    recipients: [],
    emailError: null,
  };

  vaultData.financialReports = [...vaultData.financialReports, record]
    .sort((a, b) => new Date(a.uploadDate || 0) - new Date(b.uploadDate || 0));
  await writeVaultData(AppData, vaultData, broadcastRealtimeUpdate);

  return record;
}

async function updateVaultReportEmailStatus({ AppData, broadcastRealtimeUpdate }, fileId, { emailed, recipients, emailError }) {
  if (!fileId) return;
  try {
    const vaultData = await readVaultData(AppData);
    let changed = false;
    vaultData.financialReports = vaultData.financialReports.map((entry) => {
      if (entry.fileId !== fileId) return entry;
      changed = true;
      return { ...entry, emailed, recipients, emailError: emailError || null };
    });
    if (changed) await writeVaultData(AppData, vaultData, broadcastRealtimeUpdate);
  } catch (error) {
    // Non-fatal: the report is already safely archived either way, this
    // just means its emailed/recipients fields stay at their initial
    // (false/empty) placeholder values until the next successful update.
    console.error('[Reports] Failed to update vault record email status:', error && error.message ? error.message : error);
  }
}

// Saving to the Record Vault must never stop a report from being sent, and a
// failed save must never be hidden. Returns the vault record, or null if the save failed.
async function safeArchive(ctx, args) {
  try {
    return await archiveReportToVault(ctx, args);
  } catch (error) {
    console.error('[Reports] Record Vault save failed:', error && error.message ? error.message : error);
    return null;
  }
}

function buildEmailBody(analysis, kind) {
  const n = analysis.narrative || {};
  const lines = [
    `Attached is the ${kind} business and financial report for ${analysis.label}.`,
    analysis.period ? `Reporting period: ${analysis.period.rangeText} (${analysis.period.monthNames.join(', ')}).` : '',
    '',
    n.headline || `Revenue: ${analysis.revenue.totalRevenue.toLocaleString()} | Net profit: ${analysis.profitRoi.netProfit.toLocaleString()}`,
    '',
    `ROI on assets: ${analysis.profitRoi.roiPercent === null ? 'n/a' : analysis.profitRoi.roiPercent + '%'} | Revenue variability (CV): ${analysis.revenue.coefficientOfVariation}% - ${analysis.revenue.variabilityBand}`,
    `Indicative NPV: ${analysis.npv.npv.toLocaleString()} at a ${(analysis.discountRateInfo.rate * 100).toFixed(1)}% discount rate (${analysis.discountRateInfo.benchmark})`,
    `Demand vs. supply: ${analysis.demandSupply.condition}`,
    analysis.budget && analysis.budget.available && analysis.budget.status !== 'no-budget' ? `Budget: ${analysis.budget.headline}` : '',
  ];
  if (analysis.partialYear) lines.push(`Note: operations ran for ${analysis.operatingMonths.length} of 12 months this year.`);
  if (n.risks && n.risks.length) {
    lines.push('', 'Risks to watch:');
    n.risks.slice(0, 4).forEach((r) => lines.push(`  - ${r}`));
  }
  if (n.actions && n.actions.length) {
    lines.push('', 'Recommended actions:');
    n.actions.slice(0, 3).forEach((r) => lines.push(`  - ${r}`));
  }
  lines.push('', 'The attached PDF contains the charts, seasonality diagnosis, BCG customer matrix, marginal analysis, NPV scenarios and the analyst outlook.', '', 'This is an automated message from the White Water Wells factory management system.');
  return lines.join('\n');
}

async function generateAndSendQuarterlyReport(deps, { year, quarter, dryRun = false, generatedBy = null, sendEmail = true }) {
  const { AppData, ProductionBatch, User, nowIso, getGridFSBucket, broadcastRealtimeUpdate } = deps;
  const discountRateInfo = await resolveDiscountRate({ AppData, nowIso });
  const analysis = await buildQuarterlyAnalysis({ AppData, ProductionBatch }, { year, quarter, discountRateInfo });
  if (!analysis.collections || !analysis.collections.invoiceCount) {
    const err = new Error(`No sales were recorded for ${analysis.label} (${analysis.period ? analysis.period.rangeText : ''}), so there is nothing to report on yet. Record the period's invoices in Sales & Invoicing and try again.`);
    err.status = 422;
    err.code = 'NO_DATA';
    throw err;
  }
  const signoff = await buildSignoff({ User }, generatedBy);
  const pdfBuffer = await buildQuarterlyReportPDF(analysis, { companyName: 'White Water Wells Ltd', signoff });

  if (dryRun) {
    return { analysis, pdfBuffer, emailed: false, recipients: [] };
  }

  // Archive first — this is the safety net, so it happens before we even
  // attempt to send mail, and its success does not depend on the email
  // step below succeeding.
  const vaultRecord = await safeArchive({ AppData, getGridFSBucket, broadcastRealtimeUpdate, nowIso }, {
    pdfBuffer,
    fileName: `WWW-Quarterly-Report-${analysis.year}-Q${analysis.quarter}.pdf`,
    category: 'Quarterly Report',
    periodLabel: analysis.label,
    year: analysis.year,
    summary: { revenue: analysis.revenue.totalRevenue, netProfit: analysis.profitRoi.netProfit },
  });

  if (!sendEmail) {
    return { analysis, pdfBuffer, saved: !!vaultRecord, emailed: false, recipients: [], emailError: null };
  }

  let recipients = [];
  let emailError = null;
  try {
    recipients = await resolveRecipients(AppData);
    if (!recipients.length) {
      throw new Error('No recipient email configured. Set one via PUT /api/reports/quarterly/config before sending.');
    }

    const transport = buildMailTransport();
    const subject = `White Water Wells — Quarterly Report — ${analysis.label}`;
    const emailText = buildEmailBody(analysis, 'quarterly');

    await transport.sendMail({
      from: `"White Water Wells Reports" <${MAIL_SENDER()}>`,
      to: recipients.join(', '),
      subject,
      text: emailText,
      attachments: [{
        filename: `WWW-Quarterly-Report-${analysis.year}-Q${analysis.quarter}.pdf`,
        content: pdfBuffer,
      }],
    });

    await writeConfig(AppData, { lastSentQuarterLabel: analysis.label, lastSentAt: nowIso() });
  } catch (error) {
    emailError = error && error.message ? error.message : String(error);
  }

  if (vaultRecord) {
    await updateVaultReportEmailStatus({ AppData, broadcastRealtimeUpdate }, vaultRecord.fileId, {
      emailed: !emailError,
      recipients,
      emailError,
    });
  }

  // A failed send is reported, not thrown: the report is already saved above.
  return { analysis, pdfBuffer, saved: !!vaultRecord, emailed: !emailError, recipients, emailError };
}

async function generateAndSendAnnualReport(deps, { year, dryRun = false, generatedBy = null, sendEmail = true }) {
  const { AppData, ProductionBatch, User, nowIso, getGridFSBucket, broadcastRealtimeUpdate } = deps;
  const discountRateInfo = await resolveDiscountRate({ AppData, nowIso });
  const analysis = await buildAnnualAnalysis({ AppData, ProductionBatch }, { year, discountRateInfo });
  if (!analysis.collections || !analysis.collections.invoiceCount) {
    const err = new Error(`No sales were recorded for ${analysis.label} (${analysis.period ? analysis.period.rangeText : ''}), so there is nothing to report on yet. Record the period's invoices in Sales & Invoicing and try again.`);
    err.status = 422;
    err.code = 'NO_DATA';
    throw err;
  }
  const signoff = await buildSignoff({ User }, generatedBy);
  const pdfBuffer = await buildAnnualReportPDF(analysis, { companyName: 'White Water Wells Ltd', signoff });

  if (dryRun) {
    return { analysis, pdfBuffer, emailed: false, recipients: [] };
  }

  const vaultRecord = await safeArchive({ AppData, getGridFSBucket, broadcastRealtimeUpdate, nowIso }, {
    pdfBuffer,
    fileName: `WWW-Annual-Report-${analysis.year}.pdf`,
    category: 'Annual Report',
    periodLabel: analysis.label,
    year: analysis.year,
    summary: { revenue: analysis.revenue.totalRevenue, netProfit: analysis.profitRoi.netProfit },
  });

  if (!sendEmail) {
    return { analysis, pdfBuffer, saved: !!vaultRecord, emailed: false, recipients: [], emailError: null };
  }

  let recipients = [];
  let emailError = null;
  try {
    recipients = await resolveRecipients(AppData);
    if (!recipients.length) {
      throw new Error('No recipient email configured. Set one via PUT /api/reports/quarterly/config before sending.');
    }

    const transport = buildMailTransport();
    const subject = `White Water Wells — Annual Report — ${analysis.label}`;
    const emailText = buildEmailBody(analysis, 'annual');

    await transport.sendMail({
      from: `"White Water Wells Reports" <${MAIL_SENDER()}>`,
      to: recipients.join(', '),
      subject,
      text: emailText,
      attachments: [{
        filename: `WWW-Annual-Report-${analysis.year}.pdf`,
        content: pdfBuffer,
      }],
    });

    await writeConfig(AppData, { lastSentAnnualLabel: analysis.label, lastSentAnnualAt: nowIso() });
  } catch (error) {
    emailError = error && error.message ? error.message : String(error);
  }

  if (vaultRecord) {
    await updateVaultReportEmailStatus({ AppData, broadcastRealtimeUpdate }, vaultRecord.fileId, {
      emailed: !emailError,
      recipients,
      emailError,
    });
  }

  // A failed send is reported, not thrown: the report is already saved above.
  return { analysis, pdfBuffer, saved: !!vaultRecord, emailed: !emailError, recipients, emailError };
}

async function reportPeriodAlreadyHandled(AppData, category, year, quarter) {
  const data = await AppData.findOne({ key: RECORD_VAULT_KEY }).lean();
  const reports = data && data.data && Array.isArray(data.data.financialReports)
    ? data.data.financialReports
    : [];
  const periodLabel = quarter ? quarterLabel(year, quarter) : yearLabel(year);
  const fileName = quarter
    ? `WWW-Quarterly-Report-${year}-Q${quarter}.pdf`
    : `WWW-Annual-Report-${year}.pdf`;
  if (reports.some((report) => (
    report.category === category
    && (report.fileName === fileName || report.periodLabel === periodLabel)
  ))) return true;

  const config = await readConfig(AppData);
  return quarter
    ? config.lastSentQuarterLabel === periodLabel
    : config.lastSentAnnualLabel === periodLabel;
}

async function runAutomaticReports(deps, now = new Date()) {
  const results = [];
  const completedQuarter = justCompletedQuarter(now);
  const quarterPeriodLabel = quarterLabel(completedQuarter.year, completedQuarter.quarter);
  if (!await reportPeriodAlreadyHandled(deps.AppData, 'Quarterly Report', completedQuarter.year, completedQuarter.quarter)) {
    try {
      const report = await generateAndSendQuarterlyReport(deps, {
        year: completedQuarter.year,
        quarter: completedQuarter.quarter,
      });
      results.push({
        period: quarterPeriodLabel,
        saved: !!report.saved,
        emailed: !!report.emailed,
        emailError: report.emailError || null,
      });
    } catch (error) {
      if (error && error.code === 'NO_DATA') {
        results.push({ period: quarterPeriodLabel, skipped: 'No sales data for this period.' });
      } else {
        throw error;
      }
    }
  }

  if (now.getMonth() === 0) {
    const completedYear = justCompletedYear(now).year;
    const annualPeriodLabel = yearLabel(completedYear);
    if (!await reportPeriodAlreadyHandled(deps.AppData, 'Annual Report', completedYear)) {
      try {
        const report = await generateAndSendAnnualReport(deps, { year: completedYear });
        results.push({
          period: annualPeriodLabel,
          saved: !!report.saved,
          emailed: !!report.emailed,
          emailError: report.emailError || null,
        });
      } catch (error) {
        if (error && error.code === 'NO_DATA') {
          results.push({ period: annualPeriodLabel, skipped: 'No sales data for this year.' });
        } else {
          throw error;
        }
      }
    }
  }
  return results;
}

function mountQuarterlyReportRoutes(app, deps) {
  const { AppData, ProductionBatch, nowIso, createError, ensureAuthenticated, SPECIAL_ACCESS_OVERRIDES, logActivity } = deps;
  // Record what a person did in the Business Activity log. Never blocks the report itself.
  async function logReportActivity(req, action, entityId, details) {
    try {
      if (typeof logActivity === 'function') {
        await logActivity({ req, action, entityType: 'report', entityId, details });
      }
    } catch (_logErr) { /* logging must never break a report */ }
  }

  function requireFinanceAccess(req, _res, next) {
    if (!req.user) { next(createError(401, 'Authentication required')); return; }
    if (!isManagerOrCeo(req.user, SPECIAL_ACCESS_OVERRIDES)) {
      next(createError(403, 'Only CEO or Manager can access quarterly reports'));
      return;
    }
    next();
  }

  const authGuards = ensureAuthenticated ? [ensureAuthenticated, requireFinanceAccess] : [requireFinanceAccess];

  app.get('/api/reports/cron', async (req, res, next) => {
    const secret = String(process.env.CRON_SECRET || '');
    if (!secret) {
      res.status(503).json({ ok: false, message: 'CRON_SECRET is not configured.' });
      return;
    }
    const expected = Buffer.from(`Bearer ${secret}`);
    const provided = Buffer.from(String(req.headers.authorization || ''));
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      res.status(401).json({ ok: false, message: 'Unauthorized.' });
      return;
    }
    try {
      if (typeof deps.ensureCurrentMonthShared === 'function') {
        await deps.ensureCurrentMonthShared();
      }
      res.json({ ok: true, reports: await runAutomaticReports(deps) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/reports/quarterly/config', ...authGuards, async (_req, res, next) => {
    try {
      const config = await readConfig(AppData);
      res.json({
        recipientEmails: Array.isArray(config.recipientEmails) ? config.recipientEmails : [],
        discountRateManualOverride: config.discountRateManualOverride || null,
        discountRateManualSetAt: config.discountRateManualSetAt || null,
        discountRateCacheAnnual: config.discountRateCacheAnnual || null,
        discountRateCacheAt: config.discountRateCacheAt || null,
        lastSentQuarterLabel: config.lastSentQuarterLabel || null,
        lastSentAt: config.lastSentAt || null,
        lastSentAnnualLabel: config.lastSentAnnualLabel || null,
        lastSentAnnualAt: config.lastSentAnnualAt || null,
      });
    } catch (error) { next(error); }
  });

  app.put('/api/reports/quarterly/config', ...authGuards, async (req, res, next) => {
    try {
      const body = req.body || {};
      if (Array.isArray(body.recipientEmails)) {
        const cleaned = body.recipientEmails
          .map((e) => String(e || '').trim())
          .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
        await writeConfig(AppData, { recipientEmails: cleaned });
      }
      if (body.discountRateManualOverride === null) {
        await clearManualOverride(AppData);
      } else if (body.discountRateManualOverride !== undefined) {
        await setManualOverride(AppData, nowIso, body.discountRateManualOverride);
      }
      const changed = [];
      if (Array.isArray(body.recipientEmails)) changed.push('recipient emails');
      if (body.discountRateManualOverride === null) changed.push('cleared the discount rate override');
      else if (body.discountRateManualOverride !== undefined) changed.push('discount rate override');
      if (changed.length) await logReportActivity(req, 'update', 'report-settings', changed.join(', '));
      const config = await readConfig(AppData);
      res.json({ ok: true, config });
    } catch (error) {
      if (error && error.message && !error.status) { next(createError(400, error.message)); return; }
      next(error);
    }
  });

  // ── Manual generation guards ──
  // The period-availability rule lives here (not in generateAnd*), so the
  // automatic cron, which deliberately fires at 23:55 on the final day of
  // a period, is never blocked by it.
  function parseQuarterParams(source) {
    const fallback = justCompletedQuarter(new Date());
    const year = Number(source && source.year) || fallback.year;
    const quarter = Number(source && source.quarter) || fallback.quarter;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return { error: 'Please choose a valid year.' };
    if (!Number.isInteger(quarter) || quarter < 1 || quarter > 4) return { error: 'Please choose a quarter between Q1 and Q4.' };
    return { year, quarter };
  }

  function parseYearParam(source) {
    const fallback = justCompletedYear(new Date());
    const year = Number(source && source.year) || fallback.year;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return { error: 'Please choose a valid year.' };
    return { year };
  }

  // Sends the structured "not available yet" response. Returns true if it
  // responded, so callers can stop.
  function respondIfNotAvailable(res, spec) {
    const availability = checkPeriodAvailability(spec, new Date());
    if (availability.available) return false;
    res.status(409).json({
      ok: false,
      code: 'PERIOD_NOT_ENDED',
      message: availability.message,
      label: availability.label,
      periodStart: availability.periodStart,
      periodEnd: availability.periodEnd,
      opensOn: availability.opensOn,
      opensOnText: availability.opensOnText,
      daysUntil: availability.daysUntil,
      inProgress: availability.inProgress,
      autoSendText: availability.autoSendText,
    });
    return true;
  }

  function respondKnownError(res, error) {
    if (error && error.code === 'NO_DATA') {
      res.status(422).json({ ok: false, code: 'NO_DATA', message: error.message });
      return true;
    }
    return false;
  }

  // One place that answers send/save requests honestly: saved? emailed? why not?
  async function respondWithReportResult(req, res, result, kind, sendRequested) {
    const label = result.analysis.label;
    if (!result.saved) {
      const msg = `The ${label} report was generated but could not be saved to the Record Vault.${result.emailed ? ' It was emailed.' : ''}`;
      await logReportActivity(req, 'create', label, `${kind} report generated, vault save failed`);
      res.status(result.emailed ? 200 : 500).json({ ok: !!result.emailed, saved: false, emailed: !!result.emailed, label, recipients: result.recipients, message: msg, error: msg });
      return;
    }
    if (!sendRequested) {
      await logReportActivity(req, 'create', label, `${kind} report saved to the Record Vault (not emailed)`);
      res.json({ ok: true, saved: true, emailed: false, label, message: `${label} report saved to the Record Vault.` });
      return;
    }
    if (result.emailed) {
      await logReportActivity(req, 'create', label, `${kind} report saved and sent by email`);
      res.json({ ok: true, saved: true, emailed: true, label, recipients: result.recipients });
      return;
    }
    const msg = `The ${label} report was saved to the Record Vault, but the email could not be sent: ${result.emailError}`;
    await logReportActivity(req, 'create', label, `${kind} report saved; email failed`);
    res.status(502).json({ ok: false, code: 'EMAIL_FAILED', saved: true, emailed: false, label, recipients: result.recipients, message: msg, error: msg });
  }

  app.get('/api/reports/quarterly/preview', ...authGuards, async (req, res, next) => {
    try {
      const parsed = parseQuarterParams(req.query);
      if (parsed.error) { res.status(400).json({ ok: false, code: 'BAD_INPUT', message: parsed.error }); return; }
      const { year, quarter } = parsed;
      if (respondIfNotAvailable(res, { periodType: 'quarter', year, quarter })) return;
      const result = await generateAndSendQuarterlyReport(deps, { year, quarter, dryRun: true, generatedBy: req.user });
      res.json({ label: quarterLabel(year, quarter), analysis: result.analysis });
    } catch (error) {
      if (respondKnownError(res, error)) return;
      next(error);
    }
  });

  app.post('/api/reports/quarterly/send-now', ...authGuards, async (req, res, next) => {
    try {
      const parsed = parseQuarterParams(req.body);
      if (parsed.error) { res.status(400).json({ ok: false, code: 'BAD_INPUT', message: parsed.error }); return; }
      const { year, quarter } = parsed;
      if (respondIfNotAvailable(res, { periodType: 'quarter', year, quarter })) return;
      const result = await generateAndSendQuarterlyReport(deps, { year, quarter, dryRun: false, generatedBy: req.user });
      await respondWithReportResult(req, res, result, 'quarterly', true);
    } catch (error) {
      if (respondKnownError(res, error)) return;
      if (error && error.message && !error.status) { next(createError(400, error.message)); return; }
      next(error);
    }
  });

  app.get('/api/reports/annual/preview', ...authGuards, async (req, res, next) => {
    try {
      const parsed = parseYearParam(req.query);
      if (parsed.error) { res.status(400).json({ ok: false, code: 'BAD_INPUT', message: parsed.error }); return; }
      const { year } = parsed;
      if (respondIfNotAvailable(res, { periodType: 'year', year })) return;
      const result = await generateAndSendAnnualReport(deps, { year, dryRun: true, generatedBy: req.user });
      res.json({ label: yearLabel(year), analysis: result.analysis });
    } catch (error) {
      if (respondKnownError(res, error)) return;
      next(error);
    }
  });

  app.post('/api/reports/annual/send-now', ...authGuards, async (req, res, next) => {
    try {
      const parsed = parseYearParam(req.body);
      if (parsed.error) { res.status(400).json({ ok: false, code: 'BAD_INPUT', message: parsed.error }); return; }
      const { year } = parsed;
      if (respondIfNotAvailable(res, { periodType: 'year', year })) return;
      const result = await generateAndSendAnnualReport(deps, { year, dryRun: false, generatedBy: req.user });
      await respondWithReportResult(req, res, result, 'annual', true);
    } catch (error) {
      if (respondKnownError(res, error)) return;
      if (error && error.message && !error.status) { next(createError(400, error.message)); return; }
      next(error);
    }
  });

  // Save only: generates the PDF and stores it in the Record Vault without emailing it.
  app.post('/api/reports/quarterly/save', ...authGuards, async (req, res, next) => {
    try {
      const parsed = parseQuarterParams(req.body);
      if (parsed.error) { res.status(400).json({ ok: false, code: 'BAD_INPUT', message: parsed.error }); return; }
      const { year, quarter } = parsed;
      if (respondIfNotAvailable(res, { periodType: 'quarter', year, quarter })) return;
      const result = await generateAndSendQuarterlyReport(deps, { year, quarter, dryRun: false, sendEmail: false, generatedBy: req.user });
      await respondWithReportResult(req, res, result, 'quarterly', false);
    } catch (error) {
      if (respondKnownError(res, error)) return;
      if (error && error.message && !error.status) { next(createError(400, error.message)); return; }
      next(error);
    }
  });

  app.post('/api/reports/annual/save', ...authGuards, async (req, res, next) => {
    try {
      const parsed = parseYearParam(req.body);
      if (parsed.error) { res.status(400).json({ ok: false, code: 'BAD_INPUT', message: parsed.error }); return; }
      const { year } = parsed;
      if (respondIfNotAvailable(res, { periodType: 'year', year })) return;
      const result = await generateAndSendAnnualReport(deps, { year, dryRun: false, sendEmail: false, generatedBy: req.user });
      await respondWithReportResult(req, res, result, 'annual', false);
    } catch (error) {
      if (respondKnownError(res, error)) return;
      if (error && error.message && !error.status) { next(createError(400, error.message)); return; }
      next(error);
    }
  });

  // Lets the Accounting page show which periods are open before anyone clicks.
  app.get('/api/reports/availability', ...authGuards, (req, res) => {
    const now = new Date();
    const year = Number(req.query.year) || now.getUTCFullYear();
    const quarters = [1, 2, 3, 4].map((quarter) => checkPeriodAvailability({ periodType: 'quarter', year, quarter }, now));
    res.json({ year, quarters, annual: checkPeriodAvailability({ periodType: 'year', year }, now) });
  });

  // The daily check also catches a period missed while the service was offline.
  // It only generates a period that is not already archived or marked sent.
  if (!process.env.VERCEL) {
    cron.schedule('15 0 * * *', async () => {
      try {
        const reports = await runAutomaticReports(deps);
        reports.forEach((report) => {
          if (report.emailError) console.error(`[Reports] ${report.period} archived but email failed: ${report.emailError}`);
          else console.log(`[Reports] Automatic result for ${report.period}: ${JSON.stringify(report)}`);
        });
      } catch (error) {
        console.error('[Reports] Automatic report check failed:', error && error.message ? error.message : error);
      }
    }, { timezone: 'Africa/Accra' });
  }
}

module.exports = {
  mountQuarterlyReportRoutes,
  generateAndSendQuarterlyReport,
  generateAndSendAnnualReport,
  findOrCreateReportYearFolder,
  runAutomaticReports,
};