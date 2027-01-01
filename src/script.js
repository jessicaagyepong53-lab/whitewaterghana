// ── API origin resolution ──
// The ops console is served as static files from Vercel, but the API
// (server.js) now runs as a persistent Render Web Service — required for
// Socket.IO/SSE to work at all (see conn-status.js and the realtime poller
// below for why Vercel serverless can't support them). A bare relative
// fetch('/api/...') would silently hit Vercel's own domain instead of
// Render, so every request needs an absolute URL pointing at Render
// whenever this page isn't already being served from that origin.
// Optional enhancements, loaded from the same folder as this file on every page:
//  - month-manager.js: Delete Month button + shared/automatic months
//  - smart-suggest.js: dropdowns that learn from what people have typed
(function loadEnhancements() {
	try {
		const cs = document.currentScript;
		if (!cs || !cs.src || window.__wwEnhancementsRequested) return;
		window.__wwEnhancementsRequested = true;
		['month-manager.js?v=2', 'smart-suggest.js?v=1', 'seasonal-theme.js?v=9'].forEach((file) => {
			const tag = document.createElement('script');
			tag.src = cs.src.replace(/script\.js(\?.*)?$/, file);
			tag.defer = true;
			document.head.appendChild(tag);
		});
	} catch (_e) { /* optional */ }
})();
const RENDER_API_ORIGIN = 'https://whitewaterghana.onrender.com';
const API_BASE = (function resolveApiBase() {
	try {
		const host = window.location.hostname;
		if (host === 'localhost' || host === '127.0.0.1') return '';
		if (window.location.origin === RENDER_API_ORIGIN) return '';
		return RENDER_API_ORIGIN;
	} catch (_e) {
		return '';
	}
})();
const LAST_DATA_UPDATE_KEY = 'ww_last_data_update';

// ── Bearer-token auth ──
// The ops console (Vercel) and API (Render) are different domains, so the
// session cookie is a third-party cookie in the browser's eyes. Safari
// blocks third-party cookies by default, Firefox's standard tracking
// protection increasingly does too, and Chrome users can toggle the same
// block — for anyone in that situation, the cookie set at login either
// never gets stored or never gets sent back, and /api/auth/me instantly
// reports "not signed in" right after a successful login. To make login
// work regardless of any browser's cookie policy, the server also returns
// the session token in the login/register response body. It's stored in
// sessionStorage so closing this browser tab discards its bearer token.
const AUTH_TOKEN_KEY = 'ww_auth_token';
const OPS_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const OPS_SESSION_WARNING_MS = 60 * 1000;
const OPS_SESSION_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
try { localStorage.removeItem(AUTH_TOKEN_KEY); } catch (_e) { /* ignore */ }

function getAuthToken() {
	try { return sessionStorage.getItem(AUTH_TOKEN_KEY) || ''; } catch (_e) { return ''; }
}
function setAuthToken(token) {
	try {
		if (token) sessionStorage.setItem(AUTH_TOKEN_KEY, token);
		else sessionStorage.removeItem(AUTH_TOKEN_KEY);
	} catch (_e) { /* ignore */ }
}
(function patchFetchWithAuthToken() {
	if (typeof window === 'undefined' || !window.fetch || window.fetch.__wwAuthPatched) return;
	const originalFetch = window.fetch.bind(window);
	function patchedFetch(input, init) {
		const token = getAuthToken();
		if (!token) return originalFetch(input, init);
		const headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
		if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
		const opts = Object.assign({}, init, { headers });
		return originalFetch(input, opts);
	}
	patchedFetch.__wwAuthPatched = true;
	window.fetch = patchedFetch;
})();

function initOpsSessionTimeout() {
	if (!document.body.classList.contains('ops-page') || !getAuthToken()) return;

	let lastActivityAt = Date.now();
	let lastHeartbeatAt = lastActivityAt;
	let heartbeatInFlight = false;
	let loggingOut = false;
	let warningOverlay = null;
	let warningInterval = null;
	let sessionTimer = null;

	function dismissSessionWarning() {
		if (warningInterval) {
			window.clearInterval(warningInterval);
			warningInterval = null;
		}
		if (warningOverlay) {
			warningOverlay.remove();
			warningOverlay = null;
		}
	}

	function showSessionWarning() {
		if (warningOverlay) return;
		warningOverlay = document.createElement('div');
		warningOverlay.className = 'modal-backdrop';
		warningOverlay.innerHTML = `
			<section class="modal" role="alertdialog" aria-modal="true" aria-labelledby="ww-session-warning-title" aria-describedby="ww-session-warning-message">
				<header class="modal-header"><h3 id="ww-session-warning-title">Still there?</h3></header>
				<div class="modal-body">
					<p id="ww-session-warning-message">You will be signed out in <strong data-session-countdown></strong> due to inactivity.</p>
					<div style="display:flex;justify-content:flex-end;gap:10px">
						<button type="button" class="btn-secondary" data-session-signout>Sign out now</button>
						<button type="button" class="btn-primary" data-session-stay>Stay signed in</button>
					</div>
				</div>
			</section>
		`;
		document.body.appendChild(warningOverlay);
		const countdown = warningOverlay.querySelector('[data-session-countdown]');
		const updateCountdown = () => {
			const remaining = Math.max(0, Math.ceil((lastActivityAt + OPS_SESSION_IDLE_TIMEOUT_MS - Date.now()) / 1000));
			if (countdown) countdown.textContent = `${remaining} second${remaining === 1 ? '' : 's'}`;
		};
		updateCountdown();
		warningInterval = window.setInterval(updateCountdown, 1000);
		warningOverlay.querySelector('[data-session-stay]')?.addEventListener('click', async () => {
			recordActivity();
			await heartbeat();
		});
		warningOverlay.querySelector('[data-session-signout]')?.addEventListener('click', () => {
			logoutForInactivity('manual');
		});
		warningOverlay.querySelector('[data-session-stay]')?.focus();
	}

	async function heartbeat() {
		if (heartbeatInFlight || loggingOut || !getAuthToken()) return;
		heartbeatInFlight = true;
		lastHeartbeatAt = Date.now();
		try {
			const response = await fetch(API_BASE + '/api/auth/heartbeat', {
				method: 'POST',
				credentials: 'include',
				cache: 'no-store',
			});
			if (response.status === 401) {
				await logoutForInactivity();
				return;
			}
			if (response.ok) lastHeartbeatAt = Date.now();
		} catch (error) {
			console.error('Could not renew the session.', error);
		} finally {
			heartbeatInFlight = false;
		}
	}

	async function logoutForInactivity(reason) {
		if (loggingOut) return;
		loggingOut = true;
		dismissSessionWarning();
		if (sessionTimer) {
			window.clearInterval(sessionTimer);
			sessionTimer = null;
		}
		try {
			await fetch(API_BASE + '/api/auth/logout', {
				method: 'POST',
				credentials: 'include',
				keepalive: true,
			});
		} catch (_error) {
			// Clear the local credential and redirect even if the API is unreachable.
		}
		setAuthToken('');
		try {
			localStorage.removeItem('ww_user_email');
			localStorage.removeItem('ww_user_role');
			localStorage.removeItem('ww_can_edit_delete');
			localStorage.removeItem('ww_user_name');
		} catch (error) {
			console.error('Could not clear cached user details.', error);
		}
		const reasonQuery = reason === 'manual' ? '' : '?reason=idle';
		window.location.href = (window.location.pathname.includes('/pages/') ? '../login.html' : 'login.html') + reasonQuery;
	}

	function recordActivity(event) {
		if (warningOverlay && event && warningOverlay.contains(event.target)) {
			if (event.type !== 'pointermove') lastActivityAt = Date.now();
			return;
		}
		lastActivityAt = Date.now();
		dismissSessionWarning();
		if (lastActivityAt - lastHeartbeatAt >= OPS_SESSION_HEARTBEAT_INTERVAL_MS) {
			heartbeat();
		}
	}

	['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach((eventName) => {
		document.addEventListener(eventName, recordActivity, { passive: true });
	});
	document.addEventListener('pointermove', recordActivity, { passive: true });

	sessionTimer = window.setInterval(() => {
		const now = Date.now();
		const idleFor = now - lastActivityAt;
		if (idleFor >= OPS_SESSION_IDLE_TIMEOUT_MS) {
			logoutForInactivity('idle');
		} else if (idleFor >= OPS_SESSION_IDLE_TIMEOUT_MS - OPS_SESSION_WARNING_MS) {
			showSessionWarning();
		} else if (now - lastActivityAt < OPS_SESSION_HEARTBEAT_INTERVAL_MS
			&& now - lastHeartbeatAt >= OPS_SESSION_HEARTBEAT_INTERVAL_MS) {
			heartbeat();
		}
	}, 1000);
	heartbeat();
}
const DASHBOARD_REFRESH_STAMP_KEY = 'ww_dashboard_data_refreshed_at';
const DASHBOARD_AUTO_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const SALES_PENDING_SYNC_PREFIX = 'ww_pending_sales_sync_';
const SALES_PENDING_SYNC_TS_PREFIX = 'ww_pending_sales_sync_ts_';
const LOCKED_SALES_MONTHS = {};
const SALES_PROTECTED_PREFIX = 'ww_sales_protected_';
const SALES_VERSION_PREFIX = 'ww_sales_version_';
const SALES_MONTH_DEDUPE_MIGRATION_KEY = 'ww_sales_month_dedupe_v2';
const SALES_YEAR_RESEQUENCE_MIGRATION_KEY = 'ww_sales_year_resequence_v1';
const LEGACY_MARCH_SALES_CLEANUP_KEY = 'ww_march2026_sales_cleanup_v2';
const MAY_RESET_MIGRATION_KEY = 'ww_sales_may2026_reset_v1';
const SALES_ADD_AUDIT_KEY = 'ww_sales_add_audit_log_v1';
const SALES_ADD_AUDIT_LIMIT = 600;
const PRIVILEGED_ACTION_AUDIT_KEY = 'ww_privileged_action_audit_v1';
const PRIVILEGED_ACTION_AUDIT_LIMIT = 1200;
const PRIVILEGED_ACTION_AUDIT_TTL_DAYS = 30;
const SALES_SYNC_WARNING_KEY = 'ww_sales_sync_warning';
const SALES_SERVER_AUTHORITATIVE_MODE = true;
const CLIENT_INSTANCE_ID = (() => {
	try {
		const existing = sessionStorage.getItem('ww_client_instance_id');
		if (existing) return existing;
		const next = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		sessionStorage.setItem('ww_client_instance_id', next);
		return next;
	} catch (_e) {
		return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	}
})();

function getSyncSourceMeta() {
	return { instanceId: CLIENT_INSTANCE_ID };
}

function isOwnRealtimeUpdate(payload) {
	const id = String(payload && payload.source && payload.source.instanceId || '').trim();
	return !!id && id === CLIENT_INSTANCE_ID;
}

function shouldProcessRealtimePayload(payload) {
	if (isOwnRealtimeUpdate(payload)) return false;
	const key = String(payload && payload.key || '*');
	const now = Date.now();
	const cache = window.__wwRealtimeDedup || (window.__wwRealtimeDedup = new Map());
	const last = Number(cache.get(key) || 0);
	if (now - last < 600) return false;
	cache.set(key, now);
	return true;
}

function getPendingSalesSyncKey(month) {
	return `${SALES_PENDING_SYNC_PREFIX}${month}`;
}

function getPendingSalesSyncTsKey(month) {
	return `${SALES_PENDING_SYNC_TS_PREFIX}${month}`;
}

function getSalesMonthFromStorageKey(key) {
	if (typeof key !== 'string') return '';
	const match = /^ww_sales_(\d{4}-\d{2})$/.exec(key);
	return match && match[1] ? match[1] : '';
}

function getSalesProtectedKey(month) {
	return `${SALES_PROTECTED_PREFIX}${month}`;
}

function getSalesVersionKey(month) {
	return `${SALES_VERSION_PREFIX}${month}`;
}

function isCanonicalExcelMarchMonth(monthOrKey) {
	// March remains editable; do not force server-authoritative overwrite.
	return false;
}

function hasPendingSalesSyncForKey(key) {
	const month = getSalesMonthFromStorageKey(key);
	if (!month) return false;
	const payloadRaw = localStorage.getItem(getPendingSalesSyncKey(month));
	if (!payloadRaw) return false;
	const tsRaw = localStorage.getItem(getPendingSalesSyncTsKey(month));
	const ts = Number(tsRaw || '0');
	if (!Number.isFinite(ts) || ts <= 0) return true;
	const ageMs = Date.now() - ts;
	const staleMs = 30000;
	if (ageMs > staleMs) {
		clearPendingSalesSync(month);
		return false;
	}
	return true;
}

function queuePendingSalesSync(month, data) {
	if (!month) return;
	try {
		localStorage.setItem(getPendingSalesSyncKey(month), JSON.stringify(data));
		localStorage.setItem(getPendingSalesSyncTsKey(month), String(Date.now()));
	} catch (_e) { /* ignore */ }
}

function clearPendingSalesSync(month) {
	if (!month) return;
	try {
		localStorage.removeItem(getPendingSalesSyncKey(month));
		localStorage.removeItem(getPendingSalesSyncTsKey(month));
	} catch (_e) { /* ignore */ }
}

function getPendingSalesSyncPayload(month) {
	if (!month) return null;
	try {
		const raw = localStorage.getItem(getPendingSalesSyncKey(month));
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch (_e) {
		return null;
	}
}

function normalizeIdArray(values) {
	if (!Array.isArray(values)) return [];
	return Array.from(new Set(values.map((v) => String(v || '').trim()).filter(Boolean)));
}

function sanitizeSalesPayloadVersion(payload) {
	const version = Number(payload?.__wwLocalVersion || 0);
	return Number.isFinite(version) && version > 0 ? Math.floor(version) : 0;
}

function getProtectedSalesPayload(month) {
	if (!month) return null;
	try {
		const raw = localStorage.getItem(getSalesProtectedKey(month));
		const parsed = raw ? JSON.parse(raw) : null;
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch (_e) {
		return null;
	}
}

function setProtectedSalesPayload(month, payload) {
	if (!month || !payload || typeof payload !== 'object') return;
	const lockedCfg = getLockedSalesMonthConfig(month);
	const incomingIsLockedCanonical = !!(lockedCfg && isLockedSalesPayload(month, payload));
	const incomingVersion = sanitizeSalesPayloadVersion(payload);
	const existing = getProtectedSalesPayload(month);
	const existingVersion = sanitizeSalesPayloadVersion(existing);
	if (incomingVersion > existingVersion || incomingIsLockedCanonical) {
		try { localStorage.setItem(getSalesProtectedKey(month), JSON.stringify(payload)); } catch (_e) {}
		return;
	}
	if (existing && existingVersion === incomingVersion && existingVersion > 0) {
		const existingIds = new Set((Array.isArray(existing.invoices) ? existing.invoices : []).map((i) => String(i && i.id || '')).filter(Boolean));
		const incomingIds = new Set((Array.isArray(payload.invoices) ? payload.invoices : []).map((i) => String(i && i.id || '')).filter(Boolean));
		const deletedIds = new Set((Array.isArray(payload.deletedInvoiceIds) ? payload.deletedInvoiceIds : []).map(String));
		const unaccounted = [...existingIds].filter((id) => !incomingIds.has(id) && !deletedIds.has(id));
		if (!incomingIsLockedCanonical && unaccounted.length > 0) return;
	}
	try {
		localStorage.setItem(getSalesProtectedKey(month), JSON.stringify(payload));
	} catch (_e) { /* ignore */ }
}

function getNextSalesLocalVersion(month) {
	if (!month) return 1;
	const key = getSalesVersionKey(month);
	let version = 0;
	try {
		version = Number(localStorage.getItem(key) || '0');
	} catch (_e) {
		version = 0;
	}
	if (!Number.isFinite(version) || version < 0) version = 0;
	const next = Math.floor(version) + 1;
	try {
		localStorage.setItem(key, String(next));
	} catch (_e) { /* ignore */ }
	return next;
}

function invoiceSignature(inv) {
	if (!inv || typeof inv !== 'object') return '';
	const firstItem = Array.isArray(inv.items) && inv.items[0] ? inv.items[0] : null;
	const itemName = String((firstItem && firstItem.name) || inv.product || '').trim().toLowerCase();
	const qty = Number((firstItem && firstItem.qty) || 0);
	const unitPrice = Number((firstItem && firstItem.unitPrice) || inv.rate || 0);
	return [
		String(inv.id || '').trim(),
		String(inv.customer || '').trim().toLowerCase(),
		String(inv.date || '').trim(),
		String(inv.phone || '').trim(),
		String(inv.address || '').trim(),
		String(inv.paidDate || '').trim(),
		Number(inv.amount || 0),
		itemName,
		qty,
		unitPrice,
		String(inv.paymentMode || '').trim().toLowerCase(),
		String(inv.carType || '').trim().toLowerCase(),
		String(inv.carNumber || '').trim().toLowerCase(),
	].join('|');
}

function invoiceContentFingerprint(inv) {
	if (!inv || typeof inv !== 'object') return '';
	const firstItem = Array.isArray(inv.items) && inv.items[0] ? inv.items[0] : null;
	const itemName = String((firstItem && firstItem.name) || inv.product || '').trim().toLowerCase();
	const qty = Number((firstItem && firstItem.qty) || 0);
	const unitPrice = Number((firstItem && firstItem.unitPrice) || inv.rate || 0);
	return [
		String(inv.customer || '').trim().toLowerCase(),
		String(inv.date || '').trim(),
		String(inv.phone || '').trim(),
		String(inv.address || '').trim(),
		String(inv.paidDate || '').trim(),
		Number(inv.amount || 0),
		itemName,
		qty,
		unitPrice,
		String(inv.paymentMode || '').trim().toLowerCase(),
		String(inv.carType || '').trim().toLowerCase(),
		String(inv.carNumber || '').trim().toLowerCase(),
		Number(inv.promo || 0),
		String(inv.promoNote || '').trim(),
	].join('|');
}

function getInvoiceTxnKey(inv) {
	if (!inv || typeof inv !== 'object') return '';
	return String(inv.clientTxnId || inv.client_txn_id || inv.idempotencyKey || inv.idempotency_key || '').trim();
}

function orderSignature(ord) {
	if (!ord || typeof ord !== 'object') return '';
	return [
		String(ord.id || '').trim(),
		String(ord.customer || '').trim().toLowerCase(),
		String(ord.orderDate || ord.date || '').trim(),
		Number(ord.amount || 0),
		Number(ord.rate || 0),
		String(ord.paymentMode || '').trim().toLowerCase(),
		String(ord.carType || '').trim().toLowerCase(),
		String(ord.carNumber || '').trim().toLowerCase(),
		String(ord.sourceInvoiceId || '').trim(),
	].join('|');
}

function orderContentFingerprint(ord) {
	if (!ord || typeof ord !== 'object') return '';
	return [
		String(ord.customer || '').trim().toLowerCase(),
		String(ord.orderDate || ord.date || '').trim(),
		Number(ord.amount || 0),
		Number(ord.rate || 0),
		Number(ord.bags || 0),
		String(ord.paymentMode || '').trim().toLowerCase(),
		String(ord.carType || '').trim().toLowerCase(),
		String(ord.carNumber || '').trim().toLowerCase(),
		Number(ord.promo || 0),
		String(ord.promoNote || '').trim(),
	].join('|');
}

function getOrderTxnKey(ord) {
	if (!ord || typeof ord !== 'object') return '';
	return String(ord.clientTxnId || ord.client_txn_id || ord.idempotencyKey || ord.idempotency_key || '').trim();
}

function dedupeInvoiceRows(rows) {
	const list = Array.isArray(rows) ? rows.filter((inv) => inv && inv.id) : [];
	const byId = new Map();
	for (const inv of list) {
		const id = String(inv.id || '').trim();
		if (!id) continue;
		byId.set(id, pickNewerRecord(byId.get(id), inv));
	}
	const byTxn = new Map();
	const noTxn = [];
	for (const inv of byId.values()) {
		const txn = getInvoiceTxnKey(inv);
		if (!txn) {
			noTxn.push(inv);
			continue;
		}
		byTxn.set(txn, pickNewerRecord(byTxn.get(txn), inv));
	}
	return [...byTxn.values(), ...noTxn];
}

function dedupeOrderRows(rows) {
	const list = Array.isArray(rows) ? rows.filter((ord) => ord && ord.id) : [];
	const byId = new Map();
	for (const ord of list) {
		const id = String(ord.id || '').trim();
		if (!id) continue;
		byId.set(id, pickNewerRecord(byId.get(id), ord));
	}
	const byTxn = new Map();
	const noTxn = [];
	for (const ord of byId.values()) {
		const txn = getOrderTxnKey(ord);
		if (!txn) {
			noTxn.push(ord);
			continue;
		}
		byTxn.set(txn, pickNewerRecord(byTxn.get(txn), ord));
	}
	return [...byTxn.values(), ...noTxn];
}

function getSalesAddAuditEntries() {
	try {
		const raw = localStorage.getItem(SALES_ADD_AUDIT_KEY);
		const parsed = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed) ? parsed : [];
	} catch (_e) {
		return [];
	}
}

function resolveSalesAuditActor() {
	let user = null;
	try {
		if (window.__wwCurrentUser) user = window.__wwCurrentUser;
		else if (typeof getCachedSessionUser === 'function') user = getCachedSessionUser();
	} catch (_e) {
		user = null;
	}
	const name = String(user?.name || localStorage.getItem('ww_user_name') || '').trim() || 'Unknown';
	const email = String(user?.email || localStorage.getItem('ww_user_email') || '').trim().toLowerCase();
	const role = String(user?.role || localStorage.getItem('ww_user_role') || '').trim().toLowerCase();
	const canEditDelete = typeof user?.canEditDelete === 'boolean' ? user.canEditDelete : readStoredCanEditDelete();
	return { name, email, role, canEditDelete };
}

function getPrivilegedActionAuditEntries() {
	try {
		const raw = localStorage.getItem(PRIVILEGED_ACTION_AUDIT_KEY);
		const parsed = raw ? JSON.parse(raw) : [];
		if (!Array.isArray(parsed)) return [];
		const pruned = prunePrivilegedActionAuditEntries(parsed);
		if (pruned.length !== parsed.length) {
			try {
				localStorage.setItem(PRIVILEGED_ACTION_AUDIT_KEY, JSON.stringify(pruned));
			} catch (_e) { /* ignore */ }
		}
		return pruned;
	} catch (_e) {
		return [];
	}
}

function prunePrivilegedActionAuditEntries(entries) {
	if (!Array.isArray(entries) || !entries.length) return [];
	return entries
		.filter((row) => row && typeof row === 'object')
		.filter((row) => {
			const stampMs = Date.parse(String(row.timestamp || row.changedAt || row.createdAt || ''));
			return Number.isFinite(stampMs);
		})
		.sort((a, b) => Date.parse(String(b.timestamp || b.changedAt || b.createdAt || '')) - Date.parse(String(a.timestamp || a.changedAt || a.createdAt || '')))
		.slice(0, PRIVILEGED_ACTION_AUDIT_LIMIT);
}

function shouldTrackPrivilegedAudit(actorInput) {
	const actor = actorInput && typeof actorInput === 'object' ? actorInput : resolveSalesAuditActor();
	return !!String(actor.email || actor.name || '').trim();
}

function getBusinessModuleFromSyncKey(key) {
	const text = String(key || '').trim();
	if (!text) return '';
	if (/^ww_sales_\d{4}-\d{2}$/.test(text) || text === 'ww_sales_months') return 'sales';
	if (text === 'ww_purchase_data_v2') return 'purchase';
	if (text === 'ww_accounting_data_v2' || text === 'ww_tax_records') return 'accounting';
	if (text === 'ww_raw_materials' || text === 'ww_finished_products' || /^ww_inventory_\d{4}-\d{2}$/.test(text)) return 'inventory';
	if (text === 'ww_production_batches' || text === 'ww_daily_production' || text === 'ww_bom_data') return 'production';
	if (text === 'ww_cost_centre_budgets') return 'reports';
	if (text === 'ww_record_vault') return 'vault';
	return '';
}

function getBusinessModuleLabel(moduleName) {
	const key = String(moduleName || '').trim().toLowerCase();
	const map = {
		sales: 'Sales',
		purchase: 'Purchase',
		accounting: 'Accounting',
		inventory: 'Inventory',
		production: 'Production',
		reports: 'Reports',
		vault: 'Record Vault',
		general: 'General',
	};
	return map[key] || (key ? `${key.charAt(0).toUpperCase()}${key.slice(1)}` : 'General');
}

function appendAccountingBusinessActivity(action, entityLabel, summary, details) {
	const normalizedAction = String(action || '').trim().toLowerCase();
	if (!['added', 'updated', 'deleted'].includes(normalizedAction)) return;
	const entity = String(entityLabel || 'Accounting entry').trim() || 'Accounting entry';
	const effectiveSummary = String(summary || '').trim() || `${entity} ${normalizedAction === 'updated' ? 'updated' : normalizedAction === 'deleted' ? 'deleted' : 'added'}`;
	appendPrivilegedActionAudit({
		action: normalizedAction,
		module: 'accounting',
		entity,
		summary: effectiveSummary,
		details: String(details || '').trim() || 'Accounting data changed',
		page: String(document.body?.getAttribute('data-page') || '').trim(),
	});
}

function toTitleCaseText(value) {
	const text = String(value || '').trim();
	if (!text) return '';
	return text
		.split(/\s+/)
		.map((word) => {
			if (!word) return word;
			return `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`;
		})
		.join(' ');
}

function formatRoleLabelForActivity(roleValue) {
	const role = String(roleValue || '').trim().toLowerCase();
	if (!role) return '';
	const map = {
		ceo: 'CEO',
		manager: 'Manager',
		supervisor: 'Supervisor',
		staff: 'Staff',
	};
	return map[role] || toTitleCaseText(role);
}

function getBusinessEntityDescriptorFromSyncKey(key) {
	const text = String(key || '').trim();
	if (!text) return { singular: 'Entry', plural: 'entries' };
	if (/^ww_sales_\d{4}-\d{2}$/.test(text)) return { singular: 'Sales record', plural: 'sales records' };
	if (text === 'ww_purchase_data_v2') return { singular: 'Purchase order', plural: 'purchase orders' };
	if (text === 'ww_accounting_data_v2') return { singular: 'Accounting entry', plural: 'accounting entries' };
	if (text === 'ww_tax_records') return { singular: 'Tax record', plural: 'tax records' };
	if (text === 'ww_raw_materials') return { singular: 'Raw material item', plural: 'raw material items' };
	if (text === 'ww_finished_products') return { singular: 'Finished product item', plural: 'finished product items' };
	if (/^ww_inventory_\d{4}-\d{2}$/.test(text)) return { singular: 'Inventory record', plural: 'inventory records' };
	if (text === 'ww_daily_production') return { singular: 'Production log', plural: 'production logs' };
	if (text === 'ww_production_batches') return { singular: 'Production batch', plural: 'production batches' };
	if (text === 'ww_bom_data') return { singular: 'BOM entry', plural: 'BOM entries' };
	if (text === 'ww_cost_centre_budgets') return { singular: 'Budget line', plural: 'budget lines' };
	if (text === 'ww_record_vault') return { singular: 'Vault record', plural: 'vault records' };
	return { singular: 'Entry', plural: 'entries' };
}

function getBusinessCountFromSyncPayload(key, data) {
	if (!data) return 0;
	const text = String(key || '').trim();
	if (Array.isArray(data)) return data.length;
	if (/^ww_sales_\d{4}-\d{2}$/.test(text)) {
		// A single sale writes BOTH an invoice row and a sales-order row to this
		// same payload, so summing them double-counts every transaction (4 sales
		// entered would report as 8). Mirror the server's own collapsing logic in
		// summarizeActivityBatch() (server.js) and take the max of the two counts
		// instead, so one sale is counted once.
		const inv = Array.isArray(data?.invoices) ? data.invoices.length : 0;
		const ord = Array.isArray(data?.salesOrders) ? data.salesOrders.length : 0;
		return Math.max(inv, ord);
	}
	if (text === 'ww_purchase_data_v2') {
		return Array.isArray(data?.purchaseOrders) ? data.purchaseOrders.length : 0;
	}
	if (text === 'ww_accounting_data_v2') {
		const ledger = Array.isArray(data?.ledger) ? data.ledger.length : 0;
		const cashbook = Array.isArray(data?.cashbook) ? data.cashbook.length : 0;
		return ledger + cashbook;
	}
	if (text === 'ww_daily_production') {
		return Array.isArray(data?.dailyLog) ? data.dailyLog.length : 0;
	}
	if (text === 'ww_production_batches') return Array.isArray(data) ? data.length : (Array.isArray(data?.batches) ? data.batches.length : 0);
	if (text === 'ww_tax_records') return Array.isArray(data?.entries) ? data.entries.length : (Array.isArray(data) ? data.length : 0);
	if (text === 'ww_cost_centre_budgets') return Object.keys(data || {}).length;
	if (text === 'ww_record_vault') return Array.isArray(data?.records) ? data.records.length : (Array.isArray(data) ? data.length : 0);
	return 0;
}

function appendBusinessActivityFromSync(key, data) {
	const text = String(key || '').trim();
	if (!text || text === LAST_DATA_UPDATE_KEY || text === SALES_ADD_AUDIT_KEY || text === PRIVILEGED_ACTION_AUDIT_KEY || text === 'ww_seed_flags') return;
	const moduleName = getBusinessModuleFromSyncKey(text);
	if (!moduleName) return;
	const descriptor = getBusinessEntityDescriptorFromSyncKey(text);
	const total = getBusinessCountFromSyncPayload(text, data);
	let state = {};
	try { state = JSON.parse(localStorage.getItem('ww_business_activity_state_v1') || '{}') || {}; } catch (_e) { state = {}; }
	const prev = Number(state[text]);
	const hasPrev = Number.isFinite(prev) && prev >= 0;
	if (!hasPrev) {
		state[text] = total;
		try { localStorage.setItem('ww_business_activity_state_v1', JSON.stringify(state)); } catch (_e) { /* ignore */ }
		return;
	}
	const diff = total - prev;
	if (diff === 0) return;
	let action = 'added';
	let summary = diff === 1 ? descriptor.singular : `${formatNumber(diff)} ${descriptor.plural}`;
	if (diff < 0) {
		action = 'deleted';
		const removed = Math.abs(diff);
		summary = removed === 1 ? descriptor.singular : `${formatNumber(removed)} ${descriptor.plural}`;
	}

	const dedupeMap = window.__wwBusinessActivityDedup || (window.__wwBusinessActivityDedup = new Map());
	const dedupeKey = `${text}|${prev}|${total}|${action}|${summary}`;
	const now = Date.now();
	const last = Number(dedupeMap.get(dedupeKey) || 0);
	if (now - last < 2500) return;
	dedupeMap.set(dedupeKey, now);

	appendPrivilegedActionAudit({
		action,
		module: moduleName,
		entity: descriptor.singular,
		summary,
		details: `Total ${descriptor.plural}: ${formatNumber(total)}`,
		page: String(document.body?.getAttribute('data-page') || '').trim(),
	});

	state[text] = total;
	try { localStorage.setItem('ww_business_activity_state_v1', JSON.stringify(state)); } catch (_e) { /* ignore */ }
}

function summarizeAuditRecord(recordData) {
	if (!recordData || typeof recordData !== 'object') return '';
	const id = String(recordData.id || recordData.invoice_code || recordData.order_code || recordData.batch_code || '').trim();
	const primary = String(recordData.customer || recordData.name || recordData.product || recordData.description || '').trim();
	if (id && primary) return `${id} - ${primary}`;
	if (id) return id;
	if (primary) return primary;
	return '';
}

function mergePrivilegedActionAuditEntries(localEntries, serverEntries) {
	const map = new Map();
	const upsert = (row) => {
		if (!row || typeof row !== 'object') return;
		const id = String(row.id || '').trim();
		if (!id) return;
		map.set(id, row);
	};
	(prunePrivilegedActionAuditEntries(localEntries) || []).forEach(upsert);
	(prunePrivilegedActionAuditEntries(serverEntries) || []).forEach(upsert);
	return Array.from(map.values())
		.sort((a, b) => Date.parse(String(b?.timestamp || '')) - Date.parse(String(a?.timestamp || '')))
		.slice(0, PRIVILEGED_ACTION_AUDIT_LIMIT);
}

async function mergeSyncPrivilegedActionAuditLog(localEntries) {
	let serverEntries = [];
	try {
		const res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(PRIVILEGED_ACTION_AUDIT_KEY), {
			credentials: 'include',
			cache: 'no-store',
		});
		if (res.ok) {
			const json = await res.json();
			if (Array.isArray(json?.data)) serverEntries = json.data;
		}
	} catch (_e) { /* ignore */ }
	const merged = mergePrivilegedActionAuditEntries(localEntries, serverEntries);
	try {
		localStorage.setItem(PRIVILEGED_ACTION_AUDIT_KEY, JSON.stringify(merged));
	} catch (_e) { /* ignore */ }
	await syncToServer(PRIVILEGED_ACTION_AUDIT_KEY, merged);
}

function appendPrivilegedActionAudit(actionInput) {
	const action = actionInput && typeof actionInput === 'object' ? actionInput : {};
	const actor = resolveSalesAuditActor();
	if (!shouldTrackPrivilegedAudit(actor)) return false;
	const marker = {
		id: `pa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
		timestamp: new Date().toISOString(),
		action: String(action.action || '').trim() || 'update',
		module: String(action.module || '').trim() || 'general',
		entity: String(action.entity || '').trim(),
		recordId: String(action.recordId || '').trim(),
		summary: String(action.summary || '').trim(),
		details: String(action.details || '').trim(),
		month: String(action.month || '').trim() || String(currentSalesMonth || '').trim(),
		page: String(document.body?.getAttribute('data-page') || '').trim(),
		userName: actor.name,
		userEmail: actor.email,
		userRole: actor.role,
		deviceId: CLIENT_INSTANCE_ID,
	};
	const existing = getPrivilegedActionAuditEntries();
	const next = prunePrivilegedActionAuditEntries([marker, ...existing]);
	try {
		localStorage.setItem(PRIVILEGED_ACTION_AUDIT_KEY, JSON.stringify(next));
	} catch (_e) { /* ignore */ }
	mergeSyncPrivilegedActionAuditLog(next).catch(() => { /* keep local log on sync failure */ });
	return true;
}

function appendSalesAddAuditMarker(entryInput) {
	const entry = entryInput && typeof entryInput === 'object' ? entryInput : {};
	const txnId = String(entry.txnId || '').trim();
	if (!txnId) return false;
	const actor = resolveSalesAuditActor();
	const stamp = new Date().toISOString();
	const marker = {
		id: `sa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		type: String(entry.type || 'invoice_add').trim() || 'invoice_add',
		month: String(entry.month || '').trim() || String(currentSalesMonth || '').trim(),
		txnId,
		timestamp: stamp,
		userName: actor.name,
		userEmail: actor.email,
		userRole: actor.role,
		invoiceId: String(entry.invoiceId || '').trim(),
		orderId: String(entry.orderId || '').trim(),
		customer: String(entry.customer || '').trim(),
		deviceId: CLIENT_INSTANCE_ID,
	};
	const existing = getSalesAddAuditEntries();
	const already = existing.some((row) => String(row?.txnId || '') === marker.txnId && String(row?.type || '') === marker.type);
	if (already) return false;
	const next = [marker, ...existing].slice(0, SALES_ADD_AUDIT_LIMIT);
	try {
		localStorage.setItem(SALES_ADD_AUDIT_KEY, JSON.stringify(next));
	} catch (_e) { /* ignore */ }
	mergeSyncSalesAddAuditLog(next).catch(() => { /* keep local log on sync failure */ });
	return true;
}

function mergeSalesAddAuditEntries(localEntries, serverEntries) {
	const map = new Map();
	const toTs = (value) => {
		const ms = Date.parse(String(value || ''));
		return Number.isFinite(ms) ? ms : 0;
	};
	const upsert = (row) => {
		if (!row || typeof row !== 'object') return;
		const txn = String(row.txnId || '').trim();
		const type = String(row.type || '').trim();
		if (!txn || !type) return;
		const key = `${type}|${txn}`;
		const existing = map.get(key);
		if (!existing) {
			map.set(key, row);
			return;
		}
		map.set(key, toTs(row.timestamp) >= toTs(existing.timestamp) ? row : existing);
	};
	(localEntries || []).forEach(upsert);
	(serverEntries || []).forEach(upsert);
	return Array.from(map.values())
		.sort((a, b) => toTs(b?.timestamp) - toTs(a?.timestamp))
		.slice(0, SALES_ADD_AUDIT_LIMIT);
}

async function mergeSyncSalesAddAuditLog(localEntries) {
	let serverEntries = [];
	try {
		const res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(SALES_ADD_AUDIT_KEY), {
			credentials: 'include',
			cache: 'no-store',
		});
		if (res.ok) {
			const json = await res.json();
			if (Array.isArray(json?.data)) serverEntries = json.data;
		}
	} catch (_e) { /* ignore; fallback to local */ }
	const merged = mergeSalesAddAuditEntries(localEntries, serverEntries);
	try {
		localStorage.setItem(SALES_ADD_AUDIT_KEY, JSON.stringify(merged));
	} catch (_e) { /* ignore */ }
	await syncToServer(SALES_ADD_AUDIT_KEY, merged);
}

function dedupeSalesRecordsByContent(records, fingerprintFn) {
	if (!Array.isArray(records) || !records.length) return [];
	const byFingerprint = new Map();
	const byIdFallback = new Map();
	for (const record of records) {
		if (!record || !record.id) continue;
		const fp = typeof fingerprintFn === 'function' ? String(fingerprintFn(record) || '') : '';
		if (!fp) {
			const id = String(record.id);
			const existingById = byIdFallback.get(id);
			byIdFallback.set(id, pickNewerRecord(existingById, record));
			continue;
		}
		const existing = byFingerprint.get(fp);
		if (!existing) {
			byFingerprint.set(fp, record);
			continue;
		}
		byFingerprint.set(fp, pickNewerRecord(existing, record));
	}
	return [...byFingerprint.values(), ...byIdFallback.values()];
}

function formatVehicleLabel(carType, carNumber) {
	const type = String(carType || '').trim();
	const number = String(carNumber || '').trim();
	if (type && number) return `${type} - ${number}`;
	if (type) return type;
	return number;
}

function getInvoiceDisplayId(invoice) {
	if (!invoice || !invoice.id) return String(invoice?.id || '');
	const monthToken = /^\d{4}-\d{2}$/.test(String(currentSalesMonth || ''))
		? String(currentSalesMonth)
		: String(getInvoiceMonth(invoice) || '').trim();
	if (!monthToken) return String(invoice.id);
	const invoices = (Array.isArray(salesModuleData.invoices) ? salesModuleData.invoices : [])
		.filter((inv) => inv && inv.id && getInvoiceMonth(inv) === monthToken)
		.sort((a, b) => {
			const da = String(a.date || a.orderDate || '');
			const db = String(b.date || b.orderDate || '');
			const dateDiff = da.localeCompare(db);
			if (dateDiff !== 0) return dateDiff;
			const na = Number(String(a.id || '').match(/(\d+)$/)?.[1] || 0);
			const nb = Number(String(b.id || '').match(/(\d+)$/)?.[1] || 0);
			return na - nb;
		});
	const idx = invoices.findIndex((inv) => String(inv.id) === String(invoice.id));
	if (idx < 0) return String(invoice.id);
	return `INV-${monthToken}-${String(idx + 1).padStart(3, '0')}`;
}

function getRecordUpdatedMs(record) {
	if (!record || typeof record !== 'object') return 0;
	const raw = record.updatedAt || record.modifiedAt || record.createdAt || '';
	const ms = Date.parse(String(raw || ''));
	return Number.isFinite(ms) ? ms : 0;
}

function getRecordSignature(record) {
	if (!record || typeof record !== 'object') return '';
	const id = String(record.id || '').trim();
	if (/^INV-/.test(id)) return invoiceSignature(record);
	if (/^SO-/.test(id)) return orderSignature(record);
	return JSON.stringify(record);
}

function pickNewerRecord(existing, incoming) {
	if (!existing) return incoming;
	if (!incoming) return existing;
	const existingMs = getRecordUpdatedMs(existing);
	const incomingMs = getRecordUpdatedMs(incoming);
	if (incomingMs > existingMs) return incoming;
	return existing;
}

function getLockedSalesMonthConfig(month) {
	if (!month) return null;
	return LOCKED_SALES_MONTHS[month] || null;
}

function isLockedSalesPayload(month, payload) {
	const cfg = getLockedSalesMonthConfig(month);
	if (!cfg) return false;
	if (!payload || typeof payload !== 'object') return false;
	const invoices = Array.isArray(payload.invoices) ? payload.invoices : [];
	if (invoices.length !== cfg.count) return false;
	if (!Number.isFinite(Number(cfg.total))) return true;
	const total = invoices.reduce((sum, inv) => sum + Number(inv?.amount || 0), 0);
	return Math.abs(total - Number(cfg.total)) < 0.01;
}

function getLockedSalesPayload(month) {
	const cfg = getLockedSalesMonthConfig(month);
	if (!cfg) return null;
	try {
		const raw = localStorage.getItem(cfg.key);
		const parsed = raw ? JSON.parse(raw) : null;
		return isLockedSalesPayload(month, parsed) ? parsed : null;
	} catch (_e) {
		return null;
	}
}

function enforceLockedSalesPayload(month) {
	const locked = getLockedSalesPayload(month);
	if (!locked) return null;
	try {
		localStorage.setItem(monthStorageKey(month), JSON.stringify(locked));
		queuePendingSalesSync(month, locked);
	} catch (_e) { /* ignore */ }
	return locked;
}

function updateLockedSalesPayloadIfCanonical(month, payload) {
	const cfg = getLockedSalesMonthConfig(month);
	if (!cfg) return;
	if (!isLockedSalesPayload(month, payload)) return;
	try {
		localStorage.setItem(cfg.key, JSON.stringify(payload));
	} catch (_e) { /* ignore */ }
}

function getSalesMonthPayload(month) {
	try {
		const raw = localStorage.getItem(monthStorageKey(month));
		const parsed = raw ? JSON.parse(raw) : null;
		const payload = parsed && typeof parsed === 'object' ? parsed : {};
		const protectedPayload = getProtectedSalesPayload(month);
		if (getLockedSalesMonthConfig(month)) {
			if (isLockedSalesPayload(month, payload)) {
				updateLockedSalesPayloadIfCanonical(month, payload);
				setProtectedSalesPayload(month, payload);
				return payload;
			}
			const locked = getLockedSalesPayload(month);
			if (locked) {
				localStorage.setItem(monthStorageKey(month), JSON.stringify(locked));
				queuePendingSalesSync(month, locked);
				return locked;
			}
			if (isLockedSalesPayload(month, protectedPayload)) {
				updateLockedSalesPayloadIfCanonical(month, protectedPayload);
				localStorage.setItem(monthStorageKey(month), JSON.stringify(protectedPayload));
				queuePendingSalesSync(month, protectedPayload);
				return protectedPayload;
			}
		}
		const payloadVersion = sanitizeSalesPayloadVersion(payload);
		const protectedVersion = sanitizeSalesPayloadVersion(protectedPayload);
		if (protectedPayload && protectedVersion > payloadVersion) {
			localStorage.setItem(monthStorageKey(month), JSON.stringify(protectedPayload));
			queuePendingSalesSync(month, protectedPayload);
			return protectedPayload;
		}
		if (protectedPayload && protectedVersion === payloadVersion && protectedVersion > 0) {
			const protectedIds = new Set((Array.isArray(protectedPayload.invoices) ? protectedPayload.invoices : []).map((i) => String(i && i.id || '')).filter(Boolean));
			const payloadIds = new Set((Array.isArray(payload.invoices) ? payload.invoices : []).map((i) => String(i && i.id || '')).filter(Boolean));
			const deletedIds = new Set((Array.isArray(payload.deletedInvoiceIds) ? payload.deletedInvoiceIds : []).map(String));
			const unaccounted = [...protectedIds].filter((id) => !payloadIds.has(id) && !deletedIds.has(id));
			if (unaccounted.length > 0) {
				localStorage.setItem(monthStorageKey(month), JSON.stringify(protectedPayload));
				queuePendingSalesSync(month, protectedPayload);
				return protectedPayload;
			}
			return payload;
		}
		if (month && payload && typeof payload === 'object') {
			if (payloadVersion >= protectedVersion) setProtectedSalesPayload(month, payload);
		}
		if (getLockedSalesMonthConfig(month)) {
			if (isLockedSalesPayload(month, payload)) {
				updateLockedSalesPayloadIfCanonical(month, payload);
				return payload;
			}
			const locked = getLockedSalesPayload(month);
			if (locked) {
				localStorage.setItem(monthStorageKey(month), JSON.stringify(locked));
				queuePendingSalesSync(month, locked);
				return locked;
			}
		}
		return payload;
	} catch (_e) {
		if (getLockedSalesMonthConfig(month)) {
			const locked = getLockedSalesPayload(month);
			if (locked) return locked;
		}
		return {};
	}
}

function mergeSalesMonthPayloads(localPayload, incomingPayload, month) {
	if (month && getLockedSalesMonthConfig(month)) {
		const locked = getLockedSalesPayload(month);
		if (locked) return locked;
		if (isLockedSalesPayload(month, localPayload)) return localPayload;
	}
	const local = localPayload && typeof localPayload === 'object' ? localPayload : {};
	const incoming = incomingPayload && typeof incomingPayload === 'object' ? incomingPayload : {};
	const localInv = Array.isArray(local.invoices) ? local.invoices : [];
	const incomingInv = Array.isArray(incoming.invoices) ? incoming.invoices : [];
	const localOrd = Array.isArray(local.salesOrders) ? local.salesOrders : [];
	const incomingOrd = Array.isArray(incoming.salesOrders) ? incoming.salesOrders : [];
	const mergedInvoicesRaw = dedupeInvoiceRows([...localInv, ...incomingInv]);
	const mergedOrdersRaw = dedupeOrderRows([...localOrd, ...incomingOrd]);

	const deletedInvoiceIds = normalizeIdArray([...(local.deletedInvoiceIds || []), ...(incoming.deletedInvoiceIds || [])]);
	const deletedOrderIds = normalizeIdArray([...(local.deletedOrderIds || []), ...(incoming.deletedOrderIds || [])]);
	const delInv = new Set(deletedInvoiceIds.map((id) => String(id)));
	const delOrd = new Set(deletedOrderIds.map((id) => String(id)));
	const enforceDateFilter = shouldEnforceMonthDateFilter(month);

	const invoices = mergedInvoicesRaw.filter((inv) => {
		if (!inv || !inv.id) return false;
		if (delInv.has(String(inv.id))) return false;
		const invMonth = getInvoiceMonth(inv);
		if (enforceDateFilter && month && invMonth && invMonth !== month) return false;
		return true;
	});
	const activeInvoiceIds = new Set(invoices.map((inv) => String(inv.id)).filter(Boolean));
	const salesOrders = mergedOrdersRaw.filter((ord) => {
		if (!ord || !ord.id) return false;
		if (delOrd.has(String(ord.id))) return false;
		if (ord.sourceInvoiceId && delInv.has(String(ord.sourceInvoiceId))) return false;
		if (ord.sourceInvoiceId && !activeInvoiceIds.has(String(ord.sourceInvoiceId))) return false;
		const ordMonth = getInvoiceMonth(ord);
		if (enforceDateFilter && month && ordMonth && ordMonth !== month) return false;
		return true;
	});

	const localVersion = sanitizeSalesPayloadVersion(local);
	const incomingVersion = sanitizeSalesPayloadVersion(incoming);
	const mergedVersion = Math.max(localVersion, incomingVersion);
	return { invoices, salesOrders, deletedInvoiceIds, deletedOrderIds, ...(mergedVersion > 0 ? { __wwLocalVersion: mergedVersion } : {}) };
}

function areSalesPayloadsEquivalent(localPayload, incomingPayload) {
	const local = localPayload && typeof localPayload === 'object' ? localPayload : {};
	const incoming = incomingPayload && typeof incomingPayload === 'object' ? incomingPayload : {};

	const localInv = Array.isArray(local.invoices) ? local.invoices : [];
	const incomingInv = Array.isArray(incoming.invoices) ? incoming.invoices : [];
	if (localInv.length !== incomingInv.length) return false;
	const incomingInvById = new Map(incomingInv.filter((inv) => inv && inv.id).map((inv) => [String(inv.id), inv]));
	for (const inv of localInv) {
		if (!inv || !inv.id) return false;
		const match = incomingInvById.get(String(inv.id));
		if (!match) return false;
		if (invoiceSignature(inv) !== invoiceSignature(match)) return false;
	}

	const localOrd = Array.isArray(local.salesOrders) ? local.salesOrders : [];
	const incomingOrd = Array.isArray(incoming.salesOrders) ? incoming.salesOrders : [];
	if (localOrd.length !== incomingOrd.length) return false;
	const incomingOrdById = new Map(incomingOrd.filter((ord) => ord && ord.id).map((ord) => [String(ord.id), ord]));
	for (const ord of localOrd) {
		if (!ord || !ord.id) return false;
		const match = incomingOrdById.get(String(ord.id));
		if (!match) return false;
		if (orderSignature(ord) !== orderSignature(match)) return false;
	}

	const localDelInv = normalizeIdArray(local.deletedInvoiceIds).sort();
	const incomingDelInv = normalizeIdArray(incoming.deletedInvoiceIds).sort();
	if (localDelInv.length !== incomingDelInv.length) return false;
	for (let i = 0; i < localDelInv.length; i += 1) {
		if (localDelInv[i] !== incomingDelInv[i]) return false;
	}

	const localDelOrd = normalizeIdArray(local.deletedOrderIds).sort();
	const incomingDelOrd = normalizeIdArray(incoming.deletedOrderIds).sort();
	if (localDelOrd.length !== incomingDelOrd.length) return false;
	for (let i = 0; i < localDelOrd.length; i += 1) {
		if (localDelOrd[i] !== incomingDelOrd[i]) return false;
	}

	return true;
}

function buildSalesSyncPayload(month, data) {
	const existing = getSalesMonthPayload(month);
	const existingVersion = sanitizeSalesPayloadVersion(existing);
	const dataVersion = sanitizeSalesPayloadVersion(data);
	const version = Math.max(existingVersion, dataVersion);
	const activeInvoiceIds = new Set((Array.isArray(data?.invoices) ? data.invoices : []).map((inv) => String(inv?.id || '')).filter(Boolean));
	const activeOrderIds = new Set((Array.isArray(data?.salesOrders) ? data.salesOrders : []).map((ord) => String(ord?.id || '')).filter(Boolean));
	const deletedInvoiceIds = normalizeIdArray(existing.deletedInvoiceIds).filter((id) => !activeInvoiceIds.has(String(id)));
	const deletedOrderIds = normalizeIdArray(existing.deletedOrderIds).filter((id) => !activeOrderIds.has(String(id)));
	const delInv = new Set(deletedInvoiceIds);
	const delOrd = new Set(deletedOrderIds);
	const invoices = (Array.isArray(data?.invoices) ? data.invoices : []).filter((inv) => inv && inv.id && !delInv.has(String(inv.id)));
	const salesOrders = (Array.isArray(data?.salesOrders) ? data.salesOrders : []).filter((ord) => {
		if (!ord || !ord.id) return false;
		if (delOrd.has(String(ord.id))) return false;
		if (ord.sourceInvoiceId && delInv.has(String(ord.sourceInvoiceId))) return false;
		return true;
	});
	const reconciledDeletedInv = normalizeIdArray(Array.from(delInv));
	return {
		invoices,
		salesOrders,
		deletedInvoiceIds: reconciledDeletedInv,
		deletedOrderIds,
		...(version > 0 ? { __wwLocalVersion: version } : {}),
	};
}

function markSalesDeletion(month, entity, id) {
	if (!month || !id) return;
	const payload = buildSalesSyncPayload(month, {
		invoices: salesModuleData.invoices,
		salesOrders: salesModuleData.salesOrders,
	});
	if (entity === 'invoice') payload.deletedInvoiceIds = normalizeIdArray([...(payload.deletedInvoiceIds || []), String(id)]);
	if (entity === 'order') payload.deletedOrderIds = normalizeIdArray([...(payload.deletedOrderIds || []), String(id)]);
	localStorage.setItem(monthStorageKey(month), JSON.stringify(payload));
}

function unmarkSalesDeletion(month, entity, id) {
	if (!month || !id) return;
	const payload = buildSalesSyncPayload(month, {
		invoices: salesModuleData.invoices,
		salesOrders: salesModuleData.salesOrders,
	});
	if (entity === 'invoice') payload.deletedInvoiceIds = (payload.deletedInvoiceIds || []).filter((v) => String(v) !== String(id));
	if (entity === 'order') payload.deletedOrderIds = (payload.deletedOrderIds || []).filter((v) => String(v) !== String(id));
	localStorage.setItem(monthStorageKey(month), JSON.stringify(payload));
}

// Fetch server state for a sales month, merge with localData (local wins on same ID),
// update localStorage + in-memory salesModuleData if it's the current month, then push.
async function mergeSyncSalesMonth(month, localData) {
	const key = monthStorageKey(month);
	let toSync = buildSalesSyncPayload(month, localData);
	const enforceDateFilter = shouldEnforceMonthDateFilter(month);
	try {
		const res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(key), { credentials: 'include', cache: 'no-store' });
		if (res.ok) {
			const json = await res.json();
			const serverData = json && json.data;
			if (serverData && typeof serverData === 'object') {
				const serverInvs = Array.isArray(serverData.invoices) ? serverData.invoices : [];
				const serverOrds = Array.isArray(serverData.salesOrders) ? serverData.salesOrders : [];
				const localInvs = Array.isArray(toSync.invoices) ? toSync.invoices : [];
				const localOrds = Array.isArray(toSync.salesOrders) ? toSync.salesOrders : [];
				const mergedDeletedInv = normalizeIdArray([...(toSync.deletedInvoiceIds || []), ...normalizeIdArray(serverData.deletedInvoiceIds)]);
				const mergedDeletedOrd = normalizeIdArray([...(toSync.deletedOrderIds || []), ...normalizeIdArray(serverData.deletedOrderIds)]);
				const delInv = new Set(mergedDeletedInv);
				const delOrd = new Set(mergedDeletedOrd);

				// Merge by ID with local taking precedence so edits persist across refreshes.
				const invoiceById = new Map();
				for (const inv of serverInvs) {
					if (!inv || !inv.id) continue;
					const id = String(inv.id);
					if (delInv.has(id)) continue;
					invoiceById.set(id, pickNewerRecord(invoiceById.get(id), inv));
				}
				for (const inv of localInvs) {
					if (!inv || !inv.id) continue;
					const id = String(inv.id);
					if (delInv.has(id)) continue;
					invoiceById.set(id, pickNewerRecord(invoiceById.get(id), inv));
				}
				const mergedInvoices = Array.from(invoiceById.values()).filter((inv) => {
					if (!inv || !inv.id) return false;
					const invMonth = getInvoiceMonth(inv);
					if (enforceDateFilter && month && invMonth && invMonth !== month) return false;
					return true;
				});

				const resolveInvoiceLinkFromOrder = (ord) => {
					if (!ord) return '';
					const src = String(ord.sourceInvoiceId || '').trim();
					if (src) return src;
					const m = String(ord.id || '').match(/^SO-(\d{4})(?:-(\d{2}))?-(\d{3})$/);
					if (!m) return '';
					return m[2] ? `INV-${m[1]}-${m[2]}-${m[3]}` : `INV-${m[1]}-${m[3]}`;
				};

				const activeInvoiceIds = new Set(mergedInvoices.map((inv) => String(inv.id || '')).filter(Boolean));
				const orderById = new Map();
				for (const ord of serverOrds) {
					if (!ord || !ord.id) continue;
					const id = String(ord.id);
					if (delOrd.has(id)) continue;
					const src = resolveInvoiceLinkFromOrder(ord);
					if (!src || !activeInvoiceIds.has(String(src)) || delInv.has(String(src))) continue;
					ord.sourceInvoiceId = src;
					orderById.set(id, pickNewerRecord(orderById.get(id), ord));
				}
				for (const ord of localOrds) {
					if (!ord || !ord.id) continue;
					const id = String(ord.id);
					if (delOrd.has(id)) continue;
					const src = resolveInvoiceLinkFromOrder(ord);
					if (!src || !activeInvoiceIds.has(String(src)) || delInv.has(String(src))) continue;
					ord.sourceInvoiceId = src;
					orderById.set(id, pickNewerRecord(orderById.get(id), ord));
				}
				const mergedOrders = Array.from(orderById.values()).filter((ord) => {
					if (!ord || !ord.id) return false;
					if (ord.sourceInvoiceId && !activeInvoiceIds.has(String(ord.sourceInvoiceId))) return false;
					const ordMonth = getInvoiceMonth(ord);
					if (enforceDateFilter && month && ordMonth && ordMonth !== month) return false;
					return true;
				});

				toSync = { invoices: mergedInvoices, salesOrders: mergedOrders, deletedInvoiceIds: mergedDeletedInv, deletedOrderIds: mergedDeletedOrd };
				localStorage.setItem(key, JSON.stringify(toSync));
				if (month === currentSalesMonth) {
					salesModuleData.invoices = mergedInvoices;
					salesModuleData.salesOrders = mergedOrders;
				}
			}
		}
	} catch (_e) { /* fall back to local-only push */ }

	const pushed = await syncToServer(key, toSync);
	if (!pushed) return false;

	// Concurrency guard: if another device wrote between our fetch and put,
	// re-fetch and push one reconciled union so both devices converge.
	try {
		const latestRes = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(key), { credentials: 'include', cache: 'no-store' });
		if (!latestRes.ok) return true;
		const latestJson = await latestRes.json();
		const latestData = latestJson && latestJson.data;
		if (!latestData || typeof latestData !== 'object') return true;

		const reconciled = mergeSalesMonthPayloads(latestData, toSync, month);
		if (areSalesPayloadsEquivalent(reconciled, latestData)) return true;

		const reconciledOk = await syncToServer(key, reconciled);
		if (!reconciledOk) return true;

		localStorage.setItem(key, JSON.stringify(reconciled));
		if (month === currentSalesMonth) {
			salesModuleData.invoices = Array.isArray(reconciled.invoices) ? [...reconciled.invoices] : [];
			salesModuleData.salesOrders = Array.isArray(reconciled.salesOrders) ? [...reconciled.salesOrders] : [];
		}
	} catch (_e) { /* keep optimistic success */ }

	return true;
}

async function flushPendingSalesSyncToServer() {
	const pendingKeys = [];
	for (let i = 0; i < localStorage.length; i += 1) {
		const key = localStorage.key(i);
		if (key && key.startsWith(SALES_PENDING_SYNC_PREFIX)) pendingKeys.push(key);
	}
	for (const pendingKey of pendingKeys) {
		const month = pendingKey.slice(SALES_PENDING_SYNC_PREFIX.length);
		if (!month) continue;
		try {
			const raw = localStorage.getItem(pendingKey);
			if (!raw) continue;
			const data = JSON.parse(raw);
			const ok = await mergeSyncSalesMonth(month, data);
			if (ok) clearPendingSalesSync(month);
		} catch (_e) { /* keep pending for next attempt */ }
	}
}

function getLastDataUpdateStamp() {
	try {
		const raw = localStorage.getItem(LAST_DATA_UPDATE_KEY);
		if (!raw) return '';
		const parsed = JSON.parse(raw);
		return typeof parsed === 'string' ? parsed : '';
	} catch (_e) {
		const fallback = localStorage.getItem(LAST_DATA_UPDATE_KEY);
		return typeof fallback === 'string' ? fallback : '';
	}
}

function setLastDataUpdateStamp(value) {
	if (!value) return;
	localStorage.setItem(LAST_DATA_UPDATE_KEY, JSON.stringify(value));
}

function getDashboardDataRefreshStamp() {
	try {
		const raw = localStorage.getItem(DASHBOARD_REFRESH_STAMP_KEY);
		if (!raw) return '';
		const parsed = JSON.parse(raw);
		return typeof parsed === 'string' ? parsed : '';
	} catch (_e) {
		const fallback = localStorage.getItem(DASHBOARD_REFRESH_STAMP_KEY);
		return typeof fallback === 'string' ? fallback : '';
	}
}

function setDashboardDataRefreshStamp(value) {
	if (!value) return;
	localStorage.setItem(DASHBOARD_REFRESH_STAMP_KEY, JSON.stringify(value));
}

function formatRelativeTime(isoStamp) {
	const ts = Date.parse(String(isoStamp || ''));
	if (!Number.isFinite(ts)) return '';
	const diffMs = Math.max(0, Date.now() - ts);
	const diffMin = Math.floor(diffMs / 60000);
	if (diffMin < 1) return 'just now';
	if (diffMin < 60) return `${diffMin} min ago`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr} hr${diffHr === 1 ? '' : 's'} ago`;
	const diffDay = Math.floor(diffHr / 24);
	return `${diffDay} day${diffDay === 1 ? '' : 's'} ago`;
}

// "Last signed in: 10:28 | 28/10/26" (24-hour time, same style as the MTN MoMo app).
function formatLastSignedIn(iso) {
	const d = new Date(iso);
	if (!iso || Number.isNaN(d.getTime())) return '--';
	const pad = (n) => String(n).padStart(2, '0');
	return `${pad(d.getHours())}:${pad(d.getMinutes())} | ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}`;
}
let __wwLastSignedInPromise = null;
function renderLastSignedIn(el) {
	if (!el) return;
	const cached = sessionStorage.getItem('ww_last_signed_in');
	if (cached) el.textContent = formatLastSignedIn(cached);
	if (!__wwLastSignedInPromise) {
		__wwLastSignedInPromise = fetch(API_BASE + '/api/auth/me', { credentials: 'include', cache: 'no-store' })
			.then((r) => (r.ok ? r.json() : null))
			.then((data) => {
				const value = data && data.user && data.user.lastSignedIn;
				if (value) sessionStorage.setItem('ww_last_signed_in', value);
				return value || null;
			})
			.catch(() => null);
	}
	__wwLastSignedInPromise.then((value) => { if (value) el.textContent = formatLastSignedIn(value); });
}

function formatStampWithRelative(isoStamp) {
	const ts = Date.parse(String(isoStamp || ''));
	if (!Number.isFinite(ts)) return '--';
	const rel = formatRelativeTime(isoStamp);
	const exact = new Date(ts).toLocaleString('en-GB', {
		day: '2-digit',
		month: 'short',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hour12: true,
	});
	return `${rel} (${exact})`;
}

function getRecentBusinessActivityRows(rows) {
	const filtered = (Array.isArray(rows) ? rows : [])
		.filter((row) => row && typeof row === 'object')
		.filter((row) => {
			const action = String(row?.action || '').trim().toLowerCase();
			const details = String(row?.details || '').trim();
			// Ignore legacy synthetic entries created from sync total snapshots.
			return !(action === 'edited' && /^Total\s+/i.test(details));
		})
		.map((row) => {
			const ts = Date.parse(String(row.timestamp || ''));
			if (!Number.isFinite(ts)) return null;
			return { ...row, __ts: ts };
		})
		.filter(Boolean);
	if (!filtered.length) return [];
	const deduped = [];
	const seen = new Map();
	for (const row of filtered) {
		const key = `${String(row.entityType || '').trim()}::${String(row.entityId || '').trim()}::${String(row.action || '').trim()}`;
		const existing = seen.get(key);
		if (!existing || row.__ts > existing.__ts) {
			seen.set(key, row);
		}
	}
	for (const row of seen.values()) {
		deduped.push({ ...row, __ts: row.__ts });
	}
	return deduped.sort((a, b) => b.__ts - a.__ts).slice(0, 1).map(({ __ts, ...rest }) => rest);
}

function getLatestBusinessActivity() {
	const rows = [];
	try {
		const privRaw = localStorage.getItem(PRIVILEGED_ACTION_AUDIT_KEY);
		const privRows = privRaw ? JSON.parse(privRaw) : [];
		if (Array.isArray(privRows)) rows.push(...privRows);
	} catch (_e) { /* ignore */ }
	try {
		const addRaw = localStorage.getItem(SALES_ADD_AUDIT_KEY);
		const addRows = addRaw ? JSON.parse(addRaw) : [];
		if (Array.isArray(addRows)) rows.push(...addRows);
	} catch (_e) { /* ignore */ }
	const sorted = getRecentBusinessActivityRows(rows);
	if (!sorted.length) return null;
	const latest = sorted[0];
	const isSalesAdd = String(latest.type || '').trim() === 'invoice_add';
	const actor = String(latest.userName || latest.userEmail || 'User').trim();
	const roleLabel = formatRoleLabelForActivity(latest.userRole);
	const actorWithRole = roleLabel ? `${actor} (${roleLabel})` : actor;
	if (isSalesAdd) {
		const invoiceId = String(latest.invoiceId || '').trim();
		const customer = String(latest.customer || '').trim();
		const target = invoiceId ? `Invoice ${invoiceId}` : (customer ? `Invoice for ${customer}` : 'Invoice');
		return {
			timestamp: String(latest.timestamp || ''),
			message: `${toTitleCaseText(target)} Added by ${actorWithRole}`,
		};
	}
	const action = String(latest.action || 'updated').trim();
	const moduleName = getBusinessModuleLabel(String(latest.module || '').trim());
	const summary = String(latest.summary || latest.recordId || '').trim();
	const normalizedAction = action === 'entry added' ? 'added' : action;
	const target = toTitleCaseText(summary || moduleName);
	return {
		timestamp: String(latest.timestamp || ''),
		message: `${target} ${toTitleCaseText(normalizedAction)} by ${actorWithRole}`,
	};
}

function normalizeDashboardActivityFeedEntry(entry) {
	if (!entry || typeof entry !== 'object') return null;
	const timestamp = String(entry.timestamp || entry.createdAt || entry.updatedAt || '').trim();
	if (!timestamp) return null;
	const summary = String(entry.summary || entry.message || entry.details || '').trim();
	const type = String(entry.type || '').trim();
	const action = String(entry.action || '').trim().toLowerCase();
	if (type === 'invoice_add') {
		const invoiceId = String(entry.invoiceId || '').trim();
		const customer = String(entry.customer || '').trim();
		const target = invoiceId ? `Invoice ${invoiceId}` : (customer ? `Invoice for ${customer}` : 'Invoice');
		const actor = String(entry.userName || entry.userEmail || 'User').trim();
		const roleLabel = formatRoleLabelForActivity(entry.userRole);
		const actorWithRole = roleLabel ? `${actor} (${roleLabel})` : actor;
		return {
			timestamp,
			summary: `${toTitleCaseText(target)} Added by ${actorWithRole}`,
			source: 'audit',
		};
	}
	if (summary) {
		return {
			timestamp,
			summary,
			source: entry.source || 'server',
		};
	}
	const moduleName = getBusinessModuleLabel(String(entry.module || '').trim());
	const entity = String(entry.entity || entry.entityType || 'Activity').trim();
	const normalizedAction = action === 'create' ? 'added' : action === 'update' ? 'updated' : action === 'delete' ? 'deleted' : action || 'updated';
	return {
		timestamp,
		summary: `${toTitleCaseText(entity || moduleName)} ${toTitleCaseText(normalizedAction)}`,
		source: entry.source || 'server',
	};
}

function mergeDashboardActivityFeedEntries(serverItems, localItems) {
	const combined = [];
	[(Array.isArray(serverItems) ? serverItems : []), (Array.isArray(localItems) ? localItems : [])].forEach((list) => {
		(list || []).forEach((entry) => {
			const normalized = normalizeDashboardActivityFeedEntry(entry);
			if (!normalized) return;
			combined.push(normalized);
		});
	});
	const seen = new Map();
	combined.forEach((entry) => {
		const key = `${String(entry.summary || '').trim()}::${String(entry.timestamp || '').trim()}`;
		if (!seen.has(key)) seen.set(key, entry);
	});
	return Array.from(seen.values()).sort((a, b) => Date.parse(String(b.timestamp || '')) - Date.parse(String(a.timestamp || ''))).slice(0, 12);
}

function buildDashboardActivityFeedEntriesFromLocalAudit() {
	const rows = [];
	try {
		const privRows = getPrivilegedActionAuditEntries();
		if (Array.isArray(privRows)) rows.push(...privRows);
	} catch (_e) { /* ignore */ }
	try {
		const addRows = getSalesAddAuditEntries();
		if (Array.isArray(addRows)) rows.push(...addRows);
	} catch (_e) { /* ignore */ }
	return rows;
}

function setSalesSyncWarning(message) {
	const text = String(message || '').trim();
	try {
		if (!text) localStorage.removeItem(SALES_SYNC_WARNING_KEY);
		else localStorage.setItem(SALES_SYNC_WARNING_KEY, text);
	} catch (_e) { /* ignore */ }
	try {
		document.dispatchEvent(new CustomEvent('ww-sales-sync-warning', { detail: { message: text } }));
	} catch (_e) { /* ignore */ }
}

function getSalesSyncWarning() {
	try { return String(localStorage.getItem(SALES_SYNC_WARNING_KEY) || '').trim(); } catch (_e) { return ''; }
}

function putAppDataKeyToServer(key, data, logResult = true) {
	const normalizedData = normalizeChronologicalDataForKey(key, data);
	const body = JSON.stringify({ data: normalizedData, __source: getSyncSourceMeta() });
	return fetch(API_BASE + '/api/app-data/' + encodeURIComponent(key), {
		method: 'PUT', credentials: 'include',
		headers: { 'Content-Type': 'application/json' },
		body,
	})
	.then(res => {
		if (!res.ok && /^ww_sales_\d{4}-\d{2}$/.test(String(key || '')) && res.status === 409) {
			res.clone().json().then((payload) => {
				const serverMessage = String(payload?.message || '').trim();
				setSalesSyncWarning(serverMessage || 'Sales sync rejected due to duplicate transaction key conflict.');
			}).catch(() => {
				setSalesSyncWarning('Sales sync rejected due to duplicate transaction key conflict.');
			});
		}
		if (logResult) {
			if (!res.ok) console.error('[Sync] FAILED to save', key, '— HTTP', res.status);
			else console.log('[Sync] Saved', key, '✓');
		}
		if (res.ok && /^ww_sales_\d{4}-\d{2}$/.test(String(key || ''))) setSalesSyncWarning('');
		if (res.ok) {
			window.__wwLastSyncError = null;
		} else {
			// Status is available immediately; the server's own message follows.
			const info = { key, status: res.status, code: '', message: '' };
			window.__wwLastSyncError = info;
			res.clone().json().catch(() => ({})).then((payload) => {
				info.code = (payload && payload.code) || '';
				info.message = (payload && payload.message) || '';
				if (logResult && res.status !== 409) reportSyncFailure(info);
			});
		}
		return res.ok;
	})
	.catch(err => {
		if (logResult) console.error('[Sync] Network error saving', key, err);
		const info = { key, status: 0, code: 'NETWORK_ERROR', message: String((err && err.message) || '') };
		window.__wwLastSyncError = info;
		if (logResult) reportSyncFailure(info);
		return false;
	});
}

/* ── Server persistence helpers ── */
function syncToServer(key, data) {
	const stamp = new Date().toISOString();
	if (key !== LAST_DATA_UPDATE_KEY) {
		setLastDataUpdateStamp(stamp);
		putAppDataKeyToServer(LAST_DATA_UPDATE_KEY, stamp, false);
	}
	return putAppDataKeyToServer(key, data, true).then((ok) => {
		if (ok) appendBusinessActivityFromSync(key, data);
		return ok;
	});
}

async function clearSalesBrowserCacheIfServerEmpty() {
	try {
		const res = await fetch(API_BASE + '/api/app-data/ww_sales_months', { credentials: 'include', cache: 'no-store' });
		if (!res.ok) return false;
		const json = await res.json();
		if (Array.isArray(json?.data) && json.data.length > 0) return false;
		// Do not erase browser-side history merely because the server list is empty.
		// The month payload keys are reconciled independently below.
		const hasRecoveredSalesHistory = recoverSalesMonthsFromStorage().length > 0;
		if (hasRecoveredSalesHistory) return false;
		const keysToRemove = [];
		for (let i = 0; i < localStorage.length; i += 1) {
			const key = localStorage.key(i);
			if (!key) continue;
			if (key === 'ww_sales_months' || key === 'ww_sales_data' || key === 'ww_last_data_update') {
				keysToRemove.push(key);
				continue;
			}
			if (key.startsWith('ww_sales_') || key.startsWith('ww_pending_sales_sync_') || key.startsWith('ww_pending_sales_sync_ts_') || key.startsWith('ww_sales_protected_') || key.startsWith('ww_sales_version_')) {
				keysToRemove.push(key);
			}
		}
		keysToRemove.forEach((key) => localStorage.removeItem(key));
		return keysToRemove.length > 0;
	} catch (_e) {
		return false;
	}
}

async function reloadSalesMonthsFromServerHard() {
	try {
		const monthsRes = await fetch(API_BASE + '/api/app-data/ww_sales_months', { credentials: 'include', cache: 'no-store' });
		if (!monthsRes.ok) return false;
		const monthsJson = await monthsRes.json();
		const serverMonths = Array.isArray(monthsJson?.data)
			? monthsJson.data.filter((m) => /^\d{4}-\d{2}$/.test(String(m)))
			: [];
		const localMonths = recoverSalesMonthsFromStorage();
		const mergedMonths = Array.from(new Set([...serverMonths, ...localMonths])).sort();
		const monthSet = new Set(mergedMonths);

		try { localStorage.setItem(MONTHS_KEY, JSON.stringify(mergedMonths)); } catch (_e) { /* ignore */ }
		syncToServer(MONTHS_KEY, mergedMonths);

		const keysToRemove = [];
		for (let i = 0; i < localStorage.length; i += 1) {
			const key = localStorage.key(i);
			if (!key) continue;
			const match = /^ww_sales_(\d{4}-\d{2})$/.exec(key);
			if (match && match[1] && !monthSet.has(match[1])) {
				keysToRemove.push(key);
				keysToRemove.push(getPendingSalesSyncKey(match[1]));
				keysToRemove.push(getPendingSalesSyncTsKey(match[1]));
				keysToRemove.push(getSalesProtectedKey(match[1]));
				keysToRemove.push(getSalesVersionKey(match[1]));
			}
		}
		keysToRemove.forEach((k) => {
			try { localStorage.removeItem(k); } catch (_e) { /* ignore */ }
		});

		for (const month of mergedMonths) {
			const key = monthStorageKey(month);
			try {
				const res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(key), { credentials: 'include', cache: 'no-store' });
				if (!res.ok) continue;
				const json = await res.json();
				if (json && json.data && typeof json.data === 'object') {
					const localPayload = getSalesMonthPayload(month);
					const hasPending = hasPendingSalesSyncForKey(key);
					if (hasPending) {
						const merged = mergeSalesMonthPayloads(localPayload, json.data, month);
						localStorage.setItem(key, JSON.stringify(merged));
						setProtectedSalesPayload(month, merged);
					} else {
						localStorage.setItem(key, JSON.stringify(json.data));
						setProtectedSalesPayload(month, json.data);
						clearPendingSalesSync(month);
					}
				}
			} catch (_e) { /* ignore */ }
		}

		return true;
	} catch (_e) {
		return false;
	}
}

function moveAppDataDeleteToTrash(module, recordData, restoreMeta) {
	if (!recordData || !restoreMeta) return Promise.resolve(false);
	appendPrivilegedActionAudit({
		action: 'delete',
		module: String(module || '').trim() || 'general',
		entity: String(restoreMeta?.arrayPath || restoreMeta?.kind || '').trim(),
		recordId: String(recordData?.id || recordData?.invoice_code || recordData?.order_code || '').trim(),
		summary: summarizeAuditRecord(recordData),
		details: `Deleted from ${String(restoreMeta?.key || '').trim() || String(module || '').trim()}`,
	});
	return fetch(API_BASE + '/api/trash/app-data-delete', {
		method: 'POST', credentials: 'include',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ module, recordData, restoreMeta }),
	})
	.then((res) => {
		if (!res.ok) console.warn('[Trash] Failed to archive deleted record for module:', module);
		return res.ok;
	})
	.catch((_e) => false);
}

/* ── Delete toast notification ── */
function showDeleteToast(message) {
	showToast(message, 'error', 'fa-trash-can');
}

/* ── Generalized toast notification ──
   type: 'success' | 'error' | 'info' | 'warning'
   Backs showDeleteToast (kept for the many existing call sites) and is the
   shared entry point for the new fetchWithRetry() failure/recovery toasts
   below, so every part of the app reports problems the same visible way
   instead of failing silently into the console. */
const TOAST_STYLES = {
	success: { bg: '#16a34a', icon: 'fa-circle-check' },
	error:   { bg: '#ef4444', icon: 'fa-trash-can' },
	warning: { bg: '#d97706', icon: 'fa-triangle-exclamation' },
	info:    { bg: '#0077b6', icon: 'fa-circle-info' },
};
function showToast(message, type, iconOverride, durationMs) {
	const style = TOAST_STYLES[type] || TOAST_STYLES.info;
	let container = document.getElementById('ww-toast-container');
	if (!container) {
		container = document.createElement('div');
		container.id = 'ww-toast-container';
		container.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:99999;display:flex;flex-direction:column;gap:8px;pointer-events:none;';
		document.body.appendChild(container);
	}
	const toast = document.createElement('div');
	toast.style.cssText = `background:${style.bg};color:#fff;padding:10px 18px;border-radius:8px;font-size:0.9rem;font-weight:500;box-shadow:0 4px 16px rgba(0,0,0,0.18);opacity:1;transition:opacity 0.4s;max-width:320px;pointer-events:none;display:flex;align-items:center;gap:8px;`;
	toast.innerHTML = `<i class="fa-solid ${iconOverride || style.icon}" style="flex-shrink:0"></i><span>${escapeHtml(String(message || ''))}</span>`;
	container.appendChild(toast);
	setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 420); }, Number(durationMs) || 3000);
}

/* ── Centralized fetch wrapper with retry ──
   Wraps fetch() with:
   - a request timeout (AbortController) so a hung request doesn't block
     the UI indefinitely
   - exponential backoff retry for transient failures: network errors,
     5xx responses, and the 503 DB_CONNECTING/DB_UNAVAILABLE codes the
     server's fast-fail guard now returns during a cold start
   - NO retry for 4xx (client/auth errors) — retrying those would just
     repeat the same failure and could duplicate a write
   Use this for any new fetch() call going forward; existing call sites
   can be migrated incrementally without needing a single big rewrite. */
async function fetchWithRetry(url, options = {}, retryConfig = {}) {
	const maxRetries = Number.isFinite(retryConfig.maxRetries) ? retryConfig.maxRetries : 2;
	const baseDelayMs = Number.isFinite(retryConfig.baseDelayMs) ? retryConfig.baseDelayMs : 600;
	const timeoutMs = Number.isFinite(retryConfig.timeoutMs) ? retryConfig.timeoutMs : 12000;
	const silent = !!retryConfig.silent;

	let lastError = null;

	for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
		const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
		const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

		try {
			const res = await fetch(url, {
				credentials: 'include',
				...options,
				signal: controller ? controller.signal : options.signal,
			});
			if (timeoutId) clearTimeout(timeoutId);

			const isRetryableStatus = res.status >= 500 || res.status === 503;
			if (isRetryableStatus && attempt < maxRetries) {
				lastError = new Error(`HTTP ${res.status}`);
				await sleep(baseDelayMs * Math.pow(2, attempt));
				continue;
			}
			if (attempt > 0 && res.ok && !silent) {
				showToast('Connection restored.', 'success');
			}
			return res;
		} catch (err) {
			if (timeoutId) clearTimeout(timeoutId);
			lastError = err;
			if (attempt < maxRetries) {
				await sleep(baseDelayMs * Math.pow(2, attempt));
				continue;
			}
		}
	}

	if (!silent) {
		showToast('Could not reach the server. Please check your connection and try again.', 'error', 'fa-wifi');
	}
	throw lastError || new Error('Request failed after retries');
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ── Role-aware, situation-specific error messages ──
   Supervisors and staff are told to contact the CEO when something is
   beyond what they can fix; CEO/Manager get the technical detail instead. */
function currentRoleForErrors() {
	try {
		return String(window.__wwUserRole || localStorage.getItem('ww_user_role') || '').trim().toLowerCase();
	} catch (_e) {
		return '';
	}
}

function isLimitedRole() {
	const role = currentRoleForErrors();
	return role === 'supervisor' || role === 'staff';
}

// info = { status, code, message }. status 0 means the server was never reached.
function friendlyErrorMessage(action, info) {
	const limited = isLimitedRole();
	const status = Number(info && info.status) || 0;
	const code = String((info && info.code) || '');
	const serverMsg = String((info && info.message) || '').trim();
	const what = action || 'complete that action';
	const contact = limited ? ' Please contact the CEO.' : '';
	const tech = limited ? '' : ` [${status ? 'HTTP ' + status : 'network'}${code ? ' ' + code : ''}]`;

	if (status === 0) {
		return `Could not reach the server to ${what}. Check your internet connection and try again. Your change was not saved.${tech}`;
	}
	if (status === 401) {
		return `Your session has expired. Please log in again, then try to ${what}.`;
	}
	if (status === 403) {
		return limited
			? `You do not have permission to ${what}. Please contact the CEO.`
			: `You do not have permission to ${what}.${tech}`;
	}
	if (status === 409) {
		return `This could not be saved because it conflicts with existing data${serverMsg ? ': ' + serverMsg : ''}.${contact}${tech}`;
	}
	if (status === 429) {
		return `Too many attempts in a short time. Please wait a minute, then try to ${what} again.${contact}`;
	}
	if (status === 503 || code === 'DB_CONNECTING' || code === 'DB_UNAVAILABLE') {
		return `The system is starting up or temporarily unavailable. Wait about 10 seconds and try to ${what} again.${limited ? ' If it keeps happening, please contact the CEO.' : ''}${tech}`;
	}
	if (status >= 500) {
		return `Something went wrong on the server while trying to ${what}. Please try again.${contact}${tech}`;
	}
	return `${serverMsg || `Could not ${what}.`}${contact}${tech}`;
}

// Shown when a background save fails. Throttled so a burst of failures
// produces one message, and skips internal bookkeeping keys.
function reportSyncFailure(info) {
	const key = String((info && info.key) || '');
	if (key === LAST_DATA_UPDATE_KEY || key === SALES_ADD_AUDIT_KEY || key === PRIVILEGED_ACTION_AUDIT_KEY) return;
	const now = Date.now();
	if (now - Number(window.__wwLastSyncToastMs || 0) < 8000) return;
	window.__wwLastSyncToastMs = now;
	showToast(friendlyErrorMessage('save your changes', info), 'error', 'fa-circle-exclamation', 8000);
}

/* ── Form double-submission guard ──
   Wraps a submit handler so a second click/tap while the first request is
   still in flight is ignored outright, and disables the submit button for
   the duration so the person gets visual feedback instead of wondering
   whether their tap registered. Usage:
     form.addEventListener('submit', guardSubmit(async (event) => { ... }));
*/
function guardSubmit(handler, busyLabel) {
	let inFlight = false;
	return async function guardedSubmitHandler(event) {
		if (inFlight) {
			if (event && typeof event.preventDefault === 'function') event.preventDefault();
			return;
		}
		inFlight = true;
		const form = event && event.target && event.target.closest ? event.target.closest('form') : null;
		const submitBtn = form ? form.querySelector('button[type="submit"], input[type="submit"]') : null;
		const originalText = submitBtn && submitBtn.tagName === 'BUTTON' ? submitBtn.textContent : '';
		if (submitBtn) {
			submitBtn.disabled = true;
			if (originalText) submitBtn.textContent = busyLabel || 'Please wait…';
		}
		try {
			await handler(event);
		} finally {
			inFlight = false;
			if (submitBtn) {
				submitBtn.disabled = false;
				if (originalText) submitBtn.textContent = originalText;
			}
		}
	};
}

/* Safety net for EVERY form: a second submit of the same form within 0.7s is ignored, so a
   double-click or double-tap can never save the same entry twice. */
document.addEventListener('submit', (event) => {
	const form = event.target;
	if (!form || form.tagName !== 'FORM') return;
	const now = Date.now();
	if (form.__wwLastSubmitMs && now - form.__wwLastSubmitMs < 700) {
		event.preventDefault();
		event.stopImmediatePropagation();
		return;
	}
	form.__wwLastSubmitMs = now;
}, true);

/* Plain-English reason for a failed sign-in / password request (never just "error"). */
function authErrorMessage(status, serverMsg) {
	const msg = String(serverMsg || '').trim();
	if (!status) return 'Cannot reach the server. Check your internet connection and try again. Nothing was sent.';
	if (status === 429) return msg || 'Too many attempts in a short time. Please wait a few minutes, then try again.';
	if (status === 503) return 'The system is starting up or temporarily unavailable. Wait about 10 seconds, then try again.';
	if (status >= 500) return `The server ran into a problem (error ${status}). Please try again in a moment. If it keeps happening, contact the CEO.`;
	if (status === 401) return msg || 'The email or password is not correct.';
	if (status === 403) return msg || 'This account is not allowed to do that.';
	if (status === 404) return msg || 'No matching account was found.';
	if (status === 409) return msg || 'This clashes with an existing record, for example an account with the same email.';
	if (status === 400 || status === 422) return msg || 'Some of the details are missing or not valid. Please check them and try again.';
	return msg || `Something unexpected happened (error ${status}). Please try again.`;
}

/* ── Seed flag helpers (synced to server so flags persist across devices) ── */
function _getSeedFlags() {
	try { return JSON.parse(localStorage.getItem('ww_seed_flags') || '{}'); } catch (_e) { return {}; }
}
function getSeedFlag(name) { return !!_getSeedFlags()[name]; }
function setSeedFlag(name) {
	const flags = _getSeedFlags();
	if (flags[name]) return;
	flags[name] = 1;
	localStorage.setItem('ww_seed_flags', JSON.stringify(flags));
	syncToServer('ww_seed_flags', flags);
}

async function loadFromServer(key) {
	try {
		const res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(key), { credentials: 'include', cache: 'no-store' });
		if (res.ok) {
			const json = await res.json();
			if (json.data !== null && json.data !== undefined) {
				const incomingData = normalizeChronologicalDataForKey(key, json.data);
				const salesMonth = getSalesMonthFromStorageKey(key);
				if (salesMonth) {
					const hasPending = hasPendingSalesSyncForKey(key);
					if (hasPending) {
						const pendingPayload = getPendingSalesSyncPayload(salesMonth) || getSalesMonthPayload(salesMonth);
						const mergedPending = mergeSalesMonthPayloads(pendingPayload, incomingData, salesMonth);
						localStorage.setItem(key, JSON.stringify(mergedPending));
						setProtectedSalesPayload(salesMonth, mergedPending);
						if (areSalesPayloadsEquivalent(mergedPending, incomingData)) clearPendingSalesSync(salesMonth);
						else queuePendingSalesSync(salesMonth, mergedPending);
						return mergedPending;
					}
					if (SALES_SERVER_AUTHORITATIVE_MODE) {
						localStorage.setItem(key, JSON.stringify(incomingData));
						setProtectedSalesPayload(salesMonth, incomingData);
						clearPendingSalesSync(salesMonth);
						return incomingData;
					}
					if (isCanonicalExcelMarchMonth(salesMonth)) {
						localStorage.setItem(key, JSON.stringify(incomingData));
						setProtectedSalesPayload(salesMonth, incomingData);
						clearPendingSalesSync(salesMonth);
						return incomingData;
					}
					if (!hasPending) {
						localStorage.setItem(key, JSON.stringify(incomingData));
						setProtectedSalesPayload(salesMonth, incomingData);
						clearPendingSalesSync(salesMonth);
						return incomingData;
					}
					const localPayload = getSalesMonthPayload(salesMonth);
					const merged = mergeSalesMonthPayloads(localPayload, incomingData, salesMonth);
					localStorage.setItem(key, JSON.stringify(merged));
					if (areSalesPayloadsEquivalent(merged, incomingData)) clearPendingSalesSync(salesMonth);
					else queuePendingSalesSync(salesMonth, merged);
					return merged;
				}
				localStorage.setItem(key, JSON.stringify(incomingData));
				return incomingData;
			}
		}
	} catch (_e) { /* fall back to localStorage */ }
	return null;
}

// Force-loads from server, bypassing the pending-sync guard. Used during
// cross-device poll so a device that has pending local changes still picks
// up additions made by other devices.
async function loadFromServerForceFresh(key) {
	try {
		const res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(key), { credentials: 'include', cache: 'no-store' });
		if (res.ok) {
			const json = await res.json();
			if (json.data !== null && json.data !== undefined) {
				const incomingData = normalizeChronologicalDataForKey(key, json.data);
				const salesMonth = getSalesMonthFromStorageKey(key);
				if (salesMonth) {
					const hasPending = hasPendingSalesSyncForKey(key);
					if (hasPending) {
						const pendingPayload = getPendingSalesSyncPayload(salesMonth) || getSalesMonthPayload(salesMonth);
						const mergedPending = mergeSalesMonthPayloads(pendingPayload, incomingData, salesMonth);
						localStorage.setItem(key, JSON.stringify(mergedPending));
						setProtectedSalesPayload(salesMonth, mergedPending);
						if (areSalesPayloadsEquivalent(mergedPending, incomingData)) clearPendingSalesSync(salesMonth);
						else queuePendingSalesSync(salesMonth, mergedPending);
						return mergedPending;
					}
					// Server-authoritative month refresh to eliminate split-brain local state.
					localStorage.setItem(key, JSON.stringify(incomingData));
					setProtectedSalesPayload(salesMonth, incomingData);
					clearPendingSalesSync(salesMonth);
					return incomingData;
				}
				localStorage.setItem(key, JSON.stringify(incomingData));
				return incomingData;
			}
		}
	} catch (_e) { /* fall back to localStorage */ }
	return null;
}

// Merges server invoice/order records into the current in-memory salesModuleData.
// Only ADDS records that are absent locally (other device's new entries).
// Does NOT resurrect locally-deleted records.
// Returns true if anything was added.
function mergeServerSalesIntoMemory(serverData, targetMonth) {
	const month = String(targetMonth || currentSalesMonth || '');
	if (!/^\d{4}-\d{2}$/.test(month)) return false;
	if (month !== currentSalesMonth) return false;
	if (isCanonicalExcelMarchMonth(month)) {
		if (!serverData || typeof serverData !== 'object') return false;
		salesModuleData.invoices = Array.isArray(serverData.invoices) ? [...serverData.invoices] : [];
		salesModuleData.salesOrders = Array.isArray(serverData.salesOrders) ? [...serverData.salesOrders] : [];
		return true;
	}
	const resolveInvoiceLinkFromOrder = (ord) => {
		if (!ord) return '';
		const source = String(ord.sourceInvoiceId || '').trim();
		if (source) return source;
		const m = String(ord.id || '').match(/^SO-(\d{4})(?:-(\d{2}))?-(\d{3})$/);
		if (!m) return '';
		return m[2] ? `INV-${m[1]}-${m[2]}-${m[3]}` : `INV-${m[1]}-${m[3]}`;
	};
	const protectedPayload = getProtectedSalesPayload(month);
	if (protectedPayload) {
		const protectedVersion = sanitizeSalesPayloadVersion(protectedPayload);
		const serverVersion = sanitizeSalesPayloadVersion(serverData);
		if (protectedVersion >= serverVersion) {
			salesModuleData.invoices = Array.isArray(protectedPayload.invoices) ? [...protectedPayload.invoices] : [];
			salesModuleData.salesOrders = Array.isArray(protectedPayload.salesOrders) ? [...protectedPayload.salesOrders] : [];
			// Keep local protected base, but still ingest any new server records by ID.
		}
	}
	if (!serverData || typeof serverData !== 'object') return false;
	const enforceDateFilter = shouldEnforceMonthDateFilter(month);
	const serverInvoicesRaw = Array.isArray(serverData.invoices) ? serverData.invoices : [];
	const serverOrdersRaw = Array.isArray(serverData.salesOrders) ? serverData.salesOrders : [];
	const serverInvoices = serverInvoicesRaw.filter((inv) => {
		if (!inv || !inv.id) return false;
		if (!enforceDateFilter) return true;
		const m = getInvoiceMonth(inv);
		return !m || m === month;
	});
	const serverInvoiceIds = new Set(serverInvoices.map((inv) => String(inv.id)).filter(Boolean));
	const serverOrders = serverOrdersRaw.filter((ord) => {
		if (!ord || !ord.id) return false;
		const sourceInvoiceId = resolveInvoiceLinkFromOrder(ord);
		if (sourceInvoiceId && serverInvoiceIds.has(String(sourceInvoiceId))) {
			ord.sourceInvoiceId = sourceInvoiceId;
			return true;
		}
		if (!enforceDateFilter) return true;
		const ordMonth = getInvoiceMonth(ord);
		return !ordMonth || ordMonth === month;
	});
	const monthPayload = getSalesMonthPayload(month);
	const deletedInv = new Set(normalizeIdArray([...(monthPayload.deletedInvoiceIds || []), ...normalizeIdArray(serverData.deletedInvoiceIds)]));
	const deletedOrd = new Set(normalizeIdArray([...(monthPayload.deletedOrderIds || []), ...normalizeIdArray(serverData.deletedOrderIds)]));
	const hasLocalPending = hasPendingSalesSyncForKey(monthStorageKey(month));

	// When there are no unsynced local changes, mirror server state so cross-device edits
	// (same IDs with changed fields) appear automatically without manual refresh.
	if (!hasLocalPending) {
		const nextInvoices = serverInvoices.filter((inv) => inv && inv.id && !deletedInv.has(String(inv.id)));
		const activeInvoiceIds = new Set(nextInvoices.map((inv) => String(inv.id)).filter(Boolean));
		const nextOrders = serverOrders
			.filter((ord) => {
				if (!ord || !ord.id) return false;
				if (deletedOrd.has(String(ord.id))) return false;
				const sourceInvoiceId = resolveInvoiceLinkFromOrder(ord);
				if (!sourceInvoiceId || deletedInv.has(String(sourceInvoiceId))) return false;
				if (!activeInvoiceIds.has(String(sourceInvoiceId))) return false;
				ord.sourceInvoiceId = sourceInvoiceId;
				return true;
			});
		const changed =
			JSON.stringify(salesModuleData.invoices) !== JSON.stringify(nextInvoices)
			|| JSON.stringify(salesModuleData.salesOrders) !== JSON.stringify(nextOrders);
		salesModuleData.invoices = nextInvoices;
		salesModuleData.salesOrders = nextOrders;
		return changed;
	}

	const localInvIds = new Set(salesModuleData.invoices.map((inv) => String(inv.id)));
	const localOrdIds = new Set(salesModuleData.salesOrders.map((ord) => String(ord.id)));
	const localInvTxnKeys = new Set(salesModuleData.invoices.map((inv) => getInvoiceTxnKey(inv)).filter(Boolean));
	const localOrdTxnKeys = new Set(salesModuleData.salesOrders.map((ord) => getOrderTxnKey(ord)).filter(Boolean));
	const localInvIndexById = new Map(salesModuleData.invoices.map((inv, idx) => [String(inv.id), idx]));
	const localOrdIndexById = new Map(salesModuleData.salesOrders.map((ord, idx) => [String(ord.id), idx]));
	let changed = false;
	serverInvoices.forEach((inv) => {
		if (!inv || !inv.id) return;
		const invId = String(inv.id);
		if (deletedInv.has(invId)) return;
		const existingIdx = localInvIndexById.get(invId);
		if (existingIdx !== undefined) {
			const existing = salesModuleData.invoices[existingIdx];
			const winner = pickNewerRecord(existing, inv);
			if (winner !== existing) {
				salesModuleData.invoices[existingIdx] = winner;
				changed = true;
			}
			return;
		}
		const txn = getInvoiceTxnKey(inv);
		if (!localInvIds.has(invId) && !(txn && localInvTxnKeys.has(txn))) {
			salesModuleData.invoices.push(inv);
			localInvIds.add(invId);
			localInvIndexById.set(invId, salesModuleData.invoices.length - 1);
			if (txn) localInvTxnKeys.add(txn);
			changed = true;
		}
	});
	const activeInvoiceIds = new Set(salesModuleData.invoices.map((inv) => String(inv.id)).filter(Boolean));
	serverOrders.forEach((ord) => {
		if (!ord || !ord.id) return;
		const ordId = String(ord.id);
		if (deletedOrd.has(ordId)) return;
		const sourceInvoiceId = resolveInvoiceLinkFromOrder(ord);
		if (!sourceInvoiceId || deletedInv.has(String(sourceInvoiceId))) return;
		if (!activeInvoiceIds.has(String(sourceInvoiceId))) return;
		ord.sourceInvoiceId = sourceInvoiceId;
		const existingIdx = localOrdIndexById.get(ordId);
		if (existingIdx !== undefined) {
			const existing = salesModuleData.salesOrders[existingIdx];
			const winner = pickNewerRecord(existing, ord);
			if (winner !== existing) {
				salesModuleData.salesOrders[existingIdx] = winner;
				changed = true;
			}
			return;
		}
		const txn = getOrderTxnKey(ord);
		if (!localOrdIds.has(ordId) && !(txn && localOrdTxnKeys.has(txn))) {
			salesModuleData.salesOrders.push(ord);
			localOrdIds.add(ordId);
			localOrdIndexById.set(ordId, salesModuleData.salesOrders.length - 1);
			if (txn) localOrdTxnKeys.add(txn);
			changed = true;
		}
	});
	if (changed) {
		salesModuleData.salesOrders = salesModuleData.salesOrders.filter((ord) => {
			const sourceInvoiceId = resolveInvoiceLinkFromOrder(ord);
			if (!sourceInvoiceId || deletedInv.has(String(sourceInvoiceId))) return false;
			return activeInvoiceIds.has(String(sourceInvoiceId));
		});
	}
	return changed;
}

function applySalesMonthPayloadToUi(month, payload) {
	if (!month || month !== currentSalesMonth) return false;
	if (!payload || typeof payload !== 'object') return false;
	const invoices = Array.isArray(payload.invoices) ? payload.invoices : [];
	const orders = Array.isArray(payload.salesOrders) ? payload.salesOrders : [];
	salesModuleData.invoices = [...invoices];
	salesModuleData.salesOrders = [...orders];
	loadMonthData(month);
	renderSalesPage();
	return true;
}

async function loadBulkFromServer(keys) {
	try {
		const res = await fetch(API_BASE + '/api/app-data-bulk?keys=' + keys.map(encodeURIComponent).join(','), { credentials: 'include', cache: 'no-store' });
		if (res.ok) {
			const json = await res.json();
			if (json.items) {
				for (const [k, v] of Object.entries(json.items)) {
					if (v === null || v === undefined) continue;
					const normalizedIncoming = normalizeChronologicalDataForKey(k, v);
					// Equipment has a dedicated collection endpoint.
					// Ignore key/value payload for ww_equipment to avoid stale overwrite.
					if (k === 'ww_equipment') continue;
					// For sales month keys, merge server+local by ID to avoid losing local entries.
					const salesMonth = getSalesMonthFromStorageKey(k);
					if (salesMonth) {
						if (SALES_SERVER_AUTHORITATIVE_MODE) {
							if (hasPendingSalesSyncForKey(k)) {
								// Unsent local edits exist — merge instead of blindly overwriting.
								// Mirrors the hasPending branch in reloadSalesMonthsFromServerHard.
								try {
									const localRaw = localStorage.getItem(k);
									const localData = localRaw ? JSON.parse(localRaw) : {};
									const merged = mergeSalesMonthPayloads(localData, normalizedIncoming, salesMonth);
									localStorage.setItem(k, JSON.stringify(merged));
									setProtectedSalesPayload(salesMonth, merged);
									queuePendingSalesSync(salesMonth, merged);
								} catch (_mergeErr) { /* keep local data on merge failure */ }
							} else {
								localStorage.setItem(k, JSON.stringify(normalizedIncoming));
								setProtectedSalesPayload(salesMonth, normalizedIncoming);
								clearPendingSalesSync(salesMonth);
							}
							continue;
						}
						if (isCanonicalExcelMarchMonth(salesMonth)) {
							localStorage.setItem(k, JSON.stringify(normalizedIncoming));
							setProtectedSalesPayload(salesMonth, normalizedIncoming);
							clearPendingSalesSync(salesMonth);
							continue;
						}
						const existing = getSalesMonthPayload(salesMonth);
						const merged = mergeSalesMonthPayloads(existing, normalizedIncoming, salesMonth);
						localStorage.setItem(k, JSON.stringify(merged));
						if (areSalesPayloadsEquivalent(merged, normalizedIncoming)) {
							clearPendingSalesSync(salesMonth);
						} else {
							queuePendingSalesSync(salesMonth, merged);
						}
						continue;
					}
					if (hasPendingSalesSyncForKey(k)) continue;
					localStorage.setItem(k, JSON.stringify(normalizedIncoming));
				}
				return json.items;
			}
		}
	} catch (_e) { /* fall back to localStorage */ }
	return {};
}

function emitStorageKeyChange(key) {
	if (!key) return;
	try {
		const evt = new StorageEvent('storage', {
			key,
			newValue: localStorage.getItem(key),
			storageArea: localStorage,
			url: window.location.href,
		});
		window.dispatchEvent(evt);
		return;
	} catch (_e) {
		const evt = new Event('storage');
		try { Object.defineProperty(evt, 'key', { value: key }); } catch (_e2) { evt.key = key; }
		window.dispatchEvent(evt);
	}
}

function broadcastRemoteSyncRefresh() {
	const channels = [
		{ name: 'ww_sales_sync', payload: { type: 'sales_updated' } },
		{ name: 'ww_purchase_sync', payload: { type: 'purchase_updated' } },
		{ name: 'ww_accounting_sync', payload: { type: 'accounting_updated' } },
		{ name: 'ww_raw_materials_sync', payload: { type: 'inventory_updated' } },
		{ name: 'ww_finished_products_sync', payload: { type: 'inventory_updated' } },
		{ name: 'ww_equipment_sync', payload: { type: 'equipment_updated' } },
	];
	channels.forEach((entry) => {
		try {
			const bc = new BroadcastChannel(entry.name);
			bc.postMessage(entry.payload);
			bc.close();
		} catch (_e) { /* ignore */ }
	});
}

// Pull factory equipment straight from its dedicated collection endpoint and
// treat the server as authoritative. Used by the live-sync (SSE) refresh so a
// status change on one device updates every other device's dashboard.
async function refreshEquipmentFromServerAuthoritative() {
	try {
		const res = await fetch(API_BASE + '/api/factory-equipment', { credentials: 'include', cache: 'no-store' });
		if (res.ok) {
			const rows = await res.json();
			if (Array.isArray(rows)) {
				localStorage.setItem('ww_equipment', JSON.stringify(rows));
				return rows;
			}
		}
	} catch (_e) { /* keep existing localStorage on failure */ }
	return null;
}

async function syncEquipmentAcrossDevices() {
	const rows = await refreshEquipmentFromServerAuthoritative();
	try {
		emitStorageKeyChange('ww_equipment');
		broadcastRemoteSyncRefresh();
	} catch (_e) { /* ignore */ }
	return Array.isArray(rows) ? rows : null;
}

async function pullRemoteDataAndRefreshUi() {
	await loadFromServer('ww_seed_flags');
	await loadFromServer('ww_sales_months');
	const salesMonths = getSalesMonths();
	const salesKeys = salesMonths.map((m) => 'ww_sales_' + m);
	const baseKeys = [
		'ww_raw_materials', 'ww_finished_products', 'ww_production_batches',
		'ww_daily_production', 'ww_purchase_data_v2', 'ww_accounting_data_v2',
		'ww_cost_centre_budgets', 'ww_bom_data', 'ww_equipment', 'ww_market_yearly_values',
		LAST_DATA_UPDATE_KEY, SALES_ADD_AUDIT_KEY, PRIVILEGED_ACTION_AUDIT_KEY,
	];
	const keysToRefresh = [...baseKeys, ...salesKeys];
	await loadBulkFromServer(keysToRefresh);
	// Equipment lives in its own collection, not the key/value store, so refresh
	// it from the dedicated endpoint before emitting the ww_equipment change.
	await refreshEquipmentFromServerAuthoritative();
	keysToRefresh.forEach((key) => emitStorageKeyChange(key));
	broadcastRemoteSyncRefresh();
	// Single choke point for "when did we last actually pull fresh data from the
	// server" — used by the realtime poller's self-gating and by the connection
	// status banner (src/conn-status.js) to report real sync health instead of
	// raw transport state, which is misleading on serverless hosting (see the
	// comment above connectSse()/the poller below for why).
	window.__wwLastSyncMs = Date.now();
}

function formatCurrency(value) {
	return `GH₵${Number(value || 0).toLocaleString(undefined, {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

function formatNumber(value) {
	return Number(value || 0).toLocaleString();
}

function formatDateDisplay(dateStr) {
	if (!dateStr) return '—';
	const d = new Date(dateStr + 'T00:00:00');
	if (isNaN(d)) return dateStr;
	return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
}

function parseDateLikeToMs(value) {
	const text = String(value || '').trim();
	if (!text) return Number.NaN;

	if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
		const [year, month, day] = text.split('-').map(Number);
		const dt = new Date(year, month - 1, day);
		return Number.isFinite(dt.getTime()) ? dt.getTime() : Number.NaN;
	}

	const slash = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
	if (slash) {
		const first = Number(slash[1]);
		const second = Number(slash[2]);
		const year = Number(slash[3]);
		let day = first;
		let month = second;
		if (first <= 12 && second > 12) {
			month = first;
			day = second;
		}
		const dt = new Date(year, month - 1, day);
		return Number.isFinite(dt.getTime()) ? dt.getTime() : Number.NaN;
	}

	const fallback = Date.parse(text);
	return Number.isFinite(fallback) ? fallback : Number.NaN;
}

function compareDateLikeValues(a, b) {
	const ams = parseDateLikeToMs(a);
	const bms = parseDateLikeToMs(b);
	const aOk = Number.isFinite(ams);
	const bOk = Number.isFinite(bms);
	if (aOk && bOk && ams !== bms) return ams - bms;
	if (aOk !== bOk) return aOk ? -1 : 1;
	return String(a || '').localeCompare(String(b || ''));
}

function sortRowsChronologically(rows, dateFields) {
	if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? [...rows] : [];
	const fields = Array.isArray(dateFields) && dateFields.length
		? dateFields
		: ['date', 'orderDate', 'uploadDate', 'createdAt', 'updatedAt'];
	const withMeta = rows.map((row, index) => {
		let ms = Number.NaN;
		for (const field of fields) {
			ms = parseDateLikeToMs(row && row[field]);
			if (Number.isFinite(ms)) break;
		}
		return { row, index, ms };
	});
	withMeta.sort((a, b) => {
		const aOk = Number.isFinite(a.ms);
		const bOk = Number.isFinite(b.ms);
		if (aOk && bOk && a.ms !== b.ms) return a.ms - b.ms;
		if (aOk !== bOk) return aOk ? -1 : 1;
		return a.index - b.index;
	});
	return withMeta.map((entry) => entry.row);
}

function normalizeChronologicalDataForKey(key, data) {
	const month = getSalesMonthFromStorageKey(key);
	if (month) {
		const payload = data && typeof data === 'object' ? { ...data } : {};
		payload.invoices = sortRowsChronologically(payload.invoices, ['date', 'orderDate', 'createdAt']);
		payload.salesOrders = sortRowsChronologically(payload.salesOrders, ['orderDate', 'date', 'createdAt']);
		return payload;
	}

	if (key === 'ww_purchase_data_v2') {
		const payload = data && typeof data === 'object' ? { ...data } : {};
		payload.purchaseOrders = sortRowsChronologically(payload.purchaseOrders, ['date', 'orderDate', 'createdAt']);
		return payload;
	}

	if (key === 'ww_accounting_data_v2') {
		const payload = data && typeof data === 'object' ? { ...data } : {};
		payload.ledger = sortRowsChronologically(payload.ledger, ['date', 'createdAt']);
		payload.cashbook = sortRowsChronologically(payload.cashbook, ['date', 'createdAt']);
		payload.summary = sortRowsChronologically(payload.summary, ['date', 'createdAt']);
		payload.salaries = sortRowsChronologically(payload.salaries, ['date', 'createdAt']);
		payload.assets = sortRowsChronologically(payload.assets, ['date', 'createdAt']);
		return payload;
	}

	if (key === 'ww_production_batches') {
		return sortRowsChronologically(data, ['date', 'createdAt']);
	}

	if (key === 'ww_tax_records') {
		return sortRowsChronologically(data, ['date', 'dueDate', 'createdAt']);
	}

	if (key === 'ww_record_vault') {
		const payload = data && typeof data === 'object' ? { ...data } : {};
		payload.companyDocuments = sortRowsChronologically(payload.companyDocuments, ['uploadDate', 'date', 'createdAt']);
		payload.receipts = sortRowsChronologically(payload.receipts, ['date', 'uploadDate', 'createdAt']);
		return payload;
	}

	if (/^ww_inventory_\d{4}-\d{2}$/.test(String(key || ''))) {
		const payload = data && typeof data === 'object' ? { ...data } : {};
		payload.finishedProducts = sortRowsChronologically(payload.finishedProducts, ['date', 'addedDate', 'createdAt']);
		payload.rawMaterials = sortRowsChronologically(payload.rawMaterials, ['restocked', 'date', 'createdAt']);
		payload.equipment = sortRowsChronologically(payload.equipment, ['nextMaintenance', 'lastMaintenance', 'createdAt']);
		payload.customers = sortRowsChronologically(payload.customers, ['lastOrder', 'createdAt']);
		return payload;
	}

	return data;
}

function normalizeChronologicalOrderAcrossAppDataStorage() {
	try {
		for (let i = 0; i < localStorage.length; i += 1) {
			const key = localStorage.key(i);
			if (!key) continue;
			if (
				key !== 'ww_purchase_data_v2'
				&& key !== 'ww_accounting_data_v2'
				&& key !== 'ww_production_batches'
				&& key !== 'ww_record_vault'
				&& key !== 'ww_tax_records'
				&& !/^ww_inventory_\d{4}-\d{2}$/.test(key)
				&& !/^ww_sales_\d{4}-\d{2}$/.test(key)
			) {
				continue;
			}
			const raw = localStorage.getItem(key);
			if (!raw) continue;
			let parsed;
			try {
				parsed = JSON.parse(raw);
			} catch (_e) {
				continue;
			}
			const normalized = normalizeChronologicalDataForKey(key, parsed);
			const normalizedRaw = JSON.stringify(normalized);
			if (normalizedRaw !== raw) localStorage.setItem(key, normalizedRaw);
		}
	} catch (_e) { /* ignore */ }
}

function statusPillClass(status) {
	const v = String(status || '').toLowerCase();
	if (['paid', 'delivered', 'operational', 'active', 'ready for sale', 'adequate', 'confirmed', 'received'].includes(v)) {
		return 'status-green';
	}
	if (v === 'pending_approval') {
		return 'status-orange';
	}
	if (['pending', 'processing', 'shipped', 'in production', 'low', 'needs_repair', 'needs repair', 'watch'].includes(v)) {
		return 'status-yellow';
	}
	if (['overdue', 'faulty', 'critical', 'faulty_needs_repair', 'inactive', 'delayed'].includes(v)) {
		return 'status-red';
	}
	return 'status-blue';
}

function statusDotClass(status) {
	const v = String(status || '').toLowerCase();
	if (['operational', 'active', 'good'].includes(v)) {
		return 'dot-green';
	}
	if (['needs_repair', 'needs repair', 'watch'].includes(v)) {
		return 'dot-yellow';
	}
	if (['faulty', 'faulty_needs_repair', 'inactive'].includes(v)) {
		return 'dot-red';
	}
	return 'dot-blue';
}

function switchTab(scope, tabName) {
	const allPanels = document.querySelectorAll(`[id^="${scope}-tab-"]`);
	const allButtons = document.querySelectorAll(`button[onclick*="switchTab('${scope}'"]`);

	allPanels.forEach((panel) => panel.classList.remove('tab-active'));
	allButtons.forEach((btn) => btn.classList.remove('tab-active'));

	const nextPanel = document.getElementById(`${scope}-tab-${tabName}`);
	if (nextPanel) {
		nextPanel.classList.add('tab-active');
	}

	allButtons.forEach((btn) => {
		if (btn.getAttribute('data-tab') === tabName) {
			btn.classList.add('tab-active');
		}
	});
}

window.switchTab = switchTab;

function renderProgressBars(container, rows) {
	if (!container) {
		return;
	}
	container.innerHTML = rows.map((row) => {
		return `
			<div class="progress-row">
				<div class="progress-label">${row.label}</div>
				<div class="progress-track"><div class="progress-fill ${row.color || ''}" style="width:${row.value}%"></div></div>
				<div class="progress-val">${row.value}%</div>
			</div>
		`;
	}).join('');
}

function renderVerticalBars(container, rows, config) {
	if (!container) {
		return;
	}

	const maxValue = Math.max(...rows.map((r) => r.value), 1);
	container.innerHTML = `
		<div style="display:flex;align-items:flex-end;gap:10px;height:180px;padding-top:8px;position:relative;">
			${rows.map((r) => {
				const height = Math.max(12, Math.round((r.value / maxValue) * 100));
				const displayVal = config.valueFormatter ? config.valueFormatter(r.value) : r.value;
				return `
					<div class="vbar-col" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:6px;position:relative;cursor:pointer;" data-tooltip="${r.label}: ${displayVal}">
						<div class="vbar-value" style="font-size:11px;color:#64748b;opacity:0;transition:opacity .2s;">${displayVal}</div>
						<div class="vbar-bar" style="width:100%;height:${height}%;max-height:140px;background:${config.color || 'linear-gradient(180deg,#38bdf8,#0077b6)'};border-radius:8px 8px 3px 3px;transition:filter .2s,transform .2s;"></div>
						<div style="font-size:11px;color:#334155;font-weight:600;">${r.label}</div>
					</div>
				`;
			}).join('')}
		</div>
	`;
}

function renderDualBars(container, rows) {
	if (!container) {
		return;
	}
	const maxValue = Math.max(...rows.flatMap((r) => [r.revenue, r.cost]), 1);
	container.innerHTML = rows.map((row) => {
		const revPct = (row.revenue / maxValue) * 100;
		const costPct = (row.cost / maxValue) * 100;
		return `
			<div class="dbar-row" style="margin-bottom:10px;cursor:pointer;padding:6px 8px;border-radius:8px;transition:background .2s;">
				<div style="display:flex;justify-content:space-between;font-size:12px;color:#334155;margin-bottom:5px;"><strong>${row.month}</strong><span class="dbar-detail" style="opacity:0.4;transition:opacity .2s;">${formatCurrency(row.revenue)} / ${formatCurrency(row.cost)}</span></div>
				<div style="display:grid;gap:4px;">
					<div style="height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;"><div class="dbar-fill" style="height:100%;width:${revPct}%;background:linear-gradient(90deg,#16a34a,#22c55e);border-radius:999px;transition:transform .2s;"></div></div>
					<div style="height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;"><div class="dbar-fill" style="height:100%;width:${costPct}%;background:linear-gradient(90deg,#d97706,#f59e0b);border-radius:999px;transition:transform .2s;"></div></div>
				</div>
			</div>
		`;
	}).join('');
}

function renderDashboardCharts(revenueData, dailySales) {
	if (typeof Chart === 'undefined') {
		// Fallback to existing lightweight renderers if Chart.js is unavailable.
		renderDualBars(document.getElementById('chart-rev-cost'), revenueData);
		renderVerticalBars(document.getElementById('chart-daily-sales'), dailySales, {
			color: 'linear-gradient(180deg,#60a5fa,#0077b6)',
			valueFormatter: (v) => formatNumber(v),
		});
		return;
	}

	const revContainer = document.getElementById('chart-rev-cost');
	const salesContainer = document.getElementById('chart-daily-sales');
	if (!revContainer || !salesContainer) {
		return;
	}

	revContainer.innerHTML = '<canvas id="rev-cost-canvas" aria-label="Revenue and Cost trend chart"></canvas>';
	salesContainer.innerHTML = '<canvas id="daily-sales-canvas" aria-label="Daily sales bar chart"></canvas>';

	const revCtx = document.getElementById('rev-cost-canvas');
	const salesCtx = document.getElementById('daily-sales-canvas');
	if (!revCtx || !salesCtx) {
		return;
	}

	if (window.__dashRevCostChart) {
		window.__dashRevCostChart.destroy();
	}
	if (window.__dashDailySalesChart) {
		window.__dashDailySalesChart.destroy();
	}

	window.__dashRevCostChart = new Chart(revCtx, {
		type: 'bar',
		data: {
			labels: revenueData.map((d) => d.month),
			datasets: [
				{
					label: 'Revenue',
					data: revenueData.map((d) => d.revenue),
					borderColor: '#16a34a',
					backgroundColor: 'rgba(22,163,74,0.7)',
					borderWidth: 1,
					minBarLength: 3,
					borderRadius: 6,
				},
				{
					label: 'Costs',
					data: revenueData.map((d) => d.cost),
					borderColor: '#f59e0b',
					backgroundColor: 'rgba(245,158,11,0.7)',
					borderWidth: 1,
					minBarLength: 3,
					borderRadius: 6,
				},
			],
		},
		options: {
			responsive: true,
			maintainAspectRatio: false,
			plugins: {
				legend: { display: false },
				tooltip: {
					callbacks: {
						label: (ctx) => `${ctx.dataset.label}: ${formatCurrency(ctx.parsed.y)}`,
					},
				},
			},
			scales: {
				y: {
					beginAtZero: true,
					ticks: {
						callback: (value) => formatCurrency(value),
					},
				},
			},
		},
	});

	window.__dashDailySalesChart = new Chart(salesCtx, {
		type: 'bar',
		data: {
			labels: dailySales.map((d) => d.label),
			datasets: [
				{
					label: 'Daily Sales (Units)',
					data: dailySales.map((d) => d.value),
					backgroundColor: 'rgba(37,99,235,0.75)',
					borderColor: '#1d4ed8',
					borderWidth: 1,
					minBarLength: 3,
					borderRadius: 6,
				},
			],
		},
		options: {
			responsive: true,
			maintainAspectRatio: false,
			plugins: {
				legend: { display: false },
				tooltip: {
					callbacks: {
						label: (ctx) => `Units: ${formatNumber(ctx.parsed.y)}`,
					},
				},
			},
			scales: {
				y: {
					beginAtZero: true,
					ticks: {
						callback: (value) => formatNumber(value),
					},
				},
			},
		},
	});
}

function renderProfitLossChart(revenueData) {
	const plContainer = document.getElementById('chart-profit-loss');
	const plSummary = document.getElementById('dash-pl-summary');
	if (!plContainer) return;

	const totalRevenue = revenueData.reduce((s, d) => s + d.revenue, 0);
	const totalCost = revenueData.reduce((s, d) => s + d.cost, 0);
	const totalPL = totalRevenue - totalCost;
	const plClass = totalPL >= 0 ? 'color:#22c55e' : 'color:#ef4444';

	if (plSummary) {
		plSummary.innerHTML = `
			<div style="display:flex;flex-direction:column;gap:14px;padding:10px 0;">
				<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#f0fdf4;border-radius:10px;">
					<span style="font-weight:600;color:#334155;">Total Revenue</span>
					<span style="font-weight:700;color:#16a34a;font-size:1.15rem;">${formatCurrency(totalRevenue)}</span>
				</div>
				<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#fef3c7;border-radius:10px;">
					<span style="font-weight:600;color:#334155;">Total Costs</span>
					<span style="font-weight:700;color:#d97706;font-size:1.15rem;">${formatCurrency(totalCost)}</span>
				</div>
				<div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;background:${totalPL >= 0 ? '#f0fdf4' : '#fef2f2'};border-radius:10px;border:2px solid ${totalPL >= 0 ? '#22c55e' : '#ef4444'};">
					<span style="font-weight:700;color:#0f172a;font-size:1.05rem;">${totalPL >= 0 ? 'Net Profit' : 'Net Loss'}</span>
					<span style="font-weight:800;${plClass};font-size:1.3rem;">${formatCurrency(Math.abs(totalPL))}</span>
				</div>
				<div style="font-size:12px;color:#64748b;text-align:center;">Margin: ${totalRevenue > 0 ? ((totalPL / totalRevenue) * 100).toFixed(1) : '0.0'}%</div>
			</div>
		`;
	}

	if (typeof Chart === 'undefined') {
		// Fallback: simple bar rendering
		const maxAbs = Math.max(...revenueData.map((d) => Math.abs(d.profitLoss)), 1);
		plContainer.innerHTML = revenueData.map((row) => {
			const isProfit = row.profitLoss >= 0;
			const pct = (Math.abs(row.profitLoss) / maxAbs) * 100;
			const color = isProfit ? '#22c55e' : '#ef4444';
			return `
				<div style="margin-bottom:8px;padding:6px 8px;border-radius:8px;">
					<div style="display:flex;justify-content:space-between;font-size:12px;color:#334155;margin-bottom:4px;"><strong>${row.month}</strong><span style="color:${color};font-weight:600;">${isProfit ? '+' : ''}${formatCurrency(row.profitLoss)}</span></div>
					<div style="height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;"><div style="height:100%;width:${pct}%;background:${color};border-radius:999px;"></div></div>
				</div>
			`;
		}).join('');
		return;
	}

	plContainer.innerHTML = '<canvas id="pl-canvas" aria-label="Profit and Loss chart"></canvas>';
	const plCtx = document.getElementById('pl-canvas');
	if (!plCtx) return;

	if (window.__dashPLChart) window.__dashPLChart.destroy();

	const plValues = revenueData.map((d) => d.profitLoss);
	const barColors = plValues.map((v) => v >= 0 ? 'rgba(34,197,94,0.75)' : 'rgba(239,68,68,0.75)');
	const borderColors = plValues.map((v) => v >= 0 ? '#16a34a' : '#dc2626');

	window.__dashPLChart = new Chart(plCtx, {
		type: 'bar',
		data: {
			labels: revenueData.map((d) => d.month),
			datasets: [{
				label: 'Profit / Loss',
				data: plValues,
				backgroundColor: barColors,
				borderColor: borderColors,
				borderWidth: 1,
				borderRadius: 6,
			}],
		},
		options: {
			responsive: true,
			maintainAspectRatio: false,
			plugins: {
				legend: { display: false },
				tooltip: {
					callbacks: {
						label: (ctx) => {
							const v = ctx.parsed.y;
							return `${v >= 0 ? 'Profit' : 'Loss'}: ${formatCurrency(Math.abs(v))}`;
						},
					},
				},
			},
			scales: {
				y: {
					ticks: { callback: (value) => formatCurrency(value) },
				},
			},
		},
	});
}

const factoryEquipment = [
	{
		code: 'EQ-101',
		equipment: 'Koyo Packaging Machine #1',
		details: 'with UV, pump, and stainless housing',
		status: 'operational',
		lastMaintenance: '2026-03-18',
		nextMaintenance: '2026-04-18',
	},
	{
		code: 'EQ-102',
		equipment: 'Koyo Packaging Machine #2',
		details: 'with UV, pump, and stainless housing',
		status: 'operational',
		lastMaintenance: '2026-03-17',
		nextMaintenance: '2026-04-17',
	},
	{
		code: 'EQ-103',
		equipment: 'Koyo Packaging Machine #3',
		details: 'with UV, pump, and stainless housing',
		status: 'operational',
		lastMaintenance: '2026-03-16',
		nextMaintenance: '2026-04-16',
	},
	{
		code: 'EQ-104',
		equipment: 'Koyo Packaging Machine #4',
		details: 'with UV, pump, and stainless housing',
		status: 'needs_repair',
		lastMaintenance: '2026-03-09',
		nextMaintenance: '2026-04-09',
	},
	{
		code: 'EQ-105',
		equipment: 'Koyo Packaging Machine #5',
		details: 'with UV, pump, and stainless housing',
		status: 'operational',
		lastMaintenance: '2026-03-14',
		nextMaintenance: '2026-04-14',
	},
	{
		code: 'EQ-106',
		equipment: 'Reverse Osmosis (R/O) Machine',
		details: '4-ton capacity incl. filtration apparatus',
		status: 'operational',
		lastMaintenance: '2026-03-12',
		nextMaintenance: '2026-04-12',
	},
	{
		code: 'EQ-107',
		equipment: 'Reverse Osmosis (R/O) Machine',
		details: '6-ton capacity incl. filtration apparatus',
		status: 'faulty',
		lastMaintenance: '2026-03-05',
		nextMaintenance: '2026-04-05',
	},
];

function getFactoryEquipment() {
	return factoryEquipment;
}

function getEquipmentStatusLabel(status, shortLabel) {
	if (status === 'operational') {
		return 'Operational';
	}
	if (status === 'needs_repair') {
		return shortLabel ? 'Needs Repair (R)' : 'Needs Repair';
	}
	if (status === 'faulty') {
		return 'Faulty';
	}
	if (status === 'faulty_needs_repair') {
		return shortLabel ? 'Faulty + Repair (F + R)' : 'Faulty + Repair';
	}
	return 'Watch';
}

function getEquipmentIssues(status) {
	if (status === 'faulty_needs_repair') {
		return 'F + R';
	}
	if (status === 'faulty') {
		return 'F';
	}
	if (status === 'needs_repair') {
		return 'R';
	}
	return '-';
}

function isEquipmentWarningStatus(status) {
	return ['needs_repair', 'faulty', 'faulty_needs_repair'].includes(status);
}

function getEquipmentWarningNote(status) {
	if (status === 'faulty_needs_repair') {
		return 'Faulty and needs repair';
	}
	if (status === 'faulty') {
		return 'Faulty';
	}
	if (status === 'needs_repair') {
		return 'Needs repair';
	}
	return '';
}

function getEquipmentWarningTone(status) {
	if (status === 'faulty' || status === 'faulty_needs_repair') {
		return 'danger';
	}
	if (status === 'needs_repair') {
		return 'warning';
	}
	return '';
}

function renderEquipmentLabel(eq) {
	const tone = getEquipmentWarningTone(eq.status);
	const warningMarkup = isEquipmentWarningStatus(eq.status)
		? `<span class="equipment-warning-flag ${tone ? `equipment-warning-flag-${tone}` : ''}"><i class="fa-solid fa-triangle-exclamation"></i>${getEquipmentWarningNote(eq.status)}</span>`
		: '';

	return `<span class="equipment-main">${eq.equipment}</span><span class="equipment-sub">${eq.details || ''}</span>${warningMarkup}`;
}

function normalizeRole(role) {
	const value = String(role || '').trim().toLowerCase();
	if (value === 'employee') {
		return 'staff';
	}
	return value;
}

const SPECIAL_ACCESS_EMAIL = 'naanabrenda52@gmail.com';

function resolveEffectiveClientRole(role, email) {
	const normalizedRole = normalizeRole(role);
	const normalizedEmail = String(email || '').trim().toLowerCase();
	if (normalizedEmail === SPECIAL_ACCESS_EMAIL) {
		return 'ceo';
	}
	return normalizedRole;
}

async function resolveCurrentUserRole() {
	if (window.__wwUserRole) {
		return window.__wwUserRole;
	}

	const fromQuery = normalizeRole(new URLSearchParams(window.location.search).get('role'));
	if (fromQuery) {
		localStorage.setItem('ww_user_role', fromQuery);
	}

	try {
		const response = await fetch(API_BASE + '/api/auth/me', { credentials: 'include' });
		if (response.ok) {
			const data = await response.json();
			const apiEmail = String(data?.user?.email || '').trim().toLowerCase();
			if (apiEmail) localStorage.setItem('ww_user_email', apiEmail);
			const apiRole = normalizeRole(data?.user?.effectiveRole || data?.user?.role);
			const effectiveRole = resolveEffectiveClientRole(apiRole, apiEmail);
			if (apiRole) {
				window.__wwUserRole = effectiveRole;
				localStorage.setItem('ww_user_role', effectiveRole);
				return effectiveRole;
			}
		}
	} catch (_error) {
		// Fall back to stored role.
	}

	const storedRole = normalizeRole(localStorage.getItem('ww_user_role'));
	const storedEmail = String(localStorage.getItem('ww_user_email') || '').trim().toLowerCase();
	window.__wwUserRole = resolveEffectiveClientRole(storedRole || 'staff', storedEmail);
	return window.__wwUserRole;
}

// ── Role-Based Access Control ──
const ROLE_PAGE_ACCESS = {
	ceo:        ['dashboard', 'inventory', 'invoices', 'sales', 'vendors', 'accounting', 'vault', 'production', 'reports', 'users'],
	manager:    ['dashboard', 'inventory', 'invoices', 'sales', 'vendors', 'accounting', 'vault', 'production', 'reports', 'users'],
	supervisor: ['inventory', 'invoices', 'sales', 'vendors'],
	staff:      ['inventory', 'invoices', 'sales', 'vendors'],
};

const PAGE_TO_HREF = {
	dashboard: 'dashboard.html',
	inventory: 'inventory.html',
	invoices: 'invoices.html',
	sales: 'sales.html',
	vendors: 'vendors.html',
	accounting: 'accounting.html',
	vault: 'vault.html',
	production: 'production.html',
	reports: 'reports.html',
	users: 'users.html',
};

function resolvePageHref(pageKey) {
	const fileName = PAGE_TO_HREF[pageKey] || 'dashboard.html';
	return window.location.pathname.includes('/pages/') ? fileName : `pages/${fileName}`;
}

function readStoredCanEditDelete() {
	const raw = localStorage.getItem('ww_can_edit_delete');
	if (raw === '1' || raw === 'true') return true;
	if (raw === '0' || raw === 'false') return false;
	return undefined;
}

function canEditDelete(role, explicitPermission = window.__wwCanEditDelete) {
	const normalizedRole = String(role || '').trim().toLowerCase();
	if (normalizedRole === 'ceo' || normalizedRole === 'manager') return true;
	return explicitPermission === true;
}

function canApproveInvoiceStatus(role) {
	const normalizedRole = String(role || '').trim().toLowerCase();
	return normalizedRole === 'ceo' || normalizedRole === 'manager';
}

function normalizeInvoiceStatus(status) {
	return String(status || '').trim().toLowerCase();
}

function isInvoicePendingApproval(invoice) {
	return normalizeInvoiceStatus(invoice && invoice.status) === 'pending_approval';
}

function isInvoiceApprovalLocked(invoice) {
	if (!invoice) return false;
	const status = normalizeInvoiceStatus(invoice.status);
	if (status === 'pending_approval') return false;
	if (invoice.approvedAt || invoice.approvedByName || invoice.approvedByRole) return true;
	if (invoice.checkedByName || invoice.checkedByRole || invoice.paidByName || invoice.paidByRole) return true;
	return ['paid', 'pending', 'overdue'].includes(status);
}

function getInvoiceStatusLabel(invoice) {
	if (!invoice) return '';
	return isInvoicePendingApproval(invoice)
		? 'Pending Approval'
		: String(invoice.status || '').replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

function enforceRoleAccess() {
	// Resolve role from query string first, then localStorage
	const fromQuery = normalizeRole(new URLSearchParams(window.location.search).get('role'));
	if (fromQuery) {
		localStorage.setItem('ww_user_role', fromQuery);
	}
	const role = fromQuery || normalizeRole(localStorage.getItem('ww_user_role')) || 'staff';
	window.__wwUserRole = role;
	window.__wwCanEditDelete = readStoredCanEditDelete();
	const currentPage = document.body.getAttribute('data-page');
	if (!currentPage) return;

	const allowed = ROLE_PAGE_ACCESS[role] || ROLE_PAGE_ACCESS.staff;

	// Redirect if page not allowed
	if (!allowed.includes(currentPage)) {
		const fallback = allowed[0] || 'dashboard';
		window.location.href = resolvePageHref(fallback);
		return;
	}

	// Hide sidebar links for pages not allowed
	const nav = document.querySelector('.ops-nav');
	if (nav) {
		nav.querySelectorAll('a[href]').forEach((link) => {
			const href = link.getAttribute('href');
			if (href.includes('login') || link.classList.contains('logout-link')) return;
			const pageName = Object.entries(PAGE_TO_HREF).find(([, h]) => href.includes(h));
			if (pageName && !allowed.includes(pageName[0])) {
				link.remove();
			}
		});
	}

	// Hide edit/delete buttons for roles without edit rights
	if (!canEditDelete(role, window.__wwCanEditDelete)) {
		document.querySelectorAll('.btn-edit, .btn-delete, [data-action="edit"], [data-action="delete"]').forEach((btn) => {
			btn.style.display = 'none';
		});

		// Add a class so JS can check permission before showing edit/delete in dynamic content
		document.body.classList.add('role-restricted');
	} else {
		// Important: reverse any previous restriction so buttons don't stay disabled/hidden.
		document.body.classList.remove('role-restricted');
		document.querySelectorAll('.btn-edit, .btn-delete, [data-action="edit"], [data-action="delete"]').forEach((btn) => {
			if (btn.style.display === 'none') btn.style.display = '';
		});
	}

	document.body.classList.add('role-access-ready');

	renderTopbarUserMenu();
}

/* ── Sidebar Collapse Toggle ── */
function initSidebarToggle() {
	const sidebar = document.getElementById('ops-sidebar');
	const brand = sidebar?.querySelector('.sidebar-brand');
	if (!brand) return;

	// Create the expand button (shown when collapsed)
	let expandBtn = document.querySelector('.sidebar-expand-btn');
	if (!expandBtn) {
		expandBtn = document.createElement('button');
		expandBtn.className = 'sidebar-expand-btn';
		expandBtn.title = 'Expand sidebar';
		expandBtn.innerHTML = '<i class="fa-solid fa-bars"></i>';
		document.body.appendChild(expandBtn);
	}

	// Restore previous state
	const storedSidebar = localStorage.getItem('ww_sidebar_collapsed');
	if (storedSidebar === '1') {
		document.body.classList.add('sidebar-collapsed');
	} else if (storedSidebar === null && window.matchMedia('(max-width: 920px)').matches) {
		document.body.classList.add('sidebar-collapsed');
		localStorage.setItem('ww_sidebar_collapsed', '1');
	}

	brand.addEventListener('click', () => {
		document.body.classList.add('sidebar-collapsed');
		localStorage.setItem('ww_sidebar_collapsed', '1');
	});

	expandBtn.addEventListener('click', () => {
		document.body.classList.remove('sidebar-collapsed');
		localStorage.setItem('ww_sidebar_collapsed', '0');
	});
}

function bindLogoutLinks() {
	document.querySelectorAll('.logout-link').forEach((link) => {
		link.addEventListener('click', async (event) => {
			event.preventDefault();
			try {
				await fetch(API_BASE + '/api/auth/logout', { method: 'POST', credentials: 'include' });
			} catch (_error) {
				// Redirect anyway.
			}
			setAuthToken('');
			localStorage.removeItem('ww_user_email');
			localStorage.removeItem('ww_user_role');
			localStorage.removeItem('ww_can_edit_delete');
			localStorage.removeItem('ww_user_name');
			window.location.href = window.location.pathname.includes('/pages/') ? '../login.html' : 'login.html';
		});
	});
}

/* ── Customer Store quick-link (sidebar) ──
   Adds a link to the public customer store into every ops page's sidebar,
   right above Logout. Opens in a new tab so the person's ops session stays
   untouched. Root-relative href so it works no matter how deep the current
   page is nested (e.g. /pages/dashboard.html vs /login.html). */
function injectStoreLink() {
	const nav = document.querySelector('.ops-nav');
	if (!nav || nav.querySelector('.store-external-link')) return; // already added
	const logoutLink = nav.querySelector('.logout-link');

	const storeLink = document.createElement('a');
	storeLink.href = 'https://wwwwhitewatersghanacom.vercel.app/';
	storeLink.target = '_blank';
	storeLink.rel = 'noopener noreferrer';
	storeLink.className = 'store-external-link';
	storeLink.innerHTML = '<i class="fa-solid fa-store"></i> Factory Website <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:.7em;margin-left:4px;opacity:.6"></i>';

	if (logoutLink) nav.insertBefore(storeLink, logoutLink);
	else nav.appendChild(storeLink);
}

function loadSystemGuide() {
	if (!document.body.classList.contains('ops-page') || document.getElementById('ww-system-guide-script')) return;
	const guideScript = document.createElement('script');
	guideScript.id = 'ww-system-guide-script';
	const guidePath = window.location.pathname.includes('/pages/') ? '../src/system-guide.js?v=20270101c' : 'src/system-guide.js?v=20270101c';
	guideScript.src = new URL(guidePath, window.location.href).href;
	guideScript.onload = () => {
		if (!window.WWSystemGuide || typeof window.WWSystemGuide.mount !== 'function') {
			console.error('System Guide loaded without its mount function.');
			return;
		}
		window.WWSystemGuide.mount({ role: window.__wwUserRole || window.__wwCurrentUser?.role || 'staff' });
	};
	guideScript.onerror = () => console.error('Could not load the System Guide.');
	document.head.appendChild(guideScript);
}

function toRoleLabel(role) {
	const raw = String(role || '').trim();
	if (!raw) return 'User';
	const normalized = raw.toLowerCase();
	if (normalized === 'ceo') return 'CEO';
	if (normalized === 'manager') return 'Manager';
	if (normalized === 'supervisor') return 'Supervisor';
	if (normalized === 'staff') return 'Staff';
	return raw
		.replace(/[_-]+/g, ' ')
		.toLowerCase()
		.replace(/\b\w/g, (m) => m.toUpperCase());
}

function toUserInitials(name, email) {
	const cleanName = String(name || '').trim();
	if (cleanName) {
		const parts = cleanName.split(/\s+/).filter(Boolean);
		if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
		return `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase();
	}
	const localPart = String(email || '').split('@')[0] || 'U';
	return localPart.slice(0, 2).toUpperCase();
}

function getCachedSessionUser() {
	const email = String(localStorage.getItem('ww_user_email') || '').trim().toLowerCase();
	const role = resolveEffectiveClientRole(
		normalizeRole(localStorage.getItem('ww_user_role') || 'staff'),
		email,
	);
	const name = String(localStorage.getItem('ww_user_name') || '').trim();
	const canEditDeleteValue = readStoredCanEditDelete();
	return {
		name: name || 'User',
		email,
		role,
		canEditDelete: canEditDeleteValue,
		roleLabel: toRoleLabel(role),
	};
}

function cacheSessionUser(user) {
	if (!user || typeof user !== 'object') return getCachedSessionUser();
	const email = String(user.email || '').trim().toLowerCase();
	const role = resolveEffectiveClientRole(normalizeRole(user.effectiveRole || user.role || 'staff'), email);
	const name = String(user.name || '').trim() || 'User';
	const canEditDeleteValue = typeof user.canEditDelete === 'boolean'
		? user.canEditDelete
		: readStoredCanEditDelete();
	if (email) localStorage.setItem('ww_user_email', email);
	if (role) localStorage.setItem('ww_user_role', role);
	if (typeof canEditDeleteValue === 'boolean') {
		localStorage.setItem('ww_can_edit_delete', canEditDeleteValue ? '1' : '0');
		window.__wwCanEditDelete = canEditDeleteValue;
	}
	if (name) localStorage.setItem('ww_user_name', name);
	window.__wwCurrentUser = { name, email, role, canEditDelete: canEditDeleteValue, roleLabel: toRoleLabel(role) };
	return window.__wwCurrentUser;
}

function closeTopbarUserMenu() {
	document.querySelectorAll('.ww-user-dropdown.is-open').forEach((menu) => {
		menu.classList.remove('is-open');
		const trigger = menu.querySelector('.ww-user-trigger');
		if (trigger) trigger.setAttribute('aria-expanded', 'false');
	});
}

function openUserManagementPage() {
	const role = String((window.__wwCurrentUser || getCachedSessionUser())?.role || '').trim().toLowerCase();
	if (!['ceo', 'manager'].includes(role)) return;
	window.location.href = resolvePageHref('users');
}

function openTopbarProfileModal(userInput) {
	const user = userInput || window.__wwCurrentUser || getCachedSessionUser();
	const displayName = String(user?.name || 'User').trim() || 'User';
	const roleLabel = toRoleLabel(user?.roleLabel || user?.role || 'User');
	const email = String(user?.email || '').trim() || '—';
	const initials = toUserInitials(displayName, email);
	const canManageUsers = ['ceo', 'manager'].includes(
		String(user?.role || '').trim().toLowerCase()
	);

	const existing = document.querySelector('.ww-profile-overlay');
	if (existing) existing.remove();

	const overlay = document.createElement('div');
	overlay.className = 'ww-profile-overlay';
	overlay.innerHTML = `
		<div class="ww-profile-modal" role="dialog" aria-modal="true" aria-label="User Profile">
			<div class="ww-profile-head">
				<h3>Profile</h3>
				<button type="button" class="ww-profile-close" aria-label="Close profile">&times;</button>
			</div>
			<div class="ww-profile-body">
				<div class="ww-profile-summary">
					<span class="ww-profile-avatar">${escapeHtml(initials)}</span>
					<div>
						<p class="ww-profile-name">${escapeHtml(displayName)}</p>
						<p class="ww-profile-role">${escapeHtml(roleLabel)}</p>
					</div>
				</div>
				<div class="ww-profile-list">
					<div class="ww-profile-row"><span class="ww-profile-label">Name</span><span class="ww-profile-value">${escapeHtml(displayName)}</span></div>
					<div class="ww-profile-row"><span class="ww-profile-label">Role</span><span class="ww-profile-value">${escapeHtml(roleLabel)}</span></div>
					<div class="ww-profile-row"><span class="ww-profile-label">Email</span><span class="ww-profile-value">${escapeHtml(email)}</span></div>
				</div>
				<div class="ww-profile-actions">
					<button type="button" class="btn-secondary ww-profile-close-btn">Close</button>
					${canManageUsers ? '<button type="button" class="btn-primary ww-profile-users-btn"><i class="fa-solid fa-users-gear"></i> User Management</button>' : ''}
				</div>
			</div>
		</div>
	`;
	document.body.appendChild(overlay);

	const close = () => {
		const node = document.querySelector('.ww-profile-overlay');
		if (node) node.remove();
	};
	overlay.addEventListener('click', (event) => {
		if (event.target === overlay) close();
	});
	overlay.querySelector('.ww-profile-close')?.addEventListener('click', close);
	overlay.querySelector('.ww-profile-close-btn')?.addEventListener('click', close);
	overlay.querySelector('.ww-profile-users-btn')?.addEventListener('click', () => {
		close();
		openUserManagementPage();
	});
}

function renderTopbarUserMenu(userInput) {
	const topbars = document.querySelectorAll('.ops-topbar');
	if (!topbars.length) return;
	const user = userInput || window.__wwCurrentUser || getCachedSessionUser();
	const displayName = String(user?.name || 'User').trim() || 'User';
	const displayRole = toRoleLabel(user?.roleLabel || user?.role || 'user');
	const initials = toUserInitials(displayName, user?.email || '');

	const canOpenSettings = ['ceo', 'manager'].includes(String(user?.role || '').trim().toLowerCase());
	const settingsMenuItem = canOpenSettings
		? `<button type="button" class="ww-user-menu-item" data-user-action="settings" role="menuitem"><i class="fa-solid fa-sliders"></i> Settings</button>`
		: '';
	topbars.forEach((topbar) => {
		let menu = topbar.querySelector('.ww-user-dropdown');
		if (!menu) {
			menu = document.createElement('div');
			menu.className = 'ww-user-dropdown';
			menu.innerHTML = `
				<button type="button" class="ww-user-trigger" aria-haspopup="menu" aria-expanded="false" title="Open user menu">
					<span class="ww-user-avatar"></span>
					<span class="ww-user-meta">
						<span class="ww-user-name"></span>
						<span class="ww-user-role"></span>
					</span>
					<i class="fa-solid fa-chevron-down ww-user-caret" aria-hidden="true"></i>
				</button>
				<div class="ww-user-menu" role="menu" aria-label="User menu">
					<button type="button" class="ww-user-menu-item" data-user-action="profile" role="menuitem"><i class="fa-regular fa-user"></i> Profile</button>
					${settingsMenuItem}
					<button type="button" class="ww-user-menu-item danger" data-user-action="logout" role="menuitem"><i class="fa-solid fa-arrow-right-from-bracket"></i> Log Out</button>
				</div>
			`;
			topbar.appendChild(menu);

			const trigger = menu.querySelector('.ww-user-trigger');
			if (trigger) {
				trigger.addEventListener('click', (event) => {
					event.stopPropagation();
					const isOpen = menu.classList.contains('is-open');
					closeTopbarUserMenu();
					if (!isOpen) {
						menu.classList.add('is-open');
						trigger.setAttribute('aria-expanded', 'true');
					}
				});
			}

			menu.addEventListener('click', async (event) => {
				const actionBtn = event.target.closest('[data-user-action]');
				if (!actionBtn) return;
				const action = actionBtn.getAttribute('data-user-action');
				closeTopbarUserMenu();
				if (action === 'profile') {
					openTopbarProfileModal(window.__wwCurrentUser || getCachedSessionUser());
					return;
				}
				if (action === 'settings') {
					openUserManagementPage();
					return;
				}
				if (action === 'logout') {
					try {
						await fetch(API_BASE + '/api/auth/logout', { method: 'POST', credentials: 'include' });
					} catch (_error) { /* redirect anyway */ }
					setAuthToken('');
					localStorage.removeItem('ww_user_email');
					localStorage.removeItem('ww_user_role');
					localStorage.removeItem('ww_can_edit_delete');
					localStorage.removeItem('ww_user_name');
					window.location.href = window.location.pathname.includes('/pages/') ? '../login.html' : 'login.html';
				}
			});
		}

		const avatar = menu.querySelector('.ww-user-avatar');
		const nameEl = menu.querySelector('.ww-user-name');
		const roleEl = menu.querySelector('.ww-user-role');
		if (avatar) avatar.textContent = initials;
		if (nameEl) nameEl.textContent = displayName;
		if (roleEl) roleEl.textContent = displayRole;
	});

	if (!window.__wwUserMenuGlobalBound) {
		window.__wwUserMenuGlobalBound = true;
		document.addEventListener('click', () => closeTopbarUserMenu());
		document.addEventListener('keydown', (event) => {
			if (event.key === 'Escape') closeTopbarUserMenu();
		});
	}
}

function getSystemUsers() {
	try { return JSON.parse(localStorage.getItem('ww_system_users') || '[]'); } catch (_e) { return []; }
}

function saveSystemUsers(users) {
	localStorage.setItem('ww_system_users', JSON.stringify(users));
}

function upsertSystemUser(name, email, role) {
	const normalizedEmail = String(email || '').trim().toLowerCase();
	const users = getSystemUsers();
	const now = new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
	const existing = users.find((u) => u.email.toLowerCase() === normalizedEmail);
	if (existing) {
		existing.role = role.charAt(0).toUpperCase() + role.slice(1);
		existing.lastLogin = now;
		existing.status = 'Active';
		if (name && name !== existing.name) existing.name = name;
	} else {
		users.push({
			id: 'U' + Date.now(),
			name: name || normalizedEmail.split('@')[0],
			email: normalizedEmail,
			role: role.charAt(0).toUpperCase() + role.slice(1),
			status: 'Active',
			lastLogin: now,
		});
	}
	saveSystemUsers(users);
}

const EYE_CLOSED = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
const EYE_OPEN = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';

function bindPasswordToggles() {
	document.querySelectorAll('.pwd-toggle').forEach((btn) => {
		btn.addEventListener('click', () => {
			const input = btn.parentElement.querySelector('input');
			if (!input) return;
			const visible = input.type === 'text';
			input.type = visible ? 'password' : 'text';
			btn.innerHTML = visible ? EYE_CLOSED : EYE_OPEN;
			btn.classList.toggle('active', !visible);
			btn.setAttribute('aria-label', visible ? 'Show password' : 'Hide password');
		});
	});
}

function getRoleLandingPage(role) {
	const ROLE_LANDING = {
		ceo: 'pages/dashboard.html',
		manager: 'pages/dashboard.html',
		supervisor: 'pages/inventory.html',
		staff: 'pages/inventory.html',
	};
	return ROLE_LANDING[role] || 'pages/dashboard.html';
}

function bindRolePersistenceOnAuthForms() {
	// ── Login form ──
	const loginForm = document.getElementById('login-form');
	if (loginForm) {
		let loginInFlight = false;
		loginForm.addEventListener('submit', async (event) => {
			event.preventDefault();
			if (loginInFlight) return; // guardSubmit-style lock: ignore double Enter/double-tap
			loginInFlight = true;
			const formData = new FormData(loginForm);
			const email = String(formData.get('email') || '').trim();
			const password = String(formData.get('password') || '');
			const submitBtn = loginForm.querySelector('button[type="submit"]');

			try {
				if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Signing in…'; }
				const data = await postJson('/api/auth/login', { email, password });
				setAuthToken(data.token || '');
				const loginEmail = String(data.user?.email || email || '').trim().toLowerCase();
				if (loginEmail) localStorage.setItem('ww_user_email', loginEmail);
				const role = resolveEffectiveClientRole(normalizeRole(data.user?.effectiveRole || data.user?.role), loginEmail);
				localStorage.setItem('ww_user_role', role);
				if (typeof data.user?.canEditDelete === 'boolean') {
					localStorage.setItem('ww_can_edit_delete', data.user.canEditDelete ? '1' : '0');
					window.__wwCanEditDelete = data.user.canEditDelete;
				}
				if (data.user?.name) localStorage.setItem('ww_user_name', String(data.user.name));
				upsertSystemUser(data.user?.name || '', email, role);
				setAuthMessage('Login successful! Redirecting…', false);
				if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Redirecting…'; }
				setTimeout(() => { window.location.href = getRoleLandingPage(role); }, 1000);
			} catch (error) {
				setAuthMessage(error.message || 'Invalid email or password.', true);
				if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Sign In'; }
				loginInFlight = false;
			}
		});
	}

	// ── Register form ──
	const registerForm = document.getElementById('register-form');
	if (registerForm) {
		let registerInFlight = false;
		registerForm.addEventListener('submit', async (event) => {
			event.preventDefault();
			if (registerInFlight) return;
			const formData = new FormData(registerForm);
			const name = String(formData.get('full_name') || '').trim();
			const email = String(formData.get('email') || '').trim();
			const selectedRole = String(formData.get('role') || '');
			const password = String(formData.get('password') || '');
			const confirmPassword = String(formData.get('confirm_password') || '');
			const submitBtn = registerForm.querySelector('button[type="submit"]');

			if (!selectedRole) {
				setAuthMessage('Please select your role.', true);
				return;
			}

			if (password !== confirmPassword) {
				setAuthMessage('Passwords do not match.', true);
				return;
			}

			registerInFlight = true;
			try {
				if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating account…'; }
				const data = await postJson('/api/auth/register', { name, email, password, role: selectedRole });
				setAuthToken(data.token || '');
				const registerEmail = String(data.user?.email || email || '').trim().toLowerCase();
				if (registerEmail) localStorage.setItem('ww_user_email', registerEmail);
				const role = resolveEffectiveClientRole(normalizeRole(data.user?.effectiveRole || data.user?.role), registerEmail);
				localStorage.setItem('ww_user_role', role);
				if (typeof data.user?.canEditDelete === 'boolean') {
					localStorage.setItem('ww_can_edit_delete', data.user.canEditDelete ? '1' : '0');
					window.__wwCanEditDelete = data.user.canEditDelete;
				}
				if (data.user?.name || name) localStorage.setItem('ww_user_name', String(data.user?.name || name));
				upsertSystemUser(name, email, role);
				setAuthMessage('Account created! Redirecting…', false);
				if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Redirecting…'; }
				setTimeout(() => { window.location.href = getRoleLandingPage(role); }, 1000);
			} catch (error) {
				setAuthMessage(error.message || 'Registration failed.', true);
				if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create Account'; }
				registerInFlight = false;
			}
		});
	}
}

function getTodayDateStr() {
	return new Date().toISOString().slice(0, 10);
}

const PRODUCTION_ZONE_THRESHOLDS = {
	criticalMax: 6000,
	acceptableMax: 11999,
	highPerformanceMin: 12000,
};

const PRODUCTION_ZONE_INFO = {
	critical: {
		label: 'Critical Zone',
		colorClass: 'zone-critical',
		badgeClass: 'badge-red',
		band: 'rgba(239, 68, 68, 0.08)',
		text: 'Immediate management intervention required',
	},
	acceptable: {
		label: 'Acceptable Zone',
		colorClass: 'zone-acceptable',
		badgeClass: 'badge-yellow',
		band: 'rgba(245, 158, 11, 0.08)',
		text: 'Stable operations, room for improvement',
	},
	high: {
		label: 'High-Performance Zone',
		colorClass: 'zone-high',
		badgeClass: 'badge-green',
		band: 'rgba(34, 197, 94, 0.08)',
		text: 'Target achieved or exceeded',
	},
};

function getProductionZoneInfo(output) {
	const value = Number(output || 0);
	if (value <= PRODUCTION_ZONE_THRESHOLDS.criticalMax) return { key: 'critical', output: value, ...PRODUCTION_ZONE_INFO.critical };
	if (value <= PRODUCTION_ZONE_THRESHOLDS.acceptableMax) return { key: 'acceptable', output: value, ...PRODUCTION_ZONE_INFO.acceptable };
	return { key: 'high', output: value, ...PRODUCTION_ZONE_INFO.high };
}

function getInvoiceOutputBags(invoice) {
	if (!invoice || typeof invoice !== 'object') return 0;
	if (Array.isArray(invoice.items) && invoice.items.length) {
		return invoice.items.reduce((sum, item) => sum + (Number(item && item.qty) || 0), 0);
	}
	return Number(invoice.bags || 0) || 0;
}

function parseAccountingProductionQty(descriptionText) {
	const text = String(descriptionText || '');
	if (!text) return 0;
	const regex = /(\d+(?:\.\d+)?)\s*(packaging\s*bags?|bags?|rolls?|tnt)\b/ig;
	let match;
	let total = 0;
	while ((match = regex.exec(text)) !== null) {
		total += Number(match[1]) || 0;
	}
	return total;
}

function parseDateToStartOfDayMs(rawDate) {
	const parsed = parseDateLikeToMs(rawDate);
	if (!Number.isFinite(parsed)) return Number.NaN;
	const dt = new Date(parsed);
	dt.setHours(0, 0, 0, 0);
	return dt.getTime();
}

function collectInventoryMonthsForReports() {
	const months = new Set();
	try {
		const fromIndex = JSON.parse(localStorage.getItem('ww_inventory_months') || '[]');
		if (Array.isArray(fromIndex)) {
			for (const month of fromIndex) {
				if (/^\d{4}-\d{2}$/.test(String(month || ''))) months.add(String(month));
			}
		}
	} catch (_e) { /* ignore malformed storage */ }

	for (let i = 0; i < localStorage.length; i += 1) {
		const key = String(localStorage.key(i) || '');
		const m = /^ww_inventory_(\d{4}-\d{2})$/.exec(key);
		if (m) months.add(m[1]);
	}

	return Array.from(months).sort();
}

function buildProductionRowsFromInventoryAndAccounting(options = {}) {
	const filterStart = options.filterStart || null;
	const filterEnd = options.filterEnd || null;
	const accountingData = options.accountingData || { ledger: [] };

	const inRangeMs = (ms) => {
		if (!Number.isFinite(ms)) return false;
		if (filterStart && ms < new Date(filterStart).setHours(0, 0, 0, 0)) return false;
		if (filterEnd && ms > new Date(filterEnd).setHours(23, 59, 59, 999)) return false;
		return true;
	};

	const rows = [];
	let inventoryBatchCount = 0;
	let accountingProductionCost = 0;

	for (const month of collectInventoryMonthsForReports()) {
		let payload = null;
		try {
			payload = JSON.parse(localStorage.getItem(`ww_inventory_${month}`) || 'null');
		} catch (_e) {
			payload = null;
		}
		const finished = Array.isArray(payload && payload.finishedProducts) ? payload.finishedProducts : [];
		for (const product of finished) {
			if (!product || typeof product !== 'object') continue;
			const qty = Number(product.qty || product.quantity || 0) || 0;
			if (qty <= 0) continue;
			const dateText = String(product.date || '').trim() || `${month}-01`;
			const dateMs = parseDateToStartOfDayMs(dateText);
			if (!inRangeMs(dateMs)) continue;
			rows.push({ dateMs, qty, cost: 0, source: 'inventory' });
			inventoryBatchCount += 1;
		}
	}

	const ledger = Array.isArray(accountingData && accountingData.ledger) ? accountingData.ledger : [];
	for (const entry of ledger) {
		if (!entry || typeof entry !== 'object') continue;
		const dateMs = parseDateToStartOfDayMs(entry.date);
		if (!inRangeMs(dateMs)) continue;

		const description = String(entry.description || entry.desc || entry.narration || '').trim();
		const account = String(entry.account || '').trim().toLowerCase();
		const qty = parseAccountingProductionQty(description);
		const looksProduction = /production|packaging|tnt|roll|bag/.test(`${account} ${description.toLowerCase()}`);
		const expenseValue = Math.max(0, (Number(entry.debit) || 0) - (Number(entry.credit) || 0));

		if (qty > 0) {
			rows.push({ dateMs, qty, cost: 0, source: 'accounting' });
		}
		if (looksProduction && expenseValue > 0) {
			accountingProductionCost += expenseValue;
		}
	}

	const byDate = new Map();
	for (const row of rows) {
		if (!row || !Number.isFinite(row.dateMs)) continue;
		const prev = byDate.get(row.dateMs) || { dateMs: row.dateMs, qty: 0, cost: 0 };
		prev.qty += Number(row.qty || 0) || 0;
		prev.cost += Number(row.cost || 0) || 0;
		byDate.set(row.dateMs, prev);
	}

	const mergedRows = Array.from(byDate.values())
		.filter((row) => row.qty > 0 || row.cost > 0)
		.sort((a, b) => a.dateMs - b.dateMs);

	return {
		rows: mergedRows,
		inventoryBatchCount,
		accountingProductionCost,
	};
}

function computeWeeklyOpsAveragesFromRows(invoices, productionRows, options = {}) {
	const syntheticBatches = (Array.isArray(productionRows) ? productionRows : []).map((row) => ({
		date: new Date(row.dateMs).toISOString().slice(0, 10),
		qty: Number(row.qty || 0) || 0,
		cost: Number(row.cost || 0) || 0,
		status: 'completed',
	}));
	return computeWeeklyOpsAverages(invoices, syntheticBatches, options);
}

function computeWeeklyOpsAverages(invoices, batches, options = {}) {
	const recentWeeks = Math.max(1, Math.floor(Number(options.recentWeeks || 8)));
	const paidOnly = options.paidOnly !== false;
	const DAY_MS = 24 * 60 * 60 * 1000;

	const toStartOfDayMs = (rawDate) => {
		const parsed = parseDateLikeToMs(rawDate);
		if (!Number.isFinite(parsed)) return Number.NaN;
		const dt = new Date(parsed);
		dt.setHours(0, 0, 0, 0);
		return dt.getTime();
	};

	const weekStartMs = (dayMs) => {
		const dt = new Date(dayMs);
		const day = dt.getDay();
		const mondayOffset = (day + 6) % 7;
		dt.setDate(dt.getDate() - mondayOffset);
		dt.setHours(0, 0, 0, 0);
		return dt.getTime();
	};

	const ensureWeekBucket = (map, weekMs) => {
		if (!map.has(weekMs)) {
			map.set(weekMs, { produced: 0, sold: 0, revenue: 0, cost: 0 });
		}
		return map.get(weekMs);
	};

	const weekMap = new Map();

	for (const batch of (Array.isArray(batches) ? batches : [])) {
		if (!batch || typeof batch !== 'object') continue;
		const dayMs = toStartOfDayMs(batch.date || batch.addedDate);
		if (!Number.isFinite(dayMs)) continue;
		const status = String(batch.status || '').trim().toLowerCase();
		if (status && status !== 'completed') continue;
		const bucket = ensureWeekBucket(weekMap, weekStartMs(dayMs));
		bucket.produced += Number(batch.qty || 0) || 0;
		bucket.cost += Number(batch.cost || 0) || 0;
	}

	for (const invoice of (Array.isArray(invoices) ? invoices : [])) {
		if (!invoice || typeof invoice !== 'object') continue;
		const dayMs = toStartOfDayMs(invoice.date);
		if (!Number.isFinite(dayMs)) continue;
		const status = String(invoice.status || '').trim().toLowerCase();
		if (paidOnly && status !== 'paid') continue;
		const bucket = ensureWeekBucket(weekMap, weekStartMs(dayMs));
		bucket.sold += getInvoiceOutputBags(invoice);
		bucket.revenue += Number(invoice.amount || 0) || 0;
	}

	const activeWeekKeys = [...weekMap.keys()]
		.sort((a, b) => a - b)
		.filter((key) => {
			const row = weekMap.get(key);
			return row && (row.produced > 0 || row.sold > 0 || row.revenue > 0 || row.cost > 0);
		});

	const selectedWeekKeys = activeWeekKeys.slice(Math.max(0, activeWeekKeys.length - recentWeeks));
	if (!selectedWeekKeys.length) {
		return {
			weeks: 0,
			avgProduced: 0,
			avgSold: 0,
			avgRevenue: 0,
			avgCost: 0,
			avgProfit: 0,
			sellThroughPct: 0,
			marginPct: 0,
			currentProduced: 0,
			currentSold: 0,
			currentProfit: 0,
			currentWeekLabel: 'Current week',
		};
	}

	const totals = selectedWeekKeys.reduce((acc, key) => {
		const row = weekMap.get(key) || { produced: 0, sold: 0, revenue: 0, cost: 0 };
		acc.produced += row.produced;
		acc.sold += row.sold;
		acc.revenue += row.revenue;
		acc.cost += row.cost;
		return acc;
	}, { produced: 0, sold: 0, revenue: 0, cost: 0 });

	const weeks = selectedWeekKeys.length;
	const avgProduced = totals.produced / weeks;
	const avgSold = totals.sold / weeks;
	const avgRevenue = totals.revenue / weeks;
	const avgCost = totals.cost / weeks;
	const avgProfit = avgRevenue - avgCost;
	const sellThroughPct = avgProduced > 0 ? (avgSold / avgProduced) * 100 : 0;
	const marginPct = avgRevenue > 0 ? (avgProfit / avgRevenue) * 100 : 0;

	const currentWeekMs = selectedWeekKeys[selectedWeekKeys.length - 1];
	const currentRow = weekMap.get(currentWeekMs) || { produced: 0, sold: 0, revenue: 0, cost: 0 };
	const currentStart = new Date(currentWeekMs);
	const currentEnd = new Date(currentWeekMs + (6 * DAY_MS));
	const labelFormat = { day: '2-digit', month: 'short' };
	const currentWeekLabel = `${currentStart.toLocaleDateString('en-GB', labelFormat)} - ${currentEnd.toLocaleDateString('en-GB', labelFormat)}`;

	return {
		weeks,
		avgProduced,
		avgSold,
		avgRevenue,
		avgCost,
		avgProfit,
		sellThroughPct,
		marginPct,
		currentProduced: currentRow.produced,
		currentSold: currentRow.sold,
		currentProfit: currentRow.revenue - currentRow.cost,
		currentWeekLabel,
	};
}

function getProductionOutputForDate(dateKey) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return 0;
	const salesData = getAllSalesData();
	const invoices = Array.isArray(salesData && salesData.invoices) ? salesData.invoices : [];
	return invoices.reduce((sum, invoice) => {
		if (!invoice || !invoice.id) return sum;
		const invoiceDate = String(invoice.date || '').slice(0, 10);
		if (invoiceDate !== dateKey) return sum;
		return sum + getInvoiceOutputBags(invoice);
	}, 0);
}

function getTodayProductionZone() {
	const todayStr = getTodayDateStr();
	return getProductionZoneInfo(getProductionOutputForDate(todayStr));
}

function loadFinishedProductsFromStorage() {
	try {
		return JSON.parse(localStorage.getItem('ww_finished_products') || '[]');
	} catch (_e) {
		return [];
	}
}

function inferFinishedProductMonth(row) {
	const raw = String((row && (row.month || row.date || row.addedDate)) || '').trim();
	if (/^\d{4}-\d{2}/.test(raw)) return raw.slice(0, 7);
	const dmy = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
	if (dmy) {
		const month = Number(dmy[2]);
		let year = Number(dmy[3]);
		if (year < 100) year += 2000;
		if (month >= 1 && month <= 12 && year >= 2000) return `${year}-${String(month).padStart(2, '0')}`;
	}
	if (raw) {
		const d = new Date(raw);
		if (!isNaN(d)) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
	}
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function dedupeFinishedProductRows(rows) {
	const seen = new Set();
	const out = [];
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!row || typeof row !== 'object') continue;
		const key = [
			String(row.id || '').trim(),
			String(row.product || '').trim().toLowerCase(),
			String(row.date || row.addedDate || '').trim(),
			String(row.location || '').trim().toLowerCase(),
			Number(row.qty || 0),
			Number(row.unitCost || 0),
		].join('|');
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(row);
	}
	return out;
}

function dedupeRawMaterialRows(rows) {
	const byKey = new Map();
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!row || typeof row !== 'object') continue;
		const key = String(row.id || '').trim() || [
			String(row.material || '').trim().toLowerCase(),
			String(row.location || '').trim().toLowerCase(),
			String(row.supplier || '').trim().toLowerCase(),
		].join('|');
		byKey.set(key, pickNewerRecord(byKey.get(key), row));
	}
	return [...byKey.values()];
}

function getCanonicalFinishedProductsAllMonths() {
	const byMonth = {};
	try {
		const merged = JSON.parse(localStorage.getItem('ww_finished_products') || '[]');
		if (Array.isArray(merged)) {
			for (const row of merged) {
				if (!row || typeof row !== 'object') continue;
				const month = inferFinishedProductMonth(row);
				if (!byMonth[month]) byMonth[month] = [];
				byMonth[month].push({ ...row, month });
			}
		}
	} catch (_e) { /* ignore */ }

	for (let i = 0; i < localStorage.length; i += 1) {
		const key = localStorage.key(i);
		const monthMatch = /^ww_inventory_(\d{4}-\d{2})$/.exec(String(key || ''));
		if (!monthMatch) continue;
		const month = monthMatch[1];
		try {
			const payload = JSON.parse(localStorage.getItem(key) || 'null');
			const finished = Array.isArray(payload?.finishedProducts) ? payload.finishedProducts : [];
			byMonth[month] = dedupeFinishedProductRows([
				...(Array.isArray(byMonth[month]) ? byMonth[month] : []),
				...finished
					.filter((row) => row && typeof row === 'object')
					.map((row) => ({ ...row, month: inferFinishedProductMonth(row) || month })),
			]);
		} catch (_e) { /* ignore invalid payload */ }
	}

	const rows = [];
	for (const month of Object.keys(byMonth).sort()) {
		rows.push(...dedupeFinishedProductRows(byMonth[month]));
	}
	return rows;
}

function getLatestRawMaterialsSnapshot() {
	const legacyRawMaterials = loadRawMaterialsFromStorage();
	const monthSnapshots = [];
	for (let i = 0; i < localStorage.length; i += 1) {
		const key = localStorage.key(i);
		const monthMatch = /^ww_inventory_(\d{4}-\d{2})$/.exec(String(key || ''));
		if (!monthMatch) continue;
		try {
			const payload = JSON.parse(localStorage.getItem(key) || 'null');
			const rawMaterials = Array.isArray(payload?.rawMaterials) ? payload.rawMaterials : [];
			monthSnapshots.push({ month: monthMatch[1], rawMaterials });
		} catch (_e) { /* ignore invalid payload */ }
	}
	monthSnapshots.sort((a, b) => String(a.month).localeCompare(String(b.month)));
	for (let i = monthSnapshots.length - 1; i >= 0; i -= 1) {
		if (monthSnapshots[i].rawMaterials.length) {
			return dedupeRawMaterialRows([
				...legacyRawMaterials,
				...monthSnapshots[i].rawMaterials,
			]);
		}
	}
	return dedupeRawMaterialRows(legacyRawMaterials);
}

function saveFinishedProductsToStorage(products) {
	localStorage.setItem('ww_finished_products', JSON.stringify(products));
	syncToServer('ww_finished_products', products);
	rebuildDailyProductionLog(products);
	// Broadcast instantly to any open inventory/dashboard tab
	try {
		const bc = new BroadcastChannel('ww_finished_products_sync');
		bc.postMessage({ type: 'finished_products_updated' });
		bc.close();
	} catch (_e) { /* BroadcastChannel not supported — storage event is the fallback */ }
}

function rebuildDailyProductionLog(products) {
	const log = {};
	products.forEach((p) => {
		const date = p.addedDate || getTodayDateStr();
		log[date] = (log[date] || 0) + Number(p.qty || 0);
	});
	localStorage.setItem('ww_daily_production', JSON.stringify(log));
	syncToServer('ww_daily_production', log);
}

function getDailyProductionLog() {
	try {
		return JSON.parse(localStorage.getItem('ww_daily_production') || '{}');
	} catch (_e) {
		return {};
	}
}

function loadRawMaterialsFromStorage() {
	try {
		return JSON.parse(localStorage.getItem('ww_raw_materials') || '[]');
	} catch (_e) {
		return [];
	}
}

function saveRawMaterialsToStorage(materials) {
	localStorage.setItem('ww_raw_materials', JSON.stringify(materials));
	syncToServer('ww_raw_materials', materials);
	// Broadcast instantly to any open dashboard/inventory tab
	try {
		const bc = new BroadcastChannel('ww_raw_materials_sync');
		bc.postMessage({ type: 'raw_materials_updated' });
		bc.close();
	} catch (_e) { /* BroadcastChannel not supported — storage event is the fallback */ }
}

function compareEquipmentRows(a, b) {
	const codeA = String(a && a.code || '').trim();
	const codeB = String(b && b.code || '').trim();
	const numA = Number((codeA.match(/(\d+)/) || [])[1] || Number.NaN);
	const numB = Number((codeB.match(/(\d+)/) || [])[1] || Number.NaN);
	const hasNumA = Number.isFinite(numA);
	const hasNumB = Number.isFinite(numB);
	if (hasNumA && hasNumB && numA !== numB) return numA - numB;
	if (hasNumA !== hasNumB) return hasNumA ? -1 : 1;
	const codeCmp = codeA.localeCompare(codeB, 'en', { sensitivity: 'base' });
	if (codeCmp !== 0) return codeCmp;
	const nameA = String(a && a.equipment || '').trim();
	const nameB = String(b && b.equipment || '').trim();
	return nameA.localeCompare(nameB, 'en', { sensitivity: 'base' });
}

function normalizeEquipmentRows(rows) {
	if (!Array.isArray(rows)) return [];
	return [...rows].sort(compareEquipmentRows);
}

function loadEquipmentFromStorage() {
	try {
		const stored = JSON.parse(localStorage.getItem('ww_equipment') || '[]');
		if (Array.isArray(stored) && stored.length) {
			return normalizeEquipmentRows(stored);
		}
	} catch (_e) {
		// Fall through to defaults.
	}
	return normalizeEquipmentRows(getFactoryEquipment().map((eq) => ({ ...eq })));
}

async function fetchEquipmentFromServer() {
	try {
		const res = await fetch(API_BASE + '/api/factory-equipment', { credentials: 'include', cache: 'no-store' });
		if (res.ok) {
			const rows = await res.json();
			if (Array.isArray(rows) && rows.length) {
				const normalizedRows = normalizeEquipmentRows(rows);
				// Server is always the source of truth — it holds the latest saved state
				// for ALL fields (status, name, details, maintenance dates).
				// We used to merge local status over server status here, but that was
				// backwards: it meant dashboard status changes got silently rolled back
				// to whatever was in the local cache.
				localStorage.setItem('ww_equipment', JSON.stringify(normalizedRows));
				return normalizedRows;
			}
		}
	} catch (_e) { /* fall back to localStorage */ }
	return loadEquipmentFromStorage();
}

function saveEquipmentToStorage(equipmentRows) {
	const normalizedRows = normalizeEquipmentRows(equipmentRows);
	localStorage.setItem('ww_equipment', JSON.stringify(normalizedRows));
	// Broadcast instantly to any open dashboard/inventory tab
	try {
		const bc = new BroadcastChannel('ww_equipment_sync');
		bc.postMessage({ type: 'equipment_updated' });
		bc.close();
	} catch (_e) { /* BroadcastChannel not supported — storage event is the fallback */ }
}

async function saveOneEquipmentToServer(eq) {
	if (!eq) return false;
	if (!eq.id) {
		showDeleteToast('Equipment item is missing a server ID. Refreshing equipment data...');
		await fetchEquipmentFromServer();
		return false;
	}
	try {
		const res = await fetch(API_BASE + '/api/factory-equipment/' + eq.id, {
			method: 'PUT', credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				status: eq.status,
				equipment: eq.equipment,
				details: eq.details,
				lastMaintenance: eq.lastMaintenance,
				nextMaintenance: eq.nextMaintenance,
				__source: getSyncSourceMeta(),
			}),
		});
		if (!res.ok) {
			let info = {};
			try { info = await res.json(); } catch (_e) { /* no JSON body */ }
			showDeleteToast(friendlyErrorMessage('save the equipment changes', { status: res.status, code: info && info.code, message: info && info.message }));
			return false;
		}
		return true;
	} catch (_err) {
		showDeleteToast(friendlyErrorMessage('save the equipment changes', { status: 0 }));
		return false;
	}
}

function calcWeeklyEfficiencyLabel(dailyLog, todayStr) {
	const oneDayMs = 86400000;
	const today = new Date(`${todayStr}T00:00:00`);

	const weekValues = [];
	const previousWeekValues = [];
	for (let i = 6; i >= 0; i -= 1) {
		const currentDate = new Date(today.getTime() - (i * oneDayMs));
		const previousDate = new Date(today.getTime() - ((i + 7) * oneDayMs));
		const currentKey = currentDate.toISOString().slice(0, 10);
		const previousKey = previousDate.toISOString().slice(0, 10);
		weekValues.push(Number(dailyLog[currentKey] || 0));
		previousWeekValues.push(Number(dailyLog[previousKey] || 0));
	}

	const currentWeekTotal = weekValues.reduce((sum, value) => sum + value, 0);
	const previousWeekTotal = previousWeekValues.reduce((sum, value) => sum + value, 0);

	let streakImprovedDays = 0;
	for (let i = 1; i < weekValues.length; i += 1) {
		if (weekValues[i] >= weekValues[i - 1]) {
			streakImprovedDays += 1;
		}
	}
	const streakPercent = Math.round((streakImprovedDays / 6) * 100);

	if (previousWeekTotal === 0) {
		if (currentWeekTotal === 0) {
			return 'No weekly production data yet';
		}
		return `${formatNumber(currentWeekTotal)} units this week • ${streakPercent}% weekly streak`;
	}

	const change = ((currentWeekTotal - previousWeekTotal) / previousWeekTotal) * 100;
	const sign = change >= 0 ? '+' : '';
	const trendText = change >= 0 ? 'going well' : 'not going well';
	return `${sign}${change.toFixed(1)}% vs last week • ${streakPercent}% weekly streak (${trendText})`;
}

async function initDashboardPage() {
	if (document.body.getAttribute('data-page') !== 'dashboard') {
		return;
	}
	await clearSalesBrowserCacheIfServerEmpty();

	const dashTraceEnabled = (() => {
		try {
			const q = new URLSearchParams(window.location.search);
			if (q.get('traceInv') === '1') localStorage.setItem('ww_trace_inventory', '1');
			if (q.get('traceInv') === '0') localStorage.removeItem('ww_trace_inventory');
			return localStorage.getItem('ww_trace_inventory') === '1';
		} catch (_e) {
			return false;
		}
	})();

	const dashTrace = (event, details) => {
		if (!dashTraceEnabled) return;
		const payload = details && typeof details === 'object' ? details : {};
		try {
			console.log('[DASH-TRACE]', new Date().toISOString(), event, payload);
		} catch (_e) { /* no-op */ }
	};

	dashTrace('init:start', { path: window.location.pathname, search: window.location.search });

	let selectedDashboardYear = null;
	const parseYearFromDateLike = (raw) => {
		const text = String(raw || '').trim();
		if (!text) return null;
		const iso = /^(\d{4})-(\d{2})/.exec(text);
		if (iso) return Number(iso[1]);
		const dt = new Date(text);
		if (isNaN(dt)) return null;
		return dt.getFullYear();
	};
	const isDateInSelectedDashboardYear = (raw) => {
		if (!selectedDashboardYear) return true;
		const y = parseYearFromDateLike(raw);
		return y === selectedDashboardYear;
	};
	const collectDashboardYears = () => {
		const years = new Set();
		years.add(new Date().getFullYear());
		recoverSalesMonthsFromStorage().forEach((month) => {
			if (/^\d{4}-\d{2}$/.test(month)) years.add(Number(month.slice(0, 4)));
		});
		const salesData = getAllSalesData();
		salesData.invoices.forEach((inv) => {
			const y = parseYearFromDateLike(inv.date);
			if (Number.isFinite(y)) years.add(y);
		});
		salesData.salesOrders.forEach((ord) => {
			const y = parseYearFromDateLike(ord.orderDate);
			if (Number.isFinite(y)) years.add(y);
		});
		try {
			const batches = JSON.parse(localStorage.getItem('ww_production_batches') || '[]');
			(batches || []).forEach((batch) => {
				const y = parseYearFromDateLike(batch.date || batch.addedDate);
				if (Number.isFinite(y)) years.add(y);
			});
		} catch (_e) { /* ignore */ }
		try {
			const accounting = JSON.parse(localStorage.getItem('ww_accounting_data_v2') || 'null');
			if (accounting && typeof accounting === 'object') {
				['ledger', 'cashbook', 'salaries', 'assets'].forEach((bucket) => {
					(accounting[bucket] || []).forEach((entry) => {
						const y = parseYearFromDateLike(entry.date || entry.month || entry.week);
						if (Number.isFinite(y)) years.add(y);
					});
				});
			}
		} catch (_e) { /* ignore */ }
		try {
			const purchase = JSON.parse(localStorage.getItem('ww_purchase_data_v2') || 'null');
			if (purchase && Array.isArray(purchase.purchaseOrders)) {
				purchase.purchaseOrders.forEach((po) => {
					const y = parseYearFromDateLike(po.date || po.expectedDate);
					if (Number.isFinite(y)) years.add(y);
				});
			}
		} catch (_e) { /* ignore */ }
		Object.keys(getDailyProductionLog()).forEach((dayKey) => {
			const y = parseYearFromDateLike(dayKey);
			if (Number.isFinite(y)) years.add(y);
		});
		if (years.size === 0) years.add(new Date().getFullYear());
		return Array.from(years).sort((a, b) => a - b);
	};

	// ── Build revenue/cost chart from sales + production + accounting data ──
	const buildRevenueData = () => {
		const salesData = getAllSalesData();
		const batches = JSON.parse(localStorage.getItem('ww_production_batches') || '[]');
		const purchaseData = JSON.parse(localStorage.getItem('ww_purchase_data_v2') || 'null');
		const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
		const byMonth = {};
		const ensureMonth = (key) => { if (!byMonth[key]) byMonth[key] = { revenue: 0, cost: 0 }; };
		const monthKeyFromDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

		// Revenue from invoices (paid only — consistent with Sales & Accounting pages)
		for (const inv of salesData.invoices) {
			if (inv.status !== 'paid') continue;
			const d = new Date(inv.date);
			if (isNaN(d)) continue;
			if (selectedDashboardYear && d.getFullYear() !== selectedDashboardYear) continue;
			const key = monthKeyFromDate(d);
			ensureMonth(key);
			byMonth[key].revenue += Number(inv.amount) || 0;
		}

		// Keep active sales months visible on the chart even when revenue is pending.
		for (const month of recoverSalesMonthsFromStorage()) {
			if (!/^\d{4}-\d{2}$/.test(month)) continue;
			if (selectedDashboardYear && Number(month.slice(0, 4)) !== selectedDashboardYear) continue;
			ensureMonth(month);
		}
		// (Sales orders mirror invoices — skip to avoid double-counting)
		// Production batch costs
		for (const b of batches) {
			const d = new Date(b.date);
			if (isNaN(d)) continue;
			if (selectedDashboardYear && d.getFullYear() !== selectedDashboardYear) continue;
			const key = monthKeyFromDate(d);
			ensureMonth(key);
			byMonth[key].cost += Number(b.cost) || 0;
		}
		// Accounting ledger expenses (operational costs, salaries mirrored to ledger)
		let acctData;
		try { acctData = JSON.parse(localStorage.getItem('ww_accounting_data_v2') || 'null'); } catch (_) { acctData = null; }
		if (acctData) {
			const expenseAccounts = ['Transport', 'Production', 'Maintenance', 'Utilities', 'Administration', 'Marketing', 'Salaries', 'Salaries & Wages'];
			for (const entry of (acctData.ledger || [])) {
				if (String(entry.desc || '').toLowerCase().includes('audit temp entry')) continue;
				if (!expenseAccounts.includes(entry.account)) continue;
				const d = new Date(entry.date);
				if (isNaN(d)) continue;
				if (selectedDashboardYear && d.getFullYear() !== selectedDashboardYear) continue;
				const key = monthKeyFromDate(d);
				ensureMonth(key);
				byMonth[key].cost += Number(entry.debit || entry.amount) || 0;
			}
		}

		// Purchase orders are operational cost drivers for the same dashboard period.
		if (purchaseData && Array.isArray(purchaseData.purchaseOrders)) {
			for (const po of purchaseData.purchaseOrders) {
				const d = new Date(po.date || po.expectedDate);
				if (isNaN(d)) continue;
				if (selectedDashboardYear && d.getFullYear() !== selectedDashboardYear) continue;
				const key = monthKeyFromDate(d);
				ensureMonth(key);
				const poAmount = Array.isArray(po.items) && po.items.length
					? po.items.reduce((sum, item) => sum + ((Number(item.qty) || 0) * (Number(item.unitCost) || 0)), 0)
					: (Number(po.amount) || 0);
				byMonth[key].cost += poAmount;
			}
		}

		const keys = Object.keys(byMonth).sort();
		return keys.map((key) => {
			const [year, month] = key.split('-');
			const mIdx = parseInt(month, 10) - 1;
			const pl = byMonth[key].revenue - byMonth[key].cost;
			const label = `${monthNames[mIdx]} ${year}`;
			return { month: label, revenue: byMonth[key].revenue, cost: byMonth[key].cost, profitLoss: pl };
		});
	};

	// ── Build daily sales from last 7 days of sales data ──
	const buildDailySales = () => {
		const salesData = getAllSalesData();
		const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
		const now = new Date();
		const buckets = {};
		for (let i = 6; i >= 0; i--) {
			const d = new Date(now);
			d.setDate(d.getDate() - i);
			const key = d.toISOString().slice(0, 10);
			buckets[key] = { label: dayLabels[d.getDay()], value: 0 };
		}
		for (const inv of salesData.invoices) {
			const d = new Date(inv.date);
			if (isNaN(d)) continue;
			if (selectedDashboardYear && d.getFullYear() !== selectedDashboardYear) continue;
			const key = d.toISOString().slice(0, 10);
			if (buckets[key]) {
				buckets[key].value += (inv.items || []).reduce((s, it) => s + it.qty, 0);
			}
		}

		let rows = Object.values(buckets);
		const hasActivity = rows.some((r) => r.value > 0);
		if (hasActivity) return rows;

		// If there is no activity in the last 7 calendar days, show the latest 7 active sales days.
		const activeMap = {};
		for (const inv of salesData.invoices) {
			const d = new Date(inv.date);
			if (isNaN(d)) continue;
			if (selectedDashboardYear && d.getFullYear() !== selectedDashboardYear) continue;
			const key = d.toISOString().slice(0, 10);
			const units = (inv.items || []).reduce((s, it) => s + (Number(it.qty) || 0), 0);
			activeMap[key] = (activeMap[key] || 0) + units;
		}

		const activeKeys = Object.keys(activeMap).sort().slice(-7);
		if (!activeKeys.length) return rows;

		rows = activeKeys.map((key) => {
			const d = new Date(key + 'T00:00:00');
			return { label: dayLabels[d.getDay()], value: activeMap[key] || 0 };
		});
		return rows;
	};

	// ── Count active customers (appearing more than 5 times) from sales data ──
	const countActiveCustomers = () => {
		const salesData = getAllSalesData();
		const counts = {};
		salesData.invoices.forEach((inv) => {
			const d = new Date(inv.date);
			if (selectedDashboardYear && (!isNaN(d) ? d.getFullYear() !== selectedDashboardYear : true)) return;
			if (inv.customer) { const k = inv.customer.toLowerCase().trim(); counts[k] = (counts[k] || 0) + 1; }
		});
		salesData.salesOrders.forEach((ord) => {
			const d = new Date(ord.orderDate);
			if (selectedDashboardYear && (!isNaN(d) ? d.getFullYear() !== selectedDashboardYear : true)) return;
			if (ord.customer) { const k = ord.customer.toLowerCase().trim(); counts[k] = (counts[k] || 0) + 1; }
		});
		return Object.values(counts).filter((c) => c > 5).length;
	};

	const renderDashboardYearSelector = () => {
		const yearBar = document.getElementById('dash-year-selector-bar');
		const yearSelect = document.getElementById('dash-year-select');
		if (!yearBar || !yearSelect) return;
		const years = collectDashboardYears();
		const shouldShowSelector = years.length > 1;
		if (!shouldShowSelector) {
			yearBar.style.display = 'none';
			selectedDashboardYear = null;
			return;
		}
		yearBar.style.display = 'flex';
		if (!selectedDashboardYear || !years.includes(selectedDashboardYear)) {
			const currentYear = new Date().getFullYear();
			selectedDashboardYear = years.includes(currentYear) ? currentYear : years[years.length - 1];
		}
		yearSelect.innerHTML = [...years].sort((a, b) => b - a).map((year) => `<option value="${year}">${year}</option>`).join('');
		yearSelect.value = String(selectedDashboardYear);
		if (!yearSelect.dataset.bound) {
			yearSelect.dataset.bound = '1';
			yearSelect.addEventListener('change', () => {
				const next = Number(yearSelect.value);
				selectedDashboardYear = Number.isFinite(next) ? next : null;
				refreshDashboardView();
			});
		}
	};

	const renderDashboardActivityFeed = (items) => {
		const feed = document.getElementById('dash-business-activity-feed');
		if (!feed) return;
		// Server-side /api/activity-log already returns fully-formed, correctly
		// attributed summaries (who did what, when — with sales+invoice pairs
		// already collapsed into one "sales record" count). Render the single most
		// recent summary as-is instead of re-deriving actor/action text client-side,
		// which is what previously produced "Unknown user" and inflated counts.
		const rows = Array.isArray(items) ? items.filter((row) => row && typeof row === 'object' && String(row.summary || '').trim()) : [];
		if (!rows.length) {
			feed.innerHTML = `<li class="dash-activity-empty">No recent activity</li>`;
			return;
		}
		const latest = rows[0];
		const summary = String(latest.summary || '').trim();
		const stamp = formatRelativeTime(String(latest.timestamp || ''));
		feed.innerHTML = `<li class="dash-activity-item"><div>${escapeHtml(summary)}</div>${stamp ? `<div class="dash-activity-meta">${escapeHtml(stamp)}</div>` : ''}</li>`;
	};

	const loadDashboardActivityFeed = async (force = false) => {
		const nowMs = Date.now();
		const fetchedAt = Number(window.__wwDashboardActivityFetchedAt || 0);
		if (!force && Array.isArray(window.__wwDashboardActivityItems) && nowMs - fetchedAt < 8000) {
			renderDashboardActivityFeed(window.__wwDashboardActivityItems);
			return;
		}
		try {
			const res = await fetch(API_BASE + '/api/activity-log?limit=12&logLimit=300', {
				credentials: 'include',
				cache: 'no-store',
			});
			if (!res.ok) throw new Error('activity-feed-fetch-failed');
			const json = await res.json();
			// NOTE: intentionally NOT merging in buildDashboardActivityFeedEntriesFromLocalAudit()
			// here. That local audit trail is derived by diffing raw record counts on this
			// browser after every save, which (a) has no reliable way to know who is signed
			// in if the user object hasn't loaded yet (-> "Unknown user"), and (b) double-counts
			// sales because one sale writes both an invoice row and a sales-order row to the
			// same payload (-> 4 invoices entered showing as 8). The server's /api/activity-log
			// is the single source of truth for this feed: it reads the real ActivityLog
			// collection, attributes every entry to the signed-in user, and already collapses
			// sale+invoice pairs into one correctly-counted "sales record" entry.
			const serverItems = Array.isArray(json?.items) ? json.items.filter((row) => row && String(row.summary || '').trim()) : [];
			window.__wwDashboardActivityItems = serverItems;
			window.__wwDashboardActivityFetchedAt = Date.now();
			renderDashboardActivityFeed(serverItems);
		} catch (_e) {
			renderDashboardActivityFeed(window.__wwDashboardActivityItems || []);
		}
	};

	const buildInvoiceRevenueByMonth = () => {
		const salesData = getAllSalesData();
		const byMonth = {};
		for (const inv of salesData.invoices) {
			if (inv.status !== 'paid') continue;
			const d = new Date(inv.date);
			if (isNaN(d)) continue;
			const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
			byMonth[key] = (byMonth[key] || 0) + (Number(inv.amount) || 0);
		}
		return Object.keys(byMonth).sort().map((key) => {
			const [year, month] = key.split('-');
			return {
				key,
				year: Number(year),
				month: Number(month),
				value: byMonth[key],
			};
		});
	};

	const parseYearlyMarketValues = (raw) => {
		const rows = [];
		if (!raw) return rows;

		if (Array.isArray(raw)) {
			for (const item of raw) {
				const year = Number(item && (item.year ?? item.period ?? item.label));
				const value = Number(item && (item.value ?? item.amount ?? item.total ?? item.revenue));
				if (Number.isFinite(year) && Number.isFinite(value)) rows.push({ year, value });
			}
		} else if (typeof raw === 'object') {
			for (const [yearKey, valueRaw] of Object.entries(raw)) {
				const year = Number(yearKey);
				const value = Number(valueRaw);
				if (Number.isFinite(year) && Number.isFinite(value)) rows.push({ year, value });
			}
		}

		return rows.sort((a, b) => a.year - b.year);
	};

	const getExplicitYearlyMarketValues = () => {
		try {
			const raw = JSON.parse(localStorage.getItem('ww_market_yearly_values') || 'null');
			return parseYearlyMarketValues(raw);
		} catch (_e) {
			return [];
		}
	};

	const calculateMarketGrowthRate = () => {
		const explicitYearly = getExplicitYearlyMarketValues();
		if (explicitYearly.length >= 2) {
			const current = explicitYearly[explicitYearly.length - 1];
			const previous = explicitYearly[explicitYearly.length - 2];
			if (previous.value > 0 && current.value > 0) {
				const growth = ((current.value - previous.value) / previous.value) * 100;
				return {
					value: growth,
					label: `${growth >= 0 ? '+' : ''}${growth.toFixed(1)}%`,
					meta: `${current.year} vs ${previous.year} from yearly values`,
					color: growth >= 0 ? 'green' : 'red',
				};
			}
		}

		const monthlyRevenue = buildInvoiceRevenueByMonth();
		const yearlyFromMonthly = monthlyRevenue.reduce((acc, row) => {
			acc[row.year] = (acc[row.year] || 0) + row.value;
			return acc;
		}, {});
		const derivedYears = Object.keys(yearlyFromMonthly).map(Number).sort((a, b) => a - b);

		if (derivedYears.length >= 2) {
			const currentYear = derivedYears[derivedYears.length - 1];
			const previousYear = derivedYears[derivedYears.length - 2];
			const currentValue = yearlyFromMonthly[currentYear] || 0;
			const previousValue = yearlyFromMonthly[previousYear] || 0;
			if (previousValue > 0 && currentValue > 0) {
				const growth = ((currentValue - previousValue) / previousValue) * 100;
				return {
					value: growth,
					label: `${growth >= 0 ? '+' : ''}${growth.toFixed(1)}%`,
					meta: `${currentYear} vs ${previousYear} derived from monthly values`,
					color: growth >= 0 ? 'green' : 'red',
				};
			}
		}

		if (monthlyRevenue.length >= 2) {
			const current = monthlyRevenue[monthlyRevenue.length - 1];
			const previous = monthlyRevenue[monthlyRevenue.length - 2];
			if (previous.value > 0 && current.value > 0) {
				const growth = ((current.value - previous.value) / previous.value) * 100;
				return {
					value: growth,
					label: `${growth >= 0 ? '+' : ''}${growth.toFixed(1)}%`,
					meta: `${current.key} vs ${previous.key} monthly fallback`,
					color: growth >= 0 ? 'green' : 'red',
				};
			}
		}

		return {
			value: null,
			label: 'N/A',
			meta: 'Need at least two periods with previous value > 0',
			color: 'yellow',
		};
	};

	let equipmentStatus = loadEquipmentFromStorage();
	dashTrace('equipment:cache-load', { count: Array.isArray(equipmentStatus) ? equipmentStatus.length : -1 });

	// Fetch fresh equipment from server and re-render when ready
	fetchEquipmentFromServer().then((serverEquipment) => {
		equipmentStatus = serverEquipment;
		dashTrace('equipment:fetch:done', { count: Array.isArray(serverEquipment) ? serverEquipment.length : -1 });
		setDashboardDataRefreshStamp(new Date().toISOString());
		renderDashboardEquipmentStatus();
	});

	const buildStockAlerts = () => {
		const liveRawMaterials = getLatestRawMaterialsSnapshot();
		if (liveRawMaterials.length) {
			return liveRawMaterials.map((m) => ({
				item: m.material || 'Raw Material',
				current: Number(m.quantity || 0),
				min: Number(m.minLevel || 0),
			}));
		}
		return [];
	};

	const inferDashboardFinishedMonth = (row) => {
		const raw = String((row && (row.date || row.addedDate)) || '').trim();
		if (/^\d{4}-\d{2}/.test(raw)) return raw.slice(0, 7);
		const d = new Date(raw);
		if (!isNaN(d)) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
		const now = new Date();
		return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
	};

	const collectDashboardFinishedProductsAcrossMonths = () => getCanonicalFinishedProductsAllMonths();

	const renderDashboardLiveSummary = () => {
		const dailyLog = getDailyProductionLog();
		const todayStr = getTodayDateStr();
		const batchLog = (() => {
			try {
				return JSON.parse(localStorage.getItem('ww_production_batches') || '[]').reduce((acc, batch) => {
					const dateKey = batch.date || batch.addedDate;
					if (!dateKey) return acc;
					acc[dateKey] = (acc[dateKey] || 0) + Number(batch.qty || 0);
					return acc;
				}, {});
			} catch (_e) {
				return {};
			}
		})();
		const productionLogAll = Object.keys(dailyLog).length ? dailyLog : batchLog;
		const productionLog = Object.entries(productionLogAll).reduce((acc, [dateKey, qty]) => {
			if (!isDateInSelectedDashboardYear(dateKey)) return acc;
			acc[dateKey] = qty;
			return acc;
		}, {});
		const finishedRows = collectDashboardFinishedProductsAcrossMonths();
		const finishedProductsTotal = finishedRows.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
		const finishedToday = finishedRows.reduce((sum, item) => {
			const rawDate = String(item.date || item.addedDate || '').trim();
			let dateKey = '';
			if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) dateKey = rawDate;
			else {
				const parsed = new Date(rawDate);
				if (!isNaN(parsed)) dateKey = parsed.toISOString().slice(0, 10);
			}
			if (!dateKey) return sum;
			if (dateKey !== todayStr) return sum;
			if (!isDateInSelectedDashboardYear(dateKey)) return sum;
			return sum + (Number(item.qty) || 0);
		}, 0);
		const logUnitsProduced = Object.values(productionLog).reduce((sum, value) => sum + (Number(value) || 0), 0);
		const totalUnitsProduced = finishedProductsTotal > 0 ? finishedProductsTotal : logUnitsProduced;
		const unitsProducedToday = finishedToday > 0 ? finishedToday : Number(productionLog[todayStr] || 0);
		const stockAlerts = buildStockAlerts();
		const stockAlertCount = stockAlerts.filter((a) => a.current < a.min).length;
		const stockCriticalCount = stockAlerts.filter((a) => a.current < a.min * 0.5).length;

		const salesData = getAllSalesData();
		const hasInvoiceData = salesData.invoices.some((invoice) => Number(invoice?.amount || 0) > 0);
		const revenueData = buildRevenueData();
		const totalRevenue = hasInvoiceData ? salesData.invoices.reduce((sum, invoice) => {
			if (!isDateInSelectedDashboardYear(invoice.date)) return sum;
			return invoice.status === 'paid' ? sum + (Number(invoice.amount) || 0) : sum;
		}, 0) : 0;
		const promoExpense = hasInvoiceData ? salesData.invoices.reduce((sum, invoice) => {
			if (!isDateInSelectedDashboardYear(invoice.date) || invoice.status !== 'paid') return sum;
			const rate = Number(invoice.rate || (invoice.items && invoice.items[0] ? invoice.items[0].unitPrice : 0) || 0);
			return sum + (Number(invoice.promo || 0) * rate);
		}, 0) : 0;
		const revenueMtd = revenueData.length > 0 ? revenueData[revenueData.length - 1].revenue : 0;
		const prevRevenue = revenueData.length > 1 ? revenueData[revenueData.length - 2].revenue : 0;
		const revChange = prevRevenue > 0 ? (((revenueMtd - prevRevenue) / prevRevenue) * 100).toFixed(1) : 0;
		const marketGrowth = hasInvoiceData ? calculateMarketGrowthRate() : {
			value: null,
			label: 'N/A',
			meta: 'No sales data yet',
			color: 'yellow',
		};
		const isCurrentYearView = !selectedDashboardYear || selectedDashboardYear === new Date().getFullYear();
		const unitsMeta = totalUnitsProduced > 0
			? (isCurrentYearView
				? `${formatNumber(unitsProducedToday)} produced today • ${calcWeeklyEfficiencyLabel(productionLog, todayStr)}`
				: `${formatNumber(totalUnitsProduced)} units in ${selectedDashboardYear}`)
			: 'No production data yet';

		const activeCustomers = countActiveCustomers();
		const todayPerformanceZone = getTodayProductionZone();

		const kpiCards = [
			{ icon: '<i class="fa-solid fa-cedi-sign"></i>', label: 'Total Revenue', value: formatCurrency(totalRevenue), meta: revenueMtd > 0 ? `${formatCurrency(revenueMtd)} latest month • ${revChange >= 0 ? '+' : ''}${revChange}% vs previous month` : 'No sales data yet', subMeta: hasInvoiceData && promoExpense > 0 ? `<span>Gross sales — promo booked as expense</span><span>Promo cost: ${formatCurrency(promoExpense)} (see Accounting)</span>` : '', color: 'blue', link: null },
			{ icon: '<i class="fa-solid fa-chart-line"></i>', label: 'Market Growth Rate', value: marketGrowth.label, meta: marketGrowth.meta, color: marketGrowth.color, link: null },
			{ icon: '<i class="fa-solid fa-box"></i>', label: 'Units Produced', value: formatNumber(totalUnitsProduced), meta: unitsMeta, color: 'green', link: null },
			{ icon: '<i class="fa-solid fa-industry"></i>', label: 'Daily Output', value: formatNumber(todayPerformanceZone.output), subtitle: 'bags/day', meta: `<span class="today-performance-badge ${todayPerformanceZone.badgeClass}">${todayPerformanceZone.label}</span><span>${todayPerformanceZone.text}</span>`, subMeta: `<span>Daily output: <strong>${formatNumber(todayPerformanceZone.output)}</strong> bags</span>`, color: todayPerformanceZone.key === 'critical' ? 'red' : todayPerformanceZone.key === 'acceptable' ? 'yellow' : 'green', link: null },
			{ icon: '<i class="fa-solid fa-users"></i>', label: 'Active Customers', value: formatNumber(activeCustomers), meta: activeCustomers > 0 ? 'Unique customers from sales' : 'No customers yet', color: 'purple', link: null },
			{ icon: '<i class="fa-solid fa-triangle-exclamation"></i>', label: 'Stock Alerts', value: String(stockAlertCount), meta: `${stockCriticalCount} critically low \u2014 needs reorder`, color: stockCriticalCount > 0 ? 'red' : 'yellow', link: `${resolvePageHref('inventory')}?tab=materials` },
		];

		// Fetch online store stats (non-blocking) with cache/throttle so dashboard refresh stays snappy.
		const applyOnlineStatsToDashboard = (stats) => {
			if (!stats) return;
			const onlineKpi = document.getElementById('kpi-online-orders');
			if (onlineKpi) {
				onlineKpi.querySelector('.kpi-value').textContent = String(stats.pendingOrders);
				onlineKpi.querySelector('.kpi-meta').textContent = `${stats.orderCount} total · ${stats.customerCount} customers`;
				const iconWrap = onlineKpi.querySelector('.kpi-icon-square');
				if (iconWrap) {
					iconWrap.classList.remove('red', 'green');
					iconWrap.classList.add(stats.pendingOrders > 0 ? 'red' : 'green');
				}
				return;
			}

			const kpiGrid = document.getElementById('dash-kpi-grid');
			if (!kpiGrid) return;
			const card = document.createElement('article');
			card.className = 'kpi-card-dashboard kpi-card-link';
			card.id = 'kpi-online-orders';
			card.setAttribute('role', 'link');
			card.setAttribute('tabindex', '0');
			card.setAttribute('data-kpi-link', 'invoices.html');
			card.style.cursor = 'pointer';
			card.innerHTML = `
				<div class="kpi-head">
					<div>
						<p class="kpi-label">Online Orders</p>
						<p class="kpi-value">${stats.pendingOrders}</p>
					</div>
					<div class="kpi-icon-square ${stats.pendingOrders > 0 ? 'red' : 'green'}"><i class="fa-solid fa-globe"></i></div>
				</div>
				<p class="kpi-meta">${stats.orderCount} total · ${stats.customerCount} customers</p>
			`;
			card.addEventListener('click', () => { window.location.href = resolvePageHref('invoices'); });
			kpiGrid.appendChild(card);
		};

		if (window.__wwDashboardOnlineStats) {
			Promise.resolve().then(() => applyOnlineStatsToDashboard(window.__wwDashboardOnlineStats));
		}
		const nowMs = Date.now();
		const lastFetchMs = Number(window.__wwDashboardOnlineStatsFetchedAt || 0);
		if (!window.__wwDashboardOnlineStatsInFlight && (nowMs - lastFetchMs > 15000)) {
			window.__wwDashboardOnlineStatsInFlight = true;
			// BUG FIX: this fetch was missing `credentials: 'include'`, unlike every
			// other authenticated call in this file. Relying on the browser's
			// same-origin default cookie behavior worked most of the time but was
			// the one inconsistent call site in the app — and /api/store/admin/stats
			// requires the ww_session cookie to return real numbers. Routed through
			// fetchWithRetry (silent, short timeout) so a slow/cold DB connection
			// doesn't leave the Online Orders KPI stuck at zero indefinitely.
			fetchWithRetry(API_BASE + '/api/store/admin/stats', {
				credentials: 'include',
				cache: 'no-store',
			}, { maxRetries: 2, baseDelayMs: 400, timeoutMs: 5000, silent: true })
				.then((r) => r.ok ? r.json() : null).then((stats) => {
				if (!stats) return;
				window.__wwDashboardOnlineStats = stats;
				window.__wwDashboardOnlineStatsFetchedAt = Date.now();
				applyOnlineStatsToDashboard(stats);
			}).catch(() => {
				/* keep dashboard responsive even if online stats API is unreachable */
			}).finally(() => {
				window.__wwDashboardOnlineStatsInFlight = false;
			});
		}

		const kpiGrid = document.getElementById('dash-kpi-grid');
		if (kpiGrid) {
			kpiGrid.innerHTML = kpiCards.map((kpi) => {
				const linkProps = kpi.link ? `role="link" tabindex="0" data-kpi-link="${kpi.link}" style="cursor:pointer;"` : '';
				return `
					<article class="kpi-card-dashboard${kpi.link ? ' kpi-card-link' : ''}" ${linkProps}>
						<div class="kpi-head">
							<div>
								<p class="kpi-label">${kpi.label}</p>
								<p class="kpi-value">${kpi.value}</p>
								${kpi.subtitle ? `<p class="kpi-subtitle">${kpi.subtitle}</p>` : ''}
							</div>
							<div class="kpi-icon-square ${kpi.color}">${kpi.icon}</div>
						</div>
						<p class="kpi-meta">${kpi.meta}</p>
						${kpi.subMeta ? `<p class="kpi-meta split-meta">${kpi.subMeta}</p>` : ''}
					</article>
				`;
			}).join('');
			kpiGrid.querySelectorAll('[data-kpi-link]').forEach((el) => {
				el.addEventListener('click', () => { window.location.href = el.getAttribute('data-kpi-link'); });
				el.addEventListener('keydown', (e) => {
					if (e.key === 'Enter' || e.key === ' ') {
						window.location.href = el.getAttribute('data-kpi-link');
					}
				});
			});
		}

		const alertFeed = document.getElementById('dash-alert-feed');
		if (alertFeed) {
			const criticalItems = stockAlerts.filter((a) => a.current < a.min * 0.5);
			const lowItems = stockAlerts.filter((a) => a.current >= a.min * 0.5 && a.current < a.min);
			const healthyItems = stockAlerts.filter((a) => a.current >= a.min);

			// Determine overall severity colour
			const bannerClass = criticalItems.length > 0 ? 'alert-banner-critical'
				: lowItems.length > 0 ? 'alert-banner-warning'
				: 'alert-banner-ok';
			const bannerIcon = criticalItems.length > 0 ? 'fa-circle-exclamation'
				: lowItems.length > 0 ? 'fa-triangle-exclamation'
				: 'fa-circle-check';
			const bannerText = criticalItems.length > 0
				? `${criticalItems.length} critical · ${lowItems.length} low · ${healthyItems.length} healthy`
				: lowItems.length > 0
				? `${lowItems.length} low stock · ${healthyItems.length} healthy`
				: `All ${healthyItems.length} materials at healthy levels`;

			const rows = stockAlerts.map((a) => {
				const isCritical = a.current < a.min * 0.5;
				const isLow = !isCritical && a.current < a.min;
				const rowClass = isCritical ? 'alert-row-critical' : isLow ? 'alert-row-warning' : 'alert-row-ok';
				const rowIcon = isCritical ? 'fa-circle-exclamation' : isLow ? 'fa-triangle-exclamation' : 'fa-circle-check';
				const level = isCritical ? 'Critical' : isLow ? 'Low' : 'Healthy';
				const pct = a.min > 0 ? Math.round((a.current / a.min) * 100) : 100;
				const barClass = isCritical ? 'alert-bar-critical' : isLow ? 'alert-bar-warning' : 'alert-bar-ok';
				return `
					<li class="alert-row ${rowClass}">
						<i class="fa-solid ${rowIcon} alert-row-icon"></i>
						<div class="alert-row-body">
							<div class="alert-row-top">
								<strong>${a.item}</strong>
								<span class="alert-level-badge alert-badge-${isCritical ? 'critical' : isLow ? 'warning' : 'ok'}">${level}</span>
							</div>
							<div class="alert-row-sub">${a.current} / ${a.min} units</div>
							<div class="alert-progress-track"><div class="alert-progress-bar ${barClass}" style="width:${Math.min(pct, 100)}%"></div></div>
						</div>
					</li>
				`;
			}).join('');

			const isOpen = alertFeed.dataset.open !== 'false'; // default open
			alertFeed.innerHTML = `
				<div class="alert-summary ${bannerClass}" id="dash-alert-summary" role="button" tabindex="0" aria-expanded="${isOpen}">
					<span class="alert-summary-left"><i class="fa-solid ${bannerIcon}"></i> ${bannerText}</span>
					<i class="fa-solid fa-chevron-down alert-chevron${isOpen ? ' open' : ''}"></i>
				</div>
				<ul class="alert-list${isOpen ? ' open' : ''}" id="dash-alert-list">${rows}</ul>
			`;

			const summary = document.getElementById('dash-alert-summary');
			const list = document.getElementById('dash-alert-list');
			const toggle = () => {
				const nowOpen = list.classList.toggle('open');
				alertFeed.dataset.open = String(nowOpen);
				summary.setAttribute('aria-expanded', String(nowOpen));
				summary.querySelector('.alert-chevron').classList.toggle('open', nowOpen);
			};
			summary.addEventListener('click', toggle);
			summary.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') toggle(); });
		}

		const stamp = document.getElementById('dash-timestamp');
		if (stamp) {
			renderLastSignedIn(stamp);
		}
		renderDashboardActivityFeed(window.__wwDashboardActivityItems || []);
	};

	renderDashboardYearSelector();
	renderDashboardLiveSummary();
	loadDashboardActivityFeed(true).catch(() => {});
	loadBulkFromServer([LAST_DATA_UPDATE_KEY, SALES_ADD_AUDIT_KEY, PRIVILEGED_ACTION_AUDIT_KEY])
		.then(() => {
			setDashboardDataRefreshStamp(new Date().toISOString());
			renderDashboardLiveSummary();
			return loadDashboardActivityFeed(true);
		})
		.catch(() => {});

	const revData = buildRevenueData();
	renderDashboardCharts(revData, buildDailySales());
	renderProfitLossChart(revData);

	const equipmentPanel = document.getElementById('dash-equipment-panel');
	const equipmentContent = document.getElementById('dash-equipment-content');
	const renderDashboardEquipmentStatus = () => {
		equipmentStatus = loadEquipmentFromStorage();
		dashTrace('equipment:render:start', { count: Array.isArray(equipmentStatus) ? equipmentStatus.length : -1 });
		if (!equipmentContent) {
			return;
		}
		const faultyList = equipmentStatus.filter((eq) => ['faulty', 'faulty_needs_repair'].includes(eq.status));
		const repairList = equipmentStatus.filter((eq) => eq.status === 'needs_repair');
		const allOperational = faultyList.length === 0 && repairList.length === 0;
		const criticalFault = faultyList.length > 2;

		if (equipmentPanel) {
			equipmentPanel.classList.remove('eq-panel-all-ok', 'eq-panel-critical');
			if (allOperational) equipmentPanel.classList.add('eq-panel-all-ok');
			else if (criticalFault) equipmentPanel.classList.add('eq-panel-critical');
		}

		const rowsMarkup = equipmentStatus.map((eq, idx) => {
			const issues = getEquipmentIssues(eq.status);
			const tone = getEquipmentWarningTone(eq.status);
			const statusOptions = [
				{ value: 'operational', label: 'Operational' },
				{ value: 'needs_repair', label: 'Needs Repair' },
				{ value: 'faulty', label: 'Faulty' },
				{ value: 'faulty_needs_repair', label: 'Faulty + Repair' },
			].map((o) => `<option value="${o.value}"${eq.status === o.value ? ' selected' : ''}>${o.label}</option>`).join('');
			const selectClass = eq.status === 'operational' ? 'eq-sel-ok' : eq.status === 'needs_repair' ? 'eq-sel-warning' : 'eq-sel-danger';
			return `
				<tr class="${isEquipmentWarningStatus(eq.status) ? `equipment-warning-row equipment-warning-row-${tone}` : ''}">
					<td>${eq.code}</td>
					<td>${renderEquipmentLabel(eq)}</td>
					<td>
						<select class="eq-status-select ${selectClass}" data-dash-eq-idx="${idx}">${statusOptions}</select>
					</td>
					<td><span class="badge ${issues === '-' ? 'badge-green' : issues === 'R' ? 'badge-yellow' : 'badge-red'}">${issues}</span></td>
					<td>${formatDateDisplay(eq.lastMaintenance)}</td>
					<td>${formatDateDisplay(eq.nextMaintenance)}</td>
				</tr>
			`;
		}).join('');

		// Build coloured per-type chips for the footer
		const operationalCount = equipmentStatus.filter((eq) => eq.status === 'operational').length;
		const faultyOnlyCount = equipmentStatus.filter((eq) => eq.status === 'faulty').length;
		const faultyRepairCount = equipmentStatus.filter((eq) => eq.status === 'faulty_needs_repair').length;
		const repairOnlyCount = equipmentStatus.filter((eq) => eq.status === 'needs_repair').length;

		const chips = [];
		if (faultyOnlyCount)   chips.push(`<span class="eq-footer-chip eq-chip-danger"><i class="fa-solid fa-circle-xmark"></i> ${faultyOnlyCount} Faulty</span>`);
		if (faultyRepairCount) chips.push(`<span class="eq-footer-chip eq-chip-danger"><i class="fa-solid fa-circle-xmark"></i> ${faultyRepairCount} Faulty + Repair</span>`);
		if (repairOnlyCount)   chips.push(`<span class="eq-footer-chip eq-chip-warning"><i class="fa-solid fa-triangle-exclamation"></i> ${repairOnlyCount} Needs Repair</span>`);
		if (operationalCount)  chips.push(`<span class="eq-footer-chip eq-chip-ok"><i class="fa-solid fa-circle-check"></i> ${operationalCount} Operational</span>`);

		const footerClass = faultyList.length > 0 ? 'eq-footer-danger' : repairList.length > 0 ? 'eq-footer-warning' : 'eq-footer-ok';

		equipmentContent.innerHTML = `
			<div class="eq-table-wrapper">
				<table class="data-table">
					<thead>
						<tr>
							<th>Code</th>
							<th>Equipment</th>
							<th>Status</th>
							<th>Issues</th>
							<th>Last Maintenance</th>
							<th>Next Maintenance</th>
						</tr>
					</thead>
					<tbody id="dash-equipment-tbody">${rowsMarkup}</tbody>
				</table>
			</div>
			<div class="eq-status-footer ${footerClass}">
				<span class="eq-footer-label"><i class="fa-solid fa-chart-simple"></i> ${equipmentStatus.length} machine${equipmentStatus.length !== 1 ? 's' : ''} total</span>
				<div class="eq-footer-chips">${chips.join('')}</div>
			</div>
		`;

		// Allow editing status directly from dashboard — changes sync back to inventory
		const dashTbody = document.getElementById('dash-equipment-tbody');
		if (dashTbody) {
			dashTbody.onchange = async (e) => {
				const sel = e.target.closest('select[data-dash-eq-idx]');
				if (!sel) return;
				const idx = Number(sel.dataset.dashEqIdx);
				if (!equipmentStatus[idx]) return;
				dashTrace('equipment:edit:change', { idx, nextStatus: sel.value, id: equipmentStatus[idx] && equipmentStatus[idx].id ? String(equipmentStatus[idx].id) : '' });
				equipmentStatus[idx].status = sel.value;
				const saved = await saveOneEquipmentToServer(equipmentStatus[idx]);
				dashTrace('equipment:edit:save-result', { idx, success: !!saved });
						if (!saved) {
							await syncEquipmentAcrossDevices();
							renderDashboardEquipmentStatus();
							return;
						}
						const syncedRows = await syncEquipmentAcrossDevices();
						if (Array.isArray(syncedRows)) {
							equipmentStatus = normalizeEquipmentRows(syncedRows);
						}
				saveEquipmentToStorage(equipmentStatus);
				renderDashboardEquipmentStatus();
			};
		}
		dashTrace('equipment:render:done', {
			count: equipmentStatus.length,
			faulty: equipmentStatus.filter((eq) => ['faulty', 'faulty_needs_repair'].includes(eq.status)).length,
			needsRepair: equipmentStatus.filter((eq) => eq.status === 'needs_repair').length,
		});
	};
	renderDashboardEquipmentStatus();

	const refreshDashboardView = async () => {
		dashTrace('refresh:start', { reason: 'dashboard-refresh' });
		await loadBulkFromServer([LAST_DATA_UPDATE_KEY, SALES_ADD_AUDIT_KEY, PRIVILEGED_ACTION_AUDIT_KEY]);
		await loadDashboardActivityFeed(true);
		await fetchEquipmentFromServer();
		setDashboardDataRefreshStamp(new Date().toISOString());
		renderDashboardYearSelector();
		const rd = buildRevenueData();
		renderDashboardLiveSummary();
		renderDashboardEquipmentStatus();
		renderDashboardCharts(rd, buildDailySales());
		renderProfitLossChart(rd);
		dashTrace('refresh:done', { equipmentCount: Array.isArray(equipmentStatus) ? equipmentStatus.length : -1 });
	};

	if (!window.__wwDashboardAutoRefreshTimer) {
		window.__wwDashboardAutoRefreshTimer = setInterval(() => {
			refreshDashboardView().catch(() => {});
		}, DASHBOARD_AUTO_REFRESH_INTERVAL_MS);
	}

	if (!window.__wwDashboardStorageBound) {
		window.__wwDashboardStorageBound = true;

		// Cross-tab: localStorage storage event
		window.addEventListener('storage', (event) => {
			dashTrace('sync:storage-event', { key: event && event.key ? String(event.key) : '' });
			const dashKeys = ['ww_raw_materials', 'ww_daily_production', 'ww_equipment', 'ww_production_batches', 'ww_accounting_data_v2', 'ww_purchase_data_v2', 'ww_market_yearly_values', LAST_DATA_UPDATE_KEY, SALES_ADD_AUDIT_KEY, PRIVILEGED_ACTION_AUDIT_KEY];
			if (dashKeys.includes(event.key) || (event.key && event.key.startsWith('ww_sales_'))) {
				refreshDashboardView();
			}
		});

		// Instant cross-tab via BroadcastChannel for sales updates
		try {
			const salesDashChannel = new BroadcastChannel('ww_sales_sync');
			salesDashChannel.onmessage = () => {
				refreshDashboardView();
			};
		} catch (_e) { /* ignore */ }

		// Instant cross-tab via BroadcastChannel (fires the moment inventory saves)
		try {
			const eqChannel = new BroadcastChannel('ww_equipment_sync');
			eqChannel.onmessage = async (e) => {
				dashTrace('sync:channel', { channel: 'ww_equipment_sync', type: e && e.data && e.data.type ? String(e.data.type) : '' });
				if (e.data && e.data.type === 'equipment_updated') {
					await fetchEquipmentFromServer();
					renderDashboardEquipmentStatus();
				}
			};
			window.__wwEqChannel = eqChannel;
		} catch (_e) { /* fallback to storage event */ }

		try {
			const rawChannel = new BroadcastChannel('ww_raw_materials_sync');
			rawChannel.onmessage = (e) => {
				if (e.data && e.data.type === 'raw_materials_updated') {
					refreshDashboardView();
				}
			};
			window.__wwRawChannel = rawChannel;
		} catch (_e) { /* fallback to storage event */ }

		// Instant cross-tab: accounting changes
		try {
			const acctChannel = new BroadcastChannel('ww_accounting_sync');
			acctChannel.onmessage = () => {
				refreshDashboardView();
			};
		} catch (_e) { /* fallback to storage event */ }

		// Instant cross-tab: purchase changes
		try {
			const purchChannel = new BroadcastChannel('ww_purchase_sync');
			purchChannel.onmessage = () => {
				refreshDashboardView();
			};
		} catch (_e) { /* fallback to storage event */ }

		const refreshOnFocus = () => {
			if (document.body.getAttribute('data-page') === 'dashboard') {
				refreshDashboardView();
			}
		};
		window.addEventListener('focus', refreshOnFocus);
		document.addEventListener('visibilitychange', () => {
			if (!document.hidden) refreshOnFocus();
		});
	}
	document.addEventListener('ww-refresh-page', refreshDashboardView);
}

async function initInventoryPage() {
	if (document.body.getAttribute('data-page') !== 'inventory') {
		return;
	}

	const userRole = await resolveCurrentUserRole();
	const canAdd = ['ceo', 'manager', 'supervisor'].includes(userRole);

	const invTraceEnabled = (() => {
		try {
			const q = new URLSearchParams(window.location.search);
			if (q.get('traceInv') === '1') localStorage.setItem('ww_trace_inventory', '1');
			if (q.get('traceInv') === '0') localStorage.removeItem('ww_trace_inventory');
			return localStorage.getItem('ww_trace_inventory') === '1';
		} catch (_e) {
			return false;
		}
	})();

	const invTrace = (event, details) => {
		if (!invTraceEnabled) return;
		const payload = details && typeof details === 'object' ? details : {};
		try {
			console.log('[INV-TRACE]', new Date().toISOString(), event, payload);
		} catch (_e) { /* no-op */ }
	};

	invTrace('init:start', { path: window.location.pathname, search: window.location.search });

	const INVENTORY_MONTHS_KEY = 'ww_inventory_months';
	const INVENTORY_MONTHLY_MIGRATED_KEY = 'ww_inventory_monthly_migrated_v1';
	const INVENTORY_FINISHED_REBUCKET_KEY = 'ww_inventory_finished_rebucket_v1';
	const inventoryMonthStorageKey = (month) => `ww_inventory_${month}`;
	const loadSyncedFinishedProducts = () => {
		try {
			const rows = JSON.parse(localStorage.getItem('ww_finished_products') || '[]');
			return Array.isArray(rows) ? rows : [];
		} catch (_e) {
			return [];
		}
	};
	const getInventoryMonths = () => {
		let fromIndex = [];
		try { fromIndex = JSON.parse(localStorage.getItem(INVENTORY_MONTHS_KEY) || '[]'); } catch (_e) { fromIndex = []; }
		const recovered = new Set(Array.isArray(fromIndex) ? fromIndex : []);
		for (let i = 0; i < localStorage.length; i += 1) {
			const key = localStorage.key(i);
			if (!key) continue;
			const match = /^ww_inventory_(\d{4}-\d{2})$/.exec(key);
			if (match && match[1]) recovered.add(match[1]);
		}
		const inferMonthFromRaw = (row) => {
			const raw = String((row && (row.date || row.addedDate || row.month)) || '').trim();
			const iso = raw.match(/^(\d{4}-\d{2})/);
			if (iso) return iso[1];
			const dmy = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
			if (dmy) {
				const m = Number(dmy[2]);
				let y = Number(dmy[3]);
				if (y < 100) y += 2000;
				if (m >= 1 && m <= 12 && y >= 2000) return `${y}-${String(m).padStart(2, '0')}`;
			}
			const d = raw ? new Date(raw) : null;
			if (d && !isNaN(d)) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
			return '';
		};
		for (const product of loadSyncedFinishedProducts()) {
			const month = inferMonthFromRaw(product);
			if (/^\d{4}-\d{2}$/.test(month)) recovered.add(month);
		}
		return Array.from(recovered).sort();
	};
	const saveInventoryMonths = (months) => {
		localStorage.setItem(INVENTORY_MONTHS_KEY, JSON.stringify(months));
	};
	const ensureInventoryMonthExists = (month) => {
		const months = getInventoryMonths();
		if (!months.includes(month)) {
			months.push(month);
			months.sort();
			saveInventoryMonths(months);
		}
	};
	// The month list is kept in the browser, so it has to be shared through the server,
	// otherwise other devices never learn that a month exists. Merges, never replaces.
	const syncInventoryMonthsIndex = async () => {
		let serverMonths = [];
		let serverHasList = false;
		try {
			const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
			const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : null;
			let res;
			try {
				res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(INVENTORY_MONTHS_KEY), { credentials: 'include', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
			} finally {
				if (timer) clearTimeout(timer);
			}
			if (!res.ok) return false;
			const json = await res.json();
			if (Array.isArray(json && json.data)) {
				serverHasList = true;
				serverMonths = json.data.map((m) => String(m)).filter((m) => /^\d{4}-\d{2}$/.test(m));
			}
		} catch (_e) {
			return false;
		}
		const merged = Array.from(new Set([...serverMonths, ...getInventoryMonths()])).sort();
		saveInventoryMonths(merged);
		const serverSorted = Array.from(new Set(serverMonths)).sort();
		if (serverHasList && merged.join(',') === serverSorted.join(',')) return true;
		try {
			return await putAppDataKeyToServer(INVENTORY_MONTHS_KEY, merged, false);
		} catch (_e) {
			return false;
		}
	};
	const hasAnyInventoryMonthPayload = () => {
		const months = getInventoryMonths();
		return months.some((m) => {
			try {
				const loaded = JSON.parse(localStorage.getItem(inventoryMonthStorageKey(m)) || 'null');
				return loaded && typeof loaded === 'object';
			} catch (_e) {
				return false;
			}
		});
	};
	await syncInventoryMonthsIndex();
	const now = new Date();
	const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
	const initialMonths = getInventoryMonths().filter((month) => month <= thisMonth);
	let currentInventoryMonth = thisMonth;
	ensureInventoryMonthExists(currentInventoryMonth);
	if (!initialMonths.includes(thisMonth)) await syncInventoryMonthsIndex();

	let rawMaterials = [];
	let finishedProducts = [];
	let equipment = [];
	let customers = [];

	const inferProductMonth = (row) => {
		const raw = String((row && (row.date || row.addedDate)) || '').trim();
		if (/^\d{4}-\d{2}/.test(raw)) return raw.slice(0, 7);
		const dmy = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
		if (dmy) {
			const day = Number(dmy[1]);
			const month = Number(dmy[2]);
			let year = Number(dmy[3]);
			if (year < 100) year += 2000;
			if (day >= 1 && day <= 31 && month >= 1 && month <= 12 && year >= 2000) {
				return `${year}-${String(month).padStart(2, '0')}`;
			}
		}
		if (raw) {
			const d = new Date(raw);
			if (!isNaN(d)) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
		}
		return thisMonth;
	};

	const collectAllFinishedProductsAcrossMonths = () => getCanonicalFinishedProductsAllMonths();

	const migrateLegacyInventoryMonthlyIfNeeded = () => {
		if (localStorage.getItem(INVENTORY_MONTHLY_MIGRATED_KEY) === '1') return;
		if (hasAnyInventoryMonthPayload()) {
			const legacyFinished = loadFinishedProductsFromStorage();
			const months = new Set(getInventoryMonths());
			for (const product of legacyFinished) {
				months.add(inferProductMonth(product));
			}
			saveInventoryMonths(Array.from(months).sort());
			localStorage.setItem(INVENTORY_MONTHLY_MIGRATED_KEY, '1');
			return;
		}

		const legacyRaw = loadRawMaterialsFromStorage();
		const legacyFinished = loadFinishedProductsFromStorage();
		const legacyEquipment = loadEquipmentFromStorage();
		const existingMonths = new Set(getInventoryMonths());
		const finishedByMonth = {};

		for (const product of legacyFinished) {
			const month = inferProductMonth(product);
			existingMonths.add(month);
			if (!finishedByMonth[month]) finishedByMonth[month] = [];
			finishedByMonth[month].push({ ...product });
		}

		if (!existingMonths.size) existingMonths.add(thisMonth);
		const months = Array.from(existingMonths).sort();
		saveInventoryMonths(months);

		for (const month of months) {
			const payload = {
				rawMaterials: month === thisMonth ? legacyRaw : [],
				finishedProducts: finishedByMonth[month] || [],
				equipment: month === thisMonth ? legacyEquipment : [],
				customers: [],
			};
			const monthKey = inventoryMonthStorageKey(month);
			localStorage.setItem(monthKey, JSON.stringify(payload));
			syncToServer(monthKey, payload);
		}

		localStorage.setItem(INVENTORY_MONTHLY_MIGRATED_KEY, '1');
	};

	const rebucketFinishedProductsByDateIfNeeded = () => {
		if (localStorage.getItem(INVENTORY_FINISHED_REBUCKET_KEY) === '1') return;

		let legacyAll = [];
		try {
			legacyAll = JSON.parse(localStorage.getItem('ww_finished_products') || '[]');
		} catch (_e) {
			legacyAll = [];
		}
		if (!Array.isArray(legacyAll) || !legacyAll.length) {
			localStorage.setItem(INVENTORY_FINISHED_REBUCKET_KEY, '1');
			return;
		}

		const byMonth = {};
		const months = new Set(getInventoryMonths());
		for (const product of legacyAll) {
			const month = inferProductMonth(product);
			months.add(month);
			if (!byMonth[month]) byMonth[month] = [];
			byMonth[month].push({ ...product, month });
		}

		const monthList = Array.from(months).sort();
		if (!monthList.length) {
			localStorage.setItem(INVENTORY_FINISHED_REBUCKET_KEY, '1');
			return;
		}

		saveInventoryMonths(monthList);
		for (const month of monthList) {
			let payload = null;
			try {
				payload = JSON.parse(localStorage.getItem(inventoryMonthStorageKey(month)) || 'null');
			} catch (_e) {
				payload = null;
			}
			const nextPayload = {
				rawMaterials: Array.isArray(payload?.rawMaterials) ? payload.rawMaterials : [],
				finishedProducts: byMonth[month] || [],
				equipment: Array.isArray(payload?.equipment) ? payload.equipment : [],
				customers: Array.isArray(payload?.customers) ? payload.customers : [],
			};
			const monthKey = inventoryMonthStorageKey(month);
			localStorage.setItem(monthKey, JSON.stringify(nextPayload));
			syncToServer(monthKey, nextPayload);
		}

		localStorage.setItem(INVENTORY_FINISHED_REBUCKET_KEY, '1');

		if (!monthList.includes(currentInventoryMonth)) {
			currentInventoryMonth = monthList[monthList.length - 1] || thisMonth;
		}
	};

	const persistInventoryMonthState = () => {
		invTrace('persist:start', {
			month: currentInventoryMonth,
			rawMaterials: Array.isArray(rawMaterials) ? rawMaterials.length : -1,
			finishedProducts: Array.isArray(finishedProducts) ? finishedProducts.length : -1,
			equipment: Array.isArray(equipment) ? equipment.length : -1,
			customers: Array.isArray(customers) ? customers.length : -1,
		});
		const payload = {
			rawMaterials: Array.isArray(rawMaterials) ? rawMaterials : [],
			finishedProducts: Array.isArray(finishedProducts) ? finishedProducts : [],
			equipment: Array.isArray(equipment) ? equipment : [],
			customers: Array.isArray(customers) ? customers : [],
		};
		const monthKey = inventoryMonthStorageKey(currentInventoryMonth);
		localStorage.setItem(monthKey, JSON.stringify(payload));
		syncToServer(monthKey, payload);

		// Keep legacy snapshot keys in sync for other modules.
		localStorage.setItem('ww_raw_materials', JSON.stringify(payload.rawMaterials));
		syncToServer('ww_raw_materials', payload.rawMaterials);
		const allFinishedProducts = collectAllFinishedProductsAcrossMonths();
		localStorage.setItem('ww_finished_products', JSON.stringify(allFinishedProducts));
		syncToServer('ww_finished_products', allFinishedProducts);
		rebuildDailyProductionLog(allFinishedProducts);
		// Keep global equipment cache from the live equipment array (server-backed).
		// Do not rely on stale monthly snapshots for this shared dataset.
		localStorage.setItem('ww_equipment', JSON.stringify(Array.isArray(equipment) ? equipment : []));

		try {
			const rawChannel = new BroadcastChannel('ww_raw_materials_sync');
			rawChannel.postMessage({ type: 'raw_materials_updated', month: currentInventoryMonth });
			rawChannel.close();
		} catch (_e) { /* noop */ }
		try {
			const finishedChannel = new BroadcastChannel('ww_finished_products_sync');
			finishedChannel.postMessage({ type: 'finished_products_updated', month: currentInventoryMonth });
			finishedChannel.close();
		} catch (_e) { /* noop */ }
		try {
			const equipmentChannel = new BroadcastChannel('ww_equipment_sync');
			equipmentChannel.postMessage({ type: 'equipment_updated', month: currentInventoryMonth });
			equipmentChannel.close();
		} catch (_e) { /* noop */ }
		invTrace('persist:done', { month: currentInventoryMonth, monthKey, finishedProducts: payload.finishedProducts.length, equipment: payload.equipment.length });
	};

	const loadInventoryMonthState = async (month) => {
		invTrace('month:load:start', { month });
		currentInventoryMonth = month;
		const syncedForMonth = loadSyncedFinishedProducts().filter((product) => inferProductMonth(product) === currentInventoryMonth);
		const monthKey = inventoryMonthStorageKey(month);
		let loaded = await loadFromServerForceFresh(monthKey);
		if (!loaded || typeof loaded !== 'object') {
			try {
				loaded = JSON.parse(localStorage.getItem(monthKey) || 'null');
			} catch (_e) {
				loaded = null;
			}
		}

		if (loaded && typeof loaded === 'object') {
			rawMaterials = Array.isArray(loaded.rawMaterials) ? loaded.rawMaterials : [];
			if (Array.isArray(loaded.finishedProducts) && loaded.finishedProducts.length > 0) {
				finishedProducts = loaded.finishedProducts;
			} else {
				finishedProducts = syncedForMonth;
			}
			equipment = Array.isArray(loaded.equipment) ? loaded.equipment : [];
			// Equipment is global data (same physical machines regardless of month),
			// so ALWAYS fetch fresh from the server — never trust the monthly snapshot
			// for it. Stale cache here was the main cause of edits going away on
			// refresh and the dashboard / inventory page showing different data.
			equipment = await fetchEquipmentFromServer();
			customers = Array.isArray(loaded.customers) ? loaded.customers : [];
			invTrace('month:load:from-storage', { month, rawMaterials: rawMaterials.length, finishedProducts: finishedProducts.length, equipment: equipment.length, customers: customers.length });
		} else {
			if (hasAnyInventoryMonthPayload()) {
				rawMaterials = [];
				finishedProducts = syncedForMonth;
				equipment = await fetchEquipmentFromServer();
				customers = [];
				persistInventoryMonthState();
				invTrace('month:load:new-empty-month', { month, finishedProducts: finishedProducts.length, equipment: equipment.length });
			} else {
				rawMaterials = loadRawMaterialsFromStorage();
				finishedProducts = loadFinishedProductsFromStorage();
				equipment = await fetchEquipmentFromServer();
				customers = [];
				persistInventoryMonthState();
				invTrace('month:load:legacy-bootstrap', { month, finishedProducts: finishedProducts.length, equipment: equipment.length });
			}
		}
		finishedProducts = sortRowsChronologically(finishedProducts, ['date', 'addedDate', 'createdAt']);
		invTrace('month:load:done', { month, rawMaterials: rawMaterials.length, finishedProducts: finishedProducts.length, equipment: equipment.length, customers: customers.length });
	};

	const monthSelect = document.getElementById('inv-month-select');
	const yearSelect = document.getElementById('inv-year-select');
	const yearLabel = document.getElementById('inv-year-label');
	const newMonthBtn = document.getElementById('inv-new-month-btn');
	let selectedInventoryYear = null;
	const renderInventoryMonthOptions = (options) => {
		const opts = options || {};
		if (!monthSelect) return;
		const currentMonthKey = getTodayDateStr().slice(0, 7);
		const allMonths = getInventoryMonths().filter((month) => month <= currentMonthKey);
		const years = [...new Set([
			new Date().getFullYear(),
			...allMonths.map((m) => Number(String(m).slice(0, 4))).filter(Number.isFinite),
		])].sort((a, b) => a - b);
		const hasMultiYear = years.length > 1;
		if (yearSelect && yearLabel) {
			yearSelect.style.display = hasMultiYear ? '' : 'none';
			yearLabel.style.display = hasMultiYear ? '' : 'none';
			if (hasMultiYear) {
				if (!selectedInventoryYear || !years.includes(selectedInventoryYear)) {
					selectedInventoryYear = Number(String(currentInventoryMonth || allMonths[allMonths.length - 1] || '').slice(0, 4)) || years[years.length - 1];
				}
				yearSelect.innerHTML = [...years].sort((a, b) => b - a).map((y) => `<option value="${y}">${y}</option>`).join('');
				yearSelect.value = String(selectedInventoryYear);
			} else {
				selectedInventoryYear = years[0] || null;
			}
		}
		const months = hasMultiYear
			? allMonths.filter((m) => Number(String(m).slice(0, 4)) === selectedInventoryYear)
			: allMonths;
		monthSelect.innerHTML = months.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join('');
		if (!months.includes(currentInventoryMonth) && months.length) currentInventoryMonth = months[months.length - 1];
		if (opts.preserveCurrent && currentInventoryMonth) monthSelect.value = currentInventoryMonth;
		else if (months.length) monthSelect.value = months.includes(currentInventoryMonth) ? currentInventoryMonth : months[months.length - 1];
	};

	migrateLegacyInventoryMonthlyIfNeeded();
	rebucketFinishedProductsByDateIfNeeded();
	await loadInventoryMonthState(currentInventoryMonth);
	renderInventoryMonthOptions();

	const nextNumericId = (rows) => rows.reduce((maxId, row) => Math.max(maxId, Number(row.id || 0)), 0) + 1;

	const bindStatsCardLink = (cardId, tabName, panelId) => {
		const card = document.getElementById(cardId);
		if (!card || card.dataset.bound === '1') {
			return;
		}
		const openTargetTab = () => {
			switchTab('inv', tabName);
			const tablePanel = document.getElementById(panelId);
			if (tablePanel) {
				tablePanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
			}
		};

		card.addEventListener('click', openTargetTab);
		card.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				openTargetTab();
			}
		});
		card.dataset.bound = '1';
	};

	const renderStats = () => {
		const lowCount = rawMaterials.filter((m) => m.quantity < m.minLevel).length;
		const criticalCount = rawMaterials.filter((m) => m.quantity < m.minLevel * 0.5).length;
		const rawMaterialUnits = rawMaterials.reduce((sum, m) => sum + Number(m.quantity || 0), 0);
		const finishedQty = finishedProducts.reduce((sum, p) => sum + Number(p.qty || 0), 0);
		const allFinishedRows = getCanonicalFinishedProductsAllMonths();
		const aggregateLabel = 'All months';
		const aggregateTotal = allFinishedRows.reduce((sum, p) => sum + (Number(p.qty) || 0), 0);
		const statsContainer = document.getElementById('inv-stats-row');
		if (statsContainer) {
			statsContainer.innerHTML = `
				<div class="stat-card stat-card-link" id="inv-raw-materials-card" role="button" tabindex="0" aria-label="Open raw materials table"><div class="s-icon"><i class="fa-solid fa-layer-group"></i></div><p class="s-label">Raw Materials</p><p class="s-value" id="inv-raw-materials-value">${rawMaterials.length}</p><p class="s-meta" id="inv-raw-materials-meta">${formatNumber(rawMaterialUnits)} total units in stock.</p></div>
				<div class="stat-card stat-card-link" id="inv-finished-products-card" role="button" tabindex="0" aria-label="Open finished products table"><div class="s-icon"><i class="fa-solid fa-box-open"></i></div><p class="s-label">Finished Products</p><p class="s-value">${formatNumber(finishedQty)}</p><p class="s-meta inv-total-caption">Total for ${monthLabel(currentInventoryMonth)}</p><div class="inv-overall-block"><p class="inv-overall-value">${formatNumber(aggregateTotal)}</p><p class="s-meta inv-total-caption">${aggregateLabel}</p></div></div>
				<a class="stat-card stat-card-link" id="inv-low-stock-card" href="dashboard.html#dash-stock-alerts-panel" aria-label="Open stock alerts on dashboard" style="text-decoration:none;color:inherit;display:block;"><div class="s-icon"><i class="fa-solid fa-triangle-exclamation"></i></div><p class="s-label">Low Stock</p><p class="s-value">${lowCount}</p><p class="s-meta">${criticalCount} critically low \u2014 needs reorder</p></a>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-users"></i></div><p class="s-label">Active Customers</p><p class="s-value">${customers.filter((c) => c.status === 'active').length}</p><p class="s-meta">Distribution partners</p></div>
			`;
		}
		bindStatsCardLink('inv-raw-materials-card', 'materials', 'inv-tab-materials');
		bindStatsCardLink('inv-finished-products-card', 'products', 'inv-tab-products');

		document.querySelectorAll('.table-add-btn').forEach((button) => {
			button.disabled = !canAdd;
			button.title = canAdd ? 'Add a new row' : 'You do not have permission to add rows';
		});
	};

	/* ── Inventory draft helpers — must be declared before the render functions below ── */
	const invDraftKey = (entity) => `ww_inv_modal_draft_${entity}`;
	const getInvDraft = (entity) => { try { return JSON.parse(localStorage.getItem(invDraftKey(entity))); } catch (_e) { return null; } };

	const renderMaterials = () => {
		const materialsBody = document.getElementById('inv-materials-tbody');
		if (!materialsBody) {
			return;
		}
		const matDraft = getInvDraft('material');
		const draftRow = matDraft ? `<tr class="draft-row"><td>${escapeHtml(matDraft.material || 'Unsaved material')}</td><td>${escapeHtml(matDraft.location || '')}</td><td>${escapeHtml(matDraft.quantity || '')}</td><td>${escapeHtml(matDraft.minLevel || '')}</td><td>${escapeHtml(matDraft.supplier || '')}</td><td>${escapeHtml(matDraft.restocked || '')}</td><td><span class="badge badge-orange">Draft</span></td><td><div class="row-actions"><button class="btn-edit inv-resume-draft-btn" data-draft-entity="material" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete inv-clear-draft-btn" data-draft-entity="material" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>` : '';
		materialsBody.innerHTML = draftRow + rawMaterials.map((m, idx) => {
			const isCritical = m.quantity < m.minLevel * 0.5;
			const isLow = m.quantity < m.minLevel;
			const statusLabel = isCritical ? 'Critical - Auto Reorder' : (isLow ? 'Low Stock' : 'Adequate');
			const statusIcon = isCritical
				? '<i class="fa-solid fa-triangle-exclamation"></i>'
				: isLow
					? '<i class="fa-solid fa-triangle-exclamation"></i>'
					: '<i class="fa-solid fa-circle-check"></i>';
			return `
				<tr>
					<td>${m.material}</td>
					<td>${m.location || '—'}</td>
					<td><input type="number" min="0" step="1" class="inv-num-input" data-mat-idx="${idx}" data-field="quantity" value="${Number(m.quantity || 0)}"></td>
					<td><input type="number" min="0" step="1" class="inv-num-input" data-mat-idx="${idx}" data-field="minLevel" value="${Number(m.minLevel || 0)}"></td>
					<td>${m.supplier}</td>
					<td>${m.restocked}</td>
					<td><span class="status-pill ${isCritical ? 'status-red' : isLow ? 'status-yellow' : 'status-green'}">${statusIcon} ${statusLabel}</span></td>
					<td><div class="row-actions"><button class="btn-edit inv-edit-btn" data-edit-entity="material" data-edit-idx="${idx}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete inv-delete-btn" data-delete-entity="material" data-delete-idx="${idx}"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			`;
		}).join('');

		materialsBody.onchange = (e) => {
			const input = e.target.closest('input[data-mat-idx][data-field]');
			if (!input) return;
			const idx = Number(input.dataset.matIdx);
			const field = input.dataset.field;
			if (!rawMaterials[idx] || !field) return;
			const nextVal = Math.max(0, Number(input.value || 0));
			rawMaterials[idx][field] = Number.isFinite(nextVal) ? nextVal : 0;
			persistInventoryMonthState();
			rerenderInventory();
		};

		const rawMaterialsValue = document.getElementById('inv-raw-materials-value');
		if (rawMaterialsValue) {
			rawMaterialsValue.textContent = String(materialsBody.querySelectorAll('tr').length);
		}
	};

	const renderProducts = () => {
		const productsBody = document.getElementById('inv-products-tbody');
		if (!productsBody) {
			return;
		}
		const prodDraft = getInvDraft('product');
		const draftRow = prodDraft ? `<tr class="draft-row"><td>${escapeHtml(prodDraft.product || 'Unsaved product')}</td><td>${escapeHtml(prodDraft.qty || '')}</td><td>${escapeHtml(prodDraft.location || '')}</td><td>${escapeHtml(prodDraft.date || '')}</td><td><span class="badge badge-orange">Draft</span></td><td><div class="row-actions"><button class="btn-edit inv-resume-draft-btn" data-draft-entity="product" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete inv-clear-draft-btn" data-draft-entity="product" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>` : '';
		productsBody.innerHTML = draftRow + finishedProducts.map((p, idx) => {
			const isReady = Number(p.qty || 0) > 0;
			const distributionLabel = isReady
				? '<i class="fa-solid fa-circle-check"></i> Ready for Sale'
				: 'In Production';
			const distributionClass = isReady ? 'status-green' : 'status-grey';
			return `
				<tr>
					<td>${p.product}</td>
					<td>${formatNumber(p.qty)}</td>
					<td>${p.location}</td>
					<td>${formatDateDisplay(p.date || p.addedDate)}</td>
					<td><span class="status-pill ${distributionClass}">${distributionLabel}</span></td>
					<td><div class="row-actions"><button class="btn-edit inv-edit-btn" data-edit-entity="product" data-edit-idx="${idx}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete inv-delete-btn" data-delete-entity="product" data-delete-idx="${idx}"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			`;
		}).join('');
	};

	const renderEquipment = () => {
		const equipmentBody = document.getElementById('inv-equipment-tbody');
		if (!equipmentBody) {
			return;
		}
		const eqDraft = getInvDraft('equipment');
		const eqDraftRow = eqDraft ? `<tr class="draft-row"><td>—</td><td>${escapeHtml(eqDraft.equipmentName || 'Unsaved equipment')}</td><td><span class="badge badge-orange">Draft</span></td><td>—</td><td>${escapeHtml(eqDraft.lastMaintenance || '')}</td><td>${escapeHtml(eqDraft.nextMaintenance || '')}</td><td><div class="row-actions"><button class="btn-edit inv-resume-draft-btn" data-draft-entity="equipment" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete inv-clear-draft-btn" data-draft-entity="equipment" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>` : '';
		equipmentBody.innerHTML = eqDraftRow + equipment.map((eq, idx) => {
			const issues = getEquipmentIssues(eq.status);
			const tone = getEquipmentWarningTone(eq.status);
			const statusOptions = [
				{ value: 'operational', label: 'Operational' },
				{ value: 'needs_repair', label: 'Needs Repair' },
				{ value: 'faulty', label: 'Faulty' },
				{ value: 'faulty_needs_repair', label: 'Faulty + Repair' },
			].map((o) => `<option value="${o.value}"${eq.status === o.value ? ' selected' : ''}>${o.label}</option>`).join('');
			const selectClass = eq.status === 'operational' ? 'eq-sel-ok' : eq.status === 'needs_repair' ? 'eq-sel-warning' : 'eq-sel-danger';
			return `
				<tr class="${isEquipmentWarningStatus(eq.status) ? `equipment-warning-row equipment-warning-row-${tone}` : ''}">
					<td>${eq.code}</td>
					<td>${renderEquipmentLabel(eq)}</td>
					<td>
						<select class="eq-status-select ${selectClass}" data-eq-idx="${idx}">${statusOptions}</select>
					</td>
					<td><span class="badge ${issues === '-' ? 'badge-green' : issues === 'R' ? 'badge-yellow' : 'badge-red'}">${issues}</span></td>
					<td>${formatDateDisplay(eq.lastMaintenance)}</td>
					<td>${formatDateDisplay(eq.nextMaintenance)}</td>
					<td><div class="row-actions"><button class="btn-edit inv-edit-btn" data-edit-entity="equipment" data-edit-idx="${idx}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete inv-delete-btn" data-delete-entity="equipment" data-delete-idx="${idx}"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			`;
		}).join('');

		// Delegated change handler — update status, save, re-render
		equipmentBody.onchange = (e) => {
			const sel = e.target.closest('select[data-eq-idx]');
			if (!sel) return;
			const idx = Number(sel.dataset.eqIdx);
			if (!equipment[idx]) return;
			equipment[idx].status = sel.value;
			saveOneEquipmentToServer(equipment[idx]);
			persistInventoryMonthState();
			rerenderInventory();
		};
	};

	const renderCustomers = () => {
		const customersBody = document.getElementById('inv-customers-tbody');
		if (!customersBody) {
			return;
		}
		const custDraft = getInvDraft('customer');
		const custDraftRow = custDraft ? `<tr class="draft-row"><td>${escapeHtml(custDraft.name || 'Unsaved customer')}</td><td>${escapeHtml(custDraft.contact || '')}</td><td>—</td><td>${escapeHtml(custDraft.lastOrder || '')}</td><td><span class="badge badge-orange">Draft</span></td><td><div class="row-actions"><button class="btn-edit inv-resume-draft-btn" data-draft-entity="customer" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete inv-clear-draft-btn" data-draft-entity="customer" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>` : '';
		customersBody.innerHTML = custDraftRow + customers.map((c, idx) => {
			return `
				<tr>
					<td>${c.name}</td>
					<td>${c.contact}</td>
					<td>${c.orders}</td>
					<td>${c.lastOrder}</td>
					<td><span class="status-dot ${statusDotClass(c.status)}"></span>${c.status === 'active' ? 'Active' : 'Inactive'}</td>
					<td><div class="row-actions"><button class="btn-edit inv-edit-btn" data-edit-entity="customer" data-edit-idx="${idx}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete inv-delete-btn" data-delete-entity="customer" data-delete-idx="${idx}"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			`;
		}).join('');
	};

	const renderDeviationAlert = () => {
		const deviationBox = document.getElementById('inv-deviation-box');
		if (!deviationBox) {
			return;
		}

		const faultyList = equipment.filter((eq) => ['faulty', 'faulty_needs_repair'].includes(eq.status));
		const repairList = equipment.filter((eq) => eq.status === 'needs_repair');
		const problemList = [...faultyList, ...repairList];

		deviationBox.classList.remove('danger-box', 'ok-box');
		deviationBox.style.display = 'block';

		if (!equipment.length) {
			deviationBox.style.display = 'none';
			return;
		}

		if (!problemList.length) {
			deviationBox.classList.add('ok-box');
			deviationBox.innerHTML = `
				<div class="deviation-head">
					<i class="fa-solid fa-circle-check"></i>
					<span>Equipment Status Summary</span>
				</div>
				<p>All ${equipment.length} machine${equipment.length > 1 ? 's' : ''} in the table ${equipment.length > 1 ? 'are' : 'is'} fully operational.</p>
			`;
			return;
		}

		deviationBox.classList.add('danger-box');
		deviationBox.innerHTML = `
			<div class="deviation-head danger-head">
				<i class="fa-solid fa-triangle-exclamation"></i>
				<span>Equipment Status Summary &mdash; ${problemList.length} machine${problemList.length > 1 ? 's' : ''} need${problemList.length === 1 ? 's' : ''} attention</span>
			</div>
			<div class="deviation-cards">
				${problemList.map((eq) => {
					const tone = getEquipmentWarningTone(eq.status);
					const label = getEquipmentStatusLabel(eq.status, true);
					return `
						<div class="deviation-card deviation-card-${tone}">
							<div class="deviation-card-left">
								<i class="fa-solid fa-triangle-exclamation"></i>
								<div>
									<strong>${eq.code} &mdash; ${eq.equipment}</strong>
									${eq.details ? `<span>${eq.details}</span>` : ''}
								</div>
							</div>
							<span class="deviation-badge deviation-badge-${tone}">${label}</span>
						</div>
					`;
				}).join('')}
			</div>
		`;
	};

	const rerenderInventory = () => {
		invTrace('render:rerender', { month: currentInventoryMonth, rawMaterials: rawMaterials.length, finishedProducts: finishedProducts.length, equipment: equipment.length, customers: customers.length });
		renderStats();
		renderMaterials();
		renderProducts();
		renderEquipment();
		renderCustomers();
		renderDeviationAlert();
	};

	// Do NOT save during init — would overwrite server data with empty localStorage

	rerenderInventory();

	if (monthSelect && !monthSelect.dataset.bound) {
		monthSelect.dataset.bound = '1';
		monthSelect.addEventListener('change', async () => {
			const nextMonth = String(monthSelect.value || '').trim();
			if (!/^\d{4}-\d{2}$/.test(nextMonth)) return;
			selectedInventoryYear = Number(nextMonth.slice(0, 4));
			ensureInventoryMonthExists(nextMonth);
			await loadInventoryMonthState(nextMonth);
			renderInventoryMonthOptions({ preserveCurrent: true });
			rerenderInventory();
		});
	}
	if (yearSelect && !yearSelect.dataset.bound) {
		yearSelect.dataset.bound = '1';
		yearSelect.addEventListener('change', async () => {
			const nextYear = Number(yearSelect.value);
			if (!Number.isFinite(nextYear)) return;
			selectedInventoryYear = nextYear;
			const currentMonthKey = getTodayDateStr().slice(0, 7);
			const monthsForYear = getInventoryMonths().filter((m) => m <= currentMonthKey && Number(String(m).slice(0, 4)) === selectedInventoryYear);
			if (!monthsForYear.length) return;
			await loadInventoryMonthState(monthsForYear[monthsForYear.length - 1]);
			renderInventoryMonthOptions({ preserveCurrent: true });
			rerenderInventory();
		});
	}
	if (newMonthBtn && !newMonthBtn.dataset.bound) {
		newMonthBtn.dataset.bound = '1';
		let invNewMonthInFlight = false;
		newMonthBtn.addEventListener('click', async () => {
			if (invNewMonthInFlight) {
				showToast('Please wait, the last month is still being saved.', 'info', 'fa-circle-info', 4000);
				return;
			}
			const now0 = new Date();
			const input = window.prompt('Enter the month as YYYY-MM (for example 2026-07):', currentInventoryMonth);
			if (input === null) return; // cancelled, nothing to report

			const month = String(input).trim();
			if (!month) {
				showToast('No month was entered. Type it as year-month, like 2026-07.', 'warning', 'fa-triangle-exclamation', 6000);
				return;
			}
			if (!/^\d{4}-\d{2}$/.test(month)) {
				showToast(`"${month}" is not a valid month format. Use YYYY-MM, like 2026-07.`, 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}
			const yearNum = Number(month.slice(0, 4));
			const monthNum = Number(month.slice(5, 7));
			if (monthNum < 1 || monthNum > 12) {
				showToast(`"${month.slice(5, 7)}" is not a real month. The month part must be 01 to 12.`, 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}
			if (month > getTodayDateStr().slice(0, 7)) {
				showToast('Future months appear automatically when the month begins. You can add the current month or a past month.', 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}
			if (yearNum < 2020 || yearNum > now0.getFullYear() + 1) {
				showToast(`The year ${yearNum} looks wrong. Please check it and try again.${isLimitedRole() ? ' If it is correct, please contact the CEO.' : ''}`, 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}

			try { if (window.wwMonthManager) await window.wwMonthManager.reopenMonth(month); } catch (_e) { /* ignore */ }
			const monthKey = inventoryMonthStorageKey(month);
			const hadMonthLocally = getInventoryMonths().includes(month);
			const previousMonthsIndex = localStorage.getItem(INVENTORY_MONTHS_KEY);
			const previousMonthPayload = localStorage.getItem(monthKey);
			const goToMonth = async () => {
				selectedInventoryYear = yearNum;
				await loadInventoryMonthState(month);
				renderInventoryMonthOptions({ preserveCurrent: true });
				rerenderInventory();
			};

			invNewMonthInFlight = true;
			newMonthBtn.disabled = true;
			try {
				if (hadMonthLocally) {
					ensureInventoryMonthExists(month);
					await goToMonth();
					showToast(`${monthLabel(month)} already exists. Switched to it.`, 'info', 'fa-circle-info', 4000);
					return;
				}

				// Ask the server first, so a month created on another device is opened, never overwritten.
				let existsOnServer = false;
				try {
					const res = await fetch(API_BASE + '/api/app-data/' + encodeURIComponent(monthKey), { credentials: 'include', cache: 'no-store' });
					if (!res.ok) {
						let payload = {};
						try { payload = await res.clone().json(); } catch (_e) { /* no JSON body */ }
						showToast(friendlyErrorMessage(`add ${monthLabel(month)}`, { status: res.status, code: payload && payload.code, message: payload && payload.message }), 'error', 'fa-circle-exclamation', 10000);
						return;
					}
					const json = await res.json();
					existsOnServer = !!(json && json.data !== null && json.data !== undefined);
				} catch (netErr) {
					showToast(friendlyErrorMessage(`add ${monthLabel(month)}`, { status: 0, message: netErr && netErr.message }), 'error', 'fa-circle-exclamation', 10000);
					return;
				}

				if (existsOnServer) {
					ensureInventoryMonthExists(month);
					syncInventoryMonthsIndex().catch(() => {});
					await goToMonth();
					showToast(`${monthLabel(month)} already exists. Switched to it.`, 'info', 'fa-circle-info', 4000);
					return;
				}

				// A month only truly exists once its data is saved on the server, so save it now and wait.
				const emptyPayload = { rawMaterials: [], finishedProducts: [], equipment: [], customers: [] };
				// Our own message is shown below, so mute the generic background one.
				window.__wwLastSyncToastMs = Date.now();
				const saved = await syncToServer(monthKey, emptyPayload);
				if (!saved) {
					const info = window.__wwLastSyncError || { status: 0 };
					showToast(friendlyErrorMessage(`add ${monthLabel(month)}`, info), 'error', 'fa-circle-exclamation', 10000);
					return;
				}
				localStorage.setItem(monthKey, JSON.stringify(emptyPayload));
				ensureInventoryMonthExists(month);
				const listShared = await syncInventoryMonthsIndex();
				await goToMonth();
				persistInventoryMonthState(); // same follow-up the old flow did for a brand-new month
				if (listShared) {
					showToast(`${monthLabel(month)} added.`, 'success', 'fa-circle-check', 4000);
				} else {
					showToast(`${monthLabel(month)} was added, but other devices may not see it yet. It will be shared the next time the Inventory page is opened with a good connection.${isLimitedRole() ? ' If it still does not show, please contact the CEO.' : ''}`, 'warning', 'fa-triangle-exclamation', 10000);
				}
			} catch (err) {
				// Undo any local trace so the month does not appear to exist, then vanish on refresh.
				if (!hadMonthLocally) {
					try {
						if (previousMonthsIndex === null) localStorage.removeItem(INVENTORY_MONTHS_KEY);
						else localStorage.setItem(INVENTORY_MONTHS_KEY, previousMonthsIndex);
						if (previousMonthPayload === null) localStorage.removeItem(monthKey);
						else localStorage.setItem(monthKey, previousMonthPayload);
					} catch (_e) { /* ignore */ }
				}
				console.error('[Inventory] New month failed:', err);
				showToast(friendlyErrorMessage(`add ${monthLabel(month)}`, { status: 0, message: err && err.message }), 'error', 'fa-circle-exclamation', 10000);
			} finally {
				invNewMonthInFlight = false;
				newMonthBtn.disabled = false;
			}
		});
	}

	// Auto-switch to tab from URL ?tab= param (e.g. dashboard Stock Alerts link)
	const tabParam = new URLSearchParams(window.location.search).get('tab');
	if (tabParam && document.getElementById(`inv-tab-${tabParam}`)) {
		switchTab('inv', tabParam);
		document.getElementById(`inv-tab-${tabParam}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
	}

	const todayForInput = getTodayDateStr();

	const MODAL_CONFIGS = {
		material: {
			title: 'Add Raw Material',
			fields: [
				{ id: 'material', label: 'Material Name', type: 'text', required: true },
				{ id: 'location', label: 'Location', type: 'text', placeholder: 'Tema community 25' },
				{ id: 'quantity', label: 'In Stock', type: 'number', min: '0', required: true },
				{ id: 'minLevel', label: 'Minimum Level', type: 'number', min: '0', required: true },
				{ id: 'supplier', label: 'Supplier', type: 'text', placeholder: 'N/A' },
				{ id: 'restocked', label: 'Last Restocked', type: 'date', defaultValue: todayForInput, required: true },
			],
		},
		product: {
			title: 'Add Finished Product',
			fields: [
				{ id: 'product', label: 'Product Name', type: 'select', required: true, options: ['Mobile water (500ML)'] },
				{ id: 'qty', label: 'Quantity', type: 'number', min: '0', required: true },
				{ id: 'location', label: 'Location', type: 'text', placeholder: 'Warehouse A' },
				{ id: 'date', label: 'Date', type: 'date', defaultValue: todayForInput, required: true },
			],
		},
		equipment: {
			title: 'Add Equipment',
			fields: [
				{ id: 'equipmentName', label: 'Equipment Name', type: 'text', required: true },
				{ id: 'details', label: 'Details', type: 'text' },
				{ id: 'lastMaintenance', label: 'Last Maintenance Date', type: 'date', defaultValue: todayForInput, required: true },
				{ id: 'nextMaintenance', label: 'Next Maintenance Date', type: 'date', required: true },
			],
		},
		customer: {
			title: 'Add Customer',
			fields: [
				{ id: 'name', label: 'Customer Name', type: 'text', required: true },
				{ id: 'contact', label: 'Contact', type: 'text', placeholder: '000-000-0000' },
				{ id: 'lastOrder', label: 'Last Order Date', type: 'date' },
			],
		},
	};

	const addModal = document.getElementById('inv-add-modal');
	const modalTitle = document.getElementById('inv-modal-title');
	const modalFieldsEl = document.getElementById('inv-modal-fields');
	const modalForm = document.getElementById('inv-add-form');
	let currentEntity = null;
	let editingIdx = -1;

	/* clearInvDraft / saveInvDraft / restoreInvDraft — invDraftKey and getInvDraft already declared above */
	const clearInvDraft = (entity) => { localStorage.removeItem(invDraftKey(entity)); };
	const saveInvDraft = (entity) => {
		const config = MODAL_CONFIGS[entity];
		if (!config) return;
		const data = {};
		config.fields.forEach((f) => {
			const el = document.getElementById(`inv-field-${f.id}`);
			if (el) data[f.id] = el.value;
		});
		localStorage.setItem(invDraftKey(entity), JSON.stringify(data));
	};
	const restoreInvDraft = (entity) => {
		const draft = getInvDraft(entity);
		if (!draft) return;
		const config = MODAL_CONFIGS[entity];
		if (!config) return;
		config.fields.forEach((f) => {
			const el = document.getElementById(`inv-field-${f.id}`);
			if (el && draft[f.id] !== undefined) el.value = draft[f.id];
		});
	};
	const bindInvModalLiveHandlers = () => {
		if (!modalFieldsEl || !currentEntity) return;
		modalFieldsEl.querySelectorAll('input, select, textarea').forEach((el) => {
			el.addEventListener('input', () => { if (editingIdx < 0) saveInvDraft(currentEntity); }, { passive: true });
		});
	};


	const closeModal = (skipDraft = false) => {
		invTrace('modal:close', { entity: currentEntity, editingIdx, skipDraft: !!skipDraft });
		const savedEntity = currentEntity;
		const wasAdding = editingIdx < 0;
		if (!skipDraft && wasAdding && savedEntity) saveInvDraft(savedEntity);
		if (addModal) addModal.style.display = 'none';
		if (modalForm) modalForm.reset();
		currentEntity = null;
		editingIdx = -1;
		if (wasAdding && savedEntity) rerenderInventory();
	};

	window.addEventListener('beforeunload', () => { if (editingIdx < 0 && currentEntity) saveInvDraft(currentEntity); });

	const openModal = (entity, editIndex, resumeDraft = false) => {
		invTrace('modal:open', { entity, editIndex: typeof editIndex === 'number' ? editIndex : -1, resumeDraft: !!resumeDraft });
		const config = MODAL_CONFIGS[entity];
		if (!config || !addModal) return;
		currentEntity = entity;
		editingIdx = typeof editIndex === 'number' ? editIndex : -1;
		if (modalTitle) modalTitle.textContent = editingIdx >= 0 ? config.title.replace('Add', 'Edit') : config.title;
		if (modalFieldsEl) {
			modalFieldsEl.innerHTML = config.fields.map((f) => {
				if (f.type === 'select') {
					return `
						<div class="inv-modal-field">
							<label for="inv-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label>
							<select id="inv-field-${f.id}" name="${f.id}" ${f.required ? 'required' : ''}>
								${(Array.isArray(f.options) ? f.options : []).map((o) => `<option value="${o}"${f.defaultValue !== undefined && String(f.defaultValue) === String(o) ? ' selected' : ''}>${o}</option>`).join('')}
							</select>
						</div>
					`;
				}
				return `
					<div class="inv-modal-field">
						<label for="inv-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label>
						<input
							id="inv-field-${f.id}"
							type="${f.type}"
							name="${f.id}"
							${f.required ? 'required' : ''}
							${f.min !== undefined ? `min="${f.min}"` : ''}
							${f.placeholder ? `placeholder="${f.placeholder}"` : ''}
							${f.defaultValue ? `value="${f.defaultValue}"` : ''}
						>
					</div>
				`;
			}).join('');
		}
		/* Pre-fill when editing */
		if (editingIdx >= 0) {
			let row;
			if (entity === 'material') row = rawMaterials[editingIdx];
			else if (entity === 'product') row = finishedProducts[editingIdx];
			else if (entity === 'equipment') row = equipment[editingIdx];
			else if (entity === 'customer') row = customers[editingIdx];
			if (row) {
				config.fields.forEach((f) => {
					const el = document.getElementById(`inv-field-${f.id}`);
					if (!el) return;
					if (entity === 'equipment' && f.id === 'equipmentName') el.value = row.equipment || '';
					else if (row[f.id] !== undefined) el.value = row[f.id];
				});
			}
		}
		if (resumeDraft) restoreInvDraft(entity);
		addModal.style.display = 'flex';
		const firstInput = modalFieldsEl && modalFieldsEl.querySelector('input, select');
		if (firstInput) firstInput.focus();
		bindInvModalLiveHandlers();
	};

	document.getElementById('inv-modal-close')?.addEventListener('click', closeModal);
	document.getElementById('inv-modal-cancel')?.addEventListener('click', closeModal);
	addModal?.addEventListener('click', (e) => { if (e.target === addModal) closeModal(); });

	if (modalForm && !modalForm.dataset.bound) {
		modalForm.dataset.bound = '1';
		modalForm.addEventListener('submit', guardSubmit(async (event) => {
			event.preventDefault();
			if (!currentEntity) return;
			invTrace('modal:submit:start', { entity: currentEntity, editingIdx, month: currentInventoryMonth });

			const getValue = (id) => {
				const el = document.getElementById(`inv-field-${id}`);
				return el ? el.value.trim() : '';
			};
			const getNum = (id) => {
				const v = Number(getValue(id));
				return Number.isFinite(v) && v >= 0 ? v : 0;
			};
			const validateInventoryEntryMonth = (fieldId, dateValue, fieldLabel) => {
				return validateIsoDateForLockedMonth(dateValue, currentInventoryMonth, {
					fieldId,
					fieldLabel,
					inputId: `inv-field-${fieldId}`,
					mismatchSummary: `Entries in this inventory month must use a ${monthLabel(resolveLockedEntryMonth(currentInventoryMonth))} date.`,
					notify: true,
				});
			};

			if (currentEntity === 'material') {
				const material = getValue('material');
				if (!material) return;
				const restockedDate = getValue('restocked') || todayForInput;
				if (!validateInventoryEntryMonth('restocked', restockedDate, 'Last Restocked date')) return;
				if (editingIdx >= 0 && rawMaterials[editingIdx]) {
					rawMaterials[editingIdx].material = material;
					rawMaterials[editingIdx].location = getValue('location') || '';
					rawMaterials[editingIdx].quantity = getNum('quantity');
					rawMaterials[editingIdx].minLevel = getNum('minLevel');
					rawMaterials[editingIdx].supplier = getValue('supplier') || 'N/A';
					rawMaterials[editingIdx].restocked = restockedDate;
				} else {
					rawMaterials.push({
						id: nextNumericId(rawMaterials),
						material,
						location: getValue('location') || '',
						quantity: getNum('quantity'),
						minLevel: getNum('minLevel'),
						supplier: getValue('supplier') || 'N/A',
						restocked: restockedDate,
					});
				}
				persistInventoryMonthState();
			}

			if (currentEntity === 'product') {
				const product = getValue('product');
				if (!product) return;
				const productDate = getValue('date') || getTodayDateStr();
				if (!validateInventoryEntryMonth('date', productDate, 'Product date')) return;
				invTrace('product:submit', { mode: editingIdx >= 0 ? 'edit' : 'add', editingIdx, beforeCount: finishedProducts.length, product });
				if (editingIdx >= 0 && finishedProducts[editingIdx]) {
					finishedProducts[editingIdx].product = product;
					finishedProducts[editingIdx].qty = getNum('qty');
					finishedProducts[editingIdx].location = getValue('location') || 'Warehouse A';
					finishedProducts[editingIdx].date = productDate;
				} else {
					finishedProducts.push({
						id: nextNumericId(finishedProducts),
						product,
						qty: getNum('qty'),
						location: getValue('location') || 'Warehouse A',
						date: productDate,
						status: 'ready for sale',
						addedDate: getTodayDateStr(),
					});
				}
				persistInventoryMonthState();
				invTrace('product:submit:done', { afterCount: finishedProducts.length, month: currentInventoryMonth });
			}

			if (currentEntity === 'equipment') {
				const equipmentName = getValue('equipmentName');
				if (!equipmentName) return;
				const lastMaintenanceDate = getValue('lastMaintenance') || todayForInput;
				const nextMaintenanceDate = getValue('nextMaintenance') || todayForInput;
				if (!validateInventoryEntryMonth('lastMaintenance', lastMaintenanceDate, 'Last maintenance date')) return;
				if (!validateInventoryEntryMonth('nextMaintenance', nextMaintenanceDate, 'Next maintenance date')) return;
				invTrace('equipment:submit', { mode: editingIdx >= 0 ? 'edit' : 'add', editingIdx, beforeCount: equipment.length, equipmentName });
				if (editingIdx >= 0 && equipment[editingIdx]) {
					equipment[editingIdx].equipment = equipmentName;
					equipment[editingIdx].details = getValue('details');
					equipment[editingIdx].lastMaintenance = lastMaintenanceDate;
					equipment[editingIdx].nextMaintenance = nextMaintenanceDate;
					const saved = await saveOneEquipmentToServer(equipment[editingIdx]);
					invTrace('equipment:submit:edit:server-save', {
						success: !!saved,
						id: equipment[editingIdx] && equipment[editingIdx].id ? String(equipment[editingIdx].id) : '',
					});
				} else {
					const code = `EQ-${String(equipment.length + 101).padStart(3, '0')}`;
					const newEq = {
						code,
						equipment: equipmentName,
						details: getValue('details'),
						status: 'operational',
						lastMaintenance: lastMaintenanceDate,
						nextMaintenance: nextMaintenanceDate,
					};
					equipment.push(newEq);
					rerenderInventory();
					try {
						const r = await fetch(API_BASE + '/api/factory-equipment', {
							method: 'POST', credentials: 'include',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ ...newEq, __source: getSyncSourceMeta() }),
						});
						if (r.ok) {
							const result = await r.json();
							if (result && result.id) newEq.id = result.id;
						} else {
							let info = {};
							try { info = await r.json(); } catch (_e) { /* no JSON body */ }
							showDeleteToast(friendlyErrorMessage('save the new equipment', { status: r.status, code: info && info.code, message: info && info.message }));
						}
					} catch (_err) {
						showDeleteToast(friendlyErrorMessage('save the new equipment', { status: 0 }));
					}
				}
				persistInventoryMonthState();
				invTrace('equipment:submit:done', { afterCount: equipment.length, month: currentInventoryMonth });
			}

			if (currentEntity === 'customer') {
				const name = getValue('name');
				if (!name) return;
				const lastOrderDate = getValue('lastOrder');
				if (lastOrderDate && !validateInventoryEntryMonth('lastOrder', lastOrderDate, 'Last order date')) return;
				if (editingIdx >= 0 && customers[editingIdx]) {
					customers[editingIdx].name = name;
					customers[editingIdx].contact = getValue('contact') || '000-000-0000';
					customers[editingIdx].lastOrder = lastOrderDate || '-';
				} else {
					customers.push({
						id: nextNumericId(customers),
						name,
						contact: getValue('contact') || '000-000-0000',
						orders: 0,
						lastOrder: lastOrderDate || '-',
						status: 'active',
					});
				}
			}

			persistInventoryMonthState();
			const submittedEntity = currentEntity;
			clearInvDraft(submittedEntity);
			closeModal(true);
			rerenderInventory();
			invTrace('modal:submit:done', { entity: submittedEntity, month: currentInventoryMonth });
		}, 'Saving…'));
	}

	if (!document.__wwInventoryBound) {
		document.__wwInventoryBound = true;
		document.addEventListener('click', (event) => {
			const button = event.target.closest('.table-add-btn[data-add-entity]');
			if (button) {
				invTrace('click:add', { entity: button.getAttribute('data-add-entity') || '', canAdd: !!canAdd });
				if (!canAdd) {
					alert('You do not have permission to add rows.');
					return;
				}
				openModal(button.getAttribute('data-add-entity'), undefined, false);
				return;
			}
			const resumeDraftBtn = event.target.closest('.inv-resume-draft-btn[data-draft-entity]');
			if (resumeDraftBtn) { event.stopPropagation(); openModal(resumeDraftBtn.getAttribute('data-draft-entity'), undefined, true); return; }
			const clearDraftBtn = event.target.closest('.inv-clear-draft-btn[data-draft-entity]');
			if (clearDraftBtn) {
				event.stopPropagation();
				clearInvDraft(clearDraftBtn.getAttribute('data-draft-entity'));
				rerenderInventory();
				return;
			}
			const editBtn = event.target.closest('.inv-edit-btn');
			if (editBtn) {
				event.stopPropagation();
				invTrace('click:edit', {
					entity: editBtn.getAttribute('data-edit-entity') || '',
					idx: Number(editBtn.getAttribute('data-edit-idx')),
					month: currentInventoryMonth,
				});
				openModal(editBtn.getAttribute('data-edit-entity'), Number(editBtn.getAttribute('data-edit-idx')));
				return;
			}
			const deleteBtn = event.target.closest('.inv-delete-btn');
			if (deleteBtn) {
				event.stopPropagation();
				const entity = deleteBtn.getAttribute('data-delete-entity');
				const idx = Number(deleteBtn.getAttribute('data-delete-idx'));
				invTrace('click:delete', { entity, idx, month: currentInventoryMonth });
				if (!window.confirm('Delete this ' + entity + '? This cannot be undone.')) return;
				if (entity === 'material') {
					const removed = rawMaterials[idx];
					if (removed) moveAppDataDeleteToTrash('inventory', removed, { kind: 'appDataArray', key: 'ww_raw_materials' });
					rawMaterials.splice(idx, 1);
					persistInventoryMonthState();
				}
				else if (entity === 'product') {
					const removed = finishedProducts[idx];
					if (removed) moveAppDataDeleteToTrash('inventory', removed, { kind: 'appDataArray', key: 'ww_finished_products' });
					finishedProducts.splice(idx, 1);
					persistInventoryMonthState();
				}
				else if (entity === 'equipment') {
					const removed = equipment[idx];
					if (removed && !removed.id) {
						moveAppDataDeleteToTrash('factory-equipment', removed, { kind: 'appDataArray', key: 'ww_equipment' });
					}
					equipment.splice(idx, 1);
					if (removed && removed.id) {
						fetch(API_BASE + '/api/factory-equipment/' + removed.id, {
							method: 'DELETE',
							credentials: 'include',
							headers: { 'x-ww-source-instance': getSyncSourceMeta().instanceId || '' },
						}).catch(() => {});
					}
					persistInventoryMonthState();
				}
				else if (entity === 'customer') { customers.splice(idx, 1); persistInventoryMonthState(); }
				rerenderInventory();
				const toastMsgs = { material: 'Raw material removed from inventory.', product: 'Finished product removed from inventory.', equipment: 'Equipment record deleted.', customer: 'Customer removed.' };
				if (toastMsgs[entity]) setTimeout(() => showDeleteToast(toastMsgs[entity]), 50);
			}
		});
	}

	/* ── Cross-tab sync: refresh inventory when another tab changes data ── */
	const reloadAndRerender = async () => {
		invTrace('sync:reload:start', { month: currentInventoryMonth });
		await loadInventoryMonthState(currentInventoryMonth);
		renderInventoryMonthOptions();
		rerenderInventory();
		invTrace('sync:reload:done', { month: currentInventoryMonth });
	};
	window.addEventListener('storage', (e) => {
		invTrace('sync:storage-event', { key: e && e.key ? String(e.key) : '' });
		if ([
			'ww_raw_materials',
			'ww_finished_products',
			'ww_equipment',
			INVENTORY_MONTHS_KEY,
			inventoryMonthStorageKey(currentInventoryMonth),
		].includes(e.key)) {
			reloadAndRerender().catch(() => {});
		}
	});
	try {
		new BroadcastChannel('ww_raw_materials_sync').onmessage = () => {
			invTrace('sync:channel', { channel: 'ww_raw_materials_sync' });
			reloadAndRerender().catch(() => {});
		};
		new BroadcastChannel('ww_finished_products_sync').onmessage = () => {
			invTrace('sync:channel', { channel: 'ww_finished_products_sync' });
			reloadAndRerender().catch(() => {});
		};
		// Equipment sync: fetch fresh from server rather than reloading the monthly
		// snapshot (which doesn't contain the dashboard's status changes — they only
		// update ww_equipment, not the monthly key).
		new BroadcastChannel('ww_equipment_sync').onmessage = async () => {
			invTrace('sync:channel', { channel: 'ww_equipment_sync' });
			equipment = await fetchEquipmentFromServer();
			rerenderInventory();
		};
	} catch (_e) { /* BroadcastChannel not supported */ }
	document.addEventListener('ww-refresh-page', () => { reloadAndRerender().catch(() => {}); });
}

const salesModuleData = {
	invoices: [],
	salesOrders: [],
};

/* ── Monthly storage helpers ── */
const MONTHS_KEY = 'ww_sales_months';
let currentSalesMonth = '';

function getSalesMonths() {
	try {
		const parsed = JSON.parse(localStorage.getItem(MONTHS_KEY) || '[]');
		const currentMonth = getTodayDateStr().slice(0, 7);
		return Array.isArray(parsed)
			? parsed.map(String).filter((month) => /^\d{4}-\d{2}$/.test(month) && month <= currentMonth)
			: [];
	} catch (_e) {
		return [];
	}
}

function saveSalesMonths(months) {
	localStorage.setItem(MONTHS_KEY, JSON.stringify(months));
	syncToServer(MONTHS_KEY, months);
}

function monthStorageKey(month) {
	return `ww_sales_${month}`;
}

function getSalesYearPayloads(year) {
	const normalizedYear = String(year || '').trim();
	if (!/^\d{4}$/.test(normalizedYear)) return [];
	return recoverSalesMonthsFromStorage()
		.filter((month) => String(month || '').slice(0, 4) === normalizedYear)
		.map((month) => {
			const payload = getSalesMonthPayload(month);
			return payload && typeof payload === 'object' ? payload : null;
		})
		.filter(Boolean);
}

function getAvailableInvoiceProducts(preferredProduct) {
	const allowedProduct = 'Mobile water (500ML)';
	if (String(preferredProduct || '').trim() === allowedProduct) return [allowedProduct];
	return [allowedProduct];
}

function recoverSalesMonthsFromStorage() {
	const existing = getSalesMonths();
	const currentMonth = getTodayDateStr().slice(0, 7);
	const recovered = new Set(existing);
	for (let i = 0; i < localStorage.length; i += 1) {
		const key = localStorage.key(i);
		if (!key) continue;
		const match = /^ww_sales_(\d{4}-\d{2})$/.exec(key);
		if (match && match[1] && match[1] <= currentMonth) recovered.add(match[1]);
	}
	const merged = Array.from(recovered).filter((month) => month <= currentMonth).sort();
	if (merged.length !== existing.length || merged.some((m, idx) => m !== existing[idx])) {
		saveSalesMonths(merged);
	}
	return merged;
}

function monthLabel(month) {
	const [y, m] = month.split('-');
	const names = ['','January','February','March','April','May','June','July','August','September','October','November','December'];
	return `${names[parseInt(m, 10)] || m} ${y}`;
}

function resolveLockedEntryMonth(preferredMonth) {
	const value = String(preferredMonth || '').trim();
	if (/^\d{4}-\d{2}$/.test(value)) return value;
	return getTodayDateStr().slice(0, 7);
}

function validateIsoDateForLockedMonth(isoDate, lockedMonth, options = {}) {
	const value = String(isoDate || '').trim();
	const month = resolveLockedEntryMonth(lockedMonth);
	const fieldLabel = String(options.fieldLabel || 'Date').trim();
	const fieldId = String(options.fieldId || 'date').trim();
	const mismatchSummary = options.mismatchSummary || `Entries in this view must use a ${monthLabel(month)} date.`;
	const setFieldError = typeof options.setFieldError === 'function' ? options.setFieldError : null;
	const setSummary = typeof options.setSummary === 'function' ? options.setSummary : null;
	const inputEl = options.inputEl || (options.inputId ? document.getElementById(options.inputId) : null);

	const raiseError = (message, summaryMessage) => {
		if (setFieldError) setFieldError(fieldId, message);
		if (setSummary) setSummary(summaryMessage || message);
		if (inputEl && typeof inputEl.setCustomValidity === 'function') {
			inputEl.setCustomValidity(message);
			if (typeof inputEl.reportValidity === 'function') inputEl.reportValidity();
			setTimeout(() => {
				try { inputEl.setCustomValidity(''); } catch (_e) { /* ignore */ }
			}, 0);
			if (typeof inputEl.focus === 'function') inputEl.focus();
		}
		if (options.notify !== false && !setSummary) {
			window.alert(summaryMessage || message);
		}
	};

	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
		raiseError(`${fieldLabel} must be a valid date.`, 'Please fix the highlighted date field.');
		return false;
	}
	if (value.slice(0, 7) === month) return true;

	raiseError(`${fieldLabel} must be within ${monthLabel(month)}.`, mismatchSummary);
	return false;
}

function getInvoiceMonth(invoice) {
	const raw = String(invoice?.date || invoice?.orderDate || '').trim();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '';
	return raw.slice(0, 7);
}

function shouldEnforceMonthDateFilter(month) {
	return !getLockedSalesMonthConfig(month);
}

function isInvoiceInMonthBucket(inv, month) {
	if (!inv || !inv.id) return false;
	if (!month) return true;
	const id = String(inv.id || '').trim();
	if (id.startsWith(`INV-${month}-`)) return true;
	return getInvoiceMonth(inv) === month;
}

function normalizeMonthInvoices(month, invoices) {
	const keep = [];
	const movedByMonth = {};
	const seenTxnKeys = new Set();
	const enforceDateFilter = shouldEnforceMonthDateFilter(month);
	for (const inv of Array.isArray(invoices) ? invoices : []) {
		if (!inv || !inv.id) continue;
		const invMonth = getInvoiceMonth(inv);
		if (enforceDateFilter && invMonth && invMonth !== month) {
			if (!movedByMonth[invMonth]) movedByMonth[invMonth] = [];
			movedByMonth[invMonth].push(inv);
			continue;
		}
		const txn = getInvoiceTxnKey(inv);
		if (txn) {
			if (seenTxnKeys.has(txn)) continue;
			seenTxnKeys.add(txn);
		}
		keep.push(inv);
	}
	return { keep, movedByMonth };
}

function normalizeMonthSalesRecords(month, invoices, orders) {
	const invoiceResult = normalizeMonthInvoices(month, invoices);
	const keepInvoices = invoiceResult.keep;
	const movedByMonth = {};
	const enforceDateFilter = shouldEnforceMonthDateFilter(month);
	const invoiceById = new Map(keepInvoices.map((inv) => [String(inv.id), inv]));
	const movedInvoiceById = new Map();
	for (const [targetMonth, movedInvoices] of Object.entries(invoiceResult.movedByMonth || {})) {
		if (!Array.isArray(movedInvoices) || !movedInvoices.length) continue;
		movedByMonth[targetMonth] = movedByMonth[targetMonth] || [];
		movedInvoices.forEach((inv) => {
			if (!inv || !inv.id) return;
			movedInvoiceById.set(String(inv.id), { targetMonth, invoice: inv });
			movedByMonth[targetMonth].push({ invoice: inv, order: null });
		});
	}
	const keepOrders = (Array.isArray(orders) ? orders : []).filter((ord) => {
		if (!ord || !ord.id) return false;
		const sourceInvoiceId = String(ord.sourceInvoiceId || '').trim();
		if (sourceInvoiceId && movedInvoiceById.has(sourceInvoiceId)) {
			const moved = movedInvoiceById.get(sourceInvoiceId);
			if (moved && moved.targetMonth) {
				const rows = movedByMonth[moved.targetMonth] || [];
				const row = rows.find((r) => r && r.invoice && String(r.invoice.id) === sourceInvoiceId);
				if (row) row.order = ord;
			}
			return false;
		}
		const linkedInvoice = sourceInvoiceId ? invoiceById.get(sourceInvoiceId) : null;
		if (linkedInvoice) return true;
		const derivedInvoiceId = `INV${String(ord.id || '').slice(2)}`;
		if (movedInvoiceById.has(derivedInvoiceId)) {
			const moved = movedInvoiceById.get(derivedInvoiceId);
			if (moved && moved.targetMonth) {
				const rows = movedByMonth[moved.targetMonth] || [];
				const row = rows.find((r) => r && r.invoice && String(r.invoice.id) === derivedInvoiceId);
				if (row) row.order = ord;
			}
			return false;
		}
		if (invoiceById.has(derivedInvoiceId)) return true;
		const ordMonth = getInvoiceMonth(ord);
		if (!enforceDateFilter) return true;
		return !ordMonth || ordMonth === month;
	});
	return { keepInvoices, keepOrders, movedByMonth };
}

function mergeSalesRecordsIntoMonth(month, invoices, orders) {
	if (!month) return false;
	const invoiceList = Array.isArray(invoices) ? invoices.filter((inv) => inv && inv.id) : [];
	const orderList = Array.isArray(orders) ? orders.filter((ord) => ord && ord.id) : [];
	if (!invoiceList.length && !orderList.length) return false;
	const payload = getSalesMonthPayload(month);
	const existingInvs = Array.isArray(payload.invoices) ? payload.invoices : [];
	const existingOrds = Array.isArray(payload.salesOrders) ? payload.salesOrders : [];
	const deletedInv = new Set(normalizeIdArray(payload.deletedInvoiceIds));
	const deletedOrd = new Set(normalizeIdArray(payload.deletedOrderIds));
	const existingIds = new Set(existingInvs.map((inv) => String(inv?.id || '')).filter(Boolean));
	const existingOrderIds = new Set(existingOrds.map((ord) => String(ord?.id || '')).filter(Boolean));
	const existingTxn = new Set(existingInvs.map((inv) => getInvoiceTxnKey(inv)).filter(Boolean));
	const existingOrderTxn = new Set(existingOrds.map((ord) => getOrderTxnKey(ord)).filter(Boolean));
	const nextInvoices = [...existingInvs];
	const nextOrders = [...existingOrds];
	let changed = false;
	for (const inv of invoiceList) {
		const id = String(inv.id);
		const txn = getInvoiceTxnKey(inv);
		if (deletedInv.has(id) || existingIds.has(id) || (txn && existingTxn.has(txn))) continue;
		nextInvoices.push(inv);
		existingIds.add(id);
		if (txn) existingTxn.add(txn);
		changed = true;
	}
	for (const ord of orderList) {
		const id = String(ord.id);
		const txn = getOrderTxnKey(ord);
		if (deletedOrd.has(id) || existingOrderIds.has(id) || (txn && existingOrderTxn.has(txn))) continue;
		nextOrders.push(ord);
		existingOrderIds.add(id);
		if (txn) existingOrderTxn.add(txn);
		changed = true;
	}
	if (!changed) return false;
	const nextPayload = {
		...payload,
		invoices: nextInvoices,
		salesOrders: nextOrders,
		deletedInvoiceIds: normalizeIdArray(payload.deletedInvoiceIds),
		deletedOrderIds: normalizeIdArray(payload.deletedOrderIds),
	};
	localStorage.setItem(monthStorageKey(month), JSON.stringify(nextPayload));
	setProtectedSalesPayload(month, nextPayload);
	queuePendingSalesSync(month, nextPayload);
	return true;
}

function mergeInvoicesIntoMonthStorage(month, invoices) {
	if (!month || !Array.isArray(invoices) || !invoices.length) return false;
	ensureMonthExists(month);
	const payload = getSalesMonthPayload(month);
	const existingInvs = Array.isArray(payload.invoices) ? payload.invoices : [];
	const deletedInv = new Set(normalizeIdArray(payload.deletedInvoiceIds));
	const existingIds = new Set(existingInvs.map((inv) => String(inv?.id || '')).filter(Boolean));
	const existingTxn = new Set(existingInvs.map((inv) => getInvoiceTxnKey(inv)).filter(Boolean));
	const additions = [];
	for (const inv of invoices) {
		if (!inv || !inv.id) continue;
		const id = String(inv.id);
		if (deletedInv.has(id)) continue;
		const txn = getInvoiceTxnKey(inv);
		if (existingIds.has(id) || (txn && existingTxn.has(txn))) continue;
		additions.push(inv);
		existingIds.add(id);
		if (txn) existingTxn.add(txn);
	}
	if (!additions.length) return false;
	const nextPayload = {
		...payload,
		invoices: [...existingInvs, ...additions],
		salesOrders: Array.isArray(payload.salesOrders) ? payload.salesOrders : [],
		deletedInvoiceIds: normalizeIdArray(payload.deletedInvoiceIds),
		deletedOrderIds: normalizeIdArray(payload.deletedOrderIds),
	};
	localStorage.setItem(monthStorageKey(month), JSON.stringify(nextPayload));
	queuePendingSalesSync(month, nextPayload);
	const snapshot = {
		invoices: [...nextPayload.invoices],
		salesOrders: [...nextPayload.salesOrders],
		deletedInvoiceIds: [...nextPayload.deletedInvoiceIds],
		deletedOrderIds: [...nextPayload.deletedOrderIds],
	};
	mergeSyncSalesMonth(month, snapshot).then((ok) => {
		if (ok) clearPendingSalesSync(month);
	});
	return true;
}

/** Aggregate invoices + salesOrders across ALL months (used by Dashboard, Reports, etc.) */
function getAllSalesData() {
	const months = recoverSalesMonthsFromStorage();
	const allInvoices = [];
	const allOrders = [];
	const seenOrderIds = new Set();
	const seenOrderSignatures = new Set();
	for (const m of months) {
		try {
			const stored = getSalesMonthPayload(m);
			if (stored && typeof stored === 'object') {
				if (Array.isArray(stored.invoices)) {
					const monthInvoices = dedupeInvoiceRows(stored.invoices);
					allInvoices.push(...monthInvoices);
				}
				const monthInvoicesForLink = dedupeInvoiceRows(stored.invoices);
				const monthInvoiceIds = new Set(monthInvoicesForLink.map((inv) => String(inv?.id || '')).filter(Boolean));
				if (Array.isArray(stored.salesOrders)) {
					for (const ord of dedupeOrderRows(stored.salesOrders)) {
						if (!ord || !ord.id) continue;
						if (ord.sourceInvoiceId && !monthInvoiceIds.has(String(ord.sourceInvoiceId))) continue;
						const id = String(ord.id);
						if (seenOrderIds.has(id)) continue;
						const sig = orderSignature(ord);
						if (sig && seenOrderSignatures.has(sig)) continue;
						seenOrderIds.add(id);
						if (sig) seenOrderSignatures.add(sig);
						allOrders.push(ord);
					}
				}
			}
		} catch (_e) { /* skip */ }
	}
	return { invoices: allInvoices, salesOrders: allOrders };
}
/* ── Customer Retention Rate (CRR) ──────────────────────────────
   Resolves free-text "customer" fields on invoices into identifiable
   customers, excluding placeholder/generic names that were never meant
   to track an actual repeat buyer (Walk-in, Individual, Client, etc.).
   Read-only over existing sales data — adds no new storage. */

const CRR_GENERIC_NAME_BLOCKLIST = new Set([
	'walk-in', 'walkin', 'walk in', 'individual', 'client', 'customer',
	'unknown', 'n/a', 'na', 'various', 'various customers', 'guest',
]);

// Strips role/descriptor suffixes like "(driver)", "(Loader)", and splits
// combined entries like "Charlotte / Stzpr" or "Madam Mamuko / Apr" down to
// the first meaningful name, so near-duplicate free-text entries collapse
// onto one canonical customer instead of each looking like a new person.
function normalizeCustomerIdentityKey(rawName) {
	let text = String(rawName || '').trim();
	if (!text) return '';
	text = text.replace(/\([^)]*\)/g, ' ');           // drop "(driver)", "(Loader)"
	text = text.split(/[\/+,]/)[0];                    // take first segment of combined names
	text = text.replace(/\s+/g, ' ').trim().toLowerCase();
	return text;
}

function isIdentifiableCustomerName(rawName) {
	const key = normalizeCustomerIdentityKey(rawName);
	if (!key) return false;
	if (CRR_GENERIC_NAME_BLOCKLIST.has(key)) return false;
	if (key.length < 3) return false;
	if (/^\d+$/.test(key)) return false; // pure numbers aren't names
	return true;
}

// Builds { normalizedKey: { displayName, firstPurchaseMs, purchaseDatesMs: [] } }
// across ALL recorded sales history (not just one month), so "first purchase"
// and "existing customer" status are judged against the customer's real history.
function buildCustomerIdentityIndex() {
	const index = new Map();
	const allInvoices = getAllSalesData().invoices;
	for (const inv of allInvoices) {
		if (!inv || !inv.id) continue;
		if (!isIdentifiableCustomerName(inv.customer)) continue;
		const key = normalizeCustomerIdentityKey(inv.customer);
		const ms = parseDateLikeToMs(inv.date);
		if (!Number.isFinite(ms)) continue;
		if (!index.has(key)) {
			index.set(key, { displayName: String(inv.customer).trim(), firstPurchaseMs: ms, purchaseDatesMs: [] });
		}
		const entry = index.get(key);
		entry.purchaseDatesMs.push(ms);
		if (ms < entry.firstPurchaseMs) entry.firstPurchaseMs = ms;
	}
	return index;
}

// periodStartMs/periodEndMs: inclusive range in ms (start of day .. end of day).
// Returns { crr, customersAtStart, customersAtEnd, acquiredDuringPeriod, retained }
// or { crr: null, reason } if there isn't a valid prior customer base to compare against.
function computeCustomerRetentionRate(periodStartMs, periodEndMs) {
	const index = buildCustomerIdentityIndex();

	const activeInPeriod = new Set();
	for (const [key, entry] of index.entries()) {
		const wasActive = entry.purchaseDatesMs.some((ms) => ms >= periodStartMs && ms <= periodEndMs);
		if (wasActive) activeInPeriod.add(key);
	}

	const customersAtStart = new Set();
	for (const [key, entry] of index.entries()) {
		if (entry.firstPurchaseMs < periodStartMs) customersAtStart.add(key);
	}

	if (customersAtStart.size === 0) {
		return { crr: null, reason: 'No prior customer base to compare against', customersAtStart: 0, customersAtEnd: activeInPeriod.size, acquiredDuringPeriod: 0, retained: 0 };
	}

	let acquiredDuringPeriod = 0;
	for (const key of activeInPeriod) {
		const entry = index.get(key);
		if (entry.firstPurchaseMs >= periodStartMs && entry.firstPurchaseMs <= periodEndMs) acquiredDuringPeriod += 1;
	}

	let retained = 0;
	for (const key of customersAtStart) {
		if (activeInPeriod.has(key)) retained += 1;
	}

	const customersAtEnd = activeInPeriod.size;
	const crr = (retained / customersAtStart.size) * 100;

	return { crr, customersAtStart: customersAtStart.size, customersAtEnd, acquiredDuringPeriod, retained };
}

// Convenience wrapper for a "YYYY-MM" month key, matching how the rest of
// the sales module already keys periods.
function computeCustomerRetentionForMonth(monthKey) {
	const start = parseDateLikeToMs(`${monthKey}-01`);
	if (!Number.isFinite(start)) return { crr: null, reason: 'Invalid month' };
	const d = new Date(start);
	const end = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999).getTime();
	return computeCustomerRetentionRate(start, end);
}

// Convenience wrapper for a full calendar year.
function computeCustomerRetentionForYear(year) {
	const y = Number(year);
	if (!Number.isFinite(y)) return { crr: null, reason: 'Invalid year' };
	const start = new Date(y, 0, 1).getTime();
	const end = new Date(y, 11, 31, 23, 59, 59, 999).getTime();
	return computeCustomerRetentionRate(start, end);
}

function ensureMonthExists(month) {
	const months = getSalesMonths();
	if (!months.includes(month)) {
		months.push(month);
		months.sort();
		saveSalesMonths(months);
	}
}

function dedupeSalesMonthPayload(payload) {
	const base = payload && typeof payload === 'object' ? payload : {};
	const invoices = Array.isArray(base.invoices) ? base.invoices : [];
	const salesOrders = Array.isArray(base.salesOrders) ? base.salesOrders : [];
	const dedupedInvoices = dedupeInvoiceRows(invoices);

	const activeInvoiceIds = new Set(dedupedInvoices.map((inv) => String(inv.id || '')).filter(Boolean));
	const dedupedOrders = dedupeOrderRows(salesOrders).filter((ord) => {
		if (!ord || !ord.id) return false;
		if (ord.sourceInvoiceId && !activeInvoiceIds.has(String(ord.sourceInvoiceId))) return false;
		return true;
	});

	const deletedInvoiceIds = normalizeIdArray(base.deletedInvoiceIds);
	const deletedOrderIds = normalizeIdArray(base.deletedOrderIds);
	return {
		...base,
		invoices: dedupedInvoices,
		salesOrders: dedupedOrders,
		deletedInvoiceIds,
		deletedOrderIds,
	};
}

function repairSalesMonthConsistency(month) {
	if (!month) return { beforeInvoices: 0, afterInvoices: 0, beforeOrders: 0, afterOrders: 0 };
	const current = getSalesMonthPayload(month);
	const protectedPayload = getProtectedSalesPayload(month);
	const mergedDeletedInv = [...new Set([
		...(Array.isArray(current && current.deletedInvoiceIds) ? current.deletedInvoiceIds : []),
		...(Array.isArray(protectedPayload && protectedPayload.deletedInvoiceIds) ? protectedPayload.deletedInvoiceIds : []),
	].map(String))];
	const base = { ...(current && typeof current === 'object' ? current : {}), deletedInvoiceIds: mergedDeletedInv };

	const beforeInvoices = Array.isArray(current.invoices) ? current.invoices.length : 0;
	const beforeOrders = Array.isArray(current.salesOrders) ? current.salesOrders.length : 0;
	const deduped = dedupeSalesMonthPayload(base);
	const repairedDeletedIds = new Set((Array.isArray(deduped.deletedInvoiceIds) ? deduped.deletedInvoiceIds : []).map(String));
	const invoices = (Array.isArray(deduped.invoices) ? deduped.invoices : []).filter((inv) => inv && inv.id && !repairedDeletedIds.has(String(inv.id)));
	const existingOrders = (Array.isArray(deduped.salesOrders) ? deduped.salesOrders : []).filter((ord) => ord && ord.id);

	invoices.sort((a, b) => {
		const da = new Date(a.date || a.orderDate || a.createdAt || 0).getTime();
		const db = new Date(b.date || b.orderDate || b.createdAt || 0).getTime();
		const ta = Number.isNaN(da) ? Number.MAX_SAFE_INTEGER : da;
		const tb = Number.isNaN(db) ? Number.MAX_SAFE_INTEGER : db;
		if (ta !== tb) return ta - tb;
		return String(a.id || '').localeCompare(String(b.id || ''));
	});

	const rebuiltOrders = invoices.map((inv) => {
		const soId = `SO${String(inv.id || '').slice(3)}`;
		const existing = existingOrders.find((o) => String(o?.sourceInvoiceId || '') === String(inv.id) || String(o?.id || '') === soId) || {};
		const firstItem = Array.isArray(inv.items) && inv.items[0] ? inv.items[0] : null;
		const qty = Number((firstItem && firstItem.qty) || inv.bags || existing.bags || 0);
		const rate = Number((firstItem && firstItem.unitPrice) || inv.rate || existing.rate || 0);
		return {
			...existing,
			id: soId,
			sourceInvoiceId: inv.id,
			customer: inv.customer,
			orderDate: inv.date || inv.orderDate,
			deliveryDate: inv.date || inv.orderDate,
			amount: Number(inv.amount || qty * rate || 0),
			status: inv.status || existing.status || 'pending',
			bags: qty,
			rate,
			promo: Number(inv.promo || 0),
			promoNote: inv.promoNote || existing.promoNote || '',
			paymentMode: inv.paymentMode || existing.paymentMode || '',
			carType: inv.carType || existing.carType || '',
			carNumber: inv.carNumber || existing.carNumber || '',
			paidDate: inv.paidDate || existing.paidDate || '',
			items: Array.isArray(inv.items) ? JSON.parse(JSON.stringify(inv.items)) : (Array.isArray(existing.items) ? JSON.parse(JSON.stringify(existing.items)) : []),
		};
	});

	const activeInvoiceIds = new Set(invoices.map((inv) => String(inv.id)));
	const activeOrderIds = new Set(rebuiltOrders.map((ord) => String(ord.id)));
	const repaired = {
		...deduped,
		invoices,
		salesOrders: rebuiltOrders,
		deletedInvoiceIds: normalizeIdArray(deduped.deletedInvoiceIds).filter((id) => !activeInvoiceIds.has(String(id))),
		deletedOrderIds: normalizeIdArray(deduped.deletedOrderIds).filter((id) => !activeOrderIds.has(String(id))),
	};

	localStorage.setItem(monthStorageKey(month), JSON.stringify(repaired));
	setProtectedSalesPayload(month, repaired);
	if (String(currentSalesMonth) === String(month)) {
		salesModuleData.invoices = JSON.parse(JSON.stringify(repaired.invoices || []));
		salesModuleData.salesOrders = JSON.parse(JSON.stringify(repaired.salesOrders || []));
		saveSalesDataToStorage();
	} else {
		queuePendingSalesSync(month, repaired);
		const snapshot = {
			invoices: [...(repaired.invoices || [])],
			salesOrders: [...(repaired.salesOrders || [])],
			deletedInvoiceIds: [...(repaired.deletedInvoiceIds || [])],
			deletedOrderIds: [...(repaired.deletedOrderIds || [])],
		};
		mergeSyncSalesMonth(month, snapshot).then((ok) => {
			if (ok) clearPendingSalesSync(month);
		});
	}

	return {
		beforeInvoices,
		afterInvoices: repaired.invoices.length,
		beforeOrders,
		afterOrders: repaired.salesOrders.length,
	};
}

function runOneTimeSalesMonthDedupeMigration() {
	if (localStorage.getItem(SALES_MONTH_DEDUPE_MIGRATION_KEY) === '1') return;
	const months = recoverSalesMonthsFromStorage();
	for (const month of months) {
		if (getLockedSalesMonthConfig(month)) continue;
		const storageKey = monthStorageKey(month);
		let payload = null;
		try {
			payload = JSON.parse(localStorage.getItem(storageKey) || 'null');
		} catch (_e) {
			payload = null;
		}
		if (!payload || typeof payload !== 'object') continue;
		const deduped = dedupeSalesMonthPayload(payload);
		if (JSON.stringify(deduped) === JSON.stringify(payload)) continue;
		localStorage.setItem(storageKey, JSON.stringify(deduped));
		setProtectedSalesPayload(month, deduped);
		queuePendingSalesSync(month, deduped);
	}
	localStorage.setItem(SALES_MONTH_DEDUPE_MIGRATION_KEY, '1');
}

function runOneTimeSalesYearResequenceMigration() {
	if (localStorage.getItem(SALES_YEAR_RESEQUENCE_MIGRATION_KEY) === '1') return;

	const resolveInvoiceLinkFromOrder = (ord) => {
		if (!ord) return '';
		const source = String(ord.sourceInvoiceId || '').trim();
		if (source) return source;
		const m = String(ord.id || '').match(/^SO-(\d{4})(?:-(\d{2}))?-(\d{3})$/);
		if (!m) return '';
		return m[2] ? `INV-${m[1]}-${m[2]}-${m[3]}` : `INV-${m[1]}-${m[3]}`;
	};
	const getIdNum = (id) => {
		const m = String(id || '').match(/(\d+)$/);
		return m ? Number(m[1]) : 0;
	};
	const payloadsByYear = new Map();

	recoverSalesMonthsFromStorage().forEach((month) => {
		if (getLockedSalesMonthConfig(month)) return;
		const payload = getSalesMonthPayload(month);
		if (!payload || typeof payload !== 'object') return;
		const year = String(month || '').slice(0, 4);
		if (!/^\d{4}$/.test(year)) return;
		const bucket = payloadsByYear.get(year) || [];
		bucket.push({ month, payload });
		payloadsByYear.set(year, bucket);
	});

	payloadsByYear.forEach((entries, year) => {
		const invoiceRows = entries.flatMap(({ month, payload }) => {
			const invoices = Array.isArray(payload.invoices) ? payload.invoices : [];
			return invoices
				.filter((inv) => inv && inv.id)
				.map((inv) => ({ month, inv }));
		});

		invoiceRows.sort((a, b) => {
			const aDate = String(a.inv?.date || a.inv?.orderDate || a.inv?.createdAt || '');
			const bDate = String(b.inv?.date || b.inv?.orderDate || b.inv?.createdAt || '');
			const dateDiff = aDate.localeCompare(bDate);
			if (dateDiff !== 0) return dateDiff;
			const monthDiff = String(a.month || '').localeCompare(String(b.month || ''));
			if (monthDiff !== 0) return monthDiff;
			return getIdNum(a.inv?.id) - getIdNum(b.inv?.id);
		});

		const invoiceIdMapByMonth = new Map();
		invoiceRows.forEach(({ month, inv }, index) => {
			const oldId = String(inv.id || '');
			const newId = `INV-${year}-${String(index + 1).padStart(3, '0')}`;
			inv.id = newId;
			const monthMap = invoiceIdMapByMonth.get(month) || new Map();
			monthMap.set(oldId, newId);
			invoiceIdMapByMonth.set(month, monthMap);
		});

		entries.forEach(({ month, payload }) => {
			const monthMap = invoiceIdMapByMonth.get(month) || new Map();
			const orders = Array.isArray(payload.salesOrders) ? payload.salesOrders : [];
			orders.forEach((ord) => {
				const sourceInvoiceId = resolveInvoiceLinkFromOrder(ord);
				const mappedInvId = monthMap.get(String(sourceInvoiceId || ''));
				if (!mappedInvId) return;
				ord.sourceInvoiceId = mappedInvId;
				ord.id = `SO${String(mappedInvId).slice(3)}`;
			});

			const activeInvoiceIds = new Set((Array.isArray(payload.invoices) ? payload.invoices : []).map((inv) => String(inv?.id || '')).filter(Boolean));
			const activeOrderIds = new Set(orders.map((ord) => String(ord?.id || '')).filter(Boolean));
			payload.deletedInvoiceIds = normalizeIdArray(payload.deletedInvoiceIds).filter((id) => !activeInvoiceIds.has(String(id)));
			payload.deletedOrderIds = normalizeIdArray(payload.deletedOrderIds).filter((id) => !activeOrderIds.has(String(id)));

			localStorage.setItem(monthStorageKey(month), JSON.stringify(payload));
			setProtectedSalesPayload(month, payload);
			queuePendingSalesSync(month, payload);
		});
	});

	localStorage.setItem(SALES_YEAR_RESEQUENCE_MIGRATION_KEY, '1');
}

function runOneTimeMayResetMigration() {
	try {
		// Historical migration intentionally disabled. Keep existing month data intact.
		if (!localStorage.getItem(MAY_RESET_MIGRATION_KEY)) {
			localStorage.setItem(MAY_RESET_MIGRATION_KEY, '1');
		}
	} catch (_e) { /* ignore */ }
}

function loadSalesDataFromStorage() {
	/* Clean up any old key */
	try { localStorage.removeItem('ww_sales_data'); } catch(_e) {}

	/* Recover month index from available monthly keys */
	recoverSalesMonthsFromStorage();
	runOneTimeSalesMonthDedupeMigration();

	/* March entries are editable and persistent; no automatic month cleanup here. */
	runOneTimeMayResetMigration();

	runOneTimeSalesYearResequenceMigration();

	/* Pick the month to display */
	if (!currentSalesMonth) {
		const thisMonth = getTodayDateStr().slice(0, 7);
		ensureMonthExists(thisMonth);
		currentSalesMonth = thisMonth;
	}

	loadMonthData(currentSalesMonth);
}

function loadMonthData(month) {
	currentSalesMonth = month;
	salesModuleData.invoices = [];
	salesModuleData.salesOrders = [];
	let dirty = false;
	let needsConsistencyRepair = false;
	enforceLockedSalesPayload(month);
	try {
		const stored = getSalesMonthPayload(month);
		if (stored && typeof stored === 'object') {
			const rawInvoices = (Array.isArray(stored.invoices) ? stored.invoices : []).filter((inv) => inv && inv.id);
			const rawOrders = (Array.isArray(stored.salesOrders) ? stored.salesOrders : []).filter((ord) => ord && ord.id);
			const normalizedMonthRecords = normalizeMonthSalesRecords(month, rawInvoices, rawOrders);
			if (normalizedMonthRecords.keepInvoices.length !== rawInvoices.length || normalizedMonthRecords.keepOrders.length !== rawOrders.length) {
				dirty = true;
				needsConsistencyRepair = true;
			}
			if (Object.keys(normalizedMonthRecords.movedByMonth || {}).length) {
				for (const [targetMonth, movedRows] of Object.entries(normalizedMonthRecords.movedByMonth)) {
					const movedInvoices = movedRows.map((row) => row.invoice).filter(Boolean);
					const movedOrders = movedRows.map((row) => row.order).filter(Boolean);
					mergeSalesRecordsIntoMonth(targetMonth, movedInvoices, movedOrders);
				}
				dirty = true;
			}
			const activeInvoiceIds = new Set(normalizedMonthRecords.keepInvoices.map((inv) => String(inv.id)));
			const activeOrderIds = new Set(normalizedMonthRecords.keepOrders.map((ord) => String(ord.id)));
			const normalizedDeletedInv = normalizeIdArray(stored.deletedInvoiceIds).map((id) => String(id));
			const normalizedDeletedOrd = normalizeIdArray(stored.deletedOrderIds).map((id) => String(id));
			const reconciledDeletedInv = normalizedDeletedInv.filter((id) => !activeInvoiceIds.has(id));
			const reconciledDeletedOrd = normalizedDeletedOrd.filter((id) => !activeOrderIds.has(id));
			if (reconciledDeletedInv.length !== normalizedDeletedInv.length || reconciledDeletedOrd.length !== normalizedDeletedOrd.length) {
				stored.deletedInvoiceIds = reconciledDeletedInv;
				stored.deletedOrderIds = reconciledDeletedOrd;
				dirty = true;
			}
			const deletedInv = new Set(reconciledDeletedInv);
			const deletedOrd = new Set(reconciledDeletedOrd);
			salesModuleData.invoices = normalizedMonthRecords.keepInvoices.filter((inv) => !deletedInv.has(String(inv.id)));
			salesModuleData.salesOrders = normalizedMonthRecords.keepOrders.filter((ord) => {
				if (!ord || !ord.id) return false;
				if (deletedOrd.has(String(ord.id))) return false;
				if (ord.sourceInvoiceId && deletedInv.has(String(ord.sourceInvoiceId))) return false;
				return true;
			});
		}
	} catch (_e) { /* ignore */ }

	// Do not auto-move invoices to other months during page/month navigation.
	// Users may intentionally keep legacy entries in the selected month bucket.

	// Legacy cleanup: status "confirmed" in this module represents pending work.
	if (salesModuleData.invoices.length || salesModuleData.salesOrders.length) {
		salesModuleData.invoices.forEach((inv) => {
			if (inv && inv.status === 'confirmed') { inv.status = 'pending'; dirty = true; }
		});
		salesModuleData.salesOrders.forEach((ord) => {
			if (ord && ord.status === 'confirmed') { ord.status = 'pending'; dirty = true; }
		});
	}

	/* Keep invoice list arranged by date, but do NOT renumber existing IDs. */
	if (salesModuleData.invoices.length > 1) {
		salesModuleData.invoices.sort((a, b) => {
			const da = new Date(a.date || a.orderDate || a.createdAt || 0).getTime();
			const db = new Date(b.date || b.orderDate || b.createdAt || 0).getTime();
			const ta = Number.isNaN(da) ? Number.MAX_SAFE_INTEGER : da;
			const tb = Number.isNaN(db) ? Number.MAX_SAFE_INTEGER : db;
			return ta - tb;
		});
	}

	/* Keep Sales Orders strictly 1:1 with invoices (linked by sourceInvoiceId). */
	const existingOrders = Array.isArray(salesModuleData.salesOrders) ? salesModuleData.salesOrders : [];
	const normalizedOrders = salesModuleData.invoices.map((inv) => {
		const soId = 'SO' + String(inv.id || '').slice(3);
		const existing = existingOrders.find((o) => String(o?.sourceInvoiceId || '') === String(inv.id) || String(o?.id || '') === soId) || {};
		const firstItem = Array.isArray(inv.items) && inv.items[0] ? inv.items[0] : null;
		const qty = Number((firstItem && firstItem.qty) || inv.bags || 0);
		const rate = Number((firstItem && firstItem.unitPrice) || inv.rate || 0);
		return {
			...existing,
			id: soId,
			sourceInvoiceId: inv.id,
			customer: inv.customer,
			orderDate: inv.date || inv.orderDate,
			deliveryDate: inv.date || inv.orderDate,
			amount: Number(inv.amount || qty * rate || 0),
			status: inv.status || existing.status || 'pending',
			bags: qty,
			rate,
			promo: Number(inv.promo || 0),
			promoNote: inv.promoNote || '',
			paymentMode: inv.paymentMode || '',
			carType: inv.carType || '',
			carNumber: inv.carNumber || '',
			paidDate: inv.paidDate || '',
			items: Array.isArray(inv.items) ? JSON.parse(JSON.stringify(inv.items)) : [],
		};
	});
	if (salesModuleData.salesOrders.length !== normalizedOrders.length) dirty = true;
	salesModuleData.salesOrders = normalizedOrders;
	if (needsConsistencyRepair) {
		const repairStats = repairSalesMonthConsistency(month);
		if (repairStats.afterInvoices !== repairStats.beforeInvoices || repairStats.afterOrders !== repairStats.beforeOrders) {
			dirty = true;
		}
	}

	if (dirty) saveSalesDataToStorage();

}

function seedMarchSalesData() {
	const rows = [
		// 16/03/26
		{ d:'2026-03-16', c:'Mon (driver)', b:60, r:7.5, a:450, s:'paid' },
		{ d:'2026-03-16', c:'Mon (driver)', b:15, r:7.5, a:113, s:'paid' },
		{ d:'2026-03-16', c:'Charlotte', b:950, r:6, a:5700, s:'paid' },
		{ d:'2026-03-16', c:'JMK', b:745, r:0, a:1500, s:'paid' },
		// 17/03/26
		{ d:'2026-03-17', c:'Client', b:1, r:7.5, a:7.50, s:'paid' },
		{ d:'2026-03-17', c:'Charlotte', b:500, r:6, a:3000, s:'paid', pr:20 },
		{ d:'2026-03-17', c:'Musa', b:250, r:6.5, a:1500, s:'paid', pr:12 },
		{ d:'2026-03-17', c:'Flarc', b:15, r:0, a:112.50, s:'paid' },
		{ d:'2026-03-17', c:'Chef', b:3, r:7.5, a:22.50, s:'paid' },
		{ d:'2026-03-17', c:'Charlotte / Stzpr', b:250, r:0, a:4500, s:'paid', pr:8 },
		{ d:'2026-03-17', c:'Aboboyaa', b:110, r:0, a:660, s:'paid', pr:4 },
		// 18/03/26
		{ d:'2026-03-18', c:'Michael Defadu', b:80, r:7, a:560, s:'paid' },
		{ d:'2026-03-18', c:'Michael Defadu', b:50, r:7.5, a:365, s:'paid' },
		{ d:'2026-03-18', c:'Charlotte', b:500, r:6, a:2520, s:'paid', pr:20 },
		{ d:'2026-03-18', c:'Aboboyaa', b:110, r:6, a:660, s:'paid' },
		{ d:'2026-03-18', c:'Aboboyaa', b:110, r:6, a:660, s:'paid', pr:4 },
		{ d:'2026-03-18', c:'Ismael', b:25, r:7.5, a:187.50, s:'paid', p:'Momo + Cash' },
		// 19/03/26
		{ d:'2026-03-19', c:'Michael Dafadu', b:80, r:7, a:560, s:'paid' },
		{ d:'2026-03-19', c:'Charlotte', b:300, r:6, a:1800, s:'paid', pr:11 },
		{ d:'2026-03-19', c:'Aboboyaa', b:120, r:6, a:720, s:'paid', pr:4 },
		{ d:'2026-03-19', c:'Aboboyaa', b:110, r:6, a:660, s:'paid', pr:4 },
		{ d:'2026-03-19', c:'Individual', b:5, r:7, a:35, s:'paid' },
		// 20/03/26
		{ d:'2026-03-20', c:'Kia', b:50, r:6, a:300, s:'paid' },
		{ d:'2026-03-20', c:'Charlotte', b:500, r:6, a:3000, s:'paid' },
		{ d:'2026-03-20', c:'Michael Dze', b:50, r:7.5, a:375, s:'paid', p:'Cash + Momo' },
		{ d:'2026-03-20', c:'Carida', b:16, r:7.5, a:120, s:'paid' },
		// 21/03/26
		{ d:'2026-03-21', c:'Charlotte', b:500, r:6, a:3000, s:'paid', pr:208 },
		{ d:'2026-03-21', c:'Dafadu', b:20, r:7.5, a:150, s:'paid' },
		{ d:'2026-03-21', c:'Dzepedu', b:4, r:7.5, a:30, s:'paid' },
		{ d:'2026-03-21', c:'Kukua', b:6, r:6, a:36, s:'paid' },
		{ d:'2026-03-21', c:'Christpha', b:2, r:6, a:12, s:'paid' },
		{ d:'2026-03-21', c:'Dzepedu', b:20, r:7.5, a:150, s:'paid' },
		{ d:'2026-03-21', c:'Individual', b:110, r:6, a:660, s:'paid' },
		// 23/03/26
		{ d:'2026-03-23', c:'Charlotte', b:350, r:6, a:2100, s:'paid', pr:14 },
		{ d:'2026-03-23', c:'Charlotte', b:134, r:6, a:804, s:'paid', pr:10 },
		{ d:'2026-03-23', c:'Aboboyaa', b:40, r:6, a:240, s:'paid', pr:1 },
		{ d:'2026-03-23', c:'Apostle Dab', b:20, r:7.5, a:150, s:'paid' },
		{ d:'2026-03-23', c:'Individual', b:5, r:7.5, a:37.50, s:'paid' },
		// 24/03/26
		{ d:'2026-03-24', c:'Charlotte', b:350, r:6, a:2100, s:'paid', pr:14 },
		{ d:'2026-03-24', c:'Charlotte', b:100, r:6, a:2400, s:'paid', pr:16 },
		{ d:'2026-03-24', c:'Boyit', b:7, r:6, a:42, s:'paid' },
		{ d:'2026-03-24', c:'Aboboyaa', b:110, r:6, a:660, s:'paid', p:'Momo', pr:6 },
		{ d:'2026-03-24', c:'Individual', b:20, r:7, a:140, s:'paid' },
		// 25/03/26
		{ d:'2026-03-25', c:'Charlotte', b:400, r:6, a:2400, s:'paid', pr:16 },
		{ d:'2026-03-25', c:'Dafadu', b:70, r:7.5, a:525, s:'paid' },
		{ d:'2026-03-25', c:'Dagadu', b:100, r:7.5, a:750, s:'paid', p:'Cash + Momo' },
		{ d:'2026-03-25', c:'Client (walk-in)', b:20, r:7.5, a:150, s:'paid' },
		{ d:'2026-03-25', c:'Client', b:10, r:7.5, a:75, s:'paid' },
		{ d:'2026-03-25', c:'Walk-in', b:1, r:6, a:6, s:'paid' },
		{ d:'2026-03-25', c:'Charlotte', b:400, r:6, a:2400, s:'paid', pr:16 },
		{ d:'2026-03-25', c:'Dafadu', b:70, r:7.5, a:525, s:'paid' },
		{ d:'2026-03-25', c:'Dafadu', b:50, r:7.5, a:375, s:'paid' },
		// 26/03/26
		{ d:'2026-03-26', c:'Grace MTN (Eve)', b:20, r:7.5, a:150, s:'paid' },
		{ d:'2026-03-26', c:'Charlotte', b:400, r:6, a:2400, s:'paid', pr:16 },
		{ d:'2026-03-26', c:'Walk-in', b:4, r:6, a:24, s:'paid' },
		{ d:'2026-03-26', c:'Walk-in', b:4, r:6, a:24, s:'paid' },
		{ d:'2026-03-26', c:'Madam Mamuko / Apmpzn Mofe Dztlts', b:100, r:7.5, a:750, s:'paid', p:'Momo', pr:4 },
		{ d:'2026-03-26', c:'Walk-in (Delney)', b:3, r:7.5, a:22.50, s:'paid', p:'Momo' },
		{ d:'2026-03-26', c:'Michael', b:50, r:7, a:250, s:'paid' },
		{ d:'2026-03-26', c:'Aboboyaa', b:100, r:6, a:600, s:'paid', pr:6 },
		{ d:'2026-03-26', c:'Walk-in', b:4, r:6, a:24, s:'paid' },
		// 27/03/26
		{ d:'2026-03-27', c:'Charlotte', b:450, r:6, a:2700, s:'paid' },
		{ d:'2026-03-27', c:'Walk-in', b:4, r:6, a:24, s:'paid', p:'Momo' },
		{ d:'2026-03-27', c:'Walk-in', b:7, r:6, a:42, s:'paid' },
		{ d:'2026-03-27', c:'Client', b:15, r:7.5, a:112.50, s:'paid' },
		{ d:'2026-03-27', c:'Laulas', b:8, r:6, a:0, s:'paid' },
		{ d:'2026-03-27', c:'Charlotte', b:350, r:6, a:2000, s:'paid' },
		{ d:'2026-03-27', c:'Aboboyaa', b:100, r:6, a:600, s:'paid' },
		// 28/03/26
		{ d:'2026-03-28', c:'Charlotte', b:450, r:6, a:2700, s:'paid', pr:16 },
		{ d:'2026-03-28', c:'Amos', b:100, r:7, a:700, s:'paid', pr:16 },
		{ d:'2026-03-28', c:'Aboboyaa', b:110, r:6, a:660, s:'paid', pr:6 },
		{ d:'2026-03-28', c:'Aboboyaa', b:100, r:6, a:600, s:'paid', pr:6 },
		{ d:'2026-03-28', c:'Walk-in', b:3, r:6, a:18, s:'paid' },
		{ d:'2026-03-28', c:'Walk-in', b:10, r:6, a:60, s:'paid' },
		{ d:'2026-03-28', c:'Walk-in', b:6, r:7, a:40, s:'paid' },
		{ d:'2026-03-28', c:'Carida Okadaahu', b:10, r:7.5, a:75, s:'paid' },
		{ d:'2026-03-28', c:'Charlotte', b:375, r:6, a:2250, s:'paid', pr:14 },
		{ d:'2026-03-28', c:'Aboboyaa', b:110, r:6, a:660, s:'paid' },
		{ d:'2026-03-28', c:'Aboboyaa', b:100, r:6, a:600, s:'paid' },
		{ d:'2026-03-28', c:'Walk-in / Police', b:6, r:5, a:30, s:'paid' },
		{ d:'2026-03-28', c:'Daapaadu', b:47, r:7.5, a:352.50, s:'paid' },
		{ d:'2026-03-28', c:'Amos', b:7, r:7.5, a:42, s:'paid' },
		{ d:'2026-03-28', c:'Amos', b:44, r:7, a:208, s:'paid' },
		{ d:'2026-03-28', c:'Aboboyaa', b:100, r:6, a:600, s:'paid', pr:6 },
		{ d:'2026-03-28', c:'Walk-in', b:10, r:7.5, a:75, s:'paid' },
		{ d:'2026-03-28', c:'Walk-in', b:6, r:6, a:36, s:'paid' },
		{ d:'2026-03-28', c:'Walk-in', b:1, r:6, a:6, s:'paid' },
	];
	const product = '500ml Sachet Water (500 pcs/bag)';
	rows.forEach((r, i) => {
		const idx = String(i + 1).padStart(3, '0');
		const rate = r.r > 0 ? r.r : (r.b > 0 ? +(r.a / r.b).toFixed(2) : 0);
		const promo = r.pr !== undefined ? r.pr : (r.b > 100 ? Math.floor(r.b / 100) * 4 : 0);
		salesModuleData.invoices.push({
			id: `INV-2026-${idx}`, customer: r.c, product,
			date: r.d, paidDate: r.s === 'paid' ? r.d : '', status: r.s, amount: r.a, rate,
			paymentMode: r.p || '', promo,
			items: [{ name: product, qty: r.b, unitPrice: rate }],
			deliveryFee: 0,
		});
		salesModuleData.salesOrders.push({
			id: `SO-2026-${idx}`, customer: r.c,
			orderDate: r.d, deliveryDate: r.d,
			amount: r.a, bags: r.b, rate, paymentMode: r.p || '', promo,
			status: r.s === 'paid' ? 'delivered' : 'confirmed',
		});
	});
	saveSalesDataToStorage();
}

function saveSalesDataToStorage() {
	const month = currentSalesMonth;
	const key = monthStorageKey(month);
	salesModuleData.invoices = sortRowsChronologically(salesModuleData.invoices, ['date', 'orderDate', 'createdAt']);
	salesModuleData.salesOrders = sortRowsChronologically(salesModuleData.salesOrders, ['orderDate', 'date', 'createdAt']);
	const monthInvoices = (Array.isArray(salesModuleData.invoices) ? salesModuleData.invoices : [])
		.filter((inv) => isInvoiceInMonthBucket(inv, month));
	const activeInvoiceIds = new Set(monthInvoices.map((inv) => String(inv.id)).filter(Boolean));
	const monthOrders = (Array.isArray(salesModuleData.salesOrders) ? salesModuleData.salesOrders : [])
		.filter((ord) => {
			if (!ord || !ord.id) return false;
			if (ord.sourceInvoiceId) return activeInvoiceIds.has(String(ord.sourceInvoiceId));
			const ordMonth = getInvoiceMonth(ord);
			if (!shouldEnforceMonthDateFilter(month)) return true;
			return !ordMonth || ordMonth === month;
		});
	salesModuleData.invoices = monthInvoices;
	salesModuleData.salesOrders = monthOrders;
	let payload = buildSalesSyncPayload(month, salesModuleData);
	const cfg = getLockedSalesMonthConfig(month);
	if (cfg && !isLockedSalesPayload(month, payload)) {
		const locked = getLockedSalesPayload(month);
		if (locked) payload = locked;
	}
	payload.__wwLocalVersion = getNextSalesLocalVersion(month);
	updateLockedSalesPayloadIfCanonical(month, payload);
	localStorage.setItem(key, JSON.stringify(payload));
	setProtectedSalesPayload(month, payload);
	queuePendingSalesSync(month, payload);
	// Merge-push: fetch current server state first, union with local entries,
	// then push combined result so other devices' entries are never overwritten.
	const snapshot = { invoices: [...payload.invoices], salesOrders: [...payload.salesOrders], deletedInvoiceIds: [...(payload.deletedInvoiceIds || [])], deletedOrderIds: [...(payload.deletedOrderIds || [])] };
	mergeSyncSalesMonth(month, snapshot).then((ok) => {
		if (ok) clearPendingSalesSync(month);
	});
	// Notify other tabs instantly
	try {
		if (!window.__wwSalesChannel) window.__wwSalesChannel = new BroadcastChannel('ww_sales_sync');
		window.__wwSalesChannel.postMessage({ type: 'sales_updated', month });
	} catch (_e) { /* fallback to storage event */ }
}

function resequenceSalesIdsForCurrentMonth() {
	const year = String(currentSalesMonth || `${new Date().getFullYear()}-01`).slice(0, 4);
	const getIdNum = (id) => {
		const m = String(id || '').match(/(\d+)$/);
		return m ? Number(m[1]) : 0;
	};
	const byDateThenId = (a, b, dateFieldA, dateFieldB) => {
		const aDate = String(a?.[dateFieldA] || a?.date || '');
		const bDate = String(b?.[dateFieldB] || b?.date || '');
		const dateDiff = aDate.localeCompare(bDate);
		return dateDiff !== 0 ? dateDiff : getIdNum(a?.id) - getIdNum(b?.id);
	};

	const invoices = Array.isArray(salesModuleData.invoices) ? salesModuleData.invoices : [];
	const orders = Array.isArray(salesModuleData.salesOrders) ? salesModuleData.salesOrders : [];
	const orderedInvoices = [...invoices].sort((a, b) => byDateThenId(a, b, 'date', 'date'));
	const invoiceIdMap = new Map();

	orderedInvoices.forEach((inv, index) => {
		if (!inv) return;
		const oldId = String(inv.id || '');
		const newId = `INV-${year}-${String(index + 1).padStart(3, '0')}`;
		invoiceIdMap.set(oldId, newId);
		inv.id = newId;
	});

	const usedOrderNums = new Set();
	orders.forEach((ord) => {
		if (!ord) return;
		const mappedInvId = invoiceIdMap.get(String(ord.sourceInvoiceId || ''));
		if (!mappedInvId) return;
		ord.sourceInvoiceId = mappedInvId;
		const desiredNum = getIdNum(mappedInvId);
		if (!usedOrderNums.has(desiredNum) && desiredNum > 0) {
			ord.id = `SO-${year}-${String(desiredNum).padStart(3, '0')}`;
			usedOrderNums.add(desiredNum);
		}
	});

	let nextOrderNum = 1;
	const orderedOrders = [...orders].sort((a, b) => byDateThenId(a, b, 'orderDate', 'orderDate'));
	orderedOrders.forEach((ord) => {
		if (!ord) return;
		if (ord.sourceInvoiceId && /^SO-\d{4}(?:-\d{2})?-\d{3}$/.test(String(ord.id || '')) && usedOrderNums.has(getIdNum(ord.id))) return;
		while (usedOrderNums.has(nextOrderNum)) nextOrderNum += 1;
		ord.id = `SO-${year}-${String(nextOrderNum).padStart(3, '0')}`;
		usedOrderNums.add(nextOrderNum);
		nextOrderNum += 1;
	});
}

function nextInvoiceId() {
	// Numbering resets each month.
	const monthToken = /^\d{4}-\d{2}$/.test(String(currentSalesMonth || ''))
		? String(currentSalesMonth)
		: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
	const monthPattern = new RegExp(`^INV-${monthToken}-(\\d+)$`);
	const monthPayload = getSalesMonthPayload(monthToken);
	const deletedNums = new Set(
		normalizeIdArray(monthPayload && monthPayload.deletedInvoiceIds)
			.map((id) => {
				const m = String(id || '').match(monthPattern) || String(id || '').match(/(\d+)$/);
				return m ? Number(m[1]) : 0;
			})
			.filter((n) => Number.isFinite(n) && n > 0)
	);
	const used = new Set(
		salesModuleData.invoices
			.filter((inv) => {
				if (!inv || !inv.id) return false;
				if (monthPattern.test(String(inv.id))) return true;
				return getInvoiceMonth(inv) === monthToken;
			})
			.map((inv) => {
				const m = String(inv.id || '').match(monthPattern) || String(inv.id || '').match(/(\d+)$/);
				return m ? Number(m[1]) : 0;
			})
			.filter((n) => Number.isFinite(n) && n > 0)
	);
	for (const n of deletedNums) used.add(n);
	let next = 1;
	while (used.has(next)) next += 1;
	return `INV-${monthToken}-${String(next).padStart(3, '0')}`;
}

function nextOrderId() {
	// Numbering resets each month — choose the next missing number in this month
	const monthToken = /^\d{4}-\d{2}$/.test(String(currentSalesMonth || ''))
		? String(currentSalesMonth)
		: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
	const monthPattern = new RegExp(`^SO-${monthToken}-(\\d+)$`);
	const monthPayload = getSalesMonthPayload(monthToken);
	const deletedNums = new Set(
		normalizeIdArray(monthPayload && monthPayload.deletedOrderIds)
			.map((id) => {
				const m = String(id || '').match(monthPattern) || String(id || '').match(/(\d+)$/);
				return m ? Number(m[1]) : 0;
			})
			.filter((n) => Number.isFinite(n) && n > 0)
	);
	const used = new Set(
		salesModuleData.salesOrders
			.filter((ord) => {
				if (!ord || !ord.id) return false;
				if (monthPattern.test(String(ord.id))) return true;
				const ordMonth = getInvoiceMonth(ord);
				return !ordMonth || ordMonth === monthToken;
			})
			.map((o) => {
				const m = String(o.id || '').match(monthPattern) || String(o.id || '').match(/(\d+)$/);
				return m ? Number(m[1]) : 0;
			})
			.filter((n) => Number.isFinite(n) && n > 0)
	);
	for (const n of deletedNums) used.add(n);
	let next = 1;
	while (used.has(next)) next += 1;
	return `SO-${monthToken}-${String(next).padStart(3, '0')}`;
}

function upsertSalesOrderFromInvoice(invoice) {
	if (!invoice || !invoice.id) return;
	const derivedId = `SO${String(invoice.id).slice(3)}`;
	const targetIdx = salesModuleData.salesOrders.findIndex((o) => o.sourceInvoiceId === invoice.id || o.id === derivedId);
	const qty = invoice.items && invoice.items[0] ? Number(invoice.items[0].qty || 0) : 0;
	const rate = Number(invoice.rate || (invoice.items && invoice.items[0] ? invoice.items[0].unitPrice : 0) || 0);
	const orderData = {
		customer: invoice.customer,
		orderDate: invoice.date,
		deliveryDate: invoice.date,
		amount: Number(invoice.amount || 0),
		bags: qty,
		rate,
		paymentMode: invoice.paymentMode || '',
		carType: invoice.carType || '',
		promo: Number(invoice.promo || 0),
		promoNote: invoice.promoNote || '',
		status: invoice.status || 'pending',
		sourceInvoiceId: invoice.id,
		updatedAt: invoice.updatedAt || new Date().toISOString(),
	};
	if (targetIdx >= 0) {
		Object.assign(salesModuleData.salesOrders[targetIdx], orderData);
		return;
	}
	const idTaken = salesModuleData.salesOrders.some((o) => o.id === derivedId);
	salesModuleData.salesOrders.push({ id: idTaken ? nextOrderId() : derivedId, ...orderData });
}

function invoiceTotal(invoice) {
	if (!invoice.items || !invoice.items.length) return Number(invoice.amount || 0);
	return invoice.items.reduce((sum, item) => sum + (item.qty * item.unitPrice), 0);
}

function renderInvoiceDetail(invoice) {
	const target = document.getElementById('invoice-detail-content');
	window.__wwSelectedInvoiceId = invoice && invoice.id ? String(invoice.id) : '';
	if (!target || !invoice) {
		return;
	}
	const preparedByName = String(invoice?.createdByName || invoice?.preparedByName || invoice?.receivedByName || '').trim() || '________________';
	const preparedByRole = String(invoice?.createdByRole || invoice?.preparedByRole || 'CEO / Manager').trim() || 'CEO / Manager';
	const checkedByName = String(invoice?.checkedByName || invoice?.paidByName || invoice?.checkedBy || invoice?.paidBy || '').trim() || '________________';
	const checkedByRole = String(invoice?.checkedByRole || invoice?.paidByRole || 'CEO / Manager').trim() || 'CEO / Manager';
	const approvedAtValue = String(invoice?.checkedAt || invoice?.approvedAt || invoice?.paidAt || '').trim();
	const approvedAtLabel = approvedAtValue ? new Date(approvedAtValue).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
	const requestedStatusValue = String(invoice?.requestedStatus || (isInvoicePendingApproval(invoice) ? invoice.status : '') || '').trim();
	const requestedStatusLabel = requestedStatusValue ? requestedStatusValue.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()) : '';
	const receivedByName = String(invoice?.customer || invoice?.receivedByName || '').trim() || '________________';
	const receivedByRole = String(invoice?.receivedByRole || 'Customer').trim() || 'Customer';

	const hideMoney = window.__wwUserRole === 'supervisor' || window.__wwUserRole === 'staff';
	const items = invoice.items && invoice.items.length ? invoice.items : [{ name: invoice.product || 'Sale', qty: 1, unitPrice: Number(invoice.amount || 0) }];
	const subTotal = items.reduce((sum, it) => sum + (it.qty * it.unitPrice), 0);
	const deliveryFee = Number(invoice.deliveryFee || 0);
	const total = subTotal + deliveryFee;
	const invNo = getInvoiceDisplayId(invoice).replace(/^INV-\d{4}(?:-\d{2})?-/, 'WWW');
	const invIsApprover = canApproveInvoiceStatus(window.__wwUserRole || 'staff');
	const invoiceLocked = isInvoiceApprovalLocked(invoice);
	const pendingBanner = invoice.status === 'pending_approval'
		? `<div class="approval-banner"><i class="fa-solid fa-hourglass-half"></i> Pending Approval${invIsApprover ? ' — <button class="btn-approve-inline inv-detail-approve-btn">Approve</button>' : ''}</div>`
		: '';

	function fmtDate(d) {
		if (!d) return '';
		const dt = new Date(d + 'T00:00:00');
		if (isNaN(dt)) return d;
		return dt.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
	}

	target.innerHTML = `
		${pendingBanner}
		<div class="inv-doc" id="inv-document">
			<div class="inv-doc-header">
				<div class="inv-doc-logo-area">
					<img src="../images/New%20Logo.jpeg" alt="Logo" class="inv-doc-logo">
				</div>
				<div class="inv-doc-company">
					<h2 class="inv-doc-company-name">White Water Wells LTD</h2>
					<p>Comm 25 Peace B Down, Accra-Prampram Road</p>
					<p>P.O. Box 18204, Accra</p>
					<p>GPS address: GN-0709-4736</p>
					<p>0243108878 / 0244483793</p>
				</div>
				<div class="inv-doc-title-area">
					<h3 class="inv-doc-title">INVOICE</h3>
				</div>
			</div>

			<div class="inv-doc-meta">
				<div class="inv-doc-bill-to">
					<p class="inv-doc-label">BILL TO:</p>
					<p class="inv-doc-val-big">${invoice.customer || ''}</p>
					<p class="inv-doc-val-sub">${invoice.address || ''}</p>
					<p class="inv-doc-val-sub">${invoice.phone ? 'Tel: ' + invoice.phone : ''}</p>
				</div>
				<div class="inv-doc-numbers">
					<div class="inv-doc-num-row"><span>Invoice no:</span><strong>${invNo}</strong></div>
					<div class="inv-doc-num-row"><span>Date:</span><strong>${fmtDate(invoice.date)}</strong></div>
					${invoice.entryTime ? `<div class="inv-doc-num-row"><span>Time:</span><strong>${invoice.entryTime}</strong></div>` : ''}
					${invoice.paidDate ? `<div class="inv-doc-num-row"><span>Paid date:</span><strong>${fmtDate(invoice.paidDate)}</strong></div>` : ''}
					${invoice.createdAt ? '<div class="inv-doc-num-row"><span>Created:</span><strong>' + new Date(invoice.createdAt).toLocaleString('en-GB', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit', hour12:true }) + '</strong></div>' : ''}
				</div>
			</div>

			<table class="inv-doc-table">
				<thead><tr><th style="width:8%">S/N</th><th>PRODUCT DESCRIPTION</th><th style="width:10%">QTY</th><th style="width:18%">UNIT PRICE</th><th style="width:18%">TOTAL</th></tr></thead>
				<tbody>
					${items.map((it, i) => `<tr><td>${i + 1}</td><td>${it.name}</td><td>${it.qty}</td><td>${hideMoney ? '—' : 'GH₵' + Number(it.unitPrice).toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2})}</td><td>${hideMoney ? '—' : 'GH₵' + (it.qty * it.unitPrice).toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2})}</td></tr>`).join('')}
					${Array(Math.max(0, 5 - items.length)).fill('<tr><td>&nbsp;</td><td></td><td></td><td></td><td></td></tr>').join('')}
				</tbody>
			</table>

			<div class="inv-doc-totals" ${hideMoney ? 'style="display:none"' : ''}>
				<div class="inv-doc-total-row"><span>SUB TOTAL</span><span>GH₵${subTotal.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2})}</span></div>
				${deliveryFee > 0 ? `<div class="inv-doc-total-row"><span>DELIVERY FEE</span><span>GH₵${deliveryFee.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2})}</span></div>` : ''}
				<div class="inv-doc-total-row"><span>TOTAL</span><span>GH₵${total.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2})}</span></div>
				<div class="inv-doc-total-row inv-doc-grand"><span>GRAND TOTAL</span><span>GH₵${total.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2})}</span></div>
			</div>

			<div class="inv-doc-terms">
				<p class="inv-doc-label">Terms &amp; Conditions</p>
				<p>No refunds allowed!</p>
			</div>

			<div class="inv-doc-signatures">
				<div class="inv-doc-sig">
					<span>Prepared by:</span>
					<div class="inv-doc-sig-line">
						<div class="inv-doc-sig-name">${escapeHtml(preparedByName)}</div>
						<div class="inv-doc-sig-role">(${escapeHtml(preparedByRole)})</div>
					</div>
				</div>
				<div class="inv-doc-sig">
					<span>Checked by:</span>
					<div class="inv-doc-sig-line">
						<div class="inv-doc-sig-name">${escapeHtml(checkedByName || '________________')}</div>
						<div class="inv-doc-sig-role">(${escapeHtml(checkedByRole)})</div>
					</div>
				</div>
				<div class="inv-doc-sig">
					<span>Received by:</span>
					<div class="inv-doc-sig-line">
						<div class="inv-doc-sig-name">${escapeHtml(receivedByName || '________________')}</div>
						<div class="inv-doc-sig-role">(${escapeHtml(receivedByRole)})</div>
					</div>
				</div>
			</div>

			<p class="inv-doc-tagline">Thank you for patronizing our Business!</p>
		</div>
		<div class="inv-doc-actions">
			<button type="button" class="btn-primary inv-doc-print-btn" id="inv-print-btn"><i class="fa-solid fa-print"></i> Print Invoice</button>
		</div>
	`;

	const openInvoicePrint = () => {
		const doc = document.getElementById('inv-document');
		if (!doc) return;
		const invoiceCss = `
			* { margin:0; padding:0; box-sizing:border-box; }
			body { font-family: "Segoe UI", Arial, sans-serif; padding: 30px; color: #1e293b; font-size: 13px; background: #ffffff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
			.inv-doc { max-width: 760px; margin: 0 auto; }
			.inv-doc-header { display: flex; align-items: flex-start; gap: 14px; margin-bottom: 14px; }
			.inv-doc-logo { width: 72px; height: 72px; border-radius: 8px; object-fit: cover; }
			.inv-doc-company { flex: 1; }
			.inv-doc-company-name { font-size: 1.25rem; font-weight: 700; color: #1a3d5c; margin-bottom: 2px; }
			.inv-doc-company p { font-size: 0.82rem; line-height: 1.5; color: #334155; margin: 0; }
			.inv-doc-title-area { text-align: right; }
			.inv-doc-title { font-size: 1.5rem; color: #1a3d5c; letter-spacing: 2px; }
			.inv-doc-meta { display: flex; justify-content: space-between; margin: 16px 0; gap: 20px; }
			.inv-doc-bill-to { flex: 1; }
			.inv-doc-label { font-weight: 700; font-size: 0.85rem; color: #475569; margin-bottom: 4px; }
			.inv-doc-val-big { font-size: 1rem; font-weight: 600; }
			.inv-doc-val-sub { font-size: 0.85rem; color: #475569; }
			.inv-doc-numbers { text-align: right; }
			.inv-doc-num-row { margin-bottom: 4px; font-size: 0.88rem; }
			.inv-doc-num-row span { color: #64748b; margin-right: 8px; }
			.inv-doc-table { width: 100%; border-collapse: collapse; margin: 16px 0 8px; }
			.inv-doc-table th { background: #1a3d5c; color: #fff; padding: 8px 10px; text-align: left; font-size: 0.82rem; font-weight: 600; }
			.inv-doc-table td { border: 1px solid #cbd5e1; padding: 6px 10px; font-size: 0.85rem; }
			.inv-doc-totals { margin-left: auto; width: 280px; margin-top: 4px; }
			.inv-doc-total-row { display: flex; justify-content: space-between; padding: 5px 10px; font-size: 0.88rem; border-bottom: 1px solid #e2e8f0; }
			.inv-doc-grand { font-weight: 700; background: #f1f5f9; border-bottom: 2px solid #1a3d5c; }
			.inv-doc-terms { margin-top: 20px; }
			.inv-doc-terms p { font-size: 0.82rem; color: #475569; }
			.inv-doc-signatures { display: flex; gap: 24px; margin-top: 28px; }
			.inv-doc-sig { flex: 1; font-size: 0.85rem; font-weight: 600; }
			.inv-doc-sig-line { border: 1px solid #94a3b8; border-radius: 8px; min-height: 58px; margin-top: 4px; padding: 8px 10px; background: #f8fafc; display: grid; gap: 4px; align-content: center; }
			.inv-doc-sig-name { font-size: 0.82rem; color: #0f172a; }
			.inv-doc-sig-role { font-size: 0.74rem; color: #475569; }
			.inv-doc-tagline { text-align: center; font-style: italic; color: #2563eb; margin-top: 28px; font-size: 0.95rem; font-weight: 600; }
			.inv-doc-actions { display: none; }
			.inv-doc-company-name, .inv-doc-title, .inv-doc-table th, .inv-doc-grand, .inv-doc-sig-line, .inv-doc-tagline {
				-webkit-print-color-adjust: exact;
				print-color-adjust: exact;
			}
			@page { size: auto; margin: 12mm; }
			@media print { body { padding: 10px; } }
		`;
		const fullHtml = '<!DOCTYPE html><html><head><title>Invoice ' + invNo + '</title><style>' + invoiceCss + '</style></head><body>' + doc.outerHTML + '</body></html>';
		// Try popup print first; fall back to blob download
		try {
			const printWin = window.open('', '_blank', 'width=800,height=1100');
			if (printWin && printWin.document) {
				printWin.document.write(fullHtml);
				printWin.document.close();
				setTimeout(() => { printWin.focus(); printWin.print(); }, 300);
				return;
			}
		} catch (_e) { /* popup blocked */ }
		// Blob fallback
		const blob = new Blob([fullHtml], { type: 'text/html;charset=utf-8' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = 'invoice-' + invNo + '.html';
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	};

	document.getElementById('inv-print-btn')?.addEventListener('click', () => openInvoicePrint());
	// Dummy reference to satisfy old code path — actual styles now inlined above
	const _unusedPrintRef = '<!DOCTYPE html><html><head><title>Invoice ' + invNo + '</title><style>' +
			'* { margin:0; padding:0; box-sizing:border-box; }' +
			'body { font-family: "Segoe UI", Arial, sans-serif; padding: 30px; color: #1e293b; font-size: 13px; }' +
			'.inv-doc { max-width: 760px; margin: 0 auto; }' +
			'.inv-doc-header { display: flex; align-items: flex-start; gap: 14px; margin-bottom: 14px; }' +
			'.inv-doc-logo { width: 72px; height: 72px; border-radius: 8px; object-fit: cover; }' +
			'.inv-doc-company { flex: 1; }' +
			'.inv-doc-company-name { font-size: 1.25rem; font-weight: 700; color: #1a3d5c; margin-bottom: 2px; }' +
			'.inv-doc-company p { font-size: 0.82rem; line-height: 1.5; color: #334155; margin: 0; }' +
			'.inv-doc-title-area { text-align: right; }' +
			'.inv-doc-title { font-size: 1.5rem; color: #1a3d5c; letter-spacing: 2px; }' +
			'.inv-doc-meta { display: flex; justify-content: space-between; margin: 16px 0; gap: 20px; }' +
			'.inv-doc-bill-to { flex: 1; }' +
			'.inv-doc-label { font-weight: 700; font-size: 0.85rem; color: #475569; margin-bottom: 4px; }' +
			'.inv-doc-val-big { font-size: 1rem; font-weight: 600; }' +
			'.inv-doc-val-sub { font-size: 0.85rem; color: #475569; }' +
			'.inv-doc-numbers { text-align: right; }' +
			'.inv-doc-num-row { margin-bottom: 4px; font-size: 0.88rem; }' +
			'.inv-doc-num-row span { color: #64748b; margin-right: 8px; }' +
			'.inv-doc-table { width: 100%; border-collapse: collapse; margin: 16px 0 8px; }' +
			'.inv-doc-table th { background: #1a3d5c; color: #fff; padding: 8px 10px; text-align: left; font-size: 0.82rem; font-weight: 600; }' +
			'.inv-doc-table td { border: 1px solid #cbd5e1; padding: 6px 10px; font-size: 0.85rem; }' +
			'.inv-doc-totals { margin-left: auto; width: 280px; margin-top: 4px; }' +
	target.querySelector('.inv-detail-approve-btn')?.addEventListener('click', () => {
		if (!canApproveInvoiceStatus(window.__wwUserRole || 'staff')) return;
		const idx = salesModuleData.invoices.findIndex((inv) => inv.id === invoice.id);
		if (idx >= 0) {
			const nowIso = new Date().toISOString();
			const approvedStatus = String(salesModuleData.invoices[idx].requestedStatus || 'pending').toLowerCase() === 'paid' ? 'paid' : 'pending';
			salesModuleData.invoices[idx].status = approvedStatus;
			salesModuleData.invoices[idx].paidDate = approvedStatus === 'paid'
				? (salesModuleData.invoices[idx].paidDate || getTodayDateStr())
				: '';
			if (approvedStatus === 'paid') {
				salesModuleData.invoices[idx].checkedByName = salesModuleData.invoices[idx].checkedByName || (window.__wwCurrentUser?.name || '');
				salesModuleData.invoices[idx].checkedByRole = salesModuleData.invoices[idx].checkedByRole || (window.__wwCurrentUser?.roleLabel || window.__wwCurrentUser?.role || '');
				salesModuleData.invoices[idx].paidByName = salesModuleData.invoices[idx].paidByName || (window.__wwCurrentUser?.name || '');
			}
			salesModuleData.invoices[idx].checkedAt = salesModuleData.invoices[idx].checkedAt || nowIso;
			salesModuleData.invoices[idx].updatedAt = new Date().toISOString();
			saveSalesDataToStorage();
			renderInvoiceDetail(salesModuleData.invoices[idx]);
			/* refresh table if renderSalesPage exists in scope — trigger via custom event */
			document.dispatchEvent(new Event('ww-refresh-sales'));
		}
	});
}

async function initSalesInvoicesPage() {
  try {
	const page = document.body.getAttribute('data-page');
	if (page !== 'invoices' && page !== 'sales') {
		return;
	}
	await clearSalesBrowserCacheIfServerEmpty();
	await reloadSalesMonthsFromServerHard();

	const userRole = await resolveCurrentUserRole();
	const isApprover = canApproveInvoiceStatus(userRole);

	loadSalesDataFromStorage();
	console.log('[Sales] Loaded month:', currentSalesMonth, '| Invoices:', salesModuleData.invoices.length, '| Orders:', salesModuleData.salesOrders.length);

	const ensureSalesSyncWarningBanner = () => {
		const host = document.querySelector('.ops-main');
		if (!host) return null;
		let banner = document.getElementById('sales-sync-warning-banner');
		if (banner) return banner;
		banner = document.createElement('div');
		banner.id = 'sales-sync-warning-banner';
		banner.style.cssText = 'display:none;margin:0 0 12px 0;padding:10px 12px;border-radius:10px;border:1px solid #fecaca;background:#fff1f2;color:#991b1b;font-size:0.9rem;';
		const firstPanel = host.querySelector('.panel');
		if (firstPanel && firstPanel.parentNode === host) host.insertBefore(banner, firstPanel);
		else host.insertBefore(banner, host.firstChild);
		return banner;
	};

	const renderSalesSyncWarningBanner = () => {
		const banner = ensureSalesSyncWarningBanner();
		if (!banner) return;
		const message = getSalesSyncWarning();
		if (!message) {
			banner.style.display = 'none';
			banner.textContent = '';
			return;
		}
		banner.style.display = 'block';
		banner.innerHTML = `<strong>Sync blocked:</strong> ${escapeHtml(message)} Use Add Invoice only for new invoices.`;
	};

	renderSalesSyncWarningBanner();
	document.addEventListener('ww-sales-sync-warning', renderSalesSyncWarningBanner);

	const refreshSalesMonthFromServer = async (targetMonth) => {
		try {
			const month = String(targetMonth || currentSalesMonth || '');
			if (!/^\d{4}-\d{2}$/.test(month)) return false;
			const syncKey = monthStorageKey(month);
			if (hasPendingSalesSyncForKey(syncKey)) {
				const pendingPayload = getPendingSalesSyncPayload(month);
				const snapshot = pendingPayload && typeof pendingPayload === 'object'
					? pendingPayload
					: {
						invoices: [...salesModuleData.invoices],
						salesOrders: [...salesModuleData.salesOrders],
					};
				const flushed = await mergeSyncSalesMonth(month, snapshot);
				if (flushed) clearPendingSalesSync(month);
			}
			const serverData = await loadFromServerForceFresh(syncKey);
			if (month !== currentSalesMonth) return false;
			const changed = mergeServerSalesIntoMemory(serverData, month);
			if (!changed) return false;
			const updatedPayload = buildSalesSyncPayload(month, salesModuleData);
			localStorage.setItem(syncKey, JSON.stringify(updatedPayload));
			if (month !== currentSalesMonth) return false;
			loadMonthData(month);
			renderSalesPage();
			return true;
		} catch (_e) {
			return false;
		}
	};

	/* ── Cross-tab live sync ── */
	if (!window.__wwSalesSyncBound) {
		window.__wwSalesSyncBound = true;
		// BroadcastChannel (instant, same origin)
		try {
			if (!window.__wwSalesChannel) window.__wwSalesChannel = new BroadcastChannel('ww_sales_sync');
			window.__wwSalesChannel.onmessage = (e) => {
				if (e.data && e.data.type === 'sales_updated') {
					loadMonthData(currentSalesMonth);
					renderSalesPage();
				}
			};
		} catch (_e) { /* ignore */ }
		// Fallback: storage event (fires when another tab writes localStorage)
		window.addEventListener('storage', (event) => {
			if (event.key && event.key.startsWith('ww_sales_')) {
				loadMonthData(currentSalesMonth);
				renderSalesPage();
			}
		});
	}

	/* ── Month selector setup ── */
	const monthSelect = document.getElementById('sales-month-select');
	const yearSelect = document.getElementById('sales-year-select');
	const yearLabel = document.getElementById('sales-year-label');
	const newMonthBtn = document.getElementById('new-month-btn');
	const repairMonthBtn = document.getElementById('repair-month-btn');
	let selectedSalesYear = null;

	function populateMonthSelect(options) {
		const opts = options || {};
		if (!monthSelect) return;
		const allMonths = getSalesMonths();
		const years = [...new Set([
			new Date().getFullYear(),
			...allMonths.map((m) => Number(String(m).slice(0, 4))).filter(Number.isFinite),
		])].sort((a, b) => a - b);
		const hasMultiYear = years.length > 1;
		if (yearSelect && yearLabel) {
			yearSelect.style.display = hasMultiYear ? '' : 'none';
			yearLabel.style.display = hasMultiYear ? '' : 'none';
			if (hasMultiYear) {
				if (!selectedSalesYear || !years.includes(selectedSalesYear)) {
					selectedSalesYear = Number(String(currentSalesMonth || allMonths[allMonths.length - 1] || '').slice(0, 4)) || years[years.length - 1];
				}
				yearSelect.innerHTML = [...years].sort((a, b) => b - a).map((y) => `<option value="${y}">${y}</option>`).join('');
				yearSelect.value = String(selectedSalesYear);
			} else {
				selectedSalesYear = years[0] || null;
			}
		}
		const months = hasMultiYear
			? allMonths.filter((m) => Number(String(m).slice(0, 4)) === selectedSalesYear)
			: allMonths;
		monthSelect.innerHTML = months.map((m) =>
			`<option value="${m}" ${m === currentSalesMonth ? 'selected' : ''}>${monthLabel(m)}</option>`
		).join('');
		if (!months.includes(currentSalesMonth) && months.length) {
			currentSalesMonth = months[months.length - 1];
			if (!opts.skipLoad) loadMonthData(currentSalesMonth);
		}
	}
	populateMonthSelect();

	if (monthSelect) {
		monthSelect.addEventListener('change', () => {
			selectedSalesYear = Number(String(monthSelect.value || '').slice(0, 4)) || selectedSalesYear;
			loadMonthData(monthSelect.value);
			populateMonthSelect({ skipLoad: true });
			renderSalesPage();
			refreshSalesMonthFromServer(currentSalesMonth);
		});
	}

	if (yearSelect) {
		yearSelect.addEventListener('change', () => {
			const nextYear = Number(yearSelect.value);
			if (!Number.isFinite(nextYear)) return;
			selectedSalesYear = nextYear;
			const monthsForYear = getSalesMonths().filter((m) => Number(String(m).slice(0, 4)) === selectedSalesYear);
			if (!monthsForYear.length) return;
			loadMonthData(monthsForYear[monthsForYear.length - 1]);
			populateMonthSelect({ skipLoad: true });
			renderSalesPage();
			refreshSalesMonthFromServer(currentSalesMonth);
		});
	}

	if (newMonthBtn) {
		let newMonthInFlight = false;
		newMonthBtn.addEventListener('click', async () => {
			if (newMonthInFlight) {
				showToast('Please wait, the last month is still being saved.', 'info', 'fa-circle-info', 4000);
				return;
			}
			const now0 = new Date();
			const suggestion = `${now0.getFullYear()}-${String(now0.getMonth() + 1).padStart(2, '0')}`;
			const input = prompt('Enter the month as YYYY-MM (for example 2026-07):', suggestion);
			if (input === null) return; // cancelled, nothing to report

			const month = String(input).trim();
			if (!month) {
				showToast('No month was entered. Type it as year-month, like 2026-07.', 'warning', 'fa-triangle-exclamation', 6000);
				return;
			}
			if (!/^\d{4}-\d{2}$/.test(month)) {
				showToast(`"${month}" is not a valid month format. Use YYYY-MM, like 2026-07.`, 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}
			const yearNum = Number(month.slice(0, 4));
			const monthNum = Number(month.slice(5, 7));
			if (monthNum < 1 || monthNum > 12) {
				showToast(`"${month.slice(5, 7)}" is not a real month. The month part must be 01 to 12.`, 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}
			if (month > getTodayDateStr().slice(0, 7)) {
				showToast('Future months appear automatically when the month begins. You can add the current month or a past month.', 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}
			if (yearNum < 2020 || yearNum > now0.getFullYear() + 1) {
				showToast(`The year ${yearNum} looks wrong. Please check it and try again.${isLimitedRole() ? ' If it is correct, please contact the CEO.' : ''}`, 'warning', 'fa-triangle-exclamation', 7000);
				return;
			}

			try { if (window.wwMonthManager) await window.wwMonthManager.reopenMonth(month); } catch (_e) { /* ignore */ }
			const existing = getSalesMonths();
			selectedSalesYear = yearNum || selectedSalesYear;
			if (existing.includes(month)) {
				loadMonthData(month);
				populateMonthSelect();
				renderSalesPage();
				showToast(`${monthLabel(month)} already exists. Switched to it.`, 'info', 'fa-circle-info', 4000);
				return;
			}

			newMonthInFlight = true;
			newMonthBtn.disabled = true;
			const previousMonths = [...existing];
			try {
				const next = [...existing, month].sort();
				localStorage.setItem(MONTHS_KEY, JSON.stringify(next));
				// Our own message is shown below, so mute the generic background one.
				window.__wwLastSyncToastMs = Date.now();
				const saved = await syncToServer(MONTHS_KEY, next);
				if (!saved) {
					// Undo the local add so the month does not appear to exist, then vanish on refresh.
					localStorage.setItem(MONTHS_KEY, JSON.stringify(previousMonths));
					const info = window.__wwLastSyncError || { status: 0 };
					showToast(friendlyErrorMessage(`add ${monthLabel(month)}`, info), 'error', 'fa-circle-exclamation', 10000);
					return;
				}
				loadMonthData(month);
				saveSalesDataToStorage();
				populateMonthSelect();
				renderSalesPage();
				refreshSalesMonthFromServer(currentSalesMonth);
				showToast(`${monthLabel(month)} added.`, 'success', 'fa-circle-check', 4000);
			} catch (err) {
				localStorage.setItem(MONTHS_KEY, JSON.stringify(previousMonths));
				console.error('[Sales] New month failed:', err);
				showToast(friendlyErrorMessage(`add ${monthLabel(month)}`, { status: 0, message: err && err.message }), 'error', 'fa-circle-exclamation', 10000);
			} finally {
				newMonthInFlight = false;
				newMonthBtn.disabled = false;
			}
		});
	}

	if (repairMonthBtn) {
		repairMonthBtn.addEventListener('click', async () => {
			const repairRole = await resolveCurrentUserRole();
			if (repairRole !== 'ceo' && repairRole !== 'manager') { alert('Only the CEO or a manager can repair a month.'); return; }
			const month = currentSalesMonth;
			if (!month) return;
			const ok = window.confirm(`Repair ${monthLabel(month)} consistency now? This keeps your latest entries and rebuilds invoice/sales pairing.`);
			if (!ok) return;
			const summary = repairSalesMonthConsistency(month);
			loadMonthData(month);
			renderSalesPage();
			alert(
				`Repair complete for ${monthLabel(month)}.\n` +
				`Invoices: ${summary.beforeInvoices} -> ${summary.afterInvoices}\n` +
				`Sales Orders: ${summary.beforeOrders} -> ${summary.afterOrders}`
			);
		});
	}

	const todayStr = getTodayDateStr();
	const SI_MODAL_CONFIGS = {
		invoice: {
			title: 'Add Invoice',
			fields: [
				{ id: 'carType', label: 'Car Type', type: 'text', placeholder: 'e.g. Lexus' },
				{ id: 'carNumber', label: 'Car Number', type: 'text', placeholder: 'e.g. GR-1234-20' },
				{ id: 'entryTime', label: 'Entry Time', type: 'time' },
				{ id: 'customer', label: 'Customer Name', type: 'text', required: true },
				{ id: 'address', label: 'Address / P.O. Box', type: 'text', placeholder: 'City / Street / P.O. Box' },
				{ id: 'phone', label: 'Telephone', type: 'text', placeholder: '000-000-0000' },
				{ id: 'product', label: 'Product', type: 'select', required: true, options: getAvailableInvoiceProducts() },
				{ id: 'qty', label: 'Quantity', type: 'number', min: '1', required: true },
				{ id: 'promo', label: 'Promo', type: 'number', min: '0', defaultValue: '0' },
				{ id: 'unitPrice', label: 'Unit Price (GH)', type: 'number', min: '0', step: '0.01', required: true },
				{ id: 'date', label: 'Invoice Date', type: 'date', defaultValue: todayStr, required: true },
				{ id: 'status', label: 'Status', type: 'select', options: ['paid', 'pending'], defaultValue: 'pending' },
				{ id: 'paymentMode', label: 'Payment Mode', type: 'select', options: ['', 'Cash', 'Momo', 'Cash + Momo'] },
			],
		},
		order: {
			title: 'Add Sales Order',
			fields: [
				{ id: 'carType', label: 'Car Type', type: 'text', placeholder: 'e.g. Lexus' },
				{ id: 'carNumber', label: 'Car Number', type: 'text', placeholder: 'e.g. GR-1234-20' },
				{ id: 'customer', label: 'Customer Name', type: 'text', required: true },
				{ id: 'orderDate', label: 'Order Date', type: 'date', defaultValue: todayStr, required: true },
				{ id: 'unitPrice', label: 'Unit Price (GH)', type: 'number', min: '0', step: '0.01', required: true },
				{ id: 'amount', label: 'Amount (GH)', type: 'number', min: '0', step: '0.01', required: true },
				{ id: 'promo', label: 'Promo', type: 'number', min: '0', defaultValue: '0' },
				{ id: 'paymentMode', label: 'Payment Mode', type: 'select', options: ['', 'Cash', 'Momo', 'Cash + Momo'] },
			],
		},
	};

	const addModal = document.getElementById('si-add-modal');
	const modalTitle = document.getElementById('si-modal-title');
	const modalFieldsEl = document.getElementById('si-modal-fields');
	const modalForm = document.getElementById('si-add-form');
	let currentEntity = null;
	let editingSiIdx = -1;
	let currentSubmitTxnId = '';
	let siSubmitInFlight = false;
	const siDraftStorageKey = (entity) => `ww_sales_modal_draft_${currentSalesMonth}_${entity}`;
	const generateClientTxnId = (entity) => `${entity}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

	const clearModalValidation = () => {
		if (!modalFieldsEl) return;
		modalFieldsEl.querySelectorAll('.inv-modal-field').forEach((field) => field.classList.remove('has-error'));
		modalFieldsEl.querySelectorAll('.inv-modal-error').forEach((msg) => { msg.textContent = ''; });
		const summary = modalFieldsEl.querySelector('#si-modal-error-summary');
		if (summary) summary.textContent = '';
	};

	const setFieldValidationError = (fieldId, message) => {
		const input = document.getElementById(`si-field-${fieldId}`);
		if (!input) return;
		const fieldWrap = input.closest('.inv-modal-field');
		if (fieldWrap) fieldWrap.classList.add('has-error');
		const msgEl = document.getElementById(`si-err-${fieldId}`);
		if (msgEl) msgEl.textContent = message;
	};

	const validateModalRequiredFields = (options) => {
		const opts = options || {};
		const focusFirst = opts.focusFirst !== false;
		const showSummary = opts.showSummary !== false;
		const config = SI_MODAL_CONFIGS[currentEntity];
		if (!config) return true;
		clearModalValidation();
		const missing = [];
		for (const field of config.fields) {
			if (!field.required) continue;
			const value = getValue(field.id);
			if (value) continue;
			missing.push(field);
			setFieldValidationError(field.id, `${field.label} is required.`);
		}
		if (!missing.length) return true;
		const summary = modalFieldsEl ? modalFieldsEl.querySelector('#si-modal-error-summary') : null;
		if (summary && showSummary) {
			summary.textContent = 'Please fill the highlighted required fields.';
		}
		if (focusFirst) {
			const firstMissing = document.getElementById(`si-field-${missing[0].id}`);
			if (firstMissing) firstMissing.focus();
		}
		return false;
	};

	const saveModalDraft = (entity) => {
		if (!entity || editingSiIdx >= 0) return;
		const config = SI_MODAL_CONFIGS[entity];
		if (!config) return;
		const values = {};
		config.fields.forEach((field) => {
			const el = document.getElementById(`si-field-${field.id}`);
			if (!el) return;
			values[field.id] = el.value;
		});
		try {
			if (currentSubmitTxnId) values.__txnId = currentSubmitTxnId;
			localStorage.setItem(siDraftStorageKey(entity), JSON.stringify({ values, ts: Date.now() }));
		} catch (_e) { /* ignore */ }
	};

	const clearModalDraft = (entity) => {
		if (!entity) return;
		try {
			localStorage.removeItem(siDraftStorageKey(entity));
		} catch (_e) { /* ignore */ }
	};

	const restoreModalDraft = (entity) => {
		if (!entity || editingSiIdx >= 0) return;
		try {
			const raw = localStorage.getItem(siDraftStorageKey(entity));
			if (!raw) return;
			const parsed = JSON.parse(raw);
			const values = parsed && parsed.values ? parsed.values : null;
			if (!values || typeof values !== 'object') return;
			Object.keys(values).forEach((fieldId) => {
				const el = document.getElementById(`si-field-${fieldId}`);
				if (!el) return;
				if (!String(el.value || '').trim() && values[fieldId] !== undefined && values[fieldId] !== null) {
					el.value = String(values[fieldId]);
				}
			});
		} catch (_e) { /* ignore */ }
	};

	const getModalDraft = (entity) => {
		if (!entity) return null;
		try {
			const raw = localStorage.getItem(siDraftStorageKey(entity));
			if (!raw) return null;
			const parsed = JSON.parse(raw);
			const values = parsed && parsed.values ? parsed.values : null;
			if (!values || typeof values !== 'object') return null;
			const hasAnyValue = Object.values(values).some((v) => String(v || '').trim() !== '');
			return hasAnyValue ? values : null;
		} catch (_e) {
			return null;
		}
	};

	const bindModalLiveHandlers = () => {
		if (!modalFieldsEl) return;
		const controls = modalFieldsEl.querySelectorAll('input, select, textarea');
		controls.forEach((ctrl) => {
			const syncState = () => {
				saveModalDraft(currentEntity);
				validateModalRequiredFields({ focusFirst: false, showSummary: false });
			};
			ctrl.addEventListener('input', syncState);
			ctrl.addEventListener('change', syncState);
			ctrl.addEventListener('blur', () => {
				validateModalRequiredFields({ focusFirst: false, showSummary: false });
			});
		});
	};

	const closeModal = (skipDraft = false) => {
		const savedEntity = currentEntity;
		const wasAdding = editingSiIdx < 0;
		if (!skipDraft && wasAdding && savedEntity) saveModalDraft(savedEntity);
		// Clear state before form reset so any reset-triggered handlers cannot re-save draft.
		currentEntity = null;
		editingSiIdx = -1;
		if (addModal) addModal.style.display = 'none';
		if (modalForm) modalForm.reset();
		clearModalValidation();
		currentSubmitTxnId = '';
		siSubmitInFlight = false;
		if (!skipDraft && wasAdding && savedEntity) renderSalesPage();
	};

	window.addEventListener('beforeunload', () => { if (editingSiIdx < 0 && currentEntity) saveModalDraft(currentEntity); });

	const openModal = (entity, editId, resumeDraft = false) => {
		const config = SI_MODAL_CONFIGS[entity];
		if (!config || !addModal) return;
		currentEntity = entity;
		// Resolve editing index from ID so we always get the right record regardless of array order
		if (editId != null) {
			if (entity === 'invoice') {
				editingSiIdx = salesModuleData.invoices.findIndex((inv) => String(inv.id) === String(editId));
			} else if (entity === 'order') {
				editingSiIdx = salesModuleData.salesOrders.findIndex((ord) => String(ord.id) === String(editId));
			} else {
				editingSiIdx = -1;
			}
		} else {
			editingSiIdx = -1;
		}
		if (editingSiIdx >= 0) {
			currentSubmitTxnId = '';
		} else {
			const draft = getModalDraft(entity);
			const draftTxn = draft && typeof draft.__txnId === 'string' ? draft.__txnId.trim() : '';
			currentSubmitTxnId = draftTxn || generateClientTxnId(entity);
		}
		if (modalTitle) modalTitle.textContent = editingSiIdx >= 0 ? config.title.replace('Add', 'Edit') : config.title;
		if (modalFieldsEl) {
			modalFieldsEl.innerHTML = `<p class="inv-modal-summary-error" id="si-modal-error-summary" aria-live="polite"></p>` + config.fields.map((f) => {
				if (f.type === 'select') {
					return `
						<div class="inv-modal-field">
							<label for="si-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label>
							<select id="si-field-${f.id}" name="${f.id}" ${f.required ? 'required' : ''}>
								${f.options.map((o) => `<option value="${o}"${f.defaultValue !== undefined && String(f.defaultValue) === String(o) ? ' selected' : ''}>${o ? (o.charAt(0).toUpperCase() + o.slice(1)) : ''}</option>`).join('')}
							</select>
							<p class="inv-modal-error" id="si-err-${f.id}" aria-live="polite"></p>
						</div>
					`;
				}
				return `
					<div class="inv-modal-field">
						<label for="si-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label>
						<input
							id="si-field-${f.id}"
							type="${f.type}"
							name="${f.id}"
							${f.required ? 'required' : ''}
							${f.min !== undefined ? `min="${f.min}"` : ''}
							${f.step ? `step="${f.step}"` : ''}
							${f.placeholder ? `placeholder="${f.placeholder}"` : ''}
							${f.defaultValue ? `value="${f.defaultValue}"` : ''}
						>
						<p class="inv-modal-error" id="si-err-${f.id}" aria-live="polite"></p>
					</div>
				`;
			}).join('');
		}
		/* Pre-fill for editing */
		if (editingSiIdx >= 0) {
			let row;
			if (entity === 'invoice') {
				row = salesModuleData.invoices[editingSiIdx];
				if (row && isInvoiceApprovalLocked(row) && !canApproveInvoiceStatus(window.__wwUserRole || userRole || 'staff')) {
					alert('Approved invoices are locked from editing.');
					closeModal(true);
					return;
				}
				if (row) {
					const setVal = (id, v) => { const el = document.getElementById('si-field-' + id); if (el && v !== undefined) el.value = v; };
					setVal('customer', row.customer);
					setVal('address', row.address);
					setVal('phone', row.phone);
					setVal('product', row.product || (row.items && row.items[0] ? row.items[0].name : ''));
					setVal('qty', row.items && row.items[0] ? row.items[0].qty : 1);
					setVal('unitPrice', row.items && row.items[0] ? row.items[0].unitPrice : row.amount);
					setVal('promo', row.promo || 0);
					setVal('date', row.date);
					setVal('status', (row.status === 'pending_approval' ? row.requestedStatus : row.status) || 'pending');
					setVal('paymentMode', row.paymentMode);
					setVal('carType', row.carType || '');
					setVal('carNumber', row.carNumber || '');
					setVal('entryTime', row.entryTime || '');
				}
			} else if (entity === 'order') {
				row = salesModuleData.salesOrders[editingSiIdx];
				if (row) {
					const setVal = (id, v) => { const el = document.getElementById('si-field-' + id); if (el && v !== undefined) el.value = v; };
					setVal('customer', row.customer);
					setVal('orderDate', row.orderDate);
					setVal('unitPrice', row.rate || (row.bags && row.amount ? +(row.amount / row.bags).toFixed(2) : ''));
					setVal('amount', row.amount);
					setVal('promo', row.promo || 0);
					setVal('paymentMode', row.paymentMode);
					setVal('carType', row.carType || '');
					setVal('carNumber', row.carNumber || '');
				}
			}
		}
		if (resumeDraft) restoreModalDraft(entity);
		if (entity === 'invoice') {
			const statusLabel = document.querySelector('label[for="si-field-status"]');
			const actorRole = normalizeRole(window.__wwUserRole || userRole || currentSigner?.role || 'staff');
			if (statusLabel && !canApproveInvoiceStatus(actorRole)) {
				statusLabel.textContent = 'Requested Status (Manager/CEO Approval Required)';
			}
		}
		if (editingSiIdx < 0 && entity === 'invoice') {
			const productField = document.getElementById('si-field-product');
			if (productField && !String(productField.value || '').trim() && productField.options && productField.options.length) {
				productField.value = productField.options[0].value;
			}
		}
		addModal.style.display = 'flex';
		/* Auto-calculate promo when qty changes: 4 bags per 100 */
		const qtyField = document.getElementById('si-field-qty');
		const promoField = document.getElementById('si-field-promo');
		if (qtyField && promoField) {
			qtyField.addEventListener('input', () => {
				const qty = parseInt(qtyField.value) || 0;
				promoField.value = qty > 100 ? Math.floor(qty / 100) * 4 : 0;
			});
		}
		const firstInput = modalFieldsEl && modalFieldsEl.querySelector('input, select');
		if (firstInput) firstInput.focus();
		clearModalValidation();
		bindModalLiveHandlers();
		validateModalRequiredFields({ focusFirst: false, showSummary: false });
	};

	document.getElementById('si-modal-close')?.addEventListener('click', closeModal);
	document.getElementById('si-modal-cancel')?.addEventListener('click', closeModal);
	addModal?.addEventListener('click', (e) => { if (e.target === addModal) closeModal(); });

	const getValue = (id) => {
		const el = document.getElementById(`si-field-${id}`);
		return el ? el.value.trim() : '';
	};
	const getNum = (id) => {
		const v = Number(getValue(id));
		return Number.isFinite(v) && v >= 0 ? v : 0;
	};
	const currentSigner = window.__wwCurrentUser || getCachedSessionUser();

	const validateEntryMonth = (fieldId, isoDate) => {
		return validateIsoDateForLockedMonth(isoDate, currentSalesMonth, {
			fieldId,
			fieldLabel: 'Date',
			inputId: `si-field-${fieldId}`,
			setFieldError: setFieldValidationError,
			setSummary: (message) => {
				const summary = modalFieldsEl ? modalFieldsEl.querySelector('#si-modal-error-summary') : null;
				if (summary) summary.textContent = message;
			},
			notify: false,
		});
	};

	if (modalForm && !modalForm.dataset.bound) {
		modalForm.dataset.bound = '1';
		modalForm.addEventListener('submit', (event) => {
			event.preventDefault();
			if (!currentEntity) return;
			if (siSubmitInFlight) return;
			if (!validateModalRequiredFields()) return;
			siSubmitInFlight = true;
			const finalizeSubmit = () => { siSubmitInFlight = false; };
			const submitTxnId = editingSiIdx >= 0 ? '' : (currentSubmitTxnId || generateClientTxnId(currentEntity));
			if (editingSiIdx < 0) currentSubmitTxnId = submitTxnId;

			try {

			if (currentEntity === 'invoice') {
				const customer = getValue('customer');
				const product = getValue('product');
				if (!customer || !product) return;
				const invDate = getValue('date') || todayStr;
				if (!validateEntryMonth('date', invDate)) return;
				const existingInvoice = editingSiIdx >= 0 ? salesModuleData.invoices[editingSiIdx] : null;
				const actorRole = normalizeRole(window.__wwUserRole || userRole || currentSigner?.role || 'staff');
				const actorCanApprove = canApproveInvoiceStatus(actorRole);
				const chosenStatusRaw = String(getValue('status') || existingInvoice?.requestedStatus || existingInvoice?.status || 'pending').toLowerCase();
				const chosenStatus = chosenStatusRaw === 'paid' ? 'paid' : 'pending';
				const invData = {
					customer,
					address: getValue('address'),
					phone: getValue('phone'),
					date: invDate,
					paidDate: actorCanApprove && chosenStatus === 'paid' ? invDate : '',
					status: actorCanApprove ? chosenStatus : 'pending_approval',
					requestedStatus: actorCanApprove ? undefined : chosenStatus,
					paymentMode: getValue('paymentMode'),
					carType: getValue('carType'),
					carNumber: getValue('carNumber'),
					entryTime: getValue('entryTime'),
					promo: getNum('promo'),
					promoNote: existingInvoice?.promoNote || '',
					product,
					items: [{ name: product, qty: getNum('qty') || 1, unitPrice: getNum('unitPrice') }],
					deliveryFee: 0,
					createdByName: existingInvoice?.createdByName || currentSigner?.name || '',
					createdByRole: existingInvoice?.createdByRole || currentSigner?.roleLabel || currentSigner?.role || '',
					preparedByName: existingInvoice?.preparedByName || currentSigner?.name || '',
					receivedByName: existingInvoice?.receivedByName || currentSigner?.name || '',
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					...(submitTxnId ? { clientTxnId: submitTxnId, idempotencyKey: submitTxnId } : {}),
				};
				invData.rate = invData.items[0].unitPrice;
				invData.amount = invData.items[0].qty * invData.items[0].unitPrice;
					if (actorCanApprove && String(invData.status || '').toLowerCase() === 'paid') {
						invData.checkedByName = existingInvoice?.checkedByName || currentSigner?.name || '';
						invData.checkedByRole = existingInvoice?.checkedByRole || currentSigner?.roleLabel || currentSigner?.role || '';
						invData.paidByName = existingInvoice?.paidByName || currentSigner?.name || '';
					}
				if (actorCanApprove && String(invData.status || '').toLowerCase() === 'paid' && Number(invData.amount || 0) <= 0) {
					setFieldValidationError('unitPrice', 'Paid invoices must have an amount greater than 0.');
					const summary = modalFieldsEl ? modalFieldsEl.querySelector('#si-modal-error-summary') : null;
					if (summary) summary.textContent = 'Paid invoices cannot be saved with a zero amount.';
					const unitPriceInput = document.getElementById('si-field-unitPrice');
					if (unitPriceInput) unitPriceInput.focus();
					return;
				}
				let savedInvoice;
				if (editingSiIdx >= 0 && salesModuleData.invoices[editingSiIdx]) {
					if (isInvoiceApprovalLocked(salesModuleData.invoices[editingSiIdx]) && !canApproveInvoiceStatus(window.__wwUserRole || userRole || 'staff')) {
						alert('Approved invoices are locked from editing.');
						return;
					}
					Object.assign(salesModuleData.invoices[editingSiIdx], invData);
					savedInvoice = salesModuleData.invoices[editingSiIdx];
					appendPrivilegedActionAudit({
						action: 'edit',
						module: 'invoices',
						entity: 'invoice',
						recordId: String(savedInvoice?.id || ''),
						summary: summarizeAuditRecord(savedInvoice),
						details: 'Edited invoice details',
						month: currentSalesMonth,
					});
				} else {
					const existingByTxn = submitTxnId
						? salesModuleData.invoices.find((inv) => String(inv?.clientTxnId || '') === String(submitTxnId))
						: null;
					if (existingByTxn) {
						saveSalesDataToStorage();
						const savedEntity = currentEntity;
						clearModalDraft(savedEntity);
						closeModal(true);
						clearModalDraft(savedEntity);
						renderSalesPage();
						return;
					} else {
						invData.id = nextInvoiceId();
						unmarkSalesDeletion(currentSalesMonth, 'invoice', invData.id);
						unmarkSalesDeletion(currentSalesMonth, 'order', `SO${String(invData.id).slice(3)}`);
						if (!invData.createdAt) invData.createdAt = new Date().toISOString();
						salesModuleData.invoices.push(invData);
						savedInvoice = invData;
						appendSalesAddAuditMarker({
							type: 'invoice_add',
							month: currentSalesMonth,
							txnId: submitTxnId,
							invoiceId: invData.id,
							orderId: `SO${String(invData.id).slice(3)}`,
							customer,
						});
					}
				}
				upsertSalesOrderFromInvoice(savedInvoice);
			}

			if (currentEntity === 'order') {
				const customer = getValue('customer');
				if (!customer) return;
				const orderDate = getValue('orderDate') || todayStr;
				if (!validateEntryMonth('orderDate', orderDate)) return;
				const existingOrder = editingSiIdx >= 0 ? salesModuleData.salesOrders[editingSiIdx] : null;
				const chosenStatus = existingOrder?.requestedStatus || existingOrder?.status || 'delivered';
				const ordData = {
					customer,
					orderDate,
					deliveryDate: existingOrder?.deliveryDate || orderDate,
					rate: getNum('unitPrice'),
					amount: getNum('amount'),
					promo: getNum('promo'),
					promoNote: existingOrder?.promoNote || '',
					paymentMode: getValue('paymentMode'),
					carType: getValue('carType'),
					carNumber: getValue('carNumber'),
					status: chosenStatus,
					requestedStatus: undefined,
					updatedAt: new Date().toISOString(),
					...(submitTxnId ? { clientTxnId: submitTxnId, idempotencyKey: submitTxnId } : {}),
				};
				if (editingSiIdx >= 0 && salesModuleData.salesOrders[editingSiIdx]) {
					Object.assign(salesModuleData.salesOrders[editingSiIdx], ordData);
					const linkedOrder = salesModuleData.salesOrders[editingSiIdx];
					appendPrivilegedActionAudit({
						action: 'edit',
						module: 'sales',
						entity: 'order',
						recordId: String(linkedOrder?.id || ''),
						summary: summarizeAuditRecord(linkedOrder),
						details: 'Edited sales order details',
						month: currentSalesMonth,
					});
					const derivedInvoiceId = linkedOrder && linkedOrder.id ? `INV${String(linkedOrder.id).slice(2)}` : '';
					const linkedInvoice = salesModuleData.invoices.find((inv) => String(inv.id) === String(linkedOrder?.sourceInvoiceId || ''))
						|| salesModuleData.invoices.find((inv) => String(inv.id) === String(derivedInvoiceId));
					if (linkedInvoice) {
						const firstItem = Array.isArray(linkedInvoice.items) && linkedInvoice.items[0] ? linkedInvoice.items[0] : null;
						const qty = Number((linkedOrder?.bags || (firstItem && firstItem.qty) || 1) || 1);
						const unitPrice = qty > 0 ? +(ordData.amount / qty).toFixed(2) : ordData.rate;
						linkedInvoice.customer = ordData.customer;
						linkedInvoice.date = ordData.orderDate;
						linkedInvoice.paidDate = String(ordData.status || '').toLowerCase() === 'paid' ? ordData.orderDate : (linkedInvoice.paidDate || '');
						if (String(ordData.status || '').toLowerCase() === 'paid') {
							linkedInvoice.checkedByName = linkedInvoice.checkedByName || currentSigner?.name || '';
							linkedInvoice.checkedByRole = linkedInvoice.checkedByRole || currentSigner?.roleLabel || currentSigner?.role || '';
							linkedInvoice.paidByName = linkedInvoice.paidByName || currentSigner?.name || '';
						}
						linkedInvoice.paymentMode = ordData.paymentMode;
						linkedInvoice.carType = ordData.carType;
						linkedInvoice.carNumber = ordData.carNumber;
						linkedInvoice.promo = Number(ordData.promo || 0);
						linkedInvoice.rate = unitPrice;
						linkedInvoice.amount = Number(ordData.amount || 0);
						linkedInvoice.items = [{
							name: (firstItem && firstItem.name) || linkedInvoice.product || 'Mobile water (500ML)',
							qty,
							unitPrice,
						}];
						linkedInvoice.updatedAt = ordData.updatedAt;
					}
				} else {
					const existingOrderByTxn = submitTxnId
						? salesModuleData.salesOrders.find((ord) => String(ord?.clientTxnId || '') === String(submitTxnId))
						: null;
					if (existingOrderByTxn) {
						saveSalesDataToStorage();
						const savedEntity = currentEntity;
						clearModalDraft(savedEntity);
						closeModal(true); // skip draft re-save — we just submitted successfully
						clearModalDraft(savedEntity);
						renderSalesPage();
						return;
					}
					alert('To prevent duplicate invoices, new records must be created through "Add Invoice" only.');
					return;
				}
			}

			saveSalesDataToStorage();
			const savedEntity = currentEntity;
			clearModalDraft(savedEntity);
			closeModal(true); // skip draft re-save — we just submitted successfully
			clearModalDraft(savedEntity);
			renderSalesPage();
			} finally {
				finalizeSubmit();
			}
		});
	}

	document.addEventListener('click', (event) => {
		const button = event.target.closest('.si-add-btn[data-add-entity]');
		if (button) { openModal(button.getAttribute('data-add-entity'), undefined, false); return; }
		const resumeDraftBtn = event.target.closest('.si-resume-draft-btn[data-draft-entity]');
		if (resumeDraftBtn) { event.stopPropagation(); openModal(resumeDraftBtn.getAttribute('data-draft-entity'), undefined, true); return; }
		const clearDraftBtn = event.target.closest('.si-clear-draft-btn[data-draft-entity]');
		if (clearDraftBtn) {
			event.stopPropagation();
			clearModalDraft(clearDraftBtn.getAttribute('data-draft-entity'));
			renderSalesPage();
			return;
		}
		const editBtn = event.target.closest('.si-edit-btn');
		if (editBtn) {
			event.stopPropagation();
			openModal(editBtn.getAttribute('data-edit-entity'), editBtn.getAttribute('data-edit-id'));
			return;
		}
		const deleteBtn = event.target.closest('.si-delete-btn');
		if (deleteBtn) {
			event.stopPropagation();
			const entity = deleteBtn.getAttribute('data-delete-entity');
			const deleteId = deleteBtn.getAttribute('data-delete-id');
			const label = entity === 'invoice' ? 'invoice' : 'sales order';
			if (!window.confirm('Delete this ' + label + '? This cannot be undone.')) return;
			if (entity === 'invoice') {
				const idx = salesModuleData.invoices.findIndex((inv) => String(inv.id) === String(deleteId));
				const inv = idx >= 0 ? salesModuleData.invoices[idx] : null;
				if (inv) moveAppDataDeleteToTrash('invoices', inv, { kind: 'appDataArray', key: monthStorageKey(currentSalesMonth), arrayPath: 'invoices' });
				if (inv && inv.id) markSalesDeletion(currentSalesMonth, 'invoice', inv.id);
				if (idx >= 0) salesModuleData.invoices.splice(idx, 1);
				if (inv && inv.id) {
					const soIdx = salesModuleData.salesOrders.findIndex((o) => o.sourceInvoiceId === inv.id || o.id === `SO${String(inv.id).slice(3)}`);
					if (soIdx >= 0) {
						markSalesDeletion(currentSalesMonth, 'order', salesModuleData.salesOrders[soIdx].id);
						moveAppDataDeleteToTrash('sales', salesModuleData.salesOrders[soIdx], { kind: 'appDataArray', key: monthStorageKey(currentSalesMonth), arrayPath: 'salesOrders' });
						salesModuleData.salesOrders.splice(soIdx, 1);
					}
				}
				showDeleteToast(`Invoice ${inv ? inv.id : ''} deleted.`);
			} else if (entity === 'order') {
				const idx = salesModuleData.salesOrders.findIndex((ord) => String(ord.id) === String(deleteId));
				const ord = idx >= 0 ? salesModuleData.salesOrders[idx] : null;
				if (ord) moveAppDataDeleteToTrash('sales', ord, { kind: 'appDataArray', key: monthStorageKey(currentSalesMonth), arrayPath: 'salesOrders' });
				if (ord && ord.id) markSalesDeletion(currentSalesMonth, 'order', ord.id);
				if (idx >= 0) salesModuleData.salesOrders.splice(idx, 1);
				showDeleteToast(`Sales order ${ord ? ord.id : ''} deleted.`);
			}
			saveSalesDataToStorage();
			renderSalesPage();
		}
		const approveBtn = event.target.closest('.si-approve-btn');
		if (approveBtn) {
			event.stopPropagation();
			if (!canApproveInvoiceStatus(window.__wwUserRole || userRole || 'staff')) return;
			const entity = approveBtn.getAttribute('data-approve-entity');
			const approveId = approveBtn.getAttribute('data-approve-id');
			const nowIso = new Date().toISOString();
			if (entity === 'invoice') {
				const inv = salesModuleData.invoices.find((i) => String(i.id) === String(approveId));
				if (inv) {
					const approvedStatus = String(inv.requestedStatus || 'pending').toLowerCase() === 'paid' ? 'paid' : 'pending';
					inv.status = approvedStatus;
					inv.paidDate = approvedStatus === 'paid' ? (inv.paidDate || getTodayDateStr()) : '';
					if (approvedStatus === 'paid') {
						inv.checkedByName = inv.checkedByName || currentSigner?.name || '';
						inv.checkedByRole = inv.checkedByRole || currentSigner?.roleLabel || currentSigner?.role || '';
						inv.paidByName = inv.paidByName || currentSigner?.name || '';
					}
					inv.updatedAt = nowIso;
					delete inv.requestedStatus;
					upsertSalesOrderFromInvoice(inv);
				}
			} else if (entity === 'order') {
				const ord = salesModuleData.salesOrders.find((o) => String(o.id) === String(approveId));
				if (ord) {
					ord.status = ord.requestedStatus || 'confirmed';
					ord.updatedAt = nowIso;
					delete ord.requestedStatus;
					const derivedInvoiceId = `INV${String(ord.id || '').slice(2)}`;
					const inv = salesModuleData.invoices.find((i) => String(i.id) === String(ord.sourceInvoiceId || ''))
						|| salesModuleData.invoices.find((i) => String(i.id) === String(derivedInvoiceId));
					if (inv) {
						inv.status = ord.status;
						inv.updatedAt = nowIso;
					}
				}
			}
			saveSalesDataToStorage();
			renderSalesPage();
		}
	});

	function autoDetectOverdue() {
		const today = new Date(todayStr);
		let changed = false;
		salesModuleData.invoices.forEach((inv) => {
			if (inv.status === 'pending' && inv.paidDate && new Date(inv.paidDate) < today) {
				inv.status = 'overdue';
				inv.updatedAt = new Date().toISOString();
				upsertSalesOrderFromInvoice(inv);
				changed = true;
			}
		});
		salesModuleData.salesOrders.forEach((order) => {
			if (['confirmed', 'processing', 'shipped'].includes(order.status) && order.deliveryDate && new Date(order.deliveryDate) < today) {
				order.status = 'overdue';
				order.updatedAt = new Date().toISOString();
				changed = true;
			}
		});
		if (changed) saveSalesDataToStorage();
	}

	function handleFollowUp(orderId) {
		const order = salesModuleData.salesOrders.find((o) => o.id === orderId);
		if (!order) return;
		const note = prompt(`Follow-up note for ${orderId}:`);
		if (note === null) return;
		if (!order.followUps) order.followUps = [];
		order.followUps.push({ date: todayStr, note });
		saveSalesDataToStorage();
		renderSalesPage();
	}

	function renderSalesPage() {
		autoDetectOverdue();

		const getIdNum = (id) => { const m = String(id || '').match(/(\d+)$/); return m ? Number(m[1]) : 0; };
		const invoiceRows = salesModuleData.invoices.map((invoice, origIdx) => {
			return { ...invoice, _origIdx: origIdx };
		}).sort((a, b) => {
			const dateDiff = compareDateLikeValues(a.date, b.date);
			return dateDiff !== 0 ? dateDiff : getIdNum(a.id) - getIdNum(b.id);
		});
		const approvalQueue = invoiceRows.filter((invoice) => isInvoicePendingApproval(invoice));
		const registerInvoices = invoiceRows.filter((invoice) => !isInvoicePendingApproval(invoice));
		const orders = salesModuleData.salesOrders.map((order, origIdx) => ({ ...order, _origIdx: origIdx })).sort((a, b) => {
			const dateDiff = compareDateLikeValues(a.orderDate || a.date, b.orderDate || b.date);
			return dateDiff !== 0 ? dateDiff : getIdNum(a.id) - getIdNum(b.id);
		});

		const totalInvoices = registerInvoices.length;
		const overallSales = getAllSalesData();
		const overallInvoiceCount = Array.isArray(overallSales.invoices) ? overallSales.invoices.length : 0;
		const invoiceRevenue = registerInvoices.filter((inv) => inv.status === 'paid').reduce((sum, inv) => sum + inv.amount, 0);
		const pendingApprovalAmt = approvalQueue.reduce((sum, inv) => sum + Number(inv.amount || 0), 0);
		const pendingPaymentInvoices = registerInvoices.filter((inv) => inv.status === 'pending');
		const pendingPaymentAmt = pendingPaymentInvoices.reduce((sum, inv) => sum + Number(inv.amount || 0), 0);
		const pendingInvoices = pendingApprovalAmt + pendingPaymentAmt;
		const pendingApprovalCount = approvalQueue.length;
		const pendingPaymentCount = pendingPaymentInvoices.length;
		const allSalesInvoices = Array.isArray(overallSales.invoices) ? overallSales.invoices : [];
		const allPendingInvoices = allSalesInvoices.filter((inv) => normalizeInvoiceStatus(inv && inv.status) === 'pending_approval' || normalizeInvoiceStatus(inv && inv.status) === 'pending');
		const totalPendingAmt = allPendingInvoices.reduce((sum, inv) => sum + Number(inv.amount || 0), 0);
		const totalPendingCount = allPendingInvoices.length;
		const pendingSales = orders.filter((o) => ['confirmed', 'processing', 'shipped'].includes(o.status)).reduce((sum, o) => sum + Number(o.amount || 0), 0);
		const overdueInvAmt = registerInvoices.filter((inv) => inv.status === 'overdue').reduce((sum, inv) => sum + inv.amount, 0);
		const overdueTotal = overdueInvAmt;

		const stats = document.getElementById('si-stats-row');
		if (stats) {
			const invoicePromo = invoiceRows.reduce((sum, inv) => sum + (inv.promo || 0), 0);
			const totalBagsSold = invoiceRows.reduce((sum, inv) => sum + ((inv.items && inv.items[0] ? inv.items[0].qty : 0) || 0), 0);
			const nonPromoBags = totalBagsSold - invoicePromo;
			const promoExpense = invoiceRows.filter((inv) => inv.status === 'paid').reduce((sum, inv) => {
				const rate = Number(inv.rate || (inv.items && inv.items[0] ? inv.items[0].unitPrice : 0) || 0);
				return sum + (Number(inv.promo || 0) * rate);
			}, 0);
			const hideMoney = window.__wwUserRole === 'supervisor' || window.__wwUserRole === 'staff';
			stats.innerHTML = `
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-file-invoice"></i></div><p class="s-label">Total Invoices (${monthLabel(currentSalesMonth)})</p><p class="s-value">${totalInvoices}</p><p class="s-meta">${orders.length} sales order${orders.length !== 1 ? 's' : ''} in ${monthLabel(currentSalesMonth)} • ${overallInvoiceCount} overall</p></div>
				<div class="stat-card" ${hideMoney ? 'style="display:none"' : ''}><div class="s-icon"><i class="fa-solid fa-dollar-sign"></i></div><p class="s-label">Total Revenue</p><p class="s-value">${formatCurrency(invoiceRevenue)}</p><p class="s-meta split-meta"><span>From paid invoices (gross)</span><span>Promo cost: ${formatCurrency(promoExpense)} (expensed)</span></p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-gift"></i></div><p class="s-label">Total Promo Bags</p><p class="s-value">${formatNumber(invoicePromo)}</p><p class="s-meta split-meta"><span>Total bags: ${formatNumber(totalBagsSold)}</span><span>Non-promo: ${formatNumber(nonPromoBags)}</span><span>Promo: ${formatNumber(invoicePromo)}</span></p></div>
				<div class="stat-card" ${hideMoney ? 'style="display:none"' : ''}><div class="s-icon"><i class="fa-solid fa-clock"></i></div><p class="s-label">Pending</p><p class="s-value">${formatCurrency(pendingInvoices)}</p><p class="s-meta split-meta"><span>Awaiting approval (${monthLabel(currentSalesMonth)}): ${formatCurrency(pendingApprovalAmt)} (${pendingApprovalCount})</span><span>Awaiting payment (${monthLabel(currentSalesMonth)}): ${formatCurrency(pendingPaymentAmt)} (${pendingPaymentCount})</span><span>Total pending (all months): ${formatCurrency(totalPendingAmt)} (${totalPendingCount})</span></p></div>
				<div class="stat-card ${overdueTotal > 0 ? 'stat-card-alert' : ''}" ${hideMoney ? 'style="display:none"' : ''}><div class="s-icon"><i class="fa-solid fa-circle-exclamation"></i></div><p class="s-label">Overdue</p><p class="s-value">${formatCurrency(overdueTotal)}</p><p class="s-meta">${overdueTotal > 0 ? 'From overdue invoices' : 'All clear'}</p></div>
			`;
		}

		const invoiceBody = document.getElementById('invoice-tbody');
		const hideMoney = window.__wwUserRole === 'supervisor' || window.__wwUserRole === 'staff';
		const invoiceDraft = getModalDraft('invoice');
		const orderDraft = getModalDraft('order');
		const selectedInvoiceId = String(window.__wwSelectedInvoiceId || '');
		const canManageInvoices = canApproveInvoiceStatus(window.__wwUserRole || 'staff');
		const approvalsBadge = document.getElementById('approvals-queue-badge');
		if (approvalsBadge) {
			approvalsBadge.style.display = approvalQueue.length ? 'inline-grid' : 'none';
			approvalsBadge.textContent = String(approvalQueue.length);
		}
		if (invoiceBody) {
			const draftRow = invoiceDraft ? `
				<tr class="draft-row">
					<td>DRAFT</td>
					<td>${escapeHtml(invoiceDraft.customer || 'Unsaved invoice')}${invoiceDraft.entryTime ? `<small style="display:block;color:#6b7280">${escapeHtml(invoiceDraft.entryTime)}</small>` : ''}</td>
					<td>${escapeHtml(invoiceDraft.promo || '')}</td>
					<td>${escapeHtml(invoiceDraft.qty || '')}</td>
					<td>${hideMoney ? '—' : escapeHtml(invoiceDraft.unitPrice || '')}</td>
					<td>${escapeHtml(formatDateDisplay(invoiceDraft.date || ''))}</td>
					<td>${hideMoney ? '—' : ''}</td>
					<td>${escapeHtml(invoiceDraft.paymentMode || '')}</td>
					<td>${escapeHtml(formatVehicleLabel(invoiceDraft.carType, invoiceDraft.carNumber))}</td>
					<td><span class="status-pill status-orange">Draft (Unsaved)</span></td>
					<td><div class="row-actions"><button class="btn-edit si-resume-draft-btn" data-draft-entity="invoice" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete si-clear-draft-btn" data-draft-entity="invoice" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			` : '';
			invoiceBody.innerHTML = draftRow + registerInvoices.map((invoice) => {
				const locked = isInvoiceApprovalLocked(invoice);
				const statusLabel = getInvoiceStatusLabel(invoice);
				const editDeleteBtns = canManageInvoices
					? `<button class="btn-edit si-edit-btn" data-edit-entity="invoice" data-edit-id="${invoice.id}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete si-delete-btn" data-delete-entity="invoice" data-delete-id="${invoice.id}"><i class="fa-solid fa-trash"></i></button>`
					: '';
				const rowActions = editDeleteBtns;
				return `
					<tr class="selectable" data-invoice-id="${invoice.id}">
						<td>${getInvoiceDisplayId(invoice)}</td>
						<td>${invoice.customer}${invoice.entryTime ? `<small style="display:block;color:#6b7280">${invoice.entryTime}</small>` : ''}</td>
						<td>${invoice.promo ? invoice.promo + (invoice.promoNote ? ' <small style="color:#6b7280">(' + invoice.promoNote + ')</small>' : '') : ''}</td>
						<td>${invoice.items && invoice.items[0] ? invoice.items[0].qty : ''}</td>
						<td>${hideMoney ? '—' : (invoice.rate ? invoice.rate : (invoice.items && invoice.items[0] && invoice.items[0].qty ? (invoice.amount / invoice.items[0].qty).toFixed(1) : ''))}</td>
						<td>${formatDateDisplay(invoice.date)}</td>
						<td>${hideMoney ? '—' : formatCurrency(invoice.amount)}</td>
						<td>${invoice.paymentMode || ''}</td>
						<td>${formatVehicleLabel(invoice.carType, invoice.carNumber)}</td>
						<td><span class="status-pill ${statusPillClass(invoice.status)}">${statusLabel}</span></td>
						<td>${rowActions ? `<div class="row-actions">${rowActions}</div>` : ''}</td>
					</tr>
				`;
			}).join('');

			invoiceBody.querySelectorAll('tr[data-invoice-id]').forEach((row) => {
				if (selectedInvoiceId && row.getAttribute('data-invoice-id') === selectedInvoiceId) {
					row.classList.add('row-selected');
				}
				row.addEventListener('click', () => {
					invoiceBody.querySelectorAll('tr').forEach((r) => r.classList.remove('row-selected'));
					row.classList.add('row-selected');
					const invoice = salesModuleData.invoices.find((inv) => inv.id === row.getAttribute('data-invoice-id'));
					renderInvoiceDetail(invoice);
				});
			});
		}

		/* Right-panel: show clickable invoice list instead of empty placeholder */
		const detailContent = document.getElementById('invoice-detail-content');
		if (detailContent) {
			if (registerInvoices.length === 0) {
				window.__wwSelectedInvoiceId = '';
				detailContent.innerHTML = '<p class="detail-placeholder">No approved invoices yet. Add one to get started.</p>';
			} else if (!detailContent.querySelector('.detail-section')) {
				detailContent.innerHTML = '<ul class="invoice-quick-list">' + registerInvoices.map((inv) => {
					const statusLabel = getInvoiceStatusLabel(inv);
					return `<li class="invoice-quick-item" data-qid="${inv.id}">
						<span class="iq-id">${getInvoiceDisplayId(inv)}</span>
						<span class="iq-customer">${inv.customer}</span>
						<span class="iq-amount">${formatCurrency(inv.amount)}</span>
						<span class="status-pill ${statusPillClass(inv.status)}">${statusLabel}</span>
					</li>`;
				}).join('') + '</ul>';
				detailContent.querySelectorAll('.invoice-quick-item').forEach((li) => {
					li.addEventListener('click', () => {
						const inv = salesModuleData.invoices.find((i) => i.id === li.getAttribute('data-qid'));
						if (inv) renderInvoiceDetail(inv);
						/* also highlight the table row */
						if (invoiceBody) {
							invoiceBody.querySelectorAll('tr').forEach((r) => r.classList.remove('row-selected'));
							const matchRow = invoiceBody.querySelector(`tr[data-invoice-id="${inv.id}"]`);
							if (matchRow) matchRow.classList.add('row-selected');
						}
					});
				});
			}
			if (selectedInvoiceId) {
				const selectedInvoice = salesModuleData.invoices.find((inv) => String(inv.id) === selectedInvoiceId);
				if (selectedInvoice) {
					renderInvoiceDetail(selectedInvoice);
					if (invoiceBody) {
						invoiceBody.querySelectorAll('tr').forEach((r) => r.classList.remove('row-selected'));
						const matchRow = invoiceBody.querySelector(`tr[data-invoice-id="${selectedInvoice.id}"]`);
						if (matchRow) matchRow.classList.add('row-selected');
					}
				}
			}
		}

		const ordersBody = document.getElementById('orders-tbody');
		if (ordersBody) {
			const draftOrderRow = orderDraft ? `
				<tr class="draft-row">
					<td>DRAFT</td>
					<td>${escapeHtml(orderDraft.customer || 'Unsaved sales order')}</td>
					<td>${escapeHtml(orderDraft.promo || '')}</td>
					<td></td>
					<td>${hideMoney ? '—' : escapeHtml(orderDraft.unitPrice || '')}</td>
					<td>${escapeHtml(formatDateDisplay(orderDraft.orderDate || ''))}</td>
					<td>${hideMoney ? '—' : escapeHtml(orderDraft.amount || '')}</td>
					<td>${escapeHtml(orderDraft.paymentMode || '')}</td>
					<td>${escapeHtml(formatVehicleLabel(orderDraft.carType, orderDraft.carNumber))}</td>
					<td><span class="status-pill status-orange">Draft (Unsaved)</span></td>
					<td><div class="row-actions"><button class="btn-edit si-resume-draft-btn" data-draft-entity="order" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete si-clear-draft-btn" data-draft-entity="order" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			` : '';
			ordersBody.innerHTML = draftOrderRow + orders.map((order) => {
				const showFollowUp = ['overdue', 'confirmed', 'processing', 'shipped'].includes(order.status);
				const followUpCount = (order.followUps && order.followUps.length) || 0;
				const statusLabel = order.status === 'pending_approval' ? 'Pending Approval' : order.status;
				const orderDateDisplay = formatDateDisplay(order.orderDate);
				const deliveryDateNote = order.deliveryDate && order.deliveryDate !== order.orderDate
					? `<small style="display:block;color:#6b7280">Delivery: ${formatDateDisplay(order.deliveryDate)}</small>`
					: '';
				const approveBtn = isApprover && order.status === 'pending_approval'
					? `<button class="btn-approve si-approve-btn" data-approve-entity="order" data-approve-id="${order.id}" title="Approve"><i class="fa-solid fa-check"></i></button>`
					: '';
				return `
					<tr>
						<td>${order.id}</td>
						<td>${order.customer}</td>
						<td>${order.promo ? order.promo + (order.promoNote ? ' <small style="color:#6b7280">(' + order.promoNote + ')</small>' : '') : ''}</td>
						<td>${order.bags || ''}</td>
						<td>${hideMoney ? '—' : (order.rate ? order.rate : (order.bags && order.amount ? (order.amount / order.bags).toFixed(1) : ''))}</td>
						<td>${orderDateDisplay}${deliveryDateNote}</td>
						<td>${hideMoney ? '—' : formatCurrency(order.amount)}</td>
						<td>${order.paymentMode || ''}</td>
						<td>${formatVehicleLabel(order.carType, order.carNumber)}</td>
						<td><span class="status-pill ${statusPillClass(order.status)}">${statusLabel}</span></td>
						<td><div class="row-actions">${approveBtn}<button class="btn-edit si-edit-btn" data-edit-entity="order" data-edit-id="${order.id}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete si-delete-btn" data-delete-entity="order" data-delete-id="${order.id}"><i class="fa-solid fa-trash"></i></button></div></td>
					</tr>
				`;
			}).join('');

			ordersBody.querySelectorAll('.btn-follow-up').forEach((btn) => {
				btn.addEventListener('click', () => handleFollowUp(btn.getAttribute('data-order-id')));
			});
		}

		const queueBody = document.getElementById('approvals-queue-tbody');
		if (queueBody) {
			if (!approvalQueue.length) {
				queueBody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#587289;padding:24px">No invoices are waiting for approval.</td></tr>';
			} else {
				queueBody.innerHTML = approvalQueue.map((invoice) => {
					const requestedStatus = String(invoice.requestedStatus || 'pending').replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
					const preparedBy = String(invoice.createdByName || invoice.preparedByName || '').trim() || '________________';
					const submittedAt = String(invoice.createdAt || invoice.updatedAt || '').trim();
					const submittedLabel = submittedAt ? new Date(submittedAt).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '________________';
					const approveBtn = isApprover ? `<button class="btn-approve si-approve-btn" data-approve-entity="invoice" data-approve-id="${invoice.id}" title="Approve"><i class="fa-solid fa-check"></i> Approve</button>` : '';
					return `
						<tr data-queue-invoice-id="${invoice.id}">
							<td>${getInvoiceDisplayId(invoice)}</td>
							<td>${escapeHtml(invoice.customer || '')}</td>
							<td><span class="status-pill status-orange">${escapeHtml(requestedStatus)}</span></td>
							<td>${escapeHtml(preparedBy)}</td>
							<td>${escapeHtml(submittedLabel)}</td>
							<td><div class="row-actions">${approveBtn}<button class="btn-secondary si-queue-view-btn" type="button" data-queue-invoice-id="${invoice.id}">View</button></div></td>
						</tr>
					`;
				}).join('');
				queueBody.querySelectorAll('.si-queue-view-btn').forEach((btn) => {
					btn.addEventListener('click', () => {
						const inv = salesModuleData.invoices.find((item) => String(item.id) === String(btn.getAttribute('data-queue-invoice-id')));
						if (inv) {
							window.__wwSelectedInvoiceId = String(inv.id);
							renderInvoiceDetail(inv);
							switchTab('si', 'invoices');
						}
					});
				});
			}
		}
	}

	await refreshSalesMonthFromServer(currentSalesMonth);
	renderSalesPage();

	document.addEventListener('ww-refresh-sales', () => renderSalesPage());
	document.addEventListener('ww-refresh-page', () => { loadMonthData(currentSalesMonth); renderSalesPage(); });

	// ── Cross-device live sync for current sales month ──
	// Pull and apply latest month state continuously so Device B updates automatically
	// when Device A adds/edits/deletes, without manual page refresh.
	if (!window.__wwSalesLiveSyncLoop) {
		window.__wwSalesLiveSyncLoop = true;
		setInterval(async () => {
			try {
				const activePage = document.body.getAttribute('data-page');
				if (activePage !== 'invoices' && activePage !== 'sales') return;
				const month = String(currentSalesMonth || '');
				if (!/^\d{4}-\d{2}$/.test(month)) return;
				await refreshSalesMonthFromServer(month);
			} catch (_e) { /* keep syncing */ }
		}, 1200);
	}

	// ── Online Orders Tab ──
	if (document.getElementById('online-orders-tbody')) {
		loadOnlineOrders();
		// Auto-refresh every 30s
		setInterval(loadOnlineOrders, 30000);
	}
  } catch (err) {
    console.error('[Sales] initSalesInvoicesPage CRASHED:', err);
  }
}

// ── Online Store Orders (Management Side) ──
async function loadOnlineOrders() {
	const tbody = document.getElementById('online-orders-tbody');
	const badge = document.getElementById('online-orders-badge');
	if (!tbody) return;
	if (window.__wwOnlineOrdersLoading) return;
	window.__wwOnlineOrdersLoading = true;

	try {
		const res = await fetch(API_BASE + '/api/store/admin/orders', { credentials: 'include' });
		if (!res.ok) {
			tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#587289;padding:24px">Unable to load online orders. Make sure you are logged in.</td></tr>';
			tbody.dataset.ordersSignature = 'error';
			return;
		}
		let orders = await res.json();
		orders = orders.map((o) => ({ ...o, status: o.status === 'Pending' ? 'Confirmed' : o.status }));

		// Apply status filter if set
		const filterSel = document.getElementById('online-status-filter');
		const filterVal = filterSel ? filterSel.value : '';
		if (filterVal) {
			orders = orders.filter((o) => o.status === filterVal);
		}

		// Update badge with active count
		const activeCount = orders.filter((o) => ['Confirmed', 'Processing', 'Dispatched'].includes(o.status)).length;
		if (badge) {
			badge.style.display = activeCount > 0 ? '' : 'none';
			badge.textContent = activeCount;
		}

		const signature = JSON.stringify({
			filterVal,
			rows: orders.map((o) => [o.id, o.status, o.total, o.created_at]),
		});
		if (tbody.dataset.ordersSignature === signature) {
			return;
		}

		if (!orders.length) {
			tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#587289;padding:24px"><i class="fa-solid fa-inbox"></i> No online orders' + (filterVal ? ' matching this filter' : ' yet') + '.</td></tr>';
			tbody.dataset.ordersSignature = signature;
			return;
		}

		tbody.innerHTML = orders.map((o) => {
			const items = o.items.map((i) => `${i.name} ×${i.qty}`).join(', ');
			const date = new Date(o.created_at).toLocaleDateString('en-GH', { day: 'numeric', month: 'short', year: 'numeric' });
			const statusOpts = ['Confirmed', 'Processing', 'Dispatched', 'Delivered', 'Cancelled']
				.map((s) => `<option value="${s}"${o.status === s ? ' selected' : ''}>${s}</option>`).join('');
			const pillClass = o.status === 'Delivered' ? 'status-green' : o.status === 'Cancelled' ? 'status-red' : (o.status === 'Confirmed' ? 'status-yellow' : 'status-blue');
			return `
				<tr>
					<td><strong>${o.order_code}</strong></td>
					<td>${escapeHtml(o.customerName)}<br><small style="color:#587289">${escapeHtml(o.customerEmail)}</small></td>
					<td>${escapeHtml(o.phone || o.customerPhone)}</td>
					<td style="max-width:200px;font-size:0.85rem">${escapeHtml(items)}</td>
					<td><strong>${formatCurrency(o.total)}</strong></td>
					<td>${date}</td>
					<td><span class="status-pill ${pillClass}">${o.status}</span></td>
					<td><select class="online-status-sel" onchange="updateOnlineOrderStatus(${o.id}, this.value)">${statusOpts}</select></td>
				</tr>
			`;
		}).join('');
		tbody.dataset.ordersSignature = signature;
	} catch (_e) {
		tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#587289;padding:24px">Error loading orders.</td></tr>';
		tbody.dataset.ordersSignature = 'error';
	} finally {
		window.__wwOnlineOrdersLoading = false;
	}
}
window.loadOnlineOrders = loadOnlineOrders;

async function updateOnlineOrderStatus(orderId, newStatus) {
	try {
		const res = await fetch(API_BASE + `/api/store/admin/orders/${orderId}/status`, {
			method: 'PUT',
			credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: newStatus }),
		});
		if (!res.ok) {
			alert('Failed to update status');
			return;
		}
		loadOnlineOrders();
	} catch (_e) {
		alert('Network error updating status');
	}
}
window.updateOnlineOrderStatus = updateOnlineOrderStatus;

function escapeHtml(str) {
	const d = document.createElement('div');
	d.textContent = str || '';
	return d.innerHTML;
}

function renderPoDetail(po) {
	const target = document.getElementById('po-detail-content');
	if (!target || !po) {
		return;
	}

	target.innerHTML = `
		<div class="detail-section">
			<div class="detail-row"><span class="detail-key">PO Number</span><span class="detail-val">${po.id}</span></div>
			<div class="detail-row"><span class="detail-key">Supplier</span><span class="detail-val">${po.supplier}</span></div>
			<div class="detail-row"><span class="detail-key">Order Date</span><span class="detail-val">${po.date}</span></div>
			<div class="detail-row"><span class="detail-key">Expected</span><span class="detail-val">${po.expectedDate}</span></div>
			<div class="detail-row"><span class="detail-key">Status</span><span class="detail-val"><span class="status-pill ${statusPillClass(po.status)}">${po.status}</span></span></div>
		</div>
		<div class="detail-section">
			<p class="detail-section-label">Items</p>
			${po.items.map((item) => {
				return `<div class="line-item-row"><span>${item.name} x ${item.qty}</span><span>${formatCurrency(item.qty * item.unitCost)}</span></div>`;
			}).join('')}
			<div class="line-total"><span>Total</span><span>${formatCurrency(po.amount)}</span></div>
		</div>
	`;
}

/* ---- Purchase Data Persistence ---- */
const purchaseModuleData = { purchaseOrders: [], suppliers: [] };

/* One-time wipe of old seed data */
(function() { localStorage.removeItem('ww_purchase_data'); })();

function loadPurchaseDataFromStorage() {
	try {
		const stored = JSON.parse(localStorage.getItem('ww_purchase_data_v2') || 'null');
		if (stored && typeof stored === 'object') {
			purchaseModuleData.purchaseOrders = Array.isArray(stored.purchaseOrders) ? stored.purchaseOrders : [];
			purchaseModuleData.suppliers = Array.isArray(stored.suppliers) ? stored.suppliers : [];
		}
	} catch (_e) { /* ignore */ }
}

function savePurchaseDataToStorage() {
	purchaseModuleData.purchaseOrders = sortRowsChronologically(purchaseModuleData.purchaseOrders, ['date', 'orderDate', 'createdAt']);
	localStorage.setItem('ww_purchase_data_v2', JSON.stringify(purchaseModuleData));
	syncToServer('ww_purchase_data_v2', purchaseModuleData);
	try {
		if (!window.__wwPurchaseChannel) window.__wwPurchaseChannel = new BroadcastChannel('ww_purchase_sync');
		window.__wwPurchaseChannel.postMessage({ type: 'purchase_updated' });
	} catch (_e) { /* fallback to storage event */ }
}

function nextPoId() {
	const nums = purchaseModuleData.purchaseOrders.map((po) => {
		const match = String(po.id).match(/(\d+)$/);
		return match ? Number(match[1]) : 0;
	});
	return `PO-${new Date().getFullYear()}-${String((Math.max(0, ...nums) + 1)).padStart(3, '0')}`;
}

function nextSupplierId() {
	const nums = purchaseModuleData.suppliers.map((s) => {
		const match = String(s.id).match(/(\d+)$/);
		return match ? Number(match[1]) : 0;
	});
	return `SUP-${String((Math.max(0, ...nums) + 1)).padStart(3, '0')}`;
}

function poTotal(po) {
	if (!po.items || !po.items.length) return Number(po.amount || 0);
	return po.items.reduce((sum, item) => sum + (item.qty * item.unitCost), 0);
}

function initPurchasePage() {
	if (document.body.getAttribute('data-page') !== 'vendors') {
		return;
	}

	loadPurchaseDataFromStorage();
	const todayStr = getTodayDateStr();

	const PU_MODAL_CONFIGS = {
		po: {
			title: 'Add Purchase Order',
			fields: [
				{ id: 'supplier', label: 'Supplier', type: 'supplier-select', required: true },
				{ id: 'item', label: 'Item Name', type: 'text', required: true, placeholder: 'e.g. Filter Cartridges' },
				{ id: 'qty', label: 'Quantity', type: 'number', min: '1', required: true },
				{ id: 'unitCost', label: 'Unit Cost (GH)', type: 'number', min: '0', step: '0.01', required: true },
				{ id: 'date', label: 'Order Date', type: 'date', defaultValue: todayStr, required: true },
				{ id: 'expectedDate', label: 'Expected Delivery', type: 'date', required: true },
				{ id: 'status', label: 'Status', type: 'select', options: ['pending', 'confirmed', 'shipped', 'delivered'], required: true },
			],
		},
		supplier: {
			title: 'Add Supplier',
			fields: [
				{ id: 'name', label: 'Supplier Name', type: 'text', required: true },
				{ id: 'contact', label: 'Phone', type: 'text', required: true, placeholder: '024-000-0000' },
				{ id: 'email', label: 'Email', type: 'email', required: true, placeholder: 'contact@supplier.com' },
				{ id: 'materials', label: 'Materials Supplied', type: 'text', required: true, placeholder: 'e.g. Packaging, Labels' },
				{ id: 'terms', label: 'Payment Terms', type: 'select', options: ['COD', 'Net 15', 'Net 21', 'Net 30', 'Net 45', 'Net 60'], required: true },
			],
		},
	};

	const addModal = document.getElementById('pu-add-modal');
	const modalTitle = document.getElementById('pu-modal-title');
	const modalFieldsEl = document.getElementById('pu-modal-fields');
	const modalForm = document.getElementById('pu-add-form');
	let currentEntity = null;
	let editingId = null;
	const puDraftStorageKey = (entity) => `ww_purchase_modal_draft_${entity}`;

	const clearModalValidation = () => {
		if (!modalFieldsEl) return;
		modalFieldsEl.querySelectorAll('.inv-modal-field').forEach((field) => field.classList.remove('has-error'));
		modalFieldsEl.querySelectorAll('.inv-modal-error').forEach((msg) => { msg.textContent = ''; });
		const summary = modalFieldsEl.querySelector('#pu-modal-error-summary');
		if (summary) summary.textContent = '';
	};

	const setFieldValidationError = (fieldId, message) => {
		const input = document.getElementById(`pu-field-${fieldId}`);
		if (!input) return;
		const fieldWrap = input.closest('.inv-modal-field');
		if (fieldWrap) fieldWrap.classList.add('has-error');
		const msgEl = document.getElementById(`pu-err-${fieldId}`);
		if (msgEl) msgEl.textContent = message;
	};

	const validateModalRequiredFields = (options) => {
		const opts = options || {};
		const focusFirst = opts.focusFirst !== false;
		const showSummary = opts.showSummary !== false;
		const config = PU_MODAL_CONFIGS[currentEntity];
		if (!config) return true;
		clearModalValidation();
		const missing = [];
		for (const field of config.fields) {
			if (!field.required) continue;
			const el = document.getElementById(`pu-field-${field.id}`);
			if (!el || el.disabled) continue;
			const value = String(el.value || '').trim();
			if (value) continue;
			missing.push(field);
			setFieldValidationError(field.id, `${field.label} is required.`);
		}
		if (!missing.length) return true;
		const summary = modalFieldsEl ? modalFieldsEl.querySelector('#pu-modal-error-summary') : null;
		if (summary && showSummary) summary.textContent = 'Please fill the highlighted required fields.';
		if (focusFirst) {
			const firstMissing = document.getElementById(`pu-field-${missing[0].id}`);
			if (firstMissing) firstMissing.focus();
		}
		return false;
	};

	const saveModalDraft = (entity) => {
		if (!entity || editingId) return;
		const config = PU_MODAL_CONFIGS[entity];
		if (!config) return;
		const values = {};
		config.fields.forEach((field) => {
			const el = document.getElementById(`pu-field-${field.id}`);
			if (!el || el.disabled) return;
			values[field.id] = el.value;
		});
		try {
			localStorage.setItem(puDraftStorageKey(entity), JSON.stringify({ values, ts: Date.now() }));
		} catch (_e) { /* ignore */ }
	};

	const clearModalDraft = (entity) => {
		if (!entity) return;
		try { localStorage.removeItem(puDraftStorageKey(entity)); } catch (_e) { /* ignore */ }
	};

	const restoreModalDraft = (entity) => {
		if (!entity || editingId) return;
		try {
			const raw = localStorage.getItem(puDraftStorageKey(entity));
			if (!raw) return;
			const parsed = JSON.parse(raw);
			const values = parsed && parsed.values ? parsed.values : null;
			if (!values || typeof values !== 'object') return;
			Object.keys(values).forEach((fieldId) => {
				const el = document.getElementById(`pu-field-${fieldId}`);
				if (!el || el.disabled) return;
				if (!String(el.value || '').trim() && values[fieldId] !== undefined && values[fieldId] !== null) {
					el.value = String(values[fieldId]);
				}
			});
		} catch (_e) { /* ignore */ }
	};

	const getModalDraft = (entity) => {
		if (!entity) return null;
		try {
			const raw = localStorage.getItem(puDraftStorageKey(entity));
			if (!raw) return null;
			const parsed = JSON.parse(raw);
			const values = parsed && parsed.values ? parsed.values : null;
			if (!values || typeof values !== 'object') return null;
			const hasAnyValue = Object.values(values).some((v) => String(v || '').trim() !== '');
			return hasAnyValue ? values : null;
		} catch (_e) {
			return null;
		}
	};

	const bindModalLiveHandlers = () => {
		if (!modalFieldsEl) return;
		const controls = modalFieldsEl.querySelectorAll('input, select, textarea');
		controls.forEach((ctrl) => {
			const syncState = () => {
				saveModalDraft(currentEntity);
				validateModalRequiredFields({ focusFirst: false, showSummary: false });
			};
			ctrl.addEventListener('input', syncState);
			ctrl.addEventListener('change', syncState);
			ctrl.addEventListener('blur', () => {
				validateModalRequiredFields({ focusFirst: false, showSummary: false });
			});
		});
	};

	const closeModal = (skipDraft = false) => {
		const savedEntity = currentEntity;
		const wasAdding = !editingId;
		if (!skipDraft && wasAdding && savedEntity) saveModalDraft(savedEntity);
		if (addModal) addModal.style.display = 'none';
		if (modalForm) modalForm.reset();
		clearModalValidation();
		currentEntity = null;
		editingId = null;
		if (wasAdding && savedEntity) renderPurchasePage();
	};

	window.addEventListener('beforeunload', () => { if (!editingId && currentEntity) saveModalDraft(currentEntity); });

	const openModal = (entity, existingId, resumeDraft = false) => {
		const config = PU_MODAL_CONFIGS[entity];
		if (!config || !addModal) return;
		currentEntity = entity;
		editingId = existingId || null;
		if (modalTitle) modalTitle.textContent = editingId ? config.title.replace('Add', 'Edit') : config.title;
		if (modalFieldsEl) {
			modalFieldsEl.innerHTML = `<p class="inv-modal-summary-error" id="pu-modal-error-summary" aria-live="polite"></p>` + config.fields.map((f) => {
				if (f.type === 'supplier-select') {
					const opts = purchaseModuleData.suppliers.map((s) => `<option value="${s.name}">${s.name}</option>`).join('');
					if (!purchaseModuleData.suppliers.length) {
						return `<div class="inv-modal-field"><label for="pu-field-${f.id}">${f.label} <span class="req">*</span></label><select id="pu-field-${f.id}" name="${f.id}" required disabled><option value="">No suppliers yet — add one first</option></select><p class="inv-modal-error" id="pu-err-${f.id}" aria-live="polite"></p></div>`;
					}
					return `<div class="inv-modal-field"><label for="pu-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label><select id="pu-field-${f.id}" name="${f.id}" ${f.required ? 'required' : ''}><option value="">Select a supplier</option>${opts}</select><p class="inv-modal-error" id="pu-err-${f.id}" aria-live="polite"></p></div>`;
				}
				if (f.type === 'select') {
					return `<div class="inv-modal-field"><label for="pu-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label><select id="pu-field-${f.id}" name="${f.id}" ${f.required ? 'required' : ''}>${f.options.map((o) => `<option value="${o}">${o.charAt(0).toUpperCase() + o.slice(1)}</option>`).join('')}</select><p class="inv-modal-error" id="pu-err-${f.id}" aria-live="polite"></p></div>`;
				}
				return `<div class="inv-modal-field"><label for="pu-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label><input id="pu-field-${f.id}" type="${f.type}" name="${f.id}" ${f.required ? 'required' : ''} ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.step ? `step="${f.step}"` : ''} ${f.placeholder ? `placeholder="${f.placeholder}"` : ''} ${f.defaultValue ? `value="${f.defaultValue}"` : ''}><p class="inv-modal-error" id="pu-err-${f.id}" aria-live="polite"></p></div>`;
			}).join('');
		}
		/* Pre-fill fields when editing */
		if (editingId) {
			if (entity === 'po') {
				const po = purchaseModuleData.purchaseOrders.find((p) => p.id === editingId);
				if (po) {
					const setVal = (id, v) => { const el = document.getElementById(`pu-field-${id}`); if (el) el.value = v || ''; };
					setVal('supplier', po.supplier);
					setVal('item', po.items && po.items[0] ? po.items[0].name : '');
					setVal('qty', po.items && po.items[0] ? po.items[0].qty : '');
					setVal('unitCost', po.items && po.items[0] ? po.items[0].unitCost : '');
					setVal('date', po.date);
					setVal('expectedDate', po.expectedDate);
					setVal('status', po.status);
				}
			}
			if (entity === 'supplier') {
				const sup = purchaseModuleData.suppliers.find((s) => s.id === editingId);
				if (sup) {
					const setVal = (id, v) => { const el = document.getElementById(`pu-field-${id}`); if (el) el.value = v || ''; };
					setVal('name', sup.name);
					setVal('contact', sup.contact);
					setVal('email', sup.email);
					setVal('materials', sup.materials);
					setVal('terms', sup.terms);
				}
			}
		}
		addModal.style.display = 'flex';
		const firstInput = modalFieldsEl && modalFieldsEl.querySelector('input, select');
		if (resumeDraft) restoreModalDraft(entity);
		if (firstInput) firstInput.focus();
		bindModalLiveHandlers();
		validateModalRequiredFields({ focusFirst: false, showSummary: false });
	};

	document.getElementById('pu-modal-close')?.addEventListener('click', closeModal);
	document.getElementById('pu-modal-cancel')?.addEventListener('click', closeModal);
	addModal?.addEventListener('click', (e) => { if (e.target === addModal) closeModal(); });

	const getValue = (id) => { const el = document.getElementById(`pu-field-${id}`); return el ? el.value.trim() : ''; };
	const getNum = (id) => { const v = Number(getValue(id)); return Number.isFinite(v) && v >= 0 ? v : 0; };
	const setModalSummary = (message) => {
		const summary = modalFieldsEl ? modalFieldsEl.querySelector('#pu-modal-error-summary') : null;
		if (summary) summary.textContent = message;
	};
	const validatePurchaseEntryMonth = (fieldId, isoDate, fieldLabel) => {
		return validateIsoDateForLockedMonth(isoDate, '', {
			fieldId,
			fieldLabel,
			inputId: `pu-field-${fieldId}`,
			setFieldError: setFieldValidationError,
			setSummary: setModalSummary,
			notify: false,
		});
	};

	if (modalForm && !modalForm.dataset.bound) {
		modalForm.dataset.bound = '1';
		modalForm.addEventListener('submit', (event) => {
			event.preventDefault();
			if (!currentEntity) return;
			if (!validateModalRequiredFields()) return;

			if (currentEntity === 'po') {
				const supplier = getValue('supplier');
				const item = getValue('item');
				if (!supplier || !item) return;
				const poDate = getValue('date') || todayStr;
				const expectedDate = getValue('expectedDate') || todayStr;
				if (!validatePurchaseEntryMonth('date', poDate, 'Order date')) return;
				if (!validatePurchaseEntryMonth('expectedDate', expectedDate, 'Expected delivery date')) return;
				if (editingId) {
					const po = purchaseModuleData.purchaseOrders.find((p) => p.id === editingId);
					if (po) {
						po.supplier = supplier;
						po.date = poDate;
						po.expectedDate = expectedDate;
						po.status = getValue('status') || 'pending';
						po.items = [{ name: item, qty: getNum('qty') || 1, unitCost: getNum('unitCost') }];
					}
				} else {
					purchaseModuleData.purchaseOrders.push({
						id: nextPoId(),
						supplier,
						date: poDate,
						expectedDate: expectedDate,
						status: getValue('status') || 'pending',
						items: [{ name: item, qty: getNum('qty') || 1, unitCost: getNum('unitCost') }],
					});
				}
			}

			if (currentEntity === 'supplier') {
				const name = getValue('name');
				if (!name) return;
				if (editingId) {
					const sup = purchaseModuleData.suppliers.find((s) => s.id === editingId);
					if (sup) {
						sup.name = name;
						sup.contact = getValue('contact');
						sup.email = getValue('email');
						sup.materials = getValue('materials');
						sup.terms = getValue('terms') || 'Net 30';
					}
				} else {
					purchaseModuleData.suppliers.push({
						id: nextSupplierId(),
						name,
						contact: getValue('contact'),
						email: getValue('email'),
						materials: getValue('materials'),
						terms: getValue('terms') || 'Net 30',
						rating: 0,
					});
				}
			}

			savePurchaseDataToStorage();
			clearModalDraft(currentEntity);
			closeModal(true); // skipDraft=true — data saved, don't re-save draft
			renderPurchasePage();
		});
	}

	document.addEventListener('click', (event) => {
		const addBtn = event.target.closest('.pu-add-btn[data-add-entity]');
		if (addBtn) { openModal(addBtn.getAttribute('data-add-entity'), null, false); return; }
		const resumeDraftBtn = event.target.closest('.pu-resume-draft-btn[data-draft-entity]');
		if (resumeDraftBtn) { event.stopPropagation(); openModal(resumeDraftBtn.getAttribute('data-draft-entity'), null, true); return; }
		const clearDraftBtn = event.target.closest('.pu-clear-draft-btn[data-draft-entity]');
		if (clearDraftBtn) {
			event.stopPropagation();
			clearModalDraft(clearDraftBtn.getAttribute('data-draft-entity'));
			renderPurchasePage();
			return;
		}
		const editBtn = event.target.closest('.pu-edit-btn');
		if (editBtn) {
			event.stopPropagation();
			openModal(editBtn.getAttribute('data-edit-entity'), editBtn.getAttribute('data-edit-id'));
		}
		const deleteBtn = event.target.closest('.pu-delete-btn');
		if (deleteBtn) {
			event.stopPropagation();
			const entity = deleteBtn.getAttribute('data-delete-entity');
			const id = deleteBtn.getAttribute('data-delete-id');
			const label = entity === 'po' ? 'purchase order' : 'supplier';
			if (!window.confirm('Delete this ' + label + '? This cannot be undone.')) return;
			if (entity === 'po') {
				const removedPo = purchaseModuleData.purchaseOrders.find((po) => po.id === id);
				if (removedPo) moveAppDataDeleteToTrash('purchaseOrders', removedPo, { kind: 'appDataArray', key: 'ww_purchase_data_v2', arrayPath: 'purchaseOrders' });
				purchaseModuleData.purchaseOrders = purchaseModuleData.purchaseOrders.filter((po) => po.id !== id);
				showDeleteToast(`Purchase order ${id} deleted.`);
			} else if (entity === 'supplier') {
				const removedSupplier = purchaseModuleData.suppliers.find((s) => s.id === id);
				if (removedSupplier) moveAppDataDeleteToTrash('vendors', removedSupplier, { kind: 'appDataArray', key: 'ww_purchase_data_v2', arrayPath: 'suppliers' });
				purchaseModuleData.suppliers = purchaseModuleData.suppliers.filter((s) => s.id !== id);
				showDeleteToast(`Supplier "${removedSupplier ? removedSupplier.name : id}" removed.`);
			}
			savePurchaseDataToStorage();
			renderPurchasePage();
		}
	});

	function renderPurchasePage() {
		const orders = purchaseModuleData.purchaseOrders.map((po) => ({ ...po, amount: poTotal(po) }));
		const suppliers = purchaseModuleData.suppliers;
		const poDraft = getModalDraft('po');
		const supplierDraft = getModalDraft('supplier');

		const activePos = orders.filter((po) => po.status !== 'delivered');
		const pendingCount = orders.filter((po) => po.status === 'pending').length;
		const confirmedCount = orders.filter((po) => po.status === 'confirmed').length;
		const deliveredCount = orders.filter((po) => po.status === 'delivered').length;
		const totalSpent = orders.reduce((sum, po) => sum + po.amount, 0);
		const inTransitOrders = orders.filter((po) => ['confirmed', 'shipped'].includes(po.status));

		const stats = document.getElementById('pu-stats-row');
		if (stats) {
			stats.innerHTML = `
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-file-lines"></i></div><p class="s-label">Active POs</p><p class="s-value">${activePos.length}</p><p class="s-meta split-meta"><span>Pending: ${pendingCount}</span><span>Confirmed: ${confirmedCount}</span><span>Delivered: ${deliveredCount}</span></p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-truck"></i></div><p class="s-label">Suppliers</p><p class="s-value">${suppliers.length}</p><p class="s-meta">Approved vendors</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-coins"></i></div><p class="s-label">Total Spent</p><p class="s-value">${formatCurrency(totalSpent)}</p><p class="s-meta">Across all purchase orders</p></div>
				<div class="stat-card ${inTransitOrders.length > 0 ? 'stat-card-warning' : ''}"><div class="s-icon"><i class="fa-solid fa-truck-moving"></i></div><p class="s-label">In Transit</p><p class="s-value">${inTransitOrders.length}</p><p class="s-meta">${inTransitOrders.length > 0 ? inTransitOrders.map((o) => o.id).join(', ') : 'No orders in transit'}</p></div>
			`;
		}

		const poBody = document.getElementById('po-tbody');
		if (poBody) {
			const poDraftRow = poDraft ? `
				<tr class="draft-row">
					<td>DRAFT</td>
					<td>${escapeHtml(poDraft.supplier || 'Unsaved PO')}</td>
					<td>${escapeHtml(formatDateDisplay(poDraft.date || ''))}</td>
					<td>${escapeHtml(formatDateDisplay(poDraft.expectedDate || ''))}</td>
					<td></td>
					<td><span class="status-pill status-orange">Draft (Unsaved)</span></td>
					<td><div class="row-actions"><button class="btn-edit pu-resume-draft-btn" data-draft-entity="po" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete pu-clear-draft-btn" data-draft-entity="po" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			` : '';
			poBody.innerHTML = poDraftRow + orders.map((po) => {
				return `
					<tr class="selectable" data-po-id="${po.id}">
						<td>${po.id}</td>
						<td>${po.supplier}</td>
						<td>${po.date}</td>
						<td>${po.expectedDate}</td>
						<td>${formatCurrency(po.amount)}</td>
						<td><span class="status-pill ${statusPillClass(po.status)}">${po.status}</span></td>
						<td><div class="row-actions"><button class="btn-edit pu-edit-btn" data-edit-entity="po" data-edit-id="${po.id}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete pu-delete-btn" data-delete-entity="po" data-delete-id="${po.id}"><i class="fa-solid fa-trash"></i></button></div></td>
					</tr>
				`;
			}).join('');

			poBody.querySelectorAll('tr[data-po-id]').forEach((row) => {
				row.addEventListener('click', () => {
					poBody.querySelectorAll('tr').forEach((r) => r.classList.remove('row-selected'));
					row.classList.add('row-selected');
					const po = orders.find((value) => value.id === row.getAttribute('data-po-id'));
					renderPoDetail(po);
				});
			});
		}

		/* Right panel: list all POs for quick access */
		const detailContent = document.getElementById('po-detail-content');
		if (detailContent) {
			if (orders.length === 0) {
				detailContent.innerHTML = '<p class="detail-placeholder">No purchase orders yet. Add one to get started.</p>';
			} else if (!detailContent.querySelector('.detail-section')) {
				detailContent.innerHTML = '<ul class="invoice-quick-list">' + orders.map((po) => {
					return `<li class="invoice-quick-item" data-qid="${po.id}">
						<span class="iq-id">${po.id}</span>
						<span class="iq-customer">${po.supplier}</span>
						<span class="iq-amount">${formatCurrency(po.amount)}</span>
						<span class="status-pill ${statusPillClass(po.status)}">${po.status}</span>
					</li>`;
				}).join('') + '</ul>';
				detailContent.querySelectorAll('.invoice-quick-item').forEach((li) => {
					li.addEventListener('click', () => {
						const po = orders.find((p) => p.id === li.getAttribute('data-qid'));
						if (po) renderPoDetail(po);
						if (poBody) {
							poBody.querySelectorAll('tr').forEach((r) => r.classList.remove('row-selected'));
							const matchRow = poBody.querySelector(`tr[data-po-id="${po.id}"]`);
							if (matchRow) matchRow.classList.add('row-selected');
						}
					});
				});
			}
		}

		const suppliersBody = document.getElementById('suppliers-tbody');
		if (suppliersBody) {
			const supplierDraftRow = supplierDraft ? `
				<tr class="draft-row">
					<td>${escapeHtml(supplierDraft.name || 'Unsaved supplier')}</td>
					<td>${escapeHtml(supplierDraft.contact || '')}</td>
					<td>${escapeHtml(supplierDraft.email || '')}</td>
					<td>${escapeHtml(supplierDraft.materials || '')}</td>
					<td></td>
					<td><span class="badge badge-orange">Draft</span></td>
					<td>Unsaved</td>
					<td><div class="row-actions"><button class="btn-edit pu-resume-draft-btn" data-draft-entity="supplier" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete pu-clear-draft-btn" data-draft-entity="supplier" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td>
				</tr>
			` : '';
			suppliersBody.innerHTML = supplierDraftRow + suppliers.map((supplier) => {
				const orderCount = orders.filter((po) => po.supplier === supplier.name).length;
				const stars = supplier.rating > 0 ? '★'.repeat(Math.round(supplier.rating)) : '—';
				return `
					<tr>
						<td>${supplier.name}</td>
						<td>${supplier.contact}</td>
						<td>${supplier.email}</td>
						<td>${supplier.materials}</td>
						<td>${orderCount}</td>
						<td><span class="badge badge-blue">${supplier.terms}</span></td>
						<td>${supplier.rating > 0 ? `<span class="stars">${stars}</span> ${supplier.rating.toFixed(1)}` : 'New'}</td>
						<td><div class="row-actions"><button class="btn-edit pu-edit-btn" data-edit-entity="supplier" data-edit-id="${supplier.id}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete pu-delete-btn" data-delete-entity="supplier" data-delete-id="${supplier.id}"><i class="fa-solid fa-trash"></i></button></div></td>
					</tr>
				`;
			}).join('');
		}
	}

	renderPurchasePage();

	if (!window.__wwPurchaseSyncBound) {
		window.__wwPurchaseSyncBound = true;
		const reloadPurchasePage = () => {
			loadPurchaseDataFromStorage();
			renderPurchasePage();
		};
		window.addEventListener('storage', (event) => {
			if (event.key === 'ww_purchase_data_v2') reloadPurchasePage();
		});
		try {
			if (!window.__wwPurchaseChannel) window.__wwPurchaseChannel = new BroadcastChannel('ww_purchase_sync');
			window.__wwPurchaseChannel.onmessage = reloadPurchasePage;
		} catch (_e) { /* ignore */ }
	}
	document.addEventListener('ww-refresh-page', renderPurchasePage);
}

/* ---- Accounting Data Persistence ---- */
const accountingData = { ledger: [], cashbook: [], summary: [], currencies: [], salaries: [], assets: [] };
const DEFAULT_LEDGER_ACCOUNT_OPTIONS = [
	'Utilities',
	'Salaries',
	'Production',
	'Marketing',
	'Transport',
	'Maintenance',
	'Administration',
];

function getLedgerAccountSuggestions() {
	return [...DEFAULT_LEDGER_ACCOUNT_OPTIONS];
}

(function() { localStorage.removeItem('ww_accounting_data'); })();

function loadAccountingDataFromStorage() {
	try {
		const stored = JSON.parse(localStorage.getItem('ww_accounting_data_v2') || 'null');
		if (stored && typeof stored === 'object') {
			accountingData.ledger = Array.isArray(stored.ledger) ? stored.ledger : [];
			accountingData.cashbook = Array.isArray(stored.cashbook) ? stored.cashbook : [];
			accountingData.summary = Array.isArray(stored.summary) ? stored.summary : [];
			accountingData.currencies = Array.isArray(stored.currencies) ? stored.currencies : [];
			accountingData.salaries = Array.isArray(stored.salaries) ? stored.salaries : [];
			accountingData.assets = Array.isArray(stored.assets) ? stored.assets : [];
		}
	} catch (_e) { /* ignore */ }

	// Normalize salary grouping: only March 2026 remains weekly; later months persist as monthly.
	let normalizedSalaryCount = 0;
	accountingData.salaries.forEach((row) => {
		if (!row || typeof row !== 'object') return;
		let monthFromWeekEnd = '';
		if (row.week) {
			const weekEndDate = new Date(String(row.week) + 'T00:00:00');
			weekEndDate.setDate(weekEndDate.getDate() + 6);
			monthFromWeekEnd = weekEndDate.toISOString().slice(0, 7);
		}
		const inferredMonth = row.month
			? String(row.month).slice(0, 7)
			: (monthFromWeekEnd || String(row.date || '').slice(0, 7));
		if (!row.month && inferredMonth) {
			row.month = inferredMonth;
			normalizedSalaryCount += 1;
		}
		if (row.week && !(String(row.week) >= '2026-03-01' && String(row.week) < '2026-03-30')) {
			delete row.week;
			normalizedSalaryCount += 1;
		}
	});
	if (normalizedSalaryCount > 0) saveAccountingDataToStorage();

	// One-time seed: March 2026 operational costs
	if (!getSeedFlag('opscost_march2026') && accountingData.ledger.length === 0) {
		seedMarchOperationalCosts();
		setSeedFlag('opscost_march2026');
		saveAccountingDataToStorage();
	} else if (!getSeedFlag('opscost_march2026')) {
		setSeedFlag('opscost_march2026');
	}

	// One-time seed: March 2026 salaries (v5 = 18k/week on Assets sheet)
	if (!getSeedFlag('salaries_march2026_v5')) {
		if (accountingData.salaries.length === 0) {
		// Remove old individual salary ledger entries
		accountingData.ledger = accountingData.ledger.filter(e => !(e.account === 'Salaries' && e.desc && e.desc.startsWith('Salary —')));
		// Remove old aggregate salary ledger/cashbook entries
		accountingData.ledger = accountingData.ledger.filter(e => !(e.account === 'Salaries & Wages'));
		accountingData.cashbook = accountingData.cashbook.filter(e => !(e.desc && e.desc.startsWith('Salaries & Wages')));
		// Remove old salary assets (if any from v4)
		accountingData.assets = accountingData.assets.filter(e => !(e.category === 'Salaries & Wages'));
		accountingData.salaries = [];
		seedMarchSalaries();
		setSeedFlag('salaries_march2026_v5');
		saveAccountingDataToStorage();
		}
		setSeedFlag('salaries_march2026_v5');
	}
}

function seedMarchOperationalCosts() {
	const rows = [
		// 18 March 2026
		{ d:'2026-03-18', desc:'Fuel for Truck 1 (3.5t)', amt:500, acc:'Transport' },
		{ d:'2026-03-18', desc:'Plumbing items', amt:335, acc:'Maintenance' },
		{ d:'2026-03-18', desc:'Filters and delivery', amt:880, acc:'Production' },
		{ d:'2026-03-18', desc:'Banners and delivery', amt:286, acc:'Marketing' },
		{ d:'2026-03-18', desc:'Fuel/Maintenance Tricycles', amt:350, acc:'Transport' },
		{ d:'2026-03-18', desc:'Automated guy', amt:150, acc:'Maintenance' },
		{ d:'2026-03-18', desc:'Pump Delivery', amt:80, acc:'Transport' },
		// 19 March 2026
		{ d:'2026-03-19', desc:'Fuel for Truck 1 (3.0t)', amt:500, acc:'Transport' },
		{ d:'2026-03-19', desc:'Packaging bags (2 bags) + Delivery', amt:920, acc:'Production', note:'840 + 80' },
		{ d:'2026-03-19', desc:'Fuel for Lexus', amt:500, acc:'Transport', note:'Crossed out / queried' },
		// 20 March 2026
		{ d:'2026-03-20', desc:'Fuel for Truck (3.5t)', amt:500, acc:'Transport' },
		{ d:'2026-03-20', desc:'Refuse collection', amt:100, acc:'Administration' },
		{ d:'2026-03-20', desc:'Refreshments for workers', amt:150, acc:'Administration' },
		{ d:'2026-03-20', desc:'Pump for R.O', amt:4200, acc:'Production', note:'Crossed out; c16131 noted' },
		// 21 March 2026
		{ d:'2026-03-21', desc:'Pump Glen for R.O (6.1m)', amt:7200, acc:'Production' },
		{ d:'2026-03-21', desc:'Bore hole pump 2.0hp', amt:2400, acc:'Production' },
		{ d:'2026-03-21', desc:'Electricity', amt:5000, acc:'Utilities' },
		{ d:'2026-03-21', desc:'Truck Clutch (3.0t)', amt:450, acc:'Transport' },
		// 23 March 2026
		{ d:'2026-03-23', desc:'Baskets, crocs, tap bowls', amt:2500, acc:'Production' },
		// 24 March 2026
		{ d:'2026-03-24', desc:'Road control for Kia Mighty (3.5t) + Talo delivery', amt:175, acc:'Transport' },
		{ d:'2026-03-24', desc:'Plumbing items / Pipes', amt:278, acc:'Maintenance', note:'21/3/26' },
		{ d:'2026-03-24', desc:'Plumbing items', amt:270, acc:'Maintenance', note:'23/3/26' },
		{ d:'2026-03-24', desc:'Automated timer + Workmanship', amt:595, acc:'Maintenance', note:'22/3/26; ₵1318 paid to Expo' },
		{ d:'2026-03-24', desc:'Health workers log @₵120/wk x 10 workers', amt:1320, acc:'Salaries', note:'4 baggers, 3 loaders, 2 packers, 1 operator, 1 cleaner' },
		{ d:'2026-03-24', desc:'Transportation', amt:100, acc:'Transport' },
		// 25 March 2026
		{ d:'2026-03-25', desc:'Fuel ① (3.5t truck)', amt:500, acc:'Transport' },
		{ d:'2026-03-25', desc:'Fuel ② (Abofryas)', amt:450, acc:'Transport' },
		{ d:'2026-03-25', desc:'Packaging bags', amt:6030, acc:'Production' },
		{ d:'2026-03-25', desc:'Rolls', amt:23101.20, acc:'Production' },
		{ d:'2026-03-25', desc:'Bank charges', amt:55.60, acc:'Administration' },
		// 27 March 2026
		{ d:'2026-03-27', desc:'Fuel (GT 5t) (3.5t)', amt:500, acc:'Transport' },
		// 28 March 2026
		{ d:'2026-03-28', desc:'Noah - items for R.O', amt:560, acc:'Production' },
		{ d:'2026-03-28', desc:'Noah - cleaner & membrane', amt:1200, acc:'Production' },
		{ d:'2026-03-28', desc:'Fuel - Abofryas', amt:100, acc:'Transport' },
		{ d:'2026-03-28', desc:'Pump tyres - Abofryas', amt:45, acc:'Transport' },
		{ d:'2026-03-28', desc:'2pcs Union x2', amt:52, acc:'Maintenance' },
		{ d:'2026-03-28', desc:'Plumbing supply', amt:46, acc:'Maintenance' },
		{ d:'2026-03-28', desc:'Fuel ~₵500 (GT 5320-24 small truck)', amt:500, acc:'Transport' },
	];

	for (const r of rows) {
		// Add to ledger as expense
		accountingData.ledger.push({
			date: r.d,
			desc: r.note ? `${r.desc} — ${r.note}` : r.desc,
			account: r.acc,
			type: 'expense',
			debit: r.amt,
			credit: 0
		});
		// Add to cashbook as payment
		accountingData.cashbook.push({
			date: r.d,
			desc: r.note ? `${r.desc} — ${r.note}` : r.desc,
			kind: 'payment',
			amount: r.amt
		});
	}
}

function seedMarchSalaries() {
	const rows = [
		// Week of 16 Mar (Mon 16th – Sun 22nd)
		{ d:'2026-03-21', name:'Ernest Boateng', week:'2026-03-16', amt:600, note:'Overpaid; 400 bags @120 to be subtracted next salary' },
		// Week of 23 Mar (Mon 23rd – Sun 29th)
		{ d:'2026-03-28', name:'Ernest Boateng', week:'2026-03-23', amt:240, note:'1,450 bags − 400 bags last week = ₵315 − ₵75 left = ₵240' },
		{ d:'2026-03-28', name:'Michael Dagadu', week:'2026-03-23', amt:1095, note:'₵615 (bags) + ₵480 (trips x2) = ₵1,095' },
		{ d:'2026-03-28', name:'Mary Teye', week:'2026-03-23', amt:829.50, note:'Paid' },
		{ d:'2026-03-28', name:'Ivy Ekemegbe', week:'2026-03-23', amt:802.50, note:'Paid' },
		{ d:'2026-03-28', name:'Vida Sackey', week:'2026-03-23', amt:540, note:'Paid' },
		{ d:'2026-03-28', name:'Love Konotey', week:'2026-03-23', amt:540, note:'Paid' },
		{ d:'2026-03-28', name:'Christopher Lawer', week:'2026-03-23', amt:915, note:'Paid' },
		{ d:'2026-03-28', name:'Augustine Konotey', week:'2026-03-23', amt:720, note:'Minus 3 days (19th, 21st, 22nd)' },
		{ d:'2026-03-28', name:'John Nyarko', week:'2026-03-23', amt:415, note:'Minus 1 day (28th)' },
		{ d:'2026-03-28', name:'Wisdom Xorlali', week:'2026-03-23', amt:1250, note:'Paid' },
		{ d:'2026-03-28', name:'Bright Azaglo', week:'2026-03-23', amt:2500, note:'' },
		{ d:'2026-03-28', name:'Jonas (Loader)', week:'2026-03-23', amt:700, note:'' },
		{ d:'2026-03-28', name:'Ever (Loader)', week:'2026-03-23', amt:700, note:'' },
		{ d:'2026-03-28', name:'Alfred (Loader)', week:'2026-03-23', amt:700, note:'' },
	];

	// Individual salary breakdown (salary tab only — not added to ledger)
	for (const r of rows) {
		accountingData.salaries.push({
			date: r.d,
			employee: r.name,
			week: r.week,
			amount: r.amt,
			note: r.note
		});
	}

	// Aggregate Salaries & Wages — 18k per week → Assets sheet
	const weeklyTotals = [
		{ d:'2026-03-21', desc:'Salaries & Wages — Week 1 (16/03 – 22/03)', amt:18000 },
		{ d:'2026-03-28', desc:'Salaries & Wages — Week 2 (23/03 – 29/03)', amt:18000 },
	];
	for (const w of weeklyTotals) {
		accountingData.assets.push({
			date: w.d,
			name: w.desc,
			category: 'Salaries & Wages',
			value: w.amt,
			note: ''
		});
	}
}

function saveAccountingDataToStorage() {
	accountingData.ledger = sortRowsChronologically(accountingData.ledger, ['date', 'createdAt']);
	accountingData.cashbook = sortRowsChronologically(accountingData.cashbook, ['date', 'createdAt']);
	accountingData.summary = sortRowsChronologically(accountingData.summary, ['date', 'createdAt']);
	accountingData.salaries = sortRowsChronologically(accountingData.salaries, ['date', 'createdAt']);
	accountingData.assets = sortRowsChronologically(accountingData.assets, ['date', 'createdAt']);
	localStorage.setItem('ww_accounting_data_v2', JSON.stringify(accountingData));
	syncToServer('ww_accounting_data_v2', accountingData);
	try {
		if (!window.__wwAcctChannel) window.__wwAcctChannel = new BroadcastChannel('ww_accounting_sync');
		window.__wwAcctChannel.postMessage({ type: 'accounting_updated' });
	} catch (_e) { /* fallback to storage event */ }
}

function initAccountingPage() {
	if (document.body.getAttribute('data-page') !== 'accounting') {
		return;
	}

	loadAccountingDataFromStorage();
	let closedAccountingPeriods = [];
	let reconciliationCompanyAccounts = [];
	let reconciliationHistory = [];
	let reconciliationLoadError = '';
	let reconciliationDataLoaded = false;

	const getAccountingPeriodMonth = () => {
		const input = document.getElementById('acc-entry-month-select');
		const value = input ? String(input.value || '').trim() : '';
		return /^\d{4}-\d{2}$/.test(value) ? value : '';
	};

	const refreshAccountingPeriodControls = () => {
		const month = getAccountingPeriodMonth();
		const isClosed = !!month && closedAccountingPeriods.some((row) => row.month === month);
		const status = document.getElementById('acc-period-status');
		const closeBtn = document.getElementById('acc-period-close-btn');
		const reopenBtn = document.getElementById('acc-period-reopen-btn');
		if (status) {
			status.textContent = isClosed ? `${month} CLOSED` : (month ? `${month} OPEN` : 'Select a period');
			status.className = `badge ${isClosed ? 'badge-red' : 'badge-green'}`;
		}
		if (closeBtn) closeBtn.style.display = isClosed ? 'none' : '';
		if (reopenBtn) reopenBtn.style.display = isClosed ? '' : 'none';
	};

	const loadClosedAccountingPeriods = async () => {
		try {
			const response = await fetch((typeof API_BASE === 'string' ? API_BASE : '') + '/api/accounting/periods', {
				credentials: 'include',
				cache: 'no-store',
			});
			if (!response.ok) return;
			const data = await response.json();
			closedAccountingPeriods = Array.isArray(data.periods) ? data.periods : [];
			refreshAccountingPeriodControls();
		} catch (_e) { /* keep local UI usable */ }
	};

	document.getElementById('acc-entry-month-select')?.addEventListener('change', refreshAccountingPeriodControls);
	document.getElementById('acc-period-close-btn')?.addEventListener('click', async () => {
		const month = getAccountingPeriodMonth();
		if (!month) return;
		const reason = window.prompt(`Enter a reason for closing ${month}:`);
		if (!reason || !reason.trim()) return;
		try {
			const response = await fetch((typeof API_BASE === 'string' ? API_BASE : '') + `/api/accounting/periods/${encodeURIComponent(month)}/close`, {
				method: 'POST',
				credentials: 'include',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ reason: reason.trim() }),
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(data.message || 'Could not close the period');
			await loadClosedAccountingPeriods();
			showToast(`${month} closed successfully.`, 'success');
		} catch (error) {
			showToast(error.message || 'Could not close the period.', 'error');
		}
	});
	document.getElementById('acc-period-reopen-btn')?.addEventListener('click', async () => {
		const month = getAccountingPeriodMonth();
		if (!month) return;
		const reason = window.prompt(`Enter a reason for reopening ${month}:`);
		if (!reason || !reason.trim()) return;
		try {
			const response = await fetch((typeof API_BASE === 'string' ? API_BASE : '') + `/api/accounting/periods/${encodeURIComponent(month)}/reopen`, {
				method: 'POST',
				credentials: 'include',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ reason: reason.trim() }),
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(data.message || 'Could not reopen the period');
			await loadClosedAccountingPeriods();
			showToast(`${month} reopened successfully.`, 'success');
		} catch (error) {
			showToast(error.message || 'Could not reopen the period.', 'error');
		}
	});
	loadClosedAccountingPeriods();
	const refreshAccountingFromServer = async () => {
		try {
			const updated = await loadFromServer('ww_accounting_data_v2');
			if (updated) {
				loadAccountingDataFromStorage();
				renderAccountingPage();
			}
		} catch (_e) { /* keep local data when offline */ }
	};
	const todayStr = getTodayDateStr();

	/* ---- Modal system ---- */
	const ACC_MODAL_CONFIGS = {
		ledger: {
			title: 'Add Ledger Entry',
			fields: [
				{ id: 'date', label: 'Date', type: 'date', defaultValue: todayStr, required: true },
				{ id: 'desc', label: 'Description', type: 'text', required: true, placeholder: 'e.g. Cash Sale - Customer' },
				{ id: 'account', label: 'Account', type: 'text', required: true, placeholder: 'Choose or type account', datalistKey: 'ledgerAccounts' },
				{ id: 'type', label: 'Type', type: 'select', options: ['asset', 'liability', 'equity', 'revenue', 'expense'], required: true },
				{ id: 'debit', label: 'Debit (GH₵)', type: 'number', min: '0', step: '0.01' },
				{ id: 'credit', label: 'Credit (GH₵)', type: 'number', min: '0', step: '0.01' },
				{ id: 'counterAccount', label: 'Counter Account', type: 'text', required: true, placeholder: 'e.g. Cash, Sales, Bank', datalistKey: 'ledgerAccounts' },
				{ id: 'counterType', label: 'Counter Account Type', type: 'select', options: ['asset', 'liability', 'equity', 'revenue', 'expense'], required: true },
			],
		},
		cashbook: {
			title: 'Add Cashbook Entry',
			fields: [
				{ id: 'date', label: 'Date', type: 'date', defaultValue: todayStr, required: true },
				{ id: 'desc', label: 'Description', type: 'text', required: true, placeholder: 'e.g. Fuel, Packaging, Plumbing' },
				{ id: 'amount', label: 'Amount (GH₵)', type: 'number', min: '0', step: '0.01', required: true },
			],
		},
		account: {
			title: 'Add Account',
			fields: [
				{ id: 'category', label: 'Category', type: 'select', options: ['Assets', 'Liabilities', 'Equity', 'Revenue', 'Expenses'], required: true },
				{ id: 'name', label: 'Account Name', type: 'text', required: true, placeholder: 'e.g. Bank, Inventory' },
				{ id: 'value', label: 'Balance (GH₵)', type: 'number', min: '0', step: '0.01', required: true },
			],
		},
		currency: {
			title: 'Add Currency',
			fields: [
				{ id: 'code', label: 'Currency Code', type: 'text', required: true, placeholder: 'e.g. USD' },
				{ id: 'name', label: 'Currency Name', type: 'text', required: true, placeholder: 'e.g. US Dollar' },
				{ id: 'rate', label: 'Rate to GH₵ (1 unit = ? GH₵)', type: 'number', min: '0', step: 'any', required: true, placeholder: 'Leave as the market rate to follow live changes' },
			],
		},
		salary: {
			title: 'Add Salary',
			fields: [
				{ id: 'date', label: 'Date Paid', type: 'date', defaultValue: todayStr, required: true },
				{ id: 'employee', label: 'Employee Name', type: 'text', required: true, placeholder: 'e.g. Ernest Boateng' },
				{ id: 'month', label: 'Month', type: 'month', required: true, defaultValue: todayStr.slice(0, 7) },
				{ id: 'amount', label: 'Amount (GH₵)', type: 'number', min: '0', step: '0.01', required: true },
				{ id: 'note1', label: 'Note 1', type: 'text', placeholder: 'e.g. Deductions' },
				{ id: 'note2', label: 'Note 2', type: 'text', placeholder: '' },
				{ id: 'note3', label: 'Note 3', type: 'text', placeholder: '' },
				{ id: 'note4', label: 'Note 4', type: 'text', placeholder: '' },
				{ id: 'note5', label: 'Note 5', type: 'text', placeholder: '' },
			],
		},
		'asset-item': {
			title: 'Add Asset',
			fields: [
				{ id: 'date', label: 'Date', type: 'date', defaultValue: todayStr, required: true },
				{ id: 'name', label: 'Asset Name', type: 'text', required: true, placeholder: 'e.g. Salaries & Wages - Week 1' },
				{ id: 'category', label: 'Category', type: 'select', options: ['Salaries & Wages', 'Equipment', 'Vehicles', 'Property', 'Inventory', 'Furniture', 'Other'], required: true },
				{ id: 'value', label: 'Value (GH₵)', type: 'number', min: '0', step: '0.01', required: true },
				{ id: 'note', label: 'Notes', type: 'text', placeholder: 'e.g. Week 1 payroll' },
			],
		},
	};

	/* Helper: get Monday of the week for a given date string */
	function getWeekStart(dateStr) {
		const d = new Date(dateStr + 'T00:00:00');
		const day = d.getDay();
		const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Monday
		d.setDate(diff);
		return d.toISOString().slice(0, 10);
	}
	function getWeekEnd(startStr) {
		const d = new Date(startStr + 'T00:00:00');
		d.setDate(d.getDate() + 6);
		return d.toISOString().slice(0, 10);
	}
	function weekLabel(startStr) {
		const s = new Date(startStr + 'T00:00:00');
		const e = new Date(startStr + 'T00:00:00');
		e.setDate(e.getDate() + 6);
		const fmt = (d) => d.toLocaleDateString('en-GB', { day:'numeric', month:'short' });
		return `${fmt(s)} – ${fmt(e)}, ${s.getFullYear()}`;
	}
	function salaryMonthFromWeekStart(startStr) {
		if (!startStr) return null;
		return getWeekEnd(startStr).slice(0, 7);
	}
	function isMarchWeeklyWindow(startStr) {
		return !!startStr && String(startStr) >= '2026-03-01' && String(startStr) < '2026-03-30';
	}
	/* Group key: use week (YYYY-MM-DD) for old weekly entries, month (YYYY-MM) for new monthly entries */
	function getSalaryGroup(s) {
		if (s.week && isMarchWeeklyWindow(s.week)) return s.week; // keep March weeks only up to 29 Mar
		if (s.month) return s.month;       // monthly entry
		if (s.week) return salaryMonthFromWeekStart(s.week) || String(s.week).slice(0, 7); // e.g. 30 Mar week => April
		if (s.date) return s.date.slice(0, 7); // fallback
		return null;
	}
	/* Label a group key — 10-char key = week, 7-char key = month */
	function groupLabel(key) {
		if (!key) return '—';
		return key.length === 10 ? weekLabel(key) : monthLabel(key);
	}
	function monthLabel(m) {
		if (!m) return '—';
		const [yr, mo] = m.split('-');
		const d = new Date(Number(yr), Number(mo) - 1, 1);
		return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
	}
	function accountingDateLabel(dateStr) {
		if (!dateStr) return 'Unknown date';
		try {
			const d = new Date(dateStr + 'T00:00:00');
			if (Number.isNaN(d.getTime())) return dateStr;
			return d.toLocaleDateString('en-GB', { weekday:'short', day:'numeric', month:'short', year:'numeric' });
		} catch (_e) {
			return dateStr;
		}
	}

	let currentSalaryYear = String(new Date().getFullYear());
	let currentSalaryMonth = '__all__';
	let currentSalaryEmployee = '__all_workers__';
	let currentExpensePeriod = null;
	let currentLedgerMonth = null;
	let currentLedgerViewYear = String(new Date().getFullYear());
	let currentLedgerViewMonth = '__all__';
	const ACCOUNTING_FIRST_MONTH = '2026-03';
	const getLedgerMonthFromValue = (value) => {
		const raw = String(value || '').trim();
		if (/^\d{4}-\d{2}$/.test(raw)) return raw;
		if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.slice(0, 7);
		return null;
	};
	const syncCurrentLedgerMonthFromValue = (value) => {
		const month = getLedgerMonthFromValue(value);
		if (!month || month < ACCOUNTING_FIRST_MONTH) return false;
		currentLedgerMonth = month;
		const entryMonthSelect = document.getElementById('acc-entry-month-select');
		if (entryMonthSelect && entryMonthSelect.value !== month) {
			entryMonthSelect.value = month;
		}
		return true;
	};
	let taxRecords = [];
	let taxEditingId = null;
	const EXPENSE_BREAKDOWN_ORDER = ['Salaries', 'Raw Materials', 'Electricity', 'Water Supply', 'Maintenance', 'Supplies', 'Other'];
	const EXPENSE_BREAKDOWN_COLORS = ['#0077b6', '#22c55e', '#f59e0b', '#0ea5e9', '#ef4444', '#8b5cf6', '#64748b', '#14b8a6', '#f97316', '#334155'];
	const toTitleCase = (value) => String(value || '').trim().toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase());
	function normalizeExpenseCategory(rawCategory) {
		const raw = String(rawCategory || '').trim();
		if (!raw) return 'Other';
		const lower = raw.toLowerCase();
		if (lower.includes('salary') || lower.includes('wage') || lower.includes('payroll')) return 'Salaries';
		if (lower.includes('raw material') || lower.includes('material') || lower.includes('packaging')) return 'Raw Materials';
		if (lower.includes('electric') || lower.includes('power') || lower.includes('ecg')) return 'Electricity';
		if (lower.includes('water')) return 'Water Supply';
		if (lower.includes('maint') || lower.includes('repair') || lower.includes('servic')) return 'Maintenance';
		if (lower.includes('supply') || lower.includes('office')) return 'Supplies';
		if (lower === 'production') return 'Raw Materials';
		return toTitleCase(raw);
	}
	const ledgerCollapseStorageKey = 'ww_accounting_ledger_months_collapsed';
	const loadCollapsedLedgerMonths = () => {
		try {
			const stored = JSON.parse(localStorage.getItem(ledgerCollapseStorageKey) || '[]');
			return new Set(Array.isArray(stored) ? stored : []);
		} catch (_e) {
			return new Set();
		}
	};
	const saveCollapsedLedgerMonths = (set) => {
		try {
			localStorage.setItem(ledgerCollapseStorageKey, JSON.stringify([...set]));
		} catch (_e) { /* ignore */ }
	};
	let collapsedLedgerMonths = loadCollapsedLedgerMonths();
	const cashbookCollapseStorageKey = 'ww_accounting_cashbook_months_collapsed';
	const loadCollapsedCashbookMonths = () => {
		try {
			const stored = JSON.parse(localStorage.getItem(cashbookCollapseStorageKey) || '[]');
			return new Set(Array.isArray(stored) ? stored : []);
		} catch (_e) {
			return new Set();
		}
	};
	const saveCollapsedCashbookMonths = (set) => {
		try {
			localStorage.setItem(cashbookCollapseStorageKey, JSON.stringify([...set]));
		} catch (_e) { /* ignore */ }
	};
	let collapsedCashbookMonths = loadCollapsedCashbookMonths();

	const CURRENCY_ICONS = { USD: 'fa-solid fa-dollar-sign', GBP: 'fa-solid fa-sterling-sign', EUR: 'fa-solid fa-euro-sign', CNY: 'fa-solid fa-yen-sign', JPY: 'fa-solid fa-yen-sign', NGN: 'fa-solid fa-naira-sign', CAD: 'fa-solid fa-dollar-sign', AUD: 'fa-solid fa-dollar-sign' };

	const taxModal = document.getElementById('tax-record-modal');
	const taxModalTitle = document.getElementById('tax-modal-title');
	const taxInputType = document.getElementById('tax-input-type');
	const taxInputPeriod = document.getElementById('tax-input-period');
	const taxInputAmount = document.getElementById('tax-input-amount');
	const taxInputDueDate = document.getElementById('tax-input-duedate');
	const taxPaidDateGroup = document.getElementById('tax-paiddate-group');
	const taxInputPaidDate = document.getElementById('tax-input-paiddate');
	const taxSummaryTotalDue = document.getElementById('tax-summary-total-due');
	const taxSummaryOverdue = document.getElementById('tax-summary-overdue');
	const taxSummaryPaidMonth = document.getElementById('tax-summary-paid-month');

	const taxStatusClass = (status) => {
		if (status === 'Paid') return 'tax-status tax-status-paid';
		if (status === 'Overdue') return 'tax-status tax-status-overdue';
		return 'tax-status tax-status-pending';
	};

	const taxDateLabel = (value) => {
		const text = String(value || '').trim();
		if (!text) return '—';
		const date = new Date(text);
		if (Number.isNaN(date.getTime())) return text;
		return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
	};

	const taxParseDateOnly = (value) => {
		const text = String(value || '').trim();
		if (!text) return null;
		const date = new Date(text + 'T00:00:00');
		return Number.isNaN(date.getTime()) ? null : date;
	};

	const taxRenderSummary = () => {
		if (!taxSummaryTotalDue || !taxSummaryOverdue || !taxSummaryPaidMonth) return;
		const now = new Date();
		const nowMonth = now.getMonth();
		const nowYear = now.getFullYear();
		let totalDue = 0;
		let overdueCount = 0;
		let paidThisMonth = 0;

		taxRecords.forEach((record) => {
			const amount = Number(record && record.amount || 0);
			const status = String(record && record.status || 'Pending');
			if ((status === 'Pending' || status === 'Overdue') && Number.isFinite(amount)) {
				totalDue += amount;
			}
			if (status === 'Overdue') overdueCount += 1;
			const paidDate = taxParseDateOnly(record && record.paidDate);
			if (paidDate && paidDate.getMonth() === nowMonth && paidDate.getFullYear() === nowYear && Number.isFinite(amount)) {
				paidThisMonth += amount;
			}
		});

		taxSummaryTotalDue.textContent = formatCurrency(totalDue);
		taxSummaryOverdue.textContent = String(overdueCount);
		taxSummaryPaidMonth.textContent = formatCurrency(paidThisMonth);
	};

	const taxCloseModal = () => {
		if (taxModal) taxModal.style.display = 'none';
		taxEditingId = null;
		if (taxModalTitle) taxModalTitle.textContent = 'Record Tax Payment';
		if (taxInputType) { taxInputType.disabled = false; taxInputType.value = 'VAT'; }
		if (taxInputPeriod) { taxInputPeriod.disabled = false; taxInputPeriod.value = ''; }
		if (taxInputAmount) { taxInputAmount.disabled = false; taxInputAmount.value = ''; }
		if (taxInputDueDate) { taxInputDueDate.disabled = false; taxInputDueDate.value = ''; }
		if (taxInputPaidDate) taxInputPaidDate.value = '';
		if (taxPaidDateGroup) taxPaidDateGroup.style.display = 'none';
	};

	const taxOpenCreateModal = () => {
		taxEditingId = null;
		if (taxModalTitle) taxModalTitle.textContent = 'Record Tax Payment';
		if (taxPaidDateGroup) taxPaidDateGroup.style.display = 'none';
		if (taxInputType) { taxInputType.disabled = false; taxInputType.value = 'VAT'; }
		if (taxInputPeriod) { taxInputPeriod.disabled = false; taxInputPeriod.value = ''; }
		if (taxInputAmount) { taxInputAmount.disabled = false; taxInputAmount.value = ''; }
		if (taxInputDueDate) { taxInputDueDate.disabled = false; taxInputDueDate.value = ''; }
		if (taxInputPaidDate) taxInputPaidDate.value = '';
		if (taxModal) taxModal.style.display = 'flex';
	};

	const taxOpenMarkPaidModal = (taxId) => {
		const record = taxRecords.find((r) => String(r.taxId || '') === String(taxId || ''));
		if (!record) return;
		taxEditingId = record.taxId;
		if (taxModalTitle) taxModalTitle.textContent = `Mark ${record.taxId} as Paid`;
		if (taxInputType) { taxInputType.disabled = true; taxInputType.value = record.type || 'Other'; }
		if (taxInputPeriod) { taxInputPeriod.disabled = true; taxInputPeriod.value = record.period || ''; }
		if (taxInputAmount) { taxInputAmount.disabled = true; taxInputAmount.value = Number(record.amount || 0); }
		if (taxInputDueDate) {
			taxInputDueDate.disabled = true;
			taxInputDueDate.value = String(record.dueDate || '').slice(0, 10);
		}
		if (taxPaidDateGroup) taxPaidDateGroup.style.display = 'block';
		if (taxInputPaidDate) taxInputPaidDate.value = new Date().toISOString().slice(0, 10);
		if (taxModal) taxModal.style.display = 'flex';
	};

	const taxRenderTable = () => {
		const tbody = document.getElementById('tax-records-tbody');
		const emptyState = document.getElementById('tax-empty-state');
		if (!tbody || !emptyState) return;
		taxRenderSummary();
		if (!taxRecords.length) {
			tbody.innerHTML = '';
			emptyState.style.display = 'block';
			return;
		}
		emptyState.style.display = 'none';
		tbody.innerHTML = taxRecords.map((record) => {
			const markPaidBtn = record.status === 'Paid'
				? ''
				: `<button type="button" class="tax-mark-paid-btn" data-tax-action="mark-paid" data-tax-id="${escapeHtml(record.taxId || '')}">Mark Paid</button>`;
			return `
				<tr>
					<td data-label="Tax ID">${escapeHtml(record.taxId || '')}</td>
					<td data-label="Type">${escapeHtml(record.type || '')}</td>
					<td data-label="Period">${escapeHtml(record.period || '')}</td>
					<td data-label="Amount">${formatCurrency(Number(record.amount || 0))}</td>
					<td data-label="Due Date">${escapeHtml(taxDateLabel(record.dueDate))}</td>
					<td data-label="Paid Date">${escapeHtml(taxDateLabel(record.paidDate))}</td>
					<td data-label="Status"><span class="${taxStatusClass(record.status)}">${escapeHtml(record.status || 'Pending')}</span></td>
					<td data-label="Actions">${markPaidBtn}</td>
				</tr>
			`;
		}).join('');
	};

	const taxLoadRecords = async () => {
		try {
			const res = await fetch(API_BASE + '/api/tax-records', { credentials: 'include', cache: 'no-store' });
			if (!res.ok) throw new Error('Failed to load tax records');
			const payload = await res.json();
			taxRecords = Array.isArray(payload.records) ? payload.records : [];
			taxRenderTable();
		} catch (_error) {
			taxRecords = [];
			taxRenderTable();
		}
	};

	const taxSubmitRecord = async () => {
		const submitBtn = document.getElementById('tax-submit-btn');
		if (submitBtn) {
			submitBtn.disabled = true;
			submitBtn.textContent = 'Saving...';
		}
		try {
			if (taxEditingId) {
				const paidDate = String(taxInputPaidDate && taxInputPaidDate.value || '').trim();
				if (!paidDate) {
					alert('Please select a paid date.');
					return;
				}
				if (!validateIsoDateForLockedMonth(paidDate, resolveAccountingLockedMonth(), {
					fieldLabel: 'Paid date',
					inputEl: taxInputPaidDate,
					mismatchSummary: `Entries in this view must use a ${monthLabel(resolveLockedEntryMonth(resolveAccountingLockedMonth()))} date.`,
					notify: true,
				})) return;
				const res = await fetch(API_BASE + '/api/tax-records/' + encodeURIComponent(taxEditingId), {
					method: 'PATCH',
					credentials: 'include',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ paidDate, __source: getSyncSourceMeta() }),
				});
				if (!res.ok) throw new Error('Could not update tax record');
			} else {
				const type = String(taxInputType && taxInputType.value || '').trim();
				const period = String(taxInputPeriod && taxInputPeriod.value || '').trim();
				const amount = Number(taxInputAmount && taxInputAmount.value || 0);
				const dueDate = String(taxInputDueDate && taxInputDueDate.value || '').trim();
				if (!type || !period || !dueDate || !(amount > 0)) {
					alert('Please fill Type, Period, Amount, and Due Date.');
					return;
				}
				if (!validateIsoDateForLockedMonth(dueDate, resolveAccountingLockedMonth(), {
					fieldLabel: 'Due date',
					inputEl: taxInputDueDate,
					mismatchSummary: `Entries in this view must use a ${monthLabel(resolveLockedEntryMonth(resolveAccountingLockedMonth()))} date.`,
					notify: true,
				})) return;
				const res = await fetch(API_BASE + '/api/tax-records', {
					method: 'POST',
					credentials: 'include',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ type, period, amount, dueDate, __source: getSyncSourceMeta() }),
				});
				if (!res.ok) throw new Error('Could not create tax record');
			}
			taxCloseModal();
			await taxLoadRecords();
		} catch (_error) {
			alert('Could not save tax record.');
		} finally {
			if (submitBtn) {
				submitBtn.disabled = false;
				submitBtn.textContent = 'Save';
			}
		}
	};

	const addModal = document.getElementById('acc-add-modal');
	const modalTitle = document.getElementById('acc-modal-title');
	const modalFieldsEl = document.getElementById('acc-modal-fields');
	const modalForm = document.getElementById('acc-add-form');
	let currentEntity = null;
	let editingAccIdx = -1;
	const accDraftStorageKey = (entity) => `ww_accounting_modal_draft_${entity}`;

	const clearModalValidation = () => {
		if (!modalFieldsEl) return;
		modalFieldsEl.querySelectorAll('.inv-modal-field').forEach((field) => field.classList.remove('has-error'));
		modalFieldsEl.querySelectorAll('.inv-modal-error').forEach((msg) => { msg.textContent = ''; });
		const summary = modalFieldsEl.querySelector('#acc-modal-error-summary');
		if (summary) summary.textContent = '';
	};

	const setFieldValidationError = (fieldId, message) => {
		const input = document.getElementById(`acc-field-${fieldId}`);
		if (!input) return;
		const fieldWrap = input.closest('.inv-modal-field');
		if (fieldWrap) fieldWrap.classList.add('has-error');
		const msgEl = document.getElementById(`acc-err-${fieldId}`);
		if (msgEl) msgEl.textContent = message;
	};

	const validateModalRequiredFields = (options) => {
		const opts = options || {};
		const focusFirst = opts.focusFirst !== false;
		const showSummary = opts.showSummary !== false;
		const config = ACC_MODAL_CONFIGS[currentEntity];
		if (!config) return true;
		clearModalValidation();
		const missing = [];
		for (const field of config.fields) {
			if (!field.required) continue;
			const el = document.getElementById(`acc-field-${field.id}`);
			if (!el || el.disabled) continue;
			const value = String(el.value || '').trim();
			if (value) continue;
			missing.push(field);
			setFieldValidationError(field.id, `${field.label} is required.`);
		}
		if (!missing.length) return true;
		const summary = modalFieldsEl ? modalFieldsEl.querySelector('#acc-modal-error-summary') : null;
		if (summary && showSummary) summary.textContent = 'Please fill the highlighted required fields.';
		if (focusFirst) {
			const firstMissing = document.getElementById(`acc-field-${missing[0].id}`);
			if (firstMissing) firstMissing.focus();
		}
		return false;
	};

	const saveModalDraft = (entity) => {
		if (!entity || editingAccIdx >= 0) return;
		const config = ACC_MODAL_CONFIGS[entity];
		if (!config) return;
		const values = {};
		config.fields.forEach((field) => {
			const el = document.getElementById(`acc-field-${field.id}`);
			if (!el || el.disabled) return;
			values[field.id] = el.value;
		});
		try {
			localStorage.setItem(accDraftStorageKey(entity), JSON.stringify({ values, ts: Date.now() }));
		} catch (_e) { /* ignore */ }
	};

	const clearModalDraft = (entity) => {
		if (!entity) return;
		try { localStorage.removeItem(accDraftStorageKey(entity)); } catch (_e) { /* ignore */ }
	};

	const restoreModalDraft = (entity) => {
		if (!entity || editingAccIdx >= 0) return;
		try {
			const raw = localStorage.getItem(accDraftStorageKey(entity));
			if (!raw) return;
			const parsed = JSON.parse(raw);
			const values = parsed && parsed.values ? parsed.values : null;
			if (!values || typeof values !== 'object') return;
			Object.keys(values).forEach((fieldId) => {
				const el = document.getElementById(`acc-field-${fieldId}`);
				if (!el || el.disabled) return;
				if (!String(el.value || '').trim() && values[fieldId] !== undefined && values[fieldId] !== null) {
					el.value = String(values[fieldId]);
				}
			});
		} catch (_e) { /* ignore */ }
	};

	const getModalDraft = (entity) => {
		if (!entity) return null;
		try {
			const raw = localStorage.getItem(accDraftStorageKey(entity));
			if (!raw) return null;
			const parsed = JSON.parse(raw);
			const values = parsed && parsed.values ? parsed.values : null;
			if (!values || typeof values !== 'object') return null;
			const hasAnyValue = Object.values(values).some((v) => String(v || '').trim() !== '');
			return hasAnyValue ? values : null;
		} catch (_e) {
			return null;
		}
	};

	const bindModalLiveHandlers = () => {
		if (!modalFieldsEl) return;
		const controls = modalFieldsEl.querySelectorAll('input, select, textarea');
		controls.forEach((ctrl) => {
			const syncState = () => {
				saveModalDraft(currentEntity);
				validateModalRequiredFields({ focusFirst: false, showSummary: false });
			};
			ctrl.addEventListener('input', syncState);
			ctrl.addEventListener('change', syncState);
			ctrl.addEventListener('blur', () => {
				validateModalRequiredFields({ focusFirst: false, showSummary: false });
			});
			if (ctrl.id === 'acc-field-date' && ['ledger', 'cashbook', 'asset-item'].includes(currentEntity)) {
				ctrl.addEventListener('input', () => syncCurrentLedgerMonthFromValue(ctrl.value));
				ctrl.addEventListener('change', () => syncCurrentLedgerMonthFromValue(ctrl.value));
			}
		});
	};

	const closeModal = (opts = {}) => {
		const savedEntity = currentEntity;
		const wasAdding = editingAccIdx < 0;
		const shouldSaveDraft = opts.saveDraft !== false;
		if (wasAdding && savedEntity && shouldSaveDraft) saveModalDraft(savedEntity);
		if (addModal) addModal.style.display = 'none';
		if (modalForm) modalForm.reset();
		clearModalValidation();
		currentEntity = null;
		editingAccIdx = -1;
		if (wasAdding && savedEntity) renderAccountingPage();
	};
	window.addEventListener('beforeunload', () => { if (editingAccIdx < 0 && currentEntity) saveModalDraft(currentEntity); });

	/* ── Salary slip breakdown editor (shared by Add + Edit) ───────── */
	const SLIP_SECTIONS = [
		{ key: 'earnings', title: 'Earnings', sign: 1 },
		{ key: 'allowances', title: 'Allowances', sign: 1 },
		{ key: 'deductions', title: 'Deductions', sign: -1 },
	];
	let modalSlipMeta = null; // { id, position, dept, period } for the record open in the modal

	/* A blank breakdown with the standard line items pre-listed. */
	const buildDefaultSlipData = () => ({
		id: '', position: '', dept: '', period: '',
		earnings: [
			{ desc: 'Basic Salary', amt: 0, rate: '\u2014' },
			{ desc: 'Overtime Pay', amt: 0, rate: '\u2014' },
		],
		allowances: [
			{ desc: 'Transport Allowance', amt: 0, rate: '\u2014' },
			{ desc: 'Housing Allowance', amt: 0, rate: '\u2014' },
			{ desc: 'Professional Allowance', amt: 0, rate: '\u2014' },
		],
		deductions: [
			{ desc: 'SSNIT Contribution', amt: 0, rate: '\u2014' },
			{ desc: 'Loan Repayment', amt: 0, rate: '\u2014' },
		],
		gross: 0, totalAllowances: 0, totalDeductions: 0, net: 0,
	});

	/* Recalculate the modal's Amount field (net pay) from the breakdown rows. */
	const recomputeModalNet = () => {
		if (!modalFieldsEl) return;
		let net = 0;
		let anyValue = false;
		SLIP_SECTIONS.forEach(({ key, sign }) => {
			modalFieldsEl.querySelectorAll(`input[data-slip-section="${key}"][data-slip-amt]`).forEach((inp) => {
				const v = Number(inp.value) || 0;
				if (v) anyValue = true;
				net += sign * v;
			});
		});
		// Only take over the Amount field once a breakdown value exists, so the
		// quick "just type an amount" path still works when no breakdown is entered.
		const amtEl = document.getElementById('acc-field-amount');
		if (amtEl && anyValue) amtEl.value = net < 0 ? 0 : net;
	};

	/* Build a single editable breakdown row (description + amount + remove). */
	const makeSlipRow = (key, desc, amt, rate) => {
		const wrap = document.createElement('div');
		wrap.className = 'slip-edit-row';
		wrap.dataset.slipRow = key;
		wrap.innerHTML = `
			<input class="slip-edit-desc" type="text" data-slip-section="${key}" data-slip-desc placeholder="Description" value="${escapeHtml(desc || '')}">
			<input class="slip-edit-amt" type="number" step="0.01" min="0" data-slip-section="${key}" data-slip-amt placeholder="0.00" value="${Number(amt) || 0}">
			<input type="hidden" data-slip-section="${key}" data-slip-rate value="${escapeHtml(rate || '\u2014')}">
			<button type="button" class="slip-edit-remove" title="Remove row" aria-label="Remove row"><i class="fa-solid fa-xmark"></i></button>
		`;
		wrap.querySelector('.slip-edit-amt').addEventListener('input', recomputeModalNet);
		wrap.querySelector('.slip-edit-remove').addEventListener('click', () => { wrap.remove(); recomputeModalNet(); });
		return wrap;
	};

	/* Append the editable breakdown section to the modal (uses default template when none given). */
	const injectSalarySlipFields = (slipData) => {
		if (!modalFieldsEl) return;
		const sd = slipData || buildDefaultSlipData();
		modalSlipMeta = { id: sd.id || '', position: sd.position || '', dept: sd.dept || '', period: sd.period || '' };
		const section = document.createElement('div');
		section.className = 'slip-edit-section';
		section.innerHTML = `<p class="slip-edit-heading">Salary Slip Breakdown</p>`;
		SLIP_SECTIONS.forEach(({ key, title }) => {
			const group = document.createElement('div');
			group.className = 'slip-edit-group';
			group.innerHTML = `<div class="slip-edit-group-head"><p class="slip-edit-title">${title}</p><button type="button" class="slip-edit-add"><i class="fa-solid fa-plus"></i> Add row</button></div>`;
			const rowsHost = document.createElement('div');
			rowsHost.className = 'slip-edit-rows';
			(Array.isArray(sd[key]) ? sd[key] : []).forEach((it) => rowsHost.appendChild(makeSlipRow(key, it.desc, it.amt, it.rate)));
			group.appendChild(rowsHost);
			group.querySelector('.slip-edit-add').addEventListener('click', () => {
				rowsHost.appendChild(makeSlipRow(key, '', 0, '\u2014'));
				recomputeModalNet();
			});
			section.appendChild(group);
		});
		modalFieldsEl.appendChild(section);
		recomputeModalNet();
	};

	/* Read the breakdown rows back into a slipData object with recomputed totals. */
	const collectSlipDataFromModal = () => {
		if (!modalFieldsEl || !modalFieldsEl.querySelector('[data-slip-row]')) return null;
		const meta = modalSlipMeta || { id: '', position: '', dept: '', period: '' };
		const sd = { ...meta, earnings: [], allowances: [], deductions: [] };
		modalFieldsEl.querySelectorAll('[data-slip-row]').forEach((row) => {
			const key = row.dataset.slipRow;
			const desc = (row.querySelector('[data-slip-desc]')?.value || '').trim();
			const amt = Number(row.querySelector('[data-slip-amt]')?.value) || 0;
			const rate = (row.querySelector('[data-slip-rate]')?.value || '\u2014').trim() || '\u2014';
			if (!desc && !amt) return; // skip blank rows
			if (sd[key]) sd[key].push({ desc: desc || 'Item', amt, rate });
		});
		const sum = (arr) => arr.reduce((s, it) => s + (Number(it.amt) || 0), 0);
		sd.gross = sum(sd.earnings);
		sd.totalAllowances = sum(sd.allowances);
		sd.totalDeductions = sum(sd.deductions);
		sd.net = Math.max(0, sd.gross + sd.totalAllowances - sd.totalDeductions);
		return sd;
	};

	/* Build the Notes array from a slip breakdown so the table/notes stay in sync after edits. */
	const buildSalaryNotesFromSlip = (sd, extraNotes) => {
		const fmt2 = (n) => Number(n).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
		const autoNotes = [
			sd.dept ? `Dept: ${sd.dept}` : null,
			sd.position ? `Position: ${sd.position}` : null,
			sd.id ? `ID: ${sd.id}` : null,
			`Gross: GH₵ ${fmt2(sd.gross)}`,
			sd.totalAllowances > 0 ? `Allowances: GH₵ ${fmt2(sd.totalAllowances)}` : null,
			`Deductions: GH₵ ${fmt2(sd.totalDeductions)}`,
		].filter(Boolean);
		const userExtra = (extraNotes || []).filter((n) => n && !/^(Dept:|Position:|ID:|Gross:|Allowances:|Deductions:)/.test(n));
		return [...autoNotes, ...userExtra];
	};

	const openModal = (entity, editIdx, resumeDraft = false) => {
		const config = ACC_MODAL_CONFIGS[entity];
		if (!config || !addModal) return;
		currentEntity = entity;
		editingAccIdx = typeof editIdx === 'number' ? editIdx : -1;
		if (modalTitle) modalTitle.textContent = editingAccIdx >= 0 ? config.title.replace('Add', 'Edit') : config.title;
		if (modalFieldsEl) {
			modalFieldsEl.innerHTML = `<p class="inv-modal-summary-error" id="acc-modal-error-summary" aria-live="polite"></p>` + config.fields.map((f) => {
				if (f.type === 'select') {
					return `<div class="inv-modal-field"><label for="acc-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label><select id="acc-field-${f.id}" name="${f.id}" ${f.required ? 'required' : ''}>${f.options.map((o) => `<option value="${o}">${o.charAt(0).toUpperCase() + o.slice(1)}</option>`).join('')}</select><p class="inv-modal-error" id="acc-err-${f.id}" aria-live="polite"></p></div>`;
				}
				if (f.type === 'textarea') {
					return `<div class="inv-modal-field"><label for="acc-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label><textarea id="acc-field-${f.id}" name="${f.id}" rows="${f.rows || 5}" ${f.required ? 'required' : ''} ${f.placeholder ? `placeholder="${f.placeholder}"` : ''} style="width:100%;resize:vertical;"></textarea><p class="inv-modal-error" id="acc-err-${f.id}" aria-live="polite"></p></div>`;
				}
				if (f.datalistKey === 'ledgerAccounts') {
					const options = getLedgerAccountSuggestions();
					const listId = `acc-field-${f.id}-list`;
					return `<div class="inv-modal-field"><label for="acc-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label><input id="acc-field-${f.id}" type="text" name="${f.id}" list="${listId}" autocomplete="off" spellcheck="false" ${f.required ? 'required' : ''} ${f.placeholder ? `placeholder="${f.placeholder}"` : ''}><datalist id="${listId}">${options.map((o) => `<option value="${escapeHtml(o)}"></option>`).join('')}</datalist><p class="inv-modal-error" id="acc-err-${f.id}" aria-live="polite"></p></div>`;
				}
				return `<div class="inv-modal-field"><label for="acc-field-${f.id}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label><input id="acc-field-${f.id}" type="${f.type}" name="${f.id}" ${f.required ? 'required' : ''} ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.step ? `step="${f.step}"` : ''} ${f.placeholder ? `placeholder="${f.placeholder}"` : ''} ${f.defaultValue ? `value="${f.defaultValue}"` : ''}><p class="inv-modal-error" id="acc-err-${f.id}" aria-live="polite"></p></div>`;
			}).join('');
		}
		/* Pre-fill for editing */
		if (editingAccIdx >= 0) {
			let row;
			if (entity === 'ledger') row = accountingData.ledger[editingAccIdx];
			else if (entity === 'cashbook') row = accountingData.cashbook[editingAccIdx];
			else if (entity === 'currency') row = accountingData.currencies[editingAccIdx];
			else if (entity === 'salary') row = accountingData.salaries[editingAccIdx];
			else if (entity === 'asset-item') row = accountingData.assets[editingAccIdx];
			if (row) {
				const setVal = (id, v) => { const el = document.getElementById('acc-field-' + id); if (el && v !== undefined) el.value = v; };
				Object.keys(row).forEach((k) => setVal(k, row[k]));
				if (entity === 'salary' && !row.month && row.week) {
					setVal('month', String(row.week).slice(0, 7));
				}
				/* A currency that follows the market shows today's market rate, so saving without changing it keeps it live. */
				if (entity === 'currency' && !row.manual && window.WWFx && window.WWFx.liveRate(row.code) > 0) {
					setVal('rate', window.WWFx.liveRate(row.code));
				}
				/* Restore individual note fields from notes array */
				if (Array.isArray(row.notes)) {
					row.notes.forEach((n, i) => setVal('note' + (i + 1), n));
				}
			}
		}
		/* Salary slip breakdown — editable for both Add and Edit. */
		if (entity === 'salary' && modalFieldsEl) {
			const rec = editingAccIdx >= 0 ? accountingData.salaries[editingAccIdx] : null;
			let seed = rec && rec.slipData ? rec.slipData : null;
			if (!seed && rec && Number(rec.amount) > 0) {
				// Existing record without a breakdown: seed Basic Salary with its current total.
				seed = buildDefaultSlipData();
				seed.earnings[0].amt = Number(rec.amount) || 0;
			}
			injectSalarySlipFields(seed);
		}
		addModal.style.display = 'flex';
		const firstInput = modalFieldsEl && modalFieldsEl.querySelector('input, select');
		if (resumeDraft) restoreModalDraft(entity);
		if (['ledger', 'cashbook', 'asset-item'].includes(entity)) {
			const dateInput = document.getElementById('acc-field-date');
			if (dateInput) syncCurrentLedgerMonthFromValue(dateInput.value || todayStr);
		}
		if (firstInput) firstInput.focus();
		bindModalLiveHandlers();
		validateModalRequiredFields({ focusFirst: false, showSummary: false });
	};

	document.getElementById('acc-modal-close')?.addEventListener('click', closeModal);
	document.getElementById('acc-modal-cancel')?.addEventListener('click', closeModal);
	addModal?.addEventListener('click', (e) => { if (e.target === addModal) closeModal(); });
	document.getElementById('tax-add-btn')?.addEventListener('click', taxOpenCreateModal);
	document.getElementById('tax-modal-close')?.addEventListener('click', taxCloseModal);
	document.getElementById('tax-cancel-btn')?.addEventListener('click', taxCloseModal);
	document.getElementById('tax-submit-btn')?.addEventListener('click', taxSubmitRecord);
	taxModal?.addEventListener('click', (e) => { if (e.target === taxModal) taxCloseModal(); });

	const getValue = (id) => { const el = document.getElementById(`acc-field-${id}`); return el ? el.value.trim() : ''; };
	const getNum = (id) => { const v = Number(getValue(id)); return Number.isFinite(v) && v >= 0 ? v : 0; };
	const setAccountingModalSummary = (message) => {
		const summary = modalFieldsEl ? modalFieldsEl.querySelector('#acc-modal-error-summary') : null;
		if (summary) summary.textContent = message;
	};
	const resolveAccountingLockedMonth = () => {
		if (/^\d{4}-\d{2}$/.test(String(currentLedgerMonth || ''))) {
			return String(currentLedgerMonth);
		}
		if (/^\d{4}-\d{2}$/.test(String(currentExpensePeriod || '')) && currentExpensePeriod !== '__all__') {
			return String(currentExpensePeriod);
		}
		if (/^\d{4}-\d{2}$/.test(String(currentSalaryMonth || '')) && currentSalaryMonth !== '__all__') {
			return String(currentSalaryMonth);
		}
		return '';
	};
	const validateAccountingEntryMonth = (fieldId, isoDate, fieldLabel, options = {}) => {
		const lockedMonth = options.lockedMonth || resolveAccountingLockedMonth();
		return validateIsoDateForLockedMonth(isoDate, lockedMonth, {
			fieldId,
			fieldLabel,
			inputId: `acc-field-${fieldId}`,
			setFieldError: setFieldValidationError,
			setSummary: setAccountingModalSummary,
			notify: false,
			...options,
		});
	};
	const validateAccountingMonthField = (fieldId, monthValue, fieldLabel) => {
		const lockedMonth = resolveLockedEntryMonth(resolveAccountingLockedMonth());
		const value = String(monthValue || '').trim();
		if (/^\d{4}-\d{2}$/.test(value) && value === lockedMonth) return true;
		setFieldValidationError(fieldId, `${fieldLabel} must be within ${monthLabel(lockedMonth)}.`);
		setAccountingModalSummary(`Entries in this view must use a ${monthLabel(lockedMonth)} date.`);
		const input = document.getElementById(`acc-field-${fieldId}`);
		if (input) {
			input.focus();
			if (typeof input.setCustomValidity === 'function') {
				input.setCustomValidity(`${fieldLabel} must be within ${monthLabel(lockedMonth)}.`);
				if (typeof input.reportValidity === 'function') input.reportValidity();
				setTimeout(() => {
					try { input.setCustomValidity(''); } catch (_e) { /* ignore */ }
				}, 0);
			}
		}
		return false;
	};

	if (modalForm && !modalForm.dataset.bound) {
		modalForm.dataset.bound = '1';
		modalForm.addEventListener('submit', (event) => {
			event.preventDefault();
			if (!currentEntity) return;
			if (!validateModalRequiredFields()) return;

			let pendingAccountingActivity = null;

			if (currentEntity === 'ledger') {
				const desc = getValue('desc');
				const account = getValue('account');
				const counterAccount = getValue('counterAccount');
				const accountType = getValue('type') || 'asset';
				const counterType = getValue('counterType') || 'asset';
				if (!desc || !account || !counterAccount) return;
				const ledgerDate = getValue('date') || todayStr;
				if (!validateAccountingEntryMonth('date', ledgerDate, 'Ledger date', { lockedMonth: currentLedgerMonth || resolveAccountingLockedMonth() })) return;
				const debit = getNum('debit');
				const credit = getNum('credit');
				if ((debit > 0 && credit > 0) || (debit === 0 && credit === 0)) {
					setAccountingModalSummary('Enter a debit or a credit, but not both and not neither.');
					showToast('A balanced journal needs one debit and one credit.', 'error');
					return;
				}
				if (editingAccIdx >= 0) {
					setAccountingModalSummary('Posted ledger entries cannot be edited. Use Reverse.');
					showToast('Posted ledger entries cannot be edited. Use Reverse.', 'error');
					return;
				}
				const journalId = (window.crypto && typeof window.crypto.randomUUID === 'function')
					? `JRN-${window.crypto.randomUUID()}`
					: `JRN-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
				const amount = debit > 0 ? debit : credit;
				const now = new Date().toISOString();
				const data = [
					{
						date: ledgerDate,
						desc,
						account,
						type: accountType,
						debit,
						credit,
						journalId,
						lineId: `${journalId}-1`,
						status: 'posted',
						postedAt: now,
					},
					{
						date: ledgerDate,
						desc: `${desc} — counter entry`,
						account: counterAccount,
						type: counterType,
						debit: credit > 0 ? amount : 0,
						credit: debit > 0 ? amount : 0,
						journalId,
						lineId: `${journalId}-2`,
						status: 'posted',
						postedAt: now,
					},
				];
				if (editingAccIdx >= 0 && accountingData.ledger[editingAccIdx]) {
					pendingAccountingActivity = { action: 'updated', entity: 'Ledger entry', summary: 'Ledger entry updated', details: 'Ledger entry saved in accounting' };
				} else {
					accountingData.ledger.push(...data);
					pendingAccountingActivity = { action: 'added', entity: 'Ledger entry', summary: 'Ledger entry added', details: 'Ledger entry saved in accounting' };
				}
			}

			if (currentEntity === 'cashbook') {
				const desc = getValue('desc');
				if (!desc) return;
				const cashbookDate = getValue('date') || todayStr;
				if (!validateAccountingEntryMonth('date', cashbookDate, 'Cashbook date', { lockedMonth: currentLedgerMonth || resolveAccountingLockedMonth() })) return;
				const data = {
					date: cashbookDate,
					desc,
					amount: getNum('amount'),
				};
				if (editingAccIdx >= 0 && accountingData.cashbook[editingAccIdx]) {
					Object.assign(accountingData.cashbook[editingAccIdx], data);
					pendingAccountingActivity = { action: 'updated', entity: 'Cashbook entry', summary: 'Cashbook entry updated', details: 'Cashbook entry saved in accounting' };
				} else {
					accountingData.cashbook.push(data);
					pendingAccountingActivity = { action: 'added', entity: 'Cashbook entry', summary: 'Cashbook entry added', details: 'Cashbook entry saved in accounting' };
				}
			}

			if (currentEntity === 'account') {
				const name = getValue('name');
				const category = getValue('category');
				if (!name || !category) return;
				const data = { category, name, value: getNum('value') };
				if (editingAccIdx >= 0 && accountingData.summary[editingAccIdx]) {
					Object.assign(accountingData.summary[editingAccIdx], data);
					pendingAccountingActivity = { action: 'updated', entity: 'Account', summary: 'Account updated', details: 'Account summary entry saved in accounting' };
				} else {
					accountingData.summary.push(data);
					pendingAccountingActivity = { action: 'added', entity: 'Account', summary: 'Account added', details: 'Account summary entry saved in accounting' };
				}
			}

			if (currentEntity === 'currency') {
				const code = getValue('code').toUpperCase();
				const name = getValue('name');
				if (!code || !name) return;
				/* A rate left at today's market value keeps following the market; any other figure is the user's own and overrides it. */
				const typedRate = getNum('rate');
				const marketNow = window.WWFx ? window.WWFx.liveRate(code) : 0;
				const followsMarket = marketNow > 0 && Math.abs(typedRate - marketNow) / marketNow < 0.0005;
				const data = followsMarket ? { code, name, rate: marketNow, manual: false } : { code, name, rate: typedRate, manual: true };
				if (editingAccIdx >= 0 && accountingData.currencies[editingAccIdx]) {
					Object.assign(accountingData.currencies[editingAccIdx], data);
					pendingAccountingActivity = { action: 'updated', entity: 'Currency', summary: 'Currency updated', details: 'Currency entry saved in accounting' };
				} else {
					accountingData.currencies.push(data);
					pendingAccountingActivity = { action: 'added', entity: 'Currency', summary: 'Currency added', details: 'Currency entry saved in accounting' };
				}
			}

			if (currentEntity === 'salary') {
				const employee = getValue('employee');
				if (!employee) return;
				const dateVal = getValue('date') || todayStr;
				const monthVal = getValue('month') || String(dateVal).slice(0, 7);
				if (!validateAccountingEntryMonth('date', dateVal, 'Salary paid date')) return;
				if (!validateAccountingMonthField('month', monthVal, 'Salary month')) return;
				const weekStart = getWeekStart(dateVal);
				const keepMarchWeekly = monthVal === '2026-03' && isMarchWeeklyWindow(weekStart);
				const userNotes = [getValue('note1'), getValue('note2'), getValue('note3'), getValue('note4'), getValue('note5')].filter(Boolean);

				// Pull the breakdown the user entered/edited; recompute net + notes from it.
				const slipData = collectSlipDataFromModal();
				const hasBreakdown = !!(slipData && (slipData.gross > 0 || slipData.totalAllowances > 0 || slipData.totalDeductions > 0));
				const amount = hasBreakdown ? slipData.net : getNum('amount');
				const notes = hasBreakdown ? buildSalaryNotesFromSlip(slipData, userNotes) : userNotes;

				const data = {
					date: dateVal,
					employee,
					month: monthVal,
					week: keepMarchWeekly ? weekStart : undefined,
					amount,
					notes,
					note: notes.join(' · ') || '',
				};
				if (hasBreakdown) {
					data.slipData = slipData;
					data._fromSlip = true;
				}
				if (editingAccIdx >= 0 && accountingData.salaries[editingAccIdx]) {
					const old = accountingData.salaries[editingAccIdx];
					const li = accountingData.ledger.findIndex(e => e.account === 'Salaries' && e.desc === `Salary — ${old.employee}` && e.date === old.date);
					if (li >= 0) { accountingData.ledger[li].date = data.date; accountingData.ledger[li].desc = `Salary — ${data.employee}`; accountingData.ledger[li].debit = data.amount; }
					Object.assign(accountingData.salaries[editingAccIdx], data);
					if (!keepMarchWeekly) delete accountingData.salaries[editingAccIdx].week;
					pendingAccountingActivity = { action: 'updated', entity: 'Salary record', summary: 'Salary record updated', details: 'Salary record saved in accounting' };
				} else {
					if (!keepMarchWeekly) delete data.week;
					accountingData.salaries.push(data);
					accountingData.ledger.push({ date: data.date, desc: `Salary — ${data.employee}`, account: 'Salaries', type: 'expense', debit: data.amount, credit: 0 });
					pendingAccountingActivity = { action: 'added', entity: 'Salary record', summary: 'Salary record added', details: 'Salary record saved in accounting' };
				}
				currentSalaryMonth = monthVal;
			}

			if (currentEntity === 'asset-item') {
				const name = getValue('name');
				if (!name) return;
				const assetDate = getValue('date') || todayStr;
				if (!validateAccountingEntryMonth('date', assetDate, 'Asset date', { lockedMonth: currentLedgerMonth || resolveAccountingLockedMonth() })) return;
				const data = {
					date: assetDate,
					name,
					category: getValue('category') || 'Other',
					value: getNum('value'),
					note: getValue('note') || '',
				};
				if (editingAccIdx >= 0 && accountingData.assets[editingAccIdx]) {
					Object.assign(accountingData.assets[editingAccIdx], data);
					pendingAccountingActivity = { action: 'updated', entity: 'Asset', summary: 'Asset updated', details: 'Asset entry saved in accounting' };
				} else {
					accountingData.assets.push(data);
					pendingAccountingActivity = { action: 'added', entity: 'Asset', summary: 'Asset added', details: 'Asset entry saved in accounting' };
				}
			}

			if (pendingAccountingActivity) {
				appendAccountingBusinessActivity(pendingAccountingActivity.action, pendingAccountingActivity.entity, pendingAccountingActivity.summary, pendingAccountingActivity.details);
			}

			saveAccountingDataToStorage();
			clearModalDraft(currentEntity);
			closeModal({ saveDraft: false });
			renderAccountingPage();
		});
	}

	document.addEventListener('click', (event) => {
		const taxMarkBtn = event.target.closest('[data-tax-action="mark-paid"][data-tax-id]');
		if (taxMarkBtn) {
			event.stopPropagation();
			taxOpenMarkPaidModal(taxMarkBtn.getAttribute('data-tax-id'));
			return;
		}

		const btn = event.target.closest('.acc-add-btn[data-add-entity]');
		if (btn) { openModal(btn.getAttribute('data-add-entity'), undefined, false); return; }
		const resumeDraftBtn = event.target.closest('.acc-resume-draft-btn[data-draft-entity]');
		if (resumeDraftBtn) { event.stopPropagation(); openModal(resumeDraftBtn.getAttribute('data-draft-entity'), undefined, true); return; }
		const clearDraftBtn = event.target.closest('.acc-clear-draft-btn[data-draft-entity]');
		if (clearDraftBtn) {
			event.stopPropagation();
			clearModalDraft(clearDraftBtn.getAttribute('data-draft-entity'));
			renderAccountingPage();
			return;
		}
		const weekPickBtn = event.target.closest('.acc-week-pick-btn[data-month]');
		if (weekPickBtn) {
			event.stopPropagation();
			currentSalaryMonth = weekPickBtn.getAttribute('data-month') || currentSalaryMonth;
			currentSalaryYear = currentSalaryMonth.slice(0, 4);
			currentSalaryEmployee = '__all_workers__';
			renderAccountingPage();
			return;
		}
		const salaryNameLink = event.target.closest('.salary-name-link[data-salary-employee]');
		if (salaryNameLink) {
			event.stopPropagation();
			currentSalaryMonth = salaryNameLink.getAttribute('data-salary-month') || currentSalaryMonth;
			currentSalaryYear = currentSalaryMonth.slice(0, 4);
			currentSalaryEmployee = salaryNameLink.getAttribute('data-salary-employee') || '__all_workers__';
			printCurrentSalarySelection();
			return;
		}
		const fxMarketBtn = event.target.closest('.fx-use-market-btn');
		if (fxMarketBtn) {
			event.stopPropagation();
			const cur = accountingData.currencies[Number(fxMarketBtn.getAttribute('data-fx-idx'))];
			if (cur) {
				const marketNow = window.WWFx ? window.WWFx.liveRate(cur.code) : 0;
				cur.manual = false;
				if (marketNow > 0) cur.rate = marketNow;
				appendAccountingBusinessActivity('updated', 'Currency', 'Currency switched to market rate', cur.code + ' now follows the live market rate');
				saveAccountingDataToStorage();
				renderAccountingPage();
				showToast(cur.code + ' now follows the live market rate.', 'success');
			}
			return;
		}
		const fxPopularBtn = event.target.closest('.fx-add-popular-btn');
		if (fxPopularBtn) {
			event.stopPropagation();
			const have = new Set(accountingData.currencies.map((c) => String(c.code || '').toUpperCase()));
			let added = 0;
			(window.WWFx ? window.WWFx.POPULAR : []).forEach((p) => {
				if (have.has(p.code)) return;
				accountingData.currencies.push({ code: p.code, name: p.name, rate: window.WWFx.liveRate(p.code) || 0, manual: false });
				added += 1;
			});
			if (added) {
				appendAccountingBusinessActivity('added', 'Currency', 'Currencies added', added + ' popular currencies added (live rates)');
				saveAccountingDataToStorage();
				renderAccountingPage();
				showToast(added + ' currencies added. They follow the live market.', 'success');
			}
			return;
		}
		const reverseBtn = event.target.closest('.acc-reverse-btn');
		if (reverseBtn) {
			event.stopPropagation();
			const idx = Number(reverseBtn.getAttribute('data-reverse-idx'));
			const row = accountingData.ledger[idx];
			if (!row) return;
			if (row.status === 'reversed' || row.reversalOf) {
				showToast('Reversal entries cannot be reversed again.', 'error');
				return;
			}
			const reason = window.prompt('Enter a mandatory reason for reversing this posted ledger entry:');
			if (!reason || !reason.trim()) {
				showToast('A reversal reason is required.', 'error');
				return;
			}
			const journalId = (window.crypto && typeof window.crypto.randomUUID === 'function')
				? `REV-${window.crypto.randomUUID()}`
				: `REV-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
			const makeLegacyKey = (legacyRow) => {
				const stable = JSON.stringify({
					date: String(legacyRow.date || ''),
					desc: String(legacyRow.desc || ''),
					account: String(legacyRow.account || ''),
					type: String(legacyRow.type || ''),
					debit: Number(legacyRow.debit) || 0,
					credit: Number(legacyRow.credit) || 0,
				});
				return `LEGACY:${stable.replace(/[^a-zA-Z0-9]/g, '').slice(0, 80)}`;
			};
			const originals = row.journalId
				? accountingData.ledger.filter((entry) => entry.journalId === row.journalId)
				: [row];
			const reversalOf = row.journalId || makeLegacyKey(row);
			const now = new Date().toISOString();
			const reversals = originals.map((original, lineIndex) => ({
				date: String(original.date || '').slice(0, 10) || todayStr,
				desc: `Reversal: ${String(original.desc || 'Ledger entry')}`,
				account: original.account,
				type: original.type,
				debit: Number(original.credit) || 0,
				credit: Number(original.debit) || 0,
				journalId,
				lineId: `${journalId}-${lineIndex + 1}`,
				status: 'reversed',
				reversalOf,
				reversalReason: reason.trim(),
				reversalJournalId: journalId,
				postedAt: now,
			}));
			accountingData.ledger.push(...reversals);
			appendAccountingBusinessActivity('deleted', 'Ledger entry', 'Posted ledger entry reversed', `Ledger reversal recorded. Reason: ${reason.trim()}`);
			saveAccountingDataToStorage();
			renderAccountingPage();
			showToast('Balanced reversal posted. Original entry was preserved.', 'success');
			return;
		}
		const editBtn = event.target.closest('.acc-edit-btn');
		if (editBtn) {
			event.stopPropagation();
			if (editBtn.getAttribute('data-edit-entity') === 'ledger') {
				showToast('Posted ledger entries cannot be edited. Use Reverse.', 'error');
				return;
			}
			openModal(editBtn.getAttribute('data-edit-entity'), Number(editBtn.getAttribute('data-edit-idx')));
			return;
		}
		const deleteBtn = event.target.closest('.acc-delete-btn');
		if (deleteBtn) {
			event.stopPropagation();
			const entity = deleteBtn.getAttribute('data-delete-entity');
			const idx = Number(deleteBtn.getAttribute('data-delete-idx'));
			if (!window.confirm('Delete this ' + entity + ' entry? This cannot be undone.')) return;
			let toastMsg = '';
			if (entity === 'ledger') {
				showToast('Posted ledger entries cannot be deleted. Use Reverse.', 'error');
				return;
			}
			else if (entity === 'cashbook') {
				const removed = accountingData.cashbook[idx];
				if (removed) moveAppDataDeleteToTrash('accounting', removed, { kind: 'appDataArray', key: 'ww_accounting_data_v2', arrayPath: 'cashbook' });
				accountingData.cashbook.splice(idx, 1);
				appendAccountingBusinessActivity('deleted', 'Cashbook entry', 'Cashbook entry deleted', 'Cashbook entry removed from accounting');
				toastMsg = 'Cashbook entry deleted.';
			}
			else if (entity === 'account') {
				const removed = accountingData.summary[idx];
				if (removed) moveAppDataDeleteToTrash('accounting', removed, { kind: 'appDataArray', key: 'ww_accounting_data_v2', arrayPath: 'summary' });
				accountingData.summary.splice(idx, 1);
				appendAccountingBusinessActivity('deleted', 'Account', 'Account removed', 'Account summary entry removed from accounting');
				toastMsg = 'Account removed.';
			}
			else if (entity === 'currency') {
				const removed = accountingData.currencies[idx];
				if (removed) moveAppDataDeleteToTrash('accounting', removed, { kind: 'appDataArray', key: 'ww_accounting_data_v2', arrayPath: 'currencies' });
				accountingData.currencies.splice(idx, 1);
				appendAccountingBusinessActivity('deleted', 'Currency', 'Currency removed', 'Currency entry removed from accounting');
				toastMsg = 'Currency removed.';
			}
			else if (entity === 'salary') {
				const sal = accountingData.salaries[idx];
				if (sal) moveAppDataDeleteToTrash('accounting', sal, { kind: 'appDataArray', key: 'ww_accounting_data_v2', arrayPath: 'salaries' });
				if (sal) {
					const li = accountingData.ledger.findIndex(e => e.account === 'Salaries' && e.desc === `Salary — ${sal.employee}` && e.date === sal.date);
					if (li >= 0) accountingData.ledger.splice(li, 1);
				}
				accountingData.salaries.splice(idx, 1);
				appendAccountingBusinessActivity('deleted', 'Salary record', 'Salary record deleted', 'Salary record removed from accounting');
				toastMsg = `Salary record for ${sal ? sal.employee : 'employee'} deleted.`;
			}
			else if (entity === 'asset-item') {
				const removed = accountingData.assets[idx];
				if (removed) moveAppDataDeleteToTrash('accounting', removed, { kind: 'appDataArray', key: 'ww_accounting_data_v2', arrayPath: 'assets' });
				accountingData.assets.splice(idx, 1);
				appendAccountingBusinessActivity('deleted', 'Asset', 'Asset deleted', 'Asset entry removed from accounting');
				toastMsg = `Asset "${removed ? removed.name : 'item'}" deleted.`;
			}
			saveAccountingDataToStorage();
			renderAccountingPage();
			if (toastMsg) setTimeout(() => showDeleteToast(toastMsg), 50);
		}
	});

	const escCur = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

	function renderCurrencyGrid() {
		const grid = document.getElementById('currency-grid');
		if (!grid) return;
		const fx = window.WWFx;
		const list = accountingData.currencies;
		if (fx) fx.setCurrencies(list);
		if (!list.length) {
			grid.innerHTML = '<div class="fx-empty"><p>No currencies yet.</p><button type="button" class="btn-primary fx-add-popular-btn"><i class="fa-solid fa-plus"></i> Add popular currencies (USD, EUR, GBP, CNY, NGN, XOF, CAD, ZAR)</button><p class="fx-muted">They follow the live market automatically. You can change any rate yourself afterwards.</p></div>';
			return;
		}
		grid.innerHTML = list.map((cur, idx) => {
			const live = fx ? fx.liveRate(cur.code) : 0;
			const manual = !!cur.manual && Number(cur.rate) > 0;
			const rate = fx ? fx.rateFor(cur) : (Number(cur.rate) || 0);
			const show = (n) => (fx ? fx.fmtRate(n) : Number(n).toFixed(2));
			const sample = rate > 0 ? (100 / rate).toFixed(2) : '0.00';
			const icon = CURRENCY_ICONS[cur.code] || 'fa-solid fa-coins';
			const badge = manual
				? '<span class="fx-badge fx-badge-manual" title="You set this rate. It stays until you switch back to the market rate.">Set by you</span>'
				: live > 0
					? '<span class="fx-badge fx-badge-live" title="Follows the live market rate"><i class="fa-solid fa-signal"></i> Live market</span>'
					: '<span class="fx-badge fx-badge-saved" title="Live rates are not available right now">Last saved</span>';
			const marketLine = manual && live > 0
				? '<p class="cur-market">Market today: 1 ' + escCur(cur.code) + ' = ' + show(live) + ' GH₵ <button type="button" class="fx-use-market-btn" data-fx-idx="' + idx + '">Use market rate</button></p>'
				: '';
			return '<div class="currency-card"><div class="cur-top"><div class="cur-left"><span class="cur-globe"><i class="fa-solid fa-globe"></i></span><div><p class="cur-code">' + escCur(cur.code) + '</p><p class="cur-name">' + escCur(cur.name) + '</p></div></div><span class="cur-symbol"><i class="' + icon + '"></i></span></div>' +
				'<p class="cur-rate">1 ' + escCur(cur.code) + ' = ' + show(rate) + ' GH₵</p><p class="cur-sample">100 GH₵ ≈ ' + sample + ' ' + escCur(cur.code) + '</p>' +
				marketLine +
				'<div class="cur-foot">' + badge + '<div class="row-actions"><button type="button" class="btn-edit acc-edit-btn" data-edit-entity="currency" data-edit-idx="' + idx + '" title="Change this rate"><i class="fa-solid fa-pen-to-square"></i></button><button type="button" class="btn-delete acc-delete-btn" data-delete-entity="currency" data-delete-idx="' + idx + '" title="Remove this currency"><i class="fa-solid fa-trash"></i></button></div></div></div>';
		}).join('');
	}

	/* Live rates arrive (or are refreshed): redraw the cards only. */
	if (!window.__wwFxGridBound) {
		window.__wwFxGridBound = true;
		document.addEventListener('ww-fx-updated', () => { try { renderCurrencyGrid(); } catch (_e) { /* page not ready */ } });
	}

	const renderAccountingReconciliation = () => {
		const accountSelect = document.getElementById('acc-recon-account');
		const ledgerSelect = document.getElementById('acc-recon-ledger-account');
		const periodInput = document.getElementById('acc-recon-period');
		const bookBalanceLabel = document.getElementById('acc-recon-book-balance');
		const historyBody = document.getElementById('acc-recon-history');
		const message = document.getElementById('acc-recon-message');
		if (!accountSelect || !ledgerSelect || !periodInput || !historyBody) return;

		const selectedCompanyAccount = accountSelect.value;
		const selectedLedgerAccount = ledgerSelect.value;
		const currentMonth = getTodayDateStr().slice(0, 7);
		periodInput.max = currentMonth;
		if (!periodInput.value || periodInput.value > currentMonth) periodInput.value = currentMonth;
		const activeCompanyAccounts = reconciliationCompanyAccounts.filter((row) => String(row.status || '').toLowerCase() === 'active');
		accountSelect.innerHTML = `<option value="">${activeCompanyAccounts.length ? 'Select a company account' : 'No active account — add one in User Management'}</option>` + activeCompanyAccounts
			.map((row) => `<option value="${escapeHtml(row.id)}">${escapeHtml(`${row.accountName} — ${row.type.toUpperCase()} / ${row.provider}`)}</option>`)
			.join('');
		if (activeCompanyAccounts.some((row) => row.id === selectedCompanyAccount)) {
			accountSelect.value = selectedCompanyAccount;
		}

		const ledgerAccounts = [...new Set(accountingData.ledger
			.filter((row) => row && String(row.type || '').toLowerCase() === 'asset' && String(row.account || '').trim())
			.map((row) => String(row.account).trim()))].sort((a, b) => a.localeCompare(b));
		ledgerSelect.innerHTML = '<option value="">Select an Asset account</option>' + ledgerAccounts
			.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
			.join('');
		if (ledgerAccounts.includes(selectedLedgerAccount)) ledgerSelect.value = selectedLedgerAccount;

		const period = periodInput.value;
		const ledgerAccount = ledgerSelect.value;
		let bookBalance = null;
		if (period && ledgerAccount && window.WWAccountingReports) {
			const [year, month] = period.split('-').map(Number);
			const lastDay = new Date(year, month, 0).getDate();
			const endDate = `${period}-${String(lastDay).padStart(2, '0')}`;
			const trial = window.WWAccountingReports.buildTrialBalance(accountingData.ledger, endDate);
			const row = trial.rows.find((entry) => entry.account.toLowerCase() === ledgerAccount.toLowerCase());
			bookBalance = row ? row.debitBalance - row.creditBalance : 0;
		}
		if (bookBalanceLabel) {
			bookBalanceLabel.textContent = bookBalance === null
				? 'Select a ledger Asset account to see its closing book balance.'
				: `General Ledger closing balance at ${period}: ${formatCurrency(bookBalance)}`;
		}
		if (message && reconciliationLoadError) message.textContent = reconciliationLoadError;

		const records = reconciliationHistory.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
		historyBody.innerHTML = records.length ? records.map((row) => {
			const statusClass = row.status === 'matched' ? 'badge-green' : 'badge-red';
			const createdAt = row.createdAt ? new Date(row.createdAt).toLocaleString() : '—';
			return `<tr>
				<td>${escapeHtml(row.period || '')}</td>
				<td>${escapeHtml(`${String(row.accountType || '').toUpperCase()} / ${row.provider || ''}`)}</td>
				<td>${escapeHtml(row.accountName || '')}</td>
				<td>${escapeHtml(row.ledgerAccount || '')}</td>
				<td>${formatCurrency(row.statementBalance)}</td>
				<td>${formatCurrency(row.bookBalance)}</td>
				<td>${formatCurrency(row.difference)}</td>
				<td><span class="badge ${statusClass}">${escapeHtml(row.status || 'unknown')}</span></td>
				<td>${escapeHtml(row.createdBy || '—')}<br>${escapeHtml(createdAt)}</td>
				<td>${escapeHtml(row.notes || '—')}</td>
			</tr>`;
		}).join('') : `<tr><td colspan="10" style="color:#64748b;text-align:center;padding:20px">${reconciliationLoadError ? 'Saved reconciliations could not be loaded.' : (reconciliationDataLoaded ? 'No reconciliations saved yet.' : 'Loading saved reconciliations…')}</td></tr>`;
	};

	const loadAccountingReconciliation = async () => {
		try {
			const base = typeof API_BASE === 'string' ? API_BASE : '';
			const [accountsResponse, reconciliationsResponse] = await Promise.all([
				fetch(base + '/api/company-payment-accounts', { credentials: 'include', cache: 'no-store' }),
				fetch(base + '/api/accounting/reconciliations', { credentials: 'include', cache: 'no-store' }),
			]);
			const accountsData = await accountsResponse.json().catch(() => ({}));
			const reconciliationsData = await reconciliationsResponse.json().catch(() => ({}));
			if (!accountsResponse.ok) throw new Error(accountsData.message || 'Could not load company payment accounts.');
			if (!reconciliationsResponse.ok) throw new Error(reconciliationsData.message || 'Could not load reconciliation history.');
			reconciliationCompanyAccounts = Array.isArray(accountsData.accounts) ? accountsData.accounts : [];
			reconciliationHistory = Array.isArray(reconciliationsData.reconciliations) ? reconciliationsData.reconciliations : [];
			reconciliationLoadError = '';
		} catch (error) {
			reconciliationLoadError = error.message || 'Could not load reconciliation data.';
		} finally {
			reconciliationDataLoaded = true;
		}
		renderAccountingReconciliation();
	};

	['acc-recon-account', 'acc-recon-ledger-account', 'acc-recon-period'].forEach((id) => {
		const input = document.getElementById(id);
		if (input && !input.dataset.reconciliationBound) {
			input.dataset.reconciliationBound = '1';
			input.addEventListener('change', renderAccountingReconciliation);
		}
	});
	const reconciliationSaveButton = document.getElementById('acc-recon-save');
	if (reconciliationSaveButton && !reconciliationSaveButton.dataset.bound) {
		reconciliationSaveButton.dataset.bound = '1';
		reconciliationSaveButton.addEventListener('click', async () => {
			const message = document.getElementById('acc-recon-message');
			const statementBalanceInput = document.getElementById('acc-recon-statement-balance');
			const noteInput = document.getElementById('acc-recon-note');
			const payload = {
				companyAccountId: document.getElementById('acc-recon-account').value,
				ledgerAccount: document.getElementById('acc-recon-ledger-account').value,
				period: document.getElementById('acc-recon-period').value,
				statementBalance: statementBalanceInput.value,
				notes: noteInput.value,
			};
			reconciliationSaveButton.disabled = true;
			if (message) message.textContent = 'Saving reconciliation…';
			try {
				const response = await fetch((typeof API_BASE === 'string' ? API_BASE : '') + '/api/accounting/reconciliations', {
					method: 'POST',
					credentials: 'include',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(payload),
				});
				const data = await response.json().catch(() => ({}));
				if (!response.ok) throw new Error(data.message || 'Could not save this reconciliation.');
				reconciliationHistory.push(data.reconciliation);
				statementBalanceInput.value = '';
				noteInput.value = '';
				reconciliationLoadError = '';
				if (message) message.textContent = `Saved. Status: ${data.reconciliation.status}; difference ${formatCurrency(data.reconciliation.difference)}.`;
				renderAccountingReconciliation();
			} catch (error) {
				if (message) message.textContent = error.message || 'Could not save this reconciliation.';
				showToast(error.message || 'Could not save this reconciliation.', 'error');
			} finally {
				reconciliationSaveButton.disabled = false;
			}
		});
	}

	function renderAccountingPage() {
		const ledger = accountingData.ledger;
		const cashbook = accountingData.cashbook;
		const manualAccounts = accountingData.summary;
		const currencies = accountingData.currencies;
		const ledgerDraft = getModalDraft('ledger');
		const cashbookDraft = getModalDraft('cashbook');
		const salaryDraft = getModalDraft('salary');
		const assetDraft = getModalDraft('asset-item');
		renderAccountingReconciliation();

		/* Build account summary: merge manual accounts + auto-computed from ledger */
		const TYPE_TO_CATEGORY = { asset: 'Assets', liability: 'Liabilities', equity: 'Equity', revenue: 'Revenue', expense: 'Expenses' };
		const categoryOrder = ['Assets', 'Liabilities', 'Equity', 'Revenue', 'Expenses'];
		const accountBalances = {}; /* { "Assets|Bank": value } */

		/* Start with manually added accounts */
		manualAccounts.forEach((a) => {
			const key = a.category + '|' + a.name;
			accountBalances[key] = (accountBalances[key] || 0) + a.value;
		});

		/* Add ledger entries: debits increase assets/expenses, credits increase liabilities/equity/revenue */
		ledger.forEach((entry) => {
			const cat = TYPE_TO_CATEGORY[entry.type];
			if (!cat) return;
			const key = cat + '|' + entry.account;
			if (!accountBalances[key]) accountBalances[key] = 0;
			if (cat === 'Assets' || cat === 'Expenses') {
				accountBalances[key] += (entry.debit || 0) - (entry.credit || 0);
			} else {
				accountBalances[key] += (entry.credit || 0) - (entry.debit || 0);
			}
		});

		const grouped = {};
		categoryOrder.forEach((c) => { grouped[c] = []; });
		Object.keys(accountBalances).forEach((key) => {
			const [cat, name] = key.split('|');
			grouped[cat].push({ name, value: accountBalances[key] });
		});
		const accountSummary = categoryOrder.filter((c) => grouped[c].length > 0).map((c) => {
			const total = grouped[c].reduce((sum, a) => sum + a.value, 0);
			return { category: c, accounts: grouped[c], total };
		});

		const todayMonth = getTodayDateStr().slice(0, 7);
		const currentYear = todayMonth.slice(0, 4);
		const ledgerViewYearSelect = document.getElementById('ledger-view-year-select');
		const ledgerViewMonthSelect = document.getElementById('ledger-view-month-select');
		const ledgerEntryMonthKeys = [...new Set(
			ledger.map((entry) => String(entry.date || '').slice(0, 7))
				.filter((month) => /^\d{4}-\d{2}$/.test(month) && month <= todayMonth)
		)];
		const ledgerViewYears = [...new Set([
			currentYear,
			String(Number(currentYear) - 1),
			...ledgerEntryMonthKeys.map((month) => month.slice(0, 4)),
		])].sort((a, b) => Number(b) - Number(a));
		if (currentLedgerViewYear !== '__all__' && !ledgerViewYears.includes(currentLedgerViewYear)) {
			currentLedgerViewYear = '__all__';
		}
		if (ledgerViewYearSelect) {
			ledgerViewYearSelect.innerHTML = '<option value="__all__">All years</option>'
				+ ledgerViewYears.map((year) => `<option value="${year}">${year}</option>`).join('');
			ledgerViewYearSelect.value = currentLedgerViewYear;
			if (!ledgerViewYearSelect.dataset.bound) {
				ledgerViewYearSelect.dataset.bound = '1';
				ledgerViewYearSelect.addEventListener('change', () => {
					currentLedgerViewYear = ledgerViewYearSelect.value || '__all__';
					currentLedgerViewMonth = '__all__';
					renderAccountingPage();
				});
			}
		}
		const ledgerViewMonthKeys = currentLedgerViewYear === '__all__'
			? [...new Set([...ledgerEntryMonthKeys, todayMonth])].sort().reverse()
			: Array.from(
				{ length: currentLedgerViewYear === currentYear ? Number(todayMonth.slice(5, 7)) : 12 },
				(_value, index) => `${currentLedgerViewYear}-${String(index + 1).padStart(2, '0')}`
			).reverse();
		if (currentLedgerViewMonth !== '__all__' && !ledgerViewMonthKeys.includes(currentLedgerViewMonth)) {
			currentLedgerViewMonth = '__all__';
		}
		if (ledgerViewMonthSelect) {
			ledgerViewMonthSelect.innerHTML = '<option value="__all__">All months</option>'
				+ ledgerViewMonthKeys.map((month) => `<option value="${month}">${monthLabel(month)}</option>`).join('');
			ledgerViewMonthSelect.value = currentLedgerViewMonth;
			if (!ledgerViewMonthSelect.dataset.bound) {
				ledgerViewMonthSelect.dataset.bound = '1';
				ledgerViewMonthSelect.addEventListener('change', () => {
					currentLedgerViewMonth = ledgerViewMonthSelect.value || '__all__';
					renderAccountingPage();
				});
			}
		}
		const ledgerRowsForView = ledger
			.map((row, idx) => ({ ...row, _idx: idx }))
			.filter((row) => {
				const period = String(row.date || '').slice(0, 7);
				if (currentLedgerViewYear !== '__all__' && period.slice(0, 4) !== currentLedgerViewYear) return false;
				if (currentLedgerViewMonth !== '__all__' && period !== currentLedgerViewMonth) return false;
				return true;
			});
		if (!currentLedgerMonth
			|| !/^\d{4}-\d{2}$/.test(currentLedgerMonth)
			|| currentLedgerMonth < ACCOUNTING_FIRST_MONTH
			|| currentLedgerMonth > todayMonth) {
			currentLedgerMonth = todayMonth;
		}
		const earliestWorkingMonth = ACCOUNTING_FIRST_MONTH;
		const workingMonthOptions = [];
		let [workingYear, workingMonthNumber] = todayMonth.split('-').map(Number);
		while (`${workingYear}-${String(workingMonthNumber).padStart(2, '0')}` >= earliestWorkingMonth) {
			workingMonthOptions.push(`${workingYear}-${String(workingMonthNumber).padStart(2, '0')}`);
			workingMonthNumber -= 1;
			if (workingMonthNumber === 0) {
				workingYear -= 1;
				workingMonthNumber = 12;
			}
		}
		const expensePeriods = [...new Set(
			ledger
				.filter((entry) => String(entry.type || '').toLowerCase() === 'expense' && /^\d{4}-\d{2}-\d{2}$/.test(String(entry.date || '')))
				.map((entry) => String(entry.date).slice(0, 7))
				.filter((period) => period >= ACCOUNTING_FIRST_MONTH)
		)].sort().reverse();
		if (!currentExpensePeriod) currentExpensePeriod = expensePeriods[0] || '__all__';
		if (currentExpensePeriod !== '__all__' && !expensePeriods.includes(currentExpensePeriod)) {
			currentExpensePeriod = expensePeriods[0] || '__all__';
		}

		const filteredExpenseEntries = ledger.filter((entry) => {
			if (String(entry.type || '').toLowerCase() !== 'expense') return false;
			const date = String(entry.date || '').trim();
			if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
			if (date.slice(0, 7) < ACCOUNTING_FIRST_MONTH) return false;
			if (currentExpensePeriod === '__all__') return true;
			return date.slice(0, 7) === currentExpensePeriod;
		});
		const expenseCategoryTotals = new Map(EXPENSE_BREAKDOWN_ORDER.map((category) => [category, 0]));
		filteredExpenseEntries.forEach((entry) => {
			const category = normalizeExpenseCategory(entry.account || entry.desc || 'Other');
			const amount = Number(entry.debit || 0) - Number(entry.credit || 0);
			if (!Number.isFinite(amount) || Math.abs(amount) < 0.005) return;
			expenseCategoryTotals.set(category, (expenseCategoryTotals.get(category) || 0) + amount);
		});
		const expenseBreakdownRows = [...expenseCategoryTotals.entries()]
			.map(([category, amount]) => ({ category, amount }))
			.sort((a, b) => {
				const aIdx = EXPENSE_BREAKDOWN_ORDER.indexOf(a.category);
				const bIdx = EXPENSE_BREAKDOWN_ORDER.indexOf(b.category);
				if (aIdx !== -1 || bIdx !== -1) {
					if (aIdx === -1) return 1;
					if (bIdx === -1) return -1;
					if (aIdx !== bIdx) return aIdx - bIdx;
				}
				return b.amount - a.amount;
			});
		const expenseBreakdownTotal = expenseBreakdownRows.reduce((sum, row) => sum + row.amount, 0);
		expenseBreakdownRows.forEach((row, idx) => {
			row.percent = expenseBreakdownTotal > 0 ? (row.amount / expenseBreakdownTotal) * 100 : 0;
			row.color = EXPENSE_BREAKDOWN_COLORS[idx % EXPENSE_BREAKDOWN_COLORS.length];
		});
		const chartExpenseRows = expenseBreakdownRows.filter((row) => row.amount > 0.004);

		/* Stats — auto-computed from all sheets */
		const totalDebits = ledger.reduce((s, e) => s + (e.debit || 0), 0);
		const totalCredits = ledger.reduce((s, e) => s + (e.credit || 0), 0);
		const cashTotal = cashbook.reduce((s, e) => s + (e.amount || 0), 0);
		const revCat = accountSummary.find((x) => x.category === 'Revenue');
		const expCat = accountSummary.find((x) => x.category === 'Expenses');
		const assCat = accountSummary.find((x) => x.category === 'Assets');
		const liaCat = accountSummary.find((x) => x.category === 'Liabilities');

		// Pull sales revenue from invoices (paid only)
		const allSales = getAllSalesData();
		const salesRevenue = allSales.invoices
			.filter((inv) => inv.status === 'paid')
			.reduce((s, inv) => s + (Number(inv.amount) || 0), 0);
		// Promo bags are free/discounted giveaways — booked as a marketing operating cost (derived, not a manual entry)
		const promoExpense = allSales.invoices
			.filter((inv) => inv.status === 'paid')
			.reduce((s, inv) => {
				const rate = Number(inv.rate || (inv.items && inv.items[0] ? inv.items[0].unitPrice : 0) || 0);
				return s + (Number(inv.promo || 0) * rate);
			}, 0);

		const revenue = (revCat ? revCat.total : 0) + salesRevenue;
		const ledgerExpense = expCat ? expCat.total : 0;
		const expense = ledgerExpense + promoExpense;
		const assetsSheetTotal = accountingData.assets.reduce((s, a) => s + (a.value || 0), 0);
		const assets = (assCat ? assCat.total : 0) + assetsSheetTotal;
		const liabilities = liaCat ? liaCat.total : 0;
		const profitLoss = revenue - expense + assetsSheetTotal;
		const plClass = profitLoss >= 0 ? 'color:#22c55e' : 'color:#ef4444';

		const stats = document.getElementById('acc-stats-row');
		if (stats) {
			stats.innerHTML = `
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-book"></i></div><p class="s-label">Ledger Entries</p><p class="s-value">${ledger.length}</p><p class="s-meta">Dr ${formatCurrency(totalDebits)} · Cr ${formatCurrency(totalCredits)}</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-wallet"></i></div><p class="s-label">Cashbook Total</p><p class="s-value">${formatCurrency(cashTotal)}</p><p class="s-meta">${cashbook.length} entries</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-money-bill-trend-up"></i></div><p class="s-label">Revenue</p><p class="s-value">${formatCurrency(revenue)}</p><p class="s-meta">Sales ${formatCurrency(salesRevenue)} · Ledger ${formatCurrency(revCat ? revCat.total : 0)}</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-file-invoice-dollar"></i></div><p class="s-label">Expenses</p><p class="s-value">${formatCurrency(expense)}</p><p class="s-meta">Ledger ${formatCurrency(ledgerExpense)} · Promo ${formatCurrency(promoExpense)}</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-chart-line"></i></div><p class="s-label">Profit / Loss</p><p class="s-value" style="${plClass}">${formatCurrency(profitLoss)}</p><p class="s-meta">Revenue ${formatCurrency(revenue)} − Expenses ${formatCurrency(expense)}</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-scale-balanced"></i></div><p class="s-label">Net Position</p><p class="s-value">${formatCurrency(assets - liabilities)}</p><p class="s-meta">Assets ${formatCurrency(assets)} · Liabilities ${formatCurrency(liabilities)}</p></div>
			`;
		}

		/* General Ledger — grouped by month, then day, with subtotals */
		const ledgerBody = document.getElementById('ledger-tbody');
		if (ledgerBody) {
			const ledgerDraftMonth = String(ledgerDraft && ledgerDraft.date || '').slice(0, 7);
			const draftMatchesYear = currentLedgerViewYear === '__all__' || ledgerDraftMonth.slice(0, 4) === currentLedgerViewYear;
			const draftMatchesMonth = currentLedgerViewMonth === '__all__' || ledgerDraftMonth === currentLedgerViewMonth;
			const ledgerDraftRow = ledgerDraft && draftMatchesYear && draftMatchesMonth
				? `<tr class="draft-row"><td>${escapeHtml(ledgerDraft.date || '')}</td><td>${escapeHtml(ledgerDraft.desc || 'Unsaved ledger entry')}</td><td>${escapeHtml(ledgerDraft.account || '')}</td><td><span class="badge badge-orange">Draft</span></td><td>${escapeHtml(ledgerDraft.debit || '')}</td><td>${escapeHtml(ledgerDraft.credit || '')}</td><td><div class="row-actions"><button class="btn-edit acc-resume-draft-btn" data-draft-entity="ledger" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete acc-clear-draft-btn" data-draft-entity="ledger" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>`
				: '';
			if (ledgerRowsForView.length === 0) {
				ledgerBody.innerHTML = ledgerDraftRow || '<tr><td colspan="7" style="text-align:center;color:#94a3b8;">No ledger entries for this selection.</td></tr>';
			} else {
				const byMonth = {};
				ledgerRowsForView.forEach((row) => {
					const monthKey = String(row.date || '').slice(0, 7) || 'Unknown';
					const dateKey = row.date || 'Unknown';
					if (!byMonth[monthKey]) byMonth[monthKey] = {};
					if (!byMonth[monthKey][dateKey]) byMonth[monthKey][dateKey] = [];
					byMonth[monthKey][dateKey].push(row);
				});
				const sortedMonths = Object.keys(byMonth).sort().reverse();
				const newestMonth = sortedMonths[0] || null;
				collapsedLedgerMonths = new Set([...collapsedLedgerMonths].filter((monthKey) => byMonth[monthKey]));
				if (newestMonth && sortedMonths.length > 1 && !collapsedLedgerMonths.size) {
					sortedMonths.slice(0, -1).forEach((monthKey) => collapsedLedgerMonths.add(monthKey));
					saveCollapsedLedgerMonths(collapsedLedgerMonths);
				}
				let html = '';
				let grandDebit = 0, grandCredit = 0;
				for (const monthKey of sortedMonths) {
					const datesInMonth = byMonth[monthKey];
					const sortedDates = Object.keys(datesInMonth).sort();
					let monthDebit = 0, monthCredit = 0;
					const isCollapsed = collapsedLedgerMonths.has(monthKey);
					html += `<tr class="ledger-month-header"><td colspan="7" style="padding:0;"><button type="button" class="accounting-month-toggle${isCollapsed ? ' is-collapsed' : ''}" data-ledger-month="${escapeHtml(monthKey)}" aria-expanded="${isCollapsed ? 'false' : 'true'}"><span class="accounting-month-toggle-left"><i class="fa-solid fa-chevron-right accounting-month-chevron${isCollapsed ? '' : ' is-open'}"></i><i class="fa-solid fa-calendar-days"></i><span>${escapeHtml(monthLabel(monthKey))}</span></span><span class="accounting-month-toggle-meta">${sortedDates.length} day${sortedDates.length === 1 ? '' : 's'}</span></button></td></tr>`;
					for (const date of sortedDates) {
						const entries = datesInMonth[date];
						let dayDebit = 0, dayCredit = 0;
						const dateLabel = accountingDateLabel(date);
						html += `<tr class="ledger-date-header accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-ledger-month-row="${escapeHtml(monthKey)}"><td colspan="7" style="background:#f0f4ff;font-weight:700;color:#1e40af;padding:10px 14px 10px 26px;border-top:1px solid #bfdbfe;font-size:0.95rem;"><i class="fa-solid fa-calendar-day" style="margin-right:6px;"></i>${escapeHtml(dateLabel)}</td></tr>`;
						for (const row of entries) {
							const badgeClass = row.type === 'asset' ? 'badge-blue' : row.type === 'liability' ? 'badge-red' : row.type === 'revenue' ? 'badge-green' : row.type === 'expense' ? 'badge-orange' : 'badge-purple';
							dayDebit += row.debit || 0;
							dayCredit += row.credit || 0;
							const reversed = row.status === 'reversed' || !!row.reversalOf;
							html += `<tr class="accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-ledger-month-row="${escapeHtml(monthKey)}"><td>${escapeHtml(row.date || '')}</td><td>${escapeHtml(row.desc || '')}</td><td>${escapeHtml(row.account || '')}</td><td><span class="badge ${badgeClass}">${escapeHtml(row.type || '')}</span></td><td>${row.debit ? formatCurrency(row.debit) : '-'}</td><td>${row.credit ? formatCurrency(row.credit) : '-'}</td><td><div class="row-actions">${reversed ? '<span class="badge badge-orange">Reversal</span>' : `<button class="btn-delete acc-reverse-btn" data-reverse-entity="ledger" data-reverse-idx="${row._idx}" title="Reverse posted journal"><i class="fa-solid fa-rotate-left"></i> Reverse</button>`}</div></td></tr>`;
						}
						html += `<tr class="ledger-subtotal accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-ledger-month-row="${escapeHtml(monthKey)}"><td colspan="4" style="text-align:right;font-weight:700;background:#f8fafc;color:#475569;padding:8px 14px;">Subtotal — ${escapeHtml(dateLabel)}</td><td style="font-weight:700;background:#f8fafc;color:#1e40af;">${formatCurrency(dayDebit)}</td><td style="font-weight:700;background:#f8fafc;color:#1e40af;">${formatCurrency(dayCredit)}</td><td style="background:#f8fafc;"></td></tr>`;
						monthDebit += dayDebit;
						monthCredit += dayCredit;
					}
					html += `<tr class="ledger-month-total accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-ledger-month-row="${escapeHtml(monthKey)}"><td colspan="4" style="text-align:right;font-weight:800;background:#e0f2fe;color:#0f172a;padding:10px 14px;">Monthly Total — ${escapeHtml(monthLabel(monthKey))}</td><td style="font-weight:800;background:#e0f2fe;color:#0369a1;">${formatCurrency(monthDebit)}</td><td style="font-weight:800;background:#e0f2fe;color:#0369a1;">${formatCurrency(monthCredit)}</td><td style="background:#e0f2fe;"></td></tr>`;
					grandDebit += monthDebit;
					grandCredit += monthCredit;
				}
				html += `<tr class="ledger-grand-total"><td colspan="4" style="text-align:right;font-weight:800;background:#1e40af;color:#fff;padding:10px 14px;font-size:0.95rem;">GRAND TOTAL</td><td style="font-weight:800;background:#1e40af;color:#fff;font-size:0.95rem;">${formatCurrency(grandDebit)}</td><td style="font-weight:800;background:#1e40af;color:#fff;font-size:0.95rem;">${formatCurrency(grandCredit)}</td><td style="background:#1e40af;"></td></tr>`;
				ledgerBody.innerHTML = ledgerDraftRow + html;
			}
			if (!ledgerBody.dataset.monthToggleBound) {
				ledgerBody.dataset.monthToggleBound = '1';
				ledgerBody.addEventListener('click', (event) => {
					const toggle = event.target.closest('.accounting-month-toggle[data-ledger-month]');
					if (!toggle) return;
					const monthKey = toggle.getAttribute('data-ledger-month');
					if (!monthKey) return;
					const willCollapse = !collapsedLedgerMonths.has(monthKey);
					if (willCollapse) collapsedLedgerMonths.add(monthKey);
					else collapsedLedgerMonths.delete(monthKey);
					saveCollapsedLedgerMonths(collapsedLedgerMonths);
					renderAccountingPage();
				});
			}
		}

		/* Cashbook — grouped by month, then day, with subtotals */
		const cashbookBody = document.getElementById('cashbook-tbody');
		if (cashbookBody) {
			const cashbookDraftRow = cashbookDraft ? `<tr class="draft-row"><td>${escapeHtml(cashbookDraft.date || '')}</td><td>${escapeHtml(cashbookDraft.desc || 'Unsaved cashbook entry')}</td><td>${escapeHtml(cashbookDraft.amount || '')}</td><td></td><td><div class="row-actions"><button class="btn-edit acc-resume-draft-btn" data-draft-entity="cashbook" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete acc-clear-draft-btn" data-draft-entity="cashbook" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>` : '';
			if (cashbook.length === 0) {
				cashbookBody.innerHTML = cashbookDraftRow || '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">No entries yet. Click "Add Entry" to start.</td></tr>';
			} else {
				const byMonth = {};
				cashbook.forEach((entry, idx) => {
					const monthKey = String(entry.date || '').slice(0, 7) || 'Unknown';
					const dateKey = entry.date || 'Unknown';
					if (!byMonth[monthKey]) byMonth[monthKey] = {};
					if (!byMonth[monthKey][dateKey]) byMonth[monthKey][dateKey] = [];
					byMonth[monthKey][dateKey].push({ ...entry, _idx: idx });
				});
				const sortedMonths = Object.keys(byMonth).sort();
				const newestMonth = sortedMonths[sortedMonths.length - 1] || null;
				collapsedCashbookMonths = new Set([...collapsedCashbookMonths].filter((monthKey) => byMonth[monthKey]));
				if (newestMonth && sortedMonths.length > 1 && !collapsedCashbookMonths.size) {
					sortedMonths.slice(0, -1).forEach((monthKey) => collapsedCashbookMonths.add(monthKey));
					saveCollapsedCashbookMonths(collapsedCashbookMonths);
				}
				let html = '';
				let grandTotal = 0;
				for (const monthKey of sortedMonths) {
					const datesInMonth = byMonth[monthKey];
					const sortedDates = Object.keys(datesInMonth).sort();
					const isCollapsed = collapsedCashbookMonths.has(monthKey);
					let monthTotal = 0;
					html += `<tr class="cashbook-month-header"><td colspan="5" style="padding:0;"><button type="button" class="accounting-month-toggle${isCollapsed ? ' is-collapsed' : ''}" data-cashbook-month="${escapeHtml(monthKey)}" aria-expanded="${isCollapsed ? 'false' : 'true'}"><span class="accounting-month-toggle-left"><i class="fa-solid fa-chevron-right accounting-month-chevron${isCollapsed ? '' : ' is-open'}"></i><i class="fa-solid fa-calendar-days"></i><span>${escapeHtml(monthLabel(monthKey))}</span></span><span class="accounting-month-toggle-meta">${sortedDates.length} day${sortedDates.length === 1 ? '' : 's'}</span></button></td></tr>`;
					for (const date of sortedDates) {
						const entries = datesInMonth[date];
						let dayTotal = 0;
						const dateLabel = accountingDateLabel(date);
						html += `<tr class="cashbook-date-header accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-cashbook-month-row="${escapeHtml(monthKey)}"><td colspan="5" style="background:#f0f4ff;font-weight:700;color:#1e40af;padding:10px 14px 10px 26px;border-top:1px solid #bfdbfe;font-size:0.95rem;"><i class="fa-solid fa-calendar-day" style="margin-right:6px;"></i>${escapeHtml(dateLabel)}</td></tr>`;
						for (const entry of entries) {
							dayTotal += entry.amount || 0;
							grandTotal += entry.amount || 0;
							html += `<tr class="accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-cashbook-month-row="${escapeHtml(monthKey)}"><td>${escapeHtml(entry.date || '')}</td><td>${escapeHtml(entry.desc || '')}</td><td>${formatCurrency(entry.amount)}</td><td>${formatCurrency(grandTotal)}</td><td><div class="row-actions"><button class="btn-edit acc-edit-btn" data-edit-entity="cashbook" data-edit-idx="${entry._idx}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete acc-delete-btn" data-delete-entity="cashbook" data-delete-idx="${entry._idx}"><i class="fa-solid fa-trash"></i></button></div></td></tr>`;
						}
						html += `<tr class="cashbook-subtotal accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-cashbook-month-row="${escapeHtml(monthKey)}"><td colspan="2" style="text-align:right;font-weight:700;background:#f8fafc;color:#475569;padding:8px 14px;">Subtotal — ${escapeHtml(dateLabel)}</td><td style="font-weight:700;background:#f8fafc;color:#1e40af;">${formatCurrency(dayTotal)}</td><td style="background:#f8fafc;"></td><td style="background:#f8fafc;"></td></tr>`;
						monthTotal += dayTotal;
					}
					html += `<tr class="cashbook-month-total accounting-month-row${isCollapsed ? ' is-hidden' : ''}" data-cashbook-month-row="${escapeHtml(monthKey)}"><td colspan="2" style="text-align:right;font-weight:800;background:#e0f2fe;color:#0f172a;padding:10px 14px;">Monthly Total — ${escapeHtml(monthLabel(monthKey))}</td><td style="font-weight:800;background:#e0f2fe;color:#0369a1;">${formatCurrency(monthTotal)}</td><td style="background:#e0f2fe;"></td><td style="background:#e0f2fe;"></td></tr>`;
				}
				html += `<tr><td colspan="2" style="text-align:right;font-weight:800;background:#1e40af;color:#fff;padding:10px 14px;font-size:0.95rem;">GRAND TOTAL</td><td style="font-weight:800;background:#1e40af;color:#fff;font-size:0.95rem;">${formatCurrency(grandTotal)}</td><td style="background:#1e40af;"></td><td style="background:#1e40af;"></td></tr>`;
				cashbookBody.innerHTML = cashbookDraftRow + html;
			}
			if (!cashbookBody.dataset.monthToggleBound) {
				cashbookBody.dataset.monthToggleBound = '1';
				cashbookBody.addEventListener('click', (event) => {
					const toggle = event.target.closest('.accounting-month-toggle[data-cashbook-month]');
					if (!toggle) return;
					const monthKey = toggle.getAttribute('data-cashbook-month');
					if (!monthKey) return;
					const willCollapse = !collapsedCashbookMonths.has(monthKey);
					if (willCollapse) collapsedCashbookMonths.add(monthKey);
					else collapsedCashbookMonths.delete(monthKey);
					saveCollapsedCashbookMonths(collapsedCashbookMonths);
					renderAccountingPage();
				});
			}

			const totalSpent = cashbook.reduce((sum, e) => sum + (e.amount || 0), 0);
			const cashSummary = document.getElementById('cashbook-summary-cards');
			if (cashSummary) {
				cashSummary.innerHTML = `
					<div class="cashbook-card"><p class="cb-label">Total Expenditure</p><p class="cb-val">${formatCurrency(totalSpent)}</p></div>
					<div class="cashbook-card"><p class="cb-label">Entries</p><p class="cb-val">${cashbook.length}</p></div>
				`;
			}
		}

		/* Account Summary */
		const summaryGrid = document.getElementById('account-summary-grid');
		if (summaryGrid) {
			summaryGrid.innerHTML = accountSummary.length === 0
				? '<p style="color:#94a3b8;text-align:center;grid-column:1/-1;">No accounts yet. Click "Add Account" to start.</p>'
				: accountSummary.map((cat) => {
					return `<div class="category-card"><h4>${cat.category}</h4>${cat.accounts.map((acc) => `<div class="cat-row"><span>${acc.name}</span><span>${formatCurrency(acc.value)}</span></div>`).join('')}<div class="cat-total"><span>Total</span><span>${formatCurrency(cat.total)}</span></div></div>`;
				}).join('');
		}

		const entryMonthSelect = document.getElementById('acc-entry-month-select');
		if (entryMonthSelect) {
			entryMonthSelect.innerHTML = workingMonthOptions
				.map((month) => `<option value="${month}">${monthLabel(month)}</option>`)
				.join('');
			entryMonthSelect.value = currentLedgerMonth || todayMonth;
			if (!entryMonthSelect.dataset.bound) {
				entryMonthSelect.dataset.bound = '1';
				const applyEntryMonth = () => {
					const chosenMonth = getLedgerMonthFromValue(entryMonthSelect.value);
					if (chosenMonth && chosenMonth > getTodayDateStr().slice(0, 7)) {
						entryMonthSelect.value = currentLedgerMonth || todayMonth;
						showToast('Future accounting periods cannot be selected. The month is added automatically when it begins.', 'warning', 'fa-triangle-exclamation', 7000);
						return;
					}
					if (chosenMonth) {
						currentLedgerMonth = chosenMonth;
						renderAccountingPage();
					}
				};
				entryMonthSelect.addEventListener('change', applyEntryMonth);
			}
		}
		const expensePeriodSelect = document.getElementById('acc-expense-period-select');
		const expenseChartHost = document.getElementById('acc-expense-distribution-chart');
		const expenseCategoryList = document.getElementById('acc-expense-category-list');
		const expenseTotalValue = document.getElementById('acc-expense-total-value');
		const expenseCards = document.getElementById('acc-expense-breakdown-cards');
		if (expensePeriodSelect) {
			expensePeriodSelect.innerHTML = ['<option value="__all__">All periods</option>']
				.concat(expensePeriods.map((period) => `<option value="${period}">${monthLabel(period)}</option>`))
				.join('');
			expensePeriodSelect.value = currentExpensePeriod;
			if (!expensePeriodSelect.dataset.bound) {
				expensePeriodSelect.dataset.bound = '1';
				expensePeriodSelect.addEventListener('change', () => {
					currentExpensePeriod = expensePeriodSelect.value || '__all__';
					renderAccountingPage();
				});
			}
		}
		if (expenseTotalValue) {
			expenseTotalValue.textContent = formatCurrency(expenseBreakdownTotal);
		}
		if (expenseCategoryList) {
			expenseCategoryList.innerHTML = expenseBreakdownRows.map((row) => `
				<div class="expense-category-item">
					<div class="expense-category-main">
						<span class="pie-swatch" style="background:${row.color}"></span>
						<div class="expense-category-labels">
							<span class="expense-category-name">${escapeHtml(row.category)}</span>
							<span class="expense-category-meta">${row.percent.toFixed(1)}% of total expenses</span>
						</div>
					</div>
					<div class="expense-category-values">
						<span class="expense-category-amount">${formatCurrency(row.amount)}</span>
						<span class="expense-category-percent">${row.percent.toFixed(1)}%</span>
					</div>
				</div>
			`).join('');
		}
		if (expenseCards) {
			expenseCards.innerHTML = expenseBreakdownRows.map((row) => `
				<article class="expense-detail-card">
					<div class="expense-detail-top">
						<span class="pie-swatch" style="background:${row.color}"></span>
						<span class="expense-detail-name">${escapeHtml(row.category)}</span>
					</div>
					<p class="expense-detail-amount">${formatCurrency(row.amount)}</p>
					<p class="expense-detail-percent">${row.percent.toFixed(1)}% of total expenses</p>
				</article>
			`).join('');
		}
		if (expenseChartHost) {
			if (window.__accExpenseChart) {
				window.__accExpenseChart.destroy();
				window.__accExpenseChart = null;
			}
			if (!chartExpenseRows.length) {
				expenseChartHost.innerHTML = `<div class="expense-chart-empty">No expense distribution available for ${currentExpensePeriod === '__all__' ? 'the selected periods' : monthLabel(currentExpensePeriod)}.</div>`;
			} else if (typeof Chart === 'undefined') {
				expenseChartHost.innerHTML = `<div class="expense-chart-empty">Chart library unavailable. Expense totals are shown in the list and cards.</div>`;
			} else {
				expenseChartHost.innerHTML = '<canvas id="acc-expense-chart-canvas" aria-label="Expense Distribution pie chart"></canvas>';
				const expenseCanvas = document.getElementById('acc-expense-chart-canvas');
				if (expenseCanvas) {
					window.__accExpenseChart = new Chart(expenseCanvas, {
						type: 'pie',
						data: {
							labels: chartExpenseRows.map((row) => row.category),
							datasets: [{
								data: chartExpenseRows.map((row) => Number(row.amount.toFixed(2))),
								backgroundColor: chartExpenseRows.map((row) => row.color),
								borderColor: '#ffffff',
								borderWidth: 2,
								hoverOffset: 8,
							}],
						},
						options: {
							responsive: true,
							maintainAspectRatio: false,
							plugins: {
								legend: { display: false },
								tooltip: {
									callbacks: {
										label: (ctx) => {
											const amount = Number(ctx.parsed || 0);
											const percent = expenseBreakdownTotal > 0 ? (amount / expenseBreakdownTotal) * 100 : 0;
											return `${ctx.label}: ${formatCurrency(amount)} (${percent.toFixed(1)}%)`;
										},
									},
								},
							},
						},
					});
				}
			}
		}

		/* Multi-Currency (live market rates, user rates override) */
		renderCurrencyGrid();

		taxRenderTable();

		/* Assets Sheet */
		const assetsArr = accountingData.assets;
		const assetsBody = document.getElementById('assets-tbody');
		if (assetsBody) {
			const assetDraftRow = assetDraft ? `<tr class="draft-row"><td>${escapeHtml(assetDraft.date || '')}</td><td style="font-weight:600;">${escapeHtml(assetDraft.name || 'Unsaved asset')}</td><td>${escapeHtml(assetDraft.category || '')}</td><td>${escapeHtml(assetDraft.value || '')}</td><td style="color:#64748b;font-size:0.85rem;">${escapeHtml(assetDraft.note || '')}</td><td><div class="row-actions"><button class="btn-edit acc-resume-draft-btn" data-draft-entity="asset-item" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete acc-clear-draft-btn" data-draft-entity="asset-item" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>` : '';
			if (assetsArr.length === 0) {
				assetsBody.innerHTML = assetDraftRow || '<tr><td colspan="6" style="text-align:center;color:#94a3b8;">No assets yet. Click "Add Asset" to start.</td></tr>';
			} else {
				const sorted = assetsArr.map((a, i) => ({ ...a, _idx: i })).sort((a, b) => compareDateLikeValues(a.date, b.date));
				let html = '';
				let grandTotal = 0;
				// Group by category
				const byCat = {};
				for (const a of sorted) {
					const cat = a.category || 'Other';
					if (!byCat[cat]) byCat[cat] = [];
					byCat[cat].push(a);
				}
				for (const cat of Object.keys(byCat).sort()) {
					let catTotal = 0;
					html += `<tr><td colspan="6" style="background:#f0f4ff;font-weight:700;color:#1e40af;padding:10px 14px;border-top:2px solid #bfdbfe;font-size:0.95rem;"><i class="fa-solid fa-box" style="margin-right:6px;"></i>${cat}</td></tr>`;
					for (const a of byCat[cat]) {
						catTotal += a.value || 0;
						grandTotal += a.value || 0;
						html += `<tr><td>${a.date}</td><td style="font-weight:600;">${a.name}</td><td>${a.category}</td><td>${formatCurrency(a.value)}</td><td style="color:#64748b;font-size:0.85rem;">${a.note || '—'}</td><td><div class="row-actions"><button class="btn-edit acc-edit-btn" data-edit-entity="asset-item" data-edit-idx="${a._idx}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete acc-delete-btn" data-delete-entity="asset-item" data-delete-idx="${a._idx}"><i class="fa-solid fa-trash"></i></button></div></td></tr>`;
					}
					html += `<tr><td colspan="3" style="text-align:right;font-weight:700;background:#f8fafc;color:#475569;padding:8px 14px;">Subtotal — ${cat}</td><td style="font-weight:700;background:#f8fafc;color:#1e40af;">${formatCurrency(catTotal)}</td><td colspan="2" style="background:#f8fafc;"></td></tr>`;
				}
				html += `<tr><td colspan="3" style="text-align:right;font-weight:800;background:#1e40af;color:#fff;padding:10px 14px;font-size:0.95rem;">TOTAL ASSETS</td><td style="font-weight:800;background:#1e40af;color:#fff;font-size:0.95rem;">${formatCurrency(grandTotal)}</td><td colspan="2" style="background:#1e40af;"></td></tr>`;
				assetsBody.innerHTML = assetDraftRow + html;
			}
			const assetsSummary = document.getElementById('assets-summary-cards');
			if (assetsSummary) {
				const total = assetsArr.reduce((s, a) => s + (a.value || 0), 0);
				const cats = new Set(assetsArr.map(a => a.category || 'Other')).size;
				assetsSummary.innerHTML = `
					<div style="display:flex;gap:16px;flex-wrap:wrap;">
						<div class="cashbook-card"><p class="cb-label">Total Assets Value</p><p class="cb-val">${formatCurrency(total)}</p></div>
						<div class="cashbook-card"><p class="cb-label">Items</p><p class="cb-val">${assetsArr.length}</p></div>
						<div class="cashbook-card"><p class="cb-label">Categories</p><p class="cb-val">${cats}</p></div>
					</div>
				`;
			}
		}

		/* Salaries — filtered by selected week */
		const salaries = accountingData.salaries;
		const salariesBody = document.getElementById('salaries-tbody');
		const salaryYearSelect = document.getElementById('salary-year-select');
		const weekSelect = document.getElementById('salary-week-select');
		const weekRange = document.getElementById('salary-week-range');
		const printEmployeeSelect = document.getElementById('salary-print-employee-select');

		const salaryYears = [...new Set([
			String(new Date().getFullYear()),
			String(new Date().getFullYear() - 1),
			...salaries.map((salary) => String(getSalaryGroup(salary) || '').slice(0, 4)).filter((year) => /^\d{4}$/.test(year)),
		])].sort((a, b) => Number(b) - Number(a));
		if (currentSalaryYear !== '__all__' && !salaryYears.includes(currentSalaryYear)) {
			currentSalaryYear = String(new Date().getFullYear());
		}
		if (salaryYearSelect) {
			salaryYearSelect.innerHTML = '<option value="__all__">All years</option>'
				+ salaryYears.map((year) => `<option value="${year}">${year}</option>`).join('');
			salaryYearSelect.value = currentSalaryYear;
			if (!salaryYearSelect.dataset.bound) {
				salaryYearSelect.dataset.bound = '1';
				salaryYearSelect.addEventListener('change', () => {
					currentSalaryYear = salaryYearSelect.value || String(new Date().getFullYear());
					currentSalaryMonth = '__all__';
					currentSalaryEmployee = '__all_workers__';
					renderAccountingPage();
				});
			}
		}

		const yearFilteredSalaries = salaries
			.map((salary, idx) => ({ ...salary, _idx: idx }))
			.filter((salary) => currentSalaryYear === '__all__' || String(getSalaryGroup(salary) || '').slice(0, 4) === currentSalaryYear);
		const allMonths = [...new Set(yearFilteredSalaries.map((salary) => getSalaryGroup(salary)).filter(Boolean))].sort().reverse();
		if (currentSalaryMonth !== '__all__' && !allMonths.includes(currentSalaryMonth)) currentSalaryMonth = '__all__';

		if (weekSelect) {
			weekSelect.innerHTML = '<option value="__all__">All months</option>'
				+ allMonths.map((month) => `<option value="${month}" ${month === currentSalaryMonth ? 'selected' : ''}>${groupLabel(month)}</option>`).join('');
			weekSelect.value = currentSalaryMonth;
			if (!weekSelect.dataset.bound) {
				weekSelect.dataset.bound = '1';
				weekSelect.addEventListener('change', () => {
					currentSalaryMonth = weekSelect.value;
					currentSalaryEmployee = '__all_workers__';
					renderAccountingPage();
				});
			}
		}
		if (weekRange && currentSalaryMonth && currentSalaryMonth !== '__all__') {
			weekRange.textContent = groupLabel(currentSalaryMonth);
		} else if (weekRange && currentSalaryMonth === '__all__') {
			weekRange.textContent = currentSalaryYear === '__all__'
				? 'Showing all years.'
				: `Showing salary records for ${currentSalaryYear}.`;
		} else if (weekRange) {
			weekRange.textContent = '';
		}

		// Filter salaries by selected year and month group
		const filtered = currentSalaryMonth === '__all__'
			? yearFilteredSalaries
			: yearFilteredSalaries.filter((salary) => getSalaryGroup(salary) === currentSalaryMonth);

		if (printEmployeeSelect) {
			if (currentSalaryMonth === '__all__') {
				printEmployeeSelect.innerHTML = '<option value="__all_workers__">Select period first</option>';
				printEmployeeSelect.value = '__all_workers__';
				printEmployeeSelect.disabled = true;
				currentSalaryEmployee = '__all_workers__';
			} else {
				const workers = [...new Set(filtered.map((s) => s.employee).filter(Boolean))].sort((a, b) => a.localeCompare(b));
				printEmployeeSelect.innerHTML = workers.length === 0
					? '<option value="__all_workers__">No workers in this period</option>'
					: '<option value="__all_workers__">All workers</option>' + workers.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
				if (currentSalaryEmployee !== '__all_workers__' && !workers.includes(currentSalaryEmployee)) {
					currentSalaryEmployee = '__all_workers__';
				}
				printEmployeeSelect.value = currentSalaryEmployee;
				printEmployeeSelect.disabled = workers.length === 0;
				if (!printEmployeeSelect.dataset.bound) {
					printEmployeeSelect.dataset.bound = '1';
					printEmployeeSelect.addEventListener('change', () => {
						currentSalaryEmployee = printEmployeeSelect.value || '__all_workers__';
					});
				}
			}
		}

		if (salariesBody) {
			const salaryDraftGroup = salaryDraft ? getSalaryGroup(salaryDraft) : '';
			const salaryDraftMatchesYear = currentSalaryYear === '__all__'
				|| String(salaryDraftGroup || '').slice(0, 4) === currentSalaryYear;
			const salaryDraftMatchesMonth = currentSalaryMonth === '__all__'
				|| salaryDraftGroup === currentSalaryMonth;
			const salaryDraftRow = salaryDraft && salaryDraftMatchesYear && salaryDraftMatchesMonth
				? `<tr class="draft-row"><td>${escapeHtml(salaryDraft.date || '')}</td><td style="font-weight:600;">${escapeHtml(salaryDraft.employee || 'Unsaved salary')}</td><td style="color:#64748b;font-size:0.85rem;">${escapeHtml(salaryDraft.month || '')}</td><td>${escapeHtml(salaryDraft.amount || '')}</td><td style="color:#64748b;font-size:0.85rem;">${escapeHtml(salaryDraft.note || '')}</td><td><div class="row-actions"><button class="btn-edit acc-resume-draft-btn" data-draft-entity="salary" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete acc-clear-draft-btn" data-draft-entity="salary" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>`
				: '';
			if (currentSalaryMonth === '__all__') {
				if (allMonths.length === 0) {
					const emptyMessage = currentSalaryYear === '__all__'
						? 'No salary records yet.'
						: `No salary records for ${escapeHtml(currentSalaryYear)}.`;
					salariesBody.innerHTML = salaryDraftRow || `<tr><td colspan="6" style="text-align:center;color:#94a3b8;">${emptyMessage}</td></tr>`;
				} else {
					const monthRows = allMonths.map((mo) => {
						const monthItems = yearFilteredSalaries.filter((s) => getSalaryGroup(s) === mo);
						const monthTotal = monthItems.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
						const paidStaff = new Set(monthItems.map((s) => s.employee)).size;
						const paidDate = monthItems
							.map((s) => s.date)
							.filter(Boolean)
							.sort()
							.slice(-1)[0] || '—';
						return `<tr><td>${paidDate}</td><td style="font-weight:600;">${paidStaff} staff</td><td style="color:#64748b;font-size:0.85rem;">${groupLabel(mo)}</td><td>${formatCurrency(monthTotal)}</td><td style="color:#64748b;font-size:0.85rem;">${monthItems.length} entries</td><td><button type="button" class="btn-secondary acc-week-pick-btn" data-month="${mo}">Select</button></td></tr>`;
					}).join('');
					salariesBody.innerHTML = salaryDraftRow + monthRows;
				}
			} else if (filtered.length === 0) {
				salariesBody.innerHTML = salaryDraftRow || '<tr><td colspan="6" style="text-align:center;color:#94a3b8;">No salary records for this period.</td></tr>';
			} else {
				let html = '';
				let total = 0;
				for (const s of filtered) {
					total += s.amount || 0;
					const grp = getSalaryGroup(s);
					html += `<tr><td>${s.date}</td><td style="font-weight:600;"><span class="salary-name-link" data-salary-employee="${escapeHtml(s.employee || '')}" data-salary-month="${escapeHtml(grp)}" title="Open salary slip for ${escapeHtml(s.employee || '')}">${s.employee}</span></td><td style="color:#64748b;font-size:0.85rem;">${groupLabel(grp)}</td><td>${formatCurrency(s.amount)}</td><td style="color:#64748b;font-size:0.85rem;">${s.note || '—'}</td><td><div class="row-actions"><button class="btn-edit acc-edit-btn" data-edit-entity="salary" data-edit-idx="${s._idx}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete acc-delete-btn" data-delete-entity="salary" data-delete-idx="${s._idx}"><i class="fa-solid fa-trash"></i></button></div></td></tr>`;
				}
				html += `<tr><td colspan="3" style="text-align:right;font-weight:800;background:#1e40af;color:#fff;padding:10px 14px;font-size:0.95rem;">TOTAL</td><td style="font-weight:800;background:#1e40af;color:#fff;font-size:0.95rem;">${formatCurrency(total)}</td><td style="background:#1e40af;" colspan="2"></td></tr>`;
				salariesBody.innerHTML = salaryDraftRow + html;
			}

			const salSummary = document.getElementById('salaries-summary-cards');
			if (salSummary) {
				const monthPaid = filtered.reduce((s, e) => s + (e.amount || 0), 0);
				const allPaid = salaries.reduce((s, e) => s + (e.amount || 0), 0);
				const uniqueStaff = currentSalaryMonth === '__all__'
					? new Set(yearFilteredSalaries.map(s => s.employee)).size
					: new Set(filtered.map(s => s.employee)).size;
				const monthCardLabel = currentSalaryMonth === '__all__' ? 'Selected Year' : 'This Period';
				const monthCardValue = currentSalaryMonth === '__all__'
					? (currentSalaryYear === '__all__' ? 'All years' : currentSalaryYear)
					: formatCurrency(monthPaid);
				salSummary.innerHTML = `
					<div style="display:flex;gap:16px;flex-wrap:wrap;">
						<div class="cashbook-card"><p class="cb-label">${monthCardLabel}</p><p class="cb-val">${monthCardValue}</p></div>
						<div class="cashbook-card"><p class="cb-label">Staff Paid</p><p class="cb-val">${uniqueStaff}</p></div>
						<div class="cashbook-card"><p class="cb-label">All-time Total</p><p class="cb-val">${formatCurrency(allPaid)}</p></div>
					</div>
				`;
			}
		}
	}

	function printCurrentSalarySelection() {
		if (currentSalaryMonth === '__all__') {
			alert('Select a specific month first, then print salaries.');
			return;
		}

		const salaries = accountingData.salaries;
		const rows = salaries
			.map((s) => ({ ...s, _grp: getSalaryGroup(s) }))
			.filter((s) => s._grp === currentSalaryMonth);
		const weekWorkers = [...new Set(rows.map((r) => r.employee).filter(Boolean))];
		const selectedWorkers = (currentSalaryEmployee && currentSalaryEmployee !== '__all_workers__')
			? weekWorkers.filter((name) => name === currentSalaryEmployee)
			: weekWorkers;
		const selectedRows = rows.filter((r) => selectedWorkers.includes(r.employee));

		if (selectedRows.length === 0) {
			alert('No salary records to print for this selection.');
			return;
		}

		selectedRows.sort((a, b) => {
			const dateCmp = compareDateLikeValues(a.date, b.date);
			if (dateCmp !== 0) return dateCmp;
			return String(a.employee || '').localeCompare(String(b.employee || ''));
		});

		const generatedAt = new Date().toLocaleString('en-GB');
		const monthText = groupLabel(currentSalaryMonth);
		const isSlipMonth = !!currentSalaryMonth && currentSalaryMonth !== '__all__';

		let printHtml;

		if (isSlipMonth) {
			// ── Full salary-slip printout ───────────────────────────────
			const origin = window.location.origin;
			const logoUrl = `${origin}/images/New%20Logo.jpeg`;
			const fmtGHS = (n) => 'GH₵ ' + Number(n).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

			const slipSections = [...selectedWorkers].sort((a, b) => a.localeCompare(b)).map((worker, idx) => {
				const rec = selectedRows.find((r) => r.employee === worker) || {};
				const sd = rec.slipData; // full line-item data saved with the record
				const notesArr = Array.isArray(rec.notes) ? rec.notes : [];
				const getNoteVal = (prefix) => {
					const found = notesArr.find((n) => n.startsWith(prefix));
					return found ? found.slice(prefix.length).trim() : '';
				};
				// Prefer slipData fields; fall back to notes for older records
				const dept     = (sd && sd.dept)     || getNoteVal('Dept: ');
				const position = (sd && sd.position) || getNoteVal('Position: ');
				const empId    = (sd && sd.id)       || getNoteVal('ID: ');
				const net      = rec.amount || 0;

				// Build data rows for a section (filter out zero-amount rows)
				const buildRows = (rows, isDeduct) => rows
					.filter((r) => r.amt !== 0)
					.map((r) => `<tr class="sp-row">
						<td>${escapeHtml(r.desc)}</td>
						<td class="sp-rate">${escapeHtml(r.rate && r.rate !== '\u2014' && r.rate !== '%' ? r.rate : '\u2014')}</td>
						<td class="sp-r${isDeduct ? ' sp-deduct' : ''}">${fmtGHS(r.amt)}</td>
					</tr>`).join('');

				let earningsHtml, allowHtml, deductHtml, grossTotal, allowTotal, dedTotal;

				if (sd) {
					grossTotal = sd.gross;
					allowTotal = sd.totalAllowances;
					dedTotal   = sd.totalDeductions;
					earningsHtml = buildRows(sd.earnings   || [], false);
					deductHtml   = buildRows(sd.deductions || [], true);
					allowHtml = (sd.allowances && sd.allowances.length > 0 && allowTotal > 0) ? `
						<table class="sp-table">
							<tr class="sp-sec-hdr"><td colspan="3">Allowances</td></tr>
							<tr class="sp-col-hdr"><td>Description</td><td class="sp-rate">Rate</td><td class="sp-r">Amount (GH₵)</td></tr>
							${buildRows(sd.allowances, false)}
							<tr class="sp-total"><td colspan="2">Total Allowances</td><td class="sp-r">${fmtGHS(allowTotal)}</td></tr>
						</table>` : '';
				} else {
					// Older records saved without slipData — fall back to summary totals
					const grossStr = getNoteVal('Gross: GH₵ ') || getNoteVal('Gross: GHS ');
					const allowStr = getNoteVal('Allowances: GH₵ ') || getNoteVal('Allowances: GHS ');
					const dedStr   = getNoteVal('Deductions: GH₵ ') || getNoteVal('Deductions: GHS ');
					grossTotal = parseFloat((grossStr || '0').replace(/,/g, '')) || 0;
					allowTotal = parseFloat((allowStr || '0').replace(/,/g, '')) || 0;
					dedTotal   = parseFloat((dedStr   || '0').replace(/,/g, '')) || 0;
					earningsHtml = `<tr class="sp-row"><td>Gross Pay</td><td class="sp-rate">\u2014</td><td class="sp-r">${fmtGHS(grossTotal)}</td></tr>`;
					deductHtml   = `<tr class="sp-row"><td>Total Deductions</td><td class="sp-rate">\u2014</td><td class="sp-r sp-deduct">${fmtGHS(dedTotal)}</td></tr>`;
					allowHtml = allowTotal > 0 ? `
						<table class="sp-table">
							<tr class="sp-sec-hdr"><td colspan="3">Allowances</td></tr>
							<tr class="sp-col-hdr"><td>Description</td><td class="sp-rate">Rate</td><td class="sp-r">Amount (GH₵)</td></tr>
							<tr class="sp-row"><td>Total Allowances</td><td class="sp-rate">\u2014</td><td class="sp-r">${fmtGHS(allowTotal)}</td></tr>
							<tr class="sp-total"><td colspan="2">Total Allowances</td><td class="sp-r">${fmtGHS(allowTotal)}</td></tr>
						</table>` : '';
				}

				return `
				<div class="sp-wrap${idx > 0 ? ' page-break' : ''}">
					<div class="sp-header">
						<div class="sp-logo-block">
							<img src="${logoUrl}" onerror="this.style.display='none'" alt="logo">
							<div>
								<div class="sp-company-name">WHITE WATER WELLS LTD</div>
								<div class="sp-company-sub">Water Factory</div>
								<div class="sp-company-slogan">Pure. Safe. Reliable Drinking Water</div>
							</div>
						</div>
						<div class="sp-title-block">
							<div class="sp-title">SALARY SLIP</div>
							<div class="sp-meta">Pay Period: <strong>${escapeHtml(monthText)}</strong></div>
							<div class="sp-meta">Date Issued: <strong>${escapeHtml(rec.date || generatedAt)}</strong></div>
						</div>
					</div>
					<div class="sp-emp-row">
						<div class="sp-emp-col">
							<div class="sp-ef"><span class="sp-lbl">Name:</span><strong>${escapeHtml(worker)}</strong></div>
							${empId    ? `<div class="sp-ef"><span class="sp-lbl">Employee ID:</span><strong>${escapeHtml(empId)}</strong></div>` : ''}
							${position ? `<div class="sp-ef"><span class="sp-lbl">Position:</span><strong>${escapeHtml(position)}</strong></div>` : ''}
						</div>
						<div class="sp-emp-col">
							${dept ? `<div class="sp-ef"><span class="sp-lbl">Department:</span><strong>${escapeHtml(dept)}</strong></div>` : ''}
						</div>
					</div>
					<table class="sp-table">
						<tr class="sp-sec-hdr"><td colspan="3">Earnings</td></tr>
						<tr class="sp-col-hdr"><td>Description</td><td class="sp-rate">Rate</td><td class="sp-r">Amount (GH₵)</td></tr>
						${earningsHtml}
						<tr class="sp-total"><td colspan="2">Total Gross Pay</td><td class="sp-r">${fmtGHS(grossTotal)}</td></tr>
					</table>
					${allowHtml}
					<table class="sp-table">
						<tr class="sp-sec-hdr"><td colspan="3">Deductions</td></tr>
						<tr class="sp-col-hdr"><td>Description</td><td class="sp-rate">Rate</td><td class="sp-r">Amount (GH₵)</td></tr>
						${deductHtml}
						<tr class="sp-total"><td colspan="2">Total Deductions</td><td class="sp-r sp-deduct">${fmtGHS(dedTotal)}</td></tr>
					</table>
					<div class="sp-netpay">
						<div>
							<div class="sp-netlabel">NET PAY / TAKE HOME</div>
							<div class="sp-netsub">Gross Pay + Allowances &minus; Deductions</div>
						</div>
						<div class="sp-netamt">${fmtGHS(net)}</div>
					</div>
					<div class="sp-footer">
						White Water Wells Ltd &nbsp;&middot;&nbsp; Comm 25 Peace B Down Accra-Prampram Road, P.O. Box 18204, Accra &nbsp;&middot;&nbsp; Tel: 0243108878 / 0244483793 &nbsp;&middot;&nbsp; whitewaterwellscompanyltd@gmail.com<br>
						Generated: ${escapeHtml(generatedAt)}
						<div style="margin-top:6px;font-size:10.5px;color:#b0bec5;letter-spacing:.5px;">Page 1 of 1</div>
					</div>
				</div>`;
			}).join('');

			printHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Salary Slips \u2014 ${escapeHtml(monthText)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: 'Segoe UI', Arial, sans-serif; background: #f1f5f9; color: #0f172a; }
    .sp-wrap { background: #fff; border: 1px solid #d1dbe8; border-radius: 10px; max-width: 820px; margin: 24px auto; overflow: hidden; }
    .page-break { page-break-before: always; break-before: page; margin-top: 0; border-radius: 0; }
    .sp-header { background: #1a56db; color: #fff; display: flex; justify-content: space-between; align-items: flex-start; padding: 20px 26px 18px; gap: 20px; }
    .sp-logo-block { display: flex; align-items: center; gap: 14px; }
    .sp-logo-block img { width: 58px; height: 58px; object-fit: contain; border-radius: 8px; background: #fff; padding: 3px; }
    .sp-company-name   { font-size: 17px; font-weight: 700; letter-spacing: .4px; line-height: 1.2; }
    .sp-company-sub    { font-size: 11px; letter-spacing: 2px; text-transform: uppercase; opacity: .8; margin-top: 3px; }
    .sp-company-slogan { font-size: 10.5px; font-style: italic; opacity: .75; margin-top: 4px; letter-spacing: .3px; }
    .sp-title-block { text-align: right; }
    .sp-title { font-size: 24px; font-weight: 800; letter-spacing: 1px; line-height: 1; }
    .sp-meta  { font-size: 12px; opacity: .88; margin-top: 5px; line-height: 1.7; }
    .sp-emp-row { display: grid; grid-template-columns: 1fr 1fr; padding: 16px 26px; border-bottom: 2px solid #e2e8f0; gap: 8px; }
    .sp-emp-col { display: flex; flex-direction: column; gap: 8px; }
    .sp-ef  { display: flex; align-items: baseline; gap: 8px; font-size: 13px; }
    .sp-lbl { color: #6b7280; min-width: 90px; font-size: 12.5px; }
    .sp-table { width: 100%; border-collapse: collapse; }
    .sp-sec-hdr td { padding: 8px 26px; font-size: 11.5px; font-weight: 700; letter-spacing: 1.2px; text-transform: uppercase; color: #fff; background: #1a56db; }
    .sp-col-hdr td { padding: 6px 26px; font-size: 11px; font-weight: 700; letter-spacing: .4px; text-transform: uppercase; color: #6b7280; border-bottom: 1px solid #e2e8f0; }
    .sp-rate { text-align: center; width: 110px; }
    .sp-r    { text-align: right;  width: 130px; }
    .sp-row td   { padding: 9px 26px; font-size: 13px; color: #1e293b; border-bottom: 1px solid #f0f4f8; }
    .sp-row:hover td { background: #f8fafd; }
    .sp-total td { padding: 10px 26px; font-size: 13.5px; font-weight: 700; border-top: 2px solid #e2e8f0; color: #1a56db; }
    .sp-deduct { color: #e53e3e !important; }
    .sp-netpay   { background: #1a56db; color: #fff; padding: 16px 26px; display: flex; justify-content: space-between; align-items: center; }
    .sp-netlabel { font-size: 13.5px; font-weight: 700; }
    .sp-netsub   { font-size: 11px; opacity: .75; margin-top: 3px; }
    .sp-netamt   { font-size: 22px; font-weight: 800; }
    .sp-footer   { text-align: center; font-size: 11px; color: #94a3b8; padding: 10px 26px 12px; border-top: 1px solid #e2e8f0; line-height: 1.7; }
    @media print {
      body { background: #fff !important; }
      .sp-wrap { border: none; border-radius: 0; max-width: 100%; margin: 0; }
      .sp-header, .sp-sec-hdr td, .sp-netpay { -webkit-print-color-adjust: exact; print-color-adjust: exact; background: #1a56db !important; }
    }
  </style>
</head>
<body>
  ${slipSections}
</body>
</html>`;

		} else {
			// ── Simple table printout for an all-month view ─────────────
			const title = 'White Water Wells - Salary Payments';
			const printCss = `${window.location.origin}/src/script.css?v=20260504`;

			const sectionsHtml = selectedWorkers.sort((a, b) => a.localeCompare(b)).map((worker, workerIndex) => {
				const workerRows = selectedRows.filter((r) => r.employee === worker);
				const workerTotal = workerRows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
				const bodyRows = workerRows.map((r) => {
					return `<tr><td>${escapeHtml(r.date || '')}</td><td>${escapeHtml(groupLabel(r._grp))}</td><td style="text-align:right;">${formatCurrency(r.amount || 0)}</td><td>${escapeHtml(r.note || '—')}</td></tr>`;
				}).join('');
				return `
				<section class="worker-section${workerIndex > 0 ? ' page-break' : ''}">
					<div class="worker-head">
						<div>
							<h2>${escapeHtml(worker)}</h2>
							<p class="worker-week">${escapeHtml(monthText)}</p>
						</div>
						<div class="worker-total">Total: ${formatCurrency(workerTotal)}</div>
					</div>
					<table>
						<thead><tr><th>Date Paid</th><th>Month</th><th>Amount (GH₵)</th><th>Notes</th></tr></thead>
						<tbody>${bodyRows}<tr><td colspan="2" style="text-align:right;font-weight:700;">Total</td><td style="text-align:right;font-weight:700;">${formatCurrency(workerTotal)}</td><td></td></tr></tbody>
					</table>
				</section>
				`;
			}).join('');

			printHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <link rel="stylesheet" href="${printCss}">
  <style>
    body { font-family: Arial, sans-serif; margin: 0; background: #fff; color: #0f172a; }
    .print-wrap { padding: 20px; }
    .print-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; border-bottom: 1px solid #e2e8f0; margin-bottom: 12px; padding-bottom: 8px; }
    .print-head h1 { font-size: 1.1rem; margin: 0; }
    .print-head p { font-size: 0.85rem; color: #64748b; margin: 0; }
    .worker-section { margin-top: 14px; }
    .worker-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 10px; }
    .worker-section h2 { margin: 0; font-size: 1rem; }
    .worker-week { margin: 4px 0 0; font-size: 0.86rem; color: #64748b; }
    .worker-total { font-size: 0.95rem; font-weight: 700; white-space: nowrap; }
    .page-break { page-break-before: always; break-before: page; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid #e2e8f0; padding: 8px 10px; font-size: 0.9rem; vertical-align: top; }
    thead th { background: #f8fafc; text-align: left; }
    @media print { body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
  </style>
</head>
<body>
  <div class="print-wrap">
    <div class="print-head">
      <h1>${title}</h1>
      <p>Generated: ${generatedAt}</p>
    </div>
    ${sectionsHtml}
  </div>
</body>
</html>`;
		} // end else (pre-slip months)

		try {
			const printWin = window.open('', '_blank', 'width=1100,height=900');
			if (printWin && printWin.document) {
				printWin.document.open();
				printWin.document.write(printHtml);
				printWin.document.close();
				setTimeout(() => {
					try {
						printWin.focus();
						printWin.print();
					} catch (_e) {
						// ignored; fallback below handles hard failures.
					}
				}, 350);
				return;
			}
		} catch (_e) {
			// ignored; fallback below
		}

		try { window.print(); } catch (_err) { /* final fallback */ }
	}

	const salaryPrintBtn = document.getElementById('salary-week-print-btn');
	if (salaryPrintBtn && !salaryPrintBtn.dataset.bound) {
		salaryPrintBtn.dataset.bound = '1';
		salaryPrintBtn.addEventListener('click', printCurrentSalarySelection);
	}

	renderAccountingPage();
	taxLoadRecords();
	loadAccountingReconciliation();
	refreshAccountingFromServer();

	if (!window.__wwAccountingSyncBound) {
		window.__wwAccountingSyncBound = true;
		const reloadAccountingPage = () => {
			loadAccountingDataFromStorage();
			renderAccountingPage();
		};
		window.addEventListener('storage', (event) => {
			if (event.key === 'ww_accounting_data_v2' || event.key === 'ww_purchase_data_v2' || event.key === MONTHS_KEY || (event.key && event.key.startsWith('ww_sales_')) || event.key === 'ww_production_batches' || event.key === 'ww_daily_production') {
				reloadAccountingPage();
			}
		});
		const channels = ['ww_accounting_sync', 'ww_sales_sync', 'ww_purchase_sync'];
		for (const ch of channels) {
			try {
				const bc = new BroadcastChannel(ch);
				bc.onmessage = reloadAccountingPage;
			} catch (_e) { /* ignore */ }
		}
	}
	document.addEventListener('ww-refresh-page', renderAccountingPage);
}

	function initVaultPage() {
		if (document.body.getAttribute('data-page') !== 'vault') {
			return;
		}

		const sectionTabs = [...document.querySelectorAll('.rv-tab[data-rv-section]')];
		const searchEl = document.getElementById('rv-search');
		const categoryEl = document.getElementById('rv-category-filter');
		const yearFilterEl = document.getElementById('rv-year-filter');
		const dateFromEl = document.getElementById('rv-date-from');
		const dateToEl = document.getElementById('rv-date-to');
		const viewGridBtn = document.getElementById('rv-view-grid');
		const viewListBtn = document.getElementById('rv-view-list');
		const uploadOpenBtn = document.getElementById('rv-upload-open-btn');
		const fileContainer = document.getElementById('rv-file-container');
		const emptyState = document.getElementById('rv-empty-state');

		const uploadModal = document.getElementById('rv-upload-modal');
		const uploadModalClose = document.getElementById('rv-modal-close');
		const uploadModalCancel = document.getElementById('rv-upload-cancel-btn');
		const uploadSubmitBtn = document.getElementById('rv-upload-submit-btn');
		const dropzone = document.getElementById('rv-dropzone');
		const fileInput = document.getElementById('rv-file-input');
		const selectedFileEl = document.getElementById('rv-selected-file');
		const uploadCategoryEl = document.getElementById('rv-upload-category');
		const uploadFileNameEl = document.getElementById('rv-upload-file-name');
		const uploadAmountEl = document.getElementById('rv-upload-amount');
		const uploadDateEl = document.getElementById('rv-upload-date');
		const uploadNotesEl = document.getElementById('rv-upload-notes');
		const uploadTargetFolderEl = document.getElementById('rv-upload-target-folder');
		const receiptFieldsWrap = document.getElementById('rv-receipt-fields');
		const modalTitleEl = document.getElementById('rv-modal-title');
		const breadcrumbEl = document.getElementById('rv-breadcrumb');
		const newFolderOpenBtn = document.getElementById('rv-new-folder-open-btn');
		const newFolderModal = document.getElementById('rv-new-folder-modal');
		const newFolderCloseBtn = document.getElementById('rv-new-folder-close');
		const newFolderCancelBtn = document.getElementById('rv-new-folder-cancel-btn');
		const newFolderSubmitBtn = document.getElementById('rv-new-folder-submit-btn');
		const newFolderNameEl = document.getElementById('rv-new-folder-name');

		const viewerModal = document.getElementById('rv-viewer-modal');
		const viewerCloseBtn = document.getElementById('rv-viewer-close');
		const viewerTitleEl = document.getElementById('rv-viewer-title');
		const viewerBody = document.getElementById('rv-viewer-body');
		const viewerLoading = document.getElementById('rv-viewer-loading');
		const viewerPdfPages = document.getElementById('rv-viewer-pdf-pages');
		const viewerPageCounter = document.getElementById('rv-viewer-page-counter');
		const viewerImage = document.getElementById('rv-viewer-image');

		if (!fileContainer || !sectionTabs.length || !categoryEl) return;

		const categoriesBySection = {
			companyDocuments: ['License', 'Contract', 'Certificate', 'Insurance', 'Other'],
			receipts: ['Purchase Receipt', 'Utility Payment', 'Salary Payment', 'Other'],
			financialReports: ['Quarterly Report', 'Annual Report'],
		};

		let currentSection = 'companyDocuments';
		const vaultViewStorageKey = 'ww_vault_view_mode';
		let currentView = (() => {
			const saved = String(localStorage.getItem(vaultViewStorageKey) || '').trim().toLowerCase();
			return saved === 'list' ? 'list' : 'grid';
		})();
		let currentFolderId = null;
		let folderPath = [];
		let folders = [];
		let files = [];
		let stagedFile = null;
		let viewerObjectUrl = '';
		let viewerRenderToken = 0;
		let viewerScrollHandler = null;
		let viewerPdfDoc = null;
		let viewerZoom = 1;
		let viewerResizeTimer = null;
		let viewerLastWidth = 0;

		const getPreviewUrl = (fileId) => `${API_BASE}/api/record-vault/${currentSection}/${encodeURIComponent(fileId)}/download`;
		const getDownloadUrl = (fileId) => `${API_BASE}/api/record-vault/${currentSection}/${encodeURIComponent(fileId)}/download?download=1`;

		const getFileExt = (name) => String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
		const isImageType = (contentType) => String(contentType || '').toLowerCase().startsWith('image/');
		const isVideoType = (contentType) => String(contentType || '').toLowerCase().startsWith('video/');
		const isPdfType = (contentType) => String(contentType || '').toLowerCase() === 'application/pdf';
		const allowedFallbackExts = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'rtf', 'ppt', 'pptx', 'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'tif', 'tiff', 'mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v']);
		const isAllowedVaultFileType = (file) => {
			const mime = String(file && file.type || '').toLowerCase();
			if (isImageType(mime) || isVideoType(mime) || isPdfType(mime)) return true;
			const docMimes = new Set([
				'application/msword',
				'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
				'application/vnd.ms-excel',
				'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
				'text/csv',
				'application/csv',
				'text/plain',
				'application/rtf',
				'application/vnd.ms-powerpoint',
				'application/vnd.openxmlformats-officedocument.presentationml.presentation',
			]);
			if (docMimes.has(mime)) return true;
			if (!mime || mime === 'application/octet-stream') {
				const ext = getFileExt(file && file.name || '');
				return allowedFallbackExts.has(ext);
			}
			return false;
		};
		const getVaultFileIconClass = (contentType) => {
			const mime = String(contentType || '').toLowerCase();
			if (isPdfType(mime)) return 'fa-regular fa-file-pdf';
			if (isVideoType(mime)) return 'fa-regular fa-file-video';
			if (mime.includes('word') || mime.includes('officedocument.wordprocessingml')) return 'fa-regular fa-file-word';
			if (mime.includes('excel') || mime.includes('spreadsheetml') || mime.includes('csv')) return 'fa-regular fa-file-excel';
			if (mime.includes('powerpoint') || mime.includes('presentationml')) return 'fa-regular fa-file-powerpoint';
			if (mime.includes('text/plain') || mime.includes('rtf')) return 'fa-regular fa-file-lines';
			return 'fa-regular fa-file';
		};

		const revokeViewerObjectUrl = () => {
			if (!viewerObjectUrl) return;
			try { URL.revokeObjectURL(viewerObjectUrl); } catch (_e) { /* ignore */ }
			viewerObjectUrl = '';
		};

		const clearViewerScrollHandler = () => {
			if (!viewerBody || !viewerScrollHandler) return;
			viewerBody.removeEventListener('scroll', viewerScrollHandler);
			viewerScrollHandler = null;
		};

		const clearViewerPdfPreview = () => {
			clearViewerScrollHandler();
			if (viewerPdfPages) {
				viewerPdfPages.innerHTML = '';
				viewerPdfPages.style.display = 'none';
			}
			if (viewerPageCounter) {
				viewerPageCounter.style.display = 'none';
				viewerPageCounter.textContent = 'Page 1 of 1';
			}
		};

		const setupViewerPageCounter = (totalPages) => {
			if (!viewerBody || !viewerPdfPages || !viewerPageCounter) return;
			const canvases = [...viewerPdfPages.querySelectorAll('.rv-viewer-pdf-page')];
			if (!canvases.length) return;
			const updateCounter = () => {
				const bodyRect = viewerBody.getBoundingClientRect();
				const viewportMid = bodyRect.top + bodyRect.height / 2;
				let currentPage = 1;
				canvases.forEach((canvas, index) => {
					const rect = canvas.getBoundingClientRect();
					if (rect.top <= viewportMid) currentPage = index + 1;
				});
				viewerPageCounter.textContent = `Page ${currentPage} of ${totalPages}`;
			};
			clearViewerScrollHandler();
			viewerScrollHandler = updateCounter;
			viewerBody.addEventListener('scroll', viewerScrollHandler, { passive: true });
			updateCounter();
		};

		// Draws every page of the open PDF so it fits the screen width (phone, tablet or
		// desktop). Pages are drawn sharp for high-density screens. Called again when the
		// screen is rotated or resized, and when the zoom buttons are used.
		const renderViewerPdfPages = async (renderToken) => {
			if (!viewerPdfDoc || !viewerPdfPages || !viewerBody) return;
			const pdf = viewerPdfDoc;
			const sidePad = window.innerWidth <= 720 ? 16 : 40;
			const available = Math.max(240, viewerBody.clientWidth - sidePad);
			viewerLastWidth = viewerBody.clientWidth;
			const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
			const keepRatio = viewerBody.scrollHeight > 0 ? viewerBody.scrollTop / viewerBody.scrollHeight : 0;
			const firstDraw = !viewerPdfPages.children.length;
			const fresh = [];
			for (let pageNum = 1; pageNum <= pdf.numPages; pageNum += 1) {
				if (renderToken !== viewerRenderToken) return;
				const page = await pdf.getPage(pageNum);
				const base = page.getViewport({ scale: 1 });
				const cssScale = (available / base.width) * viewerZoom;
				const pixelScale = Math.min(cssScale * dpr, 4096 / base.width);
				const viewport = page.getViewport({ scale: pixelScale });
				const canvas = document.createElement('canvas');
				canvas.className = 'rv-viewer-pdf-page';
				canvas.width = Math.floor(viewport.width);
				canvas.height = Math.floor(viewport.height);
				canvas.style.width = `${Math.floor(base.width * cssScale)}px`;
				canvas.style.height = `${Math.floor(base.height * cssScale)}px`;
				const context = canvas.getContext('2d');
				if (!context) continue;
				await page.render({ canvasContext: context, viewport }).promise;
				if (renderToken !== viewerRenderToken) return;
				if (firstDraw) viewerPdfPages.appendChild(canvas); else fresh.push(canvas);
			}
			if (!firstDraw) {
				viewerPdfPages.innerHTML = '';
				fresh.forEach((c) => viewerPdfPages.appendChild(c));
				viewerBody.scrollTop = keepRatio * viewerBody.scrollHeight;
			}
			setupViewerPageCounter(pdf.numPages);
		};

		const setViewerZoom = (next) => {
			const z = Math.min(3, Math.max(0.5, next));
			if (z === viewerZoom || !viewerPdfDoc) return;
			viewerZoom = z;
			const zl = document.getElementById('rv-viewer-zoom-label');
			if (zl) zl.textContent = `${Math.round(z * 100)}%`;
			renderViewerPdfPages(viewerRenderToken);
		};

		const closeViewerModal = () => {
			viewerRenderToken += 1;
			viewerPdfDoc = null;
			viewerZoom = 1;
			clearViewerPdfPreview();
			revokeViewerObjectUrl();
			if (viewerBody) {
				const existingVideo = viewerBody.querySelector('.rv-viewer-video');
				if (existingVideo) existingVideo.remove();
			}
			if (viewerModal) viewerModal.style.display = 'none';
			if (viewerTitleEl) viewerTitleEl.textContent = 'Preview';
			if (viewerLoading) {
				viewerLoading.style.display = 'none';
				viewerLoading.textContent = 'Loading document...';
			}
			if (viewerImage) {
				viewerImage.style.display = 'none';
				viewerImage.removeAttribute('src');
			}
		};

		const openViewerModal = async (file) => {
			if (!file || !viewerModal) return;
			const renderToken = ++viewerRenderToken;
			clearViewerPdfPreview();
			revokeViewerObjectUrl();
			const fileName = String(file.fileName || 'Preview').trim() || 'Preview';
			const previewUrl = getPreviewUrl(file.fileId);
			if (viewerTitleEl) viewerTitleEl.textContent = fileName;
			if (viewerImage) {
				viewerImage.style.display = 'none';
				viewerImage.removeAttribute('src');
			}
			if (viewerBody) {
				const existingVideo = viewerBody.querySelector('.rv-viewer-video');
				if (existingVideo) existingVideo.remove();
			}
			if (viewerLoading) {
				viewerLoading.style.display = 'block';
				viewerLoading.textContent = 'Loading document...';
			}
			viewerModal.style.display = 'flex';

			let blob;
			try {
				const response = await fetch(previewUrl, { credentials: 'include', cache: 'no-store' });
				if (!response.ok) { const openErr = new Error(`Open failed (${response.status})`); openErr.status = response.status; throw openErr; }
				blob = await response.blob();
			} catch (openError) {
				if (viewerLoading) viewerLoading.style.display = 'none';
				alert(openError && openError.status === 404
					? 'This file could not be found. It may have been deleted or moved. Refresh the Record Vault and try again.'
					: friendlyErrorMessage('open this file', { status: (openError && openError.status) || 0 }));
				return;
			}

			if (renderToken !== viewerRenderToken) return;

			const resolvedType = String(file.contentType || blob.type || '').toLowerCase();
			const isImage = isImageType(resolvedType);
			const isVideo = isVideoType(resolvedType);

			if (isImage) {
				viewerObjectUrl = URL.createObjectURL(blob);
				if (viewerLoading) viewerLoading.style.display = 'none';
				if (viewerImage) {
					viewerImage.style.display = 'block';
					viewerImage.src = viewerObjectUrl;
					viewerImage.alt = fileName;
				}
				return;
			}

			if (isVideo) {
				viewerObjectUrl = URL.createObjectURL(blob);
				if (viewerLoading) viewerLoading.style.display = 'none';
				if (viewerBody) {
					const video = document.createElement('video');
					video.className = 'rv-viewer-video';
					video.controls = true;
					video.preload = 'metadata';
					video.src = viewerObjectUrl;
					video.style.width = '100%';
					video.style.maxHeight = '70vh';
					video.style.borderRadius = '10px';
					viewerBody.appendChild(video);
				}
				return;
			}

			if (!isPdfType(resolvedType)) {
				if (viewerLoading) {
					viewerLoading.style.display = 'block';
					viewerLoading.textContent = 'Preview is unavailable for this file type. Please download the file.';
				}
				return;
			}

			if (!window.pdfjsLib || typeof window.pdfjsLib.getDocument !== 'function') {
				if (viewerLoading) {
					viewerLoading.style.display = 'block';
					viewerLoading.textContent = 'PDF preview unavailable. Please download the file.';
				}
				return;
			}

			try {
				const pdfData = new Uint8Array(await blob.arrayBuffer());
				const loadingTask = window.pdfjsLib.getDocument({ data: pdfData });
				const pdf = await loadingTask.promise;
				if (renderToken !== viewerRenderToken) return;
				if (viewerPageCounter) {
					viewerPageCounter.style.display = 'inline-block';
					viewerPageCounter.textContent = `Page 1 of ${pdf.numPages}`;
				}
				if (viewerPdfPages) {
					viewerPdfPages.style.display = 'flex';
				}

				viewerPdfDoc = pdf;
				viewerZoom = 1;
				const zlabel = document.getElementById('rv-viewer-zoom-label');
				if (zlabel) zlabel.textContent = '100%';
				await renderViewerPdfPages(renderToken);
				if (renderToken !== viewerRenderToken) return;
				if (viewerLoading) viewerLoading.style.display = 'none';
			} catch (_e) {
				if (viewerLoading) {
					viewerLoading.style.display = 'block';
					viewerLoading.textContent = 'Could not load PDF preview. Please download the file.';
				}
			}
		};

		const triggerFileDownload = async (file) => {
			if (!file) return;
			const downloadUrl = getDownloadUrl(file.fileId);
			try {
				const response = await fetch(downloadUrl, { credentials: 'include', cache: 'no-store' });
				if (!response.ok) { const dlErr = new Error(`Download failed (${response.status})`); dlErr.status = response.status; throw dlErr; }
				const blob = await response.blob();
				const objectUrl = URL.createObjectURL(blob);
				const anchor = document.createElement('a');
				anchor.href = objectUrl;
				anchor.download = String(file.storageFileName || file.fileName || 'download').trim() || 'download';
				document.body.appendChild(anchor);
				anchor.click();
				anchor.remove();
				setTimeout(() => {
					try { URL.revokeObjectURL(objectUrl); } catch (_e) { /* ignore */ }
				}, 2000);
			} catch (downloadError) {
				alert(downloadError && downloadError.status === 404
					? 'This file could not be found. It may have been deleted or moved. Refresh the Record Vault and try again.'
					: friendlyErrorMessage('download this file', { status: (downloadError && downloadError.status) || 0 }));
			}
		};

		const formatBytes = (bytes) => {
			const value = Number(bytes || 0);
			if (!Number.isFinite(value) || value <= 0) return '0 KB';
			if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MB`;
			return `${Math.max(1, Math.round(value / 1024))} KB`;
		};

		const setView = (nextView) => {
			currentView = nextView === 'list' ? 'list' : 'grid';
			try { localStorage.setItem(vaultViewStorageKey, currentView); } catch (_e) { /* ignore */ }
			fileContainer.classList.toggle('is-list', currentView === 'list');
			if (viewGridBtn) viewGridBtn.classList.toggle('is-active', currentView === 'grid');
			if (viewListBtn) viewListBtn.classList.toggle('is-active', currentView === 'list');
		};

		const populateCategories = () => {
			const categories = categoriesBySection[currentSection] || ['Other'];
			categoryEl.innerHTML = `<option value="All">All Categories</option>${categories.map((cat) => `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`).join('')}`;
			if (uploadCategoryEl) {
				uploadCategoryEl.innerHTML = categories.map((cat) => `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`).join('');
				const preferredDefault = categories.includes('Other') ? 'Other' : (categories[0] || '');
				if (preferredDefault) uploadCategoryEl.value = preferredDefault;
			}
		};

		// The Year filter applies to every section — Financial Reports has an
		// explicit `year` on each record (quarterly/annual), while Company
		// Documents and Receipts derive it from their date/uploadDate. Options
		// are populated dynamically from whatever years actually exist in the
		// section+folder currently being viewed, rather than a hardcoded range,
		// so switching tabs or drilling into a folder refreshes the choices to
		// match what's actually there.
		const loadYearOptions = async () => {
			if (!yearFilterEl) return;
			const previousValue = yearFilterEl.value;
			try {
				const folderParam = encodeURIComponent(currentFolderId || 'root');
				const url = `${API_BASE}/api/record-vault/${currentSection}?folderId=${folderParam}`;
				const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
				if (!res.ok) throw new Error('Failed to load years');
				const payload = await res.json();
				const years = [...new Set((payload.files || [])
					.map((f) => (Number.isFinite(Number(f.year)) ? Number(f.year) : Number(String(f.date || f.uploadDate || '').slice(0, 4))))
					.filter((y) => Number.isFinite(y)))]
					.sort((a, b) => b - a);
				yearFilterEl.innerHTML = `<option value="">All Years</option>${years.map((y) => `<option value="${y}">${y}</option>`).join('')}`;
				if (previousValue && years.includes(Number(previousValue))) yearFilterEl.value = previousValue;
			} catch (_error) {
				yearFilterEl.innerHTML = '<option value="">All Years</option>';
			}
		};

		const getCurrentFolderLabel = () => (folderPath.length ? String(folderPath[folderPath.length - 1].name || '').trim() || 'Home' : 'Home');

		const updateUploadTargetLabel = () => {
			if (uploadTargetFolderEl) uploadTargetFolderEl.textContent = getCurrentFolderLabel();
		};

		const renderBreadcrumb = () => {
			if (!breadcrumbEl) return;
			let html = `<button type="button" class="rv-breadcrumb-item ${folderPath.length === 0 ? 'active' : ''}" data-rv-breadcrumb-home="1">Home</button>`;
			folderPath.forEach((crumb, index) => {
				const isLast = index === folderPath.length - 1;
				html += '<span class="rv-breadcrumb-sep">/</span>';
				html += `<button type="button" class="rv-breadcrumb-item ${isLast ? 'active' : ''}" data-rv-breadcrumb-index="${index}">${escapeHtml(crumb.name || 'Folder')}</button>`;
			});
			breadcrumbEl.innerHTML = html;
			updateUploadTargetLabel();
		};

		const closeNewFolderModal = () => {
			if (newFolderModal) newFolderModal.style.display = 'none';
			if (newFolderNameEl) newFolderNameEl.value = '';
		};

		const openNewFolderModal = () => {
			if (!newFolderModal) return;
			if (newFolderNameEl) newFolderNameEl.value = '';
			newFolderModal.style.display = 'flex';
			if (newFolderNameEl) newFolderNameEl.focus();
		};

		const renderFiles = () => {
			if (!folders.length && !files.length) {
				fileContainer.innerHTML = '';
				if (emptyState) emptyState.style.display = 'grid';
				return;
			}
			if (emptyState) emptyState.style.display = 'none';

			const folderCards = folders.map((folder) => {
				const folderName = escapeHtml(folder.name || 'Folder');
				return `
					<article class="rv-folder-card" data-rv-folder-open="${escapeHtml(folder.folderId || '')}">
						<div class="rv-folder-icon"><i class="fa-regular fa-folder"></i></div>
						<div class="rv-folder-name">${folderName}</div>
						<div class="rv-folder-actions">
							<button type="button" data-rv-folder-action="rename" data-rv-folder-id="${escapeHtml(folder.folderId || '')}" data-rv-folder-name="${folderName}">Rename</button>
							<button type="button" data-rv-folder-action="delete" data-rv-folder-id="${escapeHtml(folder.folderId || '')}">Delete</button>
						</div>
					</article>
				`;
			}).join('');

			const fileCards = files.map((file) => {
				const isImage = isImageType(file.contentType);
				const iconClass = getVaultFileIconClass(file.contentType);
				const fileName = escapeHtml(file.fileName || 'File');
				const uploadedBy = escapeHtml(file.uploadedBy || 'Unknown');
				const category = escapeHtml(file.category || 'Other');
				const dateLabel = formatDateDisplay(String((currentSection === 'receipts' ? (file.date || file.uploadDate) : file.uploadDate) || '').slice(0, 10));
				const notes = currentSection === 'receipts' && file.notes ? `<div class="rv-card-meta">Notes: ${escapeHtml(file.notes)}</div>` : '';
				const amount = currentSection === 'receipts' && file.amount ? `<div class="rv-card-meta">Amount: ${escapeHtml(file.amount)}</div>` : '';
				const reportMeta = currentSection === 'financialReports' ? `
					${file.periodLabel ? `<div class="rv-card-meta">Period: ${escapeHtml(file.periodLabel)}</div>` : ''}
					${file.summary ? `<div class="rv-card-meta">Revenue: ${escapeHtml(formatCurrency(file.summary.revenue))} · Net profit: ${escapeHtml(formatCurrency(file.summary.netProfit))}</div>` : ''}
					<div class="rv-card-meta">${file.emailed
						? `<i class="fa-solid fa-envelope-circle-check" style="color:#16a34a"></i> Emailed${Array.isArray(file.recipients) && file.recipients.length ? ' to ' + escapeHtml(file.recipients.join(', ')) : ''}`
						: `<i class="fa-solid fa-envelope-circle-exclamation" style="color:#d97706"></i> Not emailed${file.emailError ? ' — ' + escapeHtml(file.emailError) : ''}`
					}</div>
				` : '';
				return `
					<article class="rv-card" data-rv-file-id="${escapeHtml(file.fileId || '')}">
						<div class="rv-thumb">
							${isImage
								? `<img src="${getPreviewUrl(file.fileId)}" alt="${fileName}" loading="lazy">`
								: `<i class="${iconClass} rv-file-icon" aria-hidden="true"></i>`}
						</div>
						<div class="rv-card-info">
							<div class="rv-card-title">${fileName}</div>
							<div class="rv-card-meta">Category: ${category}</div>
							<div class="rv-card-meta">Date: ${escapeHtml(dateLabel)}</div>
							<div class="rv-card-meta">Uploaded by: ${uploadedBy}</div>
							<div class="rv-card-meta">File size: ${escapeHtml(formatBytes(file.fileSize))}</div>
							${amount}
							${notes}
							${reportMeta}
						</div>
						<div class="rv-card-actions">
							<button type="button" class="btn-secondary" data-rv-action="open"><i class="fa-regular fa-eye"></i> Open</button>
							<button type="button" class="btn-secondary" data-rv-action="download"><i class="fa-solid fa-download"></i> Download</button>
							<button type="button" class="btn-delete" data-rv-action="delete"><i class="fa-solid fa-trash"></i> Delete</button>
						</div>
					</article>
				`;
			}).join('');

			fileContainer.innerHTML = `${folderCards}${fileCards}`;
		};

		const buildQuery = () => {
			const params = new URLSearchParams();
			if (searchEl && searchEl.value.trim()) params.set('search', searchEl.value.trim());
			if (categoryEl && categoryEl.value && categoryEl.value !== 'All') params.set('category', categoryEl.value);
			if (yearFilterEl && yearFilterEl.value) params.set('year', yearFilterEl.value);
			if (dateFromEl && dateFromEl.value) params.set('dateFrom', dateFromEl.value);
			if (dateToEl && dateToEl.value) params.set('dateTo', dateToEl.value);
			params.set('folderId', currentFolderId || 'root');
			return params.toString();
		};

		const loadFolders = async () => {
			const parentFolderId = currentFolderId || 'root';
			try {
				const url = `${API_BASE}/api/record-vault/${currentSection}/folders?parentFolderId=${encodeURIComponent(parentFolderId)}`;
				const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
				if (!res.ok) throw new Error('Failed to load folders');
				const payload = await res.json();
				folders = Array.isArray(payload.folders) ? payload.folders : [];
			} catch (_e) {
				folders = [];
			}
		};

		const loadFiles = async () => {
			try {
				const query = buildQuery();
				const url = `${API_BASE}/api/record-vault/${currentSection}${query ? `?${query}` : ''}`;
				const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
				if (!res.ok) throw new Error('Failed to load files');
				const payload = await res.json();
				files = Array.isArray(payload.files) ? payload.files : [];
				if (currentSection === 'financialReports') {
					const periodKey = (f) => {
						const text = `${f.periodLabel || ''} ${f.fileName || ''}`;
						const y = Number.isFinite(Number(f.year)) && Number(f.year) > 0
							? Number(f.year)
							: parseInt((text.match(/(20\d{2})/) || [])[1], 10) || 0;
						const q = parseInt((text.match(/Q([1-4])/i) || [])[1], 10) || 5;
						return { y, q };
					};
					files.sort((a, b) => {
						const ka = periodKey(a), kb = periodKey(b);
						return ka.y - kb.y || ka.q - kb.q;
					});
				}
				renderFiles();
			} catch (_e) {
				files = [];
				renderFiles();
			}
		};

		const refreshVaultView = async () => {
			await loadFolders();
			await loadFiles();
			await loadYearOptions();
		};

		const closeUploadModal = () => {
			if (uploadModal) uploadModal.style.display = 'none';
			stagedFile = null;
			if (selectedFileEl) {
				selectedFileEl.style.display = 'none';
				selectedFileEl.textContent = '';
			}
			if (fileInput) fileInput.value = '';
			if (uploadCategoryEl) {
				const categories = categoriesBySection[currentSection] || ['Other'];
				const preferredDefault = categories.includes('Other') ? 'Other' : (categories[0] || '');
				if (preferredDefault) uploadCategoryEl.value = preferredDefault;
			}
			if (uploadFileNameEl) uploadFileNameEl.value = '';
			if (uploadAmountEl) uploadAmountEl.value = '';
			if (uploadDateEl) uploadDateEl.value = '';
			if (uploadNotesEl) uploadNotesEl.value = '';
		};

		const openUploadModal = () => {
			if (modalTitleEl) modalTitleEl.textContent = currentSection === 'companyDocuments' ? 'Upload Company Document' : 'Upload Receipt / Payment';
			if (receiptFieldsWrap) receiptFieldsWrap.style.display = currentSection === 'receipts' ? 'block' : 'none';
			updateUploadTargetLabel();
			if (uploadModal) uploadModal.style.display = 'flex';
		};

		const submitNewFolder = async () => {
			const name = String(newFolderNameEl && newFolderNameEl.value || '').trim();
			if (!name) {
				alert('Please enter a folder name.');
				return;
			}
			if (newFolderSubmitBtn) {
				newFolderSubmitBtn.disabled = true;
				newFolderSubmitBtn.textContent = 'Creating...';
			}
			try {
				const res = await fetch(`${API_BASE}/api/record-vault/${currentSection}/folders`, {
					method: 'POST',
					credentials: 'include',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ name, parentFolderId: currentFolderId || null }),
				});
				if (!res.ok) {
					const payload = await res.json().catch(() => ({}));
					throw new Error(String(payload.message || payload.error || 'Could not create folder.'));
				}
				closeNewFolderModal();
				await refreshVaultView();
			} catch (error) {
				alert(error && error.message ? error.message : 'Could not create folder.');
			} finally {
				if (newFolderSubmitBtn) {
					newFolderSubmitBtn.disabled = false;
					newFolderSubmitBtn.textContent = 'Create';
				}
			}
		};

		const renameFolder = async (folderId, currentName) => {
			const nextName = String(window.prompt('Rename folder:', currentName || '') || '').trim();
			if (!nextName || nextName === currentName) return;
			try {
				const res = await fetch(`${API_BASE}/api/record-vault/${currentSection}/folders/${encodeURIComponent(folderId)}`, {
					method: 'PATCH',
					credentials: 'include',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ name: nextName }),
				});
				if (!res.ok) {
					const payload = await res.json().catch(() => ({}));
					throw new Error(String(payload.message || payload.error || 'Could not rename folder.'));
				}
				await refreshVaultView();
			} catch (error) {
				alert(error && error.message ? error.message : 'Could not rename folder.');
			}
		};

		const deleteFolder = async (folderId) => {
			if (!window.confirm('Delete this folder? It must be empty first.')) return;
			try {
				const res = await fetch(`${API_BASE}/api/record-vault/${currentSection}/folders/${encodeURIComponent(folderId)}`, {
					method: 'DELETE',
					credentials: 'include',
				});
				if (!res.ok) {
					const payload = await res.json().catch(() => ({}));
					throw new Error(String(payload.message || payload.error || 'Could not delete folder.'));
				}
				await refreshVaultView();
			} catch (error) {
				alert(error && error.message ? error.message : 'Could not delete folder.');
			}
		};

		const stageFile = (file) => {
			if (!file) return;
			if (!isAllowedVaultFileType(file)) {
				alert('Allowed file types: documents (PDF, Word, Excel), videos, and all image types.');
				return;
			}
			if (Number(file.size || 0) > 15 * 1024 * 1024) {
				alert('File must be 15MB or smaller.');
				return;
			}
			stagedFile = file;
			if (uploadFileNameEl && !String(uploadFileNameEl.value || '').trim()) {
				const nameBase = String(file.name || '').replace(/\.[^/.]+$/, '').trim();
				const titleCase = String(nameBase || String(file.name || '').trim())
					.toLowerCase()
					.replace(/[_-]+/g, ' ')
					.replace(/\s+/g, ' ')
					.trim()
					.replace(/\b\w/g, (m) => m.toUpperCase());
				uploadFileNameEl.value = titleCase;
			}
			if (selectedFileEl) {
				selectedFileEl.style.display = 'block';
				selectedFileEl.textContent = `Selected: ${file.name} (${formatBytes(file.size)})`;
			}
		};

		const submitUpload = async () => {
			if (!stagedFile) {
				alert('Please select a file to upload.');
				return;
			}
			if (uploadSubmitBtn) {
				uploadSubmitBtn.disabled = true;
				uploadSubmitBtn.textContent = 'Uploading...';
			}
			try {
				const formData = new FormData();
				formData.append('file', stagedFile);
				if (uploadFileNameEl && String(uploadFileNameEl.value || '').trim()) {
					formData.append('fileName', String(uploadFileNameEl.value || '').trim());
				}
				formData.append('category', uploadCategoryEl ? uploadCategoryEl.value : 'Other');
				formData.append('folderId', currentFolderId || '');
				formData.append('uploadedBy', (window.__wwCurrentUser && window.__wwCurrentUser.name) || localStorage.getItem('ww_user_name') || 'Unknown');
				formData.append('__source_instance', getSyncSourceMeta().instanceId || '');
				if (currentSection === 'receipts') {
					const receiptDate = String(uploadDateEl ? uploadDateEl.value : '').trim();
					if (receiptDate && !validateIsoDateForLockedMonth(receiptDate, '', {
						fieldLabel: 'Receipt date',
						inputEl: uploadDateEl,
						mismatchSummary: `Entries in this view must use a ${monthLabel(resolveLockedEntryMonth(''))} date.`,
						notify: true,
					})) return;
					formData.append('amount', uploadAmountEl ? uploadAmountEl.value : '');
					formData.append('date', uploadDateEl ? uploadDateEl.value : '');
					formData.append('notes', uploadNotesEl ? uploadNotesEl.value : '');
				}
				const res = await fetch(`${API_BASE}/api/record-vault/${currentSection}/upload`, {
					method: 'POST',
					credentials: 'include',
					body: formData,
				});
				if (!res.ok) {
					let message = 'Upload failed.';
					try {
						const payload = await res.json();
						if (payload && payload.message) message = String(payload.message);
					} catch (_jsonErr) {
						message = `Upload failed (HTTP ${res.status}).`;
					}
					throw new Error(message);
				}
				closeUploadModal();
				await refreshVaultView();
			} catch (error) {
				alert(error && error.message ? error.message : 'Upload failed. Please try again.');
			} finally {
				if (uploadSubmitBtn) {
					uploadSubmitBtn.disabled = false;
					uploadSubmitBtn.textContent = 'Upload';
				}
			}
		};

		sectionTabs.forEach((tab) => {
			tab.addEventListener('click', () => {
				const nextSection = tab.getAttribute('data-rv-section') || 'companyDocuments';
				if (!categoriesBySection[nextSection]) return;
				currentSection = nextSection;
				currentFolderId = null;
				folderPath = [];
				sectionTabs.forEach((btn) => btn.classList.toggle('tab-active', btn === tab));
				populateCategories();
				renderBreadcrumb();
				refreshVaultView();
			});
		});

		if (searchEl) searchEl.addEventListener('input', () => loadFiles());
		if (categoryEl) categoryEl.addEventListener('change', () => loadFiles());
		if (yearFilterEl) yearFilterEl.addEventListener('change', () => loadFiles());
		if (dateFromEl) dateFromEl.addEventListener('change', () => loadFiles());
		if (dateToEl) dateToEl.addEventListener('change', () => loadFiles());
		if (viewGridBtn) viewGridBtn.addEventListener('click', () => setView('grid'));
		if (viewListBtn) viewListBtn.addEventListener('click', () => setView('list'));
		if (uploadOpenBtn) uploadOpenBtn.addEventListener('click', openUploadModal);
		if (uploadModalClose) uploadModalClose.addEventListener('click', closeUploadModal);
		if (uploadModalCancel) uploadModalCancel.addEventListener('click', closeUploadModal);
		if (uploadModal) {
			uploadModal.addEventListener('click', (event) => {
				if (event.target === uploadModal) closeUploadModal();
			});
		}
		if (uploadSubmitBtn) uploadSubmitBtn.addEventListener('click', submitUpload);
		if (newFolderOpenBtn) newFolderOpenBtn.addEventListener('click', openNewFolderModal);
		if (newFolderCloseBtn) newFolderCloseBtn.addEventListener('click', closeNewFolderModal);
		if (newFolderCancelBtn) newFolderCancelBtn.addEventListener('click', closeNewFolderModal);
		if (newFolderSubmitBtn) newFolderSubmitBtn.addEventListener('click', submitNewFolder);
		if (newFolderNameEl) {
			newFolderNameEl.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') {
					event.preventDefault();
					submitNewFolder();
				}
			});
		}
		if (newFolderModal) {
			newFolderModal.addEventListener('click', (event) => {
				if (event.target === newFolderModal) closeNewFolderModal();
			});
		}
		if (breadcrumbEl) {
			breadcrumbEl.addEventListener('click', async (event) => {
				const homeBtn = event.target.closest('[data-rv-breadcrumb-home]');
				if (homeBtn && !homeBtn.classList.contains('active')) {
					currentFolderId = null;
					folderPath = [];
					renderBreadcrumb();
					await refreshVaultView();
					return;
				}
				const indexBtn = event.target.closest('[data-rv-breadcrumb-index]');
				if (!indexBtn || indexBtn.classList.contains('active')) return;
				const index = Number(indexBtn.getAttribute('data-rv-breadcrumb-index'));
				if (!Number.isInteger(index) || index < 0 || index >= folderPath.length) return;
				folderPath = folderPath.slice(0, index + 1);
				currentFolderId = String(folderPath[index].folderId || '') || null;
				renderBreadcrumb();
				await refreshVaultView();
			});
		}
		if (viewerCloseBtn) viewerCloseBtn.addEventListener('click', closeViewerModal);
		// Extra reader controls: zoom buttons in the header.
		if (viewerModal) {
			const headRight = viewerModal.querySelector('.rv-viewer-head-right');
			if (headRight && !document.getElementById('rv-viewer-zoom-out')) {
				const zoom = document.createElement('span');
				zoom.className = 'rv-viewer-zoom';
				zoom.innerHTML = '<button type="button" id="rv-viewer-zoom-out" aria-label="Zoom out">&minus;</button><span id="rv-viewer-zoom-label">100%</span><button type="button" id="rv-viewer-zoom-in" aria-label="Zoom in">+</button>';
				headRight.insertBefore(zoom, headRight.firstChild);
				zoom.querySelector('#rv-viewer-zoom-out').addEventListener('click', () => setViewerZoom(viewerZoom - 0.25));
				zoom.querySelector('#rv-viewer-zoom-in').addEventListener('click', () => setViewerZoom(viewerZoom + 0.25));
				zoom.querySelector('#rv-viewer-zoom-label').addEventListener('click', () => setViewerZoom(1));
			}
			if (viewerCloseBtn) { viewerCloseBtn.innerHTML = '&times;<span class="rv-close-word"> Close</span>'; }
			document.addEventListener('keydown', (event) => {
				if (event.key === 'Escape' && viewerModal.style.display !== 'none') closeViewerModal();
			});
			window.addEventListener('resize', () => {
				if (!viewerPdfDoc || viewerModal.style.display === 'none') return;
				clearTimeout(viewerResizeTimer);
				viewerResizeTimer = setTimeout(() => {
					if (viewerBody && Math.abs(viewerBody.clientWidth - viewerLastWidth) > 24) renderViewerPdfPages(viewerRenderToken);
				}, 250);
			});
		}
		if (viewerModal) {
			viewerModal.addEventListener('click', (event) => {
				if (event.target === viewerModal) closeViewerModal();
			});
		}

		if (dropzone && fileInput) {
			dropzone.addEventListener('click', () => fileInput.click());
			dropzone.addEventListener('dragover', (event) => {
				event.preventDefault();
				dropzone.classList.add('is-over');
			});
			dropzone.addEventListener('dragleave', (event) => {
				event.preventDefault();
				dropzone.classList.remove('is-over');
			});
			dropzone.addEventListener('drop', (event) => {
				event.preventDefault();
				dropzone.classList.remove('is-over');
				const file = event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
				if (file) stageFile(file);
			});
			fileInput.addEventListener('change', () => {
				const file = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
				if (file) stageFile(file);
			});
		}

		fileContainer.addEventListener('click', async (event) => {
			const folderActionBtn = event.target.closest('[data-rv-folder-action]');
			if (folderActionBtn) {
				event.preventDefault();
				event.stopPropagation();
				const folderAction = String(folderActionBtn.getAttribute('data-rv-folder-action') || '');
				const folderId = String(folderActionBtn.getAttribute('data-rv-folder-id') || '').trim();
				if (!folderId) return;
				if (folderAction === 'rename') {
					await renameFolder(folderId, String(folderActionBtn.getAttribute('data-rv-folder-name') || '').trim());
					return;
				}
				if (folderAction === 'delete') {
					await deleteFolder(folderId);
					return;
				}
			}

			const folderCard = event.target.closest('[data-rv-folder-open]');
			if (folderCard) {
				const folderId = String(folderCard.getAttribute('data-rv-folder-open') || '').trim();
				if (!folderId) return;
				const folder = folders.find((row) => String(row.folderId || '') === folderId);
				if (!folder) return;
				folderPath.push({ folderId, name: String(folder.name || 'Folder') });
				currentFolderId = folderId;
				renderBreadcrumb();
				await refreshVaultView();
				return;
			}

			const btn = event.target.closest('[data-rv-action]');
			if (!btn) return;
			event.preventDefault();
			event.stopPropagation();
			const card = btn.closest('[data-rv-file-id]');
			if (!card) return;
			const fileId = String(card.getAttribute('data-rv-file-id') || '');
			if (!fileId) return;
			const file = files.find((row) => String(row.fileId || '') === fileId);
			const action = btn.getAttribute('data-rv-action');
			if (action === 'open') {
				await openViewerModal(file);
				return;
			}
			if (action === 'download') {
				await triggerFileDownload(file);
				return;
			}
			if (action === 'delete') {
				if (!window.confirm('Delete this file? This cannot be undone.')) return;
				try {
					const res = await fetch(`${API_BASE}/api/record-vault/${currentSection}/${encodeURIComponent(fileId)}`, {
						method: 'DELETE',
						credentials: 'include',
					});
					if (!res.ok) throw new Error('Delete failed');
					await refreshVaultView();
				} catch (_e) {
					alert('Could not delete this file.');
				}
			}
		});

		setView(currentView);
		populateCategories();
		renderBreadcrumb();
		refreshVaultView();
	}

function initProductionPage() {
	if (document.body.getAttribute('data-page') !== 'production') {
		return;
	}

	/* ---- BOM data (localStorage) ---- */
	const BOM_KEY = 'ww_bom_data';
	let billOfMaterials = {};
	try {
		const stored = JSON.parse(localStorage.getItem(BOM_KEY));
		if (stored && typeof stored === 'object' && !Array.isArray(stored)) billOfMaterials = stored;
	} catch (_) { /* ignore */ }
	function saveBom() { localStorage.setItem(BOM_KEY, JSON.stringify(billOfMaterials)); syncToServer(BOM_KEY, billOfMaterials); }
	/* ---- Production Batches (localStorage) ---- */
	const BATCH_KEY = 'ww_production_batches';
	let prodBatches = [];
	try {
		const stored = JSON.parse(localStorage.getItem(BATCH_KEY));
		if (Array.isArray(stored)) prodBatches = stored;
	} catch (_) { /* ignore */ }

	const toIsoDateOnly = (rawDate) => {
		const text = String(rawDate || '').trim();
		if (!text) return '';
		if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
		const ms = parseDateLikeToMs(text);
		if (!Number.isFinite(ms)) return '';
		const d = new Date(ms);
		d.setHours(0, 0, 0, 0);
		const y = d.getFullYear();
		const m = String(d.getMonth() + 1).padStart(2, '0');
		const day = String(d.getDate()).padStart(2, '0');
		return `${y}-${m}-${day}`;
	};

	function collectInventoryFinishedProductsHistory() {
		const rows = [];
		try {
			const merged = JSON.parse(localStorage.getItem('ww_finished_products') || '[]');
			if (Array.isArray(merged)) rows.push(...merged);
		} catch (_e) { /* ignore */ }

		for (let i = 0; i < localStorage.length; i += 1) {
			const key = localStorage.key(i);
			if (!/^ww_inventory_\d{4}-\d{2}$/.test(String(key || ''))) continue;
			try {
				const payload = JSON.parse(localStorage.getItem(key) || 'null');
				const products = Array.isArray(payload && payload.finishedProducts) ? payload.finishedProducts : [];
				rows.push(...products);
			} catch (_e) { /* ignore invalid month payload */ }
		}

		return rows;
	}

	function buildDerivedHistoricalBatches() {
		const finishedRows = collectInventoryFinishedProductsHistory();
		const dedup = new Map();
		for (const row of finishedRows) {
			if (!row || typeof row !== 'object') continue;
			const product = String(row.product || row.name || '').trim();
			const qty = Number(row.qty || row.quantity || 0) || 0;
			const date = toIsoDateOnly(row.date || row.addedDate || row.createdAt || row.updatedAt);
			if (!product || qty <= 0 || !date) continue;
			const unitCost = Number(row.unitCost || row.cost || 0) || 0;
			const key = `${date}|${product.toLowerCase()}`;
			const existing = dedup.get(key) || {
				id: `HIST-${date}-${product.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'batch'}`,
				product,
				qty: 0,
				date,
				shift: 'Historical',
				time: '00:00',
				cost: 0,
				sales: 0,
				status: 'completed',
				__derived: true,
				__sourceLabel: 'Inventory & Stock (Finished Products)',
			};
			existing.qty += qty;
			existing.cost += unitCost > 0 ? unitCost * qty : 0;
			dedup.set(key, existing);
		}
		return [...dedup.values()];
	}

	function getBatchesForProductionView() {
		const manualRows = (Array.isArray(prodBatches) ? prodBatches : []).map((row, idx) => ({
			...row,
			__derived: false,
			__manualIndex: idx,
		}));
		const manualSignatures = new Set(manualRows.map((row) => `${toIsoDateOnly(row.date)}|${String(row.product || '').trim().toLowerCase()}`));
		const inventoryDerivedRows = buildDerivedHistoricalBatches();
		const { accountingData } = loadProductionSourceData();
		const accountingDerivedRows = buildAccountingProductionRows(accountingData).map((row) => ({
			id: String(row.id || `ACCT-${row.date}-${String(row.product || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`),
			product: String(row.product || 'Production Input').trim(),
			qty: Number(row.qty || 0) || 0,
			date: toIsoDateOnly(row.date) || getTodayDateStr(),
			shift: 'Accounting',
			time: '00:00',
			cost: Number(row.cost || 0) || 0,
			sales: 0,
			status: String(row.status || 'captured').toLowerCase(),
			quality: row.quality || 'Needs Review',
			__derived: true,
			__sourceType: 'accounting',
			__sourceLabel: 'Accounting',
		}));
		const derivedRows = [...inventoryDerivedRows, ...accountingDerivedRows]
			.filter((row) => !manualSignatures.has(`${toIsoDateOnly(row.date)}|${String(row.product || '').trim().toLowerCase()}`));
		const merged = [...manualRows, ...derivedRows];
		return sortRowsChronologically(merged, ['date', 'createdAt', 'updatedAt']);
	}

	function getHistoricalBatchWindowLabel(rows) {
		const dated = (Array.isArray(rows) ? rows : [])
			.map((row) => toIsoDateOnly(row && row.date))
			.filter((text) => /^\d{4}-\d{2}-\d{2}$/.test(text))
			.sort();
		if (!dated.length) return 'No historical batch dates yet';
		return `${formatDateDisplay(dated[0])} to ${formatDateDisplay(dated[dated.length - 1])}`;
	}

	function promoteDerivedBatchToManual(derivedId) {
		const id = String(derivedId || '').trim();
		if (!id) return;
		const derived = getBatchesForProductionView().find((row) => row && row.__derived && String(row.id || '').trim() === id);
		if (!derived) {
			alert('Could not find this imported row.');
			return;
		}
		const signature = `${toIsoDateOnly(derived.date)}|${String(derived.product || '').trim().toLowerCase()}`;
		const exists = (Array.isArray(prodBatches) ? prodBatches : []).some((row) => `${toIsoDateOnly(row && row.date)}|${String(row && row.product || '').trim().toLowerCase()}` === signature);
		if (exists) {
			showDeleteToast('This historical row already exists as a production batch.');
			return;
		}
		prodBatches.push({
			id: nextBatchId(),
			product: String(derived.product || '').trim() || 'Historical Product',
			qty: Number(derived.qty || 0) || 0,
			date: toIsoDateOnly(derived.date) || getTodayDateStr(),
			shift: 'Historical',
			time: '00:00',
			cost: Number(derived.cost || 0) || 0,
			sales: Number(derived.sales || 0) || 0,
			status: 'completed',
		});
		saveBatches();
		showDeleteToast(`Imported ${derived.product} into editable production batches.`);
	}

	function saveBatches() {
		prodBatches = sortRowsChronologically(prodBatches, ['date', 'createdAt']);
		localStorage.setItem(BATCH_KEY, JSON.stringify(prodBatches));
		syncToServer(BATCH_KEY, prodBatches);
		/* Sync daily production log from batches (dashboard reads this) */
		const dailyLog = {};
		for (const b of prodBatches) {
			if (b.status !== 'completed') continue;
			const d = b.date || getTodayDateStr();
			dailyLog[d] = (dailyLog[d] || 0) + (Number(b.qty) || 0);
		}
		localStorage.setItem('ww_daily_production', JSON.stringify(dailyLog));
		syncToServer('ww_daily_production', dailyLog);
		/* Sync finished products from completed batches (inventory reads this) */
		const existing = (() => { try { return JSON.parse(localStorage.getItem('ww_finished_products') || '[]'); } catch(_) { return []; } })();
		const nonBatch = existing.filter((p) => !p._fromBatch);
		const fromBatch = prodBatches.filter((b) => b.status === 'completed').map((b, i) => ({
			id: 'BATCH-' + (i + 1),
			product: b.product,
			qty: b.qty,
			unitCost: b.qty > 0 ? +(b.cost / b.qty).toFixed(2) : 0,
			addedDate: b.date,
			_fromBatch: true,
		}));
		const mergedProducts = [...nonBatch, ...fromBatch];
		localStorage.setItem('ww_finished_products', JSON.stringify(mergedProducts));
		syncToServer('ww_finished_products', mergedProducts);
		/* Broadcast changes so other tabs (inventory, dashboard) refresh */
		try {
			const bc1 = new BroadcastChannel('ww_finished_products_sync');
			bc1.postMessage({ type: 'finished_products_updated' });
			bc1.close();
		} catch (_e) { /* fallback to storage event */ }
	}

	let batchCounter = prodBatches.length;
	function nextBatchId() {
		batchCounter++;
		return 'B-' + new Date().getFullYear() + '-' + String(batchCounter).padStart(3, '0');
	}

	/* Do NOT save during init — would overwrite server data with empty localStorage */
	// saveBatches();

	const todayStr = getTodayDateStr();

	function renderProductionPage() {
		const batchRowsForView = getBatchesForProductionView();
		/* Stats — auto-computed from batches + BOM */
		const todayBatches = batchRowsForView.filter((b) => b.date === todayStr);
		const totalBatches = batchRowsForView.length;
		const totalUnits = batchRowsForView.reduce((s, b) => s + (Number(b.qty) || 0), 0);
		const totalCost = batchRowsForView.reduce((s, b) => s + (Number(b.cost) || 0), 0);
		const totalSales = batchRowsForView.reduce((s, b) => s + (Number(b.sales) || 0), 0);
		const productCount = Object.keys(billOfMaterials).length;
		const historicalWindow = getHistoricalBatchWindowLabel(batchRowsForView);
		const stats = document.getElementById('prod-stats-row');
		if (stats) {
			stats.innerHTML = `
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-gears"></i></div><p class="s-label">Total Batches</p><p class="s-value">${totalBatches}</p><p class="s-meta">${todayBatches.length} today · ${productCount} product${productCount !== 1 ? 's' : ''}</p><p class="s-meta">History: ${escapeHtml(historicalWindow)}</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-industry"></i></div><p class="s-label">Total Output</p><p class="s-value">${formatNumber(totalUnits)}</p><p class="s-meta">${formatNumber(todayBatches.reduce((s, b) => s + b.qty, 0))} units today</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-coins"></i></div><p class="s-label">Total Cost</p><p class="s-value">${formatCurrency(totalCost)}</p><p class="s-meta">${totalBatches > 0 ? 'Avg ' + formatCurrency(totalCost / totalBatches) + '/batch' : 'No batches'}</p></div>
				<div class="stat-card"><div class="s-icon"><i class="fa-solid fa-chart-line"></i></div><p class="s-label">Profit / Loss</p><p class="s-value">${formatCurrency(totalSales - totalCost)}</p><p class="s-meta">Sales ${formatCurrency(totalSales)} · Cost ${formatCurrency(totalCost)}</p></div>
			`;
		}

		/* Batch table */
		const batchBody = document.getElementById('batches-tbody');
		if (batchBody) {
			const batchDraft = getBatchDraft();
			const batchDraftRow = batchDraft ? `<tr class="draft-row"><td>—</td><td>${escapeHtml(batchDraft.product || 'Unsaved batch')}</td><td>${escapeHtml(batchDraft.qty || '')}</td><td>${escapeHtml(batchDraft.date || '')}</td><td>${escapeHtml(batchDraft.shift || '')}</td><td>${escapeHtml(batchDraft.time || '')}</td><td>${escapeHtml(batchDraft.cost || '')}</td><td><span class="badge badge-orange">Draft</span></td><td><div class="row-actions"><button class="btn-edit prod-resume-draft-btn" title="Continue Draft"><i class="fa-solid fa-pen"></i></button><button class="btn-delete prod-clear-draft-btn" title="Discard Draft"><i class="fa-solid fa-trash"></i></button></div></td></tr>` : '';
			batchBody.innerHTML = batchDraftRow + (batchRowsForView.length === 0
				? '<tr><td colspan="9" style="text-align:center;color:#94a3b8;">No batches yet. Click "Add Batch" to start.</td></tr>'
				: batchRowsForView.map((b) => {
					const pillClass = b.status === 'completed' ? 'status-green' : b.status === 'in-progress' ? 'status-blue' : 'status-orange';
					const actions = b.__derived
						? (String(b.__sourceType || '') === 'accounting'
							? `<div class="row-actions"><a class="btn-secondary" href="accounting.html">View Entry</a></div>`
							: `<div class="row-actions"><button class="btn-secondary prod-promote-derived" data-prod-promote-derived="${escapeHtml(String(b.id || ''))}">Use As Batch</button></div>`)
						: `<div class="row-actions"><button class="btn-edit prod-edit-batch" data-idx="${Number(b.__manualIndex)}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete prod-delete-batch" data-idx="${Number(b.__manualIndex)}"><i class="fa-solid fa-trash"></i></button></div>`;
					const sourceBadge = b.__derived
						? (String(b.__sourceType || '') === 'accounting'
							? ' <span class="status-pill status-yellow" style="margin-left:6px;">From Accounting</span>'
							: ' <span class="status-pill status-blue" style="margin-left:6px;">From Inventory</span>')
						: '';
					return `<tr><td>${escapeHtml(b.id || '')}</td><td>${escapeHtml(b.product || '')}${sourceBadge}</td><td>${formatNumber(Number(b.qty || 0))}</td><td>${escapeHtml(b.date || '')}</td><td>${escapeHtml(b.shift || '')}</td><td>${escapeHtml(b.time || '')}</td><td>${formatCurrency(Number(b.cost || 0))}</td><td><span class="status-pill ${pillClass}">${escapeHtml(String(b.status || 'completed'))}</span></td><td>${actions}</td></tr>`;
				}).join(''));
		}

		/* Daily summary cards */
		const dailySummary = document.getElementById('batch-daily-summary');
		if (dailySummary) {
			/* Group by date */
			const byDate = {};
			batchRowsForView.forEach((b) => {
				if (!byDate[b.date]) byDate[b.date] = { count: 0, units: 0, cost: 0 };
				byDate[b.date].count++;
				byDate[b.date].units += b.qty;
				byDate[b.date].cost += b.cost;
			});
			const dates = Object.keys(byDate).sort().reverse().slice(0, 7);
			dailySummary.innerHTML = dates.length === 0
				? ''
				: '<h4 style="margin:0 0 8px;font-size:0.85rem;color:#64748b;text-transform:uppercase;">Batches Per Day (last 7 days)</h4>' +
				  dates.map((d) => {
					const day = byDate[d];
					return `<div class="cashbook-card" style="text-align:left;display:flex;justify-content:space-between;align-items:center;"><div><p class="cb-label" style="margin:0">${d}</p><p style="margin:2px 0 0;font-size:0.78rem;color:#64748b;">${formatNumber(day.units)} units · ${formatCurrency(day.cost)}</p></div><p class="cb-val" style="margin:0">${day.count} batch${day.count !== 1 ? 'es' : ''}</p></div>`;
				  }).join('');
		}

	}
	/* ---- Batch Add Modal ---- */
	const batchModal = document.getElementById('batch-add-modal');
	const batchForm = document.getElementById('batch-add-form');
	const batchFields = document.getElementById('batch-modal-fields');
	const batchModalClose = document.getElementById('batch-modal-close');
	const batchAddBtn = document.getElementById('batch-add-btn');

	let editBatchIdx = -1;

	/* ── Production batch draft helpers ── */
	const BATCH_DRAFT_KEY = 'ww_prod_batch_draft';
	const getBatchDraft = () => { try { return JSON.parse(localStorage.getItem(BATCH_DRAFT_KEY)); } catch (_e) { return null; } };
	const clearBatchDraft = () => { localStorage.removeItem(BATCH_DRAFT_KEY); };
	const saveBatchDraft = () => {
		if (!batchFields || editBatchIdx >= 0) return;
		const fd = new FormData(batchForm);
		const data = {};
		['product', 'qty', 'date', 'shift', 'time', 'cost', 'sales', 'status'].forEach((k) => { const v = fd.get(k); if (v !== null) data[k] = v; });
		localStorage.setItem(BATCH_DRAFT_KEY, JSON.stringify(data));
	};
	const restoreBatchDraft = (draft) => {
		if (!draft || !batchFields) return;
		['product', 'qty', 'date', 'time', 'cost', 'sales'].forEach((k) => {
			const el = batchFields.querySelector(`[name="${k}"]`);
			if (el && draft[k] !== undefined) el.value = draft[k];
		});
		['shift', 'status'].forEach((k) => {
			const el = batchFields.querySelector(`[name="${k}"]`);
			if (el && draft[k] !== undefined) el.value = draft[k];
		});
	};
	const bindBatchDraftListeners = () => {
		if (!batchFields) return;
		batchFields.querySelectorAll('input, select').forEach((el) => {
			el.addEventListener('input', saveBatchDraft, { passive: true });
		});
	};

	renderProductionPage();

	function openBatchModal(editIdx, resumeDraft = false) {
		if (!batchModal || !batchFields) return;
		editBatchIdx = typeof editIdx === 'number' ? editIdx : -1;
		const b = editBatchIdx >= 0 ? prodBatches[editBatchIdx] : null;
		batchFields.innerHTML = `
			<div class="inv-modal-field"><label>Product</label><input type="text" name="product" value="${b ? b.product : 'Mobile Water 500ml'}" required></div>
			<div class="inv-modal-field"><label>Quantity</label><input type="number" name="qty" min="1" value="${b ? b.qty : ''}" required></div>
			<div class="inv-modal-field"><label>Date</label><input type="date" name="date" value="${b ? b.date : todayStr}" required></div>
			<div class="inv-modal-field"><label>Shift</label><select name="shift"><option value="Morning"${b && b.shift === 'Morning' ? ' selected' : ''}>Morning</option><option value="Afternoon"${b && b.shift === 'Afternoon' ? ' selected' : ''}>Afternoon</option><option value="Night"${b && b.shift === 'Night' ? ' selected' : ''}>Night</option></select></div>
			<div class="inv-modal-field"><label>Start Time</label><input type="time" name="time" value="${b ? b.time : '06:00'}" required></div>
			<div class="inv-modal-field"><label>Cost (GH₵)</label><input type="number" name="cost" min="0" step="0.01" value="${b ? b.cost : ''}" required></div>
			<div class="inv-modal-field"><label>Sales Value (GH₵)</label><input type="number" name="sales" min="0" step="0.01" value="${b ? (b.sales || '') : ''}" placeholder="Revenue from this batch" required></div>
			<div class="inv-modal-field"><label>Status</label><select name="status"><option value="completed"${b && b.status === 'completed' ? ' selected' : ''}>Completed</option><option value="in-progress"${b && b.status === 'in-progress' ? ' selected' : ''}>In Progress</option><option value="planned"${b && b.status === 'planned' ? ' selected' : ''}>Planned</option></select></div>
		`;
		if (resumeDraft) restoreBatchDraft(getBatchDraft());
		batchModal.style.display = 'flex';
		bindBatchDraftListeners();
	}

	if (batchAddBtn) batchAddBtn.addEventListener('click', () => openBatchModal(undefined, false));
	const closeBatchModal = () => {
		const wasAdding = editBatchIdx < 0;
		if (wasAdding) saveBatchDraft();
		if (batchModal) batchModal.style.display = 'none';
		if (wasAdding) { renderProductionPage(); renderProfitabilityChart(); }
	};
	if (batchModalClose) batchModalClose.addEventListener('click', closeBatchModal);
	if (batchModal) batchModal.addEventListener('click', (e) => { if (e.target === batchModal) closeBatchModal(); });
	window.addEventListener('beforeunload', () => { if (editBatchIdx < 0 && batchModal && batchModal.style.display === 'flex') saveBatchDraft(); });

	if (batchForm) {
		batchForm.addEventListener('submit', (e) => {
			e.preventDefault();
			const fd = new FormData(batchForm);
			const product = (fd.get('product') || '').toString().trim();
			if (!product) return;
			const batchDate = (fd.get('date') || todayStr).toString();
			const batchDateInput = batchFields ? batchFields.querySelector('[name="date"]') : null;
			if (!validateIsoDateForLockedMonth(batchDate, '', {
				fieldLabel: 'Batch date',
				inputEl: batchDateInput,
				mismatchSummary: `Entries in this view must use a ${monthLabel(resolveLockedEntryMonth(''))} date.`,
				notify: true,
			})) return;
			const data = {
				product,
				qty: parseInt(fd.get('qty')) || 0,
				date: batchDate,
				shift: fd.get('shift') || 'Morning',
				time: fd.get('time') || '06:00',
				cost: parseFloat(fd.get('cost')) || 0,
				sales: parseFloat(fd.get('sales')) || 0,
				status: fd.get('status') || 'completed',
			};
			if (editBatchIdx >= 0 && prodBatches[editBatchIdx]) {
				Object.assign(prodBatches[editBatchIdx], data);
			} else {
				data.id = nextBatchId();
				prodBatches.push(data);
			}
			saveBatches();
			clearBatchDraft();
			batchModal.style.display = 'none';
			editBatchIdx = -1;
			renderProductionPage();
			renderProfitabilityChart();
		});
	}

	/* Production edit/delete click handlers */
	document.addEventListener('click', (event) => {
		const promoteDerivedBtn = event.target.closest('[data-prod-promote-derived]');
		if (promoteDerivedBtn) {
			event.preventDefault();
			event.stopPropagation();
			promoteDerivedBatchToManual(String(promoteDerivedBtn.getAttribute('data-prod-promote-derived') || ''));
			renderProductionPage();
			renderProfitabilityChart();
			return;
		}
		const importSuggestionBtn = event.target.closest('[data-prod-import-suggestion]');
		if (importSuggestionBtn) {
			event.preventDefault();
			event.stopPropagation();
			addExternalSuggestionToBom(Number(importSuggestionBtn.getAttribute('data-prod-import-suggestion')));
			return;
		}
		const resumeBtn = event.target.closest('.prod-resume-draft-btn');
		if (resumeBtn) { event.stopPropagation(); openBatchModal(undefined, true); return; }
		const clearBtn = event.target.closest('.prod-clear-draft-btn');
		if (clearBtn) {
			event.stopPropagation();
			clearBatchDraft();
			renderProductionPage();
			renderProfitabilityChart();
			return;
		}
		const editBtn = event.target.closest('.prod-edit-batch');
		if (editBtn) { openBatchModal(Number(editBtn.dataset.idx)); return; }
		const deleteBtn = event.target.closest('.prod-delete-batch');
		if (deleteBtn) {
			if (!window.confirm('Delete this batch? This cannot be undone.')) return;
			const batchIdx = Number(deleteBtn.dataset.idx);
			const removedBatch = prodBatches[batchIdx];
			if (removedBatch) moveAppDataDeleteToTrash('production', removedBatch, { kind: 'appDataArray', key: 'ww_production_batches' });
			prodBatches.splice(batchIdx, 1);
			saveBatches();
			renderProductionPage();
			renderProfitabilityChart();
			showDeleteToast(`Production batch ${removedBatch ? removedBatch.batchId || ('#' + (batchIdx + 1)) : ''} deleted.`);
			return;
		}
		const editComp = event.target.closest('.bom-edit-comp');
		if (editComp && selectedProduct && billOfMaterials[selectedProduct]) {
			const idx = Number(editComp.dataset.idx);
			const comp = billOfMaterials[selectedProduct].components[idx];
			if (!comp) return;
			openCompModal(idx);
			return;
		}
		const deleteComp = event.target.closest('.bom-delete-comp');
		if (deleteComp && selectedProduct && billOfMaterials[selectedProduct]) {
			if (!window.confirm('Delete this component?')) return;
			const compIdx = Number(deleteComp.dataset.idx);
			const removedComp = billOfMaterials[selectedProduct].components[compIdx];
			if (removedComp) {
				moveAppDataDeleteToTrash('production', removedComp, { kind: 'bomComponent', key: 'ww_bom_data', product: selectedProduct });
			}
			billOfMaterials[selectedProduct].components.splice(compIdx, 1);
			saveBom();
			renderBom(selectedProduct);
			showDeleteToast(`BOM component "${removedComp ? removedComp.material || removedComp.name || 'item' : 'item'}" removed.`);
			renderCostAnalysis();
		}
	});

	const selector = document.getElementById('bom-product-selector');
	const bomTitle = document.getElementById('bom-product-title');
	const bomBody = document.getElementById('bom-tbody');
	const bomSummary = document.getElementById('bom-cost-summary');
	const externalMaterialsList = document.getElementById('prod-external-materials-list');
	let selectedProduct = Object.keys(billOfMaterials)[0];
	let externalSuggestions = [];

	function loadProductionSourceData() {
		let rawMaterials = [];
		let purchaseOrders = [];
		let suppliers = [];
		let accountingData = { ledger: [] };
		try {
			rawMaterials = JSON.parse(localStorage.getItem('ww_raw_materials') || '[]');
			if (!Array.isArray(rawMaterials)) rawMaterials = [];
		} catch (_e) { rawMaterials = []; }
		try {
			const purchasePayload = JSON.parse(localStorage.getItem('ww_purchase_data_v2') || '{}');
			purchaseOrders = Array.isArray(purchasePayload && purchasePayload.purchaseOrders) ? purchasePayload.purchaseOrders : [];
			suppliers = Array.isArray(purchasePayload && purchasePayload.suppliers) ? purchasePayload.suppliers : [];
		} catch (_e) {
			purchaseOrders = [];
			suppliers = [];
		}
		try {
			const stored = JSON.parse(localStorage.getItem('ww_accounting_data_v2') || '{}');
			if (stored && typeof stored === 'object') {
				accountingData = {
					ledger: Array.isArray(stored.ledger) ? stored.ledger : [],
					cashbook: Array.isArray(stored.cashbook) ? stored.cashbook : [],
				};
			}
		} catch (_e) {
			accountingData = { ledger: [], cashbook: [] };
		}
		return { rawMaterials, purchaseOrders, suppliers, accountingData };
	}

	function parseMaterialTextToSuggestions(text, source, options = {}) {
		const preserveLabel = !!(options && options.preserveLabel);
		const chunks = String(text || '')
			.split(/[\n;]/)
			.flatMap((part) => String(part || '').split('.'))
			.flatMap((part) => String(part || '').split('+'))
			.flatMap((part) => String(part || '').split(','))
			.map((part) => String(part || '').trim())
			.filter(Boolean);
		const rows = [];
		for (const chunk of chunks) {
			const numberMatches = chunk.match(/\d+(?:\.\d+)?/g) || [];
			const startsWithNumber = /^\s*\d/.test(chunk);
			const endsWithNumber = /\d+(?:\.\d+)?\s*$/.test(chunk);
			let qty = 1;
			let cost = 0;
			if (numberMatches.length >= 2) {
				qty = Number(numberMatches[0]) || 1;
				cost = Number(numberMatches[numberMatches.length - 1]) || 0;
			} else if (numberMatches.length === 1) {
				if (startsWithNumber) qty = Number(numberMatches[0]) || 1;
				if (endsWithNumber && !startsWithNumber) cost = Number(numberMatches[0]) || 0;
			}
			const unitMatch = chunk.match(/\b(rolls?|kg|kgs|g|grams?|pcs?|pieces?|bags?|packs?|cartons?|boxes?|litres?|liters?|ml|l|tnt)\b/i);
			let unit = unitMatch ? String(unitMatch[1] || '').toLowerCase() : 'unit';
			if (unit === 'kgs') unit = 'kg';
			if (unit === 'grams') unit = 'g';
			if (unit === 'pieces') unit = 'pcs';
			if (unit.endsWith('s') && unit !== 'pcs') unit = unit.slice(0, -1);
			let name = preserveLabel ? chunk : chunk.replace(/\d+(?:\.\d+)?/g, ' ');
			if (!preserveLabel && unitMatch) {
				const escaped = String(unitMatch[1] || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				name = name.replace(new RegExp(`\\b${escaped}\\b`, 'ig'), ' ');
			}
			name = name.replace(/\s+/g, ' ').trim();
			if (!name) name = 'Material';
			rows.push({ name, qty: qty > 0 ? qty : 1, unit, cost: cost > 0 ? cost : 0, source, raw: chunk });
		}
		return rows;
	}

	function isAllowedAccountingProductionLabel(label) {
		const text = String(label || '').replace(/\s+/g, ' ').trim();
		if (!text) return false;
		const lower = text.toLowerCase();
		if (/\b(maintenance|maint|marketing|transport|admin|administration|utility|utilities|salary|salaries|wages)\b/.test(lower)) return false;
		if (lower === 'at') return false;
		if (!/[a-z]/i.test(text)) return false;
		if (!/\d/.test(text)) return false;
		return true;
	}

	function buildAccountingProductionRows(accountingData) {
		const rows = [];
		const ledger = Array.isArray(accountingData && accountingData.ledger) ? accountingData.ledger : [];
		const appendEntryRows = (entry) => {
			if (!entry || typeof entry !== 'object') return;
			const account = String(entry.account || '').trim().toLowerCase();
			if (account !== 'production') return;
			const description = String(entry.description || entry.desc || entry.narration || '').trim();
			const parsed = parseMaterialTextToSuggestions(description, 'Accounting Production Ledger', { preserveLabel: true });
			const usableParsed = parsed.filter((row) => isAllowedAccountingProductionLabel(row && (row.name || row.raw)));
			const netExpense = Math.max(0, (Number(entry.debit) || 0) - (Number(entry.credit) || 0));
			const date = toIsoDateOnly(entry.date) || getTodayDateStr();

			if (!usableParsed.length) {
				return;
			}

			const distributedCost = netExpense > 0 ? +(netExpense / usableParsed.length).toFixed(2) : 0;
			for (const row of usableParsed) {
				rows.push({
					id: String(entry.id || entry._id || `${date}-ledger`) + '-' + String(row.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
					date,
					product: String(row.name || 'Production Input'),
					qty: Number(row.qty || 0) || 0,
					cost: Number(row.cost || 0) > 0 ? Number(row.cost || 0) : distributedCost,
					status: 'captured',
					quality: Number(row.qty || 0) > 0 ? 'Verified' : 'Needs Review',
					__sourceType: 'accounting',
				});
			}
		};
		for (const entry of ledger) {
			appendEntryRows(entry);
		}
		return sortRowsChronologically(rows, ['date']);
	}

	function buildExternalMaterialSuggestions() {
		const { rawMaterials, purchaseOrders, suppliers, accountingData } = loadProductionSourceData();
		const rows = [];

		for (const mat of rawMaterials) {
			if (!mat || typeof mat !== 'object') continue;
			const name = String(mat.material || '').trim();
			if (!name) continue;
			rows.push({
				name,
				qty: Number(mat.quantity || 0) || 1,
				unit: 'unit',
				cost: 0,
				source: 'Inventory: Raw Materials',
				raw: `${formatNumber(Number(mat.quantity || 0))} ${name}`,
			});
		}

		for (const po of purchaseOrders) {
			if (!po || typeof po !== 'object') continue;
			const items = Array.isArray(po.items) ? po.items : [];
			for (const item of items) {
				if (!item || typeof item !== 'object') continue;
				const name = String(item.name || '').trim();
				if (!name) continue;
				rows.push({
					name,
					qty: Number(item.qty || 0) || 1,
					unit: 'unit',
					cost: Number(item.unitCost || 0) || 0,
					source: 'Purchase Orders',
					raw: `${formatNumber(Number(item.qty || 0))} ${name}`,
				});
			}
		}

		for (const supplier of suppliers) {
			if (!supplier || typeof supplier !== 'object') continue;
			const materialsText = String(supplier.materials || '').trim();
			if (!materialsText) continue;
			rows.push(...parseMaterialTextToSuggestions(materialsText, 'Supplier Materials'));
		}

		for (const row of buildAccountingProductionRows(accountingData)) {
			rows.push({
				name: row.product,
				qty: Number(row.qty || 0) || 1,
				unit: 'unit',
				cost: Number(row.cost || 0) || 0,
				source: 'Accounting Ledger',
				raw: row.product,
			});
		}

		const dedup = new Map();
		for (const row of rows) {
			const key = `${String(row.name || '').toLowerCase()}|${String(row.unit || 'unit').toLowerCase()}`;
			const existing = dedup.get(key);
			if (!existing) {
				dedup.set(key, { ...row });
				continue;
			}
			existing.qty += Number(row.qty || 0) || 0;
			if (!existing.cost && row.cost) existing.cost = row.cost;
			existing.source = `${existing.source}, ${row.source}`;
		}

		return [...dedup.values()]
			.filter((row) => String(row.name || '').trim())
			.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));
	}

	function getAccountingBomComponents() {
		const { accountingData } = loadProductionSourceData();
		const dedup = new Map();
		for (const row of buildAccountingProductionRows(accountingData)) {
			const name = String(row.product || '').trim();
			if (!name) continue;
			const unit = 'unit';
			const key = `${name.toLowerCase()}|${unit}`;
			const existing = dedup.get(key) || {
				name,
				qty: 0,
				unit,
				cost: 0,
				__fromAccounting: true,
			};
			existing.qty += Number(row.qty || 0) || 0;
			existing.cost += Number(row.cost || 0) || 0;
			dedup.set(key, existing);
		}
		return Array.from(dedup.values()).sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));
	}

	function renderExternalMaterialSuggestions() {
		if (!externalMaterialsList) return;
		externalSuggestions = buildExternalMaterialSuggestions();
		if (!externalSuggestions.length) {
			externalMaterialsList.innerHTML = '<p style="margin:0;color:#64748b;">No external production inputs detected yet. Add Inventory/Purchase records first.</p>';
			return;
		}
		externalMaterialsList.innerHTML = externalSuggestions.map((row, idx) => {
			const qty = Number(row.qty || 0) || 0;
			const unit = String(row.unit || 'unit');
			const costText = Number(row.cost || 0) > 0 ? formatCurrency(row.cost) : '—';
			return `
				<div style="display:grid;grid-template-columns:1fr auto;gap:10px;align-items:center;padding:10px 12px;border:1px solid #dbeafe;border-radius:10px;background:#f8fbff;margin-bottom:8px;">
					<div>
						<div style="font-weight:700;color:#0f172a;">${escapeHtml(row.name)}</div>
						<div style="font-size:0.82rem;color:#475569;">Qty: <strong>${escapeHtml(formatNumber(qty))}</strong> ${escapeHtml(unit)} · Cost hint: <strong>${escapeHtml(costText)}</strong></div>
						<div style="font-size:0.77rem;color:#64748b;">Source: ${escapeHtml(row.source)}</div>
						<div style="font-size:0.75rem;color:#94a3b8;">${escapeHtml(row.raw || '')}</div>
					</div>
					<button type="button" class="btn-secondary" data-prod-import-suggestion="${idx}">Add To BOM</button>
				</div>
			`;
		}).join('');
	}

	function addExternalSuggestionToBom(index) {
		if (!Number.isInteger(index) || index < 0 || index >= externalSuggestions.length) return;
		if (!selectedProduct || !billOfMaterials[selectedProduct]) {
			alert('Add or select a product first, then import detected materials.');
			openProductModal();
			return;
		}
		const row = externalSuggestions[index];
		const components = Array.isArray(billOfMaterials[selectedProduct].components) ? billOfMaterials[selectedProduct].components : [];
		const found = components.find((c) => String(c && c.name || '').toLowerCase() === String(row.name || '').toLowerCase());
		if (found) {
			found.qty = (Number(found.qty || 0) || 0) + (Number(row.qty || 0) || 0);
			if (!found.cost && row.cost) found.cost = Number(row.cost || 0) || 0;
			if (!found.unit) found.unit = row.unit || 'unit';
		} else {
			components.push({
				name: row.name,
				qty: Number(row.qty || 0) || 1,
				unit: row.unit || 'unit',
				cost: Number(row.cost || 0) || 0,
			});
		}
		billOfMaterials[selectedProduct].components = components;
		saveBom();
		renderBom(selectedProduct);
		renderCostAnalysis();
		renderExternalMaterialSuggestions();
		showDeleteToast(`Added "${row.name}" to ${selectedProduct} BOM.`);
	}

	function renderBom(productName) {
		selectedProduct = productName;
		const product = billOfMaterials[productName];
		if (!product) {
			if (bomTitle) bomTitle.textContent = 'Bill of Materials';
			if (bomBody) bomBody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">No products yet. Click "+ Add Product" on the left to start.</td></tr>';
			if (bomSummary) bomSummary.innerHTML = '';
			return;
		}
		const manualComponents = Array.isArray(product.components) ? product.components : [];
		const accountingComponents = getAccountingBomComponents();
		const useAccountingOnly = accountingComponents.length > 0;
		const visibleComponents = useAccountingOnly
			? accountingComponents
			: manualComponents.map((c, idx) => ({ ...c, __manualIdx: idx, __fromAccounting: false }));

		if (bomTitle) {
			bomTitle.textContent = `${productName} BOM`;
		}
		if (bomBody) {
			bomBody.innerHTML = visibleComponents.length === 0
				? '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">No components yet. Click "Add Component" below.</td></tr>'
				: visibleComponents.map((c) => {
					if (useAccountingOnly || c.__fromAccounting) {
						return `<tr><td>${escapeHtml(c.name)}</td><td>${formatNumber(c.qty)}</td><td>${escapeHtml(c.unit || 'unit')}</td><td>${formatCurrency(c.cost)}</td><td><span class="status-pill status-yellow">From Accounting</span></td></tr>`;
					}
					return `<tr><td>${escapeHtml(c.name)}</td><td>${formatNumber(c.qty)}</td><td>${escapeHtml(c.unit)}</td><td>${formatCurrency(c.cost)}</td><td><div class="row-actions"><button class="btn-edit bom-edit-comp" data-idx="${Number(c.__manualIdx)}"><i class="fa-solid fa-pen-to-square"></i></button><button class="btn-delete bom-delete-comp" data-idx="${Number(c.__manualIdx)}"><i class="fa-solid fa-trash"></i></button></div></td></tr>`;
				}).join('');
		}
		if (bomSummary) {
			const matTotal = visibleComponents.reduce((sum, c) => sum + (Number(c.cost) || 0), 0);
			const accountingMatTotal = useAccountingOnly
				? matTotal
				: accountingComponents.reduce((sum, c) => sum + (Number(c.cost) || 0), 0);
			const total = matTotal + product.labor + product.overhead;
			bomSummary.innerHTML = `
				<div class="detail-row"><span class="detail-key">Materials</span><span class="detail-val">${formatCurrency(matTotal)}</span></div>
				<div class="detail-row"><span class="detail-key">From Accounting (Production Account)</span><span class="detail-val">${formatCurrency(accountingMatTotal)}</span></div>
				<div class="detail-row"><span class="detail-key">Labor</span><span class="detail-val">${formatCurrency(product.labor)}</span></div>
				<div class="detail-row"><span class="detail-key">Overhead</span><span class="detail-val">${formatCurrency(product.overhead)}</span></div>
				<div class="line-total"><span>Total Production Cost</span><span>${formatCurrency(total)}</span></div>
			`;
		}

		if (selector) {
			selector.querySelectorAll('.product-btn').forEach((btn) => {
				btn.classList.toggle('btn-active', btn.getAttribute('data-product') === selectedProduct);
			});
		}
		renderExternalMaterialSuggestions();
	}

	function rebuildProductSelector() {
		const productNames = Object.keys(billOfMaterials);
		if (!selectedProduct || !billOfMaterials[selectedProduct]) selectedProduct = productNames[0];
		if (selector) {
			selector.innerHTML = productNames.map((name) => {
				return `<button type="button" class="product-btn ${name === selectedProduct ? 'btn-active' : ''}" data-product="${name}">${name}</button>`;
			}).join('') + '<button type="button" class="product-btn btn-add-product" id="bom-add-product-btn" style="border:2px dashed #94a3b8;color:#64748b;"><i class="fa-solid fa-plus"></i> Add Product</button>';
			selector.querySelectorAll('.product-btn:not(.btn-add-product)').forEach((btn) => {
				btn.addEventListener('click', () => {
					renderBom(btn.getAttribute('data-product'));
				});
			});
			const addBtn = document.getElementById('bom-add-product-btn');
			if (addBtn) addBtn.addEventListener('click', openProductModal);
		}
		if (selectedProduct) renderBom(selectedProduct);
	}

	/* ---- Add Product Modal ---- */
	const prodModal = document.getElementById('product-add-modal');
	const prodForm = document.getElementById('product-add-form');
	const prodFields = document.getElementById('product-modal-fields');
	const prodModalClose = document.getElementById('product-modal-close');

	function openProductModal() {
		if (!prodModal || !prodFields) return;
		prodFields.innerHTML = `
			<div class="inv-modal-field"><label>Product Name <span class="req">*</span></label><input type="text" name="name" placeholder="e.g. Mobile Water 1.5L" required></div>
			<p style="margin:6px 0 2px;font-size:0.78rem;font-weight:600;color:#64748b;text-transform:uppercase;">Components (comma-separated rows: name, qty, unit, cost)</p>
			<div class="inv-modal-field"><label>Component 1</label><input type="text" name="comp1" placeholder="Preforms, 5000, pcs, 1200"></div>
			<div class="inv-modal-field"><label>Component 2</label><input type="text" name="comp2" placeholder="Caps, 5200, pcs, 312"></div>
			<div class="inv-modal-field"><label>Component 3</label><input type="text" name="comp3" placeholder="Label Rolls, 18, rolls, 612"></div>
			<div class="inv-modal-field"><label>Component 4</label><input type="text" name="comp4" placeholder="Shrink Wrap, 40, kg, 320"></div>
			<div class="inv-modal-field"><label>Labor Cost (GH₵)</label><input type="number" name="labor" min="0" step="0.01" value="0" required></div>
			<div class="inv-modal-field"><label>Overhead Cost (GH₵)</label><input type="number" name="overhead" min="0" step="0.01" value="0" required></div>
		`;
		prodModal.style.display = 'flex';
	}

	if (prodModalClose) prodModalClose.addEventListener('click', () => { prodModal.style.display = 'none'; });
	if (prodModal) prodModal.addEventListener('click', (e) => { if (e.target === prodModal) prodModal.style.display = 'none'; });

	if (prodForm) {
		prodForm.addEventListener('submit', (e) => {
			e.preventDefault();
			const fd = new FormData(prodForm);
			const name = (fd.get('name') || '').toString().trim();
			if (!name) return;
			const components = [];
			for (let i = 1; i <= 4; i++) {
				const raw = (fd.get('comp' + i) || '').toString().trim();
				if (!raw) continue;
				const parts = raw.split(',').map((s) => s.trim());
				if (parts.length >= 4) {
					components.push({ name: parts[0], qty: parseFloat(parts[1]) || 0, unit: parts[2], cost: parseFloat(parts[3]) || 0 });
				}
			}
			billOfMaterials[name] = {
				components,
				labor: parseFloat(fd.get('labor')) || 0,
				overhead: parseFloat(fd.get('overhead')) || 0,
			};
			saveBom();
			prodModal.style.display = 'none';
			selectedProduct = name;
			rebuildProductSelector();
			renderCostAnalysis();
			renderProductionPage();
		});
	}

	rebuildProductSelector();
	renderExternalMaterialSuggestions();

	/* ---- Add Component to selected product ---- */
	const compModal = document.getElementById('bom-comp-modal');
	const compForm = document.getElementById('bom-comp-form');
	const compFields = document.getElementById('bom-comp-fields');
	const compModalClose = document.getElementById('bom-comp-modal-close');
	const compModalTitle = document.getElementById('bom-comp-modal-title');
	const compAddBtn = document.getElementById('bom-add-component-btn');

	let editCompIdx = -1;

	function openCompModal(editIdx) {
		if (!compModal || !compFields) return;
		if (!selectedProduct || !billOfMaterials[selectedProduct]) {
			alert('Add a product first before adding components.');
			openProductModal();
			return;
		}
		editCompIdx = typeof editIdx === 'number' ? editIdx : -1;
		const comp = editCompIdx >= 0 && billOfMaterials[selectedProduct] ? billOfMaterials[selectedProduct].components[editCompIdx] : null;
		if (compModalTitle) compModalTitle.textContent = (comp ? 'Edit' : 'Add') + ' Component — ' + selectedProduct;
		compFields.innerHTML = `
			<div class="inv-modal-field"><label>Component Name <span class="req">*</span></label><input type="text" name="name" value="${comp ? comp.name : ''}" placeholder="e.g. Preforms" required></div>
			<div class="inv-modal-field"><label>Quantity</label><input type="number" name="qty" min="0" value="${comp ? comp.qty : ''}" required></div>
			<div class="inv-modal-field"><label>Unit</label><input type="text" name="unit" value="${comp ? comp.unit : ''}" placeholder="pcs, kg, rolls…" required></div>
			<div class="inv-modal-field"><label>Cost (GH₵)</label><input type="number" name="cost" min="0" step="0.01" value="${comp ? comp.cost : ''}" required></div>
		`;
		compModal.style.display = 'flex';
	}

	if (compAddBtn) compAddBtn.addEventListener('click', () => openCompModal());
	if (compModalClose) compModalClose.addEventListener('click', () => { compModal.style.display = 'none'; });
	if (compModal) compModal.addEventListener('click', (e) => { if (e.target === compModal) compModal.style.display = 'none'; });

	if (compForm) {
		compForm.addEventListener('submit', (e) => {
			e.preventDefault();
			if (!selectedProduct || !billOfMaterials[selectedProduct]) return;
			const fd = new FormData(compForm);
			const name = (fd.get('name') || '').toString().trim();
			if (!name) return;
			const data = {
				name,
				qty: parseFloat(fd.get('qty')) || 0,
				unit: (fd.get('unit') || '').toString().trim(),
				cost: parseFloat(fd.get('cost')) || 0,
			};
			if (editCompIdx >= 0 && billOfMaterials[selectedProduct].components[editCompIdx]) {
				Object.assign(billOfMaterials[selectedProduct].components[editCompIdx], data);
			} else {
				billOfMaterials[selectedProduct].components.push(data);
			}
			saveBom();
			compModal.style.display = 'none';
			editCompIdx = -1;
			renderBom(selectedProduct);
			renderCostAnalysis();
			renderProductionPage();
		});
	}

	/* Cost Analysis — auto-computed from BOM data across all products */
	function renderCostAnalysis() {
		let totalMat = 0, totalLabor = 0, totalOverhead = 0;
		Object.values(billOfMaterials).forEach((p) => {
			totalMat += p.components.reduce((s, c) => s + c.cost, 0);
			totalLabor += p.labor || 0;
			totalOverhead += p.overhead || 0;
		});
		totalMat += getAccountingBomComponents().reduce((sum, c) => sum + (Number(c.cost) || 0), 0);
		const grand = totalMat + totalLabor + totalOverhead;
		const costData = grand > 0
			? [
				{ label: 'Raw Materials', value: Math.round((totalMat / grand) * 100), amount: totalMat, color: '#22c55e' },
				{ label: 'Labor', value: Math.round((totalLabor / grand) * 100), amount: totalLabor, color: '#3b82f6' },
				{ label: 'Overhead', value: Math.round((totalOverhead / grand) * 100), amount: totalOverhead, color: '#ef4444' },
			]
			: [
				{ label: 'Raw Materials', value: 0, amount: 0, color: '#22c55e' },
				{ label: 'Labor', value: 0, amount: 0, color: '#3b82f6' },
				{ label: 'Overhead', value: 0, amount: 0, color: '#ef4444' },
			];
		const cbEl = document.getElementById('cost-breakdown-bars');
		if (!cbEl) return;
		if (typeof Chart !== 'undefined' && grand > 0) {
			cbEl.innerHTML = '<canvas id="prod-cost-canvas" style="max-width:220px;max-height:220px;margin:0 auto;"></canvas>';
			const cbCtx = document.getElementById('prod-cost-canvas');
			if (window.__prodCostChart) window.__prodCostChart.destroy();
			window.__prodCostChart = new Chart(cbCtx, {
				type: 'doughnut',
				data: {
					labels: costData.map((c) => c.label),
					datasets: [{ data: costData.map((c) => c.value), backgroundColor: costData.map((c) => c.color), borderWidth: 2, borderColor: '#fff' }],
				},
				options: {
					responsive: true,
					maintainAspectRatio: true,
					plugins: {
						legend: { display: true, position: 'bottom', labels: { boxWidth: 12, padding: 8, font: { size: 11 } } },
						tooltip: { callbacks: { label: (ctx) => `${ctx.label}: ${ctx.parsed}% (${formatCurrency(costData[ctx.dataIndex].amount)})` } },
					},
				},
			});
		} else {
			renderProgressBars(cbEl, costData.map((c) => ({ label: c.label, value: c.value, color: c.color === '#22c55e' ? 'green' : c.color === '#3b82f6' ? 'blue' : 'red' })));
		}
	}
	renderCostAnalysis();

	/* Profitability by Batch — auto-computed from batch data */
	function renderProfitabilityChart() {
		const chartEl = document.getElementById('chart-profitability');
		if (!chartEl) return;
		const batchRowsForView = getBatchesForProductionView();
		if (batchRowsForView.length === 0) {
			chartEl.innerHTML = '<p style="text-align:center;color:#94a3b8;padding:20px 0;">No batches yet. Add batches to see profitability.</p>';
			return;
		}
		const rows = batchRowsForView.slice(-10).map((b) => ({
			label: b.id,
			revenue: b.sales || 0,
			cost: b.cost || 0,
		}));
		if (typeof Chart !== 'undefined') {
			chartEl.innerHTML = '<canvas id="prod-profit-canvas"></canvas>';
			const pfCtx = document.getElementById('prod-profit-canvas');
			if (window.__prodProfitChart) window.__prodProfitChart.destroy();
			window.__prodProfitChart = new Chart(pfCtx, {
				type: 'bar',
				data: {
					labels: rows.map((r) => r.label),
					datasets: [
						{ label: 'Sales', data: rows.map((r) => r.revenue), backgroundColor: 'rgba(22,163,74,0.7)', borderColor: '#16a34a', borderWidth: 1, borderRadius: 6 },
						{ label: 'Cost', data: rows.map((r) => r.cost), backgroundColor: 'rgba(245,158,11,0.7)', borderColor: '#f59e0b', borderWidth: 1, borderRadius: 6 },
					],
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					interaction: { mode: 'index', intersect: false },
					plugins: {
						legend: { display: true, position: 'top', labels: { boxWidth: 12, padding: 10, font: { size: 11 } } },
						tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${formatCurrency(ctx.parsed.y)}` } },
					},
					scales: { y: { beginAtZero: true, ticks: { callback: (v) => formatCurrency(v) } } },
				},
			});
		} else {
			renderDualBars(chartEl, rows.map((r) => ({ month: r.label, revenue: r.revenue, cost: r.cost })));
		}
	}
	renderProfitabilityChart();

	/* ── Cross-tab sync: refresh production when another tab changes batches ── */
	const reloadProductionData = () => {
		try {
			const stored = JSON.parse(localStorage.getItem(BATCH_KEY));
			if (Array.isArray(stored)) prodBatches = stored;
		} catch (_) { /* ignore */ }
		try {
			const stored = JSON.parse(localStorage.getItem(BOM_KEY));
			if (stored && typeof stored === 'object' && !Array.isArray(stored)) billOfMaterials = stored;
		} catch (_) { /* ignore */ }
		renderProductionPage();
		rebuildProductSelector();
		renderCostAnalysis();
		renderProfitabilityChart();
		renderExternalMaterialSuggestions();
	};

	const hydrateProductionSourcesFromServer = async () => {
		try {
			await Promise.all([
				loadFromServerForceFresh(BATCH_KEY),
				loadFromServerForceFresh(BOM_KEY),
				loadFromServerForceFresh('ww_finished_products'),
				loadFromServerForceFresh('ww_raw_materials'),
				loadFromServerForceFresh('ww_purchase_data_v2'),
				loadFromServerForceFresh('ww_accounting_data_v2'),
			]);
			reloadProductionData();
		} catch (_e) { /* keep local cache on failure */ }
	};
	hydrateProductionSourcesFromServer();
	window.addEventListener('focus', hydrateProductionSourcesFromServer);
	window.addEventListener('storage', (e) => {
		if ([BATCH_KEY, BOM_KEY, 'ww_finished_products', 'ww_daily_production', 'ww_raw_materials', 'ww_purchase_data_v2', 'ww_accounting_data_v2'].includes(e.key)
			|| /^ww_inventory_\d{4}-\d{2}$/.test(String(e && e.key || ''))) {
			reloadProductionData();
		}
	});
	try {
		new BroadcastChannel('ww_finished_products_sync').onmessage = reloadProductionData;
		new BroadcastChannel('ww_purchase_sync').onmessage = reloadProductionData;
		new BroadcastChannel('ww_raw_materials_sync').onmessage = reloadProductionData;
		new BroadcastChannel('ww_accounting_sync').onmessage = reloadProductionData;
	} catch (_e) { /* BroadcastChannel not supported */ }
	document.addEventListener('ww-refresh-page', reloadProductionData);
}

function initReportsPage() {
	if (document.body.getAttribute('data-page') !== 'reports') {
		return;
	}

	// ── Set up filter controls ──
	const filterMonth = document.getElementById('rep-filter-month');
	const filterYear = document.getElementById('rep-filter-year');

	if (filterMonth) {
		const now = new Date();
		filterMonth.value = String(now.getMonth() + 1).padStart(2, '0');
	}

	const refreshReportsYearOptions = () => {
		if (!filterYear) return;
		const previousYear = filterYear.value;
		const transactionYears = [];
		const nowYear = new Date().getFullYear();
		const salesMonths = recoverSalesMonthsFromStorage();
		const sd = getAllSalesData();
		sd.invoices.forEach((i) => { const d = new Date(i.date); if (!isNaN(d)) transactionYears.push(d.getFullYear()); });
		sd.salesOrders.forEach((o) => { const d = new Date(o.orderDate); if (!isNaN(d)) transactionYears.push(d.getFullYear()); });
		const ad = JSON.parse(localStorage.getItem('ww_accounting_data_v2') || '{"ledger":[]}');
		(Array.isArray(ad.ledger) ? ad.ledger : []).forEach((e) => { const d = new Date(e.date); if (!isNaN(d)) transactionYears.push(d.getFullYear()); });
		const bd = JSON.parse(localStorage.getItem('ww_production_batches') || '[]');
		bd.forEach((b) => { const d = new Date(b.date); if (!isNaN(d)) transactionYears.push(d.getFullYear()); });
		const pd = JSON.parse(localStorage.getItem('ww_purchase_data_v2') || '{"purchaseOrders":[]}');
		(pd.purchaseOrders || []).forEach((po) => { const d = new Date(po.date); if (!isNaN(d)) transactionYears.push(d.getFullYear()); });
		const years = window.WWSalesReporting
			? window.WWSalesReporting.buildAvailableReportYears(nowYear, salesMonths, transactionYears)
			: [...new Set([nowYear, ...transactionYears])].sort((a, b) => b - a);
		if (years.length === 0) years.push(new Date().getFullYear());
		filterYear.innerHTML = years.map((y) => `<option value="${y}">${y}</option>`).join('');
		const previousYearNumber = Number(previousYear);
		filterYear.value = String(years.includes(previousYearNumber)
			? previousYearNumber
			: (years.includes(nowYear) ? nowYear : years[0]));
	};
	refreshReportsYearOptions();

	renderReportsData();

	// ── Cross-tab sync: auto-refresh reports when data changes ──
	if (!window.__wwReportsStorageBound) {
		window.__wwReportsStorageBound = true;
		window.addEventListener('storage', (event) => {
			const watchKeys = ['ww_accounting_data_v2', 'ww_production_batches', 'ww_purchase_data_v2', 'ww_raw_materials', 'ww_equipment', 'ww_cost_centre_budgets'];
			if (watchKeys.includes(event.key) || (event.key && event.key.startsWith('ww_sales_'))) {
				refreshReportsYearOptions();
				renderReportsData();
			}
		});
		const channels = ['ww_sales_sync', 'ww_accounting_sync', 'ww_purchase_sync'];
		for (const ch of channels) {
			try {
				const bc = new BroadcastChannel(ch);
				bc.onmessage = () => {
					refreshReportsYearOptions();
					renderReportsData();
				};
			} catch (_e) { /* ignore */ }
		}
	}
	document.addEventListener('ww-refresh-page', () => {
		refreshReportsYearOptions();
		renderReportsData();
	});
}

window.exportLedgerFinancialReport = function (reportType) {
	const reports = window.__ledgerFinancialReports;
	if (!reports) {
		showToast('Ledger report data is not ready yet.', 'error');
		return;
	}
	const quoteCsv = (value) => {
		let text = String(value == null ? '' : value);
		const numericCell = /^-?\d+(?:\.\d+)?$/.test(text);
		if (!numericCell && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
		return `"${text.replace(/"/g, '""')}"`;
	};
	let rows;
	let fileName;
	if (reportType === 'trial-balance') {
		rows = [
			['Account', 'Type', 'Debit balance (GHS)', 'Credit balance (GHS)'],
			...reports.trialBalance.rows.map((row) => [row.account, row.type, row.debitBalance.toFixed(2), row.creditBalance.toFixed(2)]),
			['Total', '', reports.trialBalance.totalDebits.toFixed(2), reports.trialBalance.totalCredits.toFixed(2)],
		];
		fileName = `trial-balance-${reports.asOfDate}.csv`;
	} else if (reportType === 'financial-position') {
		rows = [
			['Section', 'Account', 'Amount (GHS)'],
			...reports.positionRows.map((row) => [row.section, row.account, row.amount.toFixed(2)]),
			['Difference (assets less liabilities and equity)', '', reports.position.difference.toFixed(2)],
		];
		fileName = `statement-of-financial-position-${reports.asOfDate}.csv`;
	} else if (reportType === 'profit-or-loss') {
		const statement = reports.ledgerProfitAndLoss;
		rows = [
			['Section', 'Account', 'Amount (GHS)'],
			...statement.revenue.map((row) => ['Revenue', row.account, row.amount.toFixed(2)]),
			['Total revenue', '', statement.totalRevenue.toFixed(2)],
			...statement.expenses.map((row) => ['Expenses', row.account, (-row.amount).toFixed(2)]),
			['Total expenses', '', (-statement.totalExpenses).toFixed(2)],
			['Net profit / (loss)', '', statement.netProfit.toFixed(2)],
		];
		fileName = `ledger-profit-or-loss-${reports.profitLossStartDate || 'all'}-${reports.asOfDate}.csv`;
	} else {
		showToast('Unknown ledger report type.', 'error');
		return;
	}
	const csv = rows.map((row) => row.map(quoteCsv).join(',')).join('\r\n');
	const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = fileName;
	document.body.appendChild(link);
	link.click();
	link.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

window.exportReports = function () {
	const main = document.querySelector('.ops-main');
	if (!main) {
		alert('Nothing to export on this page yet.');
		return;
	}

	const title = 'White Water Wells - Reports';
	const stamp = new Date().toLocaleString('en-GB');
	const mainClone = main.cloneNode(true);

	// Force all report tab panels to be included in export output.
	const exportTabLabels = new Map();
	mainClone.querySelectorAll('.tab-bar .tab-btn[data-tab]').forEach((btn) => {
		exportTabLabels.set(String(btn.getAttribute('data-tab') || ''), String(btn.textContent || '').trim());
	});
	mainClone.querySelectorAll('.tab-panel[id^="rep-tab-"]').forEach((panel) => {
		panel.classList.add('tab-active');
		const panelId = String(panel.id || '');
		const tabKey = panelId.replace('rep-tab-', '');
		if (!panel.querySelector('.rep-export-tab-title')) {
			const heading = document.createElement('h3');
			heading.className = 'rep-export-tab-title';
			heading.textContent = exportTabLabels.get(tabKey) || 'Report Section';
			panel.prepend(heading);
		}
	});

	// Preserve chart visuals by replacing canvases with embedded images.
	const sourceCanvases = main.querySelectorAll('canvas');
	const cloneCanvases = mainClone.querySelectorAll('canvas');
	for (let i = 0; i < Math.min(sourceCanvases.length, cloneCanvases.length); i += 1) {
		const sourceCanvas = sourceCanvases[i];
		const cloneCanvas = cloneCanvases[i];
		try {
			const src = sourceCanvas.toDataURL('image/png');
			const rect = sourceCanvas.getBoundingClientRect();
			const img = document.createElement('img');
			img.src = src;
			img.alt = 'Chart snapshot';
			img.style.width = `${Math.max(1, Math.round(rect.width))}px`;
			img.style.maxWidth = '100%';
			img.style.height = 'auto';
			img.style.display = 'block';
			cloneCanvas.replaceWith(img);
		} catch (_e) {
			// Keep cloned canvas if conversion fails.
		}
	}

	const exportBtnClone = mainClone.querySelector('#rep-export-btn');
	if (exportBtnClone) exportBtnClone.remove();

	const styleHref = `${window.location.origin}/src/script.css`;
	const exportHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <link rel="stylesheet" href="${styleHref}">
  <style>
    body { margin: 0; background: #fff; color: #0f172a; }
    .export-wrap { padding: 20px; }
    .export-head { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid #e2e8f0; margin-bottom: 12px; padding-bottom: 8px; }
    .export-head h1 { font-size: 1.1rem; margin: 0; }
    .export-head p { font-size: 0.85rem; color: #64748b; margin: 0; }
	    .ops-sidebar, .ops-topbar, .logout-link, .btn-edit, .btn-delete, .rep-budget-btn, .modal-backdrop, .tab-bar { display: none !important; }
	    .tab-panel { display: block !important; }
	    .tab-panel + .tab-panel { margin-top: 18px; padding-top: 12px; border-top: 1px solid #e2e8f0; }
	    .rep-export-tab-title { margin: 0 0 10px; font-size: 1rem; color: #0f172a; }
	    .panel, .stat-card, .kpi-card-v2, .data-table, .chart-wrap, .rep-performance-card { break-inside: avoid; page-break-inside: avoid; }
	    #rep-tab-financial, #rep-tab-financial .grid-two, #rep-tab-financial .grid-two > div, #rep-tab-financial table, #rep-tab-financial .pie-layout { break-inside: avoid; page-break-inside: avoid; }
	    #rep-tab-financial .grid-two { display: grid !important; grid-template-columns: 1fr 1fr; gap: 14px; }
	    #rep-tab-financial .grid-two > div > h3 { margin-top: 0; }
    .chart-wrap img { max-width: 100%; height: auto; }
	    @media print {
	      @page { size: A4 portrait; margin: 10mm; }
	      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
	      .export-wrap { padding: 0; }
	      #rep-tab-financial { break-before: avoid; page-break-before: avoid; }
	    }
  </style>
</head>
<body>
  <div class="export-wrap">
    <div class="export-head">
      <h1>${title}</h1>
      <p>Generated: ${stamp}</p>
    </div>
    ${mainClone.innerHTML}
  </div>
</body>
</html>`;

	/* Always trigger a download — works regardless of popup blocker */
	const blob = new Blob([exportHtml], { type: 'text/html;charset=utf-8' });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = `reports-export-${new Date().toISOString().slice(0, 10)}.html`;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	setTimeout(() => URL.revokeObjectURL(url), 1000);

	/* Also open a print preview if the browser allows it */
	try {
		const printWin = window.open('', '_blank', 'width=1100,height=900');
		if (printWin && printWin.document) {
			printWin.document.open();
			printWin.document.write(exportHtml);
			printWin.document.close();
			setTimeout(() => { try { printWin.focus(); printWin.print(); } catch (_e) { /* ignored */ } }, 350);
		}
	} catch (_e) { /* popup blocked — download already triggered above */ }
};

window.applyReportsFilter = function () {
	const filterType = document.getElementById('rep-filter-type');
	const filterMonth = document.getElementById('rep-filter-month');
	const filterYear = document.getElementById('rep-filter-year');
	const monthLabel = document.getElementById('rep-filter-month-label');
	const yearLabel = document.getElementById('rep-filter-year-label');
	if (filterMonth) filterMonth.style.display = filterType && filterType.value === 'month' ? '' : 'none';
	if (monthLabel) monthLabel.style.display = filterType && filterType.value === 'month' ? '' : 'none';
	if (filterYear) filterYear.style.display = filterType && (filterType.value === 'year' || filterType.value === 'month') ? '' : 'none';
	if (yearLabel) yearLabel.style.display = filterType && (filterType.value === 'year' || filterType.value === 'month') ? '' : 'none';
	renderReportsData();
};

function renderReportsData() {
	const inventoryDistributionView = window.__repInventoryDistributionView === 'share' ? 'share' : 'count';
	const inventoryToggle = document.getElementById('rep-inv-distribution-toggle');
	if (inventoryToggle && !inventoryToggle.__bound) {
		inventoryToggle.__bound = true;
		inventoryToggle.addEventListener('click', (event) => {
			const btn = event.target.closest('.rep-view-btn');
			if (!btn) return;
			const nextView = String(btn.getAttribute('data-view') || '').trim();
			if (nextView !== 'count' && nextView !== 'share') return;
			window.__repInventoryDistributionView = nextView;
			renderReportsData();
		});
	}
	if (inventoryToggle) {
		inventoryToggle.querySelectorAll('.rep-view-btn').forEach((btn) => {
			btn.classList.toggle('is-active', String(btn.getAttribute('data-view') || '').trim() === inventoryDistributionView);
		});
	}

	// ── Determine date range from filter ──
	const filterType = (document.getElementById('rep-filter-type') || {}).value || 'all';
	let filterStart = null;
	let filterEnd = null;
	let filterLabel = 'All Time';

	const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

	if (filterType === 'month') {
		const monthValue = Number((document.getElementById('rep-filter-month') || {}).value);
		const yearValue = Number((document.getElementById('rep-filter-year') || {}).value);
		if (yearValue && monthValue >= 1 && monthValue <= 12) {
			const y = yearValue;
			const m = monthValue;
			filterStart = new Date(y, m - 1, 1);
			filterEnd = new Date(y, m, 0, 23, 59, 59, 999);
			filterLabel = `${monthNames[m - 1]} ${y}`;
		}
	} else if (filterType === 'year') {
		const val = Number((document.getElementById('rep-filter-year') || {}).value);
		if (val) {
			filterStart = new Date(val, 0, 1);
			filterEnd = new Date(val, 11, 31, 23, 59, 59, 999);
			filterLabel = String(val);
		}
	}

	function inRange(dateStr) {
		if (!filterStart) return true;
		const d = new Date(dateStr);
		if (isNaN(d)) return false;
		return d >= filterStart && d <= filterEnd;
	}

	// ── Pull real data from localStorage ──
	const salesData = getAllSalesData();
	const accData = JSON.parse(localStorage.getItem('ww_accounting_data_v2') || '{"ledger":[],"cashbook":[],"summary":[],"currencies":[]}');
	const allBatches = JSON.parse(localStorage.getItem('ww_production_batches') || '[]');
	const purchaseData = JSON.parse(localStorage.getItem('ww_purchase_data_v2') || '{"purchaseOrders":[],"suppliers":[]}');
	const rawMaterials = JSON.parse(localStorage.getItem('ww_raw_materials') || '[]');
	const equipment = JSON.parse(localStorage.getItem('ww_equipment') || '[]');
	const finishedProducts = JSON.parse(localStorage.getItem('ww_finished_products') || '[]');

	const salesMonthsForReports = recoverSalesMonthsFromStorage();
	const invoiceBucketMonthById = new Map();
	salesMonthsForReports.forEach((month) => {
		const payload = getSalesMonthPayload(month);
		(Array.isArray(payload && payload.invoices) ? payload.invoices : []).forEach((invoice) => {
			const id = String(invoice && invoice.id || '').trim();
			if (id && !invoiceBucketMonthById.has(id)) invoiceBucketMonthById.set(id, month);
		});
	});
	const reportInvoiceMonth = (invoice) => {
		if (window.WWSalesReporting && typeof window.WWSalesReporting.resolveInvoiceMonth === 'function') {
			return window.WWSalesReporting.resolveInvoiceMonth(invoice, invoiceBucketMonthById.get(String(invoice && invoice.id || '').trim()));
		}
		const date = String(invoice && (invoice.date || invoice.orderDate) || '');
		return /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 7) : '';
	};

	// Filter by date range
	const invoices = salesData.invoices.filter((invoice) => {
		if (!filterStart) return true;
		const month = reportInvoiceMonth(invoice);
		if (month) {
			const startMonth = `${filterStart.getFullYear()}-${String(filterStart.getMonth() + 1).padStart(2, '0')}`;
			const endMonth = `${filterEnd.getFullYear()}-${String(filterEnd.getMonth() + 1).padStart(2, '0')}`;
			return month >= startMonth && month <= endMonth;
		}
		return inRange(invoice.date);
	});
	const orders = salesData.salesOrders.filter((o) => inRange(o.orderDate));
	const ledger = accData.ledger.filter((e) => inRange(e.date));
	const cashbook = accData.cashbook.filter((e) => inRange(e.date));
	const batches = allBatches.filter((b) => inRange(b.date));
	const purchaseOrders = (purchaseData.purchaseOrders || []).filter((po) => inRange(po.date));
	const productionSource = buildProductionRowsFromInventoryAndAccounting({ filterStart, filterEnd, accountingData: accData });
	const productionRows = Array.isArray(productionSource.rows) && productionSource.rows.length
		? productionSource.rows
		: batches.map((b) => ({
			dateMs: parseDateToStartOfDayMs(b.date || b.addedDate),
			qty: Number(b.qty || 0) || 0,
			cost: Number(b.cost || 0) || 0,
		})).filter((row) => Number.isFinite(row.dateMs) && row.qty > 0);

	const filteredInvoiceCount = invoices.length;

	// ── Sales Trends: aggregate invoices by month (revenue + bags + promo, paid only) ──
	const salesByMonth = {};
	for (const month of recoverSalesMonthsFromStorage()) {
		if (!/^\d{4}-\d{2}$/.test(month)) continue;
		if (!inRange(`${month}-01`)) continue;
		salesByMonth[month] = salesByMonth[month] || { sales: 0, units: 0, promo: 0 };
	}
	for (const inv of invoices) {
		if (inv.status !== 'paid') continue;
		const key = reportInvoiceMonth(inv);
		if (!/^\d{4}-\d{2}$/.test(key)) continue;
		if (!salesByMonth[key]) salesByMonth[key] = { sales: 0, units: 0, promo: 0 };
		salesByMonth[key].sales += Number(inv.amount) || 0;
		salesByMonth[key].units += Number(inv.items && inv.items[0] ? inv.items[0].qty : 0) || 0;
		salesByMonth[key].promo += Number(inv.promo) || 0;
	}
	const salesTrends = Object.keys(salesByMonth).sort().slice(-12).map((key) => {
		const monthIdx = parseInt(key.split('-')[1], 10) - 1;
		return { month: monthNames[monthIdx], sales: salesByMonth[key].sales, units: salesByMonth[key].units, promo: salesByMonth[key].promo };
	});

	// ── P&L from filtered sales + accounting + production + purchase data ──
	const salesRevenue = invoices.filter((inv) => inv.status === 'paid').reduce((s, inv) => s + (Number(inv.amount) || 0), 0);
	const promoExpense = invoices.filter((inv) => inv.status === 'paid').reduce((s, inv) => {
		const rate = Number(inv.rate || (inv.items && inv.items[0] ? inv.items[0].unitPrice : 0) || 0);
		return s + (Number(inv.promo || 0) * rate);
	}, 0);
	const ledgerRevenue = ledger.filter((e) => e.type === 'revenue').reduce((s, e) => s + ((Number(e.credit) || 0) - (Number(e.debit) || 0)), 0);
	const filteredSummaryRevenue = salesRevenue + ledgerRevenue;
	const filteredSummaryExpenses = ledger.filter((e) => e.type === 'expense').reduce((s, e) => s + ((Number(e.debit) || 0) - (Number(e.credit) || 0)), 0);
	const batchDerivedCogs = batches.reduce((s, b) => s + (Number(b.cost) || 0), 0);
	const cogs = Number(productionSource.accountingProductionCost || 0) > 0
		? Number(productionSource.accountingProductionCost || 0)
		: batchDerivedCogs;
	const purchaseSpend = purchaseOrders.reduce((s, po) => {
		const amt = (po.items && po.items.length) ? po.items.reduce((t, i) => t + ((Number(i.qty) || 0) * (Number(i.unitCost) || 0)), 0) : (Number(po.amount) || 0);
		return s + amt;
	}, 0);
	const netProfit = filteredSummaryRevenue - cogs - filteredSummaryExpenses - purchaseSpend - promoExpense;
	const profitLoss = [
		{ item: 'Sales Revenue', amount: salesRevenue },
		{ item: 'Other Revenue', amount: ledgerRevenue },
		{ item: 'Cost of Goods Sold', amount: cogs ? -cogs : 0 },
		{ item: 'Purchase Orders', amount: purchaseSpend ? -purchaseSpend : 0 },
		{ item: 'Operating Expenses', amount: filteredSummaryExpenses ? -filteredSummaryExpenses : 0 },
		{ item: 'Promotional Expense', amount: promoExpense ? -promoExpense : 0 },
		{ item: 'Net Profit', amount: netProfit },
	];

	// ── Cost Centre Performance from filtered ledger ──
	const centreBuckets = { Production: 0, Transport: 0, Maintenance: 0, Utilities: 0, Administration: 0, Salaries: 0, Marketing: 0 };
	for (const entry of ledger) {
		if (entry.type !== 'expense') continue;
		const acc = (entry.account || '').toLowerCase();
		if (acc.includes('production') || acc.includes('manufactur') || acc.includes('factory')) {
			centreBuckets.Production += (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
		} else if (acc.includes('transport') || acc.includes('logistics') || acc.includes('delivery') || acc.includes('shipping')) {
			centreBuckets.Transport += (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
		} else if (acc.includes('maintenance')) {
			centreBuckets.Maintenance += (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
		} else if (acc.includes('utilities') || acc.includes('electric')) {
			centreBuckets.Utilities += (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
		} else if (acc.includes('salar') || acc.includes('wage')) {
			centreBuckets.Salaries += (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
		} else if (acc.includes('marketing') || acc.includes('advertis')) {
			centreBuckets.Marketing += (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
		} else {
			centreBuckets.Administration += (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
		}
	}
	const costCentrePerformance = Object.entries(centreBuckets)
		.filter(([, actual]) => actual !== 0)
		.map(([centre, actual]) => ({ centre, budget: 0, actual }));

	// ── Inventory Distribution (not date-filtered — shows current snapshot) ──
	const rawCount = rawMaterials.length;
	const equipCount = equipment.length;
	const finCount = finishedProducts.length;
	const invTotal = rawCount + equipCount + finCount;
	const inventoryReport = invTotal > 0 ? [
		{ label: 'Raw Materials', count: rawCount, share: (rawCount / invTotal) * 100, color: '#3b82f6' },
		{ label: 'Equipment', count: equipCount, share: (equipCount / invTotal) * 100, color: '#f59e0b' },
		{ label: 'Finished Goods', count: finCount, share: (finCount / invTotal) * 100, color: '#22c55e' },
	].filter((seg) => seg.count > 0) : [];
	const sortedInventoryReport = [...inventoryReport].sort((a, b) => {
		const aMetric = inventoryDistributionView === 'share' ? Number(a.share || 0) : Number(a.count || 0);
		const bMetric = inventoryDistributionView === 'share' ? Number(b.share || 0) : Number(b.count || 0);
		if (bMetric !== aMetric) return bMetric - aMetric;
		return String(a.label || '').localeCompare(String(b.label || ''));
	});

	// ── Daily Shift Sales from filtered batches ──
	const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	const shiftBuckets = {};
	for (const b of productionRows) {
		const d = new Date(b.dateMs);
		if (isNaN(d)) continue;
		const dayKey = d.toISOString().slice(0, 10);
		if (!shiftBuckets[dayKey]) shiftBuckets[dayKey] = { morning: 0, afternoon: 0, night: 0 };
		const val = Number(b.qty || 0) || 0;
		shiftBuckets[dayKey].morning += val;
	}
	const dailyShiftSales = Object.keys(shiftBuckets).sort().slice(-7).map((dayKey) => {
		const d = new Date(dayKey);
		return { day: dayLabels[d.getDay()], ...shiftBuckets[dayKey] };
	});

	const weeklyOpsFiltered = computeWeeklyOpsAveragesFromRows(invoices, productionRows, { recentWeeks: 8, paidOnly: true });
	const weeklyOpsFallback = (!weeklyOpsFiltered.weeks && filterType !== 'all')
		? computeWeeklyOpsAveragesFromRows(salesData.invoices, productionRows, { recentWeeks: 8, paidOnly: true })
		: weeklyOpsFiltered;
	const weeklyOps = weeklyOpsFallback;
	const weeklyOpsScope = weeklyOpsFiltered.weeks > 0 ? filterLabel : 'All Time';
	const weeklyOpsCardHtml = `
		<div class="stat-card rep-weekly-ops-card">
			<div class="s-icon"><i class="fa-solid fa-calendar-week"></i></div>
			<p class="s-label">Weekly Avg (${weeklyOpsScope})</p>
			<p class="s-value">${formatNumber(Math.round(weeklyOps.avgProduced || 0))}</p>
			<p class="s-meta">Produced bags / week</p>
			<p class="s-meta split-meta">
				<span>Sold: <strong>${formatNumber(Math.round(weeklyOps.avgSold || 0))}</strong> bags</span>
				<span>Profit: <strong>${formatCurrency(weeklyOps.avgProfit || 0)}</strong> / week</span>
				<span>Sell-through: <strong>${(weeklyOps.sellThroughPct || 0).toFixed(1)}%</strong></span>
			</p>
		</div>
	`;

	// ── Production Performance Over Time (Daily/Monthly toggle + pan/zoom timeline) ──
	const perfHost = document.getElementById('chart-production-performance');
	const perfRangeWrap = document.getElementById('rep-performance-ranges');
	const perfViewWrap = document.getElementById('rep-performance-views');
	if (perfHost) {
		const DAY_MS = 24 * 60 * 60 * 1000;
		const fmtLong = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
		const fmtMonth = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric' });

		const parseDateStartMs = (raw) => {
			const text = String(raw || '').trim();
			if (!text) return null;
			// Accept both date-only values (YYYY-MM-DD) and full datetime strings.
			const date = /^\d{4}-\d{2}-\d{2}$/.test(text)
				? new Date(text + 'T00:00:00')
				: new Date(text);
			if (Number.isNaN(date.getTime())) return null;
			date.setHours(0, 0, 0, 0);
			return date.getTime();
		};

		const monthStartMs = (ms) => {
			const d = new Date(ms);
			d.setHours(0, 0, 0, 0);
			d.setDate(1);
			return d.getTime();
		};

		const monthAverageOutput = (monthRows) => {
			if (!Array.isArray(monthRows) || !monthRows.length) return 0;
			const total = monthRows.reduce((sum, row) => sum + Number(row.output || 0), 0);
			return total / monthRows.length;
		};

		const zoneForOutput = (output) => getProductionZoneInfo(output);

		const addMonthsStartMs = (ms, count) => {
			const d = new Date(ms);
			d.setHours(0, 0, 0, 0);
			d.setDate(1);
			d.setMonth(d.getMonth() + count);
			return d.getTime();
		};

		const allInvoiceRows = Array.isArray(getAllSalesData().invoices) ? getAllSalesData().invoices : [];
		const fallbackOutputRows = productionRows.length
			? productionRows.map((row) => ({ date: new Date(row.dateMs).toISOString().slice(0, 10), qty: Number(row.qty || 0) || 0 }))
			: batches.map((row) => ({ date: row && row.date, qty: Number(row && row.qty) || 0 }));
		const outputStartMs = [...allInvoiceRows.map((row) => row && row.date), ...fallbackOutputRows.map((row) => row && row.date)]
			.map((row) => parseDateStartMs(row))
			.filter((ms) => Number.isFinite(ms))
			.sort((a, b) => a - b)[0];

		if (!Number.isFinite(outputStartMs)) {
			perfHost.innerHTML = '<p style="color:#64748b;text-align:center;padding:48px 0">No output history found yet.</p>';
		} else if (typeof Chart === 'undefined') {
			perfHost.innerHTML = '<p style="color:#64748b;text-align:center;padding:48px 0">Chart library unavailable.</p>';
		} else {
			const dailyByDate = new Map();
			const ensureDay = (ms) => {
				if (!dailyByDate.has(ms)) dailyByDate.set(ms, { output: 0, dispatches: 0, revenue: 0 });
				return dailyByDate.get(ms);
			};

			const invoiceDateMs = (inv, fallbackMonthKey) => {
				const explicit = parseDateStartMs(inv && inv.date);
				if (Number.isFinite(explicit)) return explicit;
				if (/^\d{4}-\d{2}$/.test(String(fallbackMonthKey || ''))) {
					return parseDateStartMs(`${fallbackMonthKey}-01`);
				}
				return null;
			};

			// Build a deduped invoice set from both merged sales data and per-month AppData buckets
			// so records with missing explicit dates still contribute using their month bucket.
			const perfInvoicesById = new Map();
			for (const inv of getAllSalesData().invoices) {
				if (!inv || !inv.id) continue;
				const idKey = String(inv.id);
				const monthKey = /^\d{4}-\d{2}$/.test(String(inv.month || '')) ? String(inv.month) : null;
				const dateMs = invoiceDateMs(inv, monthKey);
				if (!Number.isFinite(dateMs)) continue;
				perfInvoicesById.set(idKey, { inv, monthKey, dateMs });
			}
			for (const monthKey of recoverSalesMonthsFromStorage()) {
				if (!/^\d{4}-\d{2}$/.test(String(monthKey || ''))) continue;
				const payload = getSalesMonthPayload(monthKey);
				const monthInvoices = Array.isArray(payload && payload.invoices) ? payload.invoices : [];
				for (const inv of monthInvoices) {
					if (!inv || !inv.id) continue;
					const idKey = String(inv.id);
					const dateMs = invoiceDateMs(inv, monthKey);
					if (!Number.isFinite(dateMs)) continue;
					const existing = perfInvoicesById.get(idKey);
					const existingHasExplicitDate = existing && Number.isFinite(parseDateStartMs(existing.inv && existing.inv.date));
					const incomingHasExplicitDate = Number.isFinite(parseDateStartMs(inv && inv.date));
					if (!existing || (!existingHasExplicitDate && incomingHasExplicitDate)) {
						perfInvoicesById.set(idKey, { inv, monthKey, dateMs });
					}
				}
			}

			for (const { inv, dateMs } of perfInvoicesById.values()) {
				const row = ensureDay(dateMs);
				row.output += getInvoiceOutputBags(inv);
				row.dispatches += 1;
				if (String(inv && inv.status || '').toLowerCase() === 'paid') {
					row.revenue += Number(inv && inv.amount || 0) || 0;
				}
			}

			for (const prod of fallbackOutputRows) {
				const dateMs = parseDateStartMs(prod && prod.date);
				if (!Number.isFinite(dateMs)) continue;
				const row = ensureDay(dateMs);
				if (row.output <= 0) row.output += Number(prod && prod.qty || 0) || 0;
			}

			const today = new Date();
			today.setHours(0, 0, 0, 0);
			const endMs = today.getTime();
			const startMonthMs = monthStartMs(outputStartMs);
			const endMonthMs = monthStartMs(endMs);

			const dailyRows = [];
			for (let ms = outputStartMs; ms <= endMs; ms += DAY_MS) {
				const row = dailyByDate.get(ms) || { output: 0, dispatches: 0, revenue: 0 };
				dailyRows.push({ x: ms, output: row.output, dispatches: row.dispatches, revenue: row.revenue });
			}

			const monthlyByStart = new Map();
			for (const row of dailyRows) {
				const key = monthStartMs(row.x);
				const bucket = monthlyByStart.get(key) || { x: key, outputTotal: 0, dispatches: 0, revenue: 0, dayCount: 0 };
				bucket.outputTotal += row.output;
				bucket.dispatches += row.dispatches;
				bucket.revenue += row.revenue;
				bucket.dayCount += 1;
				monthlyByStart.set(key, bucket);
			}
			const monthlyRows = [];
			for (let ms = startMonthMs; ms <= endMonthMs; ms = addMonthsStartMs(ms, 1)) {
				const bucket = monthlyByStart.get(ms) || { x: ms, outputTotal: 0, dispatches: 0, revenue: 0, dayCount: 0 };
				const daysInMonth = bucket.dayCount || new Date(new Date(ms).getFullYear(), new Date(ms).getMonth() + 1, 0).getDate();
				monthlyRows.push({
					x: ms,
					output: daysInMonth > 0 ? (bucket.outputTotal / daysInMonth) : 0,
					dispatches: bucket.dispatches,
					revenue: bucket.revenue,
				});
			}

			const dataByView = { daily: dailyRows, monthly: monthlyRows };
			let currentView = 'daily';
			let viewMin = Math.max(outputStartMs, endMs - (29 * DAY_MS));
			let viewMax = endMs;
			let currentZoneBands = [];

			const labelForX = (ms) => {
				if (currentView === 'monthly') return fmtMonth.format(new Date(ms));
				return fmtLong.format(new Date(ms));
			};

			const setActivePerfRangeBtn = (rangeKey) => {
				if (!perfRangeWrap) return;
				perfRangeWrap.querySelectorAll('.rep-range-btn').forEach((btn) => {
					btn.classList.toggle('is-active', String(btn.getAttribute('data-range')) === String(rangeKey));
				});
			};

			const setActivePerfViewBtn = (viewKey) => {
				if (!perfViewWrap) return;
				perfViewWrap.querySelectorAll('.rep-view-btn').forEach((btn) => {
					btn.classList.toggle('is-active', String(btn.getAttribute('data-view')) === String(viewKey));
				});
			};

			const updateRangeButtonLabels = () => {
				if (!perfRangeWrap) return;
				const map = currentView === 'monthly'
					? { '7d': '1M', '30d': 'Last 3M', '90d': '6M', '1y': '12M', 'all': 'All' }
					: { '7d': 'Last 7D', '30d': 'Last 30D', '90d': '90D', '1y': '1Y', 'all': 'All' };
				perfRangeWrap.querySelectorAll('.rep-range-btn').forEach((btn) => {
					const key = String(btn.getAttribute('data-range') || '');
					if (map[key]) btn.textContent = map[key];
				});
			};

			const rangeToWindow = (rangeKey) => {
				if (currentView === 'monthly') {
					if (rangeKey === 'all') return { min: startMonthMs, max: endMonthMs };
					if (rangeKey === '1y') return { min: Math.max(startMonthMs, addMonthsStartMs(endMonthMs, -11)), max: endMonthMs };
					if (rangeKey === '90d') return { min: Math.max(startMonthMs, addMonthsStartMs(endMonthMs, -5)), max: endMonthMs };
					if (rangeKey === '7d') return { min: Math.max(startMonthMs, addMonthsStartMs(endMonthMs, 0)), max: endMonthMs };
					return { min: Math.max(startMonthMs, addMonthsStartMs(endMonthMs, -2)), max: endMonthMs };
				}
				if (rangeKey === 'all') return { min: outputStartMs, max: endMs };
				if (rangeKey === '1y') return { min: Math.max(outputStartMs, endMs - (364 * DAY_MS)), max: endMs };
				if (rangeKey === '90d') return { min: Math.max(outputStartMs, endMs - (89 * DAY_MS)), max: endMs };
				if (rangeKey === '7d') return { min: Math.max(outputStartMs, endMs - (6 * DAY_MS)), max: endMs };
				return { min: Math.max(outputStartMs, endMs - (29 * DAY_MS)), max: endMs };
			};

			const currentRows = () => dataByView[currentView] || [];

			const buildZoneBands = () => {
				const rows = currentRows();
				return rows.map((row) => {
					const zone = currentView === 'monthly' ? zoneForOutput(row.output) : zoneForOutput(row.output);
					return { x: row.x, zone };
				});
			};

			const paintZoneBands = (chart) => {
				if (!chart || !chart.ctx || !chart.chartArea || !Array.isArray(currentZoneBands) || !currentZoneBands.length) return;
				const { ctx, chartArea, scales } = chart;
				const xScale = scales.x;
				if (!xScale) return;
				ctx.save();
				const top = chartArea.top;
				const height = chartArea.bottom - chartArea.top;
				for (let i = 0; i < currentZoneBands.length; i += 1) {
					const band = currentZoneBands[i];
					const next = currentZoneBands[i + 1];
					const xStart = xScale.getPixelForValue(band.x);
					const xEnd = next ? xScale.getPixelForValue(next.x) : chartArea.right;
					ctx.fillStyle = band.zone.band;
					ctx.fillRect(Math.min(xStart, xEnd), top, Math.max(1, Math.abs(xEnd - xStart)), height);
				}
				ctx.restore();
			};

			const applyRangeWindow = (chart, rangeKey) => {
				if (!chart) return;
				const nextWindow = rangeToWindow(rangeKey);
				viewMin = nextWindow.min;
				viewMax = nextWindow.max;
				const rows = currentRows();
				currentZoneBands = buildZoneBands();
				chart.data.datasets[0].data = rows.map((row) => ({ x: row.x, y: row.output }));
				chart.data.datasets[1].data = rows.map((row) => ({ x: row.x, y: row.dispatches }));
				chart.data.datasets[2].data = rows.map((row) => ({ x: row.x, y: row.revenue }));
				chart.options.scales.x.min = viewMin;
				chart.options.scales.x.max = viewMax;
				chart.options.plugins.zoom.limits.x.min = currentView === 'monthly' ? startMonthMs : outputStartMs;
				chart.options.plugins.zoom.limits.x.max = currentView === 'monthly' ? endMonthMs : endMs;
				chart.options.plugins.zoom.limits.x.minRange = currentView === 'monthly' ? (27 * DAY_MS) : (7 * DAY_MS);
				chart.update('none');
				setActivePerfRangeBtn(rangeKey);
			};

			try {
				const zoomPlugin = window.ChartZoom || window['chartjs-plugin-zoom'];
				if (zoomPlugin && Chart.registry && Chart.registry.plugins && !Chart.registry.plugins.get('zoom')) {
					Chart.register(zoomPlugin);
				}
				if (!window.__wwProductionZoneBandPlugin) {
					window.__wwProductionZoneBandPlugin = {
						id: 'wwProductionZoneBands',
						beforeDraw(chart) {
							paintZoneBands(chart);
						},
					};
					Chart.register(window.__wwProductionZoneBandPlugin);
				}
			} catch (_e) {
				// Continue without explicit registration if unavailable.
			}

			perfHost.innerHTML = '<canvas id="rep-production-performance-canvas"></canvas>';
			const perfCtx = document.getElementById('rep-production-performance-canvas');
			if (window.__repProdPerfChart) window.__repProdPerfChart.destroy();

			window.__repProdPerfChart = new Chart(perfCtx, {
				type: 'line',
				data: {
					datasets: [
						{ label: 'Daily Output', data: [], borderColor: '#1d4ed8', backgroundColor: 'rgba(29, 78, 216, 0.12)', pointRadius: 0, pointHitRadius: 12, tension: 0.25, fill: true, yAxisID: 'y' },
						{ label: 'Dispatch Records', data: [], borderColor: '#16a34a', backgroundColor: 'rgba(22, 163, 74, 0.12)', pointRadius: 0, pointHitRadius: 12, tension: 0.25, fill: false, yAxisID: 'y' },
						{ label: 'Revenue (Paid)', data: [], borderColor: '#f59e0b', backgroundColor: 'rgba(245, 158, 11, 0.12)', pointRadius: 0, pointHitRadius: 12, tension: 0.25, fill: false, yAxisID: 'yRevenue' },
					],
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					interaction: { mode: 'nearest', axis: 'x', intersect: false },
					plugins: {
						legend: { display: true, position: 'top', labels: { boxWidth: 12, padding: 10, font: { size: 11 } } },
						tooltip: {
							callbacks: {
								title: (items) => {
									const x = items && items[0] && items[0].parsed ? items[0].parsed.x : null;
									return Number.isFinite(x) ? labelForX(x) : '';
								},
								label: (ctx) => {
									if (ctx.dataset.label === 'Revenue (Paid)') return `${ctx.dataset.label}: ${formatCurrency(ctx.parsed.y)}`;
									return `${ctx.dataset.label}: ${formatNumber(ctx.parsed.y)}`;
								},
							},
						},
						zoom: {
							limits: { x: { min: outputStartMs, max: endMs, minRange: 7 * DAY_MS } },
							pan: { enabled: true, mode: 'x' },
							zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: 'x' },
							onPanComplete: () => setActivePerfRangeBtn('custom'),
							onZoomComplete: () => setActivePerfRangeBtn('custom'),
						},
					},
					scales: {
						x: {
							type: 'linear',
							min: viewMin,
							max: viewMax,
							ticks: {
								autoSkip: true,
								maxTicksLimit: 8,
								callback: (value) => labelForX(Number(value)),
							},
							grid: { color: 'rgba(148,163,184,0.16)' },
						},
						y: { type: 'linear', position: 'left', beginAtZero: true, title: { display: true, text: 'Daily Output / Dispatches', font: { size: 11 } }, ticks: { callback: (v) => formatNumber(v) }, grid: { color: 'rgba(148,163,184,0.16)' } },
						yRevenue: { type: 'linear', position: 'right', beginAtZero: true, title: { display: true, text: 'Revenue (GH₵)', font: { size: 11 } }, ticks: { callback: (v) => formatCurrency(v) }, grid: { drawOnChartArea: false } },
					},
				},
			});

			if (perfViewWrap && !perfViewWrap.__boundPerfView) {
				perfViewWrap.__boundPerfView = true;
				perfViewWrap.addEventListener('click', (event) => {
					const btn = event.target.closest('.rep-view-btn');
					if (!btn || !window.__repProdPerfChart) return;
					const viewKey = String(btn.getAttribute('data-view') || '').trim();
					if (viewKey !== 'daily' && viewKey !== 'monthly') return;
					currentView = viewKey;
					setActivePerfViewBtn(currentView);
					updateRangeButtonLabels();
					applyRangeWindow(window.__repProdPerfChart, currentView === 'monthly' ? '1y' : '30d');
				});
			}

			if (perfRangeWrap && !perfRangeWrap.__boundPerfRange) {
				perfRangeWrap.__boundPerfRange = true;
				perfRangeWrap.addEventListener('click', (event) => {
					const btn = event.target.closest('.rep-range-btn');
					if (!btn || !window.__repProdPerfChart) return;
					const rangeKey = String(btn.getAttribute('data-range') || '').trim();
					if (!rangeKey) return;
					applyRangeWindow(window.__repProdPerfChart, rangeKey);
				});
			}

			setActivePerfViewBtn('daily');
			updateRangeButtonLabels();
			applyRangeWindow(window.__repProdPerfChart, '30d');
		}
	}

	// ── KPI cards ──
	const allSalesTotal = salesTrends.reduce((s, r) => s + r.sales, 0);
	const latestSales = salesTrends.length > 0 ? salesTrends[salesTrends.length - 1].sales : 0;
	const projected = salesTrends.length >= 2
		? latestSales + Math.round((latestSales - salesTrends[0].sales) / salesTrends.length)
		: latestSales;

	const totalEquip = equipment.length;
	const operationalEquip = equipment.filter((e) => e.status === 'operational').length;
	const opsHealth = totalEquip > 0 ? Math.round((operationalEquip / totalEquip) * 100) : 100;

	const totalInvoicesAllTime = getAllSalesData().invoices.length;

	// ── Market Growth Rate KPI (filter-aware) ──
	const mgMonthly = window.WWSalesReporting
		? window.WWSalesReporting.buildMonthlyPaidRevenue(salesMonthsForReports.map((month) => {
			const payload = getSalesMonthPayload(month);
			return { month, invoices: Array.isArray(payload && payload.invoices) ? payload.invoices : [] };
		}))
		: [];
	let mgGrowth = null;
	let mgMeta = '';
	if (filterType === 'month' && filterStart) {
		const y = filterStart.getFullYear();
		const m = filterStart.getMonth() + 1;
		const curKey = `${y}-${String(m).padStart(2, '0')}`;
		const prevDate = new Date(y, m - 2, 1);
		const prevKey = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
		const curRev = mgMonthly.find((r) => r.key === curKey)?.value || 0;
		const prevRev = mgMonthly.find((r) => r.key === prevKey)?.value || 0;
		if (prevRev > 0 && curRev > 0) { mgGrowth = ((curRev - prevRev) / prevRev) * 100; mgMeta = `${filterLabel} vs ${monthNames[prevDate.getMonth()]} ${prevDate.getFullYear()}`; }
		else if (curRev <= 0 && prevRev <= 0) { mgMeta = `No paid sales in ${filterLabel} or the prior month`; }
		else if (curRev <= 0) { mgMeta = `No paid sales in ${filterLabel}`; }
		else { mgMeta = 'No prior-month sales to compare'; }
	} else if (filterType === 'year' && filterStart) {
		const year = filterStart.getFullYear();
		const byYear = mgMonthly.reduce((acc, r) => { acc[r.year] = (acc[r.year] || 0) + r.value; return acc; }, {});
		const curRev = byYear[year] || 0;
		const prevRev = byYear[year - 1] || 0;
		if (prevRev > 0 && curRev > 0) { mgGrowth = ((curRev - prevRev) / prevRev) * 100; mgMeta = `${year} vs ${year - 1}`; }
		else if (curRev <= 0 && prevRev <= 0) { mgMeta = `No paid sales in ${year} or ${year - 1}`; }
		else if (curRev <= 0) { mgMeta = `No paid sales in ${year}`; }
		else { mgMeta = `No ${year - 1} sales to compare`; }
	} else {
		if (mgMonthly.length >= 2) {
			const current = mgMonthly[mgMonthly.length - 1];
			const previous = mgMonthly[mgMonthly.length - 2];
			if (previous.value > 0 && current.value > 0) {
				mgGrowth = ((current.value - previous.value) / previous.value) * 100;
				mgMeta = `${current.key} vs ${previous.key}`;
			} else {
				mgMeta = 'No prior month to compare';
			}
		} else {
			mgMeta = 'Not enough data yet';
		}
	}
	const mgLabel = mgGrowth !== null ? `${mgGrowth >= 0 ? '+' : ''}${mgGrowth.toFixed(1)}%` : '—';
	const mgColor = mgGrowth === null ? '' : mgGrowth >= 0 ? 'green' : 'red';

	const kpis = [
		{ icon: '<i class="fa-solid fa-chart-bar"></i>', label: 'Sales (' + filterLabel + ')', value: formatCurrency(allSalesTotal), meta: filterType === 'all' ? 'All tracked sales' : 'Filtered period', color: '' },
		{ icon: '<i class="fa-solid fa-gift"></i>', label: 'Promo Expense (' + filterLabel + ')', value: formatCurrency(promoExpense), meta: promoExpense > 0 ? 'Free/discounted bags — marketing cost' : 'No promo this period', color: 'red' },
		{ icon: '<i class="fa-solid fa-chart-line"></i>', label: 'Forecast', value: formatCurrency(projected), meta: salesTrends.length >= 2 ? 'Trend-based projection' : 'Need more months', color: 'green' },
		{ icon: '<i class="fa-solid fa-coins"></i>', label: 'Net Profit', value: formatCurrency(netProfit), meta: 'Revenue − COGS − Expenses − Promo', color: 'yellow' },
		{ icon: '<i class="fa-solid fa-chart-line"></i>', label: filterType === 'month' ? 'Monthly Growth Rate' : (filterType === 'year' ? 'Annual Growth Rate' : 'Latest Monthly Growth Rate'), value: mgLabel, meta: mgMeta, color: mgColor },
		{ icon: '<i class="fa-solid fa-file-invoice"></i>', label: filterType === 'all' ? 'Total Invoices (All Time)' : `Total Invoices (${filterLabel})`, value: filterType === 'all' ? totalInvoicesAllTime.toLocaleString() : filteredInvoiceCount.toLocaleString(), meta: filterType === 'all' ? `${totalInvoicesAllTime} invoices overall` : `${filteredInvoiceCount} invoices in ${filterLabel}`, color: 'purple' },
		{ icon: '<i class="fa-solid fa-industry"></i>', label: 'Ops Health', value: `${opsHealth}%`, meta: totalEquip > 0 ? `${operationalEquip}/${totalEquip} equipment up` : 'No equipment tracked', color: '' },
	];

	const kpiGrid = document.getElementById('rep-kpi-grid');
	if (kpiGrid) {
		kpiGrid.innerHTML = kpis.map((kpi) => {
			return `
				<article class="kpi-card-v2 ${kpi.color}">
					<div class="kpi-icon">${kpi.icon}</div>
					<p class="kpi-label">${kpi.label}</p>
					<p class="kpi-value">${kpi.value}</p>
					<p class="kpi-meta">${kpi.meta}</p>
				</article>
			`;
		}).join('');
	}

	// ── Sales Trends chart (Chart.js with tooltips) ──
	const stEl = document.getElementById('chart-sales-trends');
	if (stEl && salesTrends.length > 0) {
		if (typeof Chart !== 'undefined') {
			stEl.innerHTML = '<canvas id="rep-sales-trends-canvas"></canvas>';
			const stCtx = document.getElementById('rep-sales-trends-canvas');
			if (window.__repSalesTrendChart) window.__repSalesTrendChart.destroy();
			window.__repSalesTrendChart = new Chart(stCtx, {
				type: 'bar',
				data: {
					labels: salesTrends.map((r) => r.month),
					datasets: [
						{
							label: 'Revenue',
							data: salesTrends.map((r) => r.sales),
							backgroundColor: 'rgba(22,163,74,0.7)',
							borderColor: '#16a34a',
							borderWidth: 1,
							borderRadius: 6,
							yAxisID: 'y',
						},
						{
							label: 'Bags Sold',
							data: salesTrends.map((r) => r.units),
							backgroundColor: 'rgba(37,99,235,0.6)',
							borderColor: '#1d4ed8',
							borderWidth: 1,
							borderRadius: 6,
							yAxisID: 'y1',
						},
						{
							label: 'Promo Bags',
							data: salesTrends.map((r) => r.promo),
							backgroundColor: 'rgba(245,158,11,0.6)',
							borderColor: '#f59e0b',
							borderWidth: 1,
							borderRadius: 6,
							yAxisID: 'y1',
						},
					],
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					interaction: { mode: 'index', intersect: false },
					plugins: {
						legend: { display: true, position: 'top', labels: { boxWidth: 12, padding: 10, font: { size: 11 } } },
						tooltip: {
							callbacks: {
								label: (ctx) => {
									if (ctx.dataset.label === 'Revenue') return `Revenue: ${formatCurrency(ctx.parsed.y)}`;
									if (ctx.dataset.label === 'Promo Bags') return `Promo Bags: ${formatNumber(ctx.parsed.y)}`;
									return `Bags Sold: ${formatNumber(ctx.parsed.y)}`;
								},
							},
						},
					},
					scales: {
						y: {
							type: 'linear',
							position: 'left',
							beginAtZero: true,
							ticks: { callback: (v) => formatCurrency(v) },
							title: { display: true, text: 'Revenue (GH₵)', font: { size: 11 } },
						},
						y1: {
							type: 'linear',
							position: 'right',
							beginAtZero: true,
							grid: { drawOnChartArea: false },
							ticks: { callback: (v) => formatNumber(v) },
							title: { display: true, text: 'Bags', font: { size: 11 } },
						},
					},
				},
			});
		} else {
			renderDualBars(stEl, salesTrends.map((row) => ({ month: row.month, revenue: row.sales, cost: row.units })));
		}
	} else if (stEl) {
		stEl.innerHTML = `<p style="color:#64748b;text-align:center;padding:40px 0">No sales data for ${filterLabel}.</p>`;
	}

	// ── Daily Shift Sales chart (Chart.js) ──
	const ssEl = document.getElementById('chart-shift-sales');
	if (ssEl && dailyShiftSales.length > 0) {
		if (typeof Chart !== 'undefined') {
			ssEl.innerHTML = '<canvas id="rep-shift-sales-canvas"></canvas>';
			const ssCtx = document.getElementById('rep-shift-sales-canvas');
			if (window.__repShiftChart) window.__repShiftChart.destroy();
			window.__repShiftChart = new Chart(ssCtx, {
				type: 'bar',
				data: {
					labels: dailyShiftSales.map((d) => d.day),
					datasets: [
						{ label: 'Morning', data: dailyShiftSales.map((d) => d.morning), backgroundColor: 'rgba(251,191,36,0.7)', borderColor: '#f59e0b', borderWidth: 1, borderRadius: 4 },
						{ label: 'Afternoon', data: dailyShiftSales.map((d) => d.afternoon), backgroundColor: 'rgba(37,99,235,0.7)', borderColor: '#1d4ed8', borderWidth: 1, borderRadius: 4 },
						{ label: 'Night', data: dailyShiftSales.map((d) => d.night), backgroundColor: 'rgba(100,116,139,0.7)', borderColor: '#475569', borderWidth: 1, borderRadius: 4 },
					],
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					interaction: { mode: 'index', intersect: false },
					plugins: {
						legend: { display: true, position: 'top', labels: { boxWidth: 12, padding: 10, font: { size: 11 } } },
						tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${formatNumber(ctx.parsed.y)}` } },
					},
					scales: {
						x: { stacked: true },
						y: { stacked: true, beginAtZero: true, ticks: { callback: (v) => formatNumber(v) } },
					},
				},
			});
		} else {
			renderVerticalBars(ssEl, dailyShiftSales.map((day) => ({ label: day.day, value: day.morning + day.afternoon + day.night })), { color: 'linear-gradient(180deg,#38bdf8,#2563eb)', valueFormatter: (v) => formatNumber(v) });
		}
	} else if (ssEl) {
		ssEl.innerHTML = `<p style="color:#64748b;text-align:center;padding:40px 0">No production data for ${filterLabel}.</p>`;
	}

	// ── Sales summary cards (from filtered sales data) ──
	const salesSummary = document.getElementById('sales-summary-cards');
	if (salesSummary) {
		// For order count and bags: use ALL invoices in the period (all statuses),
		// matching the invoices page which counts everything in the month bucket.
		// For month filter also include no-date invoices from that bucket so counts
		// align with the invoices page (which reads from the bucket, not by date).
		let allPeriodInvoices = invoices; // already date-filtered
		if (filterType === 'month' && filterStart) {
			// Also pull in invoices from the month bucket that have no date
			const bucketKey = `${filterStart.getFullYear()}-${String(filterStart.getMonth() + 1).padStart(2, '0')}`;
			const bucketPayload = getSalesMonthPayload(bucketKey);
			const bucketInvs = Array.isArray(bucketPayload && bucketPayload.invoices) ? bucketPayload.invoices : [];
			const dateFilteredIds = new Set(invoices.map((i) => String(i.id)));
			const extras = bucketInvs.filter((i) => i && i.id && !dateFilteredIds.has(String(i.id)));
			if (extras.length > 0) allPeriodInvoices = invoices.concat(extras);
		}

		let totalBags = 0, totalPromo = 0;
		const orderCount = allPeriodInvoices.filter((inv) => inv && inv.id).length;
		for (const inv of allPeriodInvoices) {
			if (!inv || !inv.id) continue;
			totalBags += Number(inv.items && inv.items[0] ? inv.items[0].qty : 0) || 0;
			totalPromo += Number(inv.promo) || 0;
		}
		const totalNonPromo = Math.max(0, totalBags - totalPromo);

		// Financial totals remain paid-only (use original date-filtered + paid subset)
		const allEntries = [];
		for (const inv of invoices) {
			if (inv.status !== 'paid') continue;
			const d = new Date(inv.date);
			if (isNaN(d)) continue;
			const amount = Number(inv.amount) || 0;
			const bags = Number(inv.items && inv.items[0] ? inv.items[0].qty : 0) || 0;
			const promo = Number(inv.promo) || 0;
			allEntries.push({ date: d, amount, bags, promo });
		}

		const totalSales = allEntries.reduce((s, e) => s + e.amount, 0);
		const paidCount = allEntries.length;
		const avgOrder = paidCount > 0 ? Math.round(totalSales / paidCount) : 0;

		if (filterType === 'all') {
			const now = new Date();
			const weekAgo = new Date(now); weekAgo.setDate(weekAgo.getDate() - 7);
			const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
			const qDate = new Date(now); qDate.setMonth(qDate.getMonth() - 2);
			const quarterStart = new Date(qDate.getFullYear(), qDate.getMonth(), 1);
			const yearStart = new Date(now.getFullYear(), 0, 1);
			const weekTotal = allEntries.filter((e) => e.date >= weekAgo).reduce((s, e) => s + e.amount, 0);
			const monthTotal = allEntries.filter((e) => e.date >= monthStart).reduce((s, e) => s + e.amount, 0);
			const quarterTotal = allEntries.filter((e) => e.date >= quarterStart).reduce((s, e) => s + e.amount, 0);
			const yearTotal = allEntries.filter((e) => e.date >= yearStart).reduce((s, e) => s + e.amount, 0);
			salesSummary.innerHTML = `
				<div class="stat-card"><p class="s-label">Week Sales</p><p class="s-value">${formatCurrency(weekTotal)}</p><p class="s-meta">Last 7 days</p></div>
				<div class="stat-card"><p class="s-label">Month Sales</p><p class="s-value">${formatCurrency(monthTotal)}</p><p class="s-meta">${monthNames[now.getMonth()]} ${now.getFullYear()}</p></div>
				<div class="stat-card"><p class="s-label">Quarter Sales</p><p class="s-value">${formatCurrency(quarterTotal)}</p><p class="s-meta">Last 3 months</p></div>
				<div class="stat-card"><p class="s-label">Year Sales</p><p class="s-value">${formatCurrency(yearTotal)}</p><p class="s-meta">${now.getFullYear()} total</p></div>
				<div class="stat-card"><p class="s-label">Avg Order</p><p class="s-value">${formatCurrency(avgOrder)}</p><p class="s-meta">${orderCount} orders total</p></div>
				<div class="stat-card rep-bags-card"><div class="s-icon"><i class="fa-solid fa-bag-shopping"></i></div><p class="s-label">Bags Sold (All Time)</p><p class="s-value">${formatNumber(totalBags)}</p><p class="s-meta split-meta"><span>Non-promo: <strong>${formatNumber(totalNonPromo)}</strong> (${totalBags > 0 ? Math.round((totalNonPromo / totalBags) * 100) : 0}%)</span><span>Promo: <strong>${formatNumber(totalPromo)}</strong> (${totalBags > 0 ? Math.round((totalPromo / totalBags) * 100) : 0}%)</span></p></div>
				${weeklyOpsCardHtml}
			`;
		} else {
			salesSummary.innerHTML = `
				<div class="stat-card"><p class="s-label">Total Sales</p><p class="s-value">${formatCurrency(totalSales)}</p><p class="s-meta">${filterLabel}</p></div>
				<div class="stat-card"><p class="s-label">Orders</p><p class="s-value">${orderCount}</p><p class="s-meta">${filterLabel}</p></div>
				<div class="stat-card"><p class="s-label">Avg Order</p><p class="s-value">${formatCurrency(avgOrder)}</p><p class="s-meta">Per invoice/order</p></div>
				<div class="stat-card rep-bags-card"><div class="s-icon"><i class="fa-solid fa-bag-shopping"></i></div><p class="s-label">Bags Sold (${filterLabel})</p><p class="s-value">${formatNumber(totalBags)}</p><p class="s-meta split-meta"><span>Non-promo: <strong>${formatNumber(totalNonPromo)}</strong> (${totalBags > 0 ? Math.round((totalNonPromo / totalBags) * 100) : 0}%)</span><span>Promo: <strong>${formatNumber(totalPromo)}</strong> (${totalBags > 0 ? Math.round((totalPromo / totalBags) * 100) : 0}%)</span></p></div>
				${weeklyOpsCardHtml}
			`;
		}
	}

	// ── P&L table ──
	const plBody = document.getElementById('pl-tbody');
	if (plBody) {
		if (profitLoss.some((line) => line.amount !== 0)) {
			plBody.innerHTML = profitLoss.map((line) => {
				const cssClass = line.item === 'Net Profit' ? 'status-pill status-green' : '';
				return `<tr><td>${line.item}</td><td>${cssClass ? `<span class="${cssClass}">${formatCurrency(line.amount)}</span>` : formatCurrency(line.amount)}</td></tr>`;
			}).join('');
		} else {
			plBody.innerHTML = `<tr><td colspan="2" style="color:#64748b;text-align:center;padding:20px">No accounting data for ${filterLabel}.</td></tr>`;
		}
	}

	// ── Ledger-based financial statements ──
	const reportEndDate = filterEnd
		? `${filterEnd.getFullYear()}-${String(filterEnd.getMonth() + 1).padStart(2, '0')}-${String(filterEnd.getDate()).padStart(2, '0')}`
		: getTodayDateStr();
	const reportBuilder = window.WWAccountingReports;
	const trialBalanceStatus = document.getElementById('ledger-trial-balance-status');
	const trialBalanceBody = document.getElementById('ledger-trial-balance-tbody');
	const positionStatus = document.getElementById('ledger-position-status');
	const positionBody = document.getElementById('ledger-position-tbody');
	const profitLossBody = document.getElementById('ledger-profit-loss-tbody');
	if (trialBalanceBody && positionBody) {
		if (!reportBuilder || typeof reportBuilder.buildTrialBalance !== 'function' || typeof reportBuilder.buildLedgerProfitAndLoss !== 'function') {
			trialBalanceBody.innerHTML = '<tr><td colspan="4">Ledger reports could not be loaded. Refresh the page and try again.</td></tr>';
			positionBody.innerHTML = '<tr><td colspan="3">Ledger reports could not be loaded. Refresh the page and try again.</td></tr>';
			if (profitLossBody) profitLossBody.innerHTML = '<tr><td colspan="3">Ledger reports could not be loaded. Refresh the page and try again.</td></tr>';
		} else {
			const trialBalance = reportBuilder.buildTrialBalance(accData.ledger, reportEndDate);
			const position = reportBuilder.buildStatementOfFinancialPosition(accData.ledger, reportEndDate);
			const reportStartDate = filterStart
				? `${filterStart.getFullYear()}-${String(filterStart.getMonth() + 1).padStart(2, '0')}-${String(filterStart.getDate()).padStart(2, '0')}`
				: null;
			const ledgerProfitAndLoss = reportBuilder.buildLedgerProfitAndLoss(accData.ledger, reportStartDate, reportEndDate);
			const trialRows = trialBalance.rows.map((row) =>
				`<tr><td>${escapeHtml(row.account)}</td><td>${escapeHtml(row.type)}</td><td>${formatCurrency(row.debitBalance)}</td><td>${formatCurrency(row.creditBalance)}</td></tr>`
			);
			trialBalanceBody.innerHTML = trialRows.length
				? trialRows.join('')
				: '<tr><td colspan="4" style="color:#64748b;text-align:center;padding:20px">No ledger entries through the selected period end.</td></tr>';
			const debitTotal = document.getElementById('ledger-trial-balance-debits');
			const creditTotal = document.getElementById('ledger-trial-balance-credits');
			if (debitTotal) debitTotal.textContent = formatCurrency(trialBalance.totalDebits);
			if (creditTotal) creditTotal.textContent = formatCurrency(trialBalance.totalCredits);
			if (trialBalanceStatus) {
				trialBalanceStatus.textContent = trialBalance.balanced
					? `Balanced through ${reportEndDate}`
					: `Out of balance by ${formatCurrency(trialBalance.difference)}`;
				trialBalanceStatus.className = `badge ${trialBalance.balanced ? 'badge-green' : 'badge-red'}`;
			}

			const positionRows = [];
			position.assets.forEach((row) => positionRows.push({ section: 'Assets', account: row.account, amount: row.amount }));
			positionRows.push({ section: 'Total assets', account: '', amount: position.totalAssets, total: true });
			position.liabilities.forEach((row) => positionRows.push({ section: 'Liabilities', account: row.account, amount: row.amount }));
			positionRows.push({ section: 'Total liabilities', account: '', amount: position.totalLiabilities, total: true });
			position.equity.forEach((row) => positionRows.push({ section: 'Equity', account: row.account, amount: row.amount }));
			positionRows.push({ section: 'Accumulated earnings from ledger', account: '', amount: position.accumulatedEarnings });
			positionRows.push({ section: 'Total equity', account: '', amount: position.totalEquity, total: true });
			positionRows.push({ section: 'Liabilities and equity', account: '', amount: position.totalLiabilities + position.totalEquity, total: true });
			positionBody.innerHTML = positionRows.map((row) =>
				`<tr${row.total ? ' style="font-weight:700"' : ''}><td>${escapeHtml(row.section)}</td><td>${escapeHtml(row.account)}</td><td>${formatCurrency(row.amount)}</td></tr>`
			).join('');
			if (positionStatus) {
				const balanced = Math.abs(position.difference) < 0.005;
				positionStatus.textContent = balanced
					? `Balances through ${reportEndDate}`
					: `Difference: ${formatCurrency(position.difference)}`;
				positionStatus.className = `badge ${balanced ? 'badge-green' : 'badge-red'}`;
			}
			const profitLossPeriod = document.getElementById('ledger-profit-loss-period');
			if (profitLossPeriod) profitLossPeriod.textContent = reportStartDate
				? `${reportStartDate} through ${reportEndDate}`
				: `All ledger history through ${reportEndDate}`;
			if (profitLossBody) {
				const profitLossRows = [
					...ledgerProfitAndLoss.revenue.map((row) => ({ section: 'Revenue', account: row.account, amount: row.amount })),
					{ section: 'Total revenue', account: '', amount: ledgerProfitAndLoss.totalRevenue, total: true },
					...ledgerProfitAndLoss.expenses.map((row) => ({ section: 'Expenses', account: row.account, amount: -row.amount })),
					{ section: 'Total expenses', account: '', amount: -ledgerProfitAndLoss.totalExpenses, total: true },
					{ section: 'Net profit / (loss)', account: '', amount: ledgerProfitAndLoss.netProfit, total: true },
				];
				profitLossBody.innerHTML = profitLossRows.map((row) =>
					`<tr${row.total ? ' style="font-weight:700"' : ''}><td>${escapeHtml(row.section)}</td><td>${escapeHtml(row.account)}</td><td>${formatCurrency(row.amount)}</td></tr>`
				).join('');
			}
			window.__ledgerFinancialReports = {
				asOfDate: reportEndDate,
				trialBalance,
				position,
				positionRows,
				ledgerProfitAndLoss,
				profitLossStartDate: reportStartDate,
			};
		}
	}

	// ── Inventory distribution graph (Chart.js horizontal bar) ──
	const totalInventory = sortedInventoryReport.reduce((sum, segment) => sum + segment.count, 0);
	const pieContainer = document.getElementById('inventory-pie');
	if (pieContainer) {
		if (sortedInventoryReport.length > 0 && totalInventory > 0 && typeof Chart !== 'undefined') {
			try {
				if (!window.__wwInventoryBarLabelsPluginRegistered) {
					Chart.register({
						id: 'wwInventoryBarLabels',
						afterDatasetsDraw(chart, _args, pluginOptions) {
							const opts = pluginOptions || {};
							if (!opts.enabled) return;
							const datasetIndex = Number.isInteger(opts.datasetIndex) ? opts.datasetIndex : 0;
							const meta = chart.getDatasetMeta(datasetIndex);
							if (!meta || !Array.isArray(meta.data)) return;
							const dataset = chart.data && Array.isArray(chart.data.datasets) ? chart.data.datasets[datasetIndex] : null;
							const values = dataset && Array.isArray(dataset.data) ? dataset.data : [];
							const formatter = typeof opts.formatter === 'function' ? opts.formatter : ((value) => String(value));
							const ctx = chart.ctx;
							ctx.save();
							ctx.fillStyle = opts.color || '#0f172a';
							ctx.font = opts.font || '600 11px Segoe UI';
							ctx.textBaseline = 'middle';
							const right = chart.chartArea ? chart.chartArea.right : null;
							for (let i = 0; i < meta.data.length; i += 1) {
								const bar = meta.data[i];
								if (!bar) continue;
								const label = String(formatter(values[i], i) || '');
								if (!label) continue;
								const width = ctx.measureText(label).width;
								let x = Number(bar.x || 0) + 8;
								const y = Number(bar.y || 0);
								if (Number.isFinite(right) && x + width > right - 2) {
									x = Math.max(Number(bar.base || 0) + 8, right - width - 2);
								}
								ctx.fillText(label, x, y);
							}
							ctx.restore();
						},
					});
					window.__wwInventoryBarLabelsPluginRegistered = true;
				}
			} catch (_e) { /* keep chart rendering even if plugin registration fails */ }
			pieContainer.innerHTML = '<canvas id="rep-inventory-canvas" style="width:100%;height:220px;"></canvas>';
			const pieCtx = document.getElementById('rep-inventory-canvas');
			if (window.__repInvPieChart) window.__repInvPieChart.destroy();
			const useShareView = inventoryDistributionView === 'share';
			const graphValues = sortedInventoryReport.map((s) => useShareView ? Number(s.share || 0) : Number(s.count || 0));
			window.__repInvPieChart = new Chart(pieCtx, {
				type: 'bar',
				data: {
					labels: sortedInventoryReport.map((s) => s.label),
					datasets: [{
						label: useShareView ? 'Share (%)' : 'Items',
						data: graphValues,
						backgroundColor: sortedInventoryReport.map((s) => s.color),
						borderWidth: 1,
						borderColor: 'rgba(255,255,255,0.9)',
						borderRadius: 8,
					}],
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					indexAxis: 'y',
					plugins: {
						legend: { display: false },
						wwInventoryBarLabels: {
							enabled: true,
							datasetIndex: 0,
							formatter: (_value, idx) => {
								const row = sortedInventoryReport[idx] || {};
								if (useShareView) return `${Number(row.share || 0).toFixed(1)}%`;
								return formatNumber(Number(row.count || 0));
							},
						},
						tooltip: {
							callbacks: {
								label: (ctx) => {
									const row = sortedInventoryReport[ctx.dataIndex] || {};
									const count = Number(row.count || 0);
									const share = Number(row.share || 0);
									return `${formatNumber(count)} items (${share.toFixed(1)}%)`;
								},
							},
						},
					},
					scales: {
						x: {
							beginAtZero: true,
							suggestedMax: useShareView ? 100 : undefined,
							ticks: {
								precision: useShareView ? 1 : 0,
								callback: (v) => useShareView ? `${Number(v).toFixed(0)}%` : formatNumber(v),
							},
							grid: { color: 'rgba(148,163,184,0.2)' },
							title: { display: true, text: useShareView ? 'Share of Inventory (%)' : 'Item Count', font: { size: 11 } },
						},
						y: {
							grid: { display: false },
						},
					},
				},
			});
		} else if (sortedInventoryReport.length > 0 && totalInventory > 0) {
			const useShareView = inventoryDistributionView === 'share';
			pieContainer.innerHTML = `
				<div style="display:grid;gap:10px;min-width:240px;width:100%;">
					${sortedInventoryReport.map((segment) => {
						const metricText = useShareView
							? `${segment.share.toFixed(1)}%`
							: `${formatNumber(segment.count)} items`;
						const widthPct = useShareView ? segment.share : (invTotal > 0 ? (segment.count / invTotal) * 100 : 0);
						return `
						<div style="display:grid;gap:4px;">
							<div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#334155;">
								<span>${segment.label}</span>
								<span>${metricText}</span>
							</div>
							<div style="height:10px;background:#e2e8f0;border-radius:999px;overflow:hidden;">
								<div style="height:100%;width:${Math.max(2, Math.round(widthPct))}%;background:${segment.color};"></div>
							</div>
						</div>
					`;
					}).join('')}
				</div>
			`;
		} else {
			pieContainer.innerHTML = '<p style="color:#64748b;text-align:center;padding:40px 0">No inventory items tracked yet.</p>';
		}
	}
	const pieLegend = document.getElementById('inventory-pie-legend');
	if (pieLegend) {
		pieLegend.innerHTML = sortedInventoryReport.map((segment) => {
			return `
				<div class="pie-legend-item">
					<span class="pie-swatch" style="background:${segment.color};"></span>
					<span>${segment.label}: ${formatNumber(segment.count)} items (${segment.share.toFixed(1)}%)</span>
				</div>
			`;
		}).join('');
	}

	// ── Budget tab: system-estimated budget (manual figures override it) ──
	// Drawn by src/budget-ui.js from src/budget-engine.js; replaces the old cost-centre table.
	if (typeof window.renderBudgetTab === 'function') {
		try { window.renderBudgetTab(); } catch (budgetErr) { console.warn('[Budget] could not draw the Budget tab:', budgetErr); }
	}

	// ── Ops metric cards (from filtered batches) ──
	const metricCards = document.getElementById('ops-metric-cards');
	if (metricCards) {
		const inventoryDerivedBatches = Number(productionSource.inventoryBatchCount || 0);
		const completedBatches = inventoryDerivedBatches > 0 ? inventoryDerivedBatches : batches.filter((b) => b.status === 'completed').length;
		const totalBatches = inventoryDerivedBatches > 0 ? inventoryDerivedBatches : batches.length;
		const efficiency = totalBatches > 0 ? Math.round((completedBatches / totalBatches) * 100) : 0;
		const lowStock = rawMaterials.filter((m) => m.quantity <= m.minLevel).length;
		metricCards.innerHTML = `
			<div class="metric-card"><span class="m-value">${totalBatches > 0 ? efficiency + '%' : '—'}</span><span class="m-label">Production Efficiency</span></div>
			<div class="metric-card"><span class="m-value">${lowStock}</span><span class="m-label">Stock Alerts</span></div>
			<div class="metric-card"><span class="m-value">${opsHealth}%</span><span class="m-label">Equipment Operational</span></div>
			<div class="metric-card"><span class="m-value">${formatNumber(Math.round(weeklyOps.avgProduced || 0))}</span><span class="m-label">Avg Produced / Week</span></div>
			<div class="metric-card"><span class="m-value">${formatCurrency(weeklyOps.avgProfit || 0)}</span><span class="m-label">Avg Profit / Week</span></div>
		`;
	}
}

function bindAuthPanels() {
	const toggles = document.querySelectorAll('[data-toggle-target]');
	if (!toggles.length) {
		return;
	}
	for (const toggle of toggles) {
		toggle.addEventListener('click', () => {
			const targetId = toggle.getAttribute('data-toggle-target');
			if (!targetId) {
				return;
			}
			const panel = document.getElementById(targetId);
			if (!panel) {
				return;
			}
			panel.hidden = !panel.hidden;
		});
	}
}

function getLoginHref() {
	return window.location.pathname.includes('/pages/') ? '../login.html' : 'login.html';
}

function setAuthMessage(message, isError) {
	const messageNode = document.getElementById('auth-message');
	if (!messageNode) {
		return;
	}
	const safeMessage = String(message || '').replace(/\bceo\b/gi, 'CEO');
	messageNode.textContent = safeMessage;
	if (isError) {
		messageNode.style.cssText = 'color:#b42318;background:#fef3f2;border:1px solid #fecdca;padding:10px 14px;border-radius:8px;font-weight:500;margin-top:12px;';
	} else {
		messageNode.style.cssText = 'color:#027a48;background:#ecfdf3;border:1px solid #a6f4c5;padding:10px 14px;border-radius:8px;font-weight:500;margin-top:12px;';
	}
}

async function postJson(url, payload) {
	let response;
	try {
		// Routed through fetchWithRetry: a single retry on network failure or a
		// 5xx/503 (e.g. the DB fast-fail guard during a cold start) so a
		// person isn't told "invalid email or password" for a transient server
		// hiccup. Never retries on 4xx, so a genuinely wrong password still
		// fails immediately and only once.
		response = await fetchWithRetry(API_BASE + url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			credentials: 'include',
			body: JSON.stringify(payload),
		}, { maxRetries: 1, baseDelayMs: 500, timeoutMs: 15000, silent: true });
	} catch (networkError) {
		const netErr = new Error(authErrorMessage(0, ''));
		netErr.status = 0;
		throw netErr;
	}

	let data = {};
	try {
		data = await response.json();
	} catch (_error) {
		data = {};
	}

	if (!response.ok) {
		const httpErr = new Error(authErrorMessage(response.status, data.message));
		httpErr.status = response.status;
		httpErr.code = data.code;
		throw httpErr;
	}
	return data;
}

function bindPasswordAssistanceForms() {
	const forgotForm = document.getElementById('forgot-password-form');
	const forgotResetForm = document.getElementById('forgot-reset-password-form');
	const resetForm = document.getElementById('reset-password-form');

	if (forgotForm) {
		forgotForm.addEventListener('submit', guardSubmit(async (event) => {
			event.preventDefault();
			const formData = new FormData(forgotForm);
			const email = String(formData.get('email') || '').trim();
			try {
				const data = await postJson('/api/auth/forgot-password', { email });
				setAuthMessage(data.message || 'Password assistance sent.', false);
				forgotForm.reset();
			} catch (error) {
				setAuthMessage(error.message || 'Could not process request.', true);
			}
		}, 'Checking…'));
	}

	if (forgotResetForm) {
		forgotResetForm.addEventListener('submit', guardSubmit(async (event) => {
			event.preventDefault();
			const formData = new FormData(forgotResetForm);
			const email = String(formData.get('email') || '').trim();
			const newPassword = String(formData.get('newPassword') || '');
			const confirmPassword = String(formData.get('confirmPassword') || '');

			if (newPassword !== confirmPassword) {
				setAuthMessage('New password and confirm password must match.', true);
				return;
			}

			try {
				const data = await postJson('/api/auth/forgot-reset-password', { email, newPassword });
				setAuthMessage(data.message || 'Password reset successful. Redirecting to login…', false);
				forgotResetForm.reset();
				const resetPanel = document.getElementById('forgot-reset-password-panel');
				if (resetPanel) resetPanel.hidden = true;
				setTimeout(() => {
					const loginHref = getLoginHref();
					if (window.location.pathname.includes('login')) {
						window.scrollTo({ top: 0, behavior: 'smooth' });
					} else {
						window.location.href = loginHref;
					}
				}, 1500);
			} catch (error) {
				setAuthMessage(error.message || 'Could not reset password.', true);
			}
		}, 'Resetting…'));
	}

	if (resetForm) {
		resetForm.addEventListener('submit', guardSubmit(async (event) => {
			event.preventDefault();
			const formData = new FormData(resetForm);
			const email = String(formData.get('email') || '').trim();
			const currentPassword = String(formData.get('currentPassword') || '');
			const newPassword = String(formData.get('newPassword') || '');
			const confirmPassword = String(formData.get('confirmPassword') || '');

			if (!currentPassword) {
				setAuthMessage('Please enter your current password.', true);
				return;
			}

			if (newPassword !== confirmPassword) {
				setAuthMessage('New password and confirm password must match.', true);
				return;
			}

			try {
				const data = await postJson('/api/auth/reset-password', { email, currentPassword, newPassword });
				setAuthMessage(data.message || 'Password reset successful. Redirecting to login…', false);
				resetForm.reset();
				// Close the reset panel and redirect to login after a short delay
				const resetPanel = document.getElementById('reset-password-panel');
				if (resetPanel) resetPanel.hidden = true;
				setTimeout(() => {
					const loginHref = getLoginHref();
					if (window.location.pathname.includes('login')) {
						// Already on login page — just scroll to login form
						window.scrollTo({ top: 0, behavior: 'smooth' });
					} else {
						window.location.href = loginHref;
					}
				}, 1500);
			} catch (error) {
				setAuthMessage(error.message || 'Could not reset password.', true);
			}
		}, 'Changing password…'));
	}
}

document.addEventListener('DOMContentLoaded', async () => {
	const isOpsPage = document.body.classList.contains('ops-page');
	const isAuthPage = document.body.classList.contains('auth-page');
	// Bind auth interactions first so login/register never degrade to full page refresh.
	try { bindRolePersistenceOnAuthForms(); } catch (_e) { /* keep page usable */ }
	try { bindPasswordToggles(); } catch (_e) { /* keep page usable */ }
	try { bindAuthPanels(); } catch (_e) { /* keep page usable */ }
	try { bindPasswordAssistanceForms(); } catch (_e) { /* keep page usable */ }
	if (isAuthPage && new URLSearchParams(window.location.search).get('reason') === 'idle') {
		setAuthMessage('You were signed out after 30 minutes of inactivity. Please sign in again.', true);
	}

	try { normalizeChronologicalOrderAcrossAppDataStorage(); } catch (_e) { /* ignore */ }
	try { initSidebarToggle(); } catch (_e) { /* ignore */ }
	try { bindLogoutLinks(); } catch (_e) { /* ignore */ }
	try { enforceRoleAccess(); } catch (_e) { /* ignore */ }
	try { injectStoreLink(); } catch (_e) { /* ignore */ }
	try { renderTopbarUserMenu(getCachedSessionUser()); } catch (_e) { /* ignore */ }

	// Hydrate localStorage from server before page inits
	let authenticated = false;
	if (!isAuthPage) {
		try {
			const meRes = await fetch(API_BASE + '/api/auth/me', { credentials: 'include', cache: 'no-store' });
			if (meRes.ok) {
				authenticated = true;
				const me = await meRes.json();
				if (me?.user?.token && !getAuthToken()) setAuthToken(me.user.token);
				cacheSessionUser(me?.user || {});
				renderTopbarUserMenu(window.__wwCurrentUser);
				const meEmail = String(me?.user?.email || '').trim().toLowerCase();
				if (meEmail) localStorage.setItem('ww_user_email', meEmail);
				const meRole = resolveEffectiveClientRole(normalizeRole(me?.user?.effectiveRole || me?.user?.role), meEmail);
				if (meRole) {
					localStorage.setItem('ww_user_role', meRole);
					window.__wwUserRole = meRole;
					enforceRoleAccess();
				}
			}
		} catch (_e) { /* offline */ }
	}

	// Redirect to login if not authenticated on ops pages
	if (!authenticated && isOpsPage) {
		const loginHref = window.location.pathname.includes('/pages/') ? '../login.html' : 'login.html';
		window.location.href = loginHref;
		return;
	}
	if (authenticated) initOpsSessionTimeout();
	if (authenticated) loadSystemGuide();

	// ── Phase 1: render immediately from localStorage — zero network wait ──
	initDashboardPage();
	initInventoryPage();
	initSalesInvoicesPage();
	initPurchasePage();
	initAccountingPage();
	initVaultPage();
	initProductionPage();
	initReportsPage();

	// ── Phase 2: background sync — fetch fresh data then re-render ──
	if (authenticated) {
		(async () => {
			try {
				// Flush in background — don't block the data fetch
				flushPendingSalesSyncToServer().catch(() => {});

				const page = document.body.getAttribute('data-page');
				const pageKeyMap = {
					invoices:   ['ww_seed_flags', 'ww_sales_months'],
					sales:      ['ww_seed_flags', 'ww_sales_months'],
					dashboard:  ['ww_seed_flags', 'ww_sales_months', 'ww_raw_materials', 'ww_finished_products', 'ww_accounting_data_v2', LAST_DATA_UPDATE_KEY, SALES_ADD_AUDIT_KEY, PRIVILEGED_ACTION_AUDIT_KEY],
					inventory:  ['ww_raw_materials', 'ww_finished_products', 'ww_equipment', 'ww_bom_data'],
					accounting: ['ww_accounting_data_v2', 'ww_cost_centre_budgets', 'ww_tax_records'],
					vault:      ['ww_record_vault'],
					purchase:   ['ww_purchase_data_v2'],
					production: ['ww_production_batches', 'ww_daily_production', 'ww_raw_materials', 'ww_finished_products'],
					reports:    ['ww_sales_months', 'ww_accounting_data_v2', 'ww_production_batches', 'ww_daily_production'],
				};
				const priorityKeys = pageKeyMap[page] || ['ww_seed_flags', 'ww_sales_months'];
				await loadBulkFromServer(priorityKeys);

				if (page === 'invoices' || page === 'sales') {
					const salesMonths = getSalesMonths();
					if (salesMonths.length) await loadBulkFromServer(salesMonths.map((m) => 'ww_sales_' + m));
				}

				// Re-render current page with fresh data
				if ((page === 'invoices' || page === 'sales') && currentSalesMonth) {
					loadMonthData(currentSalesMonth); renderSalesPage();
				} else if (page === 'dashboard' && typeof refreshDashboardView === 'function') {
					refreshDashboardView();
				} else if (page === 'reports' && typeof renderReportsData === 'function') {
					renderReportsData();
				}
				broadcastRemoteSyncRefresh();

				// Load remaining keys for other pages in the background
				const remainingKeys = ['ww_raw_materials','ww_finished_products','ww_production_batches',
					'ww_daily_production','ww_purchase_data_v2','ww_accounting_data_v2','ww_record_vault','ww_tax_records',
					'ww_cost_centre_budgets','ww_bom_data','ww_equipment','ww_market_yearly_values',
					LAST_DATA_UPDATE_KEY, SALES_ADD_AUDIT_KEY, PRIVILEGED_ACTION_AUDIT_KEY,
				].filter((k) => !priorityKeys.includes(k));
				if (remainingKeys.length) loadBulkFromServer(remainingKeys).catch(() => {});
			} catch (_e) { console.warn('[Init] Background sync failed:', _e); }
		})();
	}

	// ── SSE: instant cross-device sync ──
	if (authenticated && isOpsPage && !window.__wwLiveSyncConnected) {
		window.__wwLiveSyncConnected = true;
		const handleRealtimeUpdate = async (payload) => {
				const force = !!(payload && payload.__force);
				if (!force && !shouldProcessRealtimePayload(payload)) return;
				const changedKey = String(payload && payload.key || '').trim();
				if (window.__wwRemoteSyncInFlight) {
					window.__wwRemoteSyncQueued = true;
					if (changedKey) window.__wwRemoteSyncQueuedKey = changedKey;
					return;
				}
			window.__wwRemoteSyncInFlight = true;
			try {
					if (changedKey === 'ww_equipment') {
						await refreshEquipmentFromServerAuthoritative();
						emitStorageKeyChange('ww_equipment');
						broadcastRemoteSyncRefresh();
						window.__wwLastSyncMs = Date.now();
						document.dispatchEvent(new Event('ww-refresh-page'));
						return;
					}
				if (changedKey === 'ww_inventory_months') {
					await loadFromServerForceFresh(changedKey);
					emitStorageKeyChange(changedKey);
				}
				if (/^ww_inventory_\d{4}-\d{2}$/.test(changedKey)) {
					await loadFromServerForceFresh(changedKey);
					emitStorageKeyChange(changedKey);
				}
				flushPendingSalesSyncToServer().catch(() => {});
				await pullRemoteDataAndRefreshUi();
				document.dispatchEvent(new Event('ww-refresh-page'));
			} catch (_e) {
				/* noop */
			} finally {
				window.__wwRemoteSyncInFlight = false;
				if (window.__wwRemoteSyncQueued) {
					const queuedKey = String(window.__wwRemoteSyncQueuedKey || '').trim();
					window.__wwRemoteSyncQueued = false;
					window.__wwRemoteSyncQueuedKey = '';
					setTimeout(() => {
						handleRealtimeUpdate({ key: queuedKey, __force: true });
					}, 0);
				}
			}
		};

		const connectSocket = async () => {
			if (window.__wwSocketConnected) return;
			if (typeof window.io !== 'function') {
				await new Promise((resolve) => {
					const existing = document.querySelector('script[data-ww-socketio="1"]');
					if (existing) {
						existing.addEventListener('load', () => resolve(), { once: true });
						existing.addEventListener('error', () => resolve(), { once: true });
						return;
					}
					const script = document.createElement('script');
					script.src = (API_BASE || '') + '/socket.io/socket.io.js';
					script.async = true;
					script.dataset.wwSocketio = '1';
					script.onload = () => resolve();
					script.onerror = () => resolve();
					document.head.appendChild(script);
				});
			}
			if (typeof window.io !== 'function') return;
			if (window.__wwSocket) {
				try { window.__wwSocket.close(); } catch (_e) { /* noop */ }
			}
			const socket = window.io(API_BASE || undefined, {
				withCredentials: true,
				transports: ['websocket', 'polling'],
			});
			window.__wwSocket = socket;
			socket.on('connect', () => { window.__wwSocketConnected = true; });
			socket.on('disconnect', () => { window.__wwSocketConnected = false; });
			socket.on('data_updated', handleRealtimeUpdate);
		};

		const connectSse = () => {
			if (window.__wwSseSource) { try { window.__wwSseSource.close(); } catch (_e) {} }
			// EventSource can't send custom headers, so the token (needed since
			// this connects cross-domain and the session cookie may be blocked
			// as third-party) is passed as a query param instead — the server's
			// /api/live-updates route accepts it that way specifically for this.
			const liveUpdatesToken = getAuthToken();
			const liveUpdatesUrl = API_BASE + '/api/live-updates' + (liveUpdatesToken ? ('?token=' + encodeURIComponent(liveUpdatesToken)) : '');
			const es = new EventSource(liveUpdatesUrl, { withCredentials: true });
			window.__wwSseSource = es;
			es.addEventListener('data_updated', handleRealtimeUpdate);
			es.onerror = () => {
				try { es.close(); } catch (_e) {}
				window.__wwSseSource = null;
				window.__wwLiveSyncConnected = false;
				setTimeout(() => { if (!window.__wwLiveSyncConnected) connectSse(); }, 5000);
			};
		};
		connectSse();
		connectSocket().catch(() => {});
		document.addEventListener('visibilitychange', async () => {
			if (!document.hidden) {
				try {
					await pullRemoteDataAndRefreshUi();
					document.dispatchEvent(new Event('ww-refresh-page'));
				} catch (_e) {}
			}
		});
		// ── Realtime poller: the reliable sync path on serverless hosting ──
		// Socket.IO and SSE are wired up above as a "best effort, sometimes
		// instant" channel, but on Vercel (and any horizontally-scaled
		// serverless host) neither can be trusted as the primary sync path:
		//   - Socket.IO never actually connects in that environment (the
		//     serverless entrypoint invokes the plain Express app, not the
		//     http.Server the Socket.IO instance is attached to).
		//   - An SSE connection genuinely opens, but the list of "who's
		//     listening" lives in that one serverless instance's memory —
		//     a write handled by a different instance has no way to reach it.
		//     window.__wwSseSource being truthy therefore does NOT mean
		//     updates from other devices are actually arriving.
		// This poller used to skip itself whenever an SSE object existed,
		// which meant it almost never ran — that's why a status change made
		// on one device (e.g. marking equipment faulty) could sit invisible
		// on another device indefinitely instead of catching up within
		// seconds. It now only defers to Socket.IO, which — if it's ever
		// genuinely connected (e.g. a future non-serverless deployment) — is
		// a reliable same-process channel worth trusting.
		if (!window.__wwRealtimePoller) {
			window.__wwRealtimePoller = setInterval(async () => {
				if (document.hidden) return;
				if (window.__wwSocketConnected) return;
				try {
					await pullRemoteDataAndRefreshUi();
					document.dispatchEvent(new Event('ww-refresh-page'));
				} catch (_e) { /* noop */ }
			}, 8000);
		}
	}

	// After all pages render, hide edit/delete in dynamic content for restricted roles
	if (document.body.classList.contains('role-restricted')) {
		const observer = new MutationObserver(() => {
			document.querySelectorAll('.btn-edit, .btn-delete, [data-action="edit"], [data-action="delete"]').forEach((btn) => {
				btn.style.display = 'none';
			});
		});
		observer.observe(document.querySelector('.ops-main') || document.body, { childList: true, subtree: true });
	}
});