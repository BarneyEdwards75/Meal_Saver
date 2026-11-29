// Looks up a reference recipe for each meal so ingredient amounts come from real recipes.
// Spoonacular is used when SPOONACULAR_API_KEY is set; TheMealDB (free, no key) otherwise.
// A meal with no match is left to Claude.

const SPOON = process.env.SPOONACULAR_API_KEY;

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Recipe lookup failed ${res.status}`);
  return res.json();
}

async function fromSpoonacular(meal) {
  const q = new URLSearchParams({ query: meal, number: '1', addRecipeInformation: 'true', fillIngredients: 'true', apiKey: SPOON });
  const data = await getJson(`https://api.spoonacular.com/recipes/complexSearch?${q}`);
  const r = data.results?.[0];
  if (!r) return null;
  return {
    meal,
    source: 'Spoonacular',
    title: r.title,
    servings: r.servings,
    url: r.sourceUrl || null,
    ingredients: (r.extendedIngredients || []).map(i => i.original).filter(Boolean),
  };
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

export async function searchRecipes(query) {
  const q = String(query || '').trim().slice(0, 80);
  if (!q) return [];
  if (SPOON) {
    try {
      const p = new URLSearchParams({ query: q, number: '8', addRecipeInformation: 'true', fillIngredients: 'true', sort: 'popularity', apiKey: SPOON });
      const data = await getJson(`https://api.spoonacular.com/recipes/complexSearch?${p}`);
      const list = (data.results || []).map(r => ({
        title: r.title, servings: r.servings || null,
        ingredients: (r.extendedIngredients || []).map(i => i.original).filter(Boolean),
        url: r.sourceUrl || null, source: r.sourceName || 'Spoonacular', image: r.image || null,
      })).filter(r => r.ingredients.length);
      if (list.length) return list;
    } catch { /* fall back to TheMealDB (for example when the daily limit is used up) */ }
  }
  let data = await getJson(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(q)}`);
  if (!data.meals && q.includes(' ')) {
    // "chicken casserole" finds nothing there; try the main word.
    const main = q.split(/\s+/).sort((a, b) => b.length - a.length)[0];
    data = await getJson(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(main)}`);
  }
  return (data.meals || []).slice(0, 8).map(mealDbRecipe);
}
