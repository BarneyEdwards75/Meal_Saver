// POST /api/deals  { refresh?: boolean }
// Finds this week's sale items at the family's Kroger and asks Claude for meals built around them.
// Results are saved for the day so opening the Deals tab again doesn't repeat the work.
import { checkPasscode, readJson } from '../lib/auth.js';
import { suggestMealsFromSales } from '../lib/claude.js';
import { krogerConfigured, findSaleItems } from '../lib/kroger.js';
import { get, set, bumpDailyCount, DEFAULT_PANTRY } from '../lib/store.js';

const MAX_PER_DAY = Number(process.env.MAX_PLANS_PER_DAY || 20);

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!checkPasscode(req, res)) return;
  try {
    const body = await readJson(req);
    if (!krogerConfigured()) return res.status(400).json({ error: 'Add the Kroger keys in Vercel to find this week\'s sales.' });
    let krogerStore = null, pantry = DEFAULT_PANTRY;
    try { krogerStore = await get('krogerStore'); pantry = (await get('pantry')) ?? DEFAULT_PANTRY; } catch { /* no storage yet */ }
    const locationId = process.env.KROGER_LOCATION_ID || krogerStore?.id;
    if (!locationId) return res.status(400).json({ error: 'Pick your Kroger store first (on the Plan tab, under "Your Kroger store").' });

    const day = new Date().toISOString().slice(0, 10);
    const cacheKey = `deals:${locationId}:${day}`;
    if (!body.refresh) {
      try { const cached = await get(cacheKey); if (cached) return res.status(200).json({ ...cached, cached: true }); } catch { /* no storage */ }
    }

    let count = 0;
    try { count = await bumpDailyCount(); } catch { /* no storage yet */ }
    if (count > MAX_PER_DAY) return res.status(429).json({ error: `Daily limit of ${MAX_PER_DAY} reached. Try again tomorrow.` });

    const sales = await findSaleItems(locationId);
    if (!sales.length) return res.status(200).json({ sales: [], meals: [], built: new Date().toISOString(), note: 'No sales found on everyday staples at your Kroger right now.' });

    const storeName = krogerStore?.name || 'Kroger';
    const servings = Math.min(20, Math.max(1, Number(body.servings) || 6));
    const meals = await suggestMealsFromSales({ sales, servings, pantry, storeName });
    const result = { sales, meals, storeName, built: new Date().toISOString() };
    try { await set(cacheKey, result); } catch { /* no storage */ }
    res.status(200).json(result);
  } catch (e) {
    console.error('deals failed:', e.stack || e);
    res.status(500).json({ error: e.message || 'Something went wrong.' });
  }
}
