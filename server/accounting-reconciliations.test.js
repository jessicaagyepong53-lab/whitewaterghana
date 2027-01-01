'use strict';

const assert = require('node:assert/strict');
const {
	calculateLedgerBookBalance,
	buildReconciliationSnapshot,
	mountAccountingReconciliationRoutes,
} = require('./accounting-reconciliations');

const ledger = [
	{ date: '2026-03-01', account: 'Bank - Main', type: 'asset', debit: 1000, credit: 0 },
	{ date: '2026-03-15', account: 'Bank - Main', type: 'asset', debit: 100, credit: 0 },
	{ date: '2026-03-20', account: 'Bank - Main', type: 'asset', debit: 0, credit: 25 },
	{ date: '2026-04-01', account: 'Bank - Main', type: 'asset', debit: 500, credit: 0 },
	{ date: '2026-03-20', account: 'Utilities', type: 'expense', debit: 25, credit: 0 },
];
assert.equal(calculateLedgerBookBalance(ledger, 'bank - main', '2026-03'), 1075);

const context = {
	accounts: [{ id: 'PAY-1', type: 'bank', provider: 'Test Bank', accountName: 'Operating', status: 'Active' }],
	ledger,
	priorRecords: [],
	now: '2026-04-10T12:00:00.000Z',
	id: 'RECON-1',
	createdBy: 'Finance Manager',
	createError(status, message) {
		const error = new Error(message);
		error.status = status;
		return error;
	},
};

const matched = buildReconciliationSnapshot({
	period: '2026-03',
	companyAccountId: 'PAY-1',
	ledgerAccount: 'Bank - Main',
	statementBalance: 1075,
	notes: '',
}, context);
assert.equal(matched.status, 'matched');
assert.equal(matched.difference, 0);
assert.equal(matched.bookBalance, 1075);

assert.throws(
	() => buildReconciliationSnapshot({
		period: '2026-03',
		companyAccountId: 'PAY-1',
		ledgerAccount: 'Bank - Main',
		statementBalance: 1070,
		notes: '',
	}, context),
	(error) => error.status === 400 && /note/i.test(error.message),
);
assert.throws(
	() => buildReconciliationSnapshot({
		period: '2026-03',
		companyAccountId: 'PAY-1',
		ledgerAccount: 'Bank - Main',
		statementBalance: 1075,
		notes: '',
	}, { ...context, priorRecords: [{ companyAccountId: 'PAY-1', period: '2026-03' }] }),
	(error) => error.status === 400 && /resubmitted/i.test(error.message),
);
assert.throws(
	() => buildReconciliationSnapshot({
		period: '2026-03',
		companyAccountId: 'PAY-1',
		ledgerAccount: 'Utilities',
		statementBalance: 25,
		notes: 'wrong ledger account',
	}, context),
	(error) => error.status === 400 && /Asset/i.test(error.message),
);
assert.throws(
	() => buildReconciliationSnapshot({
		period: '2026-03',
		companyAccountId: 'PAY-1',
		ledgerAccount: 'Bank - Main',
		statementBalance: '',
		notes: '',
	}, context),
	(error) => error.status === 400 && /closing balance/i.test(error.message),
);

async function testRoutes() {
	const handlers = {};
	const records = new Map([
		['ww_company_payment_accounts', { data: context.accounts }],
		['ww_accounting_data_v2', { data: { ledger } }],
	]);
	const activity = [];
	const app = {
		get(path, ...routeHandlers) { handlers[`GET ${path}`] = routeHandlers[routeHandlers.length - 1]; },
		post(path, ...routeHandlers) { handlers[`POST ${path}`] = routeHandlers[routeHandlers.length - 1]; },
	};
	const AppData = {
		findOne({ key }) {
			return { lean: async () => records.get(key) || null };
		},
		async updateOne({ key }, update) {
			const current = records.get(key) || { data: [] };
			if (update.$push && update.$push.data) current.data.push(update.$push.data);
			records.set(key, current);
		},
	};
	mountAccountingReconciliationRoutes(app, {
		ensureAuthenticated: (_req, _res, next) => next(),
		ensureRole: () => (_req, _res, next) => next(),
		AppData,
		logActivity: async (entry) => activity.push(entry),
		nowIso: () => context.now,
		createError: context.createError,
		normalizeCompanyPaymentAccounts: (value) => value,
	});

	const response = {
		statusCode: 200,
		status(value) { this.statusCode = value; return this; },
		json(value) { this.body = value; return this; },
	};
	let nextError = null;
	await handlers['POST /api/accounting/reconciliations']({
		body: {
			period: '2026-03',
			companyAccountId: 'PAY-1',
			ledgerAccount: 'Bank - Main',
			statementBalance: 1075,
			notes: '',
		},
		user: { name: 'Finance Manager', email: 'finance@example.test' },
	}, response, (error) => { nextError = error || null; });
	assert.equal(nextError, null);
	assert.equal(response.statusCode, 201);
	assert.equal(records.get('ww_accounting_reconciliations').data.length, 1);
	assert.equal(activity.length, 1);

	const readResponse = { json(value) { this.body = value; return this; } };
	await handlers['GET /api/accounting/reconciliations']({}, readResponse, (error) => { nextError = error || null; });
	assert.equal(nextError, null);
	assert.equal(readResponse.body.reconciliations.length, 1);
	console.log('Accounting reconciliation tests passed.');
}

testRoutes().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
