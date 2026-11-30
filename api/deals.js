// POST /api/deals  { refresh?: boolean }
// Finds this week's sale items at the family's Kroger and asks Claude for meals built around them.
// Results are saved for the day so opening the Deals tab again doesn't repeat the work.
import { checkPasscode, readJson } from '../lib/auth.js';
import { forFamily } from '../lib/errors.js';
import { suggestMealsFromSales } from '../lib/claude.js';
import { krogerConfigured, findSaleItems } from '../lib/kroger.js';
import { get, set, bumpDailyCount, countResetsAt, DEFAULT_PANTRY } from '../lib/store.js';
import { mealImage } from '../lib/recipes.js';

const MAX_PER_DAY = Number(process.env.MAX_PLANS_PER_DAY || 20);

// Photos one at a time: Spoonacular's free plan allows about one request a second.
async function mealImages(names) {
  const out = [];
  for (const [i, n] of names.entries()) {
    if (i) await new Promise(r => setTimeout(r, Number(process.env.PHOTO_GAP_MS ?? 1100)));
    out.push(await mealImage(n));
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!checkPasscode(req, res)) return;
  try {
    const body = await readJson(req);
    if (!krogerConfigured()) return res.status(400).json({ error: 'Add the Kroger keys in Vercel to find this week\'s sales.' });
    let krogerStore = null, pantry = DEFAULT_PANTRY;
    try { krogerStore = await get('krogerStore'); pantry = (await get('pantry')) ?? DEFAULT_PANTRY; } catch { /* no storage yet */ }
    const locationId = process.env.KROGER_LOCATION_ID || krogerStore?.id;
    if (!locationId) return res.status(400).json({ error: 'Pick your Kroger store first (tap the gear on the Plan tab, then "Your Kroger store").' });

    const day = new Date().toISOString().slice(0, 10);
    const cacheKey = `deals:${locationId}:${day}`;
    if (!body.refresh) {
      // A saved result with no meal ideas isn't worth keeping: try again.
      try { const cached = await get(cacheKey); if (cached?.meals?.length) return res.status(200).json({ ...cached, cached: true }); } catch { /* no storage */ }
    }

    let count = 0;
    try { count = await bumpDailyCount(); } catch { /* no storage yet */ }
    if (count > MAX_PER_DAY) return res.status(429).json({ error: `You've reached today's limit of ${MAX_PER_DAY} requests, which keeps the Claude bill in check.`, resetsAt: countResetsAt() });

    const sales = await findSaleItems(locationId);
    if (!sales.length) return res.status(200).json({ sales: [], meals: [], built: new Date().toISOString(), note: 'No sales found on everyday staples at your Kroger right now.' });

    const storeName = krogerStore?.name || 'Kroger';
    const servings = Math.min(20, Math.max(1, Number(body.servings) || 6));
    const meals = await suggestMealsFromSales({ sales, servings, pantry, storeName });
    // What each meal's sale items save (one of each, from Kroger's own prices), and a photo.
    for (const m of meals) {
      m.saving = Math.round(m.saleItems.reduce((a, name) => { const s = sales.find(x => x.product === name); return a + (s ? s.regular - s.price : 0); }, 0) * 100) / 100;
    }
    const pics = await mealImages(meals.map(m => m.name));
    meals.forEach((m, i) => { m.image = pics[i]; });
    const result = { sales, meals, storeName, built: new Date().toISOString() };
    if (meals.length) { try { await set(cacheKey, result); } catch { /* no storage */ } }
    res.status(200).json(result);
  } catch (e) {
    console.error('deals failed:', e.stack || e);
    res.status(500).json(forFamily(e, 'finding meal ideas'));
  }
}
