'use strict';

const assert = require('node:assert/strict');
const {
	buildTrialBalance,
	buildStatementOfFinancialPosition,
	buildLedgerProfitAndLoss,
} = require('./accounting-reports');

const entries = [
	{ date: '2026-03-01', account: 'Bank', type: 'asset', debit: 1000, credit: 0 },
	{ date: '2026-03-01', account: 'Owner Capital', type: 'equity', debit: 0, credit: 1000 },
	{ date: '2026-03-10', account: 'Bank', type: 'asset', debit: 300, credit: 0 },
	{ date: '2026-03-10', account: 'Sales', type: 'revenue', debit: 0, credit: 300 },
	{ date: '2026-03-12', account: 'Utilities', type: 'expense', debit: 50, credit: 0 },
	{ date: '2026-03-12', account: 'Bank', type: 'asset', debit: 0, credit: 50 },
	{ date: '2026-04-01', account: 'Bank', type: 'asset', debit: 500, credit: 0 },
	{ date: '2026-04-01', account: 'Loan', type: 'liability', debit: 0, credit: 500 },
];

const marchTrialBalance = buildTrialBalance(entries, '2026-03-31');
assert.equal(marchTrialBalance.totalDebits, 1300);
assert.equal(marchTrialBalance.totalCredits, 1300);
assert.equal(marchTrialBalance.balanced, true);
assert.equal(marchTrialBalance.rows.find((row) => row.account === 'Bank').debitBalance, 1250);

const position = buildStatementOfFinancialPosition(entries, '2026-03-31');
assert.equal(position.totalAssets, 1250);
assert.equal(position.totalLiabilities, 0);
assert.equal(position.totalEquity, 1250);
assert.equal(position.difference, 0);

const marchProfitAndLoss = buildLedgerProfitAndLoss(entries, '2026-03-01', '2026-03-31');
assert.equal(marchProfitAndLoss.totalRevenue, 300);
assert.equal(marchProfitAndLoss.totalExpenses, 50);
assert.equal(marchProfitAndLoss.netProfit, 250);
assert.equal(buildLedgerProfitAndLoss(entries, '2026-04-01', '2026-04-30').netProfit, 0);

const unbalanced = buildTrialBalance([
	{ date: '2026-03-01', account: 'Utilities', type: 'expense', debit: 25, credit: 0 },
], '2026-03-31');
assert.equal(unbalanced.balanced, false);
assert.equal(unbalanced.difference, 25);
assert.equal(buildTrialBalance(entries, '2026-03-31').rows.some((row) => row.account === 'Loan'), false);

console.log('Accounting ledger report tests passed.');
