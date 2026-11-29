// POST /api/plan  { meals: "tacos, chili", servings: 6 }
// Finds reference recipes, asks Claude for a merged list with price estimates,
// then swaps in live Kroger prices when Kroger is set up.
import { checkPasscode, readJson } from '../lib/auth.js';
import { findRecipes } from '../lib/recipes.js';
import { planWithClaude } from '../lib/claude.js';
import { krogerConfigured, krogerPrice } from '../lib/kroger.js';
import { get, set, bumpDailyCount } from '../lib/store.js';

const MAX_PER_DAY = Number(process.env.MAX_PLANS_PER_DAY || 20);

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!checkPasscode(req, res)) return;
  try {
    const body = await readJson(req);
    const meals = String(body.meals || '')
      .split(/[\n,;]+/).map(s => s.trim()).filter(Boolean).slice(0, 14);
    if (!meals.length) return res.status(400).json({ error: 'Type at least one meal.' });
    const servings = Math.min(20, Math.max(1, Number(body.servings) || 6));

    // Storage problems shouldn't block building a list: skip the counter and saving if it fails.
    let count = 0;
    try { count = await bumpDailyCount(); } catch { /* no storage yet */ }
    if (count > MAX_PER_DAY) {
      return res.status(429).json({ error: `Daily limit of ${MAX_PER_DAY} lists reached. Try again tomorrow.` });
    }

    let pantry = [];
    let krogerStore = null;
    try { pantry = (await get('pantry')) || []; krogerStore = await get('krogerStore'); } catch { /* no storage yet */ }
    const locationId = process.env.KROGER_LOCATION_ID || krogerStore?.id || null;
    const live = krogerConfigured() && Boolean(locationId);
    const recipes = await findRecipes(meals);
    const plan = await planWithClaude({ meals, servings, pantry, recipes, area: process.env.HOME_AREA || 'Louisville, Kentucky' });

    if (live) {
      await Promise.all(plan.items.map(async it => {
        try {
          const found = await krogerPrice(it.krogerSearch, locationId);
          if (found) {
            it.live = found;
            it.prices.Kroger = Math.round(found.price * it.quantity * 100) / 100;
          }
        } catch { /* keep the estimate */ }
      }));
    }

    const result = {
      ...plan,
      meals: meals.join(', '),
      servings,
      recipes: recipes.map((r, i) => r ? { meal: meals[i], title: r.title, source: r.source, url: r.url } : { meal: meals[i], title: null }),
      liveKroger: live,
      krogerStore: live ? (krogerStore?.name ? krogerStore : { id: locationId, name: 'Kroger' }) : null,
      built: new Date().toISOString(),
    };
    try { await set('latest', result); } catch { /* no storage yet */ }
    res.status(200).json(result);
  } catch (e) {
    console.error('plan failed:', e.stack || e);
    const line = (e.stack || '').split('\n').find(l => /\/(lib|api)\//.test(l)) || '';
    const where = (line.match(/(?:lib|api)\/[\w-]+\.js:\d+/) || [])[0];
    res.status(500).json({ error: (e.message || 'Something went wrong.') + (where ? ` [${where}]` : '') });
  }
}
