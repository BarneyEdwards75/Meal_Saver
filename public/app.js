{
const STORES = ['Kroger', 'Walmart', "Sam's Club", 'Publix'];
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '$' + (Number(n) || 0).toFixed(2);
const store = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del: k => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

let code = store.get('fms-code') || '';
let servings = Number(store.get('fms-servings')) || 6;
let favs = [], pantry = [], plan = null, have = new Set();
let krogerStore = null, krogerConfigured = false;

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'x-family-code': code, ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Error ${res.status}`); e.status = res.status; throw e; }
  return data;
}
const saveLists = body => api('/api/data', { method: 'POST', body: JSON.stringify(body) }).catch(() => { $('status').textContent = 'Could not save. Check the connection.'; });

// ---- sign in ----
function showLogin(msg) {
  $('app').classList.add('hide'); $('login').classList.remove('hide');
  $('loginStatus').textContent = msg || '';
  $('code').focus();
}
async function start() {
  try {
    const d = await api('/api/data');
    favs = d.favorites || []; pantry = d.pantry || [];
    krogerStore = d.krogerStore || null; krogerConfigured = Boolean(d.krogerConfigured);
    $('login').classList.add('hide'); $('app').classList.remove('hide');
    renderFavs(); renderPantry(); renderKroger();
    if (d.latest && Array.isArray(d.latest.items)) {
      plan = d.latest; have = new Set();
      if (!$('meals').value) $('meals').value = plan.meals || '';
      render();
      $('status').textContent = 'Showing the last list built.';
    }
  } catch (e) {
    showLogin(e.status === 401 ? (code ? 'That passcode did not work.' : '') : 'Could not reach the server. Try again in a moment.');
  }
}
$('loginForm').onsubmit = e => { e.preventDefault(); code = $('code').value.trim(); store.set('fms-code', code); start(); };
$('logout').onclick = () => { store.del('fms-code'); code = ''; showLogin(); };

// ---- meals, servings, favorites ----
const draft = store.get('fms-meals'); if (draft) $('meals').value = draft;
$('serv').textContent = servings;
$('meals').addEventListener('input', () => store.set('fms-meals', $('meals').value));
const setServ = n => { servings = Math.min(20, Math.max(1, n)); $('serv').textContent = servings; store.set('fms-servings', servings); };
$('minus').onclick = () => setServ(servings - 1);
$('plus').onclick = () => setServ(servings + 1);

function renderFavs() {
  $('favs').innerHTML = favs.map((f, i) => `<button type="button" class="chip" data-i="${i}">${esc(f)}<span class="x" data-del="${i}" aria-label="Remove">×</span></button>`).join('') || '<span class="muted">Saved favorites show up here.</span>';
}
$('favs').onclick = e => {
  const del = e.target.closest('[data-del]');
  if (del) { favs.splice(+del.dataset.del, 1); renderFavs(); saveLists({ favorites: favs }); return; }
  const b = e.target.closest('[data-i]'); if (!b) return;
  const t = favs[+b.dataset.i], cur = $('meals').value.trim();
  $('meals').value = cur ? cur.replace(/[,\s]*$/, '') + ', ' + t : t;
  store.set('fms-meals', $('meals').value);
};
$('saveFav').onclick = () => {
  const parts = $('meals').value.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
  let n = 0;
  for (const p of parts) if (!favs.some(f => f.toLowerCase() === p.toLowerCase())) { favs.push(p); n++; }
  renderFavs(); if (n) saveLists({ favorites: favs });
  $('status').textContent = n ? `Saved ${n} favorite${n > 1 ? 's' : ''}.` : 'Those meals are already saved.';
};

// ---- pantry ----
function renderPantry() {
  $('pantry').innerHTML = pantry.map((p, i) => `<button type="button" class="chip" data-p="${i}">${esc(p)}<span class="x">×</span></button>`).join('') || '<span class="muted">Nothing yet.</span>';
}
$('pantry').onclick = e => { const b = e.target.closest('[data-p]'); if (!b) return; pantry.splice(+b.dataset.p, 1); renderPantry(); saveLists({ pantry }); };
$('panAdd').onclick = () => {
  const v = $('panIn').value.trim(); if (!v) return;
  if (!pantry.some(p => p.toLowerCase() === v.toLowerCase())) pantry.push(v);
  $('panIn').value = ''; renderPantry(); saveLists({ pantry });
};
$('panIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('panAdd').click(); } });

// ---- Kroger store ----
function renderKroger() {
  if (!krogerConfigured) {
    $('krogerNow').textContent = 'Live Kroger prices are off. Add the Kroger keys in Vercel to turn them on.';
    $('krogerPick').classList.add('hide');
    return;
  }
  $('krogerPick').classList.remove('hide');
  $('krogerNow').textContent = krogerStore
    ? `Live prices from ${krogerStore.name}${krogerStore.address ? ', ' + krogerStore.address : ''}. Search below to change it.`
    : 'Enter your ZIP code and pick your store to turn on live Kroger prices.';
}
$('findStores').onclick = async () => {
  const zip = $('zip').value.replace(/\D/g, '');
  if (zip.length !== 5) { $('storeList').textContent = 'Enter a 5-digit ZIP code.'; return; }
  $('findStores').disabled = true; $('storeList').textContent = 'Searching…';
  try {
    const { stores } = await api(`/api/kroger-stores?zip=${zip}`);
    $('storeList').innerHTML = stores.length
      ? stores.map((s, i) => `<button type="button" data-s="${i}">${esc(s.name)}<span>${esc(s.address)}</span></button>`).join('')
      : '<span class="muted">No Kroger stores found near that ZIP code.</span>';
    $('storeList').onclick = async e => {
      const b = e.target.closest('[data-s]'); if (!b) return;
      krogerStore = stores[+b.dataset.s];
      $('storeList').innerHTML = '';
      renderKroger();
      await saveLists({ krogerStore });
      $('krogerNow').textContent += ' Saved.';
    };
  } catch (err) {
    $('storeList').textContent = err.message || 'Could not search stores.';
  } finally {
    $('findStores').disabled = false;
  }
};
$('zip').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('findStores').click(); } });

// ---- totals ----
const priceOf = (it, s) => { const v = it.prices && it.prices[s]; return typeof v === 'number' && v > 0 ? v : null; };
const active = () => (plan?.items || []).filter((_, i) => !have.has(i));
function totals() {
  const items = active(), t = {}, missing = {};
  for (const s of STORES) {
    t[s] = items.reduce((a, it) => a + (priceOf(it, s) ?? 0), 0);
    missing[s] = items.filter(it => priceOf(it, s) === null).length;
  }
  const each = items.reduce((a, it) => { const ps = STORES.map(s => priceOf(it, s)).filter(v => v !== null); return a + (ps.length ? Math.min(...ps) : 0); }, 0);
  let pair = null;
  for (let a = 0; a < STORES.length; a++) for (let b = a + 1; b < STORES.length; b++) {
    let sum = 0, ok = true;
    for (const it of items) {
      const ps = [priceOf(it, STORES[a]), priceOf(it, STORES[b])].filter(v => v !== null);
      if (!ps.length) { ok = false; break; }
      sum += Math.min(...ps);
    }
    if (ok && (!pair || sum < pair.sum)) pair = { a: STORES[a], b: STORES[b], sum };
  }
  return { t, missing, each, pair };
}

function render() {
  if (!plan) return;
  const { t, missing, each, pair } = totals();
  const full = STORES.filter(s => missing[s] === 0);
  const pool = full.length ? full : STORES;
  const best = pool.reduce((a, s) => (t[s] < t[a] ? s : a), pool[0]);
  const max = Math.max(...STORES.map(s => t[s]), 1);
  $('stores').innerHTML = STORES.map(s => `<div class="store${s === best ? ' best' : ''}"><div class="name">${esc(s)}</div><div class="track"><div class="fill" style="width:${(t[s] / max * 100).toFixed(1)}%"></div></div><div class="amt">${money(t[s])}</div></div>${missing[s] ? `<div class="muted missing">${missing[s]} item${missing[s] > 1 ? 's' : ''} not usually carried here</div>` : ''}`).join('');
  $('plans').innerHTML = `<div class="plan"><span>Cheapest store for every item</span><b>${money(each)}</b></div>` +
    (pair ? `<div class="plan"><span>Best two stores: ${esc(pair.a)} + ${esc(pair.b)}</span><b>${money(pair.sum)}</b></div>` : '') +
    `<div class="plan"><span>All at ${esc(best)}</span><b>${money(t[best])}</b></div>`;
  const liveCount = plan.items.filter(it => it.live).length;
  const storeName = plan.krogerStore?.name && plan.krogerStore.name !== 'Set in Vercel' ? plan.krogerStore.name : 'your Kroger store';
  $('priceNote').textContent = liveCount
    ? `Kroger prices are live from ${storeName} for ${liveCount} of ${plan.items.length} items, sale prices included. Other stores are estimates. Untick items you already have and the totals update.`
    : (plan.krogerStatus ? plan.krogerStatus + ' ' : '') + 'Prices are estimates of typical shelf prices, not live store prices. Untick items you already have and the totals update.';

  const sales = plan.items.map((it, i) => ({ it, i })).filter(({ it, i }) => it.live?.onSale && !have.has(i));
  $('sales').innerHTML = sales.map(({ it }) => {
    const q = it.quantity || 1;
    const saved = (it.live.regular - it.live.price) * q;
    return `<li><span>${esc(it.name)}<span class="amt-line">${esc(it.live.product)}${it.live.size ? ', ' + esc(it.live.size) : ''} · ${money(it.live.price)} each, was ${money(it.live.regular)}${q > 1 ? ` · ${q} needed` : ''}</span></span><span class="save">Save ${money(saved)}</span></li>`;
  }).join('');
  $('saleCard').classList.toggle('hide', !sales.length);

  const cats = {};
  plan.items.forEach((it, i) => { (cats[it.category || 'Other'] = cats[it.category || 'Other'] || []).push(i); });
  let rows = `<tr><th>Item</th>${STORES.map(s => `<th>${esc(s)}</th>`).join('')}</tr>`;
  for (const [c, ids] of Object.entries(cats)) {
    rows += `<tr class="cat"><td colspan="5">${esc(c)}</td></tr>`;
    for (const i of ids) {
      const it = plan.items[i];
      const ps = STORES.map(s => priceOf(it, s));
      const known = ps.filter(v => v !== null);
      const lo = known.length ? Math.min(...known) : null;
      const liveLine = it.live ? ` · Kroger item: ${esc(it.live.product)}${it.live.size ? ', ' + esc(it.live.size) : ''}${it.live.onSale ? ' (on sale)' : ''}` : '';
      rows += `<tr class="${have.has(i) ? 'have' : ''}"><td><label class="item"><input type="checkbox" data-k="${i}" ${have.has(i) ? '' : 'checked'} aria-label="Need ${esc(it.name)}"><span><span class="nm">${esc(it.name)}</span><span class="amt-line">${esc(it.amount)}${it.meals?.length ? ' · ' + esc(it.meals.join(', ')) : ''}${liveLine}</span></span></label></td>` +
        ps.map((v, k) => `<td class="${v !== null && v === lo ? 'low' : ''}">${v === null ? '—' : money(v)}${k === 0 && it.live ? '<span class="live">live</span>' : ''}</td>`).join('') + '</tr>';
    }
  }
  $('list').innerHTML = rows;
  const found = (plan.recipes || []).filter(r => r.title);
  $('recipeNote').textContent = found.length ? 'Recipes used: ' + found.map(r => `${r.meal} (${r.title}, ${r.source})`).join('; ') + '.' : '';

  const opts = ['each', ...(pair ? ['pair'] : []), ...STORES];
  const cur = $('planPick').value || 'each';
  $('planPick').innerHTML = opts.map(o => `<option value="${esc(o)}">${o === 'each' ? 'Cheapest store for every item' : o === 'pair' ? `${esc(pair.a)} + ${esc(pair.b)}` : 'All at ' + esc(o)}</option>`).join('');
  $('planPick').value = opts.includes(cur) ? cur : 'each';
  shopText(pair);
  $('tips').innerHTML = (plan.tips || []).map(x => `<li>${esc(x)}</li>`).join('') || '<li>No specific deals suggested this time.</li>';
  for (const id of ['results', 'listCard', 'shopCard', 'tipsCard']) $(id).classList.remove('hide');
}

function shopText(pair) {
  const mode = $('planPick').value, groups = {};
  for (const it of active()) {
    let s;
    if (STORES.includes(mode)) s = mode;
    else {
      const pool = mode === 'pair' && pair ? [pair.a, pair.b] : STORES;
      s = pool.filter(x => priceOf(it, x) !== null).reduce((a, x) => (a === null || priceOf(it, x) < priceOf(it, a) ? x : a), null) || 'Anywhere';
    }
    (groups[s] = groups[s] || []).push(it);
  }
  $('shopText').textContent = Object.entries(groups).map(([s, its]) => {
    const sum = its.reduce((a, it) => a + (priceOf(it, s) ?? 0), 0);
    return `${s} (about ${money(sum)})\n` + its.map(it => `- ${it.name}, ${it.amount}`).join('\n');
  }).join('\n\n');
}
$('planPick').onchange = () => shopText(totals().pair);
$('list').onchange = e => { const c = e.target.closest('[data-k]'); if (!c) return; const k = +c.dataset.k; c.checked ? have.delete(k) : have.add(k); render(); };
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('shopText').textContent); $('copy').textContent = 'Copied'; }
  catch { $('copy').textContent = 'Select and copy the text'; }
  setTimeout(() => { $('copy').textContent = 'Copy list'; }, 2000);
};

// ---- build ----
$('build').onclick = async () => {
  const meals = $('meals').value.trim();
  if (!meals) { $('status').textContent = 'Type at least one meal first.'; return; }
  $('build').disabled = true;
  $('status').textContent = 'Finding recipes and pricing the list at four stores. This takes about 20 to 40 seconds.';
  try {
    plan = await api('/api/plan', { method: 'POST', body: JSON.stringify({ meals, servings }) });
    have = new Set(); render();
    $('status').textContent = `List ready: ${plan.items.length} items.`;
    $('results').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  } catch (e) {
    if (e.status === 401) return showLogin('Please enter the passcode again.');
    $('status').textContent = e.message || 'Something went wrong. Try again.';
  } finally {
    $('build').disabled = false;
  }
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
code ? start() : showLogin();
}
