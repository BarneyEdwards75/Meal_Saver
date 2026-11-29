// The family's recipe box.
// GET    /api/recipes            -> { box }
// GET    /api/recipes?q=chili[&with=ground beef][&n=3] -> { results, source, note }   (search; results aren't saved until she taps Save)
// POST   /api/recipes { url }    -> { recipe, box }  (import from a recipe site link)
// POST   /api/recipes { recipe } -> { recipe, box }  (save a search result or a typed-in recipe)
// DELETE /api/recipes?id=abc123  -> { box }
import crypto from 'node:crypto';
import { checkPasscode, readJson } from '../lib/auth.js';
import { get, set } from '../lib/store.js';
import { searchRecipes } from '../lib/recipes.js';
import { importRecipe, ingredientsFromText, ImportError } from '../lib/recipeImport.js';

const MAX_RECIPES = 150;
const clean = (x, n) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const webUrl = u => (/^https?:\/\//.test(String(u || '')) ? String(u).slice(0, 500) : null);
export const isRecipeId = id => /^[a-z0-9]{6,16}$/.test(String(id || ''));

export function cleanRecipe(r) {
  const ingredients = (Array.isArray(r?.ingredients) ? r.ingredients : ingredientsFromText(r?.ingredients))
    .map(i => clean(i, 200)).filter(Boolean).slice(0, 60);
  const servings = Math.round(Number(r?.servings));
  return {
    id: isRecipeId(r?.id) ? r.id : crypto.randomBytes(5).toString('hex'),
    title: clean(r?.title, 120),
    servings: servings > 0 && servings <= 100 ? servings : null,
    ingredients,
    url: webUrl(r?.url),
    source: clean(r?.source, 60) || null,
    image: /^https:\/\//.test(String(r?.image || '')) ? String(r.image).slice(0, 500) : null,
    added: r?.added || new Date().toISOString(),
  };
}

export async function loadBox() {
  try { return (await get('recipes')) || []; } catch { return []; }
}

async function addToBox(recipe) {
  const box = await loadBox();
  // The same link saved again replaces the old copy.
  const rest = box.filter(r => r.id !== recipe.id && !(recipe.url && r.url === recipe.url));
  const next = [recipe, ...rest].slice(0, MAX_RECIPES);
  await set('recipes', next);
  return next;
}

export default async function handler(req, res) {
  if (!checkPasscode(req, res)) return;
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET') {
      const q = url.searchParams.get('q');
      if (q != null) {
        const found = await searchRecipes(q, { include: url.searchParams.get('with') || '', number: Math.min(10, Math.max(1, Number(url.searchParams.get('n')) || 10)) });
        return res.status(200).json({ results: found.results.map(cleanRecipe), source: found.source, note: found.note });
      }
      return res.status(200).json({ box: await loadBox() });
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      let recipe;
      if (body.url) recipe = cleanRecipe(await importRecipe(body.url));
      else if (body.recipe) recipe = cleanRecipe({ ...body.recipe, id: null });
      else return res.status(400).json({ error: 'Send a recipe link or a recipe.' });
      if (!recipe.title) return res.status(400).json({ error: 'Give the recipe a name.' });
      if (!recipe.ingredients.length) return res.status(400).json({ error: 'Add at least one ingredient, one per line.' });
      return res.status(200).json({ recipe, box: await addToBox(recipe) });
    }
    if (req.method === 'DELETE') {
      const id = url.searchParams.get('id');
      const box = (await loadBox()).filter(r => r.id !== id);
      await set('recipes', box);
      return res.status(200).json({ box });
    }
    res.status(405).json({ error: 'Use GET, POST or DELETE.' });
  } catch (e) {
    res.status(e instanceof ImportError ? e.status : 500).json({ error: e.message || 'Something went wrong.' });
  }
}
