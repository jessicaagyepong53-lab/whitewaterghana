require('dotenv').config();

const mongoose = require('mongoose');

const path = require('path');

const crypto = require('crypto');

const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');

const cookieParser = require('cookie-parser');

const express = require('express');

const http = require('http');

const multer = require('multer');

const { Server } = require('socket.io');

const {
  validateLedgerPostings,
  stampLedgerActor,
} = require('./server/ledger-controls');
const {
  validateApprovalDecision,
  normalizeClosedPeriods,
  activeClosedPeriods,
} = require('./server/p1-controls');

const {

  connectDB,

  nowIso,

  computeInventoryStatus,

  refreshCustomerStats,

  refreshInventoryStatuses,

  getGridFSBucket,

  isValidObjectId,

  toObjectId,

  User,

  Session,

  Customer,

  Vendor,

  InventoryItem,

  Machine,

  ProductionBatch,

  SalesOrder,

  Invoice,

  PurchaseOrder,

  AccountingEntry,

  Approval,

  StoreCustomer,

  StoreOrder,

  StoreProduct,

  StoreSession,

  FactoryEquipment,

  AppData,

  TrashBin,

  UserRightsAudit,

  ActivityLog,

  StaffAction,

} = require('./server/db');

const { mountAssistantRoutes } = require('./server/assistant');
const { mountQuarterlyReportRoutes } = require('./server/quarterly-reports');

const app = express();

const server = http.createServer(app);

const io = new Server(server, {

  cors: { origin: true, credentials: true },

});

const rootDir = __dirname;

const PORT = process.env.PORT || 5000;

const SESSION_COOKIE = 'ww_session';

const SESSION_AGE_MS = 1000 * 60 * 60 * 12;

const OPS_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;

const DEV_EMAIL = 'naanabrenda52@gmail.com';

const HIDDEN_EMAILS = [DEV_EMAIL, 'supervisor24@whitewaterghana.com'];

const SPECIAL_ACCESS_OVERRIDES = {

  [DEV_EMAIL]: ['ceo', 'supervisor'],

};

function defaultCanEditDeleteForRole(role) {
  const normalized = String(role || '').trim().toLowerCase();
  return ['ceo', 'manager'].includes(normalized);
}

function resolveCanEditDelete(userLike) {
  const role = String(userLike && userLike.role || '').trim().toLowerCase();
  if (role === 'ceo' || role === 'manager') return true;
  const explicit = userLike && (typeof userLike.canEditDelete === 'boolean'
    ? userLike.canEditDelete
    : (typeof userLike.can_edit_delete === 'boolean' ? userLike.can_edit_delete : undefined));
  if (typeof explicit === 'boolean') return explicit;
  return defaultCanEditDeleteForRole(role);
}



function cookieOpts(maxAge) {

  const opts = { httpOnly: true, maxAge };

  // Frontend (Vercel) and API (Render) are different domains in production,
  // so every authenticated request is now genuinely cross-site. SameSite=Lax
  // silently drops the cookie on cross-site requests — no CORS setting can
  // override that, it's enforced at the browser's cookie-storage layer — so
  // production needs SameSite=None, which in turn requires Secure (both
  // platforms are HTTPS-only, so that's already satisfied). Local dev stays
  // on Lax since it's same-origin there and typically plain HTTP.
  if (IS_PROD) {
    opts.sameSite = 'none';
    opts.secure = true;
  } else {
    opts.sameSite = 'lax';
  }

  return opts;

}



const RESOURCE_RULES = {

  users: ['ceo', 'manager'],

  customers: ['ceo', 'manager', 'supervisor', 'staff'],

  vendors: ['ceo', 'manager', 'supervisor', 'staff'],

  inventory: ['ceo', 'manager', 'supervisor', 'staff'],

  machines: ['ceo', 'manager', 'supervisor', 'staff'],

  production: ['ceo', 'manager'],

  sales: ['ceo', 'manager', 'supervisor', 'staff'],

  invoices: ['ceo', 'manager', 'supervisor', 'staff'],

  accounting: ['ceo', 'manager'],

  approvals: ['ceo', 'manager'],

  reports: ['ceo', 'manager'],

  vault: ['ceo', 'manager'],

  dashboard: ['ceo', 'manager'],

  purchaseOrders: ['ceo', 'manager', 'supervisor', 'staff'],

};



app.use(express.json({ limit: '2mb' }));

app.use(express.urlencoded({ extended: true, limit: '2mb' }));

app.use(cookieParser());

if (IS_PROD) app.set('trust proxy', 1);



app.use((req, res, next) => {

  const origin = req.headers.origin;

  if (origin) {

    res.header('Access-Control-Allow-Origin', origin);

    res.header('Access-Control-Allow-Credentials', 'true');

    // Frontend (Vercel) and API (Render) are different origins now, so
    // preflight requests are real for the first time. Content-Type alone
    // used to be enough because same-origin requests never trigger a
    // preflight — but this app sends several custom headers
    // (x-idempotency-key, x-batch-id, x-ww-automation, x-ww-source-instance)
    // that the browser will block unless explicitly allow-listed here.
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-idempotency-key, x-batch-id, x-ww-automation, x-ww-source-instance');

    res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');

  }

  if (req.method === 'OPTIONS') return res.sendStatus(204);

  next();

});



app.use('/src', express.static(path.join(rootDir, 'src')));

app.use('/pages', express.static(path.join(rootDir, 'pages')));

app.use('/images', express.static(path.join(rootDir, 'images')));

app.use(express.static(rootDir, { index: false }));



app.get('/', (_req, res) => {

  res.sendFile(path.join(rootDir, 'login.html'));

});



app.get('/store', (_req, res) => {

  res.sendFile(path.join(rootDir, 'store.html'));

});

// Convenience aliases so the vault page can be opened from root URLs too.
app.get(['/vault', '/vault.html'], (_req, res) => {

  res.sendFile(path.join(rootDir, 'pages', 'vault.html'));

});



/* ═══════════════════════════════════════════════

   HELPERS

   ═══════════════════════════════════════════════ */



function createError(status, message) {

  const error = new Error(message);

  error.status = status;

  return error;

}



function requireFields(body, fields) {

  for (const field of fields) {

    if (body[field] === undefined || body[field] === null || body[field] === '') {

      throw createError(400, `${field} is required`);

    }

  }

}



// Short-lived in-memory cache for session lookups. Every request — even just

// loading a page — passes through attachUser, which previously meant a fresh

// MongoDB round trip on every single API call. A handful of seconds of

// staleness is an acceptable trade for cutting that database load way down,

// especially with two deployments (Render + Vercel) sharing one cluster.

// Entries are cleared explicitly on logout/password-reset so a revoked

// session can't be served from cache past that point.

const SESSION_CACHE_TTL_MS = 8000;

const sessionCache = new Map(); // token -> { value, expiresAtMs }



function cacheSession(token, value) {

  sessionCache.set(token, { value, expiresAtMs: Date.now() + SESSION_CACHE_TTL_MS });

}



function clearCachedSession(token) {

  if (token) sessionCache.delete(token);

}



function clearCachedSessionsForUser(userId) {

  const idStr = String(userId || '');

  if (!idStr) return;

  for (const [token, entry] of sessionCache.entries()) {

    if (entry && entry.value && String(entry.value.id) === idStr) sessionCache.delete(token);

  }

}



async function getSession(token) {

  if (!token) return null;



  const cached = sessionCache.get(token);
  if (cached
    && cached.expiresAtMs > Date.now()
    && Date.parse(cached.value.expiresAt) > Date.now()
    && Date.parse(cached.value.absoluteExpiresAt) > Date.now()) {
    return cached.value;
  }



  const session = await Session.findOne({ token }).populate('user_id');

  if (!session || !session.user_id) {

    sessionCache.delete(token);

    return null;

  }



  const absoluteExpiresAtMs = Date.parse(session.createdAt) + SESSION_AGE_MS;
  if (Date.parse(session.expires_at) < Date.now() || absoluteExpiresAtMs < Date.now()) {
    await Session.deleteOne({ token });
    sessionCache.delete(token);
    return null;

  }



  const u = session.user_id;

  const value = {

    token: session.token,
    expiresAt: session.expires_at,
    absoluteExpiresAt: new Date(absoluteExpiresAtMs).toISOString(),
    id: u._id,

    name: u.name,

    email: u.email,

    role: u.role,
  canEditDelete: resolveCanEditDelete(u),

    status: u.status,

    lastLogin: u.last_login,

  };

  cacheSession(token, value);

  return value;

}



function extractBearerToken(headerValue) {
  if (!headerValue) return null;
  const match = /^Bearer\s+(.+)$/i.exec(String(headerValue).trim());
  return match ? match[1].trim() : null;
}

async function attachUser(req, _res, next) {

  // Ops sessions use Bearer tokens so credentials remain scoped to a tab.
  // EventSource can't send custom headers, so /api/live-updates also accepts
  // its token as a query parameter.
  const headerToken = extractBearerToken(req.headers.authorization);
  const queryToken = (req.path === '/api/live-updates' && typeof req.query.token === 'string') ? req.query.token : null;
  const token = headerToken || queryToken;

  req.user = await getSession(token);

  next();

}



function ensureAuthenticated(req, _res, next) {

  if (!req.user) {

    next(createError(401, 'Authentication required'));

    return;

  }

  next();

}



function ensureRole(resourceKey) {

  return (req, _res, next) => {

    const allowedRoles = RESOURCE_RULES[resourceKey];

    if (!allowedRoles) { next(); return; }

    if (!req.user) {

      next(createError(403, 'You do not have access to this module'));

      return;

    }



    const overrideRoles = SPECIAL_ACCESS_OVERRIDES[String(req.user.email || '').toLowerCase()] || [];

    const effectiveRoles = Array.from(new Set([req.user.role, ...overrideRoles]));

    const allowed = allowedRoles.some((role) => effectiveRoles.includes(role));

    if (!allowed) {

      next(createError(403, 'You do not have access to this module'));

      return;

    }

    next();

  };

}



function padCode(number) {

  return String(number).padStart(3, '0');

}



async function nextCode(Model, field, prefix) {

  const year = new Date().getFullYear();

  // Sort by the code field descending and take only the last one — avoids

  // a full collection scan and is safe under concurrent requests since

  // MongoDB returns the highest existing code rather than a stale in-memory max.

  const [latest] = await Model.find({}, field).sort({ [field]: -1 }).limit(1).lean();

  if (!latest) return `${prefix}-${year}-${padCode(1)}`;



  const parts = String(latest[field] || '').split('-');

  const num = Number(parts[parts.length - 1]);

  const maxSuffix = Number.isFinite(num) ? num : 0;

  return `${prefix}-${year}-${padCode(maxSuffix + 1)}`;

}

function extractIdempotencyKey(req) {
  const headerKey = String(req.get('x-idempotency-key') || '').trim();
  if (headerKey) return headerKey;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const bodyKey = String(body.idempotencyKey || body.clientTxnId || body.client_txn_id || '').trim();
  return bodyKey;
}

function buildIdempotencyStorageKey(scope, actorId, idemKey) {
  return `ww_idem_${scope}_${String(actorId || 'anonymous')}_${idemKey}`;
}

async function beginIdempotentRequest(scope, actorId, idemKey) {
  const normalizedKey = String(idemKey || '').trim();
  if (!normalizedKey) return { enabled: false };

  const storageKey = buildIdempotencyStorageKey(scope, actorId, normalizedKey);
  const insertResult = await AppData.updateOne(
    { key: storageKey },
    {
      $setOnInsert: {
        key: storageKey,
        data: {
          status: 'pending',
          scope,
          actorId: String(actorId || ''),
          idempotencyKey: normalizedKey,
          createdAt: nowIso(),
        },
      },
    },
    { upsert: true }
  );

  const inserted = !!(insertResult && (insertResult.upsertedCount === 1 || insertResult.upsertedId));
  if (inserted) {
    return { enabled: true, storageKey, idempotencyKey: normalizedKey, state: 'acquired' };
  }

  const existing = await AppData.findOne({ key: storageKey }).lean();
  const existingData = existing && existing.data && typeof existing.data === 'object' ? existing.data : {};
  if (existingData.status === 'completed' && existingData.response) {
    return {
      enabled: true,
      storageKey,
      idempotencyKey: normalizedKey,
      state: 'replay',
      response: existingData.response,
    };
  }

  return {
    enabled: true,
    storageKey,
    idempotencyKey: normalizedKey,
    state: 'pending',
  };
}

async function completeIdempotentRequest(handle, responsePayload) {
  if (!handle || !handle.enabled) return;
  await AppData.updateOne(
    { key: handle.storageKey },
    {
      key: handle.storageKey,
      data: {
        status: 'completed',
        idempotencyKey: handle.idempotencyKey,
        completedAt: nowIso(),
        response: responsePayload,
      },
    },
    { upsert: true }
  );
}

async function releaseIdempotentRequest(handle) {
  if (!handle || !handle.enabled) return;
  if (handle.state !== 'acquired') return;
  await AppData.deleteOne({ key: handle.storageKey });
}



async function getInventoryByName(name) {

  return InventoryItem.findOne({ name }).lean();

}



async function adjustInventoryQuantity(name, quantityChange) {

  const item = await getInventoryByName(name);

  if (!item) return;

  const quantity = Math.max(0, Number(item.quantity) + Number(quantityChange));

  const timestamp = nowIso();

  await InventoryItem.updateOne({ _id: item._id }, {

    quantity,

    status: computeInventoryStatus(quantity, item.reorder_level),

    last_updated: timestamp,

  });

}



async function createAccountingEntry(type, category, amount, description, entryDate) {

  await AccountingEntry.create({ type, category, amount, entry_date: entryDate, description });

}

function getActivityBatchId(req) {

  if (req && req.__activityBatchId) return req.__activityBatchId;

  const headerBatch = String(req && req.get && req.get('x-batch-id') || '').trim();

  const body = req && req.body && typeof req.body === 'object' ? req.body : {};

  const bodyBatch = String(body.batchId || body.batch_id || '').trim();

  const value = headerBatch || bodyBatch || crypto.randomUUID();

  if (req) req.__activityBatchId = value;

  return value;

}

function toActivityEntityType(entityType) {

  const raw = String(entityType || '').trim();

  if (!raw) return 'record';

  const map = {

    users: 'user',

    customers: 'customer',

    vendors: 'vendor',

    inventory: 'inventory',
    finishedProducts: 'finishedProduct',

    machines: 'machine',

    production: 'production',

    sales: 'sale',

    invoices: 'invoice',

    purchaseOrders: 'purchaseOrder',

    accounting: 'accountingEntry',

    approvals: 'approval',

    equipment: 'equipment',

    taxRecords: 'taxRecord',

    recordVaultFile: 'recordVaultFile',

    recordVaultFolder: 'recordVaultFolder',

    storeOrder: 'storeOrder',

  };

  return map[raw] || raw;

}

function toActivityEntityId(entityId) {

  const raw = String(entityId || '').trim();

  if (!raw) return null;

  if (isValidObjectId(raw)) return toObjectId(raw);

  return raw;

}

function isHumanBusinessAction(req) {

  if (!req || !req.user) return false;

  const automated = String(req.get('x-ww-automation') || '').trim().toLowerCase();

  if (automated === '1' || automated === 'true') return false;

  return true;

}

function toStaffActionName(action) {

  const value = String(action || '').trim().toLowerCase();

  if (value === 'create') return 'add';

  if (value === 'update') return 'edit';

  if (value === 'delete') return 'delete';

  return '';

}

function toStaffModuleFromEntityType(entityType) {

  const key = String(entityType || '').trim();

  const map = {

    users: 'Users',

    customers: 'Customers',

    vendors: 'Vendors',

    inventory: 'Raw Materials',
    finishedProducts: 'Finished Products',

    machines: 'Machines',

    production: 'Production',

    sales: 'Sales',

    invoices: 'Invoices',

    purchaseOrders: 'Purchase Orders',

    accounting: 'Accounting',

    taxRecords: 'Tax Records',

    equipment: 'Factory Equipment',

    recordVaultFile: 'Record Vault',

    recordVaultFolder: 'Record Vault',

    storeOrder: 'Store Orders',
    month: 'Months',
    bom: 'Bill of Materials',
    budget: 'Cost Centre Budgets',
    report: 'Reports',

  };

  return map[key] || map[toActivityEntityType(key)] || 'General';

}

function toResourceKeyFromEntityType(entityType) {

  const key = String(entityType || '').trim();

  const map = {

    users: 'users',

    customers: 'customers',

    vendors: 'vendors',

    inventory: 'inventory',
    finishedProducts: 'inventory',

    machines: 'machines',

    production: 'production',

    sales: 'sales',

    invoices: 'invoices',

    purchaseOrders: 'purchaseOrders',

    accounting: 'accounting',

    taxRecords: 'accounting',

    equipment: 'machines',

    recordVaultFile: 'vault',

    recordVaultFolder: 'vault',

    storeOrder: 'invoices',

  };

  return map[key] || '';

}

function hasModuleRightsForUser(user, resourceKey) {

  if (!user) return false;

  const key = String(resourceKey || '').trim();

  if (!key) return false;

  const allowedRoles = RESOURCE_RULES[key];

  if (!Array.isArray(allowedRoles) || !allowedRoles.length) return false;

  const baseRole = String(user.role || '').trim().toLowerCase();

  const overrideRoles = SPECIAL_ACCESS_OVERRIDES[String(user.email || '').toLowerCase()] || [];

  const effectiveRoles = Array.from(new Set([baseRole, ...overrideRoles]));

  return allowedRoles.some((role) => effectiveRoles.includes(role));

}

function normalizeStaffChanges(changesInput) {

  const rows = Array.isArray(changesInput) ? changesInput : [];

  return rows

    .filter((row) => row && typeof row === 'object')

    .map((row) => ({

      field: String(row.field || '').trim(),

      oldValue: row.oldValue,

      newValue: row.newValue,

    }))

    .filter((row) => row.field);

}

function areChangeValuesEqual(a, b) {

  if (a === b) return true;

  return JSON.stringify(a) === JSON.stringify(b);

}

function collectChangedFields(specs) {

  const rows = Array.isArray(specs) ? specs : [];

  const changes = [];

  for (const row of rows) {

    if (!row || typeof row !== 'object') continue;

    const field = String(row.field || '').trim();

    if (!field) continue;

    if (areChangeValuesEqual(row.oldValue, row.newValue)) continue;

    changes.push({ field, oldValue: row.oldValue, newValue: row.newValue });

  }

  return changes;

}

function summarizeStaffActionGroup(group) {

  const rows = Array.isArray(group && group.rows) ? group.rows : [];

  if (!rows.length) return 'No actions logged';

  const actions = Array.from(new Set(rows.map((row) => String(row.action || '').trim().toLowerCase()).filter(Boolean)));

  const modules = Array.from(new Set(rows.map((row) => String(row.module || '').trim()).filter(Boolean)));

  const count = rows.length;

  const actionWord = actions.length === 1

    ? (actions[0] === 'add' ? 'added' : actions[0] === 'edit' ? 'edited' : 'deleted')

    : 'updated';

  const moduleLabel = modules.length === 1 ? modules[0] : 'Multiple Modules';

  const itemLabel = count === 1 ? 'record' : 'records';

  return `${count} ${itemLabel} ${actionWord} in ${moduleLabel}`;

}

function summarizeStaffChanges(changes) {

  const rows = normalizeStaffChanges(changes);

  if (!rows.length) return '';

  return rows

    .slice(0, 4)

    .map((row) => `${row.field}: ${String(row.oldValue ?? 'empty')} -> ${String(row.newValue ?? 'empty')}`)

    .join('; ');

}

async function logStaffAction({ req, action, entityType, entityId, batchId, changes }) {

  if (!isHumanBusinessAction(req)) return;

  const user = req.user;

  if (!user) return;

  const userId = toActivityEntityId(user.id || user._id);

  let userForRights = user;

  if (userId && isValidObjectId(String(userId))) {

    const freshUser = await User.findById(userId).lean();

    if (freshUser) {

      userForRights = {

        ...user,

        role: freshUser.role,

        email: freshUser.email,

        canEditDelete: resolveCanEditDelete(freshUser),

      };

    }

  }

  const role = String(userForRights.role || '').trim().toLowerCase();

  if (!['staff', 'supervisor'].includes(role)) return;

  const actionName = toStaffActionName(action);

  if (!actionName) return;

  // Everything a supervisor or staff member does is recorded, including actions done without edit rights.



  const cleanChanges = actionName === 'edit' ? normalizeStaffChanges(changes) : [];

  await StaffAction.create({

    action: actionName,

    module: toStaffModuleFromEntityType(entityType),

    entityType: String(toActivityEntityType(entityType) || '').trim(),

    recordId: toActivityEntityId(entityId),

    ...(cleanChanges.length ? { changes: cleanChanges } : {}),

    batchId: String(batchId || getActivityBatchId(req)).trim() || null,

    userId,

    userName: String(userForRights.name || userForRights.email || '').trim() || 'Unknown',

    userRole: role,

    timestamp: new Date(),

  });

}

// Cheap, dependency-free content hash — good enough to give repeated-content
// rows a stable-ish entityId for the activity log without needing a real id
// field (accounting ledger/cashbook/salary/asset rows don't have one).
function hashRecordContent(record) {

  const str = JSON.stringify(record == null ? '' : record);

  let hash = 0;

  for (let i = 0; i < str.length; i += 1) {

    hash = (hash * 31 + str.charCodeAt(i)) | 0;

  }

  return 'h' + Math.abs(hash).toString(36);

}

// Diffs two arrays of plain-object rows by content (not by id, since many
// AppData-backed sub-arrays — accounting ledger/cashbook/salaries/assets in
// particular — don't carry a stable id field). A row present in both arrays
// the same number of times nets out as unchanged; a net increase in a given
// row's count logs that many 'create' entries, a net decrease logs that many
// 'delete' entries. In-place edits are therefore seen as a delete + create
// pair rather than a single 'update' — an accepted approximation so that
// adds/removes on these pages are visible in the activity feed at all.
async function logContentDiffActivity({ req, entityType, previousArr, nextArr, batchId }) {
  const prev = Array.isArray(previousArr) ? previousArr : [];
  const next = Array.isArray(nextArr) ? nextArr : [];
  if (!prev.length && !next.length) return;
  const tally = (rows) => {
    const counts = new Map();
    rows.forEach((row) => { const key = JSON.stringify(row); counts.set(key, (counts.get(key) || 0) + 1); });
    return counts;
  };
  const prevCounts = tally(prev);
  const nextCounts = tally(next);
  const removed = [];
  const added = [];
  for (const key of new Set([...prevCounts.keys(), ...nextCounts.keys()])) {
    const delta = (nextCounts.get(key) || 0) - (prevCounts.get(key) || 0);
    if (delta > 0) { const row = next.find((r) => JSON.stringify(r) === key); for (let i = 0; i < delta; i += 1) added.push(row); }
    if (delta < 0) { const row = prev.find((r) => JSON.stringify(r) === key); for (let i = 0; i < -delta; i += 1) removed.push(row); }
  }
  // A record without an id that was edited appears as one removed + one added row.
  // Pair rows that are mostly identical so it is logged as ONE update, not a delete + add.
  const similarity = (a, b) => {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return 0;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    if (keys.size < 3) return 0;
    let same = 0;
    keys.forEach((k) => { if (JSON.stringify(a[k]) === JSON.stringify(b[k])) same += 1; });
    return same / keys.size;
  };
  const leftover = removed.slice();
  const pairs = [];
  const created = [];
  for (const row of added) {
    let bestIndex = -1;
    let best = 0;
    leftover.forEach((old, index) => { const score = similarity(old, row); if (score > best) { best = score; bestIndex = index; } });
    if (bestIndex >= 0 && best >= 0.6) pairs.push([leftover.splice(bestIndex, 1)[0], row]);
    else created.push(row);
  }
  const seen = new Map();
  const nextId = (row) => {
    const base = hashRecordContent(row);
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return `${base}-${n}`;
  };
  for (const [oldRow, newRow] of pairs) {
    const fields = Array.from(new Set([...Object.keys(oldRow), ...Object.keys(newRow)]));
    const changes = collectChangedFields(fields.map((field) => ({ field, oldValue: oldRow[field], newValue: newRow[field] }))).slice(0, 8);
    await logActivity({ req, action: 'update', entityType, entityId: nextId(newRow), batchId, changes });
  }
  for (const row of created) await logActivity({ req, action: 'create', entityType, entityId: nextId(row), batchId });
  for (const row of leftover) await logActivity({ req, action: 'delete', entityType, entityId: nextId(row), batchId });
}

// Diffs two arrays of rows. When every row has a unique, non-empty id this logs
// proper create / update (with the changed fields) / delete entries, so an edit
// shows as "updated" instead of a delete + add pair. Rows without usable ids
// fall back to the content diff above.
async function logIdOrContentDiffActivity({ req, entityType, previousArr, nextArr, batchId, ignoreFields }) {
  const prev = Array.isArray(previousArr) ? previousArr : [];
  const next = Array.isArray(nextArr) ? nextArr : [];
  if (!prev.length && !next.length) return;
  const idOf = (row) => String(row && typeof row === 'object' && row.id != null ? row.id : '').trim();
  const usable = (rows) => {
    const ids = rows.map(idOf);
    return ids.every(Boolean) && new Set(ids).size === ids.length;
  };
  if (!usable(prev) || !usable(next)) {
    return logContentDiffActivity({ req, entityType, previousArr: prev, nextArr: next, batchId });
  }
  const skip = new Set(['id', '_id', 'createdAt', 'updatedAt', 'lastUpdated', 'last_updated', ...(ignoreFields || [])]);
  const prevMap = new Map(prev.map((row) => [idOf(row), row]));
  const nextMap = new Map(next.map((row) => [idOf(row), row]));
  for (const [id, row] of nextMap) {
    const before = prevMap.get(id);
    if (!before) {
      await logActivity({ req, action: 'create', entityType, entityId: id, batchId });
      continue;
    }
    const fields = Array.from(new Set([...Object.keys(before), ...Object.keys(row)])).filter((f) => !skip.has(f));
    const changes = collectChangedFields(fields.map((field) => ({ field, oldValue: before[field], newValue: row[field] }))).slice(0, 8);
    if (changes.length) {
      await logActivity({ req, action: 'update', entityType, entityId: id, batchId, changes });
    }
  }
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id)) await logActivity({ req, action: 'delete', entityType, entityId: id, batchId });
  }
}
// One log entry per top-level entry of an object that changed (e.g. one product's BOM).
async function logObjectChangeActivity({ req, entityType, previousObj, nextObj, batchId }) {
  const prev = previousObj && typeof previousObj === 'object' && !Array.isArray(previousObj) ? previousObj : {};
  const next = nextObj && typeof nextObj === 'object' && !Array.isArray(nextObj) ? nextObj : {};
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const name of keys) {
    const a = JSON.stringify(prev[name] === undefined ? null : prev[name]);
    const b = JSON.stringify(next[name] === undefined ? null : next[name]);
    if (a === b) continue;
    const action = !(name in prev) ? 'create' : (!(name in next) ? 'delete' : 'update');
    await logActivity({ req, action, entityType, entityId: name, batchId });
  }
}

// Sign-ins and password changes are recorded as "security" events. They are kept out of the
// dashboard's business-activity line (so they never push real business activity off it) and are
// available from /api/security-log for the CEO and managers.
async function logSecurityEvent({ userName, userRole, event, subject }) {
  try {
    const name = String(userName || '').trim();
    const role = String(userRole || '').trim();
    if (!name || !role) return;
    await ActivityLog.create({
      action: 'update',
      entityType: 'security',
      module: 'Security',
      entityId: String(subject || event || 'event'),
      details: String(event || '').trim(),
      changes: [],
      batchId: `sec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      userName: name,
      userRole: role,
      timestamp: new Date(),
    });
  } catch (_securityLogErr) { /* never block sign-in or a password change */ }
}

// Audit evidence is retained by default. Set ACTIVITY_KEEP_LATEST_ONLY=true only for a
// deliberately configured retention policy; never for normal audit operation.
// Security events (sign-ins, password changes) are never pruned here. Entries from the last 30 seconds
// are left alone so an activity that is still being written is never cut in half.
const ACTIVITY_KEEP_LATEST_ONLY = String(process.env.ACTIVITY_KEEP_LATEST_ONLY || 'false').toLowerCase() === 'true';
const ACTIVITY_PRUNE_GRACE_MS = 30 * 1000;
let lastPrunedActivityBatch = null;
async function pruneOlderActivity(currentBatchId) {
  if (!ACTIVITY_KEEP_LATEST_ONLY || !currentBatchId || lastPrunedActivityBatch === currentBatchId) return;
  lastPrunedActivityBatch = currentBatchId;
  try {
    await ActivityLog.deleteMany({
      entityType: { $ne: 'security' },
      batchId: { $ne: currentBatchId },
      timestamp: { $lt: new Date(Date.now() - ACTIVITY_PRUNE_GRACE_MS) },
    });
  } catch (_pruneErr) { /* pruning must never block a save */ }
}

async function logActivity({ req, action, entityType, entityId, batchId, changes, details }) {

  if (!isHumanBusinessAction(req)) return;

  const normalizedAction = String(action || '').trim().toLowerCase();

  if (!['create', 'update', 'delete'].includes(normalizedAction)) return;

  const userName = String(req.user.name || req.user.email || '').trim();

  const userRole = String(req.user.role || '').trim();

  if (!userName || !userRole) return;

  await ActivityLog.create({

    action: normalizedAction,

    entityType: toActivityEntityType(entityType),

    module: toStaffModuleFromEntityType(entityType),

    entityId: toActivityEntityId(entityId),

    details: String(details || '').trim(),

    changes: normalizeStaffChanges(changes),

    batchId: String(batchId || getActivityBatchId(req)).trim() || getActivityBatchId(req),

    userName,

    userRole,

    timestamp: new Date(),

  });

  await pruneOlderActivity(String(batchId || getActivityBatchId(req)).trim() || getActivityBatchId(req));
  await logStaffAction({ req, action: normalizedAction, entityType, entityId, batchId, changes });

}

function activityPastTense(action) {

  const value = String(action || '').trim().toLowerCase();

  if (value === 'create') return 'added';

  if (value === 'update') return 'updated';

  if (value === 'delete') return 'deleted';

  return 'updated';

}

function pluralizeEntityType(entityType, count) {

  const noun = String(entityType || 'record').trim();

  if (count === 1) return noun;

  if (noun.endsWith('s')) return `${noun}es`;

  if (noun.endsWith('y') && !/[aeiou]y$/i.test(noun)) return `${noun.slice(0, -1)}ies`;

  return `${noun}s`;

}

function humanizeEntityType(entityType) {

  const text = String(entityType || '').trim();

  if (!text) return 'record';

  return text

    .replace(/([a-z])([A-Z])/g, '$1 $2')

    .replace(/[_-]+/g, ' ')

    .toLowerCase();

}

function isSaleLikeEntityType(entityType) {

  const text = String(entityType || '').trim().toLowerCase();

  return text === 'sale' || text === 'sales' || text === 'invoice' || text === 'invoices';

}

function formatActivityTimestamp(value) {

  const stamp = new Date(value || Date.now());

  if (Number.isNaN(stamp.getTime())) return '';

  return stamp.toLocaleString('en-GB', {

    day: '2-digit',

    month: 'short',

    year: 'numeric',

    hour: 'numeric',

    minute: '2-digit',

    hour12: true,

  });

}

function summarizeActivityBatch(group) {

  const rows = Array.isArray(group && group.rows) ? group.rows : [];

  const count = rows.length;

  if (count === 0) return '0 records updated';

  const users = Array.from(new Set(rows.map((row) => `${String(row.userName || '').trim()}|${String(row.userRole || '').trim()}`).filter(Boolean)));

  let actorText = 'Unknown User';

  if (users.length === 1) {

    const [userName, userRole] = users[0].split('|');

    actorText = `${userName || 'Unknown User'} (${(userRole || 'user').toUpperCase()})`;

  } else if (users.length > 1) {

    actorText = `${users.length} users`;

  }

  const actions = Array.from(new Set(rows.map((row) => String(row.action || '').trim().toLowerCase()).filter(Boolean)));

  const entityTypes = Array.from(new Set(rows.map((row) => String(row.entityType || '').trim()).filter(Boolean)));

  const sameAction = actions.length === 1;

  const sameEntity = entityTypes.length === 1;

  const actionText = sameAction ? activityPastTense(actions[0]) : 'updated';

  const entityText = sameEntity

    ? pluralizeEntityType(humanizeEntityType(entityTypes[0]), count)

    : (count === 1 ? 'record' : 'records');

  // For mixed entity batches (e.g. sale + invoice in one operation), show
  // a breakdown so totals are not mistaken for one entity type.
  let subjectText = `${count} ${entityText}`;

  const salesRows = rows.filter((row) => {

    const text = String(row && row.entityType || '').trim().toLowerCase();

    return text === 'sale' || text === 'sales';

  }).length;

  const invoiceRows = rows.filter((row) => {

    const text = String(row && row.entityType || '').trim().toLowerCase();

    return text === 'invoice' || text === 'invoices';

  }).length;

  const allRowsSaleLike = rows.every((row) => isSaleLikeEntityType(row && row.entityType));

  // One user action in this app often creates both a sales row and an invoice row.
  // Count it once as a sales business action instead of double-counting technical rows.
  if (allRowsSaleLike && sameAction) {

    const businessCount = Math.max(salesRows, invoiceRows) || count;

    subjectText = `${businessCount} ${pluralizeEntityType('sales record', businessCount)}`;

  }

  if (!sameEntity) {

    const byEntity = new Map();

    for (const row of rows) {

      const key = humanizeEntityType(row.entityType);

      byEntity.set(key, (byEntity.get(key) || 0) + 1);

    }

    if (byEntity.has('sale') || byEntity.has('sales') || byEntity.has('invoice') || byEntity.has('invoices')) {

      const saleCount = Number(byEntity.get('sale') || 0) + Number(byEntity.get('sales') || 0);

      const invCount = Number(byEntity.get('invoice') || 0) + Number(byEntity.get('invoices') || 0);

      const collapsed = Math.max(saleCount, invCount);

      byEntity.delete('sale');

      byEntity.delete('sales');

      byEntity.delete('invoice');

      byEntity.delete('invoices');

      if (collapsed > 0) byEntity.set('sales record', collapsed);

    }

    const parts = Array.from(byEntity.entries())

      .sort((a, b) => b[1] - a[1])

      .map(([entity, n]) => `${n} ${pluralizeEntityType(entity, n)}`);

    if (parts.length > 0) subjectText = parts.join(' + ');

  }

  const stamp = formatActivityTimestamp(group && group.timestamp);

  return `${subjectText} ${actionText} by ${actorText} at ${stamp}`;

}



/* ═══════════════════════════════════════════════

   getCollection  — returns plain objects

   ═══════════════════════════════════════════════ */



async function getCollection(resource) {

  switch (resource) {

    case 'users': {

      const rows = await User.find({ email: { $nin: HIDDEN_EMAILS } }).sort({ createdAt: -1 }).lean();

      return rows.map(r => ({

        id: r._id, name: r.name, email: r.email, role: r.role, status: r.status,
  canEditDelete: resolveCanEditDelete(r),
  rightsUpdatedBy: r.rights_updated_by || null,
  rightsUpdatedAt: r.rights_updated_at || null,

        lastLogin: r.last_login, createdAt: r.createdAt,

      }));

    }

    case 'customers': {

      const rows = await Customer.find().sort({ name: 1 }).lean();

      return rows.map(r => ({

        id: r._id, name: r.name, type: r.type, phone: r.phone, email: r.email, address: r.address,

        totalOrders: r.total_orders, outstanding: r.outstanding, status: r.status, createdAt: r.createdAt,

      }));

    }

    case 'vendors': {

      const rows = await Vendor.find().sort({ name: 1 }).lean();

      return rows.map(r => ({

        id: r._id, name: r.name, category: r.category, phone: r.phone, email: r.email, address: r.address,

        status: r.status, createdAt: r.createdAt,

      }));

    }

    case 'inventory': {

      const rows = await InventoryItem.find().sort({ category: 1, name: 1 }).lean();

      return rows.map(r => ({

        id: r._id, name: r.name, category: r.category, quantity: r.quantity, unit: r.unit,

        reorderLevel: r.reorder_level, unitCost: r.unit_cost, status: r.status,

        lastUpdated: r.last_updated, createdAt: r.createdAt,

      }));

    }

    case 'machines': {

      const rows = await Machine.find().sort({ name: 1 }).lean();

      return rows.map(r => ({

        id: r._id, name: r.name, status: r.status, outputPerHour: r.output_per_hour,

        lastMaintenance: r.last_maintenance, operator: r.operator, createdAt: r.createdAt,

      }));

    }

    case 'production': {

      const rows = await ProductionBatch.find().sort({ createdAt: -1 }).lean();

      return rows.map(r => ({

        id: r._id, batchCode: r.batch_code, product: r.product, quantity: r.quantity,

        startTime: r.start_time, machine: r.machine, operator: r.operator, status: r.status,

        cost: r.cost, wastage: r.wastage, createdAt: r.createdAt,

      }));

    }

    case 'sales': {

      const rows = await SalesOrder.find().populate('customer_id').populate('invoice_id').sort({ createdAt: -1 }).lean();

      return rows.map(r => ({

        id: r._id, orderCode: r.order_code, customerName: r.customer_id?.name ?? '', customerId: r.customer_id?._id,

        product: r.product, quantity: r.quantity, amount: r.amount, orderDate: r.order_date,

        source: r.source, status: r.status, invoiceCode: r.invoice_id?.invoice_code ?? null, createdAt: r.createdAt,

      }));

    }

    case 'invoices': {

      const rows = await Invoice.find().populate('customer_id').populate('sales_order_id').sort({ invoice_code: 1 }).lean();

      return rows.map(r => ({

        id: r._id, invoiceCode: r.invoice_code, customerName: r.customer_id?.name ?? '', customerId: r.customer_id?._id,

        orderCode: r.sales_order_id?.order_code ?? null, salesOrderId: r.sales_order_id?._id ?? null,

        amount: r.amount, issueDate: r.issue_date, dueDate: r.due_date, status: r.status, createdAt: r.createdAt,

      }));

    }

    case 'purchaseOrders': {

      const rows = await PurchaseOrder.find().populate('vendor_id').sort({ createdAt: -1 }).lean();

      return rows.map(r => ({

        id: r._id, poCode: r.po_code, vendorName: r.vendor_id?.name ?? '', vendorId: r.vendor_id?._id,

        item: r.item, quantity: r.quantity, amount: r.amount, requiredBy: r.required_by,

        status: r.status, notes: r.notes, createdAt: r.createdAt,

      }));

    }

    case 'accounting': {

      const rows = await AccountingEntry.find().sort({ entry_date: -1 }).lean();

      return rows.map(r => ({

        id: r._id, type: r.type, category: r.category, amount: r.amount,

        entryDate: r.entry_date, description: r.description, createdAt: r.createdAt,

      }));

    }

    case 'approvals': {

      const rows = await Approval.find().sort({ submitted_at: -1 }).lean();

      return rows.map(r => ({

        id: r._id, requestType: r.request_type, moduleName: r.module_name, recordId: r.record_id,

        submittedBy: r.submitted_by, reason: r.reason, status: r.status,

        oldValues: r.old_values, newValues: r.new_values,

        decidedBy: r.decided_by, submittedAt: r.submitted_at, decidedAt: r.decided_at,

      }));

    }

    default:

      throw createError(404, 'Unknown collection');

  }

}



/* ═══════════════════════════════════════════════

   APPROVAL HELPERS

   ═══════════════════════════════════════════════ */



async function createApprovalRequest({ requestType, moduleName, recordId, submittedBy, submittedUser, reason, oldValues, newValues }) {

  const normalizedReason = String(reason || '').trim();
  if (!normalizedReason) throw createError(400, 'A reason is required for every approval request');

  const doc = await Approval.create({

    request_type: requestType,

    module_name: moduleName,

    record_id: recordId,

    submitted_by: submittedBy,
    submitted_by_user_id: submittedUser && submittedUser.id ? submittedUser.id : null,
    submitted_by_name: submittedUser && (submittedUser.name || submittedUser.email) ? (submittedUser.name || submittedUser.email) : null,
    submitted_by_role: submittedUser && submittedUser.role ? submittedUser.role : null,

    reason,

    status: 'Pending',

    old_values: oldValues ?? null,

    new_values: newValues ?? null,

    submitted_at: nowIso(),

  });

  return doc._id;

}



async function applyApprovalMutation(approvalId) {

  const approval = await Approval.findById(approvalId).lean();

  if (!approval || approval.status !== 'Pending') throw createError(400, 'Approval is not pending');



  const newValues = approval.new_values || {};

  const models = {

    inventory: InventoryItem,

    sales: SalesOrder,

    vendors: Vendor,

    customers: Customer,

    machines: Machine,

    production: ProductionBatch,

    invoices: Invoice,

    purchaseOrders: PurchaseOrder,

  };



  const Model = models[approval.module_name];

  if (!Model) return;



  if (approval.request_type === 'Delete') {

    const record = await Model.findById(approval.record_id).lean();

    if (record) {

      await moveToTrash(approval.module_name, record, approval.submitted_by);

    }

    await Model.deleteOne({ _id: approval.record_id });

    if (approval.module_name === 'sales') await refreshCustomerStats();

    return;

  }



  // Edit — convert camelCase keys to snake_case for Mongoose fields

  const update = {};

  for (const [key, value] of Object.entries(newValues)) {

    const dbKey = key.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);

    update[dbKey] = value;

  }

  await Model.updateOne({ _id: approval.record_id }, update);



  if (approval.module_name === 'inventory') await refreshInventoryStatuses();

  if (approval.module_name === 'sales' || approval.module_name === 'invoices') await refreshCustomerStats();

}



function requireApprovalForRole(user) {

  const normalizedRole = String(user && user.role || '').trim().toLowerCase();
  if (!['supervisor', 'staff'].includes(normalizedRole)) return false;
  return !resolveCanEditDelete(user);

}

function resolveInvoiceCreateStatus(user, requestedStatus, fallbackStatus = 'Pending') {

  if (requireApprovalForRole(user)) return 'pending_approval';
  const normalized = String(requestedStatus || '').trim();
  return normalized || fallbackStatus;

}



/* ═══════════════════════════════════════════════

   LOGIN ATTEMPT LOCKOUT

   ───────────────────────────────────────────────
   Tracked by attempted email (not tied to whether the account exists,
   so guessing valid emails is also slowed) using the existing AppData
   key-value store rather than a new Mongoose model — this is deliberately
   NOT registered in ALLOWED_DATA_KEYS, so it is only ever touched here,
   server-side, during the login flow itself, and is never exposed
   through the generic /api/app-data/:key routes.

   ═══════════════════════════════════════════════ */

const LOGIN_ATTEMPTS_KEY = 'ww_login_attempts';
const MAX_LOGIN_ATTEMPTS = 3;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000; // 1st time an account hits the attempt limit
const LOGIN_REPEAT_LOCKOUT_MS = 24 * 60 * 60 * 1000; // 2nd+ time — escalates to a full day

// MongoDB's dot-notation update paths treat '.' as a path separator, so a
// raw email can't safely be used as a nested field name in an atomic
// update. This produces a Mongo-safe key while staying effectively unique
// for this app's small, known set of authorized email addresses.
function sanitizeLoginAttemptKey(email) {
  return String(email || '').trim().toLowerCase().replace(/[.$]/g, '_');
}

async function readLoginAttemptEntry(attemptKey) {
  const doc = await AppData.findOne({ key: LOGIN_ATTEMPTS_KEY }).lean();
  const map = (doc && doc.data && typeof doc.data === 'object' && !Array.isArray(doc.data)) ? doc.data : {};
  return map[attemptKey] || null;
}

// Full reset — used on a *successful* login. Wipes the attempt count AND the
// escalation counter (lockoutCount), since a successful login is the one
// event that should give an account a clean slate.
async function clearLoginAttempts(attemptKey) {
  await AppData.updateOne(
    { key: LOGIN_ATTEMPTS_KEY },
    { $unset: { [`data.${attemptKey}`]: '' } },
    { upsert: true },
  );
}

// Partial reset — used when a lockout window has simply expired on its own
// (no successful login yet). Clears attempts/lockedUntil so the account gets
// a fresh set of 3 attempts, but deliberately keeps lockoutCount so the
// escalation is remembered: a 2nd unlock-then-relock still jumps straight to
// the 24-hour tier instead of quietly resetting back to 15 minutes.
async function clearExpiredLockoutFields(attemptKey) {
  await AppData.updateOne(
    { key: LOGIN_ATTEMPTS_KEY },
    { $unset: { [`data.${attemptKey}.attempts`]: '', [`data.${attemptKey}.lockedUntil`]: '' } },
    { upsert: true },
  );
}

// Atomic increment (via MongoDB's own $inc) so concurrent failed attempts
// from the same email — e.g. someone mashing the login button — can't
// under-count and quietly bypass the lockout.
async function recordFailedLoginAttempt(attemptKey, email) {
  const nowIsoStr = new Date().toISOString();
  const updated = await AppData.findOneAndUpdate(
    { key: LOGIN_ATTEMPTS_KEY },
    {
      $setOnInsert: { key: LOGIN_ATTEMPTS_KEY },
      $inc: { [`data.${attemptKey}.attempts`]: 1 },
      $set: {
        [`data.${attemptKey}.email`]: email,
        [`data.${attemptKey}.lastAttemptAt`]: nowIsoStr,
      },
    },
    { upsert: true, new: true },
  ).lean();

  const entry = (updated && updated.data) ? updated.data[attemptKey] : null;
  const attempts = entry ? Number(entry.attempts || 0) : 1;

  // How many times has this account ever been locked out before? Escalation
  // is based on this count, not on the current (possibly-reset) attempts
  // count, so it survives across lockout windows expiring.
  const priorLockoutCount = entry ? Number(entry.lockoutCount || 0) : 0;
  const upcomingLockoutCount = priorLockoutCount + 1;
  const upcomingLockoutMs = upcomingLockoutCount >= 2 ? LOGIN_REPEAT_LOCKOUT_MS : LOGIN_LOCKOUT_MS;

  if (attempts >= MAX_LOGIN_ATTEMPTS) {
    const lockedUntilIso = new Date(Date.now() + upcomingLockoutMs).toISOString();
    await AppData.updateOne(
      { key: LOGIN_ATTEMPTS_KEY },
      {
        $set: {
          [`data.${attemptKey}.lockedUntil`]: lockedUntilIso,
          [`data.${attemptKey}.lockoutCount`]: upcomingLockoutCount,
        },
      },
    );
    return { attempts, lockedUntil: lockedUntilIso, lockoutDurationMs: upcomingLockoutMs };
  }

  return { attempts, lockedUntil: (entry && entry.lockedUntil) || null, upcomingLockoutMs };
}

// Formats a duration in ms as the largest sensible unit ("45 minutes",
// "2 hours", "1 day") rather than always showing minutes, since a 24-hour
// lockout displayed as "1440 minutes" would be a poor message to show someone.
function formatDurationLabel(ms) {
  const totalMinutes = Math.max(1, Math.ceil(Number(ms || 0) / 60000));
  if (totalMinutes < 60) {
    return `${totalMinutes} minute${totalMinutes === 1 ? '' : 's'}`;
  }
  const totalHours = Math.ceil(totalMinutes / 60);
  if (totalHours < 24) {
    return `${totalHours} hour${totalHours === 1 ? '' : 's'}`;
  }
  const totalDays = Math.ceil(totalHours / 24);
  return `${totalDays} day${totalDays === 1 ? '' : 's'}`;
}



/* ═══════════════════════════════════════════════

   OPTIONS / DASHBOARD / REPORTS

   ═══════════════════════════════════════════════ */



async function getOptions() {

  const [customers, vendors, machines, products, openSalesOrders, users] = await Promise.all([

    Customer.find({}, 'name').sort({ name: 1 }).lean(),

    Vendor.find({}, 'name').sort({ name: 1 }).lean(),

    Machine.find({}, 'name').sort({ name: 1 }).lean(),

    InventoryItem.find({ category: 'Finished Goods' }, 'name').sort({ name: 1 }).lean(),

    SalesOrder.find({ invoice_id: null }, 'order_code').sort({ createdAt: -1 }).lean(),

    User.find({}, 'name role').sort({ name: 1 }).lean(),

  ]);

  return {

    customers: customers.map(c => ({ id: c._id, name: c.name })),

    vendors: vendors.map(v => ({ id: v._id, name: v.name })),

    machines: machines.map(m => ({ id: m._id, name: m.name })),

    products: products.map(p => ({ id: p._id, name: p.name })),

    openSalesOrders: openSalesOrders.map(s => ({ id: s._id, code: s.order_code })),

    users: users.map(u => ({ id: u._id, name: u.name, role: u.role })),

  };

}



async function getDashboardData() {

  const [revenueAgg, outstandingAgg, producedAgg, stockAlerts, customerCount, machineStatus, pendingApprovalCount] = await Promise.all([

    Invoice.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]),

    Invoice.aggregate([{ $match: { status: { $ne: 'Paid' } } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),

    ProductionBatch.aggregate([{ $group: { _id: null, total: { $sum: '$quantity' } } }]),

    InventoryItem.countDocuments({ status: { $in: ['LOW', 'CRITICAL', 'OUT OF STOCK'] } }),

    Customer.countDocuments({ status: { $ne: 'Suspended' } }),

    Machine.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),

    Approval.countDocuments({ status: 'Pending' }),

  ]);



  const revenue = revenueAgg[0]?.total || 0;

  const outstanding = outstandingAgg[0]?.total || 0;

  const produced = producedAgg[0]?.total || 0;

  const recentOrders = (await getCollection('sales')).slice(0, 5);

  const lowStock = (await getCollection('inventory')).filter(i => i.status !== 'ADEQUATE').slice(0, 5);



  return {

    cards: [

      { label: 'Revenue', value: revenue, tone: 'success', kind: 'currency' },

      { label: 'Units Produced', value: produced, tone: 'brand', kind: 'number' },

      { label: 'Active Customers', value: customerCount, tone: 'neutral', kind: 'number' },

      { label: 'Stock Alerts', value: stockAlerts, tone: 'warning', kind: 'number' },

      { label: 'Outstanding Invoices', value: outstanding, tone: 'danger', kind: 'currency' },

      { label: 'Pending Approvals', value: pendingApprovalCount, tone: 'accent', kind: 'number' },

    ],

    recentOrders,

    machineStatus: machineStatus.map(m => ({ status: m._id, count: m.count })),

    lowStock,

  };

}



async function getReportData() {

  const [revenueByChannel, topCustomers, expenseSummary, inventoryStatus, monthlyFinance] = await Promise.all([

    SalesOrder.aggregate([

      { $group: { _id: '$source', orders: { $sum: 1 }, revenue: { $sum: '$amount' } } },

      { $sort: { revenue: -1 } },

      { $project: { _id: 0, channel: '$_id', orders: 1, revenue: 1 } },

    ]),

    Customer.aggregate([

      {

        $lookup: {

          from: 'salesorders', localField: '_id', foreignField: 'customer_id', as: 'sales',

        },

      },

      {

        $project: {

          name: 1,

          orders: { $size: '$sales' },

          revenue: { $ifNull: [{ $sum: '$sales.amount' }, 0] },

        },

      },

      { $sort: { revenue: -1 } },

      { $limit: 5 },

    ]),

    AccountingEntry.aggregate([

      { $match: { type: 'Expense' } },

      { $group: { _id: '$category', amount: { $sum: '$amount' } } },

      { $sort: { amount: -1 } },

      { $project: { _id: 0, category: '$_id', amount: 1 } },

    ]),

    InventoryItem.aggregate([

      {

        $group: {

          _id: '$category',

          totalItems: { $sum: 1 },

          adequate: { $sum: { $cond: [{ $eq: ['$status', 'ADEQUATE'] }, 1, 0] } },

          low: { $sum: { $cond: [{ $eq: ['$status', 'LOW'] }, 1, 0] } },

          critical: { $sum: { $cond: [{ $eq: ['$status', 'CRITICAL'] }, 1, 0] } },

          outOfStock: { $sum: { $cond: [{ $eq: ['$status', 'OUT OF STOCK'] }, 1, 0] } },

        },

      },

      { $sort: { _id: 1 } },

      { $project: { _id: 0, category: '$_id', totalItems: 1, adequate: 1, low: 1, critical: 1, outOfStock: 1 } },

    ]),

    AccountingEntry.aggregate([

      {

        $group: {

          _id: { $substr: ['$entry_date', 0, 7] },

          income: { $sum: { $cond: [{ $eq: ['$type', 'Income'] }, '$amount', 0] } },

          expense: { $sum: { $cond: [{ $eq: ['$type', 'Expense'] }, '$amount', 0] } },

        },

      },

      { $sort: { _id: -1 } },

      { $limit: 6 },

      { $project: { _id: 0, month: '$_id', income: 1, expense: 1 } },

    ]),

  ]);



  return {

    revenueByChannel,

    topCustomers,

    expenseSummary,

    inventoryStatus,

    monthlyFinance: monthlyFinance.reverse(),

  };

}



/* ═══════════════════════════════════════════════

   AUTH ROUTES

   ═══════════════════════════════════════════════ */



const AUTHORIZED_EMAILS = {

  'ceo9@whitewaterghana.com': { role: 'ceo', defaultName: 'CEO' },

  'manager25@whitewaterghana.com': { role: 'manager', defaultName: 'Manager' },

  'supervisor1@whitewaterghana.com': { role: 'supervisor', defaultName: 'Supervisor' },

  'supervisor24@whitewaterghana.com': { role: 'supervisor', defaultName: 'Supervisor' },

  [DEV_EMAIL]: { role: 'ceo', defaultName: 'Dev' },

};



app.use(attachUser);



// Prevent caching on all API responses

app.use('/api', (_req, res, next) => {

  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');

  res.set('Pragma', 'no-cache');

  res.set('Expires', '0');

  next();

});



// ── MongoDB fast-fail guard ──
// On a cold serverless start (or a dropped connection), requests that hit
// Mongoose before connectDB() has resolved would otherwise hang until the
// driver's own server-selection timeout (5s, per connectDB's
// serverSelectionTimeoutMS) and then surface as a generic 500. That's a
// slow, confusing failure mode for the person waiting on the other end.
// Fail fast instead with a clear, retryable error so the client's
// fetchWithRetry (see src/script.js) can back off and try again quickly
// rather than waiting out a long hang.
const DB_READY_STATE_CONNECTED = 1;
const DB_READY_STATE_CONNECTING = 2;

app.use('/api', (req, res, next) => {

  // Auth/session-check routes and the health check must still respond even
  // while the DB is mid-connect, so the client can tell "starting up" apart
  // from "genuinely down".
  if (req.path === '/health' || req.path === '/auth/me') { next(); return; }

  const readyState = mongoose.connection.readyState;

  if (readyState === DB_READY_STATE_CONNECTED) { next(); return; }

  if (readyState === DB_READY_STATE_CONNECTING) {
    res.status(503).json({
      message: 'Database is starting up. Please retry in a moment.',
      code: 'DB_CONNECTING',
    });
    return;
  }

  res.status(503).json({
    message: 'Database temporarily unavailable. Please retry.',
    code: 'DB_UNAVAILABLE',
  });

});



app.get('/api/health', (_req, res) => {

  res.json({ ok: true, timestamp: nowIso() });

});



// ── AI Assistant (CEO/Manager only, read-only, full-system) ──
// See server/assistant.js for the tool definitions and access gate.
mountAssistantRoutes(app, {
  AppData,
  Invoice,
  Customer,
  InventoryItem,
  FactoryEquipment,
  User,
  StaffAction,
  SPECIAL_ACCESS_OVERRIDES,
  nowIso,
  createError,
});

// ── Quarterly/Annual Reports ──
// Must be mounted after attachUser/cookieParser/express.json above so that
// req.user, req.cookies, and req.body are populated before ensureAuthenticated
// runs inside these routes (previously mounted before that middleware chain,
// which made every quarterly-report route 401 regardless of a valid session).
mountQuarterlyReportRoutes(app, {
  AppData,
  ProductionBatch,
  User,
  nowIso,
  createError,
  ensureAuthenticated,
  SPECIAL_ACCESS_OVERRIDES,
  getGridFSBucket,
  broadcastRealtimeUpdate,
  logActivity,
  ensureCurrentMonthShared,
});



// ── SSE: real-time cross-device sync ──

const sseClients = new Set();



function broadcastSseEvent(event, data) {

  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  for (const res of sseClients) {

    try { res.write(msg); } catch (_e) { sseClients.delete(res); }

  }

}

function broadcastRealtimeUpdate(payload) {

  const body = payload && typeof payload === 'object' ? payload : {};

  broadcastSseEvent('data_updated', body);

  try { io.emit('data_updated', body); } catch (_e) { /* noop */ }

}

function extractRealtimeSource(req) {

  const body = req && req.body && typeof req.body === 'object' ? req.body : null;

  let instanceId = '';

  if (body && body.__source && typeof body.__source === 'object') {

    instanceId = String(body.__source.instanceId || '').trim();

  }

  if (!instanceId && body && typeof body.__source_instance === 'string') {

    instanceId = String(body.__source_instance || '').trim();

  }

  if (!instanceId) {

    instanceId = String((req && req.headers && req.headers['x-ww-source-instance']) || '').trim();

  }

  return instanceId ? { instanceId } : null;

}

io.on('connection', (_socket) => {

  // connection lifecycle intentionally passive; server pushes data updates only

});



// GET handlers for auth routes — silences browser/extension prefetch probes

app.get('/api/auth/register', (_req, res) => { res.json({ message: 'Use POST.' }); });

app.get('/api/auth/login', (_req, res) => { res.json({ message: 'Use POST.' }); });

app.get('/api/auth/reset-password', (_req, res) => { res.json({ message: 'Use POST.' }); });



/* ── Sign-up PIN ─────────────────────────────────────────────────────────────
   A supervisor or staff member cannot create an account on their own. Signing up
   emails a one-time PIN to the COMPANY email (SIGNUP_PIN_EMAIL, or the GMAIL_USER
   mailbox that already sends the reports). The person has to get that PIN from a
   Manager or the CEO and enter it. Until then no account exists.
   The PIN is random, lasts 15 minutes, allows 5 tries and is stored hashed. */
// Company mailbox: sends the sign-up PIN and the reports, and receives them by default.
const COMPANY_EMAIL = 'whitewaterwellscompanyltd@gmail.com';
const SIGNUP_PENDING_KEY = 'ww_pending_signups_v1';
const SIGNUP_PIN_TTL_MS = 15 * 60 * 1000;
const SIGNUP_PIN_MAX_TRIES = 5;
const SIGNUP_PIN_RESEND_MS = 60 * 1000;
const SIGNUP_PIN_MAX_PER_HOUR = 5;

function signupSlot(email) {
  return crypto.createHash('sha256').update(String(email)).digest('hex').slice(0, 32);
}
function hashSignupPin(pin, salt) {
  return crypto.createHash('sha256').update(`${salt}:${pin}`).digest('hex');
}
async function readPendingSignup(email) {
  const doc = await AppData.findOne({ key: SIGNUP_PENDING_KEY }).lean();
  return (doc && doc.data && doc.data[signupSlot(email)]) || null;
}
async function savePendingSignup(email, entry) {
  await AppData.updateOne({ key: SIGNUP_PENDING_KEY }, { $set: { [`data.${signupSlot(email)}`]: entry } }, { upsert: true });
}
async function clearPendingSignup(email) {
  await AppData.updateOne({ key: SIGNUP_PENDING_KEY }, { $unset: { [`data.${signupSlot(email)}`]: '' } });
}
async function sendSignupPinEmail({ name, email, role, pin }) {
  const gmailUser = process.env.GMAIL_USER || COMPANY_EMAIL;
  const gmailAppPassword = process.env.GMAIL_APP_PASSWORD;
  const to = String(process.env.SIGNUP_PIN_EMAIL || COMPANY_EMAIL).trim();
  if (!gmailUser || !gmailAppPassword || !to) {
    throw createError(503, 'Sign-up is not available right now. Please contact a Manager or the CEO.');
  }
  const cleanName = String(name).replace(/[\r\n]+/g, ' ').slice(0, 80);
  const transport = nodemailer.createTransport({ service: 'gmail', auth: { user: gmailUser, pass: gmailAppPassword } });
  try {
    await transport.sendMail({
      from: `"White Water Wells Sign-up" <${gmailUser}>`,
      to,
      subject: `Sign-up PIN: ${cleanName} (${String(role).toUpperCase()})`,
      text: [
        'Someone is trying to create an account on the White Water Wells system.',
        '',
        `Name:  ${cleanName}`,
        `Email: ${email}`,
        `Role:  ${String(role).toUpperCase()}`,
        '',
        `PIN: ${pin}`,
        '',
        'The PIN works for 15 minutes. Only give it to this person if you approve the new account.',
        'If you do not recognise this request, ignore this email: no account is created without the PIN.',
      ].join('\n'),
    });
  } catch (_mailErr) {
    throw createError(503, 'We could not send the PIN. Please try again, or contact a Manager or the CEO.');
  }
}

app.post('/api/auth/register', async (req, res, next) => {
  try {
    requireFields(req.body, ['name', 'email', 'password', 'role']);
    const email = String(req.body.email).trim().toLowerCase();
    const name = String(req.body.name).trim();
    const password = String(req.body.password);
    const selectedRole = String(req.body.role).trim().toLowerCase();
    if (name.length > 80) throw createError(400, 'Name is too long');
    if (password.length < 6) throw createError(400, 'Password must be at least 6 characters');
    const validRoles = ['ceo', 'manager', 'supervisor', 'staff'];
    if (!validRoles.includes(selectedRole)) throw createError(400, 'Please select a valid role');
    // CEO and Manager accounts are never self-created: a CEO or Manager adds them from the User Management page.
    if (selectedRole === 'ceo' || selectedRole === 'manager') throw createError(403, 'Manager and CEO accounts can only be created by a CEO or Manager from the User Management page.');
    const authorized = AUTHORIZED_EMAILS[email];
    if (!authorized) throw createError(403, 'This email is not authorized. Contact your administrator.');
    if (authorized.role !== selectedRole) {
      const expected = authorized.role.toUpperCase();
      const chosen = selectedRole.toUpperCase();
      throw createError(403, `This email is registered as ${expected}, not ${chosen}. Please select the correct role.`);
    }
    const existing = await User.findOne({ email });
    if (existing) throw createError(409, 'An account with this email already exists. Please sign in.');

    const now = Date.now();
    const previous = await readPendingSignup(email);
    const recentSends = Array.isArray(previous && previous.sends) ? previous.sends.filter((t) => now - Number(t) < 60 * 60 * 1000) : [];
    if (previous && now - Number(previous.sentAt || 0) < SIGNUP_PIN_RESEND_MS) {
      const wait = Math.ceil((SIGNUP_PIN_RESEND_MS - (now - Number(previous.sentAt))) / 1000);
      throw createError(429, `A PIN was just sent. Please wait ${wait} seconds before asking for another.`);
    }
    if (recentSends.length >= SIGNUP_PIN_MAX_PER_HOUR) {
      throw createError(429, 'Too many PIN requests. Please try again in an hour, or contact a Manager or the CEO.');
    }

    const pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const salt = crypto.randomBytes(8).toString('hex');
    await sendSignupPinEmail({ name, email, role: authorized.role, pin });
    await savePendingSignup(email, {
      name, email, role: authorized.role,
      passwordHash: bcrypt.hashSync(password, 10),
      salt, pinHash: hashSignupPin(pin, salt),
      expiresAt: now + SIGNUP_PIN_TTL_MS, tries: 0, sentAt: now, sends: [...recentSends, now],
    });
    res.status(202).json({
      pinRequired: true,
      email,
      expiresInMinutes: Math.round(SIGNUP_PIN_TTL_MS / 60000),
      message: 'A 6-digit PIN was sent to the company email. Ask a Manager or the CEO for it, then enter it here. It works for 15 minutes.',
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/register/verify', async (req, res, next) => {
  try {
    requireFields(req.body, ['email', 'pin']);
    const email = String(req.body.email).trim().toLowerCase();
    const pin = String(req.body.pin).replace(/\s+/g, '');
    if (!/^\d{6}$/.test(pin)) throw createError(400, 'Enter the 6-digit PIN.');
    const entry = await readPendingSignup(email);
    if (!entry) throw createError(400, 'No sign-up is waiting for this email. Please fill in the sign-up form again.');
    if (Date.now() > Number(entry.expiresAt)) {
      await clearPendingSignup(email);
      throw createError(410, 'This PIN has expired. Please sign up again to get a new one.');
    }
    const expected = Buffer.from(String(entry.pinHash), 'hex');
    const given = Buffer.from(hashSignupPin(pin, entry.salt), 'hex');
    const matches = expected.length === given.length && crypto.timingSafeEqual(expected, given);
    if (!matches) {
      const tries = Number(entry.tries || 0) + 1;
      if (tries >= SIGNUP_PIN_MAX_TRIES) {
        await clearPendingSignup(email);
        throw createError(429, 'Too many wrong PINs. Please sign up again to get a new one.');
      }
      await savePendingSignup(email, { ...entry, tries });
      throw createError(400, `Wrong PIN. ${SIGNUP_PIN_MAX_TRIES - tries} attempt(s) left.`);
    }

    // The PIN is right: now (and only now) the account is created.
    const authorized = AUTHORIZED_EMAILS[email];
    if (!authorized || authorized.role !== entry.role) throw createError(403, 'This email is not authorized. Contact your administrator.');
    const existing = await User.findOne({ email });
    if (existing) { await clearPendingSignup(email); throw createError(409, 'An account with this email already exists. Please sign in.'); }
    const user = await User.create({
      name: entry.name, email,
      password_hash: entry.passwordHash,
      role: entry.role,
      can_edit_delete: defaultCanEditDeleteForRole(entry.role),
      status: 'Active',
    });
    await clearPendingSignup(email);
    const token = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + OPS_SESSION_IDLE_TIMEOUT_MS).toISOString();
    await Session.create({ token, user_id: user._id, expires_at: expiresAt });
    res.clearCookie(SESSION_COOKIE);
    await logSecurityEvent({ userName: entry.name, userRole: entry.role, event: 'created their account (PIN confirmed)', subject: String(user._id) });
    res.status(201).json({
      token,
      user: { id: user._id, name: entry.name, email, role: entry.role, status: 'Active', canEditDelete: resolveCanEditDelete(user) },
    });
  } catch (error) {
    if (error.code === 11000) { next(createError(409, 'An account with this email already exists. Please sign in.')); return; }
    next(error);
  }
});

app.post('/api/auth/login', async (req, res, next) => {

  try {

    requireFields(req.body, ['email', 'password']);

    const email = String(req.body.email).trim().toLowerCase();

    const attemptKey = sanitizeLoginAttemptKey(email);

    const existingEntry = await readLoginAttemptEntry(attemptKey);

    if (existingEntry && existingEntry.lockedUntil) {
      const lockedUntilMs = Date.parse(existingEntry.lockedUntil);
      if (Number.isFinite(lockedUntilMs) && lockedUntilMs > Date.now()) {
        const remainingLabel = formatDurationLabel(lockedUntilMs - Date.now());
        throw createError(429, `Too many failed attempts. Please come back in ${remainingLabel}.`);
      }
      // Lockout window has passed - clear attempts/lockedUntil only, so this
      // email gets a fresh set of 3 attempts while its lockoutCount (used to
      // escalate future lockouts) is preserved.
      await clearExpiredLockoutFields(attemptKey);
    }

    const user = await User.findOne({ email });

    const passwordOk = !!(user && bcrypt.compareSync(String(req.body.password), user.password_hash));

    if (!user || !passwordOk) {

      const attemptResult = await recordFailedLoginAttempt(attemptKey, email);

      if (attemptResult.lockedUntil && attemptResult.lockoutDurationMs) {
        const lockoutLabel = formatDurationLabel(attemptResult.lockoutDurationMs);
        throw createError(429, `Too many failed attempts. Your account is locked for ${lockoutLabel}.`);
      }

      const attemptsLeft = Math.max(0, MAX_LOGIN_ATTEMPTS - attemptResult.attempts);
      const upcomingLabel = formatDurationLabel(attemptResult.upcomingLockoutMs || LOGIN_LOCKOUT_MS);
      throw createError(
        401,
        attemptsLeft > 0
          ? `Invalid email or password. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} remaining before a ${upcomingLabel} lockout.`
          : 'Invalid email or password'
      );

    }

    // Successful login clears any tracked failed attempts AND the escalation
    // counter for this email — a genuine successful login is a clean slate.
    if (existingEntry) await clearLoginAttempts(attemptKey);



    const token = crypto.randomUUID();

    const expiresAt = new Date(Date.now() + OPS_SESSION_IDLE_TIMEOUT_MS).toISOString();

    const timestamp = nowIso();

    await Session.create({ token, user_id: user._id, expires_at: expiresAt });

    // Keep the PREVIOUS sign-in so the dashboard can show "Last signed in" (like the MTN app).
    const previousSignIn = user.last_login || null;
    await User.updateOne({ _id: user._id }, { last_login: timestamp });
    try {
      await AppData.updateOne(
        { key: 'ww_signin_history_v1' },
        { $set: { [`data.${String(user._id)}`]: { previous: previousSignIn, current: timestamp } } },
        { upsert: true },
      );
    } catch (_signInErr) { /* never block a login */ }
    await logSecurityEvent({ userName: user.name, userRole: user.role, event: 'signed in', subject: String(user._id) });



    res.clearCookie(SESSION_COOKIE);

    const overrideRoles = SPECIAL_ACCESS_OVERRIDES[String(user.email || '').toLowerCase()] || [];

    const effectiveRoles = Array.from(new Set([user.role, ...overrideRoles]));

    const effectiveRole = effectiveRoles.includes('ceo') ? 'ceo' : user.role;



    res.json({

      token,
      user: {

        id: user._id,

        name: user.name,

        email: user.email,

        role: user.role,
  canEditDelete: resolveCanEditDelete(user),

        effectiveRole,

        effectiveRoles,

        status: user.status,

      },

    });

  } catch (error) {

    next(error);

  }

});



app.post('/api/auth/logout', ensureAuthenticated, async (req, res) => {

  const token = req.user.token;

  await Session.deleteOne({ token });

  clearCachedSession(token);

  res.clearCookie(SESSION_COOKIE);

  res.json({ ok: true });

});

app.post('/api/auth/heartbeat', ensureAuthenticated, async (req, res, next) => {
  try {
    const now = Date.now();
    const absoluteExpiresAt = Date.parse(req.user.absoluteExpiresAt);
    if (!Number.isFinite(absoluteExpiresAt) || absoluteExpiresAt <= now) {
      await Session.deleteOne({ token: req.user.token });
      clearCachedSession(req.user.token);
      res.status(401).json({ message: 'Session expired. Please sign in again.' });
      return;
    }

    const expiresAt = new Date(Math.min(now + OPS_SESSION_IDLE_TIMEOUT_MS, absoluteExpiresAt)).toISOString();
    const result = await Session.updateOne(
      {
        token: req.user.token,
        expires_at: { $gt: new Date(now).toISOString() },
        createdAt: { $gt: new Date(now - SESSION_AGE_MS) },
      },
      { $set: { expires_at: expiresAt } },
    );
    if (!result.matchedCount) {
      clearCachedSession(req.user.token);
      res.status(401).json({ message: 'Session expired. Please sign in again.' });
      return;
    }

    clearCachedSession(req.user.token);
    res.json({ ok: true, expiresAt });
  } catch (error) {
    next(error);
  }
});



app.get('/api/auth/forgot-password', (_req, res) => { res.json({ message: 'Use POST to submit a forgot-password request.' }); });

app.post('/api/auth/forgot-password', async (req, res, next) => {

  try {

    requireFields(req.body, ['email']);

    const email = String(req.body.email).trim().toLowerCase();

    const user = await User.findOne({ email });

    if (!user) { res.json({ message: 'If this account exists, please contact a Manager or CEO to reset your password.' }); return; }

    res.json({ message: 'Please contact a Manager or CEO to reset your password from the User Management page.' });

  } catch (error) {

    next(error);

  }

});


app.get('/api/auth/forgot-reset-password', (_req, res) => { res.json({ message: 'Use POST.' }); });

app.post('/api/auth/forgot-reset-password', (_req, _res, next) => {
  // Closed on purpose: this used to reset ANY account's password knowing only its email address.
  // Resets are done by a Manager or the CEO (admin-reset-password), or by the owner via change-password.
  next(createError(403, 'Password resets are done by a Manager or the CEO from the User Management page. Please contact them.'));
});



// Change password (requires current password)

app.get('/api/auth/reset-password', (_req, res) => { res.json({ message: 'Use POST.' }); });

app.post('/api/auth/reset-password', async (req, res, next) => {

  try {

    requireFields(req.body, ['email', 'currentPassword', 'newPassword']);

    const email = String(req.body.email).trim().toLowerCase();

    const currentPassword = String(req.body.currentPassword);

    const newPassword = String(req.body.newPassword);

    if (newPassword.length < 6) throw createError(400, 'New password must be at least 6 characters');



    const user = await User.findOne({ email });

    if (!user) throw createError(404, 'No user found with this email');



    if (!bcrypt.compareSync(currentPassword, user.password_hash)) {

      throw createError(401, 'Current password is incorrect');

    }



    await User.updateOne({ _id: user._id }, { password_hash: bcrypt.hashSync(newPassword, 10) });

    await Session.deleteMany({ user_id: user._id });

    clearCachedSessionsForUser(user._id);
    await logSecurityEvent({ userName: user.name, userRole: user.role, event: 'changed their password', subject: String(user._id) });



    res.json({ message: 'Password changed successfully. Please sign in with your new password.' });

  } catch (error) {

    next(error);

  }

});



// Admin password reset (managers/CEOs can reset any user's password)

app.post('/api/auth/admin-reset-password', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

    requireFields(req.body, ['userId', 'newPassword']);

    const newPassword = String(req.body.newPassword);

    if (newPassword.length < 6) throw createError(400, 'New password must be at least 6 characters');



    const user = await User.findById(req.body.userId);

    if (!user) throw createError(404, 'User not found');



    await User.updateOne({ _id: user._id }, { password_hash: bcrypt.hashSync(newPassword, 10) });

    await Session.deleteMany({ user_id: user._id });

    clearCachedSessionsForUser(user._id);
    await logSecurityEvent({ userName: req.user.name || req.user.email, userRole: req.user.role, event: `reset the password for ${user.name}`, subject: String(user._id) });



    res.json({ message: `Password reset for ${user.name}. They can now sign in with the new password.` });

  } catch (error) {

    next(error);

  }

});



app.get('/api/auth/me', async (req, res) => {

  if (!req.user) { res.status(401).json({ message: 'Not signed in' }); return; }

  const overrideRoles = SPECIAL_ACCESS_OVERRIDES[String(req.user.email || '').toLowerCase()] || [];

  const effectiveRoles = Array.from(new Set([req.user.role, ...overrideRoles]));

  const effectiveRole = effectiveRoles.includes('ceo') ? 'ceo' : req.user.role;

  let lastSignedIn = req.user.lastLogin || null;
  try {
    const history = await AppData.findOne({ key: 'ww_signin_history_v1' }).lean();
    const entry = history && history.data && history.data[String(req.user.id)];
    if (entry) lastSignedIn = entry.previous || entry.current || lastSignedIn;
  } catch (_historyErr) { /* fall back to the stored login time */ }
  res.json({ user: { ...req.user, effectiveRole, effectiveRoles, lastSignedIn } });

});



/* ═══════════════════════════════════════════════

   DATA ROUTES

   ═══════════════════════════════════════════════ */



app.get('/api/options', ensureAuthenticated, async (req, res, next) => {

  try { res.json(await getOptions()); } catch (e) { next(e); }

});



app.get('/api/dashboard', ensureAuthenticated, ensureRole('dashboard'), async (_req, res, next) => {

  try {

    await refreshCustomerStats();

    await refreshInventoryStatuses();

    res.json(await getDashboardData());

  } catch (e) { next(e); }

});



app.get('/api/security-log', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {
  try {
    const rows = await ActivityLog.find({ entityType: 'security' }).sort({ timestamp: -1, _id: -1 }).limit(100).lean();
    res.json(rows.map((row) => ({
      name: row.userName,
      role: row.userRole,
      event: row.details,
      summary: `${row.userName} (${String(row.userRole || '').toUpperCase()}) ${row.details}`,
      timestamp: row.timestamp,
    })));
  } catch (error) { next(error); }
});

app.get('/api/approvals', ensureAuthenticated, ensureRole('approvals'), async (_req, res, next) => {
  try {
    const rows = await Approval.find().sort({ submitted_at: -1, _id: -1 }).lean();
    res.json({
      items: rows.map((row) => ({
        id: String(row._id),
        requestType: row.request_type,
        moduleName: row.module_name,
        recordId: row.record_id ? String(row.record_id) : null,
        submittedBy: row.submitted_by,
        submittedByUserId: row.submitted_by_user_id ? String(row.submitted_by_user_id) : null,
        submittedByName: row.submitted_by_name || null,
        submittedByRole: row.submitted_by_role || null,
        reason: row.reason,
        status: row.status,
        oldValues: row.old_values,
        newValues: row.new_values,
        decidedBy: row.decided_by,
        decidedByUserId: row.decided_by_user_id ? String(row.decided_by_user_id) : null,
        decidedByName: row.decided_by_name || null,
        decidedByRole: row.decided_by_role || null,
        decisionReason: row.decision_reason || null,
        submittedAt: row.submitted_at,
        decidedAt: row.decided_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/activity-log', ensureAuthenticated, ensureRole('dashboard'), async (req, res, next) => {

  try {

    const groupLimitRaw = Number(req.query.limit || 15);

    const logLimitRaw = Number(req.query.logLimit || 250);

    const groupLimit = Math.min(50, Math.max(1, Number.isFinite(groupLimitRaw) ? Math.floor(groupLimitRaw) : 15));

    const logLimit = Math.min(1000, Math.max(groupLimit, Number.isFinite(logLimitRaw) ? Math.floor(logLimitRaw) : 250));

    const rows = await ActivityLog.find({

            entityType: { $ne: 'security' },
userName: { $exists: true, $ne: '' },

      userRole: { $exists: true, $ne: '' },

    }).sort({ timestamp: -1, _id: -1 }).limit(logLimit).lean();

    const dedupedRows = [];
    const seen = new Map();

    for (const row of rows) {

      const userKey = `${String(row.userName || '').trim()}|${String(row.userRole || '').trim()}`;
      const key = `${String(row.entityType || '').trim()}::${String(row.entityId || '').trim()}::${String(row.action || '').trim()}::${userKey}`;

      const existing = seen.get(key);

      const rowMs = Date.parse(String(row.timestamp || ''));

      const existingMs = existing ? Date.parse(String(existing.timestamp || '')) : NaN;

      if (!existing || (Number.isFinite(rowMs) && (!Number.isFinite(existingMs) || rowMs > existingMs))) {

        seen.set(key, row);

      }

    }

    for (const row of seen.values()) {

      dedupedRows.push(row);

    }

    const grouped = new Map();

    for (const row of dedupedRows.sort((a, b) => Date.parse(String(b.timestamp || '')) - Date.parse(String(a.timestamp || '')))) {

      const batchKey = String(row.batchId || row._id || '').trim() || String(row._id);
      const actorKey = `${String(row.userName || '').trim()}|${String(row.userRole || '').trim()}`;
      const groupKey = `${batchKey}::${actorKey}`;

      if (!grouped.has(groupKey)) {

        grouped.set(groupKey, {

          batchId: batchKey,

          rows: [],

          timestamp: row.timestamp,

          userName: row.userName,

          userRole: row.userRole,

        });

      }

      const group = grouped.get(groupKey);

      group.rows.push(row);

      const rowMs = Date.parse(String(row.timestamp || ''));

      const groupMs = Date.parse(String(group.timestamp || ''));

      if (Number.isFinite(rowMs) && (!Number.isFinite(groupMs) || rowMs > groupMs)) {

        group.timestamp = row.timestamp;

      }

    }

    const items = Array.from(grouped.values())

      .sort((a, b) => Date.parse(String(b.timestamp || '')) - Date.parse(String(a.timestamp || '')))

      .slice(0, groupLimit)

      .map((group) => {

        const first = group.rows[0] || {};

        return {

          batchId: group.batchId,

          count: group.rows.length,

          action: first.action || null,

          entityType: first.entityType || null,

          userName: group.userName,

          userRole: group.userRole,

          timestamp: group.timestamp,

          summary: summarizeActivityBatch(group),

        };

      });

    res.json({ items });

  } catch (error) {

    next(error);

  }

});

app.get('/api/staff-actions', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

    const groupLimitRaw = Number(req.query.limit || 200);

    const logLimitRaw = Number(req.query.logLimit || 1200);

    const groupLimit = Math.min(500, Math.max(1, Number.isFinite(groupLimitRaw) ? Math.floor(groupLimitRaw) : 200));

    const logLimit = Math.min(5000, Math.max(groupLimit, Number.isFinite(logLimitRaw) ? Math.floor(logLimitRaw) : 1200));

    const cutoffDate = new Date(Date.now() - (30 * 24 * 60 * 60 * 1000));

    const rows = await StaffAction.find({

      userRole: { $in: ['staff', 'supervisor'] },

      action: { $in: ['add', 'edit', 'delete'] },

      timestamp: { $gte: cutoffDate },

    }).sort({ timestamp: -1, _id: -1 }).limit(logLimit).lean();

    const grouped = new Map();

    for (const row of rows) {

      const key = String(row.batchId || row._id || '').trim() || String(row._id);

      if (!grouped.has(key)) {

        grouped.set(key, {

          batchId: key,

          rows: [],

          timestamp: row.timestamp,

          userName: row.userName,

          userRole: row.userRole,

        });

      }

      const group = grouped.get(key);

      group.rows.push(row);

      const rowMs = Date.parse(String(row.timestamp || ''));

      const groupMs = Date.parse(String(group.timestamp || ''));

      if (Number.isFinite(rowMs) && (!Number.isFinite(groupMs) || rowMs > groupMs)) {

        group.timestamp = row.timestamp;

      }

    }

    const items = Array.from(grouped.values())

      .sort((a, b) => Date.parse(String(b.timestamp || '')) - Date.parse(String(a.timestamp || '')))

      .slice(0, groupLimit)

      .map((group) => {

        const first = group.rows[0] || {};

        const allChanges = group.rows.flatMap((row) => normalizeStaffChanges(row.changes));

        return {

          id: group.batchId,

          batchId: group.batchId,

          count: group.rows.length,

          action: first.action || null,

          module: first.module || 'General',

          entityType: first.entityType || null,

          recordId: first.recordId || null,

          userName: group.userName,

          userRole: group.userRole,

          timestamp: group.timestamp,

          summary: summarizeStaffActionGroup(group),

          details: summarizeStaffChanges(allChanges),

          changes: allChanges,

        };

      });

    res.json({ items });

  } catch (error) {

    next(error);

  }

});



app.get('/api/reports', ensureAuthenticated, ensureRole('reports'), async (_req, res, next) => {

  try { res.json(await getReportData()); } catch (e) { next(e); }

});



// Aggregate invoice/sales totals from AppData (the source of truth for this system)

app.get('/api/reports/sales-summary', ensureAuthenticated, ensureRole('reports'), async (req, res, next) => {

  try {

    const { month, year } = req.query;

    // Find all sales month keys

    let query = { key: /^ww_sales_\d{4}-\d{2}$/ };

    if (month) {

      // month param like "2026-05"

      query = { key: 'ww_sales_' + month };

    } else if (year) {

      query = { key: new RegExp('^ww_sales_' + year + '-\\d{2}$') };

    }

    const docs = await AppData.find(query).lean();

    let totalInvoices = 0;

    let totalRevenue = 0;

    let paidRevenue = 0;

    let totalOrders = 0;

    let paidCount = 0;

    let unpaidCount = 0;

    const monthBreakdown = [];



    for (const doc of docs) {

      const payload = (doc.data && typeof doc.data === 'object') ? doc.data : {};

      const invoices = Array.isArray(payload.invoices) ? payload.invoices : [];

      const orders = Array.isArray(payload.salesOrders) ? payload.salesOrders : [];

      const monthRevenue = invoices.reduce((sum, inv) => sum + (Number(inv && inv.amount) || 0), 0);

      const isPaid = (inv) => inv && (inv.status === 'paid' || inv.payment === 'paid');

      const monthPaid = invoices.filter(isPaid).length;

      const monthPaidRevenue = invoices.filter(isPaid).reduce((sum, inv) => sum + (Number(inv.amount) || 0), 0);



      totalInvoices += invoices.length;

      totalOrders += orders.length;

      totalRevenue += monthRevenue;

      paidRevenue += monthPaidRevenue;

      paidCount += monthPaid;

      unpaidCount += (invoices.length - monthPaid);



      monthBreakdown.push({

        month: doc.key.replace('ww_sales_', ''),

        invoices: invoices.length,

        orders: orders.length,

        revenue: monthRevenue,

        paidRevenue: monthPaidRevenue,

        paid: monthPaid,

        unpaid: invoices.length - monthPaid,

      });

    }



    monthBreakdown.sort((a, b) => a.month.localeCompare(b.month));



    res.json({

      totalInvoices,

      totalOrders,

      totalRevenue,

      paidRevenue,

      paidCount,

      unpaidCount,

      months: monthBreakdown,

    });

  } catch (error) { next(error); }

});



/* ═══════════════════════════════════════════════

   APP DATA (generic key-value persistence)

   ═══════════════════════════════════════════════ */



const ALLOWED_DATA_KEYS = [

  'ww_raw_materials', 'ww_finished_products', 'ww_production_batches',

  'ww_daily_production', 'ww_purchase_data_v2', 'ww_accounting_data_v2',

  'ww_cost_centre_budgets', 'ww_bom_data',

  'ww_sales_months', 'ww_inventory_months', 'ww_equipment', 'ww_seed_flags', 'ww_last_data_update', 'ww_recent_restores',

  'ww_record_vault', 'ww_privileged_action_audit_v1',

  'ww_tax_records',

  'ww_bvc_notes',
  'ww_closed_accounting_periods',
  'ww_company_payment_accounts',
];



function isAllowedDataKey(key) {

  if (ALLOWED_DATA_KEYS.includes(key)) return true;

  if (/^ww_sales_\d{4}-\d{2}$/.test(key)) return true;

  if (/^ww_inventory_\d{4}-\d{2}$/.test(key)) return true;

  return false;

}



function toIsoMs(value) {

  const ms = Date.parse(String(value || ''));

  return Number.isFinite(ms) ? ms : 0;

}

const PRIVILEGED_ACTION_AUDIT_TTL_DAYS = 30;

function prunePrivilegedActionAuditEntries(entries) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const cutoffMs = Date.now() - (PRIVILEGED_ACTION_AUDIT_TTL_DAYS * 24 * 60 * 60 * 1000);
  return entries
    .filter((row) => row && typeof row === 'object')
    .filter((row) => {
      const stampMs = Date.parse(String(row.timestamp || row.changedAt || row.createdAt || ''));
      return Number.isFinite(stampMs) && stampMs >= cutoffMs;
    })
    .sort((a, b) => toIsoMs(b.timestamp || b.changedAt || b.createdAt) - toIsoMs(a.timestamp || a.changedAt || a.createdAt));
}



function pickNewerRecord(existing, incoming) {

  if (!existing) return incoming;

  if (!incoming) return existing;

  // Only updatedAt/modifiedAt — createdAt never changes so using it with >=

  // always lets the incoming record win, resurrecting deleted invoices.

  const existingMs = Math.max(toIsoMs(existing.updatedAt), toIsoMs(existing.modifiedAt));

  const incomingMs = Math.max(toIsoMs(incoming.updatedAt), toIsoMs(incoming.modifiedAt));

  return incomingMs > existingMs ? incoming : existing;

}



function invoiceContentFingerprint(inv) {

  if (!inv || typeof inv !== 'object') return '';

  const firstItem = Array.isArray(inv.items) && inv.items[0] ? inv.items[0] : null;

  const itemName = String((firstItem && firstItem.name) || inv.product || '').trim().toLowerCase();

  const qty = Number((firstItem && firstItem.qty) || 0);

  const unitPrice = Number((firstItem && firstItem.unitPrice) || inv.rate || 0);

  // NOTE: deliberately excludes createdAt/entryTime — those describe when the

  // record was saved, not what the transaction was, so a genuine duplicate

  // entered minutes or hours apart would otherwise never match.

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

function getClientTxnKey(record) {
  if (!record || typeof record !== 'object') return '';
  return String(record.clientTxnId || record.client_txn_id || record.idempotencyKey || record.idempotency_key || '').trim();
}



// Groups invoices that share an identical content fingerprint (customer, date,

// amount, items, etc.) but were saved under different IDs — the case where a

// client re-entered an invoice it couldn't see locally (e.g. after a slow or

// failed load) and minted a brand-new ID for what is really the same record.

// The earliest-created invoice in each group is kept; the rest are archived

// to the trash bin (recoverable from the Trash page) and tombstoned so they

// don't resurrect. Returns { survivorByDuplicateId, trashedIds } so callers

// can repoint any sales orders that referenced a now-archived duplicate.

// normalizeSalesMonthPayload — synchronous, no side-effects.
// Deduplicates by ID only (keeps the newer record if the same ID appears
// twice, e.g. from a concurrent save). Content-based dedup intentionally
// does NOT run here: it cannot reliably distinguish a race-condition
// duplicate from a legitimate repeat order on the same day, and running
// MongoDB writes (moveToTrash) inside a request handler blocks the response
// causing visible UI glitches. Use the standalone cleanup script
// (server/cleanup-duplicate-invoices.js) for periodic manual cleanup.
function normalizeSalesMonthPayload(key, payload) {
  if (!/^ww_sales_\d{4}-\d{2}$/.test(String(key || ''))) return payload;
  if (!payload || typeof payload !== 'object') return payload;

  const invoices = Array.isArray(payload.invoices) ? payload.invoices.filter((inv) => inv && inv.id) : [];
  const invoiceByTxn = new Map();
  const invoiceNoTxn = [];
  for (const inv of invoices) {
    const txn = getClientTxnKey(inv);
    if (!txn) {
      invoiceNoTxn.push(inv);
      continue;
    }
    invoiceByTxn.set(txn, pickNewerRecord(invoiceByTxn.get(txn), inv));
  }

  const byId = new Map();
  for (const inv of [...invoiceByTxn.values(), ...invoiceNoTxn]) {
    const id = String(inv.id || '').trim();
    if (!id) continue;
    byId.set(id, pickNewerRecord(byId.get(id), inv));
  }
  const dedupInvoices = [...byId.values()].sort((a, b) => {
    const ta = new Date(a.createdAt || a.date || 0).getTime();
    const tb = new Date(b.createdAt || b.date || 0).getTime();
    return ta - tb;
  });
  const activeInvoiceIds = new Set(dedupInvoices.map((inv) => String(inv.id || '')).filter(Boolean));

  const orders = Array.isArray(payload.salesOrders) ? payload.salesOrders.filter((ord) => ord && ord.id) : [];
  const orderByTxn = new Map();
  const orderNoTxn = [];
  for (const ord of orders) {
    const sourceInvoiceId = String(ord.sourceInvoiceId || '').trim();
    const txn = getClientTxnKey(ord);
    if (!sourceInvoiceId || !activeInvoiceIds.has(sourceInvoiceId)) continue;
    if (!txn) {
      orderNoTxn.push(ord);
      continue;
    }
    orderByTxn.set(txn, pickNewerRecord(orderByTxn.get(txn), ord));
  }

  const orderById = new Map();
  for (const ord of [...orderByTxn.values(), ...orderNoTxn]) {
    const sourceInvoiceId = String(ord.sourceInvoiceId || '').trim();
    const id = String(ord.id || '').trim();
    if (!id || !sourceInvoiceId || !activeInvoiceIds.has(sourceInvoiceId)) continue;
    orderById.set(id, pickNewerRecord(orderById.get(id), ord));
  }
  const dedupOrders = [...orderById.values()].sort((a, b) => {
    const ta = new Date(a.createdAt || a.date || 0).getTime();
    const tb = new Date(b.createdAt || b.date || 0).getTime();
    return ta - tb;
  });

  const nextDeletedInvoiceIds = (Array.isArray(payload.deletedInvoiceIds) ? payload.deletedInvoiceIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => id && !activeInvoiceIds.has(id));

  const activeOrderIds = new Set(dedupOrders.map((ord) => String(ord.id || '')).filter(Boolean));
  const nextDeletedOrderIds = (Array.isArray(payload.deletedOrderIds) ? payload.deletedOrderIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => id && !activeOrderIds.has(id));

  const finalInvoices = dedupInvoices;
  const finalInvoiceIds = new Set(finalInvoices.map((inv) => String(inv?.id || '')).filter(Boolean));
  const finalOrders = dedupOrders.filter((ord) => {
    const sourceInvoiceId = String(ord?.sourceInvoiceId || '').trim();
    return sourceInvoiceId && finalInvoiceIds.has(sourceInvoiceId);
  });

  return {
    ...payload,
    invoices: finalInvoices,
    salesOrders: finalOrders,
    deletedInvoiceIds: Array.from(new Set(nextDeletedInvoiceIds)),
    deletedOrderIds: Array.from(new Set(nextDeletedOrderIds)),
  };
}


/* ═══════════════════════════════════════════════
   MONTH MANAGER
   One shared month list (Sales + Inventory) kept on the server so every
   device sees the same months, an automatic "current month", and a safe
   CEO/Manager-only delete with a restorable backup.
   ═══════════════════════════════════════════════ */
const DELETED_MONTHS_KEY = 'ww_deleted_months_v1';
const DELETED_MONTH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SALES_MONTHS_LIST_KEY = 'ww_sales_months';
const INVENTORY_MONTHS_LIST_KEY = 'ww_inventory_months';

function currentMonthKeyUtc(date) {
  const d = date || new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function isValidMonthKey(value) {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}$/.test(text)) return false;
  const m = Number(text.slice(5, 7));
  return m >= 1 && m <= 12;
}

function canManageMonths(user) {
  const email = String((user && user.email) || '').toLowerCase();
  const roles = new Set([
    String((user && user.role) || '').toLowerCase(),
    ...(SPECIAL_ACCESS_OVERRIDES[email] || []),
  ]);
  return roles.has('ceo') || roles.has('manager');
}

async function readDeletedMonths() {
  const doc = await AppData.findOne({ key: DELETED_MONTHS_KEY }).lean();
  const now = Date.now();
  const list = Array.isArray(doc && doc.data) ? doc.data : [];
  return list.filter((e) => e && isValidMonthKey(e.month) && now - Number(e.deletedAt || 0) < DELETED_MONTH_TTL_MS);
}

async function writeDeletedMonths(list) {
  await AppData.updateOne({ key: DELETED_MONTHS_KEY }, { $set: { key: DELETED_MONTHS_KEY, data: list } }, { upsert: true });
}

async function getDeletedMonthSet() {
  return new Set((await readDeletedMonths()).map((e) => e.month));
}

async function clearMonthTombstone(month) {
  const list = await readDeletedMonths();
  const next = list.filter((e) => e.month !== month);
  if (next.length !== list.length) await writeDeletedMonths(next);
}

async function readMonthList(key) {
  const doc = await AppData.findOne({ key }).lean();
  return Array.isArray(doc && doc.data) ? doc.data.map(String).filter(isValidMonthKey) : [];
}

async function writeMonthList(key, months) {
  const clean = Array.from(new Set(months)).sort();
  await AppData.updateOne({ key }, { $set: { key, data: clean } }, { upsert: true });
  return clean;
}

function emptySalesMonthPayload() {
  return { invoices: [], salesOrders: [], deletedInvoiceIds: [], deletedOrderIds: [] };
}

function emptyInventoryMonthPayload() {
  return { rawMaterials: [], finishedProducts: [], equipment: [], customers: [] };
}

function summarizeMonthData(salesData, inventoryData) {
  const len = (obj, field) => (obj && Array.isArray(obj[field]) ? obj[field].length : 0);
  const counts = {
    invoices: len(salesData, 'invoices'),
    salesOrders: len(salesData, 'salesOrders'),
    rawMaterials: len(inventoryData, 'rawMaterials'),
    finishedProducts: len(inventoryData, 'finishedProducts'),
    equipment: len(inventoryData, 'equipment'),
    customers: len(inventoryData, 'customers'),
  };
  return { counts, hasData: Object.values(counts).some((n) => n > 0) };
}

// Adds the month to both shared lists and creates its (empty) data records if
// they do not exist yet. Never touches a month that already has data.
async function ensureMonthExists(month) {
  if (!isValidMonthKey(month)) return { changed: false, keys: [] };
  const tombstones = await getDeletedMonthSet();
  if (tombstones.has(month)) return { changed: false, keys: [] };
  const changedKeys = [];

  const salesList = await readMonthList(SALES_MONTHS_LIST_KEY);
  if (!salesList.includes(month)) {
    await writeMonthList(SALES_MONTHS_LIST_KEY, [...salesList, month]);
    changedKeys.push(SALES_MONTHS_LIST_KEY);
  }
  const inventoryList = await readMonthList(INVENTORY_MONTHS_LIST_KEY);
  if (!inventoryList.includes(month)) {
    await writeMonthList(INVENTORY_MONTHS_LIST_KEY, [...inventoryList, month]);
    changedKeys.push(INVENTORY_MONTHS_LIST_KEY);
  }

  const salesKey = `ww_sales_${month}`;
  const salesResult = await AppData.updateOne({ key: salesKey }, { $setOnInsert: { data: emptySalesMonthPayload() } }, { upsert: true });
  if (salesResult && salesResult.upsertedCount) changedKeys.push(salesKey);
  const inventoryKey = `ww_inventory_${month}`;
  const inventoryResult = await AppData.updateOne({ key: inventoryKey }, { $setOnInsert: { data: emptyInventoryMonthPayload() } }, { upsert: true });
  if (inventoryResult && inventoryResult.upsertedCount) changedKeys.push(inventoryKey);

  return { changed: changedKeys.length > 0, keys: changedKeys };
}

// One-time safety: an earlier update granted edit/delete rights to every supervisor and staff account.
// If that update ever ran, take the rights back from exactly the accounts it touched (they are marked
// "System (default rights)"). Rights the CEO or a manager gave by hand are left alone.
async function undoDefaultRightsGrantOnce() {
  const grantMarker = 'grant-edit-delete-to-supervisors-and-staff-v1';
  const undoMarker = 'undo-grant-edit-delete-v1';
  const doc = await AppData.findOne({ key: 'ww_migrations_v1' }).lean();
  const done = Array.isArray(doc && doc.data) ? doc.data : [];
  if (!done.includes(grantMarker) || done.includes(undoMarker)) return { ran: false };
  const result = await User.updateMany(
    { role: { $in: ['supervisor', 'staff'] }, rights_updated_by: 'System (default rights)' },
    { $set: { can_edit_delete: false, rights_updated_by: null, rights_updated_at: null } },
  );
  await AppData.updateOne({ key: 'ww_migrations_v1' }, { $set: { key: 'ww_migrations_v1', data: [...done, undoMarker] } }, { upsert: true });
  return { ran: true, updated: (result && (result.modifiedCount ?? result.nModified)) || 0 };
}

// Automatic new month: called on server start, hourly, and on every
// /api/months request. Only the actual current month is created.
async function ensureCurrentMonthShared() {
  const currentMonth = currentMonthKeyUtc();
  const result = await ensureMonthExists(currentMonth);
  for (const key of [SALES_MONTHS_LIST_KEY, INVENTORY_MONTHS_LIST_KEY]) {
    const months = await readMonthList(key);
    const visibleMonths = months.filter((month) => month <= currentMonth);
    if (visibleMonths.length !== months.length) {
      await writeMonthList(key, visibleMonths);
      result.changed = true;
      result.keys.push(key);
    }
  }
  result.keys = Array.from(new Set(result.keys));
  if (result.changed && typeof broadcastRealtimeUpdate === 'function') {
    result.keys.forEach((key) => broadcastRealtimeUpdate({ key, source: null }));
  }
  return result;
}

// ── Smart suggestions ──────────────────────────────────────────────────────
// The server learns the values people type into repeating fields (locations,
// suppliers, car types, car numbers, purchase items, accounting descriptions,
// BOM units) and hands them back as dropdown choices. Nothing extra is stored:
// the lists are rebuilt from the saved records, so a new value appears soon
// after it is saved and a value nobody uses any more drops off by itself.
// Names (customers, employees, suppliers' own names), phone numbers, amounts and
// dates are deliberately NOT suggested.
function collectSuggestionLists(docs) {
  const names = ['locations', 'suppliers', 'carTypes', 'carNumbers', 'items', 'descriptions', 'units'];
  const tally = {};
  names.forEach((n) => { tally[n] = new Map(); });
  const add = (list, value) => {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80 || /^n\/a$/i.test(text)) return;
    const key = text.toLowerCase();
    if (!tally[list].has(key)) tally[list].set(key, new Map());
    const spellings = tally[list].get(key);
    spellings.set(text, (spellings.get(text) || 0) + 1);
  };
  const rows = (v) => (Array.isArray(v) ? v : []);
  const collectUnits = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return;
    if (Array.isArray(node)) {
      node.forEach((item) => {
        if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.unit === 'string' && item.unit.trim().toLowerCase() !== 'unit') add('units', item.unit);
        collectUnits(item, depth + 1);
      });
    } else {
      Object.values(node).forEach((child) => collectUnits(child, depth + 1));
    }
  };
  (docs || []).forEach((doc) => {
    const key = String((doc && doc.key) || '');
    const data = doc && doc.data;
    if (key === 'ww_raw_materials') {
      rows(data).forEach((r) => { add('locations', r && r.location); add('suppliers', r && r.supplier); });
    } else if (key === 'ww_finished_products') {
      rows(data).forEach((r) => add('locations', r && r.location));
    } else if (/^ww_inventory_\d{4}-\d{2}$/.test(key) && data && typeof data === 'object') {
      rows(data.rawMaterials).forEach((r) => { add('locations', r && r.location); add('suppliers', r && r.supplier); });
      rows(data.finishedProducts).forEach((r) => add('locations', r && r.location));
    } else if (/^ww_sales_\d{4}-\d{2}$/.test(key) && data && typeof data === 'object') {
      rows(data.invoices).concat(rows(data.salesOrders)).forEach((r) => { add('carTypes', r && r.carType); add('carNumbers', r && r.carNumber); });
    } else if (key === 'ww_purchase_data_v2' && data && typeof data === 'object') {
      rows(data.purchaseOrders).forEach((r) => add('items', r && r.item));
      rows(data.suppliers).forEach((r) => add('suppliers', r && r.name));
    } else if (key === 'ww_accounting_data_v2' && data && typeof data === 'object') {
      rows(data.ledger).concat(rows(data.cashbook)).forEach((r) => add('descriptions', r && r.desc));
    } else if (key === 'ww_bom_data') {
      collectUnits(data, 0);
    }
  });
  const result = {};
  names.forEach((n) => {
    result[n] = Array.from(tally[n].values())
      .map((spellings) => Array.from(spellings.entries()).sort((a, b) => b[1] - a[1])[0][0])
      .sort((a, b) => a.localeCompare(b));
  });
  return result;
}

let suggestionCache = { at: 0, value: null };
// Live currency rates for the Multi-Currency tab (Accounting page)
require('./server/fx-rates').mountFxRoutes(app, { ensureAuthenticated });
// Payroll: settings-driven SSNIT/PAYE calculation and saved payslips
require('./server/payroll').mountPayrollRoutes(app, {
  ensureAuthenticated, ensureRole, AppData, createError, logActivity, nowIso,
  broadcastRealtimeUpdate: (payload) => broadcastRealtimeUpdate(payload),
});
app.get('/api/suggestions', ensureAuthenticated, async (req, res, next) => {
  try {
    if (suggestionCache.value && Date.now() - suggestionCache.at < 10000) return res.json(suggestionCache.value);
    const docs = await AppData.find({
      $or: [
        { key: { $in: ['ww_raw_materials', 'ww_finished_products', 'ww_purchase_data_v2', 'ww_accounting_data_v2', 'ww_bom_data'] } },
        { key: /^ww_inventory_\d{4}-\d{2}$/ },
        { key: /^ww_sales_\d{4}-\d{2}$/ },
      ],
    }).lean();
    const value = collectSuggestionLists(docs);
    suggestionCache = { at: Date.now(), value };
    res.json(value);
  } catch (error) { next(error); }
});

app.get('/api/months', ensureAuthenticated, async (req, res, next) => {
  try {
    await ensureCurrentMonthShared();
    const currentMonth = currentMonthKeyUtc();
    const [sales, inventory, deleted] = await Promise.all([
      readMonthList(SALES_MONTHS_LIST_KEY),
      readMonthList(INVENTORY_MONTHS_LIST_KEY),
      readDeletedMonths(),
    ]);
    res.json({
      current: currentMonth,
      sales: sales.filter((month) => month <= currentMonth),
      inventory: inventory.filter((month) => month <= currentMonth),
      deleted: deleted.map((e) => e.month),
      canManage: canManageMonths(req.user),
    });
  } catch (error) { next(error); }
});

app.get('/api/months/:month/summary', ensureAuthenticated, async (req, res, next) => {
  try {
    const month = String(req.params.month || '').trim();
    if (!isValidMonthKey(month)) throw createError(400, 'Invalid month');
    if (!canManageMonths(req.user)) throw createError(403, 'Only the CEO or a manager can delete a month');
    const [salesDoc, inventoryDoc] = await Promise.all([
      AppData.findOne({ key: `ww_sales_${month}` }).lean(),
      AppData.findOne({ key: `ww_inventory_${month}` }).lean(),
    ]);
    const summary = summarizeMonthData(salesDoc && salesDoc.data, inventoryDoc && inventoryDoc.data);
    res.json({ month, isCurrent: month === currentMonthKeyUtc(), ...summary });
  } catch (error) { next(error); }
});

app.delete('/api/months/:month', ensureAuthenticated, async (req, res, next) => {
  try {
    const month = String(req.params.month || '').trim();
    if (!isValidMonthKey(month)) throw createError(400, 'Invalid month');
    if (!canManageMonths(req.user)) throw createError(403, 'Only the CEO or a manager can delete a month');
    if (month === currentMonthKeyUtc()) {
      throw createError(400, 'The current month cannot be deleted. A new month is added automatically, so it would simply come back.');
    }
    const salesKey = `ww_sales_${month}`;
    const inventoryKey = `ww_inventory_${month}`;
    const [salesDoc, inventoryDoc] = await Promise.all([
      AppData.findOne({ key: salesKey }).lean(),
      AppData.findOne({ key: inventoryKey }).lean(),
    ]);
    const summary = summarizeMonthData(salesDoc && salesDoc.data, inventoryDoc && inventoryDoc.data);
    if (summary.hasData && String((req.body && req.body.confirmMonth) || '') !== month) {
      throw createError(400, `This month contains data. Type ${month} to confirm the deletion.`);
    }

    // Keep a restorable copy (Trash Bin, 30 days) before anything is removed.
    if (summary.hasData) {
      await moveToTrash(
        'month',
        { month, sales: salesDoc ? salesDoc.data : null, inventory: inventoryDoc ? inventoryDoc.data : null },
        `${req.user.name} (${req.user.role})`,
        { kind: 'monthBackup', month },
      );
    }

    await AppData.deleteMany({ key: { $in: [salesKey, inventoryKey] } });
    const [salesList, inventoryList] = await Promise.all([
      readMonthList(SALES_MONTHS_LIST_KEY),
      readMonthList(INVENTORY_MONTHS_LIST_KEY),
    ]);
    await writeMonthList(SALES_MONTHS_LIST_KEY, salesList.filter((m) => m !== month));
    await writeMonthList(INVENTORY_MONTHS_LIST_KEY, inventoryList.filter((m) => m !== month));

    // Tombstone: stops a device that still holds this month from re-uploading it.
    const tombstones = (await readDeletedMonths()).filter((e) => e.month !== month);
    tombstones.push({ month, deletedAt: Date.now(), deletedBy: `${req.user.name} (${req.user.role})` });
    await writeDeletedMonths(tombstones);

    try {
      await logActivity({ req, action: 'delete', entityType: 'month', entityId: month, batchId: getActivityBatchId(req) });
    } catch (_activityErr) { /* logging must never block the delete */ }

    if (typeof broadcastRealtimeUpdate === 'function') {
      [SALES_MONTHS_LIST_KEY, INVENTORY_MONTHS_LIST_KEY, salesKey, inventoryKey].forEach((key) => broadcastRealtimeUpdate({ key, source: null }));
    }
    res.json({ ok: true, month, deleted: summary.counts });
  } catch (error) { next(error); }
});

// Used when someone deliberately adds a month that was deleted earlier.
app.post('/api/months/:month/reopen', ensureAuthenticated, async (req, res, next) => {
  try {
    const month = String(req.params.month || '').trim();
    if (!isValidMonthKey(month)) throw createError(400, 'Invalid month');
    if (month > currentMonthKeyUtc()) throw createError(400, 'Future months are added automatically when the month begins.');
    await clearMonthTombstone(month);
    res.json({ ok: true, month });
  } catch (error) { next(error); }
});

// Management-only data: accounting, production, budgets and the record vault belong to the CEO and
// managers. The page menus already hide these, but the server must refuse them too, otherwise any
// signed-in person could read or change them by calling the data API directly.
// (Set ENFORCE_DATA_KEY_ROLES=false in the server settings to switch this check off.)
const MANAGEMENT_ONLY_DATA_KEYS = new Set([
  'ww_accounting_data_v2', 'ww_tax_records',
  'ww_production_batches', 'ww_daily_production', 'ww_bom_data',
  'ww_cost_centre_budgets', 'ww_record_vault',
  'ww_closed_accounting_periods',
  'ww_company_payment_accounts',
]);
const ENFORCE_DATA_KEY_ROLES = String(process.env.ENFORCE_DATA_KEY_ROLES || 'true').toLowerCase() !== 'false';
function canAccessDataKey(user, key) {
  if (!ENFORCE_DATA_KEY_ROLES || !MANAGEMENT_ONLY_DATA_KEYS.has(String(key))) return true;
  const email = String((user && user.email) || '').toLowerCase();
  const roles = [String((user && user.role) || '').toLowerCase(), ...(SPECIAL_ACCESS_OVERRIDES[email] || [])];
  return roles.includes('ceo') || roles.includes('manager');
}

app.get('/api/app-data-bulk', ensureAuthenticated, async (req, res, next) => {

  try {

    const keys = (req.query.keys || '').split(',').filter(k => isAllowedDataKey(k) && canAccessDataKey(req.user, k));

    if (!keys.length) return res.json({ items: [] });

    const docs = await AppData.find({ key: { $in: keys } }).lean();

    const map = {};

    const savePromises = [];

    for (const d of docs) {

      if (/^ww_sales_\d{4}-\d{2}$/.test(d.key)) {

        const normalized = normalizeSalesMonthPayload(d.key, d.data);

        map[d.key] = normalized;

        const origCount = Array.isArray(d.data && d.data.invoices) ? d.data.invoices.length : -1;

        const normCount = Array.isArray(normalized && normalized.invoices) ? normalized.invoices.length : -1;

        const origDeleted = JSON.stringify((d.data && d.data.deletedInvoiceIds) || []);

        const normDeleted = JSON.stringify((normalized && normalized.deletedInvoiceIds) || []);

        if (origCount !== normCount || origDeleted !== normDeleted) {

          savePromises.push(AppData.updateOne({ key: d.key }, { key: d.key, data: normalized }, { upsert: true }));

        }

      } else {

        if (d.key === 'ww_privileged_action_audit_v1') {

          const pruned = prunePrivilegedActionAuditEntries(Array.isArray(d.data) ? d.data : []);

          map[d.key] = pruned;

          if (pruned.length !== (Array.isArray(d.data) ? d.data.length : 0)) {

            savePromises.push(AppData.updateOne({ key: d.key }, { key: d.key, data: pruned }, { upsert: true }));

          }

          continue;

        }

        map[d.key] = d.data;

      }

    }

    if (savePromises.length) await Promise.all(savePromises);

    res.json({ items: map });

  } catch (error) { next(error); }

});



app.get('/api/app-data/:key', ensureAuthenticated, async (req, res, next) => {

  try {

    const key = req.params.key;

    if (!isAllowedDataKey(key)) return res.status(400).json({ message: 'Invalid key' });
    if (!canAccessDataKey(req.user, key)) return res.status(403).json({ message: 'You do not have access to this data' });

    const doc = await AppData.findOne({ key }).lean();

    if (!doc) return res.json({ key, data: null });

    if (key === 'ww_privileged_action_audit_v1') {

      const pruned = prunePrivilegedActionAuditEntries(Array.isArray(doc.data) ? doc.data : []);

      if (pruned.length !== (Array.isArray(doc.data) ? doc.data.length : 0)) {

        await AppData.updateOne({ key }, { key, data: pruned }, { upsert: true });

      }

      return res.json({ key, data: pruned });

    }

    if (/^ww_sales_\d{4}-\d{2}$/.test(key)) {

      const normalized = normalizeSalesMonthPayload(key, doc.data);

      const origCount = Array.isArray(doc.data && doc.data.invoices) ? doc.data.invoices.length : -1;

      const normCount = Array.isArray(normalized && normalized.invoices) ? normalized.invoices.length : -1;

      const origDel = JSON.stringify((doc.data && doc.data.deletedInvoiceIds) || []);

      const normDel = JSON.stringify((normalized && normalized.deletedInvoiceIds) || []);

      if (origCount !== normCount || origDel !== normDel) {

        await AppData.updateOne({ key }, { key, data: normalized }, { upsert: true });

      }

      return res.json({ key, data: normalized });

    }

    res.json({ key, data: doc.data });

  } catch (error) { next(error); }

});


const CLOSED_ACCOUNTING_PERIODS_KEY = 'ww_closed_accounting_periods';

function normalizeClosedAccountingPeriods(value) {
  return normalizeClosedPeriods(value);
}

function stableAccountingRow(row) {
  return JSON.stringify(row == null ? null : row);
}

async function readClosedAccountingPeriods() {
  const doc = await AppData.findOne({ key: CLOSED_ACCOUNTING_PERIODS_KEY }).lean();
  return normalizeClosedAccountingPeriods(doc && doc.data);
}

function assertClosedAccountingPeriodUnchanged(priorAccounting, incomingAccounting, closedPeriods) {
  const activePeriods = activeClosedPeriods(closedPeriods);
  if (!activePeriods.length) return;
  const closed = new Set(activePeriods.map((row) => row.month));
  const buckets = ['ledger', 'cashbook', 'salaries', 'assets'];

  for (const bucket of buckets) {
    const priorRows = Array.isArray(priorAccounting[bucket]) ? priorAccounting[bucket] : [];
    const incomingRows = Array.isArray(incomingAccounting[bucket]) ? incomingAccounting[bucket] : [];
    const priorClosed = priorRows.filter((row) => closed.has(String(row.date || row.month || '').slice(0, 7)));
    const incomingClosed = incomingRows.filter((row) => closed.has(String(row.date || row.month || '').slice(0, 7)));
    const priorKeys = priorClosed.map(stableAccountingRow).sort();
    const incomingKeys = incomingClosed.map(stableAccountingRow).sort();
    if (JSON.stringify(priorKeys) !== JSON.stringify(incomingKeys)) {
      const month = priorClosed.concat(incomingClosed)
        .map((row) => String(row.date || row.month || '').slice(0, 7))
        .find((value) => closed.has(value)) || 'closed period';
      throw createError(409, `${month} is closed. Reopen the period before adding or changing accounting records.`);
    }
  }
}

const COMPANY_PAYMENT_ACCOUNTS_KEY = 'ww_company_payment_accounts';

function normalizeCompanyPaymentAccounts(value) {
  const source = Array.isArray(value)
    ? value
    : (value && typeof value === 'object' && Array.isArray(value.accounts) ? value.accounts : []);
  return source
    .filter((row) => row && typeof row === 'object')
    .map((row) => ({
      id: String(row.id || ''),
      type: ['bank', 'momo'].includes(String(row.type || '').trim().toLowerCase())
        ? String(row.type).trim().toLowerCase()
        : 'bank',
      provider: String(row.provider || '').trim(),
      accountName: String(row.accountName || '').trim(),
      accountNumber: String(row.accountNumber || '').replace(/\s+/g, '').trim(),
      branch: String(row.branch || '').trim(),
      currency: String(row.currency || 'GH₵').trim(),
      status: String(row.status || 'Active').trim(),
      createdAt: row.createdAt || null,
      updatedAt: row.updatedAt || null,
      updatedByName: row.updatedByName || null,
    }))
    .filter((row) => row.provider && row.accountName && row.accountNumber);
}

app.get('/api/company-payment-accounts', ensureAuthenticated, ensureRole('accounting'), async (_req, res, next) => {
  try {
    const doc = await AppData.findOne({ key: COMPANY_PAYMENT_ACCOUNTS_KEY }).lean();
    res.json({ accounts: normalizeCompanyPaymentAccounts(doc && doc.data) });
  } catch (error) {
    next(error);
  }
});

app.put('/api/company-payment-accounts', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {
  try {
    const incoming = normalizeCompanyPaymentAccounts(req.body && req.body.accounts);
    const existingDoc = await AppData.findOne({ key: COMPANY_PAYMENT_ACCOUNTS_KEY }).lean();
    const existing = normalizeCompanyPaymentAccounts(existingDoc && existingDoc.data);
    const existingById = new Map(existing.map((row) => [row.id, row]));
    const now = nowIso();
    const seenNumbers = new Set();
    const incomingIds = new Set(incoming.map((row) => row.id).filter(Boolean));
    const removed = existing.filter((row) => !incomingIds.has(row.id));
    if (removed.length) {
      throw createError(409, 'Company payment accounts cannot be deleted. Set a record to inactive instead.');
    }

    const accounts = incoming.map((row) => {
      if (!row.accountNumber || !row.provider || !row.accountName) {
        throw createError(400, 'Payment account provider, account name and account number are required');
      }
      if (seenNumbers.has(`${row.type}:${row.accountNumber}`)) {
        throw createError(409, 'Duplicate payment account number');
      }
      seenNumbers.add(`${row.type}:${row.accountNumber}`);

      const old = row.id ? existingById.get(row.id) : null;

      return {
        ...row,
        id: old ? old.id : `PAY-${crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}`,
        createdAt: old ? (old.createdAt || now) : now,
        updatedAt: now,
        updatedByName: req.user.name || req.user.email,
      };
    });

    await AppData.updateOne(
      { key: COMPANY_PAYMENT_ACCOUNTS_KEY },
      { key: COMPANY_PAYMENT_ACCOUNTS_KEY, data: accounts },
      { upsert: true },
    );
    await logActivity({
      req,
      action: 'update',
      entityType: 'companyPaymentAccounts',
      entityId: COMPANY_PAYMENT_ACCOUNTS_KEY,
      details: `Updated ${accounts.length} company payment account(s)`,
    });
    res.json({ ok: true, accounts });
  } catch (error) {
    next(error);
  }
});

require('./server/accounting-reconciliations').mountAccountingReconciliationRoutes(app, {
  ensureAuthenticated,
  ensureRole,
  AppData,
  logActivity,
  nowIso,
  createError,
  normalizeCompanyPaymentAccounts,
});

app.get('/api/accounting/periods', ensureAuthenticated, ensureRole('accounting'), async (_req, res, next) => {
  try {
    res.json({ periods: await readClosedAccountingPeriods() });
  } catch (error) {
    next(error);
  }
});

app.post('/api/accounting/periods/:month/close', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {
  try {
    const month = String(req.params.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) throw createError(400, 'Invalid accounting period');
    const reason = String(req.body.reason || '').trim();
    if (!reason) throw createError(400, 'A closing reason is required');
    const periods = await readClosedAccountingPeriods();
    if (periods.some((row) => row.month === month && !row.reopenedAt)) throw createError(409, `${month} is already closed`);
    periods.push({
      month,
      reason,
      closedAt: nowIso(),
      closedByName: req.user.name || req.user.email,
      closedByRole: req.user.role,
      reopenedAt: null,
      reopenedByName: null,
    });
    await AppData.updateOne(
      { key: CLOSED_ACCOUNTING_PERIODS_KEY },
      { key: CLOSED_ACCOUNTING_PERIODS_KEY, data: periods },
      { upsert: true },
    );
    await logActivity({ req, action: 'update', entityType: 'accountingPeriods', entityId: month, details: `closed: ${reason}` });
    res.json({ ok: true, periods });
  } catch (error) {
    next(error);
  }
});

app.post('/api/accounting/periods/:month/reopen', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {
  try {
    const month = String(req.params.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) throw createError(400, 'Invalid accounting period');
    const reason = String(req.body.reason || '').trim();
    if (!reason) throw createError(400, 'A reopening reason is required');
    const periods = await readClosedAccountingPeriods();
    const existing = periods.find((row) => row.month === month && !row.reopenedAt);
    if (!existing) throw createError(404, `${month} is not closed`);
    existing.reopenedAt = nowIso();
    existing.reopenedByName = req.user.name || req.user.email;
    existing.reopenedReason = reason;
    await AppData.updateOne(
      { key: CLOSED_ACCOUNTING_PERIODS_KEY },
      { key: CLOSED_ACCOUNTING_PERIODS_KEY, data: periods },
      { upsert: true },
    );
    await logActivity({ req, action: 'update', entityType: 'accountingPeriods', entityId: month, details: `reopened: ${reason}` });
    res.json({ ok: true, periods });
  } catch (error) {
    next(error);
  }
});

app.put('/api/app-data/:key', ensureAuthenticated, async (req, res, next) => {

  try {

    const key = req.params.key;

    const source = req.body && req.body.__source && typeof req.body.__source === 'object'

      ? { instanceId: String(req.body.__source.instanceId || '').trim() }

      : null;

    if (!isAllowedDataKey(key)) return res.status(400).json({ message: 'Invalid key' });
    if (!canAccessDataKey(req.user, key)) return res.status(403).json({ message: 'You do not have access to this data' });
    // Month manager: a device that still holds a deleted month must not bring it back.
    if (key === 'ww_sales_months' || key === 'ww_inventory_months') {
      const deletedMonths = await getDeletedMonthSet();
      if (req.body && Array.isArray(req.body.data)) {
        const currentMonth = currentMonthKeyUtc();
        req.body.data = req.body.data
          .map(String)
          .filter((month) => isValidMonthKey(month) && month <= currentMonth && !deletedMonths.has(month));
      }
    } else {
      const monthKeyMatch = /^ww_(?:sales|inventory)_(\d{4}-\d{2})$/.exec(String(key));
      if (monthKeyMatch && (await getDeletedMonthSet()).has(monthKeyMatch[1])) {
        return res.status(409).json({ ok: false, code: 'MONTH_DELETED', message: `${monthKeyMatch[1]} was deleted by the CEO or a manager. Refresh the page to continue.` });
      }
      if (monthKeyMatch && monthKeyMatch[1] > currentMonthKeyUtc()) {
        const existingMonth = await AppData.findOne({ key }).select('_id').lean();
        if (!existingMonth) {
          return res.status(400).json({ ok: false, code: 'FUTURE_MONTH', message: 'Future months are added automatically when the month begins.' });
        }
      }
    }

    if (key === 'ww_privileged_action_audit_v1') {
      const incoming = Array.isArray(req.body.data) ? req.body.data : [];
      const pruned = prunePrivilegedActionAuditEntries(incoming);
      await AppData.updateOne({ key }, { key, data: pruned }, { upsert: true });
      return res.json({ ok: true, key, data: pruned });
    }



    if (/^ww_sales_\d{4}-\d{2}$/.test(String(key))) {

      // Apply deletion guard BEFORE normalizing. Normalizing first runs pickNewerRecord

      // on raw incoming data and can revive deleted invoices before the guard runs.

      const incoming = req.body.data && typeof req.body.data === 'object' ? req.body.data : {};

      const existingDoc = await AppData.findOne({ key }).lean();

      const serverData = existingDoc && existingDoc.data && typeof existingDoc.data === 'object' ? existingDoc.data : {};

      // Strict safety mode: reject payloads where the same client transaction key
      // points to different invoice IDs. This prevents silent duplicate creation
      // outside the explicit Add Invoice flow.
      const serverTxnToInvoiceId = new Map();
      for (const inv of (Array.isArray(serverData.invoices) ? serverData.invoices : [])) {
        if (!inv || !inv.id) continue;
        const txn = getClientTxnKey(inv);
        if (!txn) continue;
        serverTxnToInvoiceId.set(txn, String(inv.id).trim());
      }
      const incomingTxnToInvoiceId = new Map();
      for (const inv of (Array.isArray(incoming.invoices) ? incoming.invoices : [])) {
        if (!inv || !inv.id) continue;
        const id = String(inv.id).trim();
        if (!id) continue;
        const txn = getClientTxnKey(inv);
        if (!txn) continue;
        const incomingMappedId = incomingTxnToInvoiceId.get(txn);
        if (incomingMappedId && incomingMappedId !== id) {
          return res.status(409).json({
            message: 'Rejected: same transaction key mapped to multiple invoice IDs.',
            code: 'TXN_KEY_CONFLICT',
            txnKey: txn,
            invoiceIds: [incomingMappedId, id],
          });
        }
        incomingTxnToInvoiceId.set(txn, id);
        const serverMappedId = serverTxnToInvoiceId.get(txn);
        if (serverMappedId && serverMappedId !== id) {
          return res.status(409).json({
            message: 'Rejected: transaction key already belongs to another invoice ID on server.',
            code: 'TXN_KEY_CONFLICT',
            txnKey: txn,
            invoiceIds: [serverMappedId, id],
          });
        }
      }



      // Merge deletedInvoiceIds from both sources — deletions are permanent.

      const deletedInvoiceIds = new Set([

        ...(Array.isArray(serverData.deletedInvoiceIds) ? serverData.deletedInvoiceIds : []),

        ...(Array.isArray(incoming.deletedInvoiceIds) ? incoming.deletedInvoiceIds : []),

      ].map((id) => String(id || '').trim()).filter(Boolean));



      const deletedOrderIds = new Set([

        ...(Array.isArray(serverData.deletedOrderIds) ? serverData.deletedOrderIds : []),

        ...(Array.isArray(incoming.deletedOrderIds) ? incoming.deletedOrderIds : []),

      ].map((id) => String(id || '').trim()).filter(Boolean));



      // Build server invoice map for record-by-record merge.

      const serverInvoiceMap = new Map();

      for (const inv of (Array.isArray(serverData.invoices) ? serverData.invoices : [])) {

        if (inv && inv.id && !deletedInvoiceIds.has(String(inv.id).trim()))

          serverInvoiceMap.set(String(inv.id).trim(), inv);

      }



      // Strip deleted from incoming, merge with server copies.

      const seenIds = new Set();

      const mergedInvoices = [];

      for (const inv of (Array.isArray(incoming.invoices) ? incoming.invoices : [])) {

        if (!inv || !inv.id) continue;

        const id = String(inv.id).trim();

        const hasTxn = !!getClientTxnKey(inv);

        const isExistingServerInvoice = serverInvoiceMap.has(id);

        if (deletedInvoiceIds.has(id) || seenIds.has(id)) continue;

        // Hard guard: only Add-flow invoices (with transaction key) can create

        // brand-new IDs during month sync. Existing server IDs may still update.

        if (!isExistingServerInvoice && !hasTxn) continue;

        seenIds.add(id);

        mergedInvoices.push(pickNewerRecord(serverInvoiceMap.get(id), inv));

      }

      for (const [id, inv] of serverInvoiceMap.entries()) {

        if (!seenIds.has(id)) {

          seenIds.add(id); // BUG FIX: mark as seen so re-POSTs can't double-add

          mergedInvoices.push(inv);

        }

      }

      // BUG FIX: sort merged invoices by createdAt so ordering is always consistent

      mergedInvoices.sort((a, b) => {

        const ta = new Date(a.createdAt || a.date || 0).getTime();

        const tb = new Date(b.createdAt || b.date || 0).getTime();

        return ta - tb;

      });



      const activeInvoiceIds = new Set(mergedInvoices.map((inv) => String(inv.id).trim()));



      // Same for orders.

      const serverOrderMap = new Map();

      for (const ord of (Array.isArray(serverData.salesOrders) ? serverData.salesOrders : [])) {

        if (!ord || !ord.id) continue;

        const src = String(ord.sourceInvoiceId || '').trim();

        if (!deletedOrderIds.has(String(ord.id).trim()) && activeInvoiceIds.has(src))

          serverOrderMap.set(String(ord.id).trim(), ord);

      }



      const seenOrdIds = new Set();

      const mergedOrders = [];

      for (const ord of (Array.isArray(incoming.salesOrders) ? incoming.salesOrders : [])) {

        if (!ord || !ord.id) continue;

        const id = String(ord.id).trim();

        const src = String(ord.sourceInvoiceId || '').trim();

        const hasTxn = !!getClientTxnKey(ord);

        const isExistingServerOrder = serverOrderMap.has(id);

        if (deletedOrderIds.has(id) || deletedInvoiceIds.has(src) || !activeInvoiceIds.has(src) || seenOrdIds.has(id)) continue;

        // Hard guard for new sales order IDs too: require transaction key.

        if (!isExistingServerOrder && !hasTxn) continue;

        seenOrdIds.add(id);

        mergedOrders.push(pickNewerRecord(serverOrderMap.get(id), ord));

      }

      for (const [id, ord] of serverOrderMap.entries()) {

        if (!seenOrdIds.has(id)) {

          seenOrdIds.add(id); // BUG FIX: mark as seen to prevent future double-adds

          mergedOrders.push(ord);

        }

      }

      // BUG FIX: sort merged orders by createdAt for consistent ordering

      mergedOrders.sort((a, b) => {

        const ta = new Date(a.createdAt || a.date || 0).getTime();

        const tb = new Date(b.createdAt || b.date || 0).getTime();

        return ta - tb;

      });



      const normalized = normalizeSalesMonthPayload(key, {

        ...incoming,

        invoices: mergedInvoices,

        salesOrders: mergedOrders,

        deletedInvoiceIds: Array.from(deletedInvoiceIds),

        deletedOrderIds: Array.from(deletedOrderIds),

      });



      // ── Diff-based activity logging ──
      // This route (bulk sales-month sync) is the actual save path used by the
      // Sales & Invoicing page's Add/Edit Invoice flow — but bulk-sync writes
      // don't log activity automatically (see README §11: "Any new bulk-sync
      // route... remember logActivity() is not called automatically for bulk
      // writes"). Without this, invoice adds/edits made from that page never
      // reached the ActivityLog collection, so the dashboard's "Business
      // activity" card kept showing whatever the last logActivity-covered
      // event was (e.g. from PUT /api/invoices/:id/status) instead of today's
      // real changes. Diff previous vs. merged invoices to log creates,
      // content updates, and deletions under one batch.
      try {

        const previousInvoiceMap = new Map();

        for (const inv of (Array.isArray(serverData.invoices) ? serverData.invoices : [])) {

          if (inv && inv.id) previousInvoiceMap.set(String(inv.id).trim(), inv);

        }

        const previousDeletedIds = new Set(

          (Array.isArray(serverData.deletedInvoiceIds) ? serverData.deletedInvoiceIds : [])

            .map((id) => String(id || '').trim())

            .filter(Boolean)

        );

        const activityBatchId = getActivityBatchId(req);

        // Sales orders are logged as "sales" so the feed counts an order + its invoice as one sales record.
        await logIdOrContentDiffActivity({
          req,
          entityType: 'sales',
          previousArr: Array.isArray(serverData.salesOrders) ? serverData.salesOrders : [],
          nextArr: normalized.salesOrders,
          batchId: activityBatchId,
          ignoreFields: ['sourceInvoiceId', 'clientTxnKey', 'txnKey'],
        });
        const INVOICE_ACTIVITY_FIELDS = ['customer', 'amount', 'status', 'date', 'paymentMode', 'carType', 'carNumber', 'promo'];

        for (const inv of normalized.invoices) {

          if (!inv || !inv.id) continue;

          const id = String(inv.id).trim();

          const prev = previousInvoiceMap.get(id);

          if (!prev) {

            await logActivity({ req, action: 'create', entityType: 'invoices', entityId: id, batchId: activityBatchId });

            continue;

          }

          const changes = collectChangedFields(

            INVOICE_ACTIVITY_FIELDS.map((field) => ({ field, oldValue: prev[field], newValue: inv[field] }))

          );

          if (changes.length) {

            await logActivity({ req, action: 'update', entityType: 'invoices', entityId: id, batchId: activityBatchId, changes });

          }

        }

        for (const id of deletedInvoiceIds) {

          if (previousDeletedIds.has(id)) continue;

          if (!previousInvoiceMap.has(id)) continue;

          await logActivity({ req, action: 'delete', entityType: 'invoices', entityId: id, batchId: activityBatchId });

        }

      } catch (activityErr) {

        // Never let activity logging failures block the actual save.

        console.error('[ActivityLog] Failed to log sales-month activity:', activityErr && activityErr.message);

      }



      await AppData.updateOne({ key }, { key, data: normalized }, { upsert: true });

      if (typeof broadcastRealtimeUpdate === 'function') broadcastRealtimeUpdate({ key, source });

      return res.json({ ok: true });

    }



    // Non-sales keys: simple normalize and save.

    // ── Content-diff activity logging ──
    // Same gap as the sales-month branch above: Inventory (raw materials /
    // finished products), Production (batches), Purchase & Vendors (POs /
    // suppliers), and Accounting (ledger / cashbook / salaries / assets) all
    // save through this generic bulk-sync branch, which never logged to
    // ActivityLog. Unlike invoices, most of these rows don't carry a stable
    // 'id' we can diff on (accounting ledger/cashbook rows especially), so we
    // diff by row content instead: a row that disappears from "previous" and
    // reappears in "next" nets out as unchanged; a net increase in a row's
    // count logs that many creates, a net decrease logs that many deletes.
    // This can't distinguish an in-place edit from a delete+re-add, which is
    // an accepted limitation (mirrors the count-based approach already used
    // client-side for the local audit trail) but it means adds and removes on
    // these pages now show up at all, which they did not before.

    const priorDocForActivity = await AppData.findOne({ key }).lean();

    const priorDataForActivity = priorDocForActivity && priorDocForActivity.data;

    if (key === 'ww_accounting_data_v2') {
      const priorAccounting = priorDataForActivity && typeof priorDataForActivity === 'object'
        ? priorDataForActivity
        : {};
      const incomingAccounting = req.body.data && typeof req.body.data === 'object'
        ? req.body.data
        : {};

      const closedPeriods = await readClosedAccountingPeriods();
      assertClosedAccountingPeriodUnchanged(priorAccounting, incomingAccounting, closedPeriods);

      try {
        validateLedgerPostings(
          Array.isArray(priorAccounting.ledger) ? priorAccounting.ledger : [],
          Array.isArray(incomingAccounting.ledger) ? incomingAccounting.ledger : [],
        );
      } catch (postingError) {
        throw createError(409, postingError.message);
      }

      incomingAccounting.ledger = stampLedgerActor(
        Array.isArray(incomingAccounting.ledger) ? incomingAccounting.ledger : [],
        req.user,
      );
    }

    const normalized = normalizeSalesMonthPayload(key, req.body.data);

    try {

      const activityBatchId = getActivityBatchId(req);

      const priorObj = priorDataForActivity && typeof priorDataForActivity === 'object' ? priorDataForActivity : {};

      const nextObj = normalized && typeof normalized === 'object' ? normalized : {};

      // Every other page that saves through this route is logged too, so the
      // Business Activity feed shows what each person did on any page.
      if (/^ww_inventory_\d{4}-\d{2}$/.test(String(key))) {
        // Raw materials / finished products are logged via their own shared keys; the
        // monthly payload adds equipment and customers (Inventory page tabs).
        await logIdOrContentDiffActivity({ req, entityType: 'equipment', previousArr: priorObj.equipment, nextArr: nextObj.equipment, batchId: activityBatchId });
        await logIdOrContentDiffActivity({ req, entityType: 'customers', previousArr: priorObj.customers, nextArr: nextObj.customers, batchId: activityBatchId });
      }
      if (key === 'ww_sales_months' || key === 'ww_inventory_months') {
        const before = new Set(Array.isArray(priorDataForActivity) ? priorDataForActivity.map(String) : []);
        for (const m of (Array.isArray(normalized) ? normalized.map(String) : [])) {
          if (!before.has(m)) await logActivity({ req, action: 'create', entityType: 'month', entityId: m, batchId: activityBatchId });
        }
      }
      if (key === 'ww_bom_data') {
        await logObjectChangeActivity({ req, entityType: 'bom', previousObj: priorObj, nextObj, batchId: activityBatchId });
      }
      if (key === 'ww_cost_centre_budgets') {
        await logObjectChangeActivity({ req, entityType: 'budget', previousObj: priorObj, nextObj, batchId: activityBatchId });
      }
      if (key === 'ww_raw_materials') {
        await logIdOrContentDiffActivity({ req, entityType: 'inventory', previousArr: priorDataForActivity, nextArr: normalized, batchId: activityBatchId });
      } else if (key === 'ww_finished_products') {
        await logIdOrContentDiffActivity({ req, entityType: 'finishedProducts', previousArr: priorDataForActivity, nextArr: normalized, batchId: activityBatchId });
      } else if (key === 'ww_production_batches') {

        await logContentDiffActivity({ req, entityType: 'production', previousArr: priorDataForActivity, nextArr: normalized, batchId: activityBatchId });

      } else if (key === 'ww_purchase_data_v2') {

        await logContentDiffActivity({ req, entityType: 'purchaseOrders', previousArr: priorObj.purchaseOrders, nextArr: nextObj.purchaseOrders, batchId: activityBatchId });

        await logContentDiffActivity({ req, entityType: 'vendors', previousArr: priorObj.suppliers, nextArr: nextObj.suppliers, batchId: activityBatchId });

      } else if (key === 'ww_accounting_data_v2') {

        await logContentDiffActivity({ req, entityType: 'accounting', previousArr: priorObj.ledger, nextArr: nextObj.ledger, batchId: activityBatchId });

        await logContentDiffActivity({ req, entityType: 'accounting', previousArr: priorObj.cashbook, nextArr: nextObj.cashbook, batchId: activityBatchId });

        await logContentDiffActivity({ req, entityType: 'accounting', previousArr: priorObj.salaries, nextArr: nextObj.salaries, batchId: activityBatchId });

        await logContentDiffActivity({ req, entityType: 'accounting', previousArr: priorObj.assets, nextArr: nextObj.assets, batchId: activityBatchId });
        await logContentDiffActivity({ req, entityType: 'accounting', previousArr: priorObj.currencies, nextArr: nextObj.currencies, batchId: activityBatchId });

      }

    } catch (activityErr) {

      // Never let activity logging failures block the actual save.

      console.error('[ActivityLog] Failed to log app-data activity for', key, activityErr && activityErr.message);

    }

    await AppData.updateOne({ key }, { key, data: normalized }, { upsert: true });

    if (typeof broadcastRealtimeUpdate === 'function') broadcastRealtimeUpdate({ key, source });

    res.json({ ok: true });

  } catch (error) { next(error); }

});



app.get('/api/live-updates', ensureAuthenticated, (req, res) => {

  res.setHeader('Content-Type', 'text/event-stream');

  res.setHeader('Cache-Control', 'no-cache');

  res.setHeader('Connection', 'keep-alive');

  res.setHeader('X-Accel-Buffering', 'no');

  res.flushHeaders();

  res.write(': connected\n\n');

  sseClients.add(res);

  const heartbeat = setInterval(() => {

    try { res.write(': ping\n\n'); } catch (_e) { clearInterval(heartbeat); sseClients.delete(res); }

  }, 25000);

  req.on('close', () => { clearInterval(heartbeat); sseClients.delete(res); });

});



/* ═══════════════════════════════════════════════

   TAX RECORDS (Accounting)

   ═══════════════════════════════════════════════ */

const TAX_RECORDS_KEY = 'ww_tax_records';

function normalizeTaxType(value) {

  const raw = String(value || '').trim();

  if (!raw) return 'Other';

  return raw;

}

function computeTaxRecordStatus(record) {

  if (record && record.paidDate) return 'Paid';

  const dueMs = Date.parse(String(record && record.dueDate || ''));

  if (!Number.isFinite(dueMs)) return 'Pending';

  const now = new Date();

  const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime();

  return todayEnd > dueMs ? 'Overdue' : 'Pending';

}

function normalizeTaxRecords(records) {

  const rows = Array.isArray(records) ? records : [];

  return rows.map((row) => {

    const taxId = String(row && row.taxId || '').trim();

    const type = normalizeTaxType(row && row.type);

    const period = String(row && row.period || '').trim();

    const amount = Number(row && row.amount || 0);

    const dueDate = String(row && row.dueDate || '').trim();

    const paidDate = String(row && row.paidDate || '').trim();

    const createdAt = String(row && row.createdAt || '').trim() || nowIso();

    const normalized = {

      taxId,

      type,

      period,

      amount: Number.isFinite(amount) ? amount : 0,

      dueDate,

      paidDate: paidDate || null,

      createdAt,

    };

    normalized.status = computeTaxRecordStatus(normalized);

    return normalized;

  }).filter((row) => row.taxId);

}

async function readTaxRecords() {

  const doc = await AppData.findOne({ key: TAX_RECORDS_KEY }).lean();

  return normalizeTaxRecords(doc && doc.data);

}

async function writeTaxRecords(records, source = null) {

  const normalized = normalizeTaxRecords(records);

  await AppData.updateOne(

    { key: TAX_RECORDS_KEY },

    { key: TAX_RECORDS_KEY, data: normalized },

    { upsert: true },

  );

  if (typeof broadcastRealtimeUpdate === 'function') {

    broadcastRealtimeUpdate({ key: TAX_RECORDS_KEY, source });

  }

  return normalized;

}

function nextTaxId(records) {

  const rows = Array.isArray(records) ? records : [];

  const maxNum = rows.reduce((max, row) => {

    const m = /^TAX-(\d+)$/.exec(String(row && row.taxId || '').trim());

    if (!m) return max;

    const n = Number(m[1]);

    return Number.isFinite(n) ? Math.max(max, n) : max;

  }, 0);

  return `TAX-${String(maxNum + 1).padStart(3, '0')}`;

}

app.get('/api/tax-records', ensureAuthenticated, ensureRole('accounting'), async (_req, res, next) => {

  try {

    const records = await readTaxRecords();

    records.sort((a, b) => toIsoMs(b.dueDate || b.createdAt) - toIsoMs(a.dueDate || a.createdAt));

    res.json({ records });

  } catch (error) {

    next(error);

  }

});

app.post('/api/tax-records', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {

  try {

    requireFields(req.body, ['type', 'period', 'amount', 'dueDate']);

    const records = await readTaxRecords();

    const record = {

      taxId: nextTaxId(records),

      type: normalizeTaxType(req.body.type),

      period: String(req.body.period || '').trim(),

      amount: Number(req.body.amount || 0),

      dueDate: String(req.body.dueDate || '').trim(),

      paidDate: null,

      createdAt: nowIso(),

    };

    record.status = computeTaxRecordStatus(record);

    const source = extractRealtimeSource(req);

    const saved = await writeTaxRecords([...records, record], source);

    const inserted = saved.find((row) => row.taxId === record.taxId) || record;

    await logActivity({ req, action: 'create', entityType: 'taxRecords', entityId: inserted.taxId });

    res.status(201).json({ ok: true, record: inserted });

  } catch (error) {

    next(error);

  }

});

app.patch('/api/tax-records/:taxId', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {

  try {

    const taxId = String(req.params.taxId || '').trim();

    if (!taxId) throw createError(400, 'Tax ID is required');

    const records = await readTaxRecords();

    const idx = records.findIndex((row) => row.taxId === taxId);

    if (idx < 0) throw createError(404, 'Tax record not found');

    const current = records[idx];

    const nextRecord = {

      ...current,

      type: req.body.type !== undefined ? normalizeTaxType(req.body.type) : current.type,

      period: req.body.period !== undefined ? String(req.body.period || '').trim() : current.period,

      amount: req.body.amount !== undefined ? Number(req.body.amount || 0) : current.amount,

      dueDate: req.body.dueDate !== undefined ? String(req.body.dueDate || '').trim() : current.dueDate,

      paidDate: req.body.paidDate !== undefined ? (String(req.body.paidDate || '').trim() || null) : current.paidDate,

    };

    nextRecord.status = computeTaxRecordStatus(nextRecord);

    records[idx] = nextRecord;

    const source = extractRealtimeSource(req);

    const saved = await writeTaxRecords(records, source);

    const updated = saved.find((row) => row.taxId === taxId) || nextRecord;

    const changes = collectChangedFields([
      { field: 'type', oldValue: current.type, newValue: nextRecord.type },
      { field: 'period', oldValue: current.period, newValue: nextRecord.period },
      { field: 'amount', oldValue: current.amount, newValue: nextRecord.amount },
      { field: 'dueDate', oldValue: current.dueDate, newValue: nextRecord.dueDate },
      { field: 'paidDate', oldValue: current.paidDate, newValue: nextRecord.paidDate },
      { field: 'status', oldValue: current.status, newValue: nextRecord.status },
    ]);
    await logActivity({ req, action: 'update', entityType: 'taxRecords', entityId: taxId, changes });

    res.json({ ok: true, record: updated });

  } catch (error) {

    next(error);

  }

});

app.delete('/api/tax-records/:taxId', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {

  try {

    const taxId = String(req.params.taxId || '').trim();

    if (!taxId) throw createError(400, 'Tax ID is required');

    const records = await readTaxRecords();

    const existing = records.find((row) => row.taxId === taxId);

    if (!existing) throw createError(404, 'Tax record not found');

    await moveToTrash('accounting', existing, `${req.user.name} (${req.user.role})`, {
      kind: 'appDataArray',
      key: 'ww_tax_records',
    });

    const nextRecords = records.filter((row) => row.taxId !== taxId);

    const source = extractRealtimeSource(req);

    await writeTaxRecords(nextRecords, source);

    await logActivity({ req, action: 'delete', entityType: 'taxRecords', entityId: taxId });

    res.json({ ok: true });

  } catch (error) {

    next(error);

  }

});



/* Generic resource GET (must be AFTER specific /api/* routes) */

app.get('/api/:resource', ensureAuthenticated, async (req, res, next) => {

  try {

    const resource = req.params.resource;

    if (resource === 'trash') { next(); return; }

    ensureRole(resource)(req, res, (error) => { if (error) throw error; });

    res.json(await getCollection(resource));

  } catch (error) {

    next(error);

  }

});



/* ═══════════════════════════════════════════════

   CREATE ROUTES

   ═══════════════════════════════════════════════ */



app.post('/api/users', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

    requireFields(req.body, ['name', 'email', 'role', 'password']);

    const nextRole = String(req.body.role).trim().toLowerCase();
    if (!['ceo', 'manager', 'supervisor', 'staff'].includes(nextRole)) throw createError(400, 'Please select a valid role');
    const explicitCanEditDelete = typeof req.body.canEditDelete === 'boolean' ? !!req.body.canEditDelete : undefined;
    const nextCanEditDelete = (nextRole === 'ceo' || nextRole === 'manager')
      ? true
      : (typeof explicitCanEditDelete === 'boolean' ? explicitCanEditDelete : defaultCanEditDeleteForRole(nextRole));
    const actorName = String(req.user.name || req.user.email || 'System').trim();

    const user = await User.create({

      name: String(req.body.name).trim(),

      email: String(req.body.email).trim().toLowerCase(),

      password_hash: bcrypt.hashSync(String(req.body.password), 10),

      role: nextRole,
      can_edit_delete: nextCanEditDelete,
      rights_updated_by: (typeof explicitCanEditDelete === 'boolean') ? actorName : null,
      rights_updated_at: (typeof explicitCanEditDelete === 'boolean') ? new Date().toISOString() : null,

      status: req.body.status || 'Active',

    });

    if (typeof explicitCanEditDelete === 'boolean') {
      await UserRightsAudit.create({
        user_id: user._id,
        changed_by: actorName,
        changed_at: new Date().toISOString(),
        old_can_edit_delete: null,
        new_can_edit_delete: nextCanEditDelete,
        note: 'Rights set during user creation',
      });
    }

    await logActivity({ req, action: 'create', entityType: 'users', entityId: user._id });

    res.status(201).json({ id: user._id });

  } catch (error) {

    if (error.code === 11000) { next(createError(409, 'A user with this email already exists')); return; }

    next(error);

  }

});



app.post('/api/customers', ensureAuthenticated, ensureRole('customers'), async (req, res, next) => {

  try {

    requireFields(req.body, ['name', 'type']);

    const doc = await Customer.create({

      name: req.body.name, type: req.body.type,

      phone: req.body.phone || '', email: req.body.email || '',

      address: req.body.address || '', status: req.body.status || 'Active',

    });

    await logActivity({ req, action: 'create', entityType: 'customers', entityId: doc._id });

    res.status(201).json({ id: doc._id });

  } catch (error) { next(error); }

});



app.post('/api/vendors', ensureAuthenticated, ensureRole('vendors'), async (req, res, next) => {

  try {

    requireFields(req.body, ['name', 'category']);

    const doc = await Vendor.create({

      name: req.body.name, category: req.body.category,

      phone: req.body.phone || '', email: req.body.email || '',

      address: req.body.address || '', status: req.body.status || 'Active',

    });

    await logActivity({ req, action: 'create', entityType: 'vendors', entityId: doc._id });

    res.status(201).json({ id: doc._id });

  } catch (error) { next(error); }

});



app.post('/api/inventory', ensureAuthenticated, ensureRole('inventory'), async (req, res, next) => {

  try {

    requireFields(req.body, ['name', 'category', 'quantity', 'unit', 'reorderLevel', 'unitCost']);

    const quantity = Number(req.body.quantity);

    const reorderLevel = Number(req.body.reorderLevel);

    const timestamp = nowIso();

    const doc = await InventoryItem.create({

      name: req.body.name, category: req.body.category, quantity, unit: req.body.unit,

      reorder_level: reorderLevel, unit_cost: Number(req.body.unitCost),

      status: computeInventoryStatus(quantity, reorderLevel), last_updated: timestamp,

    });

    await logActivity({ req, action: 'create', entityType: 'inventory', entityId: doc._id });

    res.status(201).json({ id: doc._id });

  } catch (error) { next(error); }

});



app.post('/api/machines', ensureAuthenticated, ensureRole('machines'), async (req, res, next) => {

  try {

    requireFields(req.body, ['name', 'status']);

    const doc = await Machine.create({

      name: req.body.name, status: req.body.status,

      output_per_hour: req.body.outputPerHour || null,

      last_maintenance: req.body.lastMaintenance || null,

      operator: req.body.operator || '',

    });

    await logActivity({ req, action: 'create', entityType: 'machines', entityId: doc._id });

    res.status(201).json({ id: doc._id });

  } catch (error) { next(error); }

});



app.post('/api/production', ensureAuthenticated, ensureRole('production'), async (req, res, next) => {

  try {

    requireFields(req.body, ['product', 'quantity', 'startTime', 'machine', 'status']);

    const batchCode = await nextCode(ProductionBatch, 'batch_code', 'B');

    const quantity = Number(req.body.quantity);

    const doc = await ProductionBatch.create({

      batch_code: batchCode, product: req.body.product, quantity,

      start_time: req.body.startTime, machine: req.body.machine,

      operator: req.body.operator || '', status: req.body.status,

      cost: Number(req.body.cost || 0), wastage: Number(req.body.wastage || 0),

    });

    if (req.body.status === 'Completed') await adjustInventoryQuantity(req.body.product, quantity);

    await logActivity({ req, action: 'create', entityType: 'production', entityId: doc._id });

    res.status(201).json({ id: doc._id, batchCode });

  } catch (error) { next(error); }

});



app.post('/api/sales', ensureAuthenticated, ensureRole('sales'), async (req, res, next) => {

  const incomingIdemKey = extractIdempotencyKey(req);
  const actorId = req.user && (req.user.id || req.user._id) ? (req.user.id || req.user._id) : 'unknown';
  let idemHandle = null;

  try {

    idemHandle = await beginIdempotentRequest('api_sales', actorId, incomingIdemKey);
    if (idemHandle.enabled && idemHandle.state === 'replay') {
      res.status(200).json(idemHandle.response);
      return;
    }
    if (idemHandle.enabled && idemHandle.state === 'pending') {
      throw createError(409, 'A matching sales request is already being processed. Please wait.');
    }

    requireFields(req.body, ['customerId', 'product', 'quantity', 'amount', 'orderDate', 'source', 'status']);

    const clientTxnIdRaw = String(req.body.clientTxnId || req.body.client_txn_id || incomingIdemKey || '').trim();
    const clientTxnId = clientTxnIdRaw || null;

    if (clientTxnId) {
      const existingSo = await SalesOrder.findOne({ client_txn_id: clientTxnId }).populate('invoice_id').lean();
      if (existingSo) {
        const replayPayload = {
          id: existingSo._id,
          orderCode: existingSo.order_code,
          invoiceCode: existingSo.invoice_id && existingSo.invoice_id.invoice_code ? existingSo.invoice_id.invoice_code : null,
        };
        await completeIdempotentRequest(idemHandle, replayPayload);
        res.status(200).json(replayPayload);
        return;
      }
    }

    const orderCode = await nextCode(SalesOrder, 'order_code', 'SO');

    const quantity = Number(req.body.quantity);

    const amount = Number(req.body.amount);



    const so = await SalesOrder.create({

      order_code: orderCode, customer_id: req.body.customerId,

      product: req.body.product, quantity, amount,

      order_date: req.body.orderDate, source: req.body.source, status: req.body.status,

      idempotency_key: incomingIdemKey || undefined,

      client_txn_id: clientTxnId || undefined,

    });

    const activityBatchId = getActivityBatchId(req);

    await logActivity({ req, action: 'create', entityType: 'sales', entityId: so._id, batchId: activityBatchId });



    let invoiceCode = null;

    if (req.body.status !== 'Cancelled') {

      const invoiceStatus = resolveInvoiceCreateStatus(req.user, req.body.invoiceStatus, 'Pending');

      invoiceCode = await nextCode(Invoice, 'invoice_code', 'INV');

      const inv = await Invoice.create({

        invoice_code: invoiceCode, customer_id: req.body.customerId,

        sales_order_id: so._id, amount,

        issue_date: req.body.orderDate,

        due_date: req.body.dueDate || req.body.orderDate,

  status: invoiceStatus,

        idempotency_key: incomingIdemKey || undefined,

        client_txn_id: clientTxnId || undefined,

      });

      await logActivity({ req, action: 'create', entityType: 'invoices', entityId: inv._id, batchId: activityBatchId });

      await SalesOrder.updateOne({ _id: so._id }, { invoice_id: inv._id });

      await adjustInventoryQuantity(req.body.product, -quantity);

    }



    await refreshCustomerStats();

    await createAccountingEntry('Income', 'Sales Revenue', amount, `Sales order ${orderCode}`, req.body.orderDate);

    const responsePayload = { id: so._id, orderCode, invoiceCode };
    await completeIdempotentRequest(idemHandle, responsePayload);
    res.status(201).json(responsePayload);

  } catch (error) {
    if (error && error.code === 11000) {
      const replayByTxn = String(req.body?.clientTxnId || req.body?.client_txn_id || incomingIdemKey || '').trim();
      if (replayByTxn) {
        const replayQuery = [{ client_txn_id: replayByTxn }];
        if (incomingIdemKey) replayQuery.push({ idempotency_key: incomingIdemKey });
        const existingSo = await SalesOrder.findOne({ $or: replayQuery }).populate('invoice_id').lean();
        if (existingSo) {
          const replayPayload = {
            id: existingSo._id,
            orderCode: existingSo.order_code,
            invoiceCode: existingSo.invoice_id && existingSo.invoice_id.invoice_code ? existingSo.invoice_id.invoice_code : null,
          };
          await completeIdempotentRequest(idemHandle, replayPayload);
          res.status(200).json(replayPayload);
          return;
        }
      }
    }
    await releaseIdempotentRequest(idemHandle);
    next(error);
  }

});



app.post('/api/invoices', ensureAuthenticated, ensureRole('invoices'), async (req, res, next) => {

  const incomingIdemKey = extractIdempotencyKey(req);
  const actorId = req.user && (req.user.id || req.user._id) ? (req.user.id || req.user._id) : 'unknown';
  let idemHandle = null;

  try {

    idemHandle = await beginIdempotentRequest('api_invoices', actorId, incomingIdemKey);
    if (idemHandle.enabled && idemHandle.state === 'replay') {
      res.status(200).json(idemHandle.response);
      return;
    }
    if (idemHandle.enabled && idemHandle.state === 'pending') {
      throw createError(409, 'A matching invoice request is already being processed. Please wait.');
    }

    requireFields(req.body, ['customerId', 'amount', 'issueDate', 'dueDate', 'status']);

    const clientTxnIdRaw = String(req.body.clientTxnId || req.body.client_txn_id || incomingIdemKey || '').trim();
    const clientTxnId = clientTxnIdRaw || null;

    if (clientTxnId) {
      const existing = await Invoice.findOne({ client_txn_id: clientTxnId }).lean();
      if (existing) {
        const replayPayload = { id: existing._id, invoiceCode: existing.invoice_code };
        await completeIdempotentRequest(idemHandle, replayPayload);
        res.status(200).json(replayPayload);
        return;
      }
    }

    const invoiceCode = await nextCode(Invoice, 'invoice_code', 'INV');

    const invoiceStatus = resolveInvoiceCreateStatus(req.user, req.body.status, 'Pending');

    const doc = await Invoice.create({

      invoice_code: invoiceCode, customer_id: req.body.customerId,

      sales_order_id: req.body.salesOrderId || null,

      amount: Number(req.body.amount),

  issue_date: req.body.issueDate, due_date: req.body.dueDate, status: invoiceStatus,

      idempotency_key: incomingIdemKey || undefined,

      client_txn_id: clientTxnId || undefined,

    });

    await logActivity({ req, action: 'create', entityType: 'invoices', entityId: doc._id });

    await refreshCustomerStats();

    const responsePayload = { id: doc._id, invoiceCode };
    await completeIdempotentRequest(idemHandle, responsePayload);
    res.status(201).json(responsePayload);

  } catch (error) {
    if (error && error.code === 11000) {
      const replayByTxn = String(req.body?.clientTxnId || req.body?.client_txn_id || incomingIdemKey || '').trim();
      if (replayByTxn) {
        const replayQuery = [{ client_txn_id: replayByTxn }];
        if (incomingIdemKey) replayQuery.push({ idempotency_key: incomingIdemKey });
        const existing = await Invoice.findOne({ $or: replayQuery }).lean();
        if (existing) {
          const replayPayload = { id: existing._id, invoiceCode: existing.invoice_code };
          await completeIdempotentRequest(idemHandle, replayPayload);
          res.status(200).json(replayPayload);
          return;
        }
      }
    }
    await releaseIdempotentRequest(idemHandle);
    next(error);
  }

});



app.post('/api/purchaseOrders', ensureAuthenticated, ensureRole('purchaseOrders'), async (req, res, next) => {

  try {

    requireFields(req.body, ['vendorId', 'item', 'quantity', 'amount', 'status']);

    const poCode = await nextCode(PurchaseOrder, 'po_code', 'PO');

    const doc = await PurchaseOrder.create({

      po_code: poCode, vendor_id: req.body.vendorId,

      item: req.body.item, quantity: Number(req.body.quantity),

      amount: Number(req.body.amount), required_by: req.body.requiredBy || null,

      status: req.body.status, notes: req.body.notes || '',

    });

    await logActivity({ req, action: 'create', entityType: 'purchaseOrders', entityId: doc._id });

    if (req.body.status === 'Received') await adjustInventoryQuantity(req.body.item, Number(req.body.quantity));

    await createAccountingEntry('Expense', 'Supplier Payment', Number(req.body.amount), `Purchase order ${poCode}`, req.body.requiredBy || new Date().toISOString().slice(0, 10));

    res.status(201).json({ id: doc._id, poCode });

  } catch (error) { next(error); }

});



app.post('/api/accounting', ensureAuthenticated, ensureRole('accounting'), async (req, res, next) => {

  try {

    requireFields(req.body, ['type', 'category', 'amount', 'entryDate', 'description']);

    const entry = await AccountingEntry.create({

      type: req.body.type,

      category: req.body.category,

      amount: Number(req.body.amount),

      entry_date: req.body.entryDate,

      description: req.body.description,

    });

    await logActivity({ req, action: 'create', entityType: 'accounting', entityId: entry._id });

    res.status(201).json({ ok: true });

  } catch (error) { next(error); }

});



/* ═══════════════════════════════════════════════

   UPDATE ROUTES

   ═══════════════════════════════════════════════ */



app.put('/api/users/:id', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

  const existingUser = await User.findById(req.params.id).lean();
  if (!existingUser) throw createError(404, 'User not found');

    const update = {};
    const actorName = String(req.user.name || req.user.email || 'System').trim();
    const previousCanEditDelete = resolveCanEditDelete(existingUser);
    let nextCanEditDeleteForAudit = previousCanEditDelete;
    let rightsChangeNote = null;

    if (req.body.name) update.name = String(req.body.name).trim();

    if (req.body.email) update.email = String(req.body.email).trim().toLowerCase();

    if (req.body.role) update.role = String(req.body.role).trim().toLowerCase();
    if (update.role && !['ceo', 'manager', 'supervisor', 'staff'].includes(update.role)) throw createError(400, 'Please select a valid role');

    if (typeof req.body.canEditDelete === 'boolean') {
      const nextRole = String(update.role || existingUser.role || '').trim().toLowerCase();
      update.can_edit_delete = (nextRole === 'ceo' || nextRole === 'manager') ? true : !!req.body.canEditDelete;
      update.rights_updated_by = actorName;
      update.rights_updated_at = new Date().toISOString();
      nextCanEditDeleteForAudit = update.can_edit_delete;
      rightsChangeNote = 'Manual rights update';
    }

    if (update.role && typeof req.body.canEditDelete !== 'boolean') {
      const nextRole = String(update.role).trim().toLowerCase();
      if (nextRole === 'ceo' || nextRole === 'manager') {
        update.can_edit_delete = true;
        update.rights_updated_by = actorName;
        update.rights_updated_at = new Date().toISOString();
        nextCanEditDeleteForAudit = true;
        rightsChangeNote = 'Rights auto-enabled for role';
      }
    }

    if (req.body.status) update.status = req.body.status;

    if (req.body.password) update.password_hash = bcrypt.hashSync(String(req.body.password), 10);

    await User.updateOne({ _id: req.params.id }, update);

    if (nextCanEditDeleteForAudit !== previousCanEditDelete) {
      await UserRightsAudit.create({
        user_id: existingUser._id,
        changed_by: actorName,
        changed_at: new Date().toISOString(),
        old_can_edit_delete: previousCanEditDelete,
        new_can_edit_delete: nextCanEditDeleteForAudit,
        note: rightsChangeNote || 'Rights changed',
      });
    }

    const changes = collectChangedFields([
      { field: 'name', oldValue: existingUser.name, newValue: update.name !== undefined ? update.name : existingUser.name },
      { field: 'email', oldValue: existingUser.email, newValue: update.email !== undefined ? update.email : existingUser.email },
      { field: 'role', oldValue: existingUser.role, newValue: update.role !== undefined ? update.role : existingUser.role },
      { field: 'status', oldValue: existingUser.status, newValue: update.status !== undefined ? update.status : existingUser.status },
      { field: 'canEditDelete', oldValue: resolveCanEditDelete(existingUser), newValue: nextCanEditDeleteForAudit },
      { field: 'password', oldValue: req.body.password ? '[set]' : undefined, newValue: req.body.password ? '[updated]' : undefined },
    ]);
    await logActivity({ req, action: 'update', entityType: 'users', entityId: req.params.id, changes });

    res.json({ ok: true });

  } catch (error) {

    if (error.code === 11000) { next(createError(409, 'A user with this email already exists')); return; }

    next(error);

  }

});

app.get('/api/users/:id/rights-history', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

    const user = await User.findById(req.params.id).select('_id').lean();
    if (!user) throw createError(404, 'User not found');

    const history = await UserRightsAudit.find({ user_id: req.params.id })
      .sort({ changed_at: -1 })
      .limit(10)
      .lean();

    res.json(history.map(item => ({
      id: item._id,
      changedBy: item.changed_by,
      changedAt: item.changed_at,
      oldCanEditDelete: item.old_can_edit_delete,
      newCanEditDelete: item.new_can_edit_delete,
      note: item.note || null,
    })));

  } catch (error) {

    next(error);

  }

});



app.put('/api/invoices/:id/status', ensureAuthenticated, ensureRole('invoices'), async (req, res, next) => {

  try {

    requireFields(req.body, ['status']);

    if (requireApprovalForRole(req.user)) {
      throw createError(403, 'Invoice status changes require CEO or Manager approval');
    }

    const current = await Invoice.findById(req.params.id).lean();
    if (!current) throw createError(404, 'Invoice not found');

    await Invoice.updateOne({ _id: req.params.id }, { status: req.body.status });

    const changes = collectChangedFields([
      { field: 'status', oldValue: current.status, newValue: req.body.status },
    ]);
    await logActivity({ req, action: 'update', entityType: 'invoices', entityId: req.params.id, changes });

    await refreshCustomerStats();

    res.json({ ok: true });

  } catch (error) { next(error); }

});



app.put('/api/machines/:id/status', ensureAuthenticated, ensureRole('machines'), async (req, res, next) => {

  try {

    requireFields(req.body, ['status']);

    const current = await Machine.findById(req.params.id).lean();
    if (!current) throw createError(404, 'Machine not found');

    await Machine.updateOne({ _id: req.params.id }, { status: req.body.status });

    const changes = collectChangedFields([
      { field: 'status', oldValue: current.status, newValue: req.body.status },
    ]);
    await logActivity({ req, action: 'update', entityType: 'machines', entityId: req.params.id, changes });

    res.json({ ok: true });

  } catch (error) { next(error); }

});



/* ═══════════════════════════════════════════════

   FACTORY EQUIPMENT (inventory equipment tab)

   ═══════════════════════════════════════════════ */



app.get('/api/factory-equipment', ensureAuthenticated, async (req, res, next) => {

  try {

    const rows = await FactoryEquipment.find().sort({ code: 1 }).lean();

    res.json(rows.map(r => ({

      id: r._id, code: r.code, equipment: r.equipment, details: r.details,

      status: r.status, lastMaintenance: r.lastMaintenance, nextMaintenance: r.nextMaintenance,

    })));

  } catch (error) { next(error); }

});



app.put('/api/factory-equipment/:id', ensureAuthenticated, async (req, res, next) => {

  try {

    const update = {};

    if (req.body.status) update.status = req.body.status;

    if (req.body.equipment) update.equipment = req.body.equipment;

    if (req.body.details !== undefined) update.details = req.body.details;

    if (req.body.lastMaintenance !== undefined) update.lastMaintenance = req.body.lastMaintenance;

    if (req.body.nextMaintenance !== undefined) update.nextMaintenance = req.body.nextMaintenance;

    const current = await FactoryEquipment.findById(req.params.id).lean();
    if (!current) throw createError(404, 'Equipment not found');

    await FactoryEquipment.updateOne({ _id: req.params.id }, update);

    const changes = collectChangedFields([
      { field: 'status', oldValue: current.status, newValue: update.status !== undefined ? update.status : current.status },
      { field: 'equipment', oldValue: current.equipment, newValue: update.equipment !== undefined ? update.equipment : current.equipment },
      { field: 'details', oldValue: current.details, newValue: update.details !== undefined ? update.details : current.details },
      { field: 'lastMaintenance', oldValue: current.lastMaintenance, newValue: update.lastMaintenance !== undefined ? update.lastMaintenance : current.lastMaintenance },
      { field: 'nextMaintenance', oldValue: current.nextMaintenance, newValue: update.nextMaintenance !== undefined ? update.nextMaintenance : current.nextMaintenance },
    ]);
    await logActivity({ req, action: 'update', entityType: 'equipment', entityId: req.params.id, changes });

    const source = extractRealtimeSource(req);

    if (typeof broadcastRealtimeUpdate === 'function') broadcastRealtimeUpdate({ key: 'ww_equipment', source });

    res.json({ ok: true });

  } catch (error) { next(error); }

});



app.post('/api/factory-equipment', ensureAuthenticated, async (req, res, next) => {

  try {

    requireFields(req.body, ['code', 'equipment', 'status']);

    const doc = await FactoryEquipment.create({

      code: req.body.code, equipment: req.body.equipment,

      details: req.body.details || '', status: req.body.status,

      lastMaintenance: req.body.lastMaintenance || null,

      nextMaintenance: req.body.nextMaintenance || null,

    });

    await logActivity({ req, action: 'create', entityType: 'equipment', entityId: doc._id });

    const source = extractRealtimeSource(req);

    if (typeof broadcastRealtimeUpdate === 'function') broadcastRealtimeUpdate({ key: 'ww_equipment', source });

    res.status(201).json({ id: doc._id, code: doc.code });

  } catch (error) { next(error); }

});



app.delete('/api/factory-equipment/:id', ensureAuthenticated, async (req, res, next) => {

  try {

    const record = await FactoryEquipment.findById(req.params.id).lean();

    if (!record) throw createError(404, 'Equipment not found');

    await moveToTrash('factory-equipment', record, `${req.user.name} (${req.user.role})`);

    await FactoryEquipment.deleteOne({ _id: req.params.id });

    await logActivity({ req, action: 'delete', entityType: 'equipment', entityId: req.params.id });

    const source = extractRealtimeSource(req);

    if (typeof broadcastRealtimeUpdate === 'function') broadcastRealtimeUpdate({ key: 'ww_equipment', source });

    res.json({ ok: true });

  } catch (error) { next(error); }

});



/* ═══════════════════════════════════════════════

   DELETE ROUTE  (soft-delete → trash bin)

   ═══════════════════════════════════════════════ */



const TRASH_TTL_DAYS = 30;



// BUG FIX: recentRestoreByUser was an in-memory Map. On serverless/Vercel each

// request may hit a different instance so popRecentRestore always returned undefined,

// making undo silently do nothing. Replaced with AppData persistence so undo works

// correctly across any server instance. Entries auto-expire after 5 minutes.

const RESTORE_TTL_MS = 5 * 60 * 1000;

const RECENT_RESTORE_KEY = 'ww_recent_restores';



function restoreActorKey(user) {

  if (!user) return 'anon';

  return String(user.id || user._id || user.email || user.name || 'anon');

}



async function rememberRecentRestore(user, action) {

  const actorKey = restoreActorKey(user);

  const doc = await AppData.findOne({ key: RECENT_RESTORE_KEY }).lean();

  const map = (doc && doc.data && typeof doc.data === 'object' && !Array.isArray(doc.data)) ? { ...doc.data } : {};

  // Evict expired entries while we're here

  const now = Date.now();

  for (const k of Object.keys(map)) {

    if (!map[k].recordedAt || now - map[k].recordedAt > RESTORE_TTL_MS) delete map[k];

  }

  map[actorKey] = { ...action, recordedAt: now };

  await AppData.updateOne({ key: RECENT_RESTORE_KEY }, { key: RECENT_RESTORE_KEY, data: map }, { upsert: true });

}



async function popRecentRestore(user) {

  const actorKey = restoreActorKey(user);

  const doc = await AppData.findOne({ key: RECENT_RESTORE_KEY }).lean();

  if (!doc || !doc.data || typeof doc.data !== 'object') return undefined;

  const map = { ...doc.data };

  const action = map[actorKey];

  if (!action) return undefined;

  // Check expiry

  if (!action.recordedAt || Date.now() - action.recordedAt > RESTORE_TTL_MS) {

    delete map[actorKey];

    await AppData.updateOne({ key: RECENT_RESTORE_KEY }, { key: RECENT_RESTORE_KEY, data: map }, { upsert: true });

    return undefined;

  }

  delete map[actorKey];

  await AppData.updateOne({ key: RECENT_RESTORE_KEY }, { key: RECENT_RESTORE_KEY, data: map }, { upsert: true });

  return action;

}



async function moveToTrash(module, record, deletedBy, restoreMeta = null) {

  const expiresAt = new Date();

  expiresAt.setDate(expiresAt.getDate() + TRASH_TTL_DAYS);

  return TrashBin.create({

    module,

    record_data: record,

    restore_meta: restoreMeta,

    deleted_by: deletedBy,

    deleted_at: new Date(),

    expires_at: expiresAt,

  });

}



async function restoreTrashAppDataItem(trashItem) {

  const meta = trashItem && trashItem.restore_meta ? trashItem.restore_meta : null;

  if (!meta || !meta.kind) throw createError(400, 'Unsupported restore metadata kind');
  if (meta.kind === 'monthBackup') {
    const month = String(meta.month || '').trim();
    if (!isValidMonthKey(month)) throw createError(400, 'Invalid month in backup');
    const backup = trashItem.record_data || {};
    if (backup.sales) await AppData.updateOne({ key: `ww_sales_${month}` }, { $set: { key: `ww_sales_${month}`, data: backup.sales } }, { upsert: true });
    if (backup.inventory) await AppData.updateOne({ key: `ww_inventory_${month}` }, { $set: { key: `ww_inventory_${month}`, data: backup.inventory } }, { upsert: true });
    await clearMonthTombstone(month);
    await ensureMonthExists(month);
    await TrashBin.deleteOne({ _id: trashItem._id });
    if (typeof broadcastRealtimeUpdate === 'function') {
      ['ww_sales_months', 'ww_inventory_months', `ww_sales_${month}`, `ww_inventory_${month}`].forEach((key) => broadcastRealtimeUpdate({ key, source: null }));
    }
    return {
      kind: 'appDataRestore',
      module: trashItem.module,
      recordData: trashItem.record_data,
      restoreMeta: trashItem.restore_meta || null,
    };
  }



  if (meta.kind === 'appDataArray') {

    const key = String(meta.key || '').trim();

    if (!isAllowedDataKey(key)) throw createError(400, 'Cannot restore to invalid app-data key');



    if (meta.arrayPath) {

      // Safe read-modify-write: avoids $push/$pull race and ensures normalize

      // sees the restored record alongside its linked invoice/order.

      const existingDoc = await AppData.findOne({ key }).lean();

      const payload = (existingDoc && existingDoc.data && typeof existingDoc.data === 'object' && !Array.isArray(existingDoc.data))

        ? { ...existingDoc.data }

        : { invoices: [], salesOrders: [], deletedInvoiceIds: [], deletedOrderIds: [] };



      const restoredRecord = trashItem.record_data;

      const restoredId = String((restoredRecord && restoredRecord.id) || '').trim();



      // 1. Remove the ID from the deleted-IDs tombstone list FIRST

      if (meta.arrayPath === 'invoices' && restoredId) {

        payload.deletedInvoiceIds = (Array.isArray(payload.deletedInvoiceIds) ? payload.deletedInvoiceIds : [])

          .filter((id) => String(id || '').trim() !== restoredId);

      }

      if (meta.arrayPath === 'salesOrders' && restoredId) {

        payload.deletedOrderIds = (Array.isArray(payload.deletedOrderIds) ? payload.deletedOrderIds : [])

          .filter((id) => String(id || '').trim() !== restoredId);

      }



      // 2. Add the record back into its array (replace if already present by id, else append)

      const arr = Array.isArray(payload[meta.arrayPath]) ? payload[meta.arrayPath] : [];

      const existingIdx = restoredId ? arr.findIndex((r) => String(r && r.id || '').trim() === restoredId) : -1;

      if (existingIdx >= 0) {

        arr[existingIdx] = restoredRecord;

      } else {

        arr.push(restoredRecord);

      }

      payload[meta.arrayPath] = arr;



      // 3. Write back without running normalizeSalesMonthPayload yet — the caller

      //    (restore endpoint) may push linked orders immediately after, so we do a

      //    raw write here and let the next read normalize naturally.

      await AppData.updateOne({ key }, { $set: { key, data: payload } }, { upsert: true });

    } else {

      const doc = await AppData.findOne({ key }).lean();

      const current = Array.isArray(doc && doc.data) ? doc.data : [];

      current.push(trashItem.record_data);

      await AppData.updateOne(

        { key },

        { $set: { key, data: current } },

        { upsert: true }

      );

    }



    await TrashBin.deleteOne({ _id: trashItem._id });

    return {

      kind: 'appDataRestore',

      module: trashItem.module,

      recordData: trashItem.record_data,

      restoreMeta: trashItem.restore_meta || null,

    };

  }



  if (meta.kind === 'bomComponent') {

    const key = String(meta.key || '').trim();

    const product = String(meta.product || '').trim();

    if (!isAllowedDataKey(key) || !product) throw createError(400, 'Cannot restore BOM component');



    const doc = await AppData.findOne({ key }).lean();

    const data = (doc && doc.data && typeof doc.data === 'object' && !Array.isArray(doc.data)) ? doc.data : {};

    const productData = (data[product] && typeof data[product] === 'object') ? data[product] : { components: [], labor: 0, overhead: 0 };

    const components = Array.isArray(productData.components) ? productData.components : [];

    components.push(trashItem.record_data);

    productData.components = components;

    data[product] = productData;



    await AppData.updateOne({ key }, { $set: { key, data } }, { upsert: true });

    await TrashBin.deleteOne({ _id: trashItem._id });

    return {

      kind: 'appDataRestore',

      module: trashItem.module,

      recordData: trashItem.record_data,

      restoreMeta: trashItem.restore_meta || null,

    };

  }



  throw createError(400, 'Unsupported restore metadata kind');

}



async function undoSingleRestoreAction(action, user) {

  if (action.kind === 'appDataRestore') {

    const meta = action.restoreMeta || {};

    const key = String(meta.key || '').trim();

    if (!isAllowedDataKey(key)) throw createError(400, 'Undo failed: invalid restore key');



    if (meta.kind === 'appDataArray') {

      // BUG FIX: $pull with the full object does deep equality matching — if any field

      // changed after restore (e.g. updatedAt), $pull silently fails and the record

      // stays alive. Instead, read-modify-write by filtering on the stable id field.

      if (meta.arrayPath) {

        const restoredId = String((action.recordData && action.recordData.id) || '').trim();

        if (!restoredId) throw createError(400, 'Undo failed: restored record has no id');

        const existingDoc = await AppData.findOne({ key }).lean();

        const payload = (existingDoc && existingDoc.data && typeof existingDoc.data === 'object' && !Array.isArray(existingDoc.data))

          ? { ...existingDoc.data }

          : { invoices: [], salesOrders: [], deletedInvoiceIds: [], deletedOrderIds: [] };

        const arr = Array.isArray(payload[meta.arrayPath]) ? payload[meta.arrayPath] : [];

        payload[meta.arrayPath] = arr.filter((r) => String(r && r.id || '').trim() !== restoredId);

        // Re-add to tombstone list so the record stays deleted across future merges

        if (meta.arrayPath === 'invoices') {

          const tombstone = new Set((Array.isArray(payload.deletedInvoiceIds) ? payload.deletedInvoiceIds : []).map(String));

          tombstone.add(restoredId);

          payload.deletedInvoiceIds = Array.from(tombstone);

        }

        if (meta.arrayPath === 'salesOrders') {

          const tombstone = new Set((Array.isArray(payload.deletedOrderIds) ? payload.deletedOrderIds : []).map(String));

          tombstone.add(restoredId);

          payload.deletedOrderIds = Array.from(tombstone);

        }

        await AppData.updateOne({ key }, { $set: { key, data: payload } }, { upsert: true });

      } else {

        // Non-array-path variant: filter by id if available, else fall back to equality

        const restoredId = String((action.recordData && action.recordData.id) || '').trim();

        const existingDoc = await AppData.findOne({ key }).lean();

        const current = Array.isArray(existingDoc && existingDoc.data) ? existingDoc.data : [];

        const updated = restoredId

          ? current.filter((r) => String(r && r.id || '').trim() !== restoredId)

          : current.filter((r) => JSON.stringify(r) !== JSON.stringify(action.recordData));

        await AppData.updateOne({ key }, { $set: { key, data: updated } }, { upsert: true });

      }

    } else if (meta.kind === 'bomComponent') {

      const product = String(meta.product || '').trim();

      if (!product) throw createError(400, 'Undo failed: invalid BOM product');

      // BUG FIX: same $pull equality issue — use read-modify-write with id filter

      const restoredId = String((action.recordData && action.recordData.id) || '').trim();

      const existingDoc = await AppData.findOne({ key }).lean();

      const data = (existingDoc && existingDoc.data && typeof existingDoc.data === 'object' && !Array.isArray(existingDoc.data))

        ? { ...existingDoc.data }

        : {};

      const productData = (data[product] && typeof data[product] === 'object') ? data[product] : { components: [], labor: 0, overhead: 0 };

      const components = Array.isArray(productData.components) ? productData.components : [];

      productData.components = restoredId

        ? components.filter((c) => String(c && c.id || '').trim() !== restoredId)

        : components.filter((c) => JSON.stringify(c) !== JSON.stringify(action.recordData));

      data[product] = productData;

      await AppData.updateOne({ key }, { $set: { key, data } }, { upsert: true });

    } else {

      throw createError(400, 'Undo failed: unsupported restore metadata');

    }



    await moveToTrash(action.module, action.recordData, `${user.name} (${user.role})`, action.restoreMeta || null);

    if (action.module === 'sales' || action.module === 'invoices') await refreshCustomerStats();

    if (action.module === 'inventory') await refreshInventoryStatuses();

    return;

  }



  if (action.kind === 'modelRestore') {

    const restoreMap = {

      users: User, customers: Customer, vendors: Vendor,

      inventory: InventoryItem, machines: Machine, production: ProductionBatch,

      sales: SalesOrder, invoices: Invoice, accounting: AccountingEntry,

      purchaseOrders: PurchaseOrder, 'factory-equipment': FactoryEquipment,

    };

    const Model = restoreMap[action.module];

    if (!Model) throw createError(400, 'Undo failed: unsupported module');



    await Model.deleteOne({ _id: action.restoredId });

    await moveToTrash(action.module, action.recordData, `${user.name} (${user.role})`, action.restoreMeta || null);

    if (action.module === 'sales' || action.module === 'invoices') await refreshCustomerStats();

    if (action.module === 'inventory') await refreshInventoryStatuses();

    return;

  }



  throw createError(400, 'Undo failed: unsupported action type');

}



app.post('/api/trash/app-data-delete', ensureAuthenticated, async (req, res, next) => {

  try {

    requireFields(req.body, ['module', 'recordData', 'restoreMeta']);

    const module = String(req.body.module || '').trim();

    const recordData = req.body.recordData;

    const restoreMeta = req.body.restoreMeta;

    if (!module) throw createError(400, 'Invalid module');

    if (!restoreMeta || typeof restoreMeta !== 'object') throw createError(400, 'Invalid restore metadata');

    if (!restoreMeta.kind) throw createError(400, 'Restore metadata must include kind');



    // BUG FIX: Moving to trash alone is not enough — if the client later PUTs the full

    // month payload (which still contains this record), the merge loop will see the ID

    // is not in deletedInvoiceIds/deletedOrderIds and resurrect it. We must write the

    // tombstone into AppData BEFORE acknowledging the delete.

    if (restoreMeta.kind === 'appDataArray' && restoreMeta.arrayPath && restoreMeta.key) {

      const key = String(restoreMeta.key || '').trim();

      const restoredId = String((recordData && recordData.id) || '').trim();

      if (isAllowedDataKey(key) && restoredId) {

        const existingDoc = await AppData.findOne({ key }).lean();

        const payload = (existingDoc && existingDoc.data && typeof existingDoc.data === 'object' && !Array.isArray(existingDoc.data))

          ? { ...existingDoc.data }

          : { invoices: [], salesOrders: [], deletedInvoiceIds: [], deletedOrderIds: [] };



        if (restoreMeta.arrayPath === 'invoices') {

          const arr = Array.isArray(payload.invoices) ? payload.invoices : [];

          payload.invoices = arr.filter((r) => String(r && r.id || '').trim() !== restoredId);

          const tombstone = new Set((Array.isArray(payload.deletedInvoiceIds) ? payload.deletedInvoiceIds : []).map(String));

          tombstone.add(restoredId);

          payload.deletedInvoiceIds = Array.from(tombstone);

        } else if (restoreMeta.arrayPath === 'salesOrders') {

          const arr = Array.isArray(payload.salesOrders) ? payload.salesOrders : [];

          payload.salesOrders = arr.filter((r) => String(r && r.id || '').trim() !== restoredId);

          const tombstone = new Set((Array.isArray(payload.deletedOrderIds) ? payload.deletedOrderIds : []).map(String));

          tombstone.add(restoredId);

          payload.deletedOrderIds = Array.from(tombstone);

        }

        await AppData.updateOne({ key }, { $set: { key, data: payload } }, { upsert: true });

      }

    }



    await moveToTrash(module, recordData, `${req.user.name} (${req.user.role})`, restoreMeta);

    res.status(201).json({ ok: true });

  } catch (error) {

    next(error);

  }

});



app.delete('/api/:resource/:id', ensureAuthenticated, async (req, res, next) => {

  try {

    const resource = req.params.resource;

    if (resource === 'trash') { next(); return; }

    ensureRole(resource)(req, res, (error) => { if (error) throw error; });



    const modelMap = {

      users: User, customers: Customer, vendors: Vendor,

      inventory: InventoryItem, machines: Machine, production: ProductionBatch,

      sales: SalesOrder, invoices: Invoice, accounting: AccountingEntry,

      purchaseOrders: PurchaseOrder,

    };



    const labelMap = {

      users: 'users', customers: 'customers', vendors: 'vendors',

      inventory: 'inventory', machines: 'machines', production: 'production',

      sales: 'sales', invoices: 'invoices', accounting: 'accounting',

      purchaseOrders: 'purchaseOrders',

    };



    const Model = modelMap[resource];

    if (!Model) throw createError(404, 'Unknown collection');



    const record = await Model.findById(req.params.id).lean();

    if (!record) throw createError(404, 'Record not found');



    if (resource === 'users' && String(req.params.id) === String(req.user.id)) {

      throw createError(400, 'You cannot delete your own account');

    }

    if (resource === 'users' && HIDDEN_EMAILS.includes(record.email)) {

      throw createError(403, 'This account cannot be deleted');

    }



    if (requireApprovalForRole(req.user) && resource !== 'accounting' && resource !== 'users') {

      const approvalId = await createApprovalRequest({

        requestType: 'Delete',

        moduleName: labelMap[resource],

        recordId: record._id,

        submittedBy: `${req.user.name} (${req.user.role})`,
        submittedUser: req.user,
        reason: req.body.reason,

        oldValues: record,

        newValues: { deleted: true },

      });

      res.status(202).json({ ok: true, approvalId, pending: true });

      return;

    }



    await moveToTrash(labelMap[resource], record, `${req.user.name} (${req.user.role})`);

    await Model.deleteOne({ _id: req.params.id });

    await logActivity({ req, action: 'delete', entityType: labelMap[resource], entityId: req.params.id });

    if (resource === 'sales' || resource === 'invoices') await refreshCustomerStats();

    if (resource === 'inventory') await refreshInventoryStatuses();

    res.json({ ok: true });

  } catch (error) { next(error); }

});



/* ═══════════════════════════════════════════════

   TRASH BIN  (managers only)

   ═══════════════════════════════════════════════ */



app.get('/api/trash', ensureAuthenticated, ensureRole('users'), async (_req, res, next) => {

  try {

    const items = await TrashBin.find().sort({ deleted_at: -1 }).lean();

    res.json(items.map(t => ({

      id: t._id,

      module: t.module,

      recordData: t.record_data,

      restoreMeta: t.restore_meta,

      deletedBy: t.deleted_by,

      deletedAt: t.deleted_at,

      expiresAt: t.expires_at,

    })));

  } catch (error) { next(error); }

});



app.post('/api/trash/:id/restore', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

    const trashItem = await TrashBin.findById(req.params.id);

    if (!trashItem) throw createError(404, 'Trash item not found');



    if (trashItem.restore_meta && trashItem.restore_meta.kind) {

      const meta = trashItem.restore_meta;

      const restoredActions = [];

      restoredActions.push(await restoreTrashAppDataItem(trashItem));



      // Invoices and sales are a linked pair in app-data payloads.

      // Restoring an invoice should also restore its linked sales order(s).

      if (trashItem.module === 'invoices' && meta.kind === 'appDataArray') {

        const key = String(meta.key || '').trim();

        const invoiceId = String((trashItem.record_data && trashItem.record_data.id) || '').trim();

        const derivedOrderId = invoiceId.startsWith('INV-') ? `SO${invoiceId.slice(3)}` : '';

        if (invoiceId && isAllowedDataKey(key)) {

          const salesTrashItems = await TrashBin.find({

            module: 'sales',

            'restore_meta.kind': 'appDataArray',

            'restore_meta.key': key,

            'restore_meta.arrayPath': 'salesOrders',

          }).sort({ deleted_at: -1 });



          const pickedBySalesId = new Set();

          for (const salesTrash of salesTrashItems) {

            const rd = salesTrash.record_data || {};

            const sourceInvoiceId = String(rd.sourceInvoiceId || '').trim();

            const salesId = String(rd.id || '').trim();

            const matchesInvoice = sourceInvoiceId === invoiceId || (derivedOrderId && salesId === derivedOrderId);

            if (!matchesInvoice) continue;

            const dedupeKey = salesId || String(salesTrash._id);

            if (pickedBySalesId.has(dedupeKey)) continue;

            pickedBySalesId.add(dedupeKey);

            restoredActions.push(await restoreTrashAppDataItem(salesTrash));

          }

        }

      }



      await rememberRecentRestore(

        req.user,

        restoredActions.length > 1 ? { kind: 'restoreBatch', actions: restoredActions } : restoredActions[0]

      );

      if (restoredActions.some((a) => a.module === 'sales' || a.module === 'invoices')) await refreshCustomerStats();

      if (restoredActions.some((a) => a.module === 'inventory')) await refreshInventoryStatuses();
      await logActivity({ req, action: 'create', entityType: trashItem.module || 'record', entityId: req.params.id, details: 'restored from trash' });

      res.json({

        ok: true,

        restored: restoredActions.length,

        restoredLinkedSales: restoredActions.filter((a) => a.module === 'sales').length,

      });

      return;

    }



    const restoreMap = {

      users: User, customers: Customer, vendors: Vendor,

      inventory: InventoryItem, machines: Machine, production: ProductionBatch,

      sales: SalesOrder, invoices: Invoice, accounting: AccountingEntry,

      purchaseOrders: PurchaseOrder, 'factory-equipment': FactoryEquipment,

    };



    const Model = restoreMap[trashItem.module];

    if (!Model) throw createError(400, 'Cannot restore items from module: ' + trashItem.module);



    const data = { ...trashItem.record_data };

    const originalId = data._id;

    delete data._id;

    delete data.__v;

    delete data.id;



    const existing = originalId ? await Model.findById(originalId).lean() : null;

    if (existing) throw createError(409, 'A record with this ID already exists. It may have been re-created.');



    const restoredDoc = originalId

      ? await Model.create({ _id: originalId, ...data })

      : await Model.create(data);



    await rememberRecentRestore(req.user, {

      kind: 'modelRestore',

      module: trashItem.module,

      restoredId: String(restoredDoc._id),

      recordData: trashItem.record_data,

      restoreMeta: null,

    });



    await TrashBin.deleteOne({ _id: trashItem._id });



    if (trashItem.module === 'sales' || trashItem.module === 'invoices') await refreshCustomerStats();

    if (trashItem.module === 'inventory') await refreshInventoryStatuses();
    await logActivity({ req, action: 'create', entityType: trashItem.module || 'record', entityId: req.params.id, details: 'restored from trash' });



    res.json({ ok: true });

  } catch (error) { next(error); }

});



app.post('/api/trash/restore/undo-last', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

    const action = await popRecentRestore(req.user);

    if (!action) throw createError(404, 'No recent restore to undo');



    if (action.kind === 'restoreBatch') {

      const actions = Array.isArray(action.actions) ? action.actions : [];

      for (let i = actions.length - 1; i >= 0; i -= 1) {

        await undoSingleRestoreAction(actions[i], req.user);

      }

      res.json({ ok: true, message: 'Last restore has been undone.' });

      return;

    }



    if (action.kind === 'appDataRestore') {

      await undoSingleRestoreAction(action, req.user);

      res.json({ ok: true, message: 'Last restore has been undone.' });

      return;

    }



    if (action.kind === 'modelRestore') {

      await undoSingleRestoreAction(action, req.user);

      res.json({ ok: true, message: 'Last restore has been undone.' });

      return;

    }



    throw createError(400, 'Undo failed: unsupported action type');

  } catch (error) {

    next(error);

  }

});



app.delete('/api/trash/:id', ensureAuthenticated, ensureRole('users'), async (req, res, next) => {

  try {

    const trashItem = await TrashBin.findById(req.params.id).lean();

    if (!trashItem) throw createError(404, 'Trash item not found');

    // Record Vault files are retained while in Trash for restore support.
    // Permanently deleting a trash item should also remove the stored file blob.
    if (trashItem.module === 'record-vault') {

      const fileId = String((trashItem.record_data && trashItem.record_data.fileId) || '').trim();

      if (isValidObjectId(fileId)) {

        const bucket = getGridFSBucket();

        try {

          await bucket.delete(toObjectId(fileId));

        } catch (_e) {

          // Ignore missing blobs; continue removing trash metadata.

        }

      }

    }

    const result = await TrashBin.deleteOne({ _id: req.params.id });

    if (result.deletedCount === 0) throw createError(404, 'Trash item not found');

    res.json({ ok: true });

  } catch (error) { next(error); }

});



/* ═══════════════════════════════════════════════

   APPROVAL DECISION

   ═══════════════════════════════════════════════ */



app.post('/api/approvals/:id/decision', ensureAuthenticated, ensureRole('approvals'), async (req, res, next) => {

  try {

    requireFields(req.body, ['decision']);

    const approvalId = req.params.id;

    const decision = String(req.body.decision);
    const decisionReason = String(req.body.reason || req.body.decisionReason || '').trim();

    const timestamp = nowIso();
    const approval = await Approval.findById(approvalId).lean();
    try {
      validateApprovalDecision({ decision, reason: decisionReason, approval, actor: req.user });
    } catch (controlError) {
      const message = controlError.message;
      if (message === 'Approval request not found') throw createError(404, message);
      if (message.includes('cannot approve')) throw createError(403, message);
      if (message.includes('already been decided')) throw createError(409, message);
      throw createError(400, message);
    }



    if (decision === 'approve') {

      await applyApprovalMutation(approvalId);
      await Approval.updateOne({ _id: approvalId }, {
        status: 'Approved',
        decided_by: req.user.name,
        decided_by_user_id: req.user.id,
        decided_by_name: req.user.name,
        decided_by_role: req.user.role,
        decision_reason: decisionReason,
        decided_at: timestamp,
      });

    } else if (decision === 'reject') {

      await Approval.updateOne({ _id: approvalId }, {
        status: 'Rejected',
        decided_by: req.user.name,
        decided_by_user_id: req.user.id,
        decided_by_name: req.user.name,
        decided_by_role: req.user.role,
        decision_reason: decisionReason,
        decided_at: timestamp,
      });

    } else {

      await Approval.updateOne({ _id: approvalId }, {
        status: 'Clarification Requested',
        decided_by: req.user.name,
        decided_by_user_id: req.user.id,
        decided_by_name: req.user.name,
        decided_by_role: req.user.role,
        decision_reason: decisionReason,
        decided_at: timestamp,
      });

    }



    await refreshCustomerStats();

    await refreshInventoryStatuses();

    await logActivity({
      req,
      action: 'update',
      entityType: 'approvals',
      entityId: approvalId,
      details: `${decision}: ${decisionReason}`,
    });
    res.json({ ok: true });

  } catch (error) { next(error); }

});



/* ═══════════════════════════════════════════════

   CUSTOMER STORE API

   ═══════════════════════════════════════════════ */



app.get('/api/store/products', async (_req, res) => {

  const products = await StoreProduct.find({ available: true }).sort({ sort_order: 1, name: 1 }).lean();

  res.json(products.map(p => ({ id: p._id, name: p.name, description: p.description, price: p.price, unit: p.unit, min_order: p.min_order, image: p.image })));

});



// Mirrors attachUser's approach: store.html is also served from Vercel
// while this API runs on Render, so the storefront session cookie has the
// same third-party-cookie exposure as the ops console did. Prefer a Bearer
// token; fall back to the cookie for any caller still using it.
function resolveStoreSessionToken(req) {
  const headerToken = extractBearerToken(req.headers.authorization);
  return headerToken || req.cookies.ww_store_session;
}

app.post('/api/store/register', async (req, res, next) => {

  try {

    requireFields(req.body, ['name', 'email', 'phone', 'password']);

    const { name, email, phone, password, address, city, region } = req.body;

    if (password.length < 6) throw createError(400, 'Password must be at least 6 characters');



    const existing = await StoreCustomer.findOne({ email: email.toLowerCase().trim() });

    if (existing) throw createError(409, 'An account with this email already exists');



    const customer = await StoreCustomer.create({

      name: name.trim(), email: email.toLowerCase().trim(), phone: phone.trim(),

      password_hash: bcrypt.hashSync(password, 10),

      address: address || null, city: city || null, region: region || null,

    });



    const token = crypto.randomUUID();

    await StoreSession.create({ token, customer_id: customer._id, expires_at: new Date(Date.now() + SESSION_AGE_MS).toISOString() });



    res.cookie('ww_store_session', token, cookieOpts(SESSION_AGE_MS));

    res.status(201).json({ ok: true, token, customer: { id: customer._id, name: customer.name, email: customer.email, phone: customer.phone } });

  } catch (error) {

    if (error.code === 11000) { next(createError(409, 'An account with this email already exists')); return; }

    next(error);

  }

});



app.post('/api/store/login', async (req, res, next) => {

  try {

    requireFields(req.body, ['email', 'password']);

    const { email, password } = req.body;

    const customer = await StoreCustomer.findOne({ email: email.toLowerCase().trim() });

    if (!customer || !bcrypt.compareSync(password, customer.password_hash)) throw createError(401, 'Invalid email or password');

    if (customer.status !== 'Active') throw createError(403, 'Your account has been suspended');



    const token = crypto.randomUUID();

    await StoreSession.create({ token, customer_id: customer._id, expires_at: new Date(Date.now() + SESSION_AGE_MS).toISOString() });



    res.cookie('ww_store_session', token, cookieOpts(SESSION_AGE_MS));

    res.json({ ok: true, token, customer: { id: customer._id, name: customer.name, email: customer.email, phone: customer.phone } });

  } catch (error) { next(error); }

});



app.post('/api/store/logout', async (req, res) => {

  const token = resolveStoreSessionToken(req);

  if (token) await StoreSession.deleteOne({ token });

  res.clearCookie('ww_store_session');

  res.json({ ok: true });

});



async function getStoreCustomer(token) {

  if (!token) return null;

  const session = await StoreSession.findOne({ token }).populate('customer_id');

  if (!session || !session.customer_id) return null;

  if (Date.parse(session.expires_at) < Date.now()) {

    await StoreSession.deleteOne({ token });

    return null;

  }

  const c = session.customer_id;

  return { id: c._id, name: c.name, email: c.email, phone: c.phone, address: c.address, city: c.city, region: c.region };

}



app.get('/api/store/me', async (req, res) => {

  const customer = await getStoreCustomer(resolveStoreSessionToken(req));

  if (!customer) return res.status(401).json({ message: 'Not authenticated' });

  res.json({ ok: true, customer });

});



app.post('/api/store/orders', async (req, res, next) => {

  const incomingIdemKey = extractIdempotencyKey(req);
  let idemHandle = null;

  try {

    const customer = await getStoreCustomer(resolveStoreSessionToken(req));

    if (!customer) throw createError(401, 'Please log in to place an order');

    idemHandle = await beginIdempotentRequest('store_orders', customer.id, incomingIdemKey);
    if (idemHandle.enabled && idemHandle.state === 'replay') {
      res.status(200).json(idemHandle.response);
      return;
    }
    if (idemHandle.enabled && idemHandle.state === 'pending') {
      throw createError(409, 'A matching checkout request is already being processed. Please wait.');
    }



    requireFields(req.body, ['items', 'deliveryAddress', 'phone']);

    const { items, deliveryAddress, deliveryCity, deliveryRegion, phone, notes } = req.body;

    if (!Array.isArray(items) || items.length === 0) throw createError(400, 'Order must have at least one item');



    let subtotal = 0;

    const validatedItems = [];

    for (const item of items) {

      const product = await StoreProduct.findOne({ _id: item.productId, available: true }).lean();

      if (!product) throw createError(400, 'Product not found or unavailable');

      const qty = Math.max(product.min_order, Math.floor(Number(item.qty) || 0));

      const lineTotal = qty * product.price;

      subtotal += lineTotal;

      validatedItems.push({ productId: product._id, name: product.name, qty, unitPrice: product.price, lineTotal });

    }



    const deliveryFee = 0;

    const total = subtotal + deliveryFee;



    // Generate order code

    const lastOrder = await StoreOrder.findOne().sort({ createdAt: -1 }).lean();

    let orderNum = 1;

    if (lastOrder?.order_code) {

      const parts = lastOrder.order_code.split('-');

      orderNum = (Number(parts[parts.length - 1]) || 0) + 1;

    }

    const orderCode = `WW-${new Date().getFullYear()}-${String(orderNum).padStart(4, '0')}`;



    const storeOrder = await StoreOrder.create({

      order_code: orderCode, customer_id: customer.id,

      items: validatedItems, subtotal, delivery_fee: deliveryFee,

      total, delivery_address: deliveryAddress,

      delivery_city: deliveryCity || null, delivery_region: deliveryRegion || null,

      phone, notes: notes || null,

      idempotency_key: incomingIdemKey || undefined,

    });



    // Create a matching internal sales_order + invoice

    let internalCustomer = await Customer.findOne({ email: customer.email }).lean();

    if (!internalCustomer) {

      internalCustomer = await Customer.create({

        name: customer.name, type: 'Online',

        phone: customer.phone, email: customer.email,

        address: deliveryAddress, status: 'Active',

      });

    }



    const soCode = await nextCode(SalesOrder, 'order_code', 'SO');

    const invCode = soCode.replace('SO', 'INV');

    const issueDate = nowIso().slice(0, 10);

    const dueDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);



    const so = await SalesOrder.create({

      order_code: soCode, customer_id: internalCustomer._id,

      product: validatedItems.map(i => i.name).join(', '),

      quantity: validatedItems.reduce((s, i) => s + i.qty, 0),

      amount: total, order_date: issueDate, source: 'Online Store', status: 'Pending',

      idempotency_key: incomingIdemKey || undefined,

      client_txn_id: incomingIdemKey || undefined,

    });



    const inv = await Invoice.create({

      invoice_code: invCode, customer_id: internalCustomer._id,

      sales_order_id: so._id, amount: total,

      issue_date: issueDate, due_date: dueDate, status: 'Pending',

      idempotency_key: incomingIdemKey || undefined,

      client_txn_id: incomingIdemKey || undefined,

    });



    await SalesOrder.updateOne({ _id: so._id }, { invoice_id: inv._id });

    await refreshCustomerStats();



    const responsePayload = { ok: true, order: { id: storeOrder._id, orderCode, total, status: 'Pending' } };
    await completeIdempotentRequest(idemHandle, responsePayload);
    res.status(201).json(responsePayload);

  } catch (error) {
    if (error && error.code === 11000 && incomingIdemKey) {
      const existingStoreOrder = await StoreOrder.findOne({ idempotency_key: incomingIdemKey }).lean();
      if (existingStoreOrder) {
        const replayPayload = {
          ok: true,
          order: {
            id: existingStoreOrder._id,
            orderCode: existingStoreOrder.order_code,
            total: Number(existingStoreOrder.total || 0),
            status: existingStoreOrder.status || 'Pending',
          },
        };
        await completeIdempotentRequest(idemHandle, replayPayload);
        res.status(200).json(replayPayload);
        return;
      }
    }
    await releaseIdempotentRequest(idemHandle);
    next(error);
  }

});



/* ═══════════════════════════════════════════════

   EXTERNAL STORE ORDER PUSH (whitewatersghana.com)

   ───────────────────────────────────────────────
   Naana's public website (a fully separate Node/Express app with its own
   MongoDB — see server.js there) pushes each order here so it shows up in
   this system's Online Orders tab and dashboard KPI, the same way orders
   placed through this app's own built-in store.html would. Auth is a
   shared secret header instead of a customer-session cookie, since these
   orders come from an external server, not a logged-in browser session.

   ═══════════════════════════════════════════════ */

const EXTERNAL_STORE_API_KEY = process.env.EXTERNAL_STORE_API_KEY || '';

function ensureExternalStoreApiKey(req, _res, next) {

  if (!EXTERNAL_STORE_API_KEY) {

    next(createError(503, 'External store integration is not configured on this server'));

    return;

  }

  const provided = String(req.get('x-api-key') || '').trim();

  if (provided !== EXTERNAL_STORE_API_KEY) {

    next(createError(401, 'Invalid or missing API key'));

    return;

  }

  next();

}

// Maps the website's Order.status values to this system's StoreOrder status enum.

function mapExternalStatusToFactoryStatus(status) {

  const value = String(status || '').trim().toLowerCase();

  const map = {

    received: 'Pending',

    confirmed: 'Confirmed',

    processing: 'Processing',

    out_for_delivery: 'Dispatched',

    delivered: 'Delivered',

    cancelled: 'Cancelled',

  };

  return map[value] || 'Pending';

}

app.post('/api/store/external-orders', ensureExternalStoreApiKey, async (req, res, next) => {

  try {

    requireFields(req.body, ['externalOrderCode', 'customerEmail', 'customerName', 'items', 'total']);

    const externalOrderCode = String(req.body.externalOrderCode).trim();

    // Idempotent: a retried push (e.g. after a timeout on the website's side)

    // must not create a second order. The website's own invoiceNumber

    // (WWW-prefixed) is reused as both the StoreOrder idempotency key and

    // the linked SalesOrder/Invoice client_txn_id.

    const existing = await StoreOrder.findOne({ idempotency_key: externalOrderCode }).lean();

    if (existing) {

      res.status(200).json({ ok: true, id: existing._id, orderCode: existing.order_code, replay: true });

      return;

    }

    const email = String(req.body.customerEmail).trim().toLowerCase();

    const name = String(req.body.customerName).trim();

    const phone = String(req.body.customerPhone || '').trim();



    // Find-or-create a StoreCustomer so this order can be displayed the

    // same way internal store orders are (StoreOrder.customer_id refs

    // StoreCustomer). Website customers don't have factory-store logins,

    // so this record gets a random unusable password — it exists only to

    // be referenced by the order, never for signing in here.

    let storeCustomer = await StoreCustomer.findOne({ email });

    if (!storeCustomer) {

      storeCustomer = await StoreCustomer.create({

        name: name || email,

        email,

        phone: phone || '0000000000',

        password_hash: bcrypt.hashSync(crypto.randomUUID(), 10),

        address: req.body.deliveryAddress || null,

        city: req.body.deliveryCity || null,

        region: req.body.deliveryRegion || null,

        status: 'Active',

      });

    }



    const items = Array.isArray(req.body.items) ? req.body.items : [];

    if (!items.length) throw createError(400, 'Order must include at least one item');

    const validatedItems = items.map((it) => {

      const qty = Number(it.qty) || 0;

      const unitPrice = Number(it.unitPrice) || 0;

      return { productId: null, name: String(it.name || 'Item').trim(), qty, unitPrice, lineTotal: qty * unitPrice };

    });

    const subtotal = Number(req.body.subtotal) || validatedItems.reduce((sum, it) => sum + it.lineTotal, 0);

    const deliveryFee = Number(req.body.deliveryFee) || 0;

    const total = Number(req.body.total) || (subtotal + deliveryFee);

    const status = mapExternalStatusToFactoryStatus(req.body.status);



    const storeOrder = await StoreOrder.create({

      order_code: externalOrderCode,

      customer_id: storeCustomer._id,

      items: validatedItems,

      subtotal, delivery_fee: deliveryFee, total,

      delivery_address: String(req.body.deliveryAddress || '').trim(),

      delivery_city: req.body.deliveryCity || null,

      delivery_region: req.body.deliveryRegion || null,

      phone: phone || storeCustomer.phone,

      notes: req.body.notes || null,

      status,

      idempotency_key: externalOrderCode,

    });



    // Mirror an internal Customer + SalesOrder + Invoice — the same trio

    // /api/store/orders already creates for the built-in store — so this

    // order also feeds revenue/customer stats and the Invoices page.

    let internalCustomer = await Customer.findOne({ email }).lean();

    if (!internalCustomer) {

      internalCustomer = await Customer.create({

        name, type: 'Online', phone, email,

        address: req.body.deliveryAddress || '', status: 'Active',

      });

    }



    const soCode = await nextCode(SalesOrder, 'order_code', 'SO');

    const invCode = soCode.replace('SO', 'INV');

    const issueDate = nowIso().slice(0, 10);

    const dueDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);



    const so = await SalesOrder.create({

      order_code: soCode, customer_id: internalCustomer._id,

      product: validatedItems.map((i) => i.name).join(', '),

      quantity: validatedItems.reduce((sum, i) => sum + i.qty, 0),

      amount: total, order_date: issueDate, source: 'Website (whitewatersghana.com)', status: 'Pending',

      idempotency_key: externalOrderCode,

      client_txn_id: externalOrderCode,

    });



    const inv = await Invoice.create({

      invoice_code: invCode, customer_id: internalCustomer._id,

      sales_order_id: so._id, amount: total,

      issue_date: issueDate, due_date: dueDate, status: 'Pending',

      idempotency_key: externalOrderCode,

      client_txn_id: externalOrderCode,

    });



    await SalesOrder.updateOne({ _id: so._id }, { invoice_id: inv._id });

    await refreshCustomerStats();



    if (typeof broadcastRealtimeUpdate === 'function') {

      broadcastRealtimeUpdate({ key: 'ww_store_external_order', source: null });

    }



    res.status(201).json({

      ok: true, id: storeOrder._id, orderCode: storeOrder.order_code,

      salesOrderCode: soCode, invoiceCode: invCode,

    });

  } catch (error) {

    if (error && error.code === 11000 && req.body && req.body.externalOrderCode) {

      const dupe = await StoreOrder.findOne({ idempotency_key: String(req.body.externalOrderCode).trim() }).lean();

      if (dupe) {

        res.status(200).json({ ok: true, id: dupe._id, orderCode: dupe.order_code, replay: true });

        return;

      }

    }

    next(error);

  }

});



app.patch('/api/store/external-orders/:externalOrderCode/status', ensureExternalStoreApiKey, async (req, res, next) => {

  try {

    requireFields(req.body, ['status']);

    const externalOrderCode = String(req.params.externalOrderCode).trim();



    const storeOrder = await StoreOrder.findOne({ idempotency_key: externalOrderCode });

    if (!storeOrder) throw createError(404, 'Order not found — has it been pushed yet?');



    const nextStatus = mapExternalStatusToFactoryStatus(req.body.status);

    await StoreOrder.updateOne({ _id: storeOrder._id }, { status: nextStatus });



    // Keep the linked Invoice/SalesOrder in sync too — dashboard revenue

    // figures read from Invoice.status, not StoreOrder.status.

    const isPaid = req.body.paid === true || String(req.body.status || '').trim().toLowerCase() === 'confirmed';

    if (isPaid) {

      const inv = await Invoice.findOne({ idempotency_key: externalOrderCode });

      if (inv && inv.status !== 'Paid') await Invoice.updateOne({ _id: inv._id }, { status: 'Paid' });

      const so = await SalesOrder.findOne({ idempotency_key: externalOrderCode });

      if (so && so.status !== 'Fulfilled') await SalesOrder.updateOne({ _id: so._id }, { status: 'Fulfilled' });

      await refreshCustomerStats();

    }

    if (nextStatus === 'Cancelled') {

      const inv = await Invoice.findOne({ idempotency_key: externalOrderCode });

      if (inv) await Invoice.updateOne({ _id: inv._id }, { status: 'Cancelled' });

      const so = await SalesOrder.findOne({ idempotency_key: externalOrderCode });

      if (so) await SalesOrder.updateOne({ _id: so._id }, { status: 'Cancelled' });

      await refreshCustomerStats();

    }



    if (typeof broadcastRealtimeUpdate === 'function') {

      broadcastRealtimeUpdate({ key: 'ww_store_external_order', source: null });

    }



    res.json({ ok: true, status: nextStatus });

  } catch (error) { next(error); }

});



app.get('/api/store/orders', async (req, res, next) => {

  try {

    const customer = await getStoreCustomer(resolveStoreSessionToken(req));

    if (!customer) throw createError(401, 'Please log in to view orders');



    const orders = await StoreOrder.find({ customer_id: customer.id }).sort({ createdAt: -1 }).lean();

    res.json(orders.map(o => ({

      id: o._id, orderCode: o.order_code, items: o.items,

      subtotal: o.subtotal, deliveryFee: o.delivery_fee, total: o.total,

      deliveryAddress: o.delivery_address, phone: o.phone,

      notes: o.notes, status: o.status, createdAt: o.createdAt,

    })));

  } catch (error) { next(error); }

});



const handleStoreAdminOrders = async (req, res, next) => {

  try {

    const orders = await StoreOrder.find().populate('customer_id').sort({ createdAt: -1 }).lean();

    res.json(orders.map(o => ({

      ...o, id: o._id,

      customerName: o.customer_id?.name, customerEmail: o.customer_id?.email, customerPhone: o.customer_id?.phone,

    })));

  } catch (error) { next(error); }

};

/* ═══════════════════════════════════════════════

   RECORD VAULT (GridFS binaries + AppData metadata)

   ═══════════════════════════════════════════════ */

const RECORD_VAULT_KEY = 'ww_record_vault';

const RECORD_VAULT_SECTIONS = ['companyDocuments', 'receipts', 'financialReports'];

const RECORD_VAULT_CATEGORY_MAP = {

  companyDocuments: ['License', 'Contract', 'Certificate', 'Insurance', 'Other'],

  receipts: ['Purchase Receipt', 'Utility Payment', 'Salary Payment', 'Other'],

  financialReports: ['Quarterly Report', 'Annual Report'],

};

const recordVaultUpload = multer({

  storage: multer.memoryStorage(),

  limits: { fileSize: 15 * 1024 * 1024 },

  fileFilter: (_req, file, cb) => {

    const mime = String(file.mimetype || '').toLowerCase();
    const ext = String(path.extname(file.originalname || '') || '').toLowerCase();
    const allowedMimes = [
      'application/pdf',
      'application/x-pdf',
      'application/acrobat',
      'applications/vnd.pdf',
      'text/pdf',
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
    ];
    const allowedExts = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt', '.rtf', '.ppt', '.pptx', '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg', '.tif', '.tiff', '.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v'];

    const mimeAllowed = allowedMimes.includes(mime) || mime.startsWith('image/') || mime.startsWith('video/');
    const extAllowed = allowedExts.includes(ext);
    const genericMimeWithSafeExt = (mime === 'application/octet-stream' || !mime) && extAllowed;

    if (mimeAllowed || genericMimeWithSafeExt) {

      cb(null, true);

      return;

    }

    cb(createError(400, 'Only documents, videos, and image files are allowed'));

  },

});

function isRecordVaultSection(section) {

  return RECORD_VAULT_SECTIONS.includes(String(section || ''));

}

function normalizeRecordVaultData(raw) {

  const data = raw && typeof raw === 'object' ? raw : {};

  return {

    companyDocuments: Array.isArray(data.companyDocuments) ? data.companyDocuments : [],

    receipts: Array.isArray(data.receipts) ? data.receipts : [],

    financialReports: Array.isArray(data.financialReports) ? data.financialReports : [],

    folders: Array.isArray(data.folders)
      ? data.folders
        .filter((row) => row && typeof row === 'object')
        .map((row) => ({
          folderId: String(row.folderId || '').trim(),
          section: String(row.section || '').trim(),
          name: String(row.name || '').trim() || 'Folder',
          parentFolderId: String(row.parentFolderId || '').trim() || null,
          createdAt: String(row.createdAt || '').trim() || nowIso(),
        }))
        .filter((row) => row.folderId && isRecordVaultSection(row.section))
      : [],

  };

}

async function readRecordVaultData() {

  const doc = await AppData.findOne({ key: RECORD_VAULT_KEY }).lean();

  return normalizeRecordVaultData(doc && doc.data);

}

async function writeRecordVaultData(data, source = null) {

  const normalized = normalizeRecordVaultData(data);

  normalized.companyDocuments = Array.isArray(normalized.companyDocuments)
    ? [...normalized.companyDocuments].sort((a, b) => recordVaultDateMs(a) - recordVaultDateMs(b))
    : [];

  normalized.receipts = Array.isArray(normalized.receipts)
    ? [...normalized.receipts].sort((a, b) => recordVaultDateMs(a) - recordVaultDateMs(b))
    : [];

  normalized.financialReports = Array.isArray(normalized.financialReports)
    ? [...normalized.financialReports].sort((a, b) => recordVaultDateMs(a) - recordVaultDateMs(b))
    : [];

  await AppData.updateOne(

    { key: RECORD_VAULT_KEY },

    { key: RECORD_VAULT_KEY, data: normalized },

    { upsert: true },

  );

  if (typeof broadcastRealtimeUpdate === 'function') {

    broadcastRealtimeUpdate({ key: RECORD_VAULT_KEY, source });

  }

  return normalized;

}

function recordVaultDateMs(entry) {

  const raw = entry && (entry.date || entry.uploadDate);

  const text = String(raw || '').trim();

  const slash = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);

  let ms = Number.NaN;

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

    ms = new Date(year, month - 1, day).getTime();

  } else {

    ms = Date.parse(text);

  }

  return Number.isFinite(ms) ? ms : 0;

}

function sanitizeFileName(name) {

  return String(name || 'file').replace(/\"/g, '');

}

function inferMimeFromName(fileName) {

  const ext = String(path.extname(fileName || '') || '').toLowerCase();

  if (ext === '.pdf') return 'application/pdf';

  if (ext === '.doc') return 'application/msword';

  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  if (ext === '.xls') return 'application/vnd.ms-excel';

  if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  if (ext === '.csv') return 'text/csv';

  if (ext === '.txt') return 'text/plain';

  if (ext === '.rtf') return 'application/rtf';

  if (ext === '.ppt') return 'application/vnd.ms-powerpoint';

  if (ext === '.pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

  if (ext === '.png') return 'image/png';

  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';

  if (ext === '.gif') return 'image/gif';

  if (ext === '.bmp') return 'image/bmp';

  if (ext === '.webp') return 'image/webp';

  if (ext === '.svg') return 'image/svg+xml';

  if (ext === '.tif' || ext === '.tiff') return 'image/tiff';

  if (ext === '.mp4') return 'video/mp4';

  if (ext === '.webm') return 'video/webm';

  if (ext === '.mov') return 'video/quicktime';

  if (ext === '.avi') return 'video/x-msvideo';

  if (ext === '.mkv') return 'video/x-matroska';

  if (ext === '.m4v') return 'video/x-m4v';

  return '';

}

function resolveVaultFileName(originalName, customName) {

  const original = String(originalName || 'file').trim() || 'file';

  const custom = String(customName || '').trim();

  if (!custom) return original;

  const originalExt = String(path.extname(original) || '');

  const customExt = String(path.extname(custom) || '');

  if (customExt) return custom;

  return `${custom}${originalExt}`;

}

function resolveVaultDisplayName(originalName, customName) {

  const original = String(originalName || 'file').trim() || 'file';

  const custom = String(customName || '').trim();

  const toTitleCase = (value) => String(value || '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (m) => m.toUpperCase());

  if (custom) {
    const customBase = String(path.parse(custom).name || '').trim();
    return customBase || 'file';
  }

  const originalBase = String(path.parse(original).name || '').trim();

  return toTitleCase(originalBase) || 'file';

}

app.get('/api/record-vault/:section', ensureAuthenticated, ensureRole('vault'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    const allData = await readRecordVaultData();

    let files = Array.isArray(allData[section]) ? [...allData[section]] : [];

    const search = String(req.query.search || '').trim().toLowerCase();

    const category = String(req.query.category || '').trim();

    const dateFromRaw = String(req.query.dateFrom || '').trim();

    const dateToRaw = String(req.query.dateTo || '').trim();

    const dateFromMs = (() => {

      const parsed = Date.parse(dateFromRaw);

      if (!Number.isFinite(parsed)) return Number.NaN;

      const dt = new Date(parsed);

      dt.setHours(0, 0, 0, 0);

      return dt.getTime();

    })();

    const dateToMs = (() => {

      const parsed = Date.parse(dateToRaw);

      if (!Number.isFinite(parsed)) return Number.NaN;

      const dt = new Date(parsed);

      dt.setHours(23, 59, 59, 999);

      return dt.getTime();

    })();

    const folderId = String(req.query.folderId || '').trim();

    if (search) {

      files = files.filter((entry) => {

        const fileName = String(entry.fileName || '').toLowerCase();

        const uploadedBy = String(entry.uploadedBy || '').toLowerCase();

        const categoryText = String(entry.category || '').toLowerCase();

        const dateText = String(entry.date || entry.uploadDate || '').toLowerCase();

        const periodText = String(entry.periodLabel || '').toLowerCase();

        return fileName.includes(search)
          || uploadedBy.includes(search)
          || categoryText.includes(search)
          || dateText.includes(search)
          || periodText.includes(search);

      });

    }

    if (category && category !== 'All') {

      files = files.filter((entry) => String(entry.category || '') === category);

    }

    const yearFilter = String(req.query.year || '').trim();

    if (yearFilter) {

      files = files.filter((entry) => {

        // financialReports records carry an explicit `year`; companyDocuments
        // and receipts don't, so fall back to deriving it from whichever
        // date field the entry actually has.

        if (Number.isFinite(Number(entry.year))) return String(entry.year) === yearFilter;

        const ms = recordVaultDateMs(entry);

        if (!Number.isFinite(ms)) return false;

        return String(new Date(ms).getFullYear()) === yearFilter;

      });

    }

    if (Number.isFinite(dateFromMs)) {

      files = files.filter((entry) => recordVaultDateMs(entry) >= dateFromMs);

    }

    if (Number.isFinite(dateToMs)) {

      files = files.filter((entry) => recordVaultDateMs(entry) <= dateToMs);

    }

    if (folderId && folderId !== 'root') {

      files = files.filter((entry) => String(entry.folderId || '') === folderId);

    } else {

      files = files.filter((entry) => !String(entry.folderId || '').trim());

    }

    files.sort((a, b) => recordVaultDateMs(b) - recordVaultDateMs(a));

    res.json({ files });

  } catch (error) {

    next(error);

  }

});

app.get('/api/record-vault/:section/folders', ensureAuthenticated, ensureRole('vault'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    const parentFolderId = String(req.query.parentFolderId || '').trim();

    const allData = await readRecordVaultData();

    let folders = Array.isArray(allData.folders) ? [...allData.folders] : [];

    folders = folders.filter((entry) => String(entry.section || '') === section);

    if (parentFolderId && parentFolderId !== 'root') {

      folders = folders.filter((entry) => String(entry.parentFolderId || '') === parentFolderId);

    } else {

      folders = folders.filter((entry) => !String(entry.parentFolderId || '').trim());

    }

    folders.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));

    res.json({ folders });

  } catch (error) {

    next(error);

  }

});

app.post('/api/record-vault/:section/folders', ensureAuthenticated, ensureRole('vault'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    const name = String(req.body.name || '').trim();

    if (!name) throw createError(400, 'Folder name is required');

    const parentFolderId = String(req.body.parentFolderId || '').trim() || null;

    const allData = await readRecordVaultData();

    allData.folders = Array.isArray(allData.folders) ? allData.folders : [];

    if (parentFolderId) {

      const parent = allData.folders.find((entry) => String(entry.folderId || '') === parentFolderId && String(entry.section || '') === section);

      if (!parent) throw createError(404, 'Parent folder not found');

    }

    const folder = {

      folderId: crypto.randomUUID(),

      section,

      name,

      parentFolderId,

      createdAt: nowIso(),

    };

    allData.folders.push(folder);

    const source = extractRealtimeSource(req);

    await writeRecordVaultData(allData, source);

    await logActivity({ req, action: 'create', entityType: 'recordVaultFolder', entityId: folder.folderId });

    res.status(201).json({ ok: true, folder });

  } catch (error) {

    next(error);

  }

});

app.patch('/api/record-vault/:section/folders/:folderId', ensureAuthenticated, ensureRole('vault'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    const folderId = String(req.params.folderId || '').trim();

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    if (!folderId) throw createError(400, 'Folder id is required');

    const name = String(req.body.name || '').trim();

    if (!name) throw createError(400, 'Folder name is required');

    const allData = await readRecordVaultData();

    allData.folders = Array.isArray(allData.folders) ? allData.folders : [];

    const index = allData.folders.findIndex((entry) => String(entry.folderId || '') === folderId && String(entry.section || '') === section);

    if (index < 0) throw createError(404, 'Folder not found');

    allData.folders[index] = { ...allData.folders[index], name };

    const source = extractRealtimeSource(req);

    await writeRecordVaultData(allData, source);

    await logActivity({ req, action: 'update', entityType: 'recordVaultFolder', entityId: folderId });

    res.json({ ok: true, folder: allData.folders[index] });

  } catch (error) {

    next(error);

  }

});

app.delete('/api/record-vault/:section/folders/:folderId', ensureAuthenticated, ensureRole('vault'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    const folderId = String(req.params.folderId || '').trim();

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    if (!folderId) throw createError(400, 'Folder id is required');

    const allData = await readRecordVaultData();

    allData.folders = Array.isArray(allData.folders) ? allData.folders : [];

    const existing = allData.folders.find((entry) => String(entry.folderId || '') === folderId && String(entry.section || '') === section);

    if (!existing) throw createError(404, 'Folder not found');

    const hasSubfolders = allData.folders.some((entry) => String(entry.parentFolderId || '') === folderId && String(entry.section || '') === section);

    const fileRows = Array.isArray(allData[section]) ? allData[section] : [];

    const hasFiles = fileRows.some((entry) => String(entry.folderId || '') === folderId);

    if (hasSubfolders || hasFiles) throw createError(400, 'Folder is not empty. Move or delete its contents first.');

    allData.folders = allData.folders.filter((entry) => !(String(entry.folderId || '') === folderId && String(entry.section || '') === section));

    const source = extractRealtimeSource(req);

    await writeRecordVaultData(allData, source);

    await logActivity({ req, action: 'delete', entityType: 'recordVaultFolder', entityId: folderId });

    res.json({ ok: true });

  } catch (error) {

    next(error);

  }

});

app.post('/api/record-vault/:section/upload', ensureAuthenticated, ensureRole('vault'), recordVaultUpload.single('file'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    if (!req.file) throw createError(400, 'No file uploaded');

    const ext = String(path.extname(req.file.originalname || '') || '').toLowerCase();
    const normalizedContentType = (() => {
      const incoming = String(req.file.mimetype || '').toLowerCase();
      if (incoming && incoming !== 'application/octet-stream') return incoming;
      return inferMimeFromName(req.file.originalname || '') || incoming || 'application/octet-stream';
    })();

    const resolvedDisplayName = resolveVaultDisplayName(req.file.originalname, req.body.fileName || req.body.saveAsName);

    const resolvedFileName = resolveVaultFileName(req.file.originalname, req.body.fileName || req.body.saveAsName);

    const bucket = getGridFSBucket();

    const uploadStream = bucket.openUploadStream(resolvedFileName, {

      contentType: normalizedContentType,

      metadata: {

        section,

        uploadedBy: req.user && req.user.name ? req.user.name : 'Unknown',

        uploadedAt: nowIso(),

      },

    });

    await new Promise((resolve, reject) => {

      uploadStream.on('error', reject);

      uploadStream.on('finish', resolve);

      uploadStream.end(req.file.buffer);

    });

    const fileId = String(uploadStream.id);

    const allowedCategories = RECORD_VAULT_CATEGORY_MAP[section] || ['Other'];

    const categoryInput = String(req.body.category || '').trim();

    const category = allowedCategories.includes(categoryInput) ? categoryInput : 'Other';

    const uploadDateIso = nowIso();

    const folderId = String(req.body.folderId || '').trim() || null;

    const allData = await readRecordVaultData();

    if (folderId) {

      const folder = (allData.folders || []).find((entry) => String(entry.folderId || '') === folderId && String(entry.section || '') === section);

      if (!folder) throw createError(404, 'Folder not found');

    }

    const record = {

      fileId,

      fileName: resolvedDisplayName,

      storageFileName: resolvedFileName,

      category,

      uploadDate: uploadDateIso,

      uploadedBy: String(req.body.uploadedBy || (req.user && req.user.name) || 'Unknown').trim(),

      fileSize: Number(req.file.size || 0),

      contentType: normalizedContentType,

      folderId,

    };

    if (section === 'receipts') {

      record.amount = String(req.body.amount || '').trim();

      record.date = String(req.body.date || '').trim() || uploadDateIso;

      record.notes = String(req.body.notes || '').trim();

    }

    allData[section].push(record);

    const source = extractRealtimeSource(req);

    await writeRecordVaultData(allData, source);

    await logActivity({ req, action: 'create', entityType: 'recordVaultFile', entityId: record.fileId });

    res.status(201).json({ ok: true, file: record });

  } catch (error) {

    next(error);

  }

});

app.get('/api/record-vault/:section/:fileId/download', ensureAuthenticated, ensureRole('vault'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    const fileId = String(req.params.fileId || '');

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    if (!isValidObjectId(fileId)) throw createError(400, 'Invalid file id');

    const allData = await readRecordVaultData();

    const entry = (allData[section] || []).find((row) => String(row.fileId || '') === fileId);

    if (!entry) throw createError(404, 'File not found');

    const bucket = getGridFSBucket();

    const fileDoc = await bucket.find({ _id: toObjectId(fileId) }).next();

    if (!fileDoc) throw createError(404, 'File not found');

    const wantsDownload = String(req.query.download || '') === '1';

    const safeName = sanitizeFileName(fileDoc.filename || entry.storageFileName || entry.fileName || 'file');

    const inferredMime = inferMimeFromName(fileDoc.filename || entry.fileName || '');
    const resolvedContentType = String(fileDoc.contentType || entry.contentType || inferredMime || 'application/octet-stream').toLowerCase();

    res.setHeader('Content-Type', resolvedContentType);

    res.setHeader('Content-Disposition', `${wantsDownload ? 'attachment' : 'inline'}; filename="${safeName}"`);

    bucket.openDownloadStream(toObjectId(fileId)).pipe(res);

  } catch (error) {

    next(error);

  }

});

app.delete('/api/record-vault/:section/:fileId', ensureAuthenticated, ensureRole('vault'), async (req, res, next) => {

  try {

    const section = String(req.params.section || '');

    const fileId = String(req.params.fileId || '');

    if (!isRecordVaultSection(section)) throw createError(400, 'Invalid section');

    if (!isValidObjectId(fileId)) throw createError(400, 'Invalid file id');

    const allData = await readRecordVaultData();

    const existing = (allData[section] || []).find((row) => String(row.fileId || '') === fileId);

    if (!existing) throw createError(404, 'File not found');

    // Soft-delete: archive in Trash Bin with restore metadata so this record
    // follows the same 30-day retention and restore flow as other modules.
    await moveToTrash('record-vault', existing, `${req.user.name} (${req.user.role})`, {
      kind: 'appDataArray',
      key: 'ww_record_vault',
      arrayPath: section,
    });

    allData[section] = allData[section].filter((row) => String(row.fileId || '') !== fileId);

    const source = extractRealtimeSource(req);

    await writeRecordVaultData(allData, source);

    await logActivity({ req, action: 'delete', entityType: 'recordVaultFile', entityId: fileId });

    res.json({ ok: true });

  } catch (error) {

    next(error);

  }

});



app.get('/api/store/admin/orders', attachUser, ensureAuthenticated, handleStoreAdminOrders);

app.post('/api/store/admin/orders', attachUser, ensureAuthenticated, handleStoreAdminOrders);



const handleStoreAdminOrderStatus = async (req, res, next) => {

  try {

    requireFields(req.body, ['status']);

    const validStatuses = ['Pending', 'Confirmed', 'Processing', 'Dispatched', 'Delivered', 'Cancelled'];

    if (!validStatuses.includes(req.body.status)) throw createError(400, 'Invalid status');

    await StoreOrder.updateOne({ _id: req.params.id }, { status: req.body.status });

    await logActivity({ req, action: 'update', entityType: 'storeOrder', entityId: req.params.id });

    res.json({ ok: true });

  } catch (error) { next(error); }

};



app.put('/api/store/admin/orders/:id/status', attachUser, ensureAuthenticated, handleStoreAdminOrderStatus);

app.patch('/api/store/admin/orders/:id/status', attachUser, ensureAuthenticated, handleStoreAdminOrderStatus);

app.post('/api/store/admin/orders/:id/status', attachUser, ensureAuthenticated, handleStoreAdminOrderStatus);



const handleStoreAdminStats = async (_req, res) => {

  const [customerCount, orderCount, pendingOrders, revenueAgg] = await Promise.all([

    StoreCustomer.countDocuments(),

    StoreOrder.countDocuments(),

    StoreOrder.countDocuments({ status: 'Pending' }),

    StoreOrder.aggregate([{ $group: { _id: null, t: { $sum: '$total' } } }]),

  ]);

  res.json({ customerCount, orderCount, pendingOrders, totalRevenue: revenueAgg[0]?.t || 0 });

};



app.get('/api/store/admin/stats', attachUser, ensureAuthenticated, handleStoreAdminStats);

app.post('/api/store/admin/stats', attachUser, ensureAuthenticated, handleStoreAdminStats);



// ── HARD DELETE: wipe all sales, invoices, store orders, and re-sync ──

app.delete('/api/admin/purge-sales-and-invoices', attachUser, ensureAuthenticated, ensureRole('production'), async (req, res, next) => {

  try {

    // Only allow CEO

    if (req.user.role !== 'ceo') {

      return next(createError(403, 'Only a CEO can perform this action'));

    }



    // 1. Delete all sales orders and invoices

    await SalesOrder.deleteMany({});

    await Invoice.deleteMany({});



    // 2. Delete all store orders (they auto-create sales+invoices)

    await StoreOrder.deleteMany({});

    const purgeBatchId = getActivityBatchId(req);

    await logActivity({ req, action: 'delete', entityType: 'sales', entityId: 'bulk-purge', batchId: purgeBatchId });

    await logActivity({ req, action: 'delete', entityType: 'invoices', entityId: 'bulk-purge', batchId: purgeBatchId });

    await logActivity({ req, action: 'delete', entityType: 'storeOrder', entityId: 'bulk-purge', batchId: purgeBatchId });



    // 3. Remove synced sales app-data so the browser cannot rehydrate stale figures

    await AppData.deleteMany({ key: /^ww_sales_/ });



    // 4. Clean matching trash entries for these modules

    await TrashBin.deleteMany({ module: { $in: ['sales', 'invoices'] } });



    // 5. Reset customer stats (total_orders, outstanding) to zero

    await Customer.updateMany({}, { total_orders: 0, outstanding: 0 });



    // 6. Re-run the stats refresh on clean data

    await refreshCustomerStats();



    res.json({ ok: true, message: 'All sales, invoices, and store orders purged. Customer stats reset.' });

  } catch (error) {

    next(error);

  }

});



/* ═══════════════════════════════════════════════

   ERROR HANDLING + START

   ═══════════════════════════════════════════════ */



app.use((req, res, next) => {

  if (req.path.startsWith('/api/')) { next(createError(404, 'Route not found')); return; }

  res.status(404).send('Page not found');

});



app.use((error, _req, res, _next) => {

  const status = error.status || 500;

  res.status(status).json({ message: error.message || 'Unexpected server error' });

});



if (!process.env.VERCEL) {

  const start = async () => {

    let connected = false;

    const maxAttempts = 5;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {

      try {

        await connectDB();

        connected = true;

        break;

      } catch (err) {

        console.error(`[DB] Connection attempt ${attempt}/${maxAttempts} failed:`, err.message);

        if (attempt < maxAttempts) {

          await new Promise((resolve) => setTimeout(resolve, 3000));

        }

      }

    }



    if (!connected) {

      console.error('[DB] Could not establish MongoDB connection after retries.');

      process.exit(1);

    }



    server.once('error', (error) => {
      if (error && error.code === 'EADDRINUSE') {
        console.error('[Server] Port 5000 is already in use. Stop the existing process and restart.');
      } else {
        console.error('[Server] Failed to start HTTP server:', error && error.message ? error.message : error);
      }
      process.exit(1);
    });

    server.listen(PORT, () => {

      console.log(`Server running on port ${PORT}`);
      // Automatic new month: on start, hourly, and every /api/months call.
      undoDefaultRightsGrantOnce().then((r) => { if (r && r.ran) console.log('[Rights] took back edit/delete rights from ' + r.updated + ' supervisor/staff account(s)'); }).catch((err) => console.error('[Rights] undo failed:', err && err.message));
      ensureCurrentMonthShared().catch((err) => console.error('[Months] auto-add failed:', err && err.message));
      const monthTimer = setInterval(() => {
        ensureCurrentMonthShared().catch((err) => console.error('[Months] auto-add failed:', err && err.message));
      }, 60 * 60 * 1000);
      if (monthTimer && typeof monthTimer.unref === 'function') monthTimer.unref();

    });

  };



  start();

}



module.exports = app;