/* ═══════════════════════════════════════════════════════════════════
   BUDGET TAB  (src/budget-ui.js)  - Reports page
   Draws the Budget tab from the expenses already in Accounting, using
   src/budget-engine.js. A manual budget always overrides the estimate.
   Load AFTER script.js and budget-engine.js on reports.html.
   ═══════════════════════════════════════════════════════════════════ */
(function () {
	'use strict';
	var B = window.WWBudget;
	if (!B) return;
	var STORE_KEY = 'ww_cost_centre_budgets';
	var editing = null; // { type:'centre'|'year', centre, year }

	function $(id) { return document.getElementById(id); }
	function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
	function readJson(key, fallback) { try { var v = JSON.parse(localStorage.getItem(key) || 'null'); return v == null ? fallback : v; } catch (_e) { return fallback; } }
	function store() { var s = readJson(STORE_KEY, {}); return s && typeof s === 'object' && !Array.isArray(s) ? s : {}; }
	function ledger() { var d = readJson('ww_accounting_data_v2', {}); return Array.isArray(d.ledger) ? d.ledger : []; }
	function nowKey() { return B.monthKeyOf(new Date()); }
	function selectedMonth() { var el = $('bud-month'); return el && /^\d{4}-\d{2}$/.test(el.value) ? el.value : nowKey(); }

	var STATUS = {
		'within':   ['Within budget', 'status-green'],
		'on-track': ['On track', 'status-green'],
		'near':     ['Near limit', 'status-yellow'],
		'at-risk':  ['At risk', 'status-yellow'],
		'exceeded': ['Exceeded', 'status-red'],
		'upcoming': ['Upcoming', 'status-gray'],
		'no-budget':['No budget yet', 'status-blue']
	};
	function pill(status, phase) {
		var s = STATUS[status] || STATUS['no-budget'];
		var text = s[0];
		if (phase === 'current' && status === 'within') text = 'On track';
		return '<span class="status-pill ' + s[1] + '">' + text + '</span>';
	}
	function sourceBadge(source, confidence) {
		if (source === 'manual') return '<span class="bud-src bud-src-manual" title="You set this budget. It overrides the system estimate.">Manual</span>';
		if (source === 'system') {
			var tip = confidence === 'high' ? 'Estimated from the last months of expenses' : confidence === 'medium' ? 'Estimated from only a few months of expenses' : 'Rough estimate from a single month of expenses';
			return '<span class="bud-src bud-src-system" title="' + tip + '">Estimated' + (confidence === 'low' ? ' (rough)' : '') + '</span>';
		}
		if (source === 'mixed') return '<span class="bud-src bud-src-manual" title="Some cost centres are manual, the rest are estimated.">Manual + estimated</span>';
		return '';
	}
	function bar(pct) {
		if (pct == null) return '<span class="bud-muted">—</span>';
		var w = Math.min(100, Math.round(pct * 100));
		var cls = pct > 1 ? 'bad' : pct >= 0.9 ? 'warn' : 'ok';
		return '<div class="bud-bar" title="' + Math.round(pct * 100) + '% used"><span class="' + cls + '" style="width:' + w + '%"></span></div><span class="bud-pct">' + Math.round(pct * 100) + '%</span>';
	}
	function signed(v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + B.money(Math.abs(v)); }

	function banner(summary) {
		var m = summary.month, last = summary.lastMonth;
		var cls = m.status === 'exceeded' ? 'bad' : (m.status === 'at-risk') ? 'warn' : m.status === 'no-budget' ? 'info' : 'ok';
		var icon = cls === 'bad' ? 'fa-triangle-exclamation' : cls === 'warn' ? 'fa-circle-exclamation' : cls === 'info' ? 'fa-circle-info' : 'fa-circle-check';
		var html = '<div class="bud-banner ' + cls + '"><i class="fa-solid ' + icon + '"></i><div><strong>' + esc(B.monthSentence(m)) + '</strong>';
		if (last && summary.selected === summary.today && last.status !== 'no-budget') {
			html += '<div class="bud-banner-sub">' + esc(B.monthSentence(last)) + '</div>';
		}
		return html + '</div></div>';
	}

	function cards(summary) {
		var m = summary.month, y = summary.year;
		var spentMeta = m.phase === 'complete' ? 'Month closed' : m.phase === 'future' ? 'Month not started' : 'Day ' + m.day + ' of ' + m.daysInMonth;
		var leftLabel = m.remaining >= 0 ? 'Left to spend' : 'Over budget by';
		var proj = m.projected != null ? B.money(m.projected) : '—';
		var projMeta = m.phase === 'current' ? (m.projected != null ? 'At the current pace' : 'Needs a few more days of data') : '';
		return '' +
			'<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-bullseye"></i></div><p class="s-label">Monthly budget</p><p class="s-value">' + (m.totalBudget > 0 ? B.money(m.totalBudget) : '—') + '</p><p class="s-meta">' + sourceBadge(m.source) + '</p></div>' +
			'<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-wallet"></i></div><p class="s-label">Spent</p><p class="s-value">' + B.money(m.totalActual) + '</p><p class="s-meta">' + spentMeta + '</p></div>' +
			'<div class="stat-card ' + (m.remaining < 0 && m.totalBudget > 0 ? 'stat-card-alert' : '') + '"><div class="s-icon"><i class="fa-solid fa-scale-balanced"></i></div><p class="s-label">' + leftLabel + '</p><p class="s-value">' + (m.totalBudget > 0 ? B.money(Math.abs(m.remaining)) : '—') + '</p><p class="s-meta">' + (m.pct != null ? Math.round(m.pct * 100) + '% of budget used' : 'Not enough history yet') + '</p></div>' +
			'<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-chart-line"></i></div><p class="s-label">Projected month-end</p><p class="s-value">' + proj + '</p><p class="s-meta">' + projMeta + '</p></div>';
	}

	function centresTable(m) {
		var rows = m.rows.filter(function (r) { return r.budget > 0 || r.actual !== 0; });
		if (!rows.length) return '<tr><td colspan="6" class="bud-empty">No expenses recorded yet. Once expenses are entered in Accounting, a budget is estimated automatically.</td></tr>';
		var html = rows.map(function (r) {
			return '<tr><td>' + esc(r.centre) + '</td>' +
				'<td>' + (r.budget > 0 ? B.money(r.budget) : '—') + ' ' + sourceBadge(r.source, r.confidence) + '</td>' +
				'<td>' + B.money(r.actual) + '</td>' +
				'<td class="bud-usedcell">' + bar(r.pct) + '</td>' +
				'<td>' + pill(r.status, m.phase) + '</td>' +
				'<td><button type="button" class="btn-edit rep-budget-btn" data-centre="' + esc(r.centre) + '" title="Set your own budget for ' + esc(r.centre) + '"><i class="fa-solid fa-pen-to-square"></i></button></td></tr>';
		}).join('');
		html += '<tr class="bud-total"><td>Total</td><td>' + (m.totalBudget > 0 ? B.money(m.totalBudget) : '—') + '</td><td>' + B.money(m.totalActual) + '</td><td class="bud-usedcell">' + bar(m.pct) + '</td><td>' + pill(m.status, m.phase) + '</td><td></td></tr>';
		return html;
	}

	function yearBlock(y) {
		var cls = y.status === 'exceeded' ? 'bad' : y.status === 'at-risk' ? 'warn' : 'ok';
		var note = y.judgedMonths ? 'Over budget in ' + y.exceededMonths.length + ' of ' + y.judgedMonths + ' completed month' + (y.judgedMonths === 1 ? '' : 's') : 'No completed month to judge yet';
		return '' +
			'<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-calendar-days"></i></div><p class="s-label">' + esc(y.year) + ' yearly budget</p><p class="s-value">' + (y.yearlyBudget > 0 ? B.money(y.yearlyBudget) : '—') + '</p><p class="s-meta">' + sourceBadge(y.yearlyBudget > 0 ? y.source : '') +
			' <button type="button" class="btn-edit rep-budget-btn" id="bud-edit-year" title="Set your own yearly budget"><i class="fa-solid fa-pen-to-square"></i></button></p>' +
			(y.manualBudget ? '<p class="s-meta">System estimate: ' + B.money(y.systemBudget) + '</p>' : '') + '</div>' +
			'<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-wallet"></i></div><p class="s-label">Spent this year</p><p class="s-value">' + B.money(y.ytdActual) + '</p><p class="s-meta">' + (y.pct != null ? Math.round(y.pct * 100) + '% of the yearly budget' : '') + '</p></div>' +
			'<div class="stat-card ' + (y.status === 'exceeded' ? 'stat-card-alert' : y.status === 'at-risk' ? 'stat-card-warning' : '') + '"><div class="s-icon"><i class="fa-solid fa-flag-checkered"></i></div><p class="s-label">Projected year-end</p><p class="s-value">' + (y.projected != null ? B.money(y.projected) : '—') + '</p><p class="s-meta">' + (y.projected != null && y.yearlyBudget > 0 ? (y.projected > y.yearlyBudget ? 'About ' + B.money(y.projected - y.yearlyBudget) + ' over' : 'About ' + B.money(y.yearlyBudget - y.projected) + ' under') : 'Needs one completed month') + '</p></div>' +
			'<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-ranking-star"></i></div><p class="s-label">Year verdict</p><p class="s-value bud-verdict ' + cls + '">' + (STATUS[y.status] || STATUS['no-budget'])[0] + '</p><p class="s-meta">' + note + '</p></div>';
	}

	function monthsTable(y) {
		var rows = y.months.filter(function (r) { return r.phase !== 'future' && (!y.firstActive || r.month >= y.firstActive); });
		if (!rows.length) return '<tr><td colspan="5" class="bud-empty">No months to show yet.</td></tr>';
		return rows.map(function (r) {
			var verdict = r.phase === 'current' ? (r.status === 'exceeded' ? pill('exceeded') : '<span class="status-pill status-blue">In progress</span> ' + (r.status === 'at-risk' ? pill('at-risk') : '')) : pill(r.status);
			return '<tr' + (r.month === nowKey() ? ' class="bud-current"' : '') + '><td>' + esc(r.label) + '</td><td>' + (r.totalBudget > 0 ? B.money(r.totalBudget) + ' ' + sourceBadge(r.source) : '—') + '</td><td>' + B.money(r.totalActual) + '</td><td>' + (r.totalBudget > 0 ? signed(r.variance) : '—') + '</td><td>' + verdict + '</td></tr>';
		}).join('');
	}

	function render() {
		var root = $('bud-root');
		if (!root) return;
		var summary = B.summarise(ledger(), store(), new Date(), selectedMonth());
		$('bud-banner').innerHTML = summary.hasData ? banner(summary) : '<div class="bud-banner info"><i class="fa-solid fa-circle-info"></i><div><strong>No expenses recorded yet.</strong><div class="bud-banner-sub">As soon as expenses are entered in Accounting, the system estimates a monthly and yearly budget automatically. You can also set your own.</div></div></div>';
		$('bud-cards').innerHTML = cards(summary);
		$('bud-centres-tbody').innerHTML = centresTable(summary.month);
		$('bud-year-cards').innerHTML = yearBlock(summary.year);
		var fa = summary.year.firstActive;
		var note = $('bud-year-note');
		if (note) note.textContent = (fa && fa.slice(0, 4) === summary.year.year && fa.slice(5) !== '01') ? 'Expense records for ' + summary.year.year + ' start in ' + B.monthLabel(fa) + ', so spending before then is not in these totals.' : '';
		$('bud-months-tbody').innerHTML = monthsTable(summary.year);
		$('bud-months-title').textContent = summary.year.year + ' month by month';
	}

	/* ── editing: a manual number always wins over the estimate ── */
	function openModal(cfg) {
		editing = cfg;
		var summary = B.summarise(ledger(), store(), new Date(), selectedMonth());
		var modal = $('bud-modal');
		if (cfg.type === 'centre') {
			var row = summary.month.rows.filter(function (r) { return r.centre === cfg.centre; })[0] || {};
			var est = B.estimate(nowKey(), cfg.centre, summary.actuals);
			$('bud-modal-title').textContent = 'Monthly budget: ' + cfg.centre;
			$('bud-modal-label').textContent = 'Monthly budget (GH₵)';
			$('bud-modal-hint').textContent = est.amount > 0
				? 'System estimate: ' + B.money(est.amount) + ' per month, from ' + est.months + ' month' + (est.months === 1 ? '' : 's') + ' of expenses. Your figure applies from ' + B.monthLabel(nowKey()) + ' onward; earlier months keep the budget they were judged against.'
				: 'No estimate yet for this cost centre (no expenses recorded). Your figure applies from ' + B.monthLabel(nowKey()) + ' onward.';
			$('bud-amount').value = row.source === 'manual' ? row.budget : '';
			$('bud-reset').style.display = row.source === 'manual' ? '' : 'none';
		} else {
			var y = summary.year;
			$('bud-modal-title').textContent = y.year + ' yearly budget';
			$('bud-modal-label').textContent = 'Yearly budget (GH₵)';
			$('bud-modal-hint').textContent = 'System estimate: ' + (y.systemBudget > 0 ? B.money(y.systemBudget) : 'not available yet') + ' (the twelve monthly budgets added together). Your figure replaces it for ' + y.year + '.';
			$('bud-amount').value = y.manualBudget || '';
			$('bud-reset').style.display = y.manualBudget ? '' : 'none';
		}
		modal.style.display = 'flex';
		$('bud-amount').focus();
	}
	function closeModal() { $('bud-modal').style.display = 'none'; editing = null; }
	function save(next) {
		try { localStorage.setItem(STORE_KEY, JSON.stringify(next)); } catch (_e) { /* storage blocked */ }
		if (typeof syncToServer === 'function') syncToServer(STORE_KEY, next);
		closeModal();
		render();
	}
	function onSubmit(e) {
		e.preventDefault();
		if (!editing) return;
		var amt = Number($('bud-amount').value) || 0;
		if (amt <= 0) { if (typeof showToast === 'function') showToast('Enter an amount above zero, or use "Use system estimate".', 'warning'); return; }
		if (editing.type === 'centre') save(B.setManual(store(), editing.centre, amt, nowKey()));
		else save(B.setYearly(store(), summaryYear(), amt));
	}
	function onReset() {
		if (!editing) return;
		if (editing.type === 'centre') save(B.clearManual(store(), editing.centre, nowKey()));
		else save(B.setYearly(store(), summaryYear(), 0));
	}
	function summaryYear() { return selectedMonth().slice(0, 4); }

	function bind() {
		var root = $('bud-root');
		if (!root || root.__bound) return;
		root.__bound = true;
		root.addEventListener('click', function (e) {
			var btn = e.target.closest('.rep-budget-btn');
			if (!btn) return;
			if (btn.id === 'bud-edit-year') openModal({ type: 'year' });
			else openModal({ type: 'centre', centre: btn.getAttribute('data-centre') });
		});
		$('bud-month').addEventListener('change', render);
		$('bud-month-now').addEventListener('click', function () { $('bud-month').value = nowKey(); render(); });
		$('bud-form').addEventListener('submit', onSubmit);
		$('bud-reset').addEventListener('click', onReset);
		$('bud-cancel').addEventListener('click', closeModal);
		$('bud-modal-close').addEventListener('click', closeModal);
		$('bud-modal').addEventListener('click', function (e) { if (e.target === $('bud-modal')) closeModal(); });
		window.addEventListener('storage', function (e) { if (e.key === STORE_KEY || e.key === 'ww_accounting_data_v2') render(); });
	}

	window.renderBudgetTab = function () {
		if (!$('bud-root')) return;
		bind();
		if (!$('bud-month').value) $('bud-month').value = nowKey();
		render();
	};
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', window.renderBudgetTab);
	else window.renderBudgetTab();
})();
