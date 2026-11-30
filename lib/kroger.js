// Live prices from Kroger's public API (free developer account at developer.kroger.com).
// Needs KROGER_CLIENT_ID and KROGER_CLIENT_SECRET. The store is picked in the app
// (or set with KROGER_LOCATION_ID).

import { getTemp, setTemp } from './store.js';

const ID = process.env.KROGER_CLIENT_ID;
const SECRET = process.env.KROGER_CLIENT_SECRET;
const BASE = 'https://api.kroger.com/v1';
let token = null;
let tokenExpires = 0;

export const krogerConfigured = () => Boolean(ID && SECRET);

async function getToken() {
  if (token && Date.now() < tokenExpires - 60_000) return token;
  const res = await fetch(`${BASE}/connect/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${ID}:${SECRET}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=product.compact',
  });
  if (!res.ok) throw new Error(`Kroger sign-in failed (${res.status}). Check the Kroger client ID and secret in Vercel.`);
  const data = await res.json();
  token = data.access_token;
  tokenExpires = Date.now() + data.expires_in * 1000;
  return token;
}

// Words that don't help decide whether a product is the right item.
const FILLER = new Set(['and', 'with', 'the', 'for', 'kroger', 'brand', 'store', 'canned', 'can', 'cans', 'jar', 'jars',
  'bag', 'bags', 'box', 'boxes', 'bottle', 'pack', 'packs', 'packet', 'packets', 'container', 'carton', 'fresh',
  'large', 'small', 'medium', 'each', 'count', 'oz', 'lb', 'lbs', 'ct', 'fl', 'gal', 'original', 'classic', 'simple', 'truth', 'private', 'selection']);
const words = s => String(s).toLowerCase().replace(/®|™/g, '').match(/[a-z]+/g)?.filter(w => w.length > 2 && !FILLER.has(w)) || [];
const stem = w => w.replace(/(ies)$/, 'y').replace(/(es|s)$/, '');

// Picks the product that best matches the item name: most of the item's words present,
// fewest extra words (so "ground beef" doesn't become "ground beef patties"), and among
// equally good matches the lowest price, using the sale price when there is one.
export function chooseProduct(name, products) {
  const want = new Set(words(name).map(stem));
  let best = null;
  for (const p of products || []) {
    const item = p.items?.[0];
    const regular = item?.price?.regular;
    if (!regular) continue; // not sold or not priced at this store
    const promo = item.price.promo > 0 && item.price.promo < regular ? item.price.promo : null;
    const price = promo ?? regular;
    const have = words(p.description).map(stem);
    const hits = [...want].filter(w => have.includes(w)).length;
    const extra = have.filter(w => !want.has(w)).length;
    const score = (want.size ? hits / want.size : 0) * 10 - extra * 1.5;
    const cand = { price, regular, onSale: Boolean(promo), product: p.description, size: item.size || '', upc: p.upc || null, score, hits };
    if (!best || score > best.score + 0.01 || (Math.abs(score - best.score) <= 0.01 && price < best.price)) best = cand;
  }
  if (!best || (want.size && best.hits === 0)) return null;
  const { score, hits, ...found } = best;
  return found;
}

// ---- Being polite to Kroger's API
// Kroger's firewall blocks bursts of requests ("Access Denied", 403). So: at most
// MAX_AT_ONCE searches in flight, one retry after a pause if Kroger pushes back,
// results remembered for the day, and if Kroger is still blocking we stop asking
// for a few minutes instead of making it worse.
export const MAX_AT_ONCE = 3;
const RETRY_WAIT_MS = Number(process.env.KROGER_RETRY_WAIT_MS ?? 1500);
const PAUSE_MS = Number(process.env.KROGER_PAUSE_MS ?? 5 * 60_000);
let active = 0;
const waiting = [];
let pausedUntil = 0;
const memo = new Map(); // term+store+day -> products (per warm server)

export const BLOCKED_MESSAGE = 'Kroger is briefly limiting requests from the app. Prices below are estimates; try again in about 15 minutes.';
class KrogerBlocked extends Error {}

async function slot(fn) {
  if (active >= MAX_AT_ONCE) await new Promise(r => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
// Keep only what the app uses, so cached results stay small.
// upc: the product code the Kroger cart needs ("Send to Kroger cart").
const trim = data => (data || []).map(p => ({ description: p.description, upc: p.upc || p.productId || null, items: [{ size: p.items?.[0]?.size, price: p.items?.[0]?.price }] }));

async function fetchProducts(term, locationId) {
  const t = await getToken();
  const q = new URLSearchParams({ 'filter.term': term.slice(0, 80), 'filter.locationId': locationId, 'filter.limit': '10' });
  return fetch(`${BASE}/products?${q}`, {
    headers: { Authorization: `Bearer ${t}`, Accept: 'application/json', 'User-Agent': 'MealSaver/1.0 (family meal planner)' },
    signal: AbortSignal.timeout(8000),
  });
}

async function searchProducts(term, locationId) {
  const key = `kroger2:${locationId}:${today()}:${term.toLowerCase().trim()}`; // kroger2: cached entries include the UPC
  if (memo.has(key)) return memo.get(key);
  try { const hit = await getTemp(key); if (hit) { memo.set(key, hit); return hit; } } catch { /* cache is optional */ }
  if (Date.now() < pausedUntil) throw new KrogerBlocked(BLOCKED_MESSAGE);

  const data = await slot(async () => {
    for (let attempt = 0; ; attempt++) {
      if (Date.now() < pausedUntil) throw new KrogerBlocked(BLOCKED_MESSAGE);
      const res = await fetchProducts(term, locationId);
      if (res.ok) return trim((await res.json()).data);
      const detail = (await res.text().catch(() => '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (res.status === 403 || res.status === 429) {
        if (attempt === 0) { await sleep(RETRY_WAIT_MS); continue; }
        pausedUntil = Date.now() + PAUSE_MS;
        console.error(`Kroger blocked a search (${res.status}): ${detail}`);
        throw new KrogerBlocked(BLOCKED_MESSAGE);
      }
      throw new Error(`Kroger product search failed (${res.status})${detail ? ': ' + detail : ''}`);
    }
  });
  memo.set(key, data);
  if (memo.size > 2000) memo.delete(memo.keys().next().value);
  setTemp(key, data, 60 * 60 * 20).catch(() => {});
  return data;
}

// For tests.
export function _resetKroger() { memo.clear(); pausedUntil = 0; }

// Searches with Claude's suggested term first; if nothing priced matches, tries the plain item name.
export async function krogerPrice(term, locationId, name = term) {
  const first = chooseProduct(name, await searchProducts(term, locationId));
  if (first) return first;
  const plain = words(name).join(' ');
  if (!plain || plain === term.toLowerCase().trim()) return null;
  return chooseProduct(name, await searchProducts(plain, locationId));
}

// Everyday family staples to check for sales when suggesting meals from deals.
export const DEAL_SEARCHES = ['chicken breast', 'chicken thighs', 'ground beef', 'ground turkey', 'pork chops', 'pork loin',
  'sausage', 'bacon', 'salmon', 'shrimp', 'eggs', 'shredded cheese', 'sour cream', 'pasta', 'pasta sauce', 'rice',
  'tortillas', 'potatoes', 'broccoli', 'bell peppers', 'onions', 'frozen vegetables', 'canned beans', 'bread'];

// Items on sale at a store: for each search, up to 3 products whose sale price is below regular.
export async function findSaleItems(locationId, searches = DEAL_SEARCHES) {
  const seen = new Set();
  const out = [];
  const errors = [];
  const results = await Promise.all(searches.map(term => searchProducts(term, locationId).then(r => [term, r]).catch(e => { errors.push(e); return [term, []]; })));
  if (errors.length === searches.length) throw errors[0]; // nothing worked: report why
  for (const [term, products] of results) {
    let n = 0;
    for (const p of products) {
      const item = p.items?.[0];
      const regular = item?.price?.regular;
      const promo = item?.price?.promo;
      if (!regular || !(promo > 0 && promo < regular) || seen.has(p.description)) continue;
      seen.add(p.description);
      out.push({ term, product: p.description, size: item.size || '', price: promo, regular });
      if (++n >= 3) break;
    }
  }
  return out;
}

export async function findStores(zip) {
  const t = await getToken();
  const q = new URLSearchParams({ 'filter.zipCode.near': zip, 'filter.limit': '10' });
  const res = await fetch(`${BASE}/locations?${q}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Kroger store search failed (${res.status}).`);
  const data = await res.json();
  return (data.data || []).map(s => ({
    id: String(s.locationId),
    name: String(s.name || 'Kroger'),
    address: [s.address?.addressLine1, s.address?.city].filter(Boolean).join(', '),
  }));
}

// Products at the family's store for a search like "milk" (Buy every week card): priced items only,
// with today's price and whether it's on sale. Uses the same polite, cached search as everything else.
export async function lookupProducts(term, locationId, limit = 10) {
  const seen = new Set();
  return (await searchProducts(term, locationId)).map(p => {
    const item = p.items?.[0], regular = item?.price?.regular, promo = item?.price?.promo;
    if (!regular || seen.has(p.description)) return null;
    seen.add(p.description);
    const onSale = promo > 0 && promo < regular;
    return { product: p.description, size: item.size || '', price: onSale ? promo : regular, regular, onSale };
  }).filter(Boolean).slice(0, limit);
}

// ---------------------------------------------------------------- the family's Kroger cart
// Adding to a cart needs the shopper's own approval (OAuth authorization code, scope
// cart.basic:write). The tokens stay on the server; they can only add items to the cart.
export const CART_SCOPE = 'cart.basic:write';
export function authorizeUrl(redirectUri, state) {
  const q = new URLSearchParams({ client_id: ID, redirect_uri: redirectUri, response_type: 'code', scope: CART_SCOPE, state });
  return `${BASE}/connect/oauth2/authorize?${q}`;
}
async function tokenRequest(body) {
  const res = await fetch(`${BASE}/connect/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${ID}:${SECRET}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const e = new Error(`Kroger sign-in didn't work (${res.status}${data.error ? ': ' + data.error : ''}).`);
    e.status = res.status; throw e;
  }
  return { access: data.access_token, refresh: data.refresh_token || null, expires: Date.now() + (Number(data.expires_in) || 1800) * 1000 };
}
export const exchangeCode = (code, redirectUri) => tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
export const refreshUserToken = refresh => tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh });

// items: [{ upc, quantity }]; modality: PICKUP or DELIVERY.
export async function addToCart(accessToken, items, modality = 'PICKUP') {
  const res = await fetch(`${BASE}/cart/add`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'MealSaver/1.0 (family meal planner)' },
    body: JSON.stringify({ items: items.map(i => ({ upc: i.upc, quantity: i.quantity, modality })) }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const e = new Error(`Kroger cart didn't accept the items (${res.status}): ${(await res.text().catch(() => '')).replace(/<[^>]+>/g, ' ').slice(0, 120)}`);
    e.status = res.status; throw e;
  }
}
