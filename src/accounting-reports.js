(function (root, factory) {
	const reports = factory();
	if (typeof module === 'object' && module.exports) module.exports = reports;
	else root.WWAccountingReports = reports;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
	'use strict';

	const VALID_TYPES = new Set(['asset', 'liability', 'equity', 'revenue', 'expense']);

	function buildTrialBalance(entries, asOfDate) {
		const accounts = new Map();
		const cutoff = /^\d{4}-\d{2}-\d{2}$/.test(String(asOfDate || '')) ? String(asOfDate) : '9999-12-31';

		(Array.isArray(entries) ? entries : []).forEach((entry) => {
			if (!entry || typeof entry !== 'object') return;
			const date = String(entry.date || '').slice(0, 10);
			if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > cutoff) return;
			const account = String(entry.account || '').trim() || 'Unassigned';
			const debit = Number(entry.debit || 0);
			const credit = Number(entry.credit || 0);
			if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) return;
			const type = String(entry.type || '').trim().toLowerCase();
			const normalizedType = VALID_TYPES.has(type) ? type : 'unclassified';
			let row = accounts.get(account);
			if (!row) {
				row = { account, type: normalizedType, debit: 0, credit: 0 };
				accounts.set(account, row);
			} else if (row.type !== normalizedType) {
				row.type = 'mixed';
			}
			row.debit += debit;
			row.credit += credit;
		});

		const rows = Array.from(accounts.values())
			.map((row) => {
				const balance = row.debit - row.credit;
				return {
					...row,
					debitBalance: Math.max(balance, 0),
					creditBalance: Math.max(-balance, 0),
				};
			})
			.sort((a, b) => a.account.localeCompare(b.account));
		const totalDebits = rows.reduce((sum, row) => sum + row.debitBalance, 0);
		const totalCredits = rows.reduce((sum, row) => sum + row.creditBalance, 0);
		const difference = totalDebits - totalCredits;
		return {
			rows,
			totalDebits,
			totalCredits,
			difference,
			balanced: Math.abs(difference) < 0.005,
		};
	}

	function buildStatementOfFinancialPosition(entries, asOfDate) {
		const trialBalance = buildTrialBalance(entries, asOfDate);
		const assets = [];
		const liabilities = [];
		const equity = [];
		let revenue = 0;
		let expenses = 0;

		trialBalance.rows.forEach((row) => {
			if (row.type === 'asset') {
				assets.push({ account: row.account, amount: row.debit - row.credit });
			} else if (row.type === 'liability') {
				liabilities.push({ account: row.account, amount: row.credit - row.debit });
			} else if (row.type === 'equity') {
				equity.push({ account: row.account, amount: row.credit - row.debit });
			} else if (row.type === 'revenue') {
				revenue += row.credit - row.debit;
			} else if (row.type === 'expense') {
				expenses += row.debit - row.credit;
			}
		});

		const accumulatedEarnings = revenue - expenses;
		const totalAssets = assets.reduce((sum, row) => sum + row.amount, 0);
		const totalLiabilities = liabilities.reduce((sum, row) => sum + row.amount, 0);
		const totalEquity = equity.reduce((sum, row) => sum + row.amount, 0) + accumulatedEarnings;
		return {
			assets,
			liabilities,
			equity,
			accumulatedEarnings,
			totalAssets,
			totalLiabilities,
			totalEquity,
			difference: totalAssets - totalLiabilities - totalEquity,
			trialBalance,
		};
	}

	function buildLedgerProfitAndLoss(entries, startDate, endDate) {
		const accounts = new Map();
		const start = /^\d{4}-\d{2}-\d{2}$/.test(String(startDate || '')) ? String(startDate) : '0000-01-01';
		const end = /^\d{4}-\d{2}-\d{2}$/.test(String(endDate || '')) ? String(endDate) : '9999-12-31';
		(Array.isArray(entries) ? entries : []).forEach((entry) => {
			if (!entry || typeof entry !== 'object') return;
			const date = String(entry.date || '').slice(0, 10);
			if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < start || date > end) return;
			const type = String(entry.type || '').trim().toLowerCase();
			if (type !== 'revenue' && type !== 'expense') return;
			const debit = Number(entry.debit || 0);
			const credit = Number(entry.credit || 0);
			if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) return;
			const account = String(entry.account || '').trim() || 'Unassigned';
			const amount = type === 'revenue' ? credit - debit : debit - credit;
			const key = JSON.stringify([type, account]);
			const row = accounts.get(key) || { type, account, amount: 0 };
			row.amount += amount;
			accounts.set(key, row);
		});
		const revenue = [];
		const expenses = [];
		accounts.forEach((row) => {
			(row.type === 'revenue' ? revenue : expenses).push({ account: row.account, amount: row.amount });
		});
		revenue.sort((a, b) => a.account.localeCompare(b.account));
		expenses.sort((a, b) => a.account.localeCompare(b.account));
		const totalRevenue = revenue.reduce((sum, row) => sum + row.amount, 0);
		const totalExpenses = expenses.reduce((sum, row) => sum + row.amount, 0);
		return { revenue, expenses, totalRevenue, totalExpenses, netProfit: totalRevenue - totalExpenses };
	}

	return { buildTrialBalance, buildStatementOfFinancialPosition, buildLedgerProfitAndLoss };
}));
