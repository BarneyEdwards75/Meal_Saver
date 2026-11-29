// Looks up a reference recipe for each meal so ingredient amounts come from real recipes.
// Spoonacular is used when SPOONACULAR_API_KEY is set; TheMealDB (free, no key) otherwise.
// A meal with no match is left to Claude.

const SPOON = process.env.SPOONACULAR_API_KEY;

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) { const e = new Error(`Recipe lookup failed ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}

// ---- Spoonacular
// In search results, ingredients may come as extendedIngredients (with addRecipeInformation)
// or, with fillIngredients, split into used/missed/unused lists relative to the query.
const ingLine = i => String(i?.original || i?.originalString || [i?.amount, i?.unit, i?.name].filter(Boolean).join(' ')).trim();
export function spoonIngredients(r) {
  const lists = r.extendedIngredients?.length
    ? [r.extendedIngredients]
    : [r.usedIngredients, r.missedIngredients, r.unusedIngredients];
  const seen = new Set();
  return lists.flatMap(l => l || []).map(ingLine).filter(x => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
}
async function spoonSearch(query, number, include = '') {
  const p = new URLSearchParams({ query, number: String(number), addRecipeInformation: 'true', fillIngredients: 'true', sort: 'popularity', apiKey: SPOON });
  if (include) p.set('includeIngredients', include);
  const results = (await getJson(`https://api.spoonacular.com/recipes/complexSearch?${p}`)).results || [];
  // Any result still without ingredients: one bulk lookup for the full recipes.
  const missing = results.filter(r => !spoonIngredients(r).length).map(r => r.id).filter(Boolean);
  if (missing.length) {
    try {
      const full = await getJson(`https://api.spoonacular.com/recipes/informationBulk?${new URLSearchParams({ ids: missing.join(','), apiKey: SPOON })}`);
      for (const f of full || []) { const r = results.find(x => x.id === f.id); if (r) r.extendedIngredients = f.extendedIngredients; }
    } catch { /* keep what we have */ }
  }
  return results;
}
export function spoonProblem(e) {
  if (e.status === 401) return 'Spoonacular didn\'t accept the API key. Check SPOONACULAR_API_KEY in Vercel.';
  if (e.status === 402) return 'Spoonacular\'s free daily limit is used up (it resets daily).';
  if (e.status === 429) return 'Spoonacular is busy right now.';
  return `Spoonacular didn't answer (${e.status || e.message}).`;
}

async function fromSpoonacular(meal) {
  const r = (await spoonSearch(meal, 1))[0];
  const ingredients = r ? spoonIngredients(r) : [];
  if (!ingredients.length) return null;
  return { meal, source: 'Spoonacular', title: r.title, servings: r.servings, url: r.sourceUrl || null, ingredients };
}

async function fromMealDb(meal) {
  const data = await getJson(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(meal)}`);
  const m = data.meals?.[0];
  if (!m) return null;
  const ingredients = [];
  for (let i = 1; i <= 20; i++) {
    const name = (m[`strIngredient${i}`] || '').trim();
    const measure = (m[`strMeasure${i}`] || '').trim();
    if (name) ingredients.push(`${measure} ${name}`.trim());
  }
  return { meal, source: 'TheMealDB', title: m.strMeal, servings: null, url: m.strSource || null, ingredients };
}

export async function findRecipes(meals) {
  return Promise.all(meals.map(async meal => {
    // If Spoonacular fails (for example its free daily limit is used up), use TheMealDB.
    let found = null;
    if (SPOON) { try { found = await fromSpoonacular(meal); } catch { /* fall through */ } }
    try { return found || (await fromMealDb(meal)); } catch { return null; }
  }));
}

// ---------------------------------------------------------------- search (Recipes tab)
// Up to 8 recipes for a search like "chicken casserole". TheMealDB is free with no key but
// small; Spoonacular (free key, daily limit) has far more family recipes when it's set.
const mealDbRecipe = m => {
  const ingredients = [];
  for (let i = 1; i <= 20; i++) {
    const name = (m[`strIngredient${i}`] || '').trim();
    const measure = (m[`strMeasure${i}`] || '').trim();
    if (name) ingredients.push(`${measure} ${name}`.trim());
  }
  return { title: m.strMeal, servings: null, ingredients, url: m.strSource || `https://www.themealdb.com/meal/${m.idMeal}`, source: 'TheMealDB', image: m.strMealThumb || null };
};

// Returns { results, source, note }: note explains when Spoonacular was skipped.
// include: ingredients the recipe should use (like this week's sale item), when it can.
export async function searchRecipes(query, { include = '', number = 10 } = {}) {
  const q = String(query || '').trim().slice(0, 80);
  include = String(include || '').trim().slice(0, 120);
  if (!q) return { results: [], source: null, note: null };
  let note = SPOON ? null : 'Spoonacular isn\'t set up for this version of the app (no SPOONACULAR_API_KEY).';
  if (SPOON) {
    try {
      // With the sale ingredient first; if that finds nothing, by the meal name alone.
      let raw = include ? await spoonSearch(q, number, include) : [];
      if (!raw.length) raw = await spoonSearch(q, number);
      const list = raw.map(r => ({
        title: r.title, servings: r.servings || null, ingredients: spoonIngredients(r),
        url: r.sourceUrl || null, source: r.sourceName || 'Spoonacular', image: r.image || null,
      })).filter(r => r.ingredients.length);
      if (list.length) return { results: list, source: 'Spoonacular', note: null };
      note = 'Spoonacular found nothing for that.';
    } catch (e) {
      note = spoonProblem(e);
      console.error('Spoonacular search failed:', e.message);
    }
  }
  let data = await getJson(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(q)}`);
  if (!data.meals && q.includes(' ')) {
    // "chicken casserole" finds nothing there; try the main word.
    const main = q.split(/\s+/).sort((a, b) => b.length - a.length)[0];
    data = await getJson(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(main)}`);
  }
  return { results: (data.meals || []).slice(0, 8).map(mealDbRecipe), source: 'TheMealDB', note: note && `${note} Showing results from the free recipe database instead.` };
}

// A photo for a meal name (deal ideas), or null. Cheap: one result, no extra recipe details.
export async function mealImage(name) {
  try {
    if (SPOON) {
      const p = new URLSearchParams({ query: String(name).slice(0, 80), number: '1', apiKey: SPOON });
      const r = (await getJson(`https://api.spoonacular.com/recipes/complexSearch?${p}`)).results?.[0];
      if (r?.image && /^https:\/\//.test(r.image)) return r.image;
    }
    const m = (await getJson(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(name)}`)).meals?.[0];
    return m?.strMealThumb && /^https:\/\//.test(m.strMealThumb) ? m.strMealThumb : null;
  } catch { return null; }
}
