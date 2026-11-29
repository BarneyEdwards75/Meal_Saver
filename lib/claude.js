// Calls the Anthropic Messages API to turn meals (plus reference recipes) into a merged,
// priced shopping list.

export const STORES = ['Kroger', 'Walmart', "Sam's Club", 'Publix'];
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';

function buildPrompt({ meals, servings, pantry, recipes, area }) {
  const refs = recipes
    .map((r, i) => r
      ? `Meal "${meals[i]}": reference recipe "${r.title}" (${r.source}${r.servings ? `, serves ${r.servings}` : ''}):\n- ${r.ingredients.join('\n- ')}`
      : `Meal "${meals[i]}": no reference recipe found; use a typical home recipe.`)
    .join('\n\n');

  return `You plan groceries for a family near ${area}.
Servings per meal: ${servings}
Leave out these pantry staples entirely: ${pantry.join(', ') || 'none'}.

${refs}

Scale each recipe to ${servings} servings. Merge duplicate ingredients across meals into one line and round each to a size people buy (for example "2 lb", "1 jar, 24 oz", "1 dozen").
For each item give:
- "quantity": how many typical store packages to buy (a whole number, at least 1)
- "kroger_search": a short product search for Kroger, like "80/20 ground beef 1 lb" or "Kroger shredded cheddar"
- "prices": your estimate of the typical regular shelf price for the whole amount at Kroger, Walmart, Sam's Club and Publix near ${area}. Prefer store brands. For Sam's Club, price the smallest pack it sells. Use null when a store usually doesn't carry it.
Also give 3 to 6 short, specific tips on deals or swaps worth looking for (store-brand swaps, items Kroger or Publix often discount or BOGO, bulk buys worth it at Sam's Club). Do not invent specific current coupons.

Fill in the shopping_list tool. One example item:
{"items":[{"name":"Ground beef, 80/20","amount":"3 lb","quantity":3,"kroger_search":"80/20 ground beef 1 lb","category":"Meat","meals":["Tacos"],"prices":{"Kroger":15.5,"Walmart":14.2,"Sam's Club":13.9,"Publix":18.3}}],"tips":["..."]}
Categories: Produce, Meat, Dairy and eggs, Bakery, Pantry, Frozen, Other.`;
}

// Claude fills in this "form" (a tool call), so the reply is always well-formed data
// instead of free text that has to be parsed.
const price = { type: ['number', 'null'] };
const LIST_TOOL = {
  name: 'shopping_list',
  description: 'Return the merged, priced shopping list and deal tips.',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            amount: { type: 'string' },
            quantity: { type: 'integer' },
            kroger_search: { type: 'string' },
            category: { type: 'string', enum: ['Produce', 'Meat', 'Dairy and eggs', 'Bakery', 'Pantry', 'Frozen', 'Other'] },
            meals: { type: 'array', items: { type: 'string' } },
            prices: {
              type: 'object',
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
  },
};

async function askClaude(input, key) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 8000,
      tools: [LIST_TOOL],
      tool_choice: { type: 'tool', name: 'shopping_list' },
      messages: [{ role: 'user', content: buildPrompt(input) }],
    }),
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`Claude request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const kinds = (data.content || []).map(b => b.type).join('+') || 'none';
  console.log(`Claude reply: model=${data.model} stop=${data.stop_reason} blocks=${kinds} out_tokens=${data.usage?.output_tokens}`);
  if (data.stop_reason === 'max_tokens') throw new Error('Claude ran out of room for this many meals. Try fewer meals at once.');
  const tool = (data.content || []).find(b => b.type === 'tool_use');
  let toolInput = tool?.input;
  if (typeof toolInput === 'string') toolInput = JSON.parse(toolInput);
  if (toolInput && typeof toolInput === 'object') return normalize(toolInput);
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  try {
    return parsePlan(text);
  } catch (e) {
    throw new Error(`Claude's reply couldn't be read (stop=${data.stop_reason}, blocks=${kinds}): ${e.message}`);
  }
}

export async function planWithClaude(input) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('The server has no ANTHROPIC_API_KEY set yet.');
  try {
    return await askClaude(input, key);
  } catch (e) {
    if (/ANTHROPIC|\((401|403)\)/.test(e.message)) throw e;
    return askClaude(input, key); // one retry for a garbled or empty reply
  }
}

export function parsePlan(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  return normalize(JSON.parse(text.slice(a, b + 1)));
}

function normalize(raw) {
  const items = (Array.isArray(raw.items) ? raw.items : []).map(it => ({
    name: String(it.name || 'Item'),
    amount: String(it.amount || ''),
    quantity: Math.max(1, Math.round(Number(it.quantity) || 1)),
    krogerSearch: String(it.kroger_search || it.name || ''),
    category: String(it.category || 'Other'),
    meals: Array.isArray(it.meals) ? it.meals.map(String) : [],
    prices: Object.fromEntries(STORES.map(s => [s, typeof it.prices?.[s] === 'number' && it.prices[s] > 0 ? it.prices[s] : null])),
    live: null,
  }));
  if (!items.length) throw new Error('Claude returned an empty list.');
  return { items, tips: Array.isArray(raw.tips) ? raw.tips.map(String) : [] };
}
