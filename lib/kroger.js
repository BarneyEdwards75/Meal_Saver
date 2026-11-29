// Live prices from Kroger's public API (free developer account at developer.kroger.com).
// Needs KROGER_CLIENT_ID and KROGER_CLIENT_SECRET. The store is picked in the app
// (or set with KROGER_LOCATION_ID).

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
    const cand = { price, regular, onSale: Boolean(promo), product: p.description, size: item.size || '', score, hits };
    if (!best || score > best.score + 0.01 || (Math.abs(score - best.score) <= 0.01 && price < best.price)) best = cand;
  }
  if (!best || (want.size && best.hits === 0)) return null;
  const { score, hits, ...found } = best;
  return found;
}

async function searchProducts(term, locationId) {
  const t = await getToken();
  const q = new URLSearchParams({ 'filter.term': term.slice(0, 80), 'filter.locationId': locationId, 'filter.limit': '10' });
  const res = await fetch(`${BASE}/products?${q}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 160);
    throw new Error(`Kroger product search failed (${res.status})${detail ? ': ' + detail : ''}`);
  }
  return (await res.json()).data || [];
}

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
