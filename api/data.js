// GET  /api/data  -> { favorites, pantry, latest, krogerStore, krogerConfigured, week, shop, recipes, settings, lastWeek, staples }
// POST /api/data  { favorites?, pantry?, krogerStore?, week?, shop?, settings?, lastWeek?, staples? }  (only the keys sent are saved)
import { checkPasscode, readJson } from '../lib/auth.js';
import { get, set, DEFAULT_PANTRY } from '../lib/store.js';
import { krogerConfigured } from '../lib/kroger.js';

export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const clean = (x, n = 80) => String(x ?? '').trim().slice(0, n);
const cleanList = v => (Array.isArray(v) ? v : []).map(x => clean(x)).filter(Boolean).slice(0, 200);
const cleanStore = s => (s && /^[A-Za-z0-9]{1,20}$/.test(String(s.id || ''))
  ? { id: String(s.id), name: clean(s.name || 'Kroger'), address: clean(s.address, 120) }
  : null);
// recipes: which saved recipe each day uses, e.g. { Tue: "a1b2c3d4e5" } (only days that have a meal).
const cleanWeek = w => {
  const days = Object.fromEntries(DAYS.map(d => [d, clean(w?.days?.[d])]));
  const recipes = Object.fromEntries(DAYS.filter(d => days[d] && /^[a-z0-9]{6,16}$/.test(String(w?.recipes?.[d] || ''))).map(d => [d, w.recipes[d]]));
  const start = /^\d{4}-\d{2}-\d{2}$/.test(String(w?.start || '')) ? w.start : null; // the week's Monday
  return { days, recipes, start, servings: Math.min(20, Math.max(1, Number(w?.servings) || 6)) };
};
// weeklyBudget: whole dollars, 0 turns the comparison off. 230 is the $1,000 monthly target spread over a month.
export const DEFAULT_SETTINGS = { weeklyBudget: 230 };
const cleanSettings = v => {
  const b = Math.round(Number(v?.weeklyBudget));
  return { weeklyBudget: Number.isFinite(b) && b >= 0 && b <= 5000 ? b : DEFAULT_SETTINGS.weeklyBudget };
};
// stores: which store each item is bought at, by item name, when it isn't Kroger (the default).
const OTHER_STORES = ['Walmart', "Sam's Club", 'Publix'];
const cleanStores = v => Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {})
  .filter(([name, store]) => clean(name) && OTHER_STORES.includes(store)).slice(0, 200).map(([name, store]) => [clean(name), store]));
// The "Buy every week" list: [{ name, amount }], amount optional ("2 gallons").
const cleanStaples = v => (Array.isArray(v) ? v : [])
  .map(x => ({ name: clean(x?.name, 120), amount: clean(x?.amount, 40), kroger: x?.kroger === true }))
  .filter(x => x.name)
  .filter((x, i, a) => a.findIndex(y => y.name.toLowerCase() === x.name.toLowerCase()) === i)
  .slice(0, 40);
const cleanShop = s => ({ built: clean(s?.built, 40) || null, checked: cleanList(s?.checked), skip: cleanList(s?.skip), stores: cleanStores(s?.stores), sent: clean(s?.sent, 40) || null });

export default async function handler(req, res) {
  if (!checkPasscode(req, res)) return;
  try {
    if (req.method === 'GET') {
      return res.status(200).json({
        favorites: (await get('favorites')) || [],
        pantry: (await get('pantry')) ?? DEFAULT_PANTRY,
        latest: await get('latest'),
        krogerStore: process.env.KROGER_LOCATION_ID
          ? { id: process.env.KROGER_LOCATION_ID, name: 'Set in Vercel', address: '' }
          : await get('krogerStore'),
        krogerConfigured: krogerConfigured(),
        week: (await get('week')) || cleanWeek({}),
        shop: (await get('shop')) || cleanShop({}),
        recipes: (await get('recipes')) || [],
        settings: (await get('settings')) || DEFAULT_SETTINGS,
        lastWeek: await get('lastWeek'),
        staples: (await get('staples')) || [],
      });
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      if ('favorites' in body) await set('favorites', cleanList(body.favorites));
      if ('pantry' in body) await set('pantry', cleanList(body.pantry));
      if ('krogerStore' in body) await set('krogerStore', cleanStore(body.krogerStore));
      if ('week' in body) await set('week', cleanWeek(body.week));
      if ('shop' in body) await set('shop', cleanShop(body.shop));
      if ('settings' in body) await set('settings', cleanSettings(body.settings));
      if ('staples' in body) await set('staples', cleanStaples(body.staples));
      if ('lastWeek' in body) await set('lastWeek', body.lastWeek ? cleanWeek(body.lastWeek) : null);
      return res.status(200).json({ ok: true });
    }
    res.status(405).json({ error: 'Use GET or POST.' });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Something went wrong.' });
  }
}
