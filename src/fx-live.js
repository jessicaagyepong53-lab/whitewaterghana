/* ═══════════════════════════════════════════════════════════════════
   LIVE EXCHANGE RATES + CONVERTER  (src/fx-live.js)  - Accounting page
   - Fetches the cedi's current market value against other currencies from
     the server (/api/fx/rates), refreshes every 10 minutes, and keeps the
     last good rates on the device so the page still works offline.
   - A rate typed by the user ("manual") always overrides the market rate.
   - Draws the live converter in #fx-converter.
   Load AFTER script.js on accounting.html.
   ═══════════════════════════════════════════════════════════════════ */
(function () {
	'use strict';
	if (window.WWFx) return;

	var LS_KEY = 'ww_fx_last';
	var REFRESH_MS = 10 * 60 * 1000;
	var POPULAR = [
		{ code: 'USD', name: 'US Dollar' }, { code: 'EUR', name: 'Euro' }, { code: 'GBP', name: 'British Pound' },
		{ code: 'CNY', name: 'Chinese Yuan' }, { code: 'NGN', name: 'Nigerian Naira' }, { code: 'XOF', name: 'West African CFA Franc' },
		{ code: 'CAD', name: 'Canadian Dollar' }, { code: 'ZAR', name: 'South African Rand' }
	];
	var state = { rates: {}, updatedAt: null, source: '', stale: false, loading: false, failed: false };
	var currencies = [];
	var timer = null;

	try {
		var saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
		if (saved && saved.rates) { state.rates = saved.rates; state.updatedAt = saved.updatedAt; state.source = saved.source; state.stale = true; }
	} catch (_e) { /* ignore */ }

	function up(c) { return String(c || '').trim().toUpperCase(); }
	function base() { return typeof API_BASE === 'string' ? API_BASE : ''; }
	function emit() { try { document.dispatchEvent(new CustomEvent('ww-fx-updated')); } catch (_e) { /* old browser */ } }

	function wantedCodes() {
		var set = {};
		POPULAR.forEach(function (p) { set[p.code] = 1; });
		currencies.forEach(function (c) { if (c && c.code) set[up(c.code)] = 1; });
		return Object.keys(set);
	}

	function refresh(force) {
		if (state.loading) return Promise.resolve();
		state.loading = true;
		emit();
		var url = base() + '/api/fx/rates?codes=' + encodeURIComponent(wantedCodes().join(',')) + (force ? '&refresh=1' : '');
		return fetch(url, { credentials: 'include', cache: 'no-store' })
			.then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
			.then(function (data) {
				if (!data || !data.rates || !Object.keys(data.rates).length) throw new Error('empty');
				var merged = {};
				Object.keys(state.rates).forEach(function (k) { merged[k] = state.rates[k]; });
				Object.keys(data.rates).forEach(function (k) { merged[k] = data.rates[k]; });
				state.rates = merged; state.updatedAt = data.updatedAt || data.fetchedAt; state.source = data.source || '';
				state.stale = !!data.stale; state.failed = false;
				try { localStorage.setItem(LS_KEY, JSON.stringify({ rates: state.rates, updatedAt: state.updatedAt, source: state.source })); } catch (_e) { /* storage full */ }
			})
			.catch(function () { state.failed = true; state.stale = Object.keys(state.rates).length > 0; })
			.then(function () { state.loading = false; emit(); });
	}

	function liveRate(code) {
		code = up(code);
		if (code === 'GHS') return 1;
		var r = Number(state.rates[code]);
		return r > 0 ? r : 0;
	}
	/* The rate the system uses: the user's own rate if they set one, otherwise the market. */
	function rateFor(cur) {
		if (!cur) return 0;
		if (cur.manual && Number(cur.rate) > 0) return Number(cur.rate);
		return liveRate(cur.code) || Number(cur.rate) || 0;
	}
	function rateOf(code) {
		code = up(code);
		if (code === 'GHS') return 1;
		for (var i = 0; i < currencies.length; i += 1) if (up(currencies[i].code) === code) return rateFor(currencies[i]);
		return liveRate(code);
	}
	function convert(amount, from, to) {
		var a = rateOf(from), b = rateOf(to);
		return a > 0 && b > 0 ? (Number(amount) || 0) * a / b : null;
	}
	function fmtRate(n) {
		n = Number(n) || 0;
		return n >= 10 ? n.toFixed(2) : n >= 1 ? n.toFixed(3) : n > 0 ? n.toPrecision(3) : '0.00';
	}
	function fmtAmount(n) {
		return Number(n).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: n >= 1 ? 2 : 6 });
	}
	function fmtTime(iso) {
		var d = iso ? new Date(iso) : null;
		return d && !isNaN(d) ? d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'unknown time';
	}

	/* ── converter ── */
	function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
	function statusHtml() {
		var n = Object.keys(state.rates).length;
		if (state.loading && !n) return '<span class="fx-status"><i class="fa-solid fa-arrows-rotate fa-spin"></i> Getting live rates…</span>';
		if (!n) return '<span class="fx-status fx-warn"><i class="fa-solid fa-triangle-exclamation"></i> Live rates are not available. Rates you typed in still work.</span>';
		var line = (state.stale || state.failed)
			? '<span class="fx-status fx-warn"><i class="fa-solid fa-triangle-exclamation"></i> Could not reach live rates; showing the last saved ones from ' + esc(fmtTime(state.updatedAt)) + '.</span>'
			: '<span class="fx-status fx-ok"><i class="fa-solid fa-signal"></i> Live market rates, updated ' + esc(fmtTime(state.updatedAt)) + (state.source ? ' (' + esc(state.source) + ')' : '') + '</span>';
		return line;
	}
	function options(selected) {
		var html = '<option value="GHS"' + (selected === 'GHS' ? ' selected' : '') + '>GHS - Ghana Cedi (GH₵)</option>';
		currencies.forEach(function (c) {
			var code = up(c.code);
			if (!(rateFor(c) > 0)) return;
			html += '<option value="' + esc(code) + '"' + (selected === code ? ' selected' : '') + '>' + esc(code) + ' - ' + esc(c.name || code) + '</option>';
		});
		return html;
	}
	function renderConverter() {
		var root = document.getElementById('fx-converter');
		if (!root) return;
		var prev = {
			amount: root.querySelector('#fx-amount') ? root.querySelector('#fx-amount').value : '100',
			from: root.querySelector('#fx-from') ? root.querySelector('#fx-from').value : '',
			to: root.querySelector('#fx-to') ? root.querySelector('#fx-to').value : ''
		};
		var firstForeign = currencies.length ? up((currencies.filter(function (c) { return rateFor(c) > 0; })[0] || {}).code || '') : '';
		var from = prev.from || (rateOf('USD') > 0 && currencies.some(function (c) { return up(c.code) === 'USD'; }) ? 'USD' : firstForeign) || 'GHS';
		var to = prev.to || 'GHS';
		root.innerHTML =
			'<div class="fx-head"><h3><i class="fa-solid fa-right-left"></i> Currency converter</h3>' + statusHtml() +
			'<button type="button" class="btn-secondary fx-refresh" id="fx-refresh"' + (state.loading ? ' disabled' : '') + '><i class="fa-solid fa-arrows-rotate"></i> Refresh rates</button></div>' +
			'<div class="fx-row">' +
			'<label class="fx-field"><span>Amount</span><input type="number" id="fx-amount" min="0" step="any" value="' + esc(prev.amount || '100') + '"></label>' +
			'<label class="fx-field"><span>From</span><select id="fx-from">' + options(from) + '</select></label>' +
			'<button type="button" class="fx-swap" id="fx-swap" title="Swap the two currencies" aria-label="Swap currencies"><i class="fa-solid fa-right-left"></i></button>' +
			'<label class="fx-field"><span>To</span><select id="fx-to">' + options(to) + '</select></label>' +
			'</div><div class="fx-result" id="fx-result" aria-live="polite"></div>';
		update();
	}
	function update() {
		var amount = document.getElementById('fx-amount'), from = document.getElementById('fx-from'), to = document.getElementById('fx-to'), out = document.getElementById('fx-result');
		if (!amount || !out) return;
		var value = Number(amount.value) || 0;
		var res = convert(value, from.value, to.value);
		if (res === null) { out.innerHTML = '<span class="fx-muted">Pick two currencies that have a rate.</span>'; return; }
		var one = convert(1, from.value, to.value);
		out.innerHTML = '<strong>' + esc(fmtAmount(value)) + ' ' + esc(from.value) + ' = ' + esc(fmtAmount(res)) + ' ' + esc(to.value) + '</strong>' +
			'<span class="fx-muted">1 ' + esc(from.value) + ' = ' + esc(fmtRate(one)) + ' ' + esc(to.value) + '</span>';
	}
	document.addEventListener('input', function (e) { if (e.target && e.target.id === 'fx-amount') update(); });
	document.addEventListener('change', function (e) { if (e.target && (e.target.id === 'fx-from' || e.target.id === 'fx-to')) update(); });
	document.addEventListener('click', function (e) {
		var swap = e.target.closest ? e.target.closest('#fx-swap') : null;
		if (swap) { var f = document.getElementById('fx-from'), t = document.getElementById('fx-to'); var tmp = f.value; f.value = t.value; t.value = tmp; update(); return; }
		var rf = e.target.closest ? e.target.closest('#fx-refresh') : null;
		if (rf) refresh(true);
	});
	document.addEventListener('ww-fx-updated', renderConverter);

	function start() {
		renderConverter();
		refresh(false);
		timer = setInterval(function () { if (!document.hidden) refresh(false); }, REFRESH_MS);
		document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(false); });
	}

	window.WWFx = {
		POPULAR: POPULAR, liveRate: liveRate, rateFor: rateFor, convert: convert, fmtRate: fmtRate, refresh: refresh,
		state: function () { return state; },
		setCurrencies: function (list) {
			var changed = JSON.stringify((list || []).map(function (c) { return [c.code, c.rate, !!c.manual]; })) !== JSON.stringify(currencies.map(function (c) { return [c.code, c.rate, !!c.manual]; }));
			currencies = Array.isArray(list) ? list : [];
			if (changed) renderConverter();
		}
	};
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
