// Imports a recipe from a link the family pastes in.
//
// Almost every recipe site (including blogs built on WP Recipe Maker, Tasty Recipes, etc.)
// puts a machine-readable copy of each recipe in the page (schema.org "Recipe" JSON-LD), so
// search engines and recipe-box apps can read the title, servings and ingredients. We read
// only that. One page per tap, fetched because the family asked for it; no crawling, and
// nothing that gets around a site's protections: if a site says no, we say so.
import dns from 'node:dns/promises';
import net from 'node:net';

export class ImportError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

const MAX_BYTES = 3_000_000;
const UA = 'Mozilla/5.0 (compatible; MealSaver/1.0; family recipe import)';
const TYPE_IT = 'You can type or paste the ingredients in instead.';

// ---------------------------------------------------------------- safety: public web pages only
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:') && isPrivateIp(v.slice(7));
}

export async function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new ImportError('That doesn\'t look like a web link. Copy the recipe page\'s link and paste it here.', 400); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new ImportError('Only web links (http or https) can be imported.', 400);
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || /\.(local|localhost|internal|lan|home)$/.test(host) || net.isIP(host)) {
    throw new ImportError('Only public recipe websites can be imported.', 400);
  }
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (addrs.some(a => isPrivateIp(a.address))) throw new ImportError('Only public recipe websites can be imported.', 400);
  } catch (e) {
    if (e instanceof ImportError) throw e; // DNS failure: let the fetch report it
  }
  return u;
}

// ---------------------------------------------------------------- fetching
async function fetchPage(url) {
  let u = await checkUrl(url);
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try {
      res = await fetch(u, { redirect: 'manual', headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' }, signal: AbortSignal.timeout(10000) });
    } catch {
      throw new ImportError(`Couldn't reach ${u.hostname}. Check the link, or ${TYPE_IT.toLowerCase()}`, 502);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      u = await checkUrl(new URL(res.headers.get('location'), u).href);
      continue;
    }
    if (!res.ok) {
      throw new ImportError(res.status === 403 || res.status === 429
        ? `${u.hostname} didn't let the app read that page. ${TYPE_IT}`
        : `${u.hostname} answered with an error (${res.status}). ${TYPE_IT}`, 502);
    }
    const reader = res.body?.getReader();
    if (!reader) return { html: await res.text(), url: u };
    let html = '', size = 0;
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      html += dec.decode(value, { stream: true });
      if (size > MAX_BYTES) { reader.cancel().catch(() => {}); break; }
    }
    return { html, url: u };
  }
  throw new ImportError('That link redirected too many times.', 502);
}

// ---------------------------------------------------------------- reading the recipe
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', frac12: '½', frac14: '¼', frac34: '¾', deg: '°', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…' };
export const decode = s => String(s ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&([a-z0-9]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
  .replace(/\s+/g, ' ')
  .trim();

const isRecipe = n => n && typeof n === 'object' && [].concat(n['@type'] || []).some(t => String(t).toLowerCase() === 'recipe');
function findRecipeNode(node, depth = 0) {
  if (!node || depth > 6) return null;
  if (Array.isArray(node)) { for (const x of node) { const r = findRecipeNode(x, depth + 1); if (r) return r; } return null; }
  if (typeof node !== 'object') return null;
  if (isRecipe(node)) return node;
  return findRecipeNode(node['@graph'], depth + 1) || findRecipeNode(node.mainEntity, depth + 1) || findRecipeNode(node.mainEntityOfPage, depth + 1);
}

export function servingsFrom(y) {
  for (const v of [].concat(y ?? [])) {
    const m = String(v).match(/\d+/);
    if (m) { const n = Number(m[0]); if (n > 0 && n <= 100) return n; }
  }
  return null;
}

const imageFrom = img => {
  const first = [].concat(img ?? [])[0];
  const u = typeof first === 'string' ? first : first?.url;
  return /^https:\/\//.test(u || '') ? String(u).slice(0, 500) : null;
};

export function recipeFromHtml(html, pageUrl) {
  const blocks = [...String(html).matchAll(/<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const [, body] of blocks) {
    let data;
    try { data = JSON.parse(body.trim().replace(/^<!--|-->$/g, '')); } catch { continue; }
    const r = findRecipeNode(data);
    if (!r) continue;
    const ingredients = [].concat(r.recipeIngredient || r.ingredients || []).map(decode).filter(Boolean).slice(0, 60);
    if (!ingredients.length) continue;
    const url = /^https?:\/\//.test(r.url || '') ? r.url : pageUrl;
    return {
      title: decode(r.name).slice(0, 120) || 'Recipe',
      servings: servingsFrom(r.recipeYield),
      ingredients: ingredients.map(i => i.slice(0, 200)),
      url: String(url).slice(0, 500),
      source: new URL(pageUrl).hostname.replace(/^www\./, ''),
      image: imageFrom(r.image),
    };
  }
  return null;
}

export async function importRecipe(url) {
  const page = await fetchPage(url);
  const recipe = recipeFromHtml(page.html, page.url.href);
  if (!recipe) throw new ImportError(`Couldn't find a recipe on that page. Some sites don't share their recipes in a standard way. ${TYPE_IT}`);
  return recipe;
}

// "- 2 lb ground beef\n• 1 onion" -> ["2 lb ground beef", "1 onion"]
export const ingredientsFromText = text => String(text || '')
  .split(/\r?\n/)
  .map(l => l.replace(/^\s*(?:[-*•·▢□◦]|\d+[.)])\s+/, '').trim())
  .filter(Boolean)
  .slice(0, 60)
  .map(l => l.slice(0, 200));
