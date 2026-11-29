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
    try {
      return (SPOON ? await fromSpoonacular(meal) : null) || (await fromMealDb(meal));
    } catch {
      return null;
    }
  }));
}
