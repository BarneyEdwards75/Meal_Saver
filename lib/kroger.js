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

// Returns the lowest-priced match among the top results, using the sale price when there is one.
export async function krogerPrice(term, locationId) {
  const t = await getToken();
  const q = new URLSearchParams({ 'filter.term': term.slice(0, 80), 'filter.locationId': locationId, 'filter.limit': '5' });
  const res = await fetch(`${BASE}/products?${q}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  const data = await res.json();
  let best = null;
  for (const p of data.data || []) {
    const item = p.items?.[0];
    const regular = item?.price?.regular;
    if (!regular) continue;
    const promo = item.price.promo > 0 && item.price.promo < regular ? item.price.promo : null;
    const price = promo ?? regular;
    if (!best || price < best.price) {
      best = { price, regular, onSale: Boolean(promo), product: p.description, size: item.size || '' };
    }
  }
  return best;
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
