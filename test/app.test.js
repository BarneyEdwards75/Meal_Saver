// Run with: npm test
// Starts the local server with a fake Claude, fake Kroger and fake recipe site,
// then checks the passcode, saved lists and a full list build.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { parsePlan } from '../lib/claude.js';

const PORT = 3999;
const FAKE_PORT = 3998;
let fake, app;

const claudeReply = JSON.stringify({
  items: [
    { name: 'Ground beef, 80/20', amount: '2 lb', quantity: 2, kroger_search: 'ground beef 1 lb', category: 'Meat', meals: ['Tacos'], prices: { Kroger: 12, Walmart: 10.5, "Sam's Club": 11, Publix: 14 } },
    { name: 'Taco shells', amount: '2 boxes', quantity: 2, kroger_search: 'taco shells', category: 'Pantry', meals: ['Tacos'], prices: { Kroger: 4, Walmart: 3.5, "Sam's Club": null, Publix: 5 } },
  ],
  tips: ['Try store-brand taco shells.'],
});

before(async () => {
  let garbledSent = false;
  fake = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/v1/messages') {
      let body = ''; for await (const c of req) body += c;
      // The first "Garbled" request gets a broken reply, like the real error; the retry gets a good one.
      if (body.includes('Garbled') && !garbledSent) {
        garbledSent = true;
        return res.end(JSON.stringify({ content: [{ type: 'text', text: '{"items":[{"name":"12" tortillas"}]}' }] }));
      }
      return res.end(JSON.stringify({ content: [{ type: 'tool_use', name: 'shopping_list', input: JSON.parse(claudeReply) }] }));
    }
    if (u.pathname === '/v1/connect/oauth2/token') return res.end(JSON.stringify({ access_token: 't', expires_in: 1800 }));
    if (u.pathname === '/v1/locations') return res.end(JSON.stringify({ data: [{ locationId: '01400943', name: 'Kroger Simpsonville', address: { addressLine1: '100 Main St', city: 'Simpsonville' } }] }));
    if (u.pathname === '/v1/products') return res.end(JSON.stringify({ data: [{ description: 'Kroger 80/20 Ground Beef', items: [{ size: '1 lb', price: { regular: 5.49, promo: 4.99 } }] }] }));
    if (u.pathname.includes('search.php')) return res.end(JSON.stringify({ meals: [{ strMeal: 'Beef Tacos', strIngredient1: 'Ground beef', strMeasure1: '1 lb' }] }));
    res.statusCode = 404; res.end('{}');
  }).listen(FAKE_PORT);

  // Route the real API hosts to the fake server.
  const loader = `
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      const u = new URL(String(url));
      if (['api.anthropic.com','api.kroger.com','www.themealdb.com'].includes(u.hostname)) {
        return realFetch('http://localhost:${FAKE_PORT}' + u.pathname + u.search, opts);
      }
      return realFetch(url, opts);
    };`;
  await fs.mkdir('test/tmp', { recursive: true });
  await fs.writeFile('test/tmp/fake-fetch.mjs', loader);
  await fs.rm('data', { recursive: true, force: true });

  app = spawn(process.execPath, ['--import', './test/tmp/fake-fetch.mjs', 'server.js'], {
    env: { ...process.env, PORT: String(PORT), FAMILY_PASSCODE: 'pickles', ANTHROPIC_API_KEY: 'test', KROGER_CLIENT_ID: 'a', KROGER_CLIENT_SECRET: 'b', KROGER_LOCATION_ID: '', UPSTASH_REDIS_REST_URL: '', VERCEL: '' },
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

test('builds a list with live Kroger prices', async () => {
  const r = await call('/api/plan', { method: 'POST', body: JSON.stringify({ meals: 'Tacos', servings: 6 }) });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.items.length, 2);
  const beef = d.items[0];
  assert.equal(beef.live.onSale, true);
  assert.equal(beef.prices.Kroger, 9.98); // 2 packs at the $4.99 sale price
  assert.equal(d.items[1].prices["Sam's Club"], null);
  assert.equal(d.recipes[0].title, 'Beef Tacos');
  const saved = await (await call('/api/data')).json();
  assert.equal(saved.latest.items.length, 2);
});

test('retries once when Claude sends a garbled reply', async () => {
  const r = await call('/api/plan', { method: 'POST', body: JSON.stringify({ meals: 'Garbled tacos', servings: 6 }) });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.items.length, 2);
});

test('home page is served', async () => {
  const r = await fetch(`http://localhost:${PORT}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Meal Saver/);
});

test('parsePlan tolerates extra text around the JSON', () => {
  const p = parsePlan('Here you go:\n' + claudeReply + '\nEnjoy!');
  assert.equal(p.items.length, 2);
  assert.equal(p.items[0].quantity, 2);
});
