'use strict';

const assert = require('node:assert/strict');
const {
	resolveInvoiceMonth,
	buildMonthlyPaidRevenue,
	buildAvailableReportYears,
} = require('./sales-reporting');

assert.equal(resolveInvoiceMonth({ date: '2026-05-03T10:00:00Z' }, '2026-06'), '2026-05');
assert.equal(resolveInvoiceMonth({ id: 'INV-2026-05-0042' }, ''), '2026-05');
assert.equal(resolveInvoiceMonth({ id: 'old-invoice' }, '2026-05'), '2026-05');

const monthlyRevenue = buildMonthlyPaidRevenue([
	{
		month: '2026-05',
		invoices: [
			{ id: 'INV-2026-05-1', status: 'paid', amount: 120 },
			{ id: 'bucket-only', status: 'paid', amount: 30 },
			{ id: 'unpaid', status: 'unpaid', amount: 500 },
		],
	},
	{
		month: '2026-06',
		invoices: [
			{ id: 'INV-2026-05-1', status: 'paid', amount: 120 },
			{ id: 'dated-may', date: '2026-05-31', status: 'paid', amount: 50 },
		],
	},
]);
assert.deepEqual(monthlyRevenue, [
	{ key: '2026-05', year: 2026, month: 5, value: 200 },
	{ key: '2026-06', year: 2026, month: 6, value: 0 },
]);
assert.deepEqual(buildAvailableReportYears(2027, ['2026-05'], [2025, 'not-a-year']), [2027, 2026, 2025]);

console.log('Sales reporting tests passed.');
