// Simple key-value storage.
// In production (Vercel) it uses Upstash Redis over its REST API.
// Locally, with no Upstash settings, it falls back to a JSON file in ./data.
import fs from 'node:fs/promises';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

// ---- Households: each family's data lives under its own keys.
// The main household (FAMILY_PASSCODE, Barney's) keeps the original keys, so nothing moves.
// Others are stored as "h:<name>:<key>". The passcode check picks the household for each request.
const scope = new AsyncLocalStorage();
export const currentHousehold = () => scope.getStore()?.id || 'main';
export const enterHousehold = id => scope.enterWith({ id });
export const runAsHousehold = (id, fn) => scope.run({ id }, fn);
// Shared by every household: store-wide Kroger search results and sign-in hand-offs.
const SHARED = ['kroger2:', 'krogerState:'];
export const scopedKey = key => (SHARED.some(p => key.startsWith(p)) || currentHousehold() === 'main' ? key : `h:${currentHousehold()}:${key}`);

// Vercel's Upstash integration names these KV_REST_API_URL / KV_REST_API_TOKEN.
const URL_ = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const FILE = path.join(process.cwd(), 'data', 'store.json');
const PREFIX = 'fms:';

// Used until the family edits the pantry list in the app.
export const DEFAULT_PANTRY = ['Salt', 'Black pepper', 'Cooking oil'];

async function redis(cmd) {
  const res = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  if (!res.ok) throw new Error(`Storage error ${res.status}`);
  return (await res.json()).result;
}

async function readFile() {
  try { return JSON.parse(await fs.readFile(FILE, 'utf8')); } catch { return {}; }
}

export const usingRedis = Boolean(URL_ && TOKEN);

export async function get(key) {
  if (usingRedis) {
    const v = await redis(['GET', PREFIX + scopedKey(key)]);
    return v == null ? null : JSON.parse(v);
  }
  const all = await readFile();
  return all[scopedKey(key)] ?? null;
}

export async function set(key, value) {
  if (usingRedis) {
    await redis(['SET', PREFIX + scopedKey(key), JSON.stringify(value)]);
    return;
  }
  if (process.env.VERCEL) throw new Error('Add Upstash Redis settings so saved data persists on Vercel.');
  const all = await readFile();
  all[scopedKey(key)] = value;
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  await fs.writeFile(FILE, JSON.stringify(all, null, 2));
}

// Short-lived cache values (Redis only; with no Redis these are a no-op, so the local
// JSON file never gets many writes at once).
export async function getTemp(key) {
  if (!usingRedis) return null;
  const v = await redis(['GET', PREFIX + scopedKey(key)]);
  return v == null ? null : JSON.parse(v);
}
export async function setTemp(key, value, seconds) {
  if (!usingRedis) return;
  await redis(['SET', PREFIX + scopedKey(key), JSON.stringify(value), 'EX', String(seconds)]);
}

// When the daily count starts over: the next midnight UTC (7 or 8 pm in Kentucky).
export const countResetsAt = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.toISOString(); };

// Counts list builds per day so a runaway loop can't run up the AI bill.
export async function bumpDailyCount() {
  const day = new Date().toISOString().slice(0, 10);
  const key = `count:${day}`;
  if (usingRedis) {
    const k = PREFIX + scopedKey(key); // each household has its own daily count
    const n = await redis(['INCR', k]);
    if (n === 1) await redis(['EXPIRE', k, 60 * 60 * 48]);
    return n;
  }
  const n = ((await get(key)) || 0) + 1;
  await set(key, n);
  return n;
}
