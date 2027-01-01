(function (root, factory) {
	const reporting = factory();
	if (typeof module === 'object' && module.exports) module.exports = reporting;
	else root.WWSalesReporting = reporting;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
	'use strict';

	const VALID_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

	function resolveInvoiceMonth(invoice, fallbackMonth) {
		const rawDate = String(invoice && (invoice.date || invoice.orderDate) || '').trim();
		if (/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(rawDate)) return rawDate.slice(0, 7);
		const idMonth = /^INV-(\d{4}-(?:0[1-9]|1[0-2]))-/.exec(String(invoice && invoice.id || '').trim());
		if (idMonth) return idMonth[1];
		const fallback = String(fallbackMonth || '').trim();
		return VALID_MONTH.test(fallback) ? fallback : '';
	}

	function buildMonthlyPaidRevenue(monthBuckets) {
		const byMonth = new Map();
		const seenIds = new Set();
		(Array.isArray(monthBuckets) ? monthBuckets : []).forEach((bucket) => {
			if (!bucket || !VALID_MONTH.test(String(bucket.month || ''))) return;
			if (!byMonth.has(bucket.month)) byMonth.set(bucket.month, 0);
			(Array.isArray(bucket.invoices) ? bucket.invoices : []).forEach((invoice) => {
				if (!invoice || String(invoice.status || '').toLowerCase() !== 'paid') return;
				const id = String(invoice.id || '').trim();
				if (id && seenIds.has(id)) return;
				if (id) seenIds.add(id);
				const month = resolveInvoiceMonth(invoice, bucket.month);
				if (!month) return;
				const amount = Number(invoice.amount);
				if (!Number.isFinite(amount)) return;
				byMonth.set(month, (byMonth.get(month) || 0) + amount);
			});
		});
		return Array.from(byMonth.entries())
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, value]) => {
				const [year, month] = key.split('-').map(Number);
				return { key, year, month, value };
			});
	}

	function buildAvailableReportYears(currentYear, salesMonths, transactionYears) {
		const years = new Set();
		const addYear = (value) => {
			const year = Number(value);
			if (Number.isInteger(year) && year >= 1900 && year <= 9999) years.add(year);
		};
		addYear(currentYear);
		(Array.isArray(salesMonths) ? salesMonths : []).forEach((month) => {
			const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month || ''));
			if (match) addYear(match[1]);
		});
		(Array.isArray(transactionYears) ? transactionYears : []).forEach(addYear);
		return Array.from(years).sort((a, b) => b - a);
	}

	return { resolveInvoiceMonth, buildMonthlyPaidRevenue, buildAvailableReportYears };
}));
