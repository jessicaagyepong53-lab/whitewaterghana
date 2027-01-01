'use strict';

const crypto = require('node:crypto');

const RECONCILIATIONS_KEY = 'ww_accounting_reconciliations';
const ACCOUNTING_START_MONTH = '2026-03';

function calculateLedgerBookBalance(ledger, accountName, period) {
	const accountKey = String(accountName || '').trim().toLowerCase();
	const lastDay = new Date(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0).getDate();
	const periodEnd = `${period}-${String(lastDay).padStart(2, '0')}`;
	return (Array.isArray(ledger) ? ledger : []).reduce((balance, entry) => {
		if (!entry || String(entry.type || '').toLowerCase() !== 'asset') return balance;
		if (String(entry.account || '').trim().toLowerCase() !== accountKey) return balance;
		const date = String(entry.date || '').slice(0, 10);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > periodEnd) return balance;
		const debit = Number(entry.debit || 0);
		const credit = Number(entry.credit || 0);
		if (!Number.isFinite(debit) || !Number.isFinite(credit)) return balance;
		return balance + debit - credit;
	}, 0);
}

function buildReconciliationSnapshot(input, context) {
	const period = String(input.period || '').trim();
	const accountId = String(input.companyAccountId || '').trim();
	const ledgerAccount = String(input.ledgerAccount || '').trim();
	const rawStatementBalance = input.statementBalance;
	const statementBalance = rawStatementBalance == null || String(rawStatementBalance).trim() === ''
		? NaN
		: Number(rawStatementBalance);
	const notes = String(input.notes || '').trim();
	const periodIsValid = /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
	const now = new Date(context.now);
	const currentMonth = now.toISOString().slice(0, 7);

	if (!periodIsValid || period < ACCOUNTING_START_MONTH || period > currentMonth) {
		throw context.createError(400, `Choose a reconciliation month from ${ACCOUNTING_START_MONTH} through the current month.`);
	}
	if (!accountId || !ledgerAccount) {
		throw context.createError(400, 'Choose a company bank/MoMo account and its General Ledger account.');
	}
	if (accountId.length > 100 || ledgerAccount.length > 120 || notes.length > 1000) {
		throw context.createError(400, 'Account names or notes are longer than the allowed limit.');
	}
	if (!Number.isFinite(statementBalance)) {
		throw context.createError(400, 'Enter a valid statement closing balance.');
	}
	const account = context.accounts.find((row) => row.id === accountId && String(row.status || '').toLowerCase() === 'active');
	if (!account) throw context.createError(400, 'Choose an active company bank/MoMo account.');
	const matchingAssetEntries = context.ledger.filter((entry) =>
		entry
		&& String(entry.type || '').toLowerCase() === 'asset'
		&& String(entry.account || '').trim().toLowerCase() === ledgerAccount.toLowerCase()
	);
	if (!matchingAssetEntries.length) {
		throw context.createError(400, 'The selected General Ledger account must exist as an Asset account before it can be reconciled.');
	}
	const bookBalance = calculateLedgerBookBalance(context.ledger, ledgerAccount, period);
	const difference = Math.round((statementBalance - bookBalance) * 100) / 100;
	const priorCount = context.priorRecords.filter((row) => row.companyAccountId === accountId && row.period === period).length;
	if ((Math.abs(difference) >= 0.005 || priorCount > 0) && !notes) {
		throw context.createError(400, 'Add a note explaining the difference or why this reconciliation is being resubmitted.');
	}

	return {
		id: context.id,
		period,
		companyAccountId: account.id,
		accountType: account.type,
		provider: account.provider,
		accountName: account.accountName,
		ledgerAccount,
		statementBalance: Math.round(statementBalance * 100) / 100,
		bookBalance: Math.round(bookBalance * 100) / 100,
		difference,
		status: Math.abs(difference) < 0.005 ? 'matched' : 'difference',
		notes,
		createdAt: context.now,
		createdBy: context.createdBy,
	};
}

function mountAccountingReconciliationRoutes(app, deps) {
	const {
		ensureAuthenticated,
		ensureRole,
		AppData,
		logActivity,
		nowIso,
		createError,
		normalizeCompanyPaymentAccounts,
	} = deps;

	app.get('/api/accounting/reconciliations', ensureAuthenticated, ensureRole('accounting'), async (_req, res, next) => {
		try {
			const doc = await AppData.findOne({ key: RECONCILIATIONS_KEY }).lean();
			const records = Array.isArray(doc && doc.data) ? doc.data : [];
			res.json({ reconciliations: records });
		} catch (error) {
			next(error);
		}
	});

	app.post('/api/accounting/reconciliations', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {
		try {
			const [accountDoc, ledgerDoc, reconciliationDoc] = await Promise.all([
				AppData.findOne({ key: 'ww_company_payment_accounts' }).lean(),
				AppData.findOne({ key: 'ww_accounting_data_v2' }).lean(),
				AppData.findOne({ key: RECONCILIATIONS_KEY }).lean(),
			]);
			const accounts = normalizeCompanyPaymentAccounts(accountDoc && accountDoc.data);
			const ledger = ledgerDoc && ledgerDoc.data && Array.isArray(ledgerDoc.data.ledger)
				? ledgerDoc.data.ledger
				: [];
			const priorRecords = Array.isArray(reconciliationDoc && reconciliationDoc.data)
				? reconciliationDoc.data
				: [];
			const now = nowIso();
			const record = buildReconciliationSnapshot(req.body || {}, {
				accounts,
				ledger,
				priorRecords,
				now,
				id: `RECON-${crypto.randomUUID()}`,
				createdBy: req.user.name || req.user.email,
				createError,
			});
			await AppData.updateOne(
				{ key: RECONCILIATIONS_KEY },
				{ $setOnInsert: { key: RECONCILIATIONS_KEY }, $push: { data: record } },
				{ upsert: true },
			);
			await logActivity({
				req,
				action: 'create',
				entityType: 'accountingReconciliation',
				entityId: record.id,
				details: `${record.period} ${record.accountType} reconciliation for ${record.accountName}: ${record.status}; difference ${record.difference}`,
			});
			res.status(201).json({ ok: true, reconciliation: record });
		} catch (error) {
			next(error);
		}
	});
}

module.exports = {
	RECONCILIATIONS_KEY,
	calculateLedgerBookBalance,
	buildReconciliationSnapshot,
	mountAccountingReconciliationRoutes,
};
