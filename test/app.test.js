// Run with: npm test
// Starts the local server against fake Claude, Kroger and recipe servers, then checks the
// passcode, saved data, Kroger store search, list building and error handling.
// The fake Claude behaves like the real API where it matters: it rejects forced tool use
// with the same 400 error Claude Sonnet 5.5 returns, and it checks the request shape.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { parsePlan, LIST_SCHEMA } from '../lib/claude.js';
import { chooseProduct } from '../lib/kroger.js';
import { anchorToKroger, parseMeals } from '../api/plan.js';

const PORT = 3999;
const FAKE_PORT = 3998;
let fake, app;
const claudeCalls = [];

const goodList = {
  items: [
    { name: 'Ground beef, 80/20', amount: '2 lb', quantity: 2, kroger_search: 'ground beef 1 lb', category: 'Meat', meals: ['Tacos'], prices: { Kroger: 12, Walmart: 10.5, "Sam's Club": 11, Publix: 14 } },
    { name: 'Taco shells', amount: '2 boxes', quantity: 2, kroger_search: 'taco shells', category: 'Pantry', meals: ['Tacos'], prices: { Kroger: 4, Walmart: 3.5, "Sam's Club": null, Publix: 5 } },
    { name: 'Chili powder', amount: '1 jar, 2.5 oz', quantity: 1, kroger_search: 'Kroger chili powder 2.5 oz', category: 'Pantry', meals: ['Tacos'], prices: { Kroger: 2.29, Walmart: 1.98, "Sam's Club": null, Publix: 2.79 } },
    { name: 'Sea salt', amount: '1 canister', quantity: 1, kroger_search: 'sea salt', category: 'Pantry', meals: ['Tacos'], prices: { Kroger: 2, Walmart: 1.5, "Sam's Club": null, Publix: 2.5 } },
  ],
  tips: ['Try store-brand taco shells.'],
};

// Every object in a structured-output schema must set additionalProperties: false.
function strictEverywhere(node, path = 'schema') {
  if (!node || typeof node !== 'object') return [];
  const bad = node.type === 'object' && node.additionalProperties !== false ? [path] : [];
  for (const [k, v] of Object.entries(node)) {
    if (Array.isArray(v)) v.forEach((x, i) => bad.push(...strictEverywhere(x, `${path}.${k}[${i}]`)));
    else if (v && typeof v === 'object') bad.push(...strictEverywhere(v, `${path}.${k}`));
  }
  return bad;
}

function fakeClaude(body, res) {
  const req = JSON.parse(body);
  claudeCalls.push(req);
  const reply = (status, obj) => { res.statusCode = status; res.end(JSON.stringify(obj)); };
  if (req.tool_choice && ['tool', 'any'].includes(req.tool_choice.type)) {
    return reply(400, { type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } });
  }
  const fmt = req.output_config?.format;
  if (!fmt || fmt.type !== 'json_schema' || !fmt.schema) {
    return reply(400, { type: 'error', error: { type: 'invalid_request_error', message: 'test: expected output_config.format json_schema' } });
  }
  if (req.thinking?.type === 'disabled') {
    return reply(400, { type: 'error', error: { type: 'invalid_request_error', message: 'thinking.type "disabled" is not supported for this model.' } });
  }
  const loose = strictEverywhere(fmt.schema);
  if (loose.length) return reply(400, { type: 'error', error: { type: 'invalid_request_error', message: `test: additionalProperties must be false at ${loose[0]}` } });
  const prompt = req.messages?.[0]?.content || '';
  if (prompt.includes('Overloaded') && claudeCalls.filter(c => c.messages[0].content.includes('Overloaded')).length === 1) {
    return reply(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
  }
  if (prompt.includes('on sale this week at')) {
    // Like the real model: answers with the [numbers] of the sale items, and sometimes a number
    // that isn't on the list or a retyped name, which must not count.
    const num = (prompt.match(/\[(\d+)\][^\n]*Chicken Breast/) || [])[1];
    return reply(200, { model: req.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ meals: [
      { name: 'Chicken fajitas', description: 'Sheet-pan fajitas.', sale_items: [Number(num), Number(num)], other_ingredients: ['tortillas', 'peppers'] },
      { name: 'Mystery stew', description: 'Uses nothing on sale.', sale_items: [99], other_ingredients: [] },
    ] }) }] });
  }
  // Like the real model: at the default (high) effort, thinking eats the token budget on a full week.
  const mealCount = (prompt.match(/^Meal "/gm) || []).length;
  const effort = req.output_config?.effort || 'high';
  if (mealCount >= 6 && (['high', 'xhigh', 'max'].includes(effort) || req.max_tokens < 16000)) {
    return reply(200, { model: req.model, stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '' }], usage: { output_tokens: req.max_tokens } });
  }
  if (prompt.includes('Toolong')) {
    return reply(200, { model: req.model, stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"items":[' }], usage: { output_tokens: 8000 } });
  }
  return reply(200, { model: req.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(goodList) }], usage: { output_tokens: 300 } });
}

// Like Kroger's real firewall: too many searches at once get an HTML "Access Denied" 403.
const tokenCalls = [], cartCalls = [];
let inflight = 0, maxInflight = 0, productCalls = 0, firewall = 'normal'; // 'normal' | 'once' | 'always'
const accessDenied = res => { res.statusCode = 403; res.setHeader('Content-Type', 'text/html'); res.end('<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don\'t have permission to access "http&#58;&#47;&#47;api&#46;kroger&#46;com&#47;v1&#47;products"</BODY></HTML>'); };

// A recipe blog page the way WP Recipe Maker publishes it: JSON-LD with an @graph.
const chiliPage = `<!doctype html><html><head><title>Big Batch Chili</title>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Big Family Eats"},
{"@type":"Recipe","name":"Big Batch Beef &amp; Bean Chili","recipeYield":["12","12 servings"],"image":["https://recipes.example.com/chili.jpg"],
"recipeIngredient":["3 lb ground beef","2 (15 oz) cans kidney beans, drained","1 large onion, diced","2 &#8211; 3 tbsp chili powder","<b>1</b> tsp salt"]}]}</script>
</head><body><h1>Big Batch Chili</h1></body></html>`;
function fakeRecipeSite(u, res) {
  res.setHeader('Content-Type', 'text/html');
  if (u.pathname === '/r/chili') return res.end(chiliPage);
  if (u.pathname === '/r/old-link') { res.statusCode = 301; res.setHeader('Location', '/r/chili'); return res.end(); }
  if (u.pathname === '/r/sneaky') { res.statusCode = 302; res.setHeader('Location', 'http://localhost:9/admin'); return res.end(); }
  if (u.pathname === '/r/blocked') { res.statusCode = 403; return res.end('<h1>Forbidden</h1>'); }
  return res.end('<html><body><p>Just a blog post, no recipe card.</p></body></html>');
}

// Like the real Spoonacular: with fillIngredients, search results list ingredients as
// used/missed (not extendedIngredients); some results come back with none at all.
const spoonCalls = [];
function fakeSpoonacular(u, res) {
  spoonCalls.push(u.pathname + u.search);
  if (u.searchParams.get('apiKey') !== 'test-key') { res.statusCode = 401; return res.end('{"status":"failure","code":401}'); }
  if (u.pathname === '/recipes/informationBulk') {
    return res.end(JSON.stringify(u.searchParams.get('ids').split(',').map(id => ({ id: Number(id), extendedIngredients: [{ original: '1 lb elbow macaroni' }, { original: '4 cups shredded cheddar' }] }))));
  }
  const q = (u.searchParams.get('query') || '').toLowerCase();
  if (u.searchParams.get('includeIngredients') === 'unicorn') return res.end(JSON.stringify({ results: [], totalResults: 0 }));
  if (q.includes('limit')) { res.statusCode = 402; return res.end('{"status":"failure","code":402,"message":"Your daily points limit of 50 has been reached."}'); }
  if (!q.includes('casserole')) return res.end(JSON.stringify({ results: [], totalResults: 0 }));
  const ing = names => names.map(n => ({ name: n, original: n }));
  return res.end(JSON.stringify({ results: [
    { id: 1, title: 'Chicken Broccoli Casserole', servings: 8, sourceName: 'Family Table', sourceUrl: 'https://familytable.example/cbc', missedIngredients: ing(['2 lb chicken breast', '3 cups broccoli', '1 can cream of chicken soup']), usedIngredients: [] },
    { id: 2, title: 'Tater Tot Casserole', servings: 10, sourceName: 'Big Family Blog', sourceUrl: 'https://bigfamily.example/ttc', missedIngredients: ing(['2 lb ground beef', '32 oz tater tots']), usedIngredients: ing(['1 can cream of mushroom soup']) },
    { id: 3, title: 'Mac and Cheese Casserole', servings: 12, sourceName: 'Budget Eats', sourceUrl: 'https://budget.example/mac' },
  ], totalResults: 3 }));
}

before(async () => {
  fake = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    res.setHeader('Content-Type', 'application/json');
    let body = ''; for await (const c of req) body += c;
    if (u.pathname === '/v1/messages') return fakeClaude(body, res);
    if (u.pathname === '/v1/connect/oauth2/token') {
      // Like Kroger: app tokens (client_credentials), and shopper tokens from a sign-in code or a refresh.
      const form = new URLSearchParams(body);
      tokenCalls.push(form.get('grant_type'));
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== 'good') { res.statusCode = 400; return res.end(JSON.stringify({ error: 'invalid_grant' })); }
        return res.end(JSON.stringify({ access_token: 'user-1', refresh_token: 'r1', expires_in: 1800 }));
      }
      if (form.get('grant_type') === 'refresh_token') return res.end(JSON.stringify({ access_token: 'user-2', refresh_token: 'r2', expires_in: 1800 }));
      return res.end(JSON.stringify({ access_token: 't', expires_in: 1800 }));
    }
    if (u.pathname === '/v1/cart/add') {
      cartCalls.push({ method: req.method, auth: req.headers.authorization, body: JSON.parse(body) });
      if (req.headers.authorization === 'Bearer user-revoked') { res.statusCode = 401; return res.end('{"error":"invalid_token"}'); }
      res.statusCode = 204; return res.end();
    }
    if (u.pathname === '/v1/locations') return res.end(JSON.stringify({ data: [{ locationId: '01400943', name: 'Kroger Simpsonville', address: { addressLine1: '100 Main St', city: 'Simpsonville' } }] }));
    if (u.pathname === '/v1/products' && u.searchParams.get('filter.locationId') === 'BADSTORE') {
      res.statusCode = 400;
      return res.end(JSON.stringify({ errors: { reason: 'Field filter.locationId is invalid' } }));
    }
    if (u.pathname === '/v1/products') {
      productCalls++;
      inflight++; maxInflight = Math.max(maxInflight, inflight);
      await new Promise(r => setTimeout(r, 15));
      inflight--;
      if (inflight >= 4 || firewall === 'always') return accessDenied(res);
      if (firewall === 'once') { firewall = 'normal'; return accessDenied(res); }
    }
    if (u.pathname === '/v1/products') {
      // Like the real search: results depend on the term, may include a cheaper wrong product,
      // and may list a product with no price at this store.
      const term = (u.searchParams.get('filter.term') || '').toLowerCase();
      const upc = d => '000' + String([...d].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 1e10, 7)).padStart(10, '0');
      const p = (description, size, price) => ({ description, upc: upc(description), productId: upc(description), items: [{ size, ...(price ? { price } : {}) }] });
      let data = [];
      if (term.includes('beef')) data = [p('Kroger® 80/20 Ground Beef Patties 4 ct', '1.2 lb', { regular: 5.99, promo: 4.49 }), p('Kroger® 80/20 Ground Beef', '1 lb', { regular: 5.49, promo: 4.99 })];
      else if (term.includes('chicken')) data = [p('Kroger® Boneless Skinless Chicken Breasts', '3 lb', { regular: 9.99, promo: 6.99 })];
      else if (term.includes('taco')) data = [p('Kroger® Original Crisp Taco Shells', '12 ct', { regular: 2.1, promo: 0 })];
      else if (term === 'kroger chili powder 2.5 oz') data = [p('Kroger® Chili Powder', '2.5 oz', null)];
      else if (term === 'chili powder') data = [p('Kroger® Chili Powder', '2.5 oz', { regular: 1.79, promo: 0 })];
      return res.end(JSON.stringify({ data }));
    }
    if (req.headers.host?.startsWith('localhost') && u.pathname.startsWith('/r/')) return fakeRecipeSite(u, res);
    if (u.pathname.startsWith('/recipes/')) return fakeSpoonacular(u, res);
    if (u.pathname.includes('search.php')) return res.end(JSON.stringify({ meals: [{ strMeal: 'Beef Tacos', strMealThumb: 'https://www.themealdb.com/images/tacos.jpg', strIngredient1: 'Ground beef', strMeasure1: '1 lb' }] }));
    res.statusCode = 404; res.end('{}');
  }).listen(FAKE_PORT);

  // Route the real API hosts to the fake server.
  const loader = `
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      const u = new URL(String(url));
      if (['api.anthropic.com','api.kroger.com','www.themealdb.com','recipes.example.com','api.spoonacular.com'].includes(u.hostname)) {
        return realFetch('http://localhost:${FAKE_PORT}' + u.pathname + u.search, opts);
      }
      return realFetch(url, opts);
    };`;
  await fs.mkdir('test/tmp', { recursive: true });
  await fs.writeFile('test/tmp/fake-fetch.mjs', loader);
  await fs.rm('data', { recursive: true, force: true });

  app = spawn(process.execPath, ['--import', './test/tmp/fake-fetch.mjs', 'server.js'], {
    env: { ...process.env, PORT: String(PORT), FAMILY_PASSCODE: 'pickles', HOUSEHOLDS: 'parents:parents-123, inlaws:inlaws-456, short:abc, dupe:pickles', ANTHROPIC_API_KEY: 'test', ANTHROPIC_MODEL: 'claude-sonnet-5-5', KROGER_CLIENT_ID: 'a', KROGER_CLIENT_SECRET: 'b', SPOONACULAR_API_KEY: 'test-key', KROGER_LOCATION_ID: '', KROGER_RETRY_WAIT_MS: '20', PHOTO_GAP_MS: '0', MAX_PLANS_PER_DAY: '500', KROGER_PAUSE_MS: '300', UPSTASH_REDIS_REST_URL: '', KV_REST_API_URL: '', VERCEL: '' },
    stdio: 'pipe',
  });
  await new Promise(r => app.stdout.once('data', r));
});

after(async () => {
  app?.kill(); fake?.close();
  await fs.rm('test/tmp', { recursive: true, force: true });
  await fs.rm('data', { recursive: true, force: true });
});

const call = (path, opts = {}, codeHeader = 'pickles') =>
  fetch(`http://localhost:${PORT}${path}`, { ...opts, headers: { 'Content-Type': 'application/json', 'x-family-code': codeHeader } });
const build = meals => call('/api/plan', { method: 'POST', body: JSON.stringify({ meals: Array.isArray(meals) ? meals : [meals], servings: 6 }) });
const getData = async () => (await call('/api/data')).json();

test('wrong passcode is refused', async () => {
  const r = await call('/api/data', {}, 'nope');
  assert.equal(r.status, 401);
});

test('favorites and pantry save and load', async () => {
  let r = await call('/api/data', { method: 'POST', body: JSON.stringify({ favorites: ['Tacos', 'Chili'], pantry: ['Salt'] }) });
  assert.equal(r.status, 200);
  r = await call('/api/data');
  const d = await r.json();
  assert.deepEqual(d.favorites, ['Tacos', 'Chili']);
  assert.deepEqual(d.pantry, ['Salt']);
});

test('finds Kroger stores and saves the chosen one', async () => {
  let r = await call('/api/kroger-stores?zip=40067');
  const { stores } = await r.json();
  assert.equal(stores[0].id, '01400943');
  r = await call('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: stores[0] }) });
  assert.equal(r.status, 200);
  const d = await (await call('/api/data')).json();
  assert.equal(d.krogerStore.name, 'Kroger Simpsonville');
  assert.equal(d.krogerConfigured, true);
});

test('Claude request uses structured outputs, not forced tool use', async () => {
  const before = claudeCalls.length;
  const r = await build('Tacos');
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  const req = claudeCalls.at(-1);
  assert.equal(claudeCalls.length, before + 1, 'exactly one Claude call');
  assert.equal(req.model, 'claude-sonnet-5-5');
  assert.equal(req.tool_choice, undefined);
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.equal(req.output_config.effort, 'low');
  assert.ok(req.max_tokens >= 16000);
  assert.equal(req.thinking, undefined);
  assert.deepEqual(strictEverywhere(LIST_SCHEMA), []);
});

test('a full week of seven dinners builds without running out of room', async () => {
  const r = await build(['Hamburgers', 'Spegetti and meatballs', 'Tacos', 'Chicken and dumplings', 'Chili, beef', 'Chicken noodle soup', 'Pancakes']);
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.ok(d.items.length > 0);
});

test('builds a list with live Kroger sale prices', async () => {
  const r = await build('Tacos');
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.items.length, 3, 'Sea salt is left off as a pantry staple');
  const beef = d.items[0];
  assert.equal(beef.live.product, 'Kroger® 80/20 Ground Beef', 'not the cheaper patties');
  assert.equal(beef.live.onSale, true);
  assert.equal(beef.prices.Kroger, 9.98); // 2 packs at the $4.99 sale price
  const chili = d.items.find(it => it.name === 'Chili powder');
  assert.equal(chili.live?.price, 1.79, 'found on the second, simpler search');
  assert.equal(d.items[1].prices["Sam's Club"], null);
  assert.equal(d.liveKroger, true);
  assert.equal(d.krogerStore.name, 'Kroger Simpsonville');
  assert.equal(d.recipes[0].title, 'Beef Tacos');
  const saved = await (await call('/api/data')).json();
  assert.equal(saved.latest.items.length, 3);
});

test('explains why Kroger prices are not live', async () => {
  await call('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: { id: 'BADSTORE', name: 'Broken store' } }) });
  let d = await (await build('Tacos')).json();
  assert.equal(d.items.some(it => it.live), false);
  assert.match(d.krogerStatus, /didn't load: Kroger product search failed \(400\)/);

  await call('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: null }) });
  d = await (await build('Tacos')).json();
  assert.match(d.krogerStatus, /pick your store/);

  await call('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: { id: '01400943', name: 'Kroger Simpsonville' } }) });
  d = await (await build('Tacos')).json();
  assert.equal(d.krogerStatus, null);
  assert.ok(d.items.every(it => it.live));
});

test('other stores are anchored to the live Kroger price', async () => {
  const d = await (await build('Tacos')).json();
  const beef = d.items[0];
  // Claude guessed $12 at Kroger; the live price is $9.98, so Walmart's $10.50 guess scales the same way.
  assert.equal(beef.prices.Kroger, 9.98);
  assert.equal(beef.prices.Walmart, Math.round(10.5 * (9.98 / 12) * 100) / 100);
  assert.equal(beef.anchored, 0.83);
});

test('anchorToKroger limits extreme adjustments and skips items without a live price', () => {
  const it = { live: { price: 1 }, prices: { Kroger: 30, Walmart: 10, "Sam's Club": null, Publix: 12 } };
  anchorToKroger(it, 10); // live is 3x the estimate: capped at 1.6x
  assert.deepEqual([it.prices.Walmart, it.prices["Sam's Club"], it.prices.Publix], [16, null, 19.2]);
  const est = { live: null, prices: { Kroger: 5, Walmart: 4 } };
  anchorToKroger(est, 10);
  assert.equal(est.prices.Walmart, 4);
});

test('meals arrive as a list, keep commas inside a meal, and drop blanks and repeats', () => {
  assert.deepEqual(parseMeals(['Chicken, rice and beans', ' ', 'Tacos', 'tacos']), ['Chicken, rice and beans', 'Tacos']);
  assert.deepEqual(parseMeals('Tacos, chili'), ['Tacos', 'chili']);
});

test('the week plan and the shopping checklist are saved and shared', async () => {
  const week = { days: { Mon: 'Tacos', Wed: 'Beef chili', Fri: '' }, servings: 6 };
  await call('/api/data', { method: 'POST', body: JSON.stringify({ week }) });
  let d = await getData();
  assert.equal(d.week.days.Mon, 'Tacos');
  assert.equal(d.week.days.Tue, '');
  assert.equal(d.week.servings, 6);
  await call('/api/data', { method: 'POST', body: JSON.stringify({ shop: { built: 'x', checked: ['Taco shells'], skip: [] } }) });
  d = await getData();
  assert.deepEqual(d.shop.checked, ['Taco shells']);
  await build(['Tacos', 'Beef chili']);
  d = await getData();
  assert.deepEqual(d.shop.checked, [], 'a new list starts a fresh checklist');
  assert.deepEqual(d.latest.meals, ['Tacos', 'Beef chili']);
});

test('meals from deals use real Kroger sale items and are saved for the day', async () => {
  const before = claudeCalls.length;
  let r = await call('/api/deals', { method: 'POST', body: '{}' });
  let d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.ok(d.sales.some(s => s.product === 'Kroger® Boneless Skinless Chicken Breasts' && s.price === 6.99));
  assert.ok(d.sales.every(s => s.price < s.regular), 'only items actually on sale');
  assert.deepEqual(d.meals.map(m => m.name), ['Chicken fajitas'], 'meals that use no real sale item are dropped');
  assert.deepEqual(d.meals[0].saleItems, ['Kroger® Boneless Skinless Chicken Breasts'], 'item numbers map back to the real names, once each');
  const dealPrompt = claudeCalls.at(-1).messages[0].content;
  assert.match(dealPrompt, /^\[1\] /m, 'sale items are numbered');
  assert.equal(d.meals[0].saving, 3, 'saving comes from Kroger\'s own sale and regular prices');
  assert.match(d.meals[0].image, /^https:\/\//, 'each meal gets a photo when one is found');
  assert.equal(claudeCalls.length, before + 1);
  d = await (await call('/api/deals', { method: 'POST', body: '{}' })).json();
  assert.equal(d.cached, true);
  assert.equal(claudeCalls.length, before + 1, 'second visit the same day reuses the result');
  d = await (await call('/api/deals', { method: 'POST', body: JSON.stringify({ refresh: true }) })).json();
  assert.equal(d.cached, undefined);
  assert.equal(claudeCalls.length, before + 2, '"Check again" asks fresh');
});

test('meals from deals explain what is missing', async () => {
  await call('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: null }) });
  const r = await call('/api/deals', { method: 'POST', body: '{}' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Pick your Kroger store/);
  await call('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: { id: '01400943', name: 'Kroger Simpsonville' } }) });
});

test('retries once when Claude is overloaded', async () => {
  const before = claudeCalls.length;
  const r = await build('Overloaded tacos');
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(claudeCalls.length, before + 2, 'one failed call, one retry');
});

test('a too-long list explains itself and is not retried', async () => {
  const before = claudeCalls.length;
  const r = await build('Toolong feast');
  const d = await r.json();
  assert.equal(r.status, 500);
  assert.match(d.error, /fewer days/);
  assert.equal(claudeCalls.length, before + 1);
});

test('home page is served', async () => {
  const r = await fetch(`http://localhost:${PORT}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Meal Saver/);
});

test('parsePlan tolerates extra text around the JSON', () => {
  const p = parsePlan('Here you go:\n' + JSON.stringify(goodList) + '\nEnjoy!');
  assert.equal(p.items.length, 4);
  assert.equal(p.items[0].quantity, 2);
});

test('default pantry is used before the family edits it', async () => {
  // Simulate a family that has never touched the pantry list: no saved pantry at all.
  const file = 'data/store.json';
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  delete saved.pantry;
  await fs.writeFile(file, JSON.stringify(saved));
  assert.deepEqual((await (await call('/api/data')).json()).pantry, ['Salt', 'Black pepper', 'Cooking oil']);
  const d = await (await build('Tacos')).json();
  assert.ok(!d.items.some(it => /salt/i.test(it.name)), 'Sea salt left off by the default pantry');
  assert.match(claudeCalls.at(-1).messages[0].content, /Leave out these pantry staples entirely: Salt, Black pepper, Cooking oil/);
});

test('chooseProduct prefers the plain item over a cheaper different product', () => {
  const p = (description, regular, promo = 0) => ({ description, items: [{ size: '', price: { regular, promo } }] });
  const tomatoes = chooseProduct('Canned diced tomatoes', [p('Kroger® Diced Tomatoes with Green Chilies Original', 0.99), p('Kroger® Diced Tomatoes', 1.09)]);
  assert.equal(tomatoes.product, 'Kroger® Diced Tomatoes');
  const beans = chooseProduct('Canned kidney beans', [p('Kroger® Dark Red Kidney Beans', 0.95), p('Kroger® Light Red Kidney Beans', 0.89)]);
  assert.equal(beans.price, 0.89, 'equally good matches: cheaper wins');
  assert.equal(chooseProduct('Ground cumin', [p('Kroger® Paprika', 2.0)]), null, 'no word in common: no match');
  assert.equal(chooseProduct('Ground cumin', [{ description: 'Kroger® Ground Cumin', items: [{ size: '1.5 oz' }] }]), null, 'no price: no match');
});

// ---------------------------------------------------------------- check links, savings check, coupons
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const FMS = (() => { const ctx = {}; vm.runInNewContext(readFileSync(new URL('../public/links.js', import.meta.url), 'utf8'), ctx); return ctx.FMS; })();
const STORE_LIST = ['Kroger', 'Walmart', "Sam's Club", 'Publix'];
const priceIn = (it, s) => it.prices[s] ?? null;

test('check links open each store search with a clean item name', () => {
  const it = { name: 'Ground beef (80/20)', krogerSearch: '80/20 ground beef 1 lb' };
  assert.equal(FMS.searchUrl('Kroger', it), 'https://www.kroger.com/search?query=80%2F20%20ground%20beef%201%20lb');
  assert.equal(FMS.searchUrl('Walmart', it), 'https://www.walmart.com/search?q=Ground%20beef');
  assert.equal(FMS.searchUrl("Sam's Club", it), 'https://www.samsclub.com/s/Ground%20beef');
  assert.equal(FMS.searchUrl('Publix', it), 'https://www.publix.com/search?searchTerm=Ground%20beef');
  assert.equal(FMS.searchUrl('Aldi', it), null);
  for (const x of FMS.SAVINGS) assert.match(x.url, /^https:\/\/www\.(kroger|publix|samsclub)\.com\//);
  assert.equal(FMS.couponUrl('Flipp', it), 'https://flipp.com/en-us/search/Ground%20beef');
  assert.equal(FMS.couponUrl('Southern Savers', it), 'https://www.southernsavers.com/?s=Ground%20beef');
  assert.equal(FMS.couponUrl('Ibotta', it), null);
  assert.deepEqual([...FMS.APPS.map(a => a.label)], ['Flipp weekly ads', 'Ibotta cash back', 'Fetch receipts', 'Southern Savers']);
});

test('other stores only show up as a hint when they are clearly cheaper than Kroger', () => {
  const it = (k, w, sc, p) => ({ name: 'x', prices: { Kroger: k, Walmart: w, "Sam's Club": sc, Publix: p } });
  // Walmart $8 vs Kroger $10: 20% and $2 less, worth a hint
  assert.deepEqual({ ...FMS.cheaperElsewhere(it(10, 8, null, 12), STORE_LIST, priceIn) }, { store: 'Walmart', price: 8, gap: 2 });
  // 50 cents less isn't worth a trip
  assert.equal(FMS.cheaperElsewhere(it(3, 2.5, null, 3.2), STORE_LIST, priceIn), null);
  // $1 less on a $20 item is only 5%
  assert.equal(FMS.cheaperElsewhere(it(20, 19, null, null), STORE_LIST, priceIn), null);
  // Kroger doesn't carry it
  assert.equal(FMS.cheaperElsewhere(it(null, 4, 3.5, null), STORE_LIST, priceIn).store, "Sam's Club");
  assert.equal(FMS.cheaperElsewhere(it(null, 4, 3.5, null), STORE_LIST, priceIn).gap, null);
  const items = [{ ...it(12, 9, 8, 13), name: 'Beef' }, { ...it(1, 0.8, null, 1.1), name: 'Salt' }, { ...it(5, 3.9, null, 6), name: 'Cheese' }, { ...it(null, 4, null, null), name: 'Odd' }];
  assert.deepEqual([...FMS.worthComparing(items, STORE_LIST, priceIn).map(x => x.item.name)], ['Beef', 'Cheese']);
  assert.deepEqual([...FMS.couponTargets(items, STORE_LIST, priceIn, 2).map(x => x.name)], ['Beef', 'Odd']);
});

test('the weekly budget setting is saved and checked', async () => {
  let d = await (await call('/api/data')).json();
  assert.deepEqual(d.settings, { weeklyBudget: 230 });
  await call('/api/data', { method: 'POST', body: JSON.stringify({ settings: { weeklyBudget: '250.4' } }) });
  d = await (await call('/api/data')).json();
  assert.equal(d.settings.weeklyBudget, 250);
  await call('/api/data', { method: 'POST', body: JSON.stringify({ settings: { weeklyBudget: -5 } }) });
  d = await (await call('/api/data')).json();
  assert.equal(d.settings.weeklyBudget, 230, 'a bad amount falls back to the default');
});

test('home page loads the links script and the new cards', async () => {
  const html = await (await call('/')).text();
  assert.match(html, /<script src="\/links\.js"><\/script>\s*<script src="\/app\.js">/);
  for (const id of ['results', 'view-settings', 'budgetIn', 'beforeCard', 'shopGroups', 'haveCard', 'wake', 'couponLinks', 'appLinks']) assert.match(html, new RegExp(`id="${id}"`));
  for (const gone of ['savingsCard', 'stores', 'planPick', 'listCard']) assert.doesNotMatch(html, new RegExp(`id="${gone}"`));
  const js = await call('/links.js');
  assert.equal(js.status, 200);
});

// ---------------------------------------------------------------- Kroger firewall
const useStore = id => call('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: { id, name: 'Kroger ' + id } }) });

test('Kroger searches go out a few at a time, never in a burst', () => {
  assert.ok(maxInflight >= 1, 'some searches ran');
  assert.ok(maxInflight <= 3, `at most 3 at once, saw ${maxInflight}`);
});

test('a Kroger block is retried once after a pause', async () => {
  await useStore('STORE2'); // new store, so nothing is cached yet
  firewall = 'once';
  const d = await (await build('Tacos')).json();
  assert.ok(d.items.filter(it => it.live).length >= 2, JSON.stringify(d.krogerStatus));
  assert.equal(d.krogerStatus, null);
});

test('when Kroger keeps blocking, the list still builds with estimates and a plain message', async () => {
  await useStore('STORE3');
  firewall = 'always';
  const before = productCalls;
  const r = await build('Tacos');
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.items.filter(it => it.live).length, 0);
  assert.match(d.krogerStatus, /briefly limiting requests/);
  assert.doesNotMatch(d.krogerStatus, /<HTML>|Access Denied/);
  assert.ok(productCalls - before <= 6, `stops asking once blocked, made ${productCalls - before} calls`);
  firewall = 'normal';
  await new Promise(r => setTimeout(r, 350)); // pause ends
  await useStore('01400943');
});

test('searches are remembered for the day', async () => {
  await build('Tacos'); // warm
  const before = productCalls;
  const d = await (await build('Tacos')).json();
  assert.ok(d.items.some(it => it.live));
  assert.equal(productCalls, before, 'second build reuses the day\'s Kroger results');
});

// ---------------------------------------------------------------- recipes
import { recipeFromHtml, servingsFrom, ingredientsFromText, checkUrl } from '../lib/recipeImport.js';
const recipesApi = (path, opts) => call('/api/recipes' + path, opts);
const importLink = url => recipesApi('', { method: 'POST', body: JSON.stringify({ url }) });

test('reads a recipe card from page data, including @graph, entities and yields', () => {
  const r = recipeFromHtml(chiliPage, 'https://www.bigfamily.example/chili/');
  assert.equal(r.title, 'Big Batch Beef & Bean Chili');
  assert.equal(r.servings, 12);
  assert.equal(r.ingredients.length, 5);
  assert.equal(r.ingredients[3], '2 – 3 tbsp chili powder');
  assert.equal(r.ingredients[4], '1 tsp salt');
  assert.equal(r.source, 'bigfamily.example');
  const typed = recipeFromHtml('<script type="application/ld+json">{"@type":["Recipe","NewsArticle"],"name":"Soup","recipeYield":"Serves 6 to 8","recipeIngredient":["1 qt broth"]}</script>', 'https://x.example/soup');
  assert.equal(typed.servings, 6);
  assert.equal(recipeFromHtml('<p>no recipe</p>', 'https://x.example/'), null);
  assert.equal(servingsFrom('about a dozen'), null);
  assert.deepEqual([...ingredientsFromText('- 2 lb beef\n• 1 onion\n\n1. 1 cup rice\n1.5 cups milk')], ['2 lb beef', '1 onion', '1 cup rice', '1.5 cups milk']);
});

test('only public web links can be imported', async () => {
  for (const bad of ['http://localhost:3000/', 'http://127.0.0.1/x', 'http://192.168.1.5/', 'file:///etc/passwd', 'http://printer.local/', 'not a link']) {
    await assert.rejects(checkUrl(bad), /public recipe websites|web link|http or https/, bad);
  }
});

test('imports a recipe from a link into the recipe box', async () => {
  const r = await importLink('https://recipes.example.com/r/chili');
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.recipe.title, 'Big Batch Beef & Bean Chili');
  assert.equal(d.recipe.servings, 12);
  assert.match(d.recipe.id, /^[a-z0-9]{10}$/);
  assert.equal(d.box[0].id, d.recipe.id);
  // A moved link is followed, and the same recipe isn't saved twice.
  const again = await (await importLink('https://recipes.example.com/r/old-link')).json();
  assert.equal(again.recipe.title, 'Big Batch Beef & Bean Chili');
  assert.equal(again.box.filter(x => x.title === 'Big Batch Beef & Bean Chili').length, 1);
});

test('import explains pages it cannot read', async () => {
  let r = await importLink('https://recipes.example.com/r/just-a-post');
  assert.equal(r.status, 422);
  assert.match((await r.json()).error, /Couldn't find a recipe.*type or paste/);
  r = await importLink('https://recipes.example.com/r/blocked');
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /didn't let the app read/);
  r = await importLink('https://recipes.example.com/r/sneaky');
  assert.equal(r.status, 400, 'a redirect to a private address is refused');
});

test('saves a typed-in recipe and a search result, and removes one', async () => {
  let r = await recipesApi('', { method: 'POST', body: JSON.stringify({ recipe: { title: 'Grandma casserole', servings: '8', ingredients: '- 2 lb chicken\n- 1 can cream of chicken soup\n- 1 bag egg noodles' } }) });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.deepEqual(d.recipe.ingredients, ['2 lb chicken', '1 can cream of chicken soup', '1 bag egg noodles']);
  assert.equal(d.recipe.servings, 8);
  r = await recipesApi('', { method: 'POST', body: JSON.stringify({ recipe: { title: 'Empty', ingredients: '' } }) });
  assert.equal(r.status, 400);
  const found = await (await recipesApi('?q=tacos')).json();
  assert.ok(found.results.length >= 1);
  assert.equal(found.results[0].title, 'Beef Tacos');
  const saved = await (await recipesApi('', { method: 'POST', body: JSON.stringify({ recipe: found.results[0] }) })).json();
  assert.ok(saved.box.some(x => x.title === 'Beef Tacos'));
  const after = await (await recipesApi('?id=' + d.recipe.id, { method: 'DELETE' })).json();
  assert.ok(!after.box.some(x => x.id === d.recipe.id));
  const data = await (await call('/api/data')).json();
  assert.ok(data.recipes.some(x => x.title === 'Beef Tacos'), 'recipes come with the app data');
});

test('a day linked to a saved recipe uses its exact ingredients', async () => {
  const { box } = await (await recipesApi('')).json();
  const chili = box.find(x => x.title === 'Big Batch Beef & Bean Chili');
  // The link is kept with the week, and dropped for an empty day.
  await call('/api/data', { method: 'POST', body: JSON.stringify({ week: { days: { Mon: 'Chili night', Tue: '' }, recipes: { Mon: chili.id, Tue: chili.id }, servings: 6 } }) });
  const wk = (await (await call('/api/data')).json()).week;
  assert.deepEqual(wk.recipes, { Mon: chili.id });
  const before = claudeCalls.length;
  const r = await build([{ name: 'Chili night', recipeId: chili.id }, 'Tacos']);
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  const prompt = claudeCalls.slice(before).find(c => c.messages[0].content.includes('Chili night')).messages[0].content;
  assert.match(prompt, /family's chosen recipe "Big Batch Beef & Bean Chili" \(recipes\.example\.com, serves 12\)/);
  assert.match(prompt, /3 lb ground beef/);
  assert.match(prompt, /Meal "Tacos": possible reference recipe/);
  assert.equal(d.recipes[0].chosen, true);
  assert.equal(d.recipes[1].chosen, false);
});

// ---------------------------------------------------------------- Spoonacular
import { spoonIngredients } from '../lib/recipes.js';

test('Spoonacular ingredients are read from used/missed lists or full details', () => {
  assert.deepEqual([...spoonIngredients({ extendedIngredients: [{ original: '1 onion' }] })], ['1 onion']);
  assert.deepEqual([...spoonIngredients({ usedIngredients: [{ original: '2 eggs' }], missedIngredients: [{ amount: 1, unit: 'cup', name: 'milk' }, { original: '2 eggs' }] })], ['2 eggs', '1 cup milk']);
  assert.deepEqual([...spoonIngredients({})], []);
});

test('recipe search returns every Spoonacular result with its ingredients', async () => {
  const d = await (await recipesApi('?q=' + encodeURIComponent('chicken casserole'))).json();
  assert.equal(d.source, 'Spoonacular');
  assert.equal(d.note, null);
  assert.deepEqual(d.results.map(r => r.title), ['Chicken Broccoli Casserole', 'Tater Tot Casserole', 'Mac and Cheese Casserole']);
  assert.equal(d.results[1].ingredients.length, 3, 'used and missed ingredients both kept');
  assert.deepEqual(d.results[2].ingredients, ['1 lb elbow macaroni', '4 cups shredded cheddar'], 'filled in from full recipe details');
  assert.equal(d.results[0].servings, 8);
  assert.equal(d.results[0].source, 'Family Table');
  assert.ok(spoonCalls.some(c => c.startsWith('/recipes/informationBulk?ids=3')));
});

test('when Spoonacular is out of daily points, search says so and uses the free database', async () => {
  const d = await (await recipesApi('?q=limit')).json();
  assert.equal(d.source, 'TheMealDB');
  assert.match(d.note, /free daily limit is used up.*free recipe database instead/);
});

// ---------------------------------------------------------------- polish round
import { forFamily } from '../lib/errors.js';

test('errors are worded for the family, with details kept separately', () => {
  const busy = forFamily(new Error('Claude request failed (529): {"type":"overloaded_error"}'), 'building the list');
  assert.equal(busy.error, 'Claude is busy right now. Please try again in a minute.');
  assert.match(busy.detail, /529/);
  const odd = forFamily(new TypeError('Cannot read properties of undefined'), 'building the list');
  assert.equal(odd.error, 'Something went wrong with building the list. Please try again.');
  assert.match(odd.detail, /Cannot read properties/);
  const nice = Object.assign(new Error('That was too many meals to write up at once.'), { friendly: true });
  assert.deepEqual(forFamily(nice), { error: 'That was too many meals to write up at once.', detail: null });
  assert.match(forFamily(new Error('The server has no ANTHROPIC_API_KEY set yet.')).error, /ANTHROPIC_API_KEY/);
});

test('a failed list build shows a plain message, not code locations', async () => {
  const r = await build('Toolong');
  const d = await r.json();
  assert.doesNotMatch(d.error, /\[(lib|api)\//);
});

test('last week is kept when a new week starts', async () => {
  await call('/api/data', { method: 'POST', body: JSON.stringify({ lastWeek: { days: { Mon: 'Tacos', Fri: 'Pizza' }, recipes: {}, servings: 6 }, week: { days: {}, servings: 6 } }) });
  const d = await (await call('/api/data')).json();
  assert.equal(d.lastWeek.days.Mon, 'Tacos');
  assert.equal(d.lastWeek.days.Fri, 'Pizza');
  assert.equal(d.week.days.Mon, '');
});

test('the app can receive a shared recipe link', async () => {
  const m = await (await call('/manifest.webmanifest')).json();
  assert.deepEqual(m.share_target, { action: '/', method: 'GET', params: { title: 'title', text: 'text', url: 'url' } });
});

test('recipes for a deal meal search around its sale ingredient, then by name alone', async () => {
  let n = spoonCalls.length;
  let d = await (await recipesApi('?n=3&q=' + encodeURIComponent('chicken casserole') + '&with=' + encodeURIComponent('chicken breast'))).json();
  assert.equal(d.source, 'Spoonacular');
  let call = spoonCalls.slice(n).find(c => c.startsWith('/recipes/complexSearch'));
  assert.match(call, /includeIngredients=chicken\+breast/);
  assert.match(call, /number=3/);
  n = spoonCalls.length;
  d = await (await recipesApi('?n=3&q=' + encodeURIComponent('chicken casserole') + '&with=unicorn')).json();
  assert.ok(d.results.length > 0, 'falls back to the meal name when nothing uses that ingredient');
  const calls = spoonCalls.slice(n).filter(c => c.startsWith('/recipes/complexSearch'));
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1], /includeIngredients/);
});

test('meal ideas found on a refresh are saved for the day', async () => {
  const { suggestMealsFromSales } = await import('../lib/claude.js');
  assert.equal(typeof suggestMealsFromSales, 'function');
  // Uses the real deals endpoint: a refresh that finds meals is saved; an empty one would not be.
  const d = await (await call('/api/deals', { method: 'POST', body: JSON.stringify({ refresh: true }) })).json();
  assert.ok(d.meals.length >= 1);
  const again = await (await call('/api/deals', { method: 'POST', body: '{}' })).json();
  assert.equal(again.cached, true);
});

test('store choices for items are saved with the checklist', async () => {
  await call('/api/data', { method: 'POST', body: JSON.stringify({ shop: { built: 'x', checked: [], skip: [], stores: { 'Shredded cheddar': "Sam's Club", 'Milk': 'Kroger', 'Eggs': 'Aldi', 'Rice': 'Walmart' } } }) });
  const d = await (await call('/api/data')).json();
  assert.deepEqual(d.shop.stores, { 'Shredded cheddar': "Sam's Club", Rice: 'Walmart' }, 'Kroger is the default, unknown stores are dropped');
});

// ---------------------------------------------------------------- weekly staples
test('weekly staples are saved, cleaned and added to every list', async () => {
  await call('/api/data', { method: 'POST', body: JSON.stringify({ staples: [{ name: 'Milk', amount: '2 gallons' }, { name: 'milk', amount: 'dupe' }, { name: '  ' }, { name: 'Bread' }] }) });
  const d = await (await call('/api/data')).json();
  assert.deepEqual(d.staples, [{ name: 'Milk', amount: '2 gallons', kroger: false }, { name: 'Bread', amount: '', kroger: false }]);
  let before = claudeCalls.length;
  let r = await build('Tacos');
  assert.equal(r.status, 200);
  const prompt = claudeCalls.slice(before).at(-1).messages[0].content;
  assert.match(prompt, /Weekly staples the family buys every week/);
  assert.match(prompt, /- Milk \(2 gallons a week\)/);
  assert.match(prompt, /- Bread \(enough for 6 people for a week\)/);
  assert.match(prompt, /use "Weekly staples" in meals/);
  // A list of just staples, with no dinners, still builds.
  before = claudeCalls.length;
  r = await call('/api/plan', { method: 'POST', body: JSON.stringify({ meals: [], servings: 6 }) });
  assert.equal(r.status, 200);
  assert.match(claudeCalls.at(-1).messages[0].content, /No dinners this week\./);
  // Turned off for one list: left out, and with no dinners there's nothing to build.
  before = claudeCalls.length;
  r = await call('/api/plan', { method: 'POST', body: JSON.stringify({ meals: ['Tacos'], servings: 6, staples: false }) });
  assert.doesNotMatch(claudeCalls.at(-1).messages[0].content, /Weekly staples the family buys/);
  r = await call('/api/plan', { method: 'POST', body: JSON.stringify({ meals: [], servings: 6, staples: false }) });
  assert.equal(r.status, 400);
  await call('/api/data', { method: 'POST', body: JSON.stringify({ staples: [] }) });
});

test('the week keeps its start date, and the list says which week it is for', async () => {
  await call('/api/data', { method: 'POST', body: JSON.stringify({ week: { days: { Mon: 'Tacos' }, start: '2026-11-30', servings: 6 } }) });
  let d = await (await call('/api/data')).json();
  assert.equal(d.week.start, '2026-11-30');
  await call('/api/data', { method: 'POST', body: JSON.stringify({ week: { days: { Mon: 'Tacos' }, start: 'next tuesday', servings: 6 } }) });
  d = await (await call('/api/data')).json();
  assert.equal(d.week.start, null, 'a bad date is dropped');
  const r = await call('/api/plan', { method: 'POST', body: JSON.stringify({ meals: ['Tacos'], servings: 6, weekStart: '2026-11-30' }) });
  assert.equal((await r.json()).weekStart, '2026-11-30');
});

test('the daily limit explains itself and says when it starts over', async () => {
  const file = 'data/store.json';
  const all = JSON.parse(await fs.readFile(file, 'utf8'));
  const key = `count:${new Date().toISOString().slice(0, 10)}`;
  const was = all[key];
  all[key] = 10_000;
  await fs.writeFile(file, JSON.stringify(all));
  const r = await build('Tacos');
  const d = await r.json();
  assert.equal(r.status, 429);
  assert.match(d.error, /today's limit of 500 lists/);
  assert.ok(new Date(d.resetsAt) > new Date(), 'resets in the future');
  assert.equal(new Date(d.resetsAt).getUTCHours(), 0, 'at midnight UTC');
  const after = JSON.parse(await fs.readFile(file, 'utf8'));
  after[key] = was ?? 0;
  await fs.writeFile(file, JSON.stringify(after));
});

test('weekly staples can be looked up at Kroger and kept as the exact product', async () => {
  const r = await call('/api/kroger-search?q=' + encodeURIComponent('ground beef'));
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.deepEqual(d.products.map(p => p.product), ['Kroger® 80/20 Ground Beef Patties 4 ct', 'Kroger® 80/20 Ground Beef']);
  assert.deepEqual(d.products[1], { product: 'Kroger® 80/20 Ground Beef', size: '1 lb', price: 4.99, regular: 5.49, onSale: true });
  assert.equal((await call('/api/kroger-search?q=')).status, 400);
  await call('/api/data', { method: 'POST', body: JSON.stringify({ staples: [{ name: 'Kroger® 80/20 Ground Beef', amount: '2 × 1 lb', kroger: true }, { name: 'Bread', kroger: 'yes' }] }) });
  const data = await (await call('/api/data')).json();
  assert.deepEqual(data.staples, [{ name: 'Kroger® 80/20 Ground Beef', amount: '2 × 1 lb', kroger: true }, { name: 'Bread', amount: '', kroger: false }]);
  const before = claudeCalls.length;
  await build('Tacos');
  const prompt = claudeCalls.slice(before).at(-1).messages[0].content;
  assert.match(prompt, /- Kroger® 80\/20 Ground Beef \(2 × 1 lb a week\): the family's chosen Kroger product/);
  assert.doesNotMatch(prompt, /- Bread[^\n]*chosen Kroger product/);
  await call('/api/data', { method: 'POST', body: JSON.stringify({ staples: [] }) });
});

// ---------------------------------------------------------------- Kroger cart
const kcart = (opts = {}) => call('/api/kroger-cart', opts);
const raw = (path) => fetch(`http://localhost:${PORT}${path}`, { redirect: 'manual' });
async function startKrogerSignIn() {
  const d = await (await kcart({ method: 'POST', body: JSON.stringify({ connect: true }) })).json();
  return new URL(d.url);
}

test('connecting a Kroger account goes through Kroger sign-in and checks the state', async () => {
  assert.equal((await (await kcart()).json()).connected, false);
  const u = await startKrogerSignIn();
  assert.equal(u.pathname, '/v1/connect/oauth2/authorize');
  assert.equal(u.searchParams.get('scope'), 'cart.basic:write');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('redirect_uri'), `http://localhost:${PORT}/api/kroger-cart`);
  const state = u.searchParams.get('state');
  assert.match(state, /^[a-f0-9]{32}$/);
  // A made-up state is refused.
  let r = await raw('/api/kroger-cart?code=good&state=' + 'f'.repeat(32));
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/?kroger=expired');
  // Declined on Kroger's page.
  const u2 = await startKrogerSignIn();
  r = await raw('/api/kroger-cart?error=access_denied&state=' + u2.searchParams.get('state'));
  assert.equal(r.headers.get('location'), '/?kroger=declined');
  // The real one connects, once.
  r = await raw(`/api/kroger-cart?code=good&state=${state}`);
  assert.equal(r.headers.get('location'), '/?kroger=connected');
  assert.equal((await (await kcart()).json()).connected, true);
  r = await raw(`/api/kroger-cart?code=good&state=${state}`);
  assert.equal(r.headers.get('location'), '/?kroger=expired', 'a state works only once');
  // The shopper's tokens never come back to the phone.
  assert.doesNotMatch(JSON.stringify(await (await kcart()).json()), /user-1|r1/);
});

test('the Kroger part of the list goes to the Kroger cart with exact products and quantities', async () => {
  const d = await (await build('Tacos')).json();
  const beef = d.items.find(it => it.live?.product === 'Kroger® 80/20 Ground Beef');
  assert.match(beef.live.upc, /^\d{13}$/, 'matched products carry their UPC');
  const before = cartCalls.length;
  let r = await kcart({ method: 'POST', body: JSON.stringify({ modality: 'PICKUP', items: [{ upc: beef.live.upc, quantity: 2 }, { upc: 'nope', quantity: 1 }] }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).added, 1);
  const sent = cartCalls.slice(before)[0];
  assert.equal(sent.method, 'PUT');
  assert.equal(sent.auth, 'Bearer user-1');
  assert.deepEqual(sent.body, { items: [{ upc: beef.live.upc, quantity: 2, modality: 'PICKUP' }] });
  r = await kcart({ method: 'POST', body: JSON.stringify({ items: [] }) });
  assert.equal(r.status, 400);
});

test('an expired Kroger token is refreshed, and a revoked one asks to connect again', async () => {
  const file = 'data/store.json';
  let all = JSON.parse(await fs.readFile(file, 'utf8'));
  all.krogerUser.expires = 0;
  await fs.writeFile(file, JSON.stringify(all));
  const before = cartCalls.length;
  let r = await kcart({ method: 'POST', body: JSON.stringify({ modality: 'DELIVERY', items: [{ upc: '0001111041700', quantity: 1 }] }) });
  assert.equal(r.status, 200);
  assert.ok(tokenCalls.includes('refresh_token'));
  assert.equal(cartCalls.at(-1).auth, 'Bearer user-2');
  assert.equal(cartCalls.at(-1).body.items[0].modality, 'DELIVERY');
  all = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(all.krogerUser.refresh, 'r2', 'the new refresh token is kept');
  all.krogerUser.access = 'user-revoked';
  await fs.writeFile(file, JSON.stringify(all));
  r = await kcart({ method: 'POST', body: JSON.stringify({ items: [{ upc: '0001111041700', quantity: 1 }] }) });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).needsConnect, true);
  assert.equal((await (await kcart()).json()).connected, false);
  assert.ok(cartCalls.length > before);
});

test('disconnecting the Kroger account', async () => {
  const u = await startKrogerSignIn();
  await raw(`/api/kroger-cart?code=good&state=${u.searchParams.get('state')}`);
  assert.equal((await (await kcart()).json()).connected, true);
  assert.equal((await (await kcart({ method: 'DELETE' })).json()).connected, false);
});

// ---------------------------------------------------------------- households
import { households } from '../lib/auth.js';
const asParents = (path, opts = {}) => call(path, opts, 'parents-123');
const asInlaws = (path, opts = {}) => call(path, opts, 'inlaws-456');

test('households come from FAMILY_PASSCODE and HOUSEHOLDS, skipping bad entries', () => {
  const saved = { f: process.env.FAMILY_PASSCODE, h: process.env.HOUSEHOLDS };
  process.env.FAMILY_PASSCODE = 'pickles';
  process.env.HOUSEHOLDS = 'Parents:parents-123, inlaws:inlaws-456, short:abc, dupe:pickles, main:sneaky-1, :nocode, parents:again-123';
  assert.deepEqual(households().map(h => h.id), ['main', 'parents', 'inlaws']);
  process.env.FAMILY_PASSCODE = saved.f ?? ''; process.env.HOUSEHOLDS = saved.h ?? '';
  if (!saved.f) delete process.env.FAMILY_PASSCODE;
  if (!saved.h) delete process.env.HOUSEHOLDS;
});

test('each household has its own data and can\'t see the others', async () => {
  await call('/api/data', { method: 'POST', body: JSON.stringify({ favorites: ['Our tacos'], staples: [{ name: 'Our milk' }] }) });
  const parents0 = await (await asParents('/api/data')).json();
  assert.deepEqual(parents0.favorites, [], 'a new household starts empty');
  assert.deepEqual(parents0.staples, []);
  assert.equal(parents0.krogerStore, null, 'and picks its own Kroger store (welcome setup)');
  await asParents('/api/data', { method: 'POST', body: JSON.stringify({ favorites: ['Pot roast'], week: { days: { Sun: 'Pot roast' }, servings: 2 } }) });
  await asInlaws('/api/data', { method: 'POST', body: JSON.stringify({ favorites: ['Lasagna'] }) });
  const [main, parents, inlaws] = await Promise.all([call('/api/data'), asParents('/api/data'), asInlaws('/api/data')].map(p => p.then(r => r.json())));
  assert.deepEqual(main.favorites, ['Our tacos']);
  assert.deepEqual(parents.favorites, ['Pot roast']);
  assert.equal(parents.week.servings, 2);
  assert.deepEqual(inlaws.favorites, ['Lasagna']);
  assert.notEqual(main.week.days.Sun, 'Pot roast', 'the parents\' week is not ours');
  // Recipe boxes are separate too.
  await asParents('/api/recipes', { method: 'POST', body: JSON.stringify({ recipe: { title: 'Grandma pot roast', ingredients: '3 lb chuck roast' } }) });
  assert.ok(!(await (await call('/api/recipes')).json()).box.some(r => r.title === 'Grandma pot roast'));
  assert.ok((await (await asParents('/api/recipes')).json()).box.some(r => r.title === 'Grandma pot roast'));
  // Bad or skipped passcodes don't open anything.
  for (const code of ['abc', 'nope', '']) assert.equal((await call('/api/data', {}, code)).status, 401, code);
  await call('/api/data', { method: 'POST', body: JSON.stringify({ favorites: [], staples: [] }) });
});

test('each household has its own daily limit', async () => {
  const file = 'data/store.json';
  const all = JSON.parse(await fs.readFile(file, 'utf8'));
  const key = `count:${new Date().toISOString().slice(0, 10)}`;
  const was = all[key];
  all[key] = 10_000;
  await fs.writeFile(file, JSON.stringify(all));
  assert.equal((await build('Tacos')).status, 429, 'ours is used up');
  await asParents('/api/data', { method: 'POST', body: JSON.stringify({ krogerStore: { id: '01400943', name: 'Kroger Simpsonville' } }) });
  const r = await asParents('/api/plan', { method: 'POST', body: JSON.stringify({ meals: ['Tacos'], servings: 2 }) });
  assert.equal(r.status, 200, 'the parents can still build');
  const after = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(after[`h:parents:${key}`], 1);
  after[key] = was ?? 0;
  await fs.writeFile(file, JSON.stringify(after));
});

test('a household connects its own Kroger account', async () => {
  const mainBefore = (await (await kcart()).json()).connected;
  const d = await (await asParents('/api/kroger-cart', { method: 'POST', body: JSON.stringify({ connect: true }) })).json();
  const state = new URL(d.url).searchParams.get('state');
  const r = await raw(`/api/kroger-cart?code=good&state=${state}`);
  assert.equal(r.headers.get('location'), '/?kroger=connected');
  assert.equal((await (await asParents('/api/kroger-cart')).json()).connected, true);
  assert.equal((await (await asInlaws('/api/kroger-cart')).json()).connected, false);
  assert.equal((await (await kcart()).json()).connected, mainBefore, 'ours is unchanged');
});
