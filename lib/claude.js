// Calls the Anthropic Messages API.
//
// Uses structured outputs (output_config.format with a JSON schema), so Claude's reply is
// guaranteed to be valid JSON in the requested shape. Forced tool use (tool_choice "tool"/"any")
// is rejected by Claude Sonnet 5.5, so it is deliberately not used here.
//
// Sonnet 5.5 thinks before answering by default (adaptive thinking, effort "high"), and that
// thinking counts against max_tokens. A shopping list is a formatting job, not a hard puzzle,
// so we ask for low effort (faster, cheaper, leaves room for the list) and allow plenty of room.
// thinking: {type: "disabled"} returns a 400 on Sonnet 5.5, so it is not used.

export const STORES = ['Kroger', 'Walmart', "Sam's Club", 'Publix'];
export const CATEGORIES = ['Produce', 'Meat', 'Dairy and eggs', 'Bakery', 'Pantry', 'Frozen', 'Other'];
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const EFFORT = process.env.ANTHROPIC_EFFORT || 'low';
const MAX_TOKENS = 20000;

class ClaudeError extends Error {
  // friendly: the message is written for the family and can be shown as is.
  constructor(message, status, friendly = false) { super(message); this.status = status; this.friendly = friendly; }
}

// One structured-output request. Returns the parsed JSON object.
async function askOnce(prompt, schema, key) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      output_config: { effort: EFFORT, format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(100000),
  });
  if (!res.ok) throw new ClaudeError(`Claude request failed (${res.status}): ${(await res.text()).slice(0, 300)}`, res.status);
  const data = await res.json();
  const kinds = (data.content || []).map(b => b.type).join('+') || 'none';
  console.log(`Claude reply: model=${data.model} stop=${data.stop_reason} blocks=${kinds} out_tokens=${data.usage?.output_tokens}`);
  if (data.stop_reason === 'max_tokens') throw new ClaudeError('That was too many meals to write up at once. Try building the list with fewer days.', 413, true);
  if (data.stop_reason === 'refusal') throw new ClaudeError('Claude couldn\'t make a list for those meals. Try different meal names.', 422, true);
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  try {
    return extractJson(text);
  } catch (e) {
    throw new ClaudeError(`Claude's reply couldn't be read (stop=${data.stop_reason}, blocks=${kinds}): ${e.message}`);
  }
}

async function askClaude(prompt, schema) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('The server has no ANTHROPIC_API_KEY set yet.');
  try {
    return await askOnce(prompt, schema, key);
  } catch (e) {
    // Out of time: Vercel stops the function at 120 seconds, so there's no time to ask again.
    if (e.name === 'TimeoutError') throw new ClaudeError('Claude took too long to answer. Please try again in a minute.', 504, true);
    // A 4xx means the request itself is wrong (or too long); asking again won't help.
    if (e.status && e.status < 500 && e.status !== 429) throw e;
    return askOnce(prompt, schema, key); // one retry for a garbled reply, an overload or a server error
  }
}

function extractJson(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('no JSON in the reply');
  return JSON.parse(text.slice(a, b + 1));
}

// ---------------------------------------------------------------- shopping list

export const STAPLES_MEAL = 'Weekly staples';

function listPrompt({ meals, servings, pantry, recipes, area, staples = [] }) {
  const staplesText = staples.length
    ? `\n\nWeekly staples the family buys every week, not tied to a dinner (add each one; if a dinner also needs it, merge them into one line and list both under meals):\n- ${staples.map(s => (s.amount ? `${s.name} (${s.amount} a week)` : `${s.name} (enough for ${servings} people for a week)`) + (s.kroger ? `: the family's chosen Kroger product, so use this exact name as the item name and as kroger_search` : '')).join('\n- ')}\nFor these, use "${STAPLES_MEAL}" in meals.`
    : '';
  const refs = recipes
    .map((r, i) => !r
      ? `Meal "${meals[i]}": no reference recipe found.`
      : r.chosen
        ? `Meal "${meals[i]}": the family's chosen recipe "${r.title}" (${r.source}${r.servings ? `, serves ${r.servings}` : ', servings not stated'}). Use exactly these ingredients, scaled to ${servings} servings:\n- ${r.ingredients.join('\n- ')}`
        : `Meal "${meals[i]}": possible reference recipe "${r.title}" (${r.source}${r.servings ? `, serves ${r.servings}` : ''}):\n- ${r.ingredients.join('\n- ')}`)
    .join('\n\n');

  return `You plan groceries for a family near ${area}.
Servings per meal: ${servings}
Leave out these pantry staples entirely: ${pantry.join(', ') || 'none'}.

${refs || 'No dinners this week.'}${staplesText}

Always follow the family's chosen recipes: keep every ingredient they list (except the pantry staples above) and don't swap in a different recipe. If a chosen recipe doesn't say how many it serves, assume about 4.
Use a possible reference recipe only if it is a normal version of what an American family would expect for that meal name. If it is unusual (for example a chili with cocoa, cashews and squash) or missing, use a typical home recipe instead.
Scale each recipe to ${servings} servings. Merge duplicate ingredients across meals into one line and round each to a size people buy (for example "2 lb", "1 jar, 24 oz", "1 dozen").
For each item give:
- quantity: how many typical store packages to buy (a whole number, at least 1)
- kroger_search: a short product search for Kroger, like "80/20 ground beef 1 lb" or "Kroger shredded cheddar"
- prices: your estimate of the typical regular shelf price for the whole amount at Kroger, Walmart, Sam's Club and Publix near ${area}. Prefer store brands. For Sam's Club, price the smallest pack it sells. Use null when a store usually doesn't carry it.
- category: one of ${CATEGORIES.join(', ')}.
Also give 3 to 6 short, specific tips on deals or swaps worth looking for (store-brand swaps, items Kroger or Publix often discount or BOGO, bulk buys worth it at Sam's Club). Do not invent specific current coupons.
Write sizes in words or "in", never with a double-quote mark.`;
}

const price = { anyOf: [{ type: 'number' }, { type: 'null' }] };
export const LIST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          amount: { type: 'string' },
          quantity: { type: 'integer' },
          kroger_search: { type: 'string' },
          category: { type: 'string', enum: CATEGORIES },
          meals: { type: 'array', items: { type: 'string' } },
          prices: {
            type: 'object',
            additionalProperties: false,
            properties: { Kroger: price, Walmart: price, "Sam's Club": price, Publix: price },
            required: STORES,
          },
        },
        required: ['name', 'amount', 'quantity', 'kroger_search', 'category', 'meals', 'prices'],
      },
    },
    tips: { type: 'array', items: { type: 'string' } },
  },
  required: ['items', 'tips'],
};

export async function planWithClaude(input) {
  return normalize(await askClaude(listPrompt(input), LIST_SCHEMA));
}

export function parsePlan(text) {
  return normalize(extractJson(text));
}

function normalize(raw) {
  const items = (Array.isArray(raw.items) ? raw.items : []).map(it => ({
    name: String(it.name || 'Item'),
    amount: String(it.amount || ''),
    quantity: Math.max(1, Math.round(Number(it.quantity) || 1)),
    krogerSearch: String(it.kroger_search || it.name || ''),
    category: CATEGORIES.includes(it.category) ? it.category : 'Other',
    meals: Array.isArray(it.meals) ? it.meals.map(String) : [],
    prices: Object.fromEntries(STORES.map(s => [s, typeof it.prices?.[s] === 'number' && it.prices[s] > 0 ? it.prices[s] : null])),
    live: null,
  }));
  if (!items.length) throw new Error('Claude returned an empty list.');
  return { items, tips: Array.isArray(raw.tips) ? raw.tips.map(String) : [] };
}

// ---------------------------------------------------------------- meals from sales

export const DEAL_MEALS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    meals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          sale_items: { type: 'array', items: { type: 'integer' } },
          other_ingredients: { type: 'array', items: { type: 'string' } },
        },
        required: ['name', 'description', 'sale_items', 'other_ingredients'],
      },
    },
  },
  required: ['meals'],
};

export async function suggestMealsFromSales({ sales, servings, pantry, storeName }) {
  // Numbered, so Claude answers with item numbers. Real Kroger names ("...BIG DEAL! (Limit 2 at
  // sale price)") are long and odd, and asking for them retyped exactly made every meal fail to match.
  const list = sales.map((s, i) => `[${i + 1}] ${s.product}${s.size ? ` (${s.size})` : ''}: $${s.price.toFixed(2)} on sale, was $${s.regular.toFixed(2)}`).join('\n');
  const prompt = `These items are on sale this week at ${storeName}:
${list}

Suggest 6 family dinners for ${servings} people that make the most of these sale items. Use ordinary, kid-friendly American home meals (tacos, casseroles, sheet-pan dinners, pasta, soups, stir-fries). Each meal should use at least one sale item, ideally a sale protein.
For each meal give:
- name: a short meal name she would type in a planner, like "Chicken fajitas" or "Baked ziti"
- description: one short sentence
- sale_items: the numbers in [brackets] of the sale items above that the meal uses, like [1, 4]
- other_ingredients: the main other things to buy (skip these pantry staples: ${pantry.join(', ') || 'none'})`;
  const raw = await askClaude(prompt, DEAL_MEALS_SCHEMA);
  // Item numbers back to product names; anything not on the list is ignored, so no invented sales.
  const byNumber = n => sales[Math.round(Number(n)) - 1]?.product;
  return (Array.isArray(raw.meals) ? raw.meals : []).slice(0, 8).map(m => ({
    name: String(m.name || 'Meal'),
    description: String(m.description || ''),
    saleItems: [...new Set((Array.isArray(m.sale_items) ? m.sale_items : []).map(byNumber).filter(Boolean))],
    otherIngredients: (Array.isArray(m.other_ingredients) ? m.other_ingredients : []).map(String).slice(0, 12),
  })).filter(m => m.saleItems.length);
}
