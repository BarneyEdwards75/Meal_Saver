// POST /api/plan  { meals: ["Tacos", { name: "Beef chili", recipeId: "a1b2c3d4e5" }] | "tacos, chili", servings: 6 }
// A meal with a recipeId uses that saved recipe's exact ingredients, scaled to the servings.
// Finds reference recipes, asks Claude for a merged list with price estimates,
// swaps in live Kroger prices, and anchors the other stores' estimates to them.
import { checkPasscode, readJson } from '../lib/auth.js';
import { findRecipes } from '../lib/recipes.js';
import { loadBox } from './recipes.js';
import { planWithClaude, STORES } from '../lib/claude.js';
import { krogerConfigured, krogerPrice } from '../lib/kroger.js';
import { get, set, bumpDailyCount, countResetsAt, DEFAULT_PANTRY } from '../lib/store.js';
import { forFamily } from '../lib/errors.js';

const MAX_PER_DAY = Number(process.env.MAX_PLANS_PER_DAY || 20);

// True when an item is just a pantry staple ("Sea salt" vs "Salt", "Ground black pepper" vs "Black pepper").
const plainWords = s => String(s).toLowerCase().match(/[a-z]+/g) || [];
function isPantryItem(itemName, pantry) {
  const have = plainWords(itemName);
  return pantry.some(p => {
    const want = plainWords(p);
    return want.length > 0 && want.every(w => have.includes(w)) && have.length - want.length <= 2;
  });
}

// Claude's estimates for every store come from the same picture of prices. Where Kroger's real
// price is known, scale the other stores' estimates by how far off Claude's Kroger guess was,
// so they track today's real prices. Limited to 0.6x-1.6x so one odd match can't skew things.
export function anchorToKroger(item, krogerEstimate) {
  const live = item.prices.Kroger;
  if (!item.live || !krogerEstimate || !live) return item;
  const ratio = Math.min(1.6, Math.max(0.6, live / krogerEstimate));
  for (const s of STORES) {
    if (s !== 'Kroger' && typeof item.prices[s] === 'number') item.prices[s] = Math.round(item.prices[s] * ratio * 100) / 100;
  }
  item.anchored = Math.round(ratio * 100) / 100;
  return item;
}

// Meals as [{ name, recipeId }]. Accepts names, { name, recipeId } objects, or "a, b" text.
export function parseMealEntries(raw) {
  const list = Array.isArray(raw)
    ? raw.map(m => (m && typeof m === 'object' ? { name: String(m.name ?? ''), recipeId: m.recipeId } : { name: String(m) }))
    : String(raw || '').split(/[\n,;]+/).map(name => ({ name }));
  const seen = new Set();
  return list
    .map(m => ({ name: m.name.trim().slice(0, 80), recipeId: /^[a-z0-9]{6,16}$/.test(String(m.recipeId || '')) ? m.recipeId : null }))
    .filter(m => m.name && !seen.has(m.name.toLowerCase()) && seen.add(m.name.toLowerCase()))
    .slice(0, 14);
}
export const parseMeals = raw => parseMealEntries(raw).map(m => m.name);

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!checkPasscode(req, res)) return;
  try {
    const body = await readJson(req);
    const entries = parseMealEntries(body.meals);
    const meals = entries.map(m => m.name);
    // Weekly staples (the "Buy every week" list) come along unless the family turned them off for this list.
    let staples = [];
    if (body.staples !== false) { try { staples = (await get('staples')) || []; } catch { /* no storage yet */ } }
    if (!meals.length && !staples.length) return res.status(400).json({ error: 'Add at least one meal.' });
    const servings = Math.min(20, Math.max(1, Number(body.servings) || 6));

    // Storage problems shouldn't block building a list: skip the counter and saving if it fails.
    let count = 0;
    try { count = await bumpDailyCount(); } catch { /* no storage yet */ }
    if (count > MAX_PER_DAY) {
      return res.status(429).json({ error: `You've reached today's limit of ${MAX_PER_DAY} lists, which keeps the Claude bill in check.`, resetsAt: countResetsAt() });
    }

    let pantry = DEFAULT_PANTRY;
    let krogerStore = null;
    try { pantry = (await get('pantry')) ?? DEFAULT_PANTRY; krogerStore = await get('krogerStore'); } catch { /* no storage yet */ }
    const locationId = process.env.KROGER_LOCATION_ID || krogerStore?.id || null;
    const live = krogerConfigured() && Boolean(locationId);
    // Saved recipes the family picked are used as-is; the rest get a reference recipe looked up.
    const box = entries.some(m => m.recipeId) ? await loadBox() : [];
    const chosen = entries.map(m => box.find(r => r.id === m.recipeId) || null);
    const looked = await findRecipes(meals.filter((_, i) => !chosen[i]));
    const recipes = chosen.map((r, i) => r
      ? { meal: meals[i], chosen: true, title: r.title, servings: r.servings, url: r.url, source: r.source || 'Your recipe box', ingredients: r.ingredients }
      : looked.shift());
    const plan = await planWithClaude({ meals, servings, pantry, recipes, staples, area: process.env.HOME_AREA || 'Louisville, Kentucky' });
    const staple = it => staples.some(x => plainWords(it.name).join(' ').includes(plainWords(x.name).join(' ')));
    plan.items = plan.items.filter(it => staple(it) || !isPantryItem(it.name, pantry)); // in case Claude includes a pantry item anyway

    // Why Kroger prices are or aren't live, shown under the totals in the app.
    let krogerStatus;
    if (!krogerConfigured()) krogerStatus = 'Live Kroger prices are off: the Kroger keys are not set in Vercel for this deployment.';
    else if (!locationId) krogerStatus = 'Live Kroger prices are off: pick your store under "Your Kroger store".';
    if (live) {
      const errors = [];
      await Promise.all(plan.items.map(async it => {
        try {
          const found = await krogerPrice(it.krogerSearch, locationId, it.name);
          if (found) {
            const estimate = it.prices.Kroger;
            it.live = found;
            it.prices.Kroger = Math.round(found.price * it.quantity * 100) / 100;
            anchorToKroger(it, estimate);
          }
        } catch (e) { errors.push(e.message); }
      }));
      const matched = plan.items.filter(it => it.live).length;
      if (errors.length) console.error('Kroger lookups failed:', errors[0]);
      if (!matched) {
        krogerStatus = errors.length
          ? `Live Kroger prices didn't load: ${errors[0]}`
          : `Kroger found no matching products at store ${locationId}. Try picking your store again.`;
      }
    }

    const result = {
      ...plan,
      weekStart: /^\d{4}-\d{2}-\d{2}$/.test(String(body.weekStart || '')) ? body.weekStart : null,
      meals,
      servings,
      recipes: recipes.map((r, i) => r ? { meal: meals[i], title: r.title, source: r.source, url: r.url, chosen: Boolean(r.chosen) } : { meal: meals[i], title: null }),
      liveKroger: live,
      krogerStatus: krogerStatus || null,
      krogerStore: live ? (krogerStore?.name ? krogerStore : { id: locationId, name: 'Kroger' }) : null,
      built: new Date().toISOString(),
    };
    try {
      await set('latest', result);
      await set('shop', { built: result.built, checked: [], skip: [] }); // a new list starts a fresh checklist
    } catch { /* no storage yet */ }
    res.status(200).json(result);
  } catch (e) {
    console.error('plan failed:', e.stack || e);
    res.status(500).json(forFamily(e, 'building the list'));
  }
}
