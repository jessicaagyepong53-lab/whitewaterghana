/* ═══════════════════════════════════════════════════════════════════
   LIVE CURRENCY RATES  (server/fx-rates.js)
   Gives the Multi-Currency tab (Accounting page) the current value of the
   Ghana cedi against other currencies.

   GET /api/fx/rates?codes=USD,EUR,GBP[&refresh=1]
   -> { base:'GHS', rates:{ USD: 10.52, ... }, source, updatedAt, fetchedAt, stale }
      "rates" = how many GH₵ ONE unit of that currency is worth.

   Where the numbers come from (tried in this order until one answers):
     1. open.er-api.com           (free, no key, updated daily)
     2. currency-api via jsDelivr (free, no key, updated daily)
     3. currency-api via Cloudflare
   These are international market (mid-market) rates for the cedi. They follow
   the same market that drives the Bank of Ghana interbank rate, but banks and
   forex bureaux add their own buying/selling spread, so a user can always
   type their own rate on the page and it will override the market one.
   Bank of Ghana publishes no stable machine-readable feed (see discount-rate.js),
   so it is deliberately not scraped here.

   Rates are cached for 30 minutes in memory so the providers are not hit on
   every page load; if every provider is down the last good rates are served
   and marked stale.
   ═══════════════════════════════════════════════════════════════════ */

const CACHE_MS = 30 * 60 * 1000;
const MIN_FORCE_MS = 60 * 1000;
const DEFAULT_CODES = ['USD', 'EUR', 'GBP', 'CNY', 'NGN', 'XOF', 'CAD', 'ZAR'];

let cache = null; // { all: { USD: 10.5, ... }, source, updatedAt, fetchedAt }

async function getJson(url) {
  if (typeof fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  const axios = require('axios');
  const res = await axios.get(url, { timeout: 8000 });
  return res.data;
}

function upperKeys(obj) {
  const out = {};
  Object.keys(obj || {}).forEach((k) => { out[String(k).toUpperCase()] = obj[k]; });
  return out;
}

const PROVIDERS = [
  {
    name: 'open.er-api.com',
    url: 'https://open.er-api.com/v6/latest/GHS',
    parse: (j) => {
      if (!j || j.result !== 'success' || !j.rates) throw new Error('unexpected response');
      return { perGhs: j.rates, updatedAt: j.time_last_update_unix ? new Date(j.time_last_update_unix * 1000).toISOString() : null };
    },
  },
  {
    name: 'currency-api (jsDelivr)',
    url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-exchange-api@latest/v1/currencies/ghs.json',
    parse: (j) => {
      if (!j || !j.ghs) throw new Error('unexpected response');
      return { perGhs: upperKeys(j.ghs), updatedAt: j.date ? `${j.date}T00:00:00.000Z` : null };
    },
  },
  {
    name: 'currency-api (Cloudflare)',
    url: 'https://latest.currency-api.pages.dev/v1/currencies/ghs.json',
    parse: (j) => {
      if (!j || !j.ghs) throw new Error('unexpected response');
      return { perGhs: upperKeys(j.ghs), updatedAt: j.date ? `${j.date}T00:00:00.000Z` : null };
    },
  },
];

// Providers quote "units of X per 1 GHS". The page wants "GH₵ per 1 unit of X".
function invert(perGhs) {
  const all = {};
  Object.keys(perGhs || {}).forEach((code) => {
    const n = Number(perGhs[code]);
    if (/^[A-Z]{3}$/.test(code) && Number.isFinite(n) && n > 0 && code !== 'GHS') all[code] = 1 / n;
  });
  return all;
}

async function refresh() {
  let lastError = null;
  for (const provider of PROVIDERS) {
    try {
      const { perGhs, updatedAt } = provider.parse(await getJson(provider.url));
      const all = invert(perGhs);
      if (Object.keys(all).length < 5) throw new Error('too few currencies returned');
      cache = { all, source: provider.name, updatedAt: updatedAt || new Date().toISOString(), fetchedAt: Date.now() };
      return cache;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('no provider answered');
}

function parseCodes(query) {
  const raw = String(query || '').toUpperCase().split(',').map((c) => c.trim()).filter((c) => /^[A-Z]{3}$/.test(c));
  const unique = Array.from(new Set(raw)).slice(0, 40);
  return unique.length ? unique : DEFAULT_CODES;
}

function mountFxRoutes(app, { ensureAuthenticated }) {
  app.get('/api/fx/rates', ensureAuthenticated, async (req, res) => {
    const codes = parseCodes(req.query.codes);
    const force = String(req.query.refresh || '') === '1';
    let stale = false;
    try {
      const age = cache ? Date.now() - cache.fetchedAt : Infinity;
      if (!cache || age > CACHE_MS || (force && age > MIN_FORCE_MS)) {
        try {
          await refresh();
        } catch (error) {
          if (!cache) throw error;
          stale = true; // keep serving the last good rates
        }
      }
      const rates = {};
      codes.forEach((c) => { if (cache.all[c]) rates[c] = cache.all[c]; });
      res.set('Cache-Control', 'no-store');
      return res.json({ base: 'GHS', rates, source: cache.source, updatedAt: cache.updatedAt, fetchedAt: new Date(cache.fetchedAt).toISOString(), stale });
    } catch (error) {
      return res.status(503).json({ message: 'Live currency rates are not available right now. The last saved rates stay in use.' });
    }
  });
}

module.exports = { mountFxRoutes, _test: { invert, parseCodes, PROVIDERS } };
