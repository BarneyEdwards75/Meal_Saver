// GET /api/kroger-search?q=milk -> { products: [{ product, size, price, regular, onSale }], store }
// Looks up products at the family's Kroger store, for picking exact items to buy every week.
import { checkPasscode } from '../lib/auth.js';
import { krogerConfigured, lookupProducts } from '../lib/kroger.js';
import { get } from '../lib/store.js';
import { forFamily } from '../lib/errors.js';

export default async function handler(req, res) {
  if (!checkPasscode(req, res)) return;
  try {
    if (!krogerConfigured()) return res.status(400).json({ error: 'Kroger lookups are off: the Kroger keys are not set in Vercel.' });
    const q = (new URL(req.url, 'http://x').searchParams.get('q') || '').trim().slice(0, 60);
    if (!q) return res.status(400).json({ error: 'Type what to look for, like milk.' });
    let store = null;
    try { store = await get('krogerStore'); } catch { /* no storage yet */ }
    const locationId = process.env.KROGER_LOCATION_ID || store?.id;
    if (!locationId) return res.status(400).json({ error: 'Pick your Kroger store first (Settings, "Your Kroger store").' });
    res.status(200).json({ products: await lookupProducts(q, locationId), store: store?.name || 'your Kroger' });
  } catch (e) {
    console.error('kroger search failed:', e.stack || e);
    res.status(e.message?.includes('briefly limiting') ? 503 : 500).json(e.message?.includes('briefly limiting') ? { error: e.message } : forFamily(e, 'looking that up at Kroger'));
  }
}
