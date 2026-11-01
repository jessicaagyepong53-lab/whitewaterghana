/* ═══════════════════════════════════════════════════════════════════
   BUDGET ENGINE  (src/budget-engine.js)
   One set of rules for budgets, used by the Reports page in the browser
   AND (with require) by the server for the emailed quarterly/annual report,
   so the two can never disagree.

   HOW THE SYSTEM ESTIMATES A BUDGET
   - It looks at the expenses already recorded in Accounting, grouped into the
     seven cost centres (Production, Transport, Maintenance, Utilities,
     Administration, Salaries, Marketing).
   - For a given month it uses the (up to) 6 months BEFORE it that have expense
     records. One-off spikes are limited to 1.5x the typical month so a single
     big purchase does not inflate the budget.
   - It adds 10% headroom (so a normal month does not count as "exceeded") and
     rounds up to the nearest GH₵50.
   - Yearly estimate = the 12 monthly budgets added together.
   - A month is judged only once it has finished, against the budget that
     applied to that month (never against a number calculated later).

   MANUAL BUDGETS OVERRIDE THE ESTIMATE
   - A manual monthly budget for a cost centre applies from the month it is set
     (earlier months keep the budget they were judged against).
   - A manual yearly budget replaces the estimated yearly figure for that year.
   - "Use system estimate" removes the override from that month onward.

   STORAGE (inside the existing ww_cost_centre_budgets object, so no server
   change is needed):
     { Production: 5000, ...                   latest manual figure (older readers)
       "Manual budget schedule": { Production: [{from:'2026-10', amount:5000}] },
       "Yearly budget": { "2026": 120000 } }
   ═══════════════════════════════════════════════════════════════════ */
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.WWBudget = factory();
})(typeof self !== 'undefined' ? self : this, function () {
	'use strict';

	var CENTRES = ['Production', 'Transport', 'Maintenance', 'Utilities', 'Administration', 'Salaries', 'Marketing'];
	var MANUAL_KEY = 'Manual budget schedule';
	var YEARLY_KEY = 'Yearly budget';
	var HEADROOM = 1.10;
	var ROUND_TO = 50;
	var HISTORY_MONTHS = 6;
	var SPIKE_CAP = 1.5;
	var NEAR_LIMIT = 0.9;
	var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

	function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
	function pad(n) { return (n < 10 ? '0' : '') + n; }

	function centreOf(entry) {
		var acc = String((entry && entry.account) || '').toLowerCase();
		if (acc.indexOf('production') >= 0 || acc.indexOf('manufactur') >= 0 || acc.indexOf('factory') >= 0) return 'Production';
		if (acc.indexOf('transport') >= 0 || acc.indexOf('logistics') >= 0 || acc.indexOf('delivery') >= 0 || acc.indexOf('shipping') >= 0) return 'Transport';
		if (acc.indexOf('maintenance') >= 0) return 'Maintenance';
		if (acc.indexOf('utilities') >= 0 || acc.indexOf('electric') >= 0) return 'Utilities';
		if (acc.indexOf('salar') >= 0 || acc.indexOf('wage') >= 0) return 'Salaries';
		if (acc.indexOf('marketing') >= 0 || acc.indexOf('advertis') >= 0) return 'Marketing';
		return 'Administration';
	}

	function monthKeyOf(value) {
		if (value instanceof Date) return isNaN(value) ? null : value.getFullYear() + '-' + pad(value.getMonth() + 1);
		var s = String(value == null ? '' : value).trim();
		var m = /^(\d{4})-(\d{2})/.exec(s);
		if (m) return m[1] + '-' + m[2];
		var d = new Date(s);
		return isNaN(d) ? null : d.getFullYear() + '-' + pad(d.getMonth() + 1);
	}
	function monthLabel(key) {
		var p = String(key).split('-');
		return (MONTHS[parseInt(p[1], 10) - 1] || p[1]) + ' ' + p[0];
	}
	function money(v) {
		return 'GH\u20B5' + num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
	}

	/* { 'YYYY-MM': { Production: n, ..., total: n } } built from the expense entries only. */
	function monthlyActuals(ledger) {
		var out = {};
		(Array.isArray(ledger) ? ledger : []).forEach(function (e) {
			if (!e || e.type !== 'expense') return;
			var key = monthKeyOf(e.date);
			if (!key) return;
			if (!out[key]) { out[key] = { total: 0 }; CENTRES.forEach(function (c) { out[key][c] = 0; }); }
			var amt = num(e.debit) - num(e.credit);
			out[key][centreOf(e)] += amt;
			out[key].total += amt;
		});
		return out;
	}

	function median(arr) {
		var s = arr.slice().sort(function (a, b) { return a - b; });
		var n = s.length;
		return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
	}

	/* The system's estimate for one cost centre in one month (uses only earlier months). */
	function estimate(monthKey, centre, actuals) {
		var keys = Object.keys(actuals).filter(function (k) { return k < monthKey; }).sort().slice(-HISTORY_MONTHS);
		if (!keys.length) return { amount: 0, months: 0, confidence: 'none' };
		var vals = keys.map(function (k) { return Math.max(0, num(actuals[k][centre])); });
		if (!vals.some(function (v) { return v > 0; })) return { amount: 0, months: keys.length, confidence: 'none' };
		var used = vals;
		if (vals.length >= 3) {
			var m = median(vals);
			if (m > 0) used = vals.map(function (v) { return Math.min(v, m * SPIKE_CAP); });
		}
		var mean = used.reduce(function (a, b) { return a + b; }, 0) / used.length;
		var amount = Math.ceil((mean * HEADROOM) / ROUND_TO) * ROUND_TO;
		var confidence = keys.length >= 4 ? 'high' : keys.length >= 2 ? 'medium' : 'low';
		return { amount: amount, months: keys.length, confidence: confidence };
	}

	/* undefined = nothing set, null = "use system estimate", number = manual amount. */
	function manualFor(store, centre, monthKey) {
		var list = store && store[MANUAL_KEY] && store[MANUAL_KEY][centre];
		if (Array.isArray(list) && list.length) {
			var hit = null;
			list.forEach(function (e) { if (e && String(e.from) <= monthKey && (!hit || String(e.from) >= String(hit.from))) hit = e; });
			if (hit) return hit.amount == null ? null : num(hit.amount);
			return undefined; // a schedule exists but nothing applies yet: earlier months keep the system estimate
		}
		var legacy = store && store[centre];
		return typeof legacy === 'number' && legacy > 0 ? legacy : undefined;
	}

	function budgetFor(monthKey, centre, actuals, store) {
		var manual = manualFor(store, centre, monthKey);
		if (typeof manual === 'number' && manual > 0) return { amount: manual, source: 'manual', confidence: 'manual', months: 0 };
		var est = estimate(monthKey, centre, actuals);
		return { amount: est.amount, source: est.amount > 0 ? 'system' : 'none', confidence: est.confidence, months: est.months };
	}

	function daysInMonth(key) { var p = key.split('-'); return new Date(+p[0], +p[1], 0).getDate(); }

	function rowStatus(budget, actual, phase) {
		if (!(budget > 0)) return 'no-budget';
		var pct = actual / budget;
		if (pct > 1) return 'exceeded';
		if (phase === 'current' && pct >= NEAR_LIMIT) return 'near';
		return 'within';
	}

	/* Everything about one month: per cost centre and in total. */
	function monthReport(monthKey, actuals, store, today) {
		today = today || new Date();
		var nowKey = monthKeyOf(today);
		var phase = monthKey < nowKey ? 'complete' : monthKey > nowKey ? 'future' : 'current';
		var act = actuals[monthKey] || { total: 0 };
		var totalBudget = 0, manualCount = 0, budgeted = 0;
		var rows = CENTRES.map(function (c) {
			var b = budgetFor(monthKey, c, actuals, store);
			var actual = num(act[c]);
			if (b.amount > 0) { totalBudget += b.amount; budgeted += 1; if (b.source === 'manual') manualCount += 1; }
			return {
				centre: c, budget: b.amount, source: b.source, confidence: b.confidence, basisMonths: b.months,
				actual: actual, variance: actual - b.amount,
				pct: b.amount > 0 ? actual / b.amount : null,
				status: phase === 'future' ? 'upcoming' : rowStatus(b.amount, actual, phase)
			};
		});
		var totalActual = num(act.total);
		var dim = daysInMonth(monthKey);
		var day = phase === 'current' ? today.getDate() : (phase === 'complete' ? dim : 0);
		var projected = (phase === 'current' && day >= 5 && totalActual > 0) ? totalActual / (day / dim) : null;
		var pct = totalBudget > 0 ? totalActual / totalBudget : null;
		var status;
		if (!(totalBudget > 0)) status = 'no-budget';
		else if (phase === 'future') status = 'upcoming';
		else if (phase === 'complete') status = pct > 1 ? 'exceeded' : 'within';
		else if (pct > 1) status = 'exceeded';
		else if (pct >= NEAR_LIMIT || (projected != null && projected > totalBudget)) status = 'at-risk';
		else status = 'on-track';
		return {
			month: monthKey, label: monthLabel(monthKey), phase: phase, status: status,
			totalBudget: totalBudget, totalActual: totalActual, variance: totalActual - totalBudget, pct: pct,
			remaining: totalBudget - totalActual, projected: projected, day: day, daysInMonth: dim,
			source: budgeted === 0 ? 'none' : manualCount === 0 ? 'system' : manualCount === budgeted ? 'manual' : 'mixed',
			rows: rows
		};
	}

	function yearReport(year, actuals, store, today) {
		today = today || new Date();
		var nowKey = monthKeyOf(today);
		var months = [];
		for (var m = 1; m <= 12; m += 1) months.push(monthReport(year + '-' + pad(m), actuals, store, today));
		/* Months with no history behind them (before the first expenses) have no budget of their own.
		   For the YEARLY figure they are filled with the nearest month that has one, so a business
		   that only started recording in April still gets a full-year estimate. */
		var withBudget = months.filter(function (r) { return r.totalBudget > 0; });
		var nowMonth = months.filter(function (r) { return r.phase === 'current'; })[0];
		var fill = nowMonth && nowMonth.totalBudget > 0 ? nowMonth.totalBudget : (withBudget.length ? withBudget[withBudget.length - 1].totalBudget : 0);
		var systemYear = months.reduce(function (s, r) { return s + (r.totalBudget > 0 ? r.totalBudget : fill); }, 0);
		var firstActive = Object.keys(actuals).sort()[0] || null;
		var manualYear = store && store[YEARLY_KEY] && num(store[YEARLY_KEY][year]);
		var hasManual = manualYear > 0;
		var yearlyBudget = hasManual ? manualYear : systemYear;
		var started = months.filter(function (r) { return r.phase !== 'future'; });
		var completed = months.filter(function (r) { return r.phase === 'complete'; });
		var ytdActual = started.reduce(function (s, r) { return s + r.totalActual; }, 0);
		var yearNum = +year;
		var isCurrentYear = String(yearNum) === nowKey.slice(0, 4);
		var isPastYear = String(yearNum) < nowKey.slice(0, 4);
		var start = new Date(yearNum, 0, 1), end = new Date(yearNum + 1, 0, 1);
		var elapsed = isPastYear ? 1 : isCurrentYear ? Math.max(0.01, (today - start) / (end - start)) : 0;
		var budgetToDate;
		if (hasManual) budgetToDate = yearlyBudget * elapsed;
		else {
			var cur = months.filter(function (r) { return r.phase === 'current'; })[0];
			budgetToDate = completed.reduce(function (s, r) { return s + r.totalBudget; }, 0) + (cur ? cur.totalBudget * (cur.day / cur.daysInMonth) : 0);
		}
		var projected = null;
		if (isPastYear) projected = ytdActual;
		else if (isCurrentYear && completed.length >= 1 && ytdActual > 0) {
			/* year so far + the typical month for what is left (typical = average completed month that has records) */
			var recorded = completed.filter(function (r) { return !firstActive || r.month >= firstActive; });
			var avg = recorded.length ? recorded.reduce(function (s, r) { return s + r.totalActual; }, 0) / recorded.length : 0;
			var cm = months.filter(function (r) { return r.phase === 'current'; })[0];
			var monthsLeft = (12 - (cm ? +cm.month.slice(5) : 12)) + (cm ? 1 - cm.day / cm.daysInMonth : 0);
			projected = ytdActual + avg * monthsLeft;
		}
		var judged = completed.filter(function (r) { return r.totalBudget > 0; });
		var exceeded = judged.filter(function (r) { return r.status === 'exceeded'; });
		var status;
		if (!(yearlyBudget > 0)) status = 'no-budget';
		else if (isPastYear) status = ytdActual > yearlyBudget ? 'exceeded' : 'within';
		else if (!isCurrentYear) status = 'upcoming';
		else if (ytdActual > yearlyBudget) status = 'exceeded';
		else if (projected != null && projected > yearlyBudget) status = 'at-risk';
		else status = 'on-track';
		return {
			year: String(year), status: status, yearlyBudget: yearlyBudget, systemBudget: systemYear, manualBudget: hasManual ? manualYear : null,
			source: hasManual ? 'manual' : 'system', ytdActual: ytdActual, budgetToDate: budgetToDate,
			projected: projected, remaining: yearlyBudget - ytdActual, pct: yearlyBudget > 0 ? ytdActual / yearlyBudget : null,
			completedMonths: completed.length, judgedMonths: judged.length, exceededMonths: exceeded.map(function (r) { return r.month; }),
			firstActive: firstActive, months: months
		};
	}

	/* The full picture for a chosen month (defaults to this month). */
	function summarise(ledger, store, today, selectedMonth) {
		today = today || new Date();
		store = store || {};
		var actuals = monthlyActuals(ledger);
		var nowKey = monthKeyOf(today);
		var sel = selectedMonth || nowKey;
		var prevKey = (function () { var p = nowKey.split('-'); var d = new Date(+p[0], +p[1] - 2, 1); return monthKeyOf(d); })();
		var hasHistory = Object.keys(actuals).length > 0;
		return {
			actuals: actuals, today: nowKey, selected: sel,
			month: monthReport(sel, actuals, store, today),
			lastMonth: hasHistory ? monthReport(prevKey, actuals, store, today) : null,
			year: yearReport(sel.slice(0, 4), actuals, store, today),
			hasData: hasHistory
		};
	}

	/* ── plain-English sentences (used on the page and in the emailed report) ── */
	function monthSentence(r) {
		if (!r || r.status === 'no-budget') return r && r.phase === 'complete' ? r.label + ': no budget was available (not enough expense history yet).' : 'Not enough expense history yet to estimate a budget.';
		var used = Math.round((r.pct || 0) * 100) + '% of the budget';
		if (r.phase === 'complete') {
			return r.status === 'exceeded'
				? r.label + ' closed ' + money(r.variance) + ' OVER budget (' + used + ' used).'
				: r.label + ' closed within budget, ' + money(-r.variance) + ' under (' + used + ' used).';
		}
		if (r.phase === 'current') {
			if (r.status === 'exceeded') return r.label + ' has already gone ' + money(r.variance) + ' over budget.';
			var tail = r.projected != null ? ' At this pace the month will end at about ' + money(r.projected) + '.' : '';
			return r.label + ' so far: ' + money(r.totalActual) + ' of ' + money(r.totalBudget) + ' (' + used + ').' + tail;
		}
		return r.label + ' budget: ' + money(r.totalBudget) + '.';
	}
	function yearSentence(y) {
		if (!y || y.status === 'no-budget') return 'No yearly budget yet.';
		var base = y.year + ' budget ' + money(y.yearlyBudget) + (y.source === 'manual' ? ' (set manually)' : ' (system estimate)') + '; spent ' + money(y.ytdActual) + ' (' + Math.round((y.pct || 0) * 100) + '%).';
		var months = y.judgedMonths ? ' Over budget in ' + y.exceededMonths.length + ' of ' + y.judgedMonths + ' completed months.' : '';
		var proj = y.projected != null && y.status !== 'within' && y.status !== 'exceeded' ? ' Projected year-end: ' + money(y.projected) + '.' : '';
		return base + months + proj;
	}

	/* ── helpers that change the stored budgets (return a NEW object) ── */
	function clone(o) { return JSON.parse(JSON.stringify(o || {})); }
	function seedLegacy(next, centre) {
		next[MANUAL_KEY] = next[MANUAL_KEY] || {};
		if (!Array.isArray(next[MANUAL_KEY][centre])) {
			next[MANUAL_KEY][centre] = [];
			if (typeof next[centre] === 'number' && next[centre] > 0) next[MANUAL_KEY][centre].push({ from: '0000-00', amount: next[centre] });
		}
		return next[MANUAL_KEY][centre];
	}
	function setManual(store, centre, amount, fromMonth) {
		var next = clone(store), list = seedLegacy(next, centre), a = num(amount);
		next[MANUAL_KEY][centre] = list.filter(function (e) { return e.from !== fromMonth; });
		next[MANUAL_KEY][centre].push({ from: fromMonth, amount: a > 0 ? a : null });
		if (a > 0) next[centre] = a; else delete next[centre];
		return next;
	}
	function clearManual(store, centre, fromMonth) { return setManual(store, centre, null, fromMonth); }
	function setYearly(store, year, amount) {
		var next = clone(store);
		next[YEARLY_KEY] = next[YEARLY_KEY] || {};
		if (num(amount) > 0) next[YEARLY_KEY][year] = num(amount); else delete next[YEARLY_KEY][year];
		if (!Object.keys(next[YEARLY_KEY]).length) delete next[YEARLY_KEY];
		return next;
	}

	return {
		CENTRES: CENTRES, MANUAL_KEY: MANUAL_KEY, YEARLY_KEY: YEARLY_KEY,
		centreOf: centreOf, monthKeyOf: monthKeyOf, monthLabel: monthLabel, money: money,
		monthlyActuals: monthlyActuals, estimate: estimate, budgetFor: budgetFor,
		monthReport: monthReport, yearReport: yearReport, summarise: summarise,
		monthSentence: monthSentence, yearSentence: yearSentence,
		setManual: setManual, clearManual: clearManual, setYearly: setYearly
	};
});
