{
const STORES = ['Kroger', 'Walmart', "Sam's Club", 'Publix'];
const DAYS = [['Mon', 'Monday'], ['Tue', 'Tuesday'], ['Wed', 'Wednesday'], ['Thu', 'Thursday'], ['Fri', 'Friday'], ['Sat', 'Saturday'], ['Sun', 'Sunday']];
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '$' + (Number(n) || 0).toFixed(2);
const local = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del: k => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

let code = local.get('fms-code') || '';
let favs = [], pantry = [], plan = null;
let week = { days: {}, servings: 6 };
let shop = { built: null, checked: [], skip: [] };
let krogerStore = null, krogerConfigured = false;
let deals = null;
let recipeBox = [], found = [];

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'x-family-code': code, ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Error ${res.status}`); e.status = res.status; throw e; }
  return data;
}
const save = body => api('/api/data', { method: 'POST', body: JSON.stringify(body) }).catch(() => { $('status').textContent = 'Could not save. Check the connection.'; });
const timers = {};
const saveSoon = (key, body, ms = 600) => { clearTimeout(timers[key]); timers[key] = setTimeout(() => save(body), ms); };

// ---------------------------------------------------------------- tabs
const TABS = ['plan', 'shop', 'deals', 'recipes'];
function showTab(name) {
  for (const t of TABS) {
    $('tab-' + t).setAttribute('aria-selected', String(t === name));
    $('view-' + t).classList.toggle('hide', t !== name);
  }
  local.set('fms-tab', name);
  if (name === 'shop') renderShop();
  if (name === 'recipes') renderRecipes();
  window.scrollTo(0, 0);
}
for (const t of TABS) $('tab-' + t).onclick = () => showTab(t);

// ---------------------------------------------------------------- sign in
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
    week = d.week && d.week.days ? d.week : { days: {}, servings: 6 };
    week.recipes = week.recipes || {};
    recipeBox = d.recipes || [];
    shop = d.shop || shop;
    $('login').classList.add('hide'); $('app').classList.remove('hide');
    renderDays(); renderFavs(); renderPantry(); renderKroger();
    $('serv').textContent = week.servings || 6;
    if (d.latest && Array.isArray(d.latest.items)) {
      plan = d.latest;
      render();
      $('status').textContent = 'Showing the last list built.';
    }
    showTab(local.get('fms-tab') || 'plan');
  } catch (e) {
    showLogin(e.status === 401 ? (code ? 'That passcode did not work.' : '') : 'Could not reach the server. Try again in a moment.');
  }
}
$('loginForm').onsubmit = e => { e.preventDefault(); code = $('code').value.trim(); local.set('fms-code', code); start(); };
$('logout').onclick = () => { local.del('fms-code'); code = ''; showLogin(); };

// ---------------------------------------------------------------- week planner
const boxRecipe = id => recipeBox.find(r => r.id === id) || null;
function renderDays() {
  $('days').innerHTML = DAYS.map(([k, label]) => {
    const r = boxRecipe(week.recipes?.[k]);
    return `<label class="day"><span>${label}</span><span class="dayin"><input data-day="${k}" maxlength="80" placeholder="No dinner planned" value="${esc(week.days[k] || '')}">${r ? `<span class="linked">Uses your saved recipe${r.servings ? `, scaled from ${r.servings} servings` : ''}</span>` : ''}</span></label>`;
  }).join('');
}
$('days').addEventListener('input', e => {
  const k = e.target.dataset.day; if (!k) return;
  week.days[k] = e.target.value;
  // Typing a different meal over a saved recipe drops the link to it.
  const r = boxRecipe(week.recipes?.[k]);
  if (r && e.target.value.trim() !== r.title) { delete week.recipes[k]; e.target.nextElementSibling?.remove(); }
  saveSoon('week', { week });
});
// The week's meals in order, each with the saved recipe it uses (if any).
const plannedEntries = () => {
  const seen = new Set();
  return DAYS.map(([k]) => ({ name: (week.days[k] || '').trim(), recipeId: boxRecipe(week.recipes?.[k])?.id || null }))
    .filter(m => m.name && !seen.has(m.name.toLowerCase()) && seen.add(m.name.toLowerCase()));
};
const plannedMeals = () => plannedEntries().map(m => m.name);
function addMealToWeek(meal, dayKey, recipeId = null) {
  const k = dayKey || DAYS.map(([d]) => d).find(d => !(week.days[d] || '').trim());
  if (!k) return null;
  week.days[k] = meal;
  week.recipes = week.recipes || {};
  if (recipeId) week.recipes[k] = recipeId; else delete week.recipes[k];
  renderDays(); save({ week });
  return DAYS.find(([d]) => d === k)[1];
}
const setServ = n => { week.servings = Math.min(20, Math.max(1, n)); $('serv').textContent = week.servings; saveSoon('week', { week }); };
$('minus').onclick = () => setServ((week.servings || 6) - 1);
$('plus').onclick = () => setServ((week.servings || 6) + 1);
$('newWeek').onclick = () => {
  if ($('newWeek').dataset.confirm !== '1') {
    $('newWeek').dataset.confirm = '1'; $('newWeek').textContent = 'Tap again to clear all seven days';
    setTimeout(() => { $('newWeek').dataset.confirm = ''; $('newWeek').textContent = 'Start a new week'; }, 4000);
    return;
  }
  week = { days: {}, recipes: {}, servings: week.servings || 6 };
  $('newWeek').dataset.confirm = ''; $('newWeek').textContent = 'Start a new week';
  renderDays(); save({ week });
  $('status').textContent = 'New week started. Your last shopping list stays on the Shop tab until you build a new one.';
};

// ---------------------------------------------------------------- favorites
function renderFavs() {
  $('favs').innerHTML = favs.length
    ? '<span class="muted" style="width:100%">Tap a favorite to add it to the next open day:</span>' + favs.map((f, i) => `<button type="button" class="chip" data-i="${i}">${esc(f)}<span class="x" data-del="${i}" aria-label="Remove ${esc(f)}">×</span></button>`).join('')
    : '<span class="muted">Saved favorites show up here.</span>';
}
$('favs').onclick = e => {
  const del = e.target.closest('[data-del]');
  if (del) { favs.splice(+del.dataset.del, 1); renderFavs(); save({ favorites: favs }); return; }
  const b = e.target.closest('[data-i]'); if (!b) return;
  const day = addMealToWeek(favs[+b.dataset.i]);
  $('status').textContent = day ? `Added to ${day}.` : 'Every day already has a meal. Clear one first.';
};
$('saveFav').onclick = () => {
  let n = 0;
  for (const p of plannedMeals()) if (!favs.some(f => f.toLowerCase() === p.toLowerCase())) { favs.push(p); n++; }
  renderFavs(); if (n) save({ favorites: favs });
  $('status').textContent = n ? `Saved ${n} favorite${n > 1 ? 's' : ''}.` : 'Those meals are already saved.';
};

// ---------------------------------------------------------------- pantry
function renderPantry() {
  $('pantry').innerHTML = pantry.map((p, i) => `<button type="button" class="chip" data-p="${i}">${esc(p)}<span class="x">×</span></button>`).join('') || '<span class="muted">Nothing yet.</span>';
}
$('pantry').onclick = e => { const b = e.target.closest('[data-p]'); if (!b) return; pantry.splice(+b.dataset.p, 1); renderPantry(); save({ pantry }); };
$('panAdd').onclick = () => {
  const v = $('panIn').value.trim(); if (!v) return;
  if (!pantry.some(p => p.toLowerCase() === v.toLowerCase())) pantry.push(v);
  $('panIn').value = ''; renderPantry(); save({ pantry });
};
$('panIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('panAdd').click(); } });

// ---------------------------------------------------------------- Kroger store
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
      await save({ krogerStore });
      $('krogerNow').textContent += ' Saved.';
    };
  } catch (err) {
    $('storeList').textContent = err.message || 'Could not search stores.';
  } finally {
    $('findStores').disabled = false;
  }
};
$('zip').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('findStores').click(); } });

// ---------------------------------------------------------------- totals
const priceOf = (it, s) => { const v = it.prices && it.prices[s]; return typeof v === 'number' && v > 0 ? v : null; };
const skipped = it => shop.skip.includes(it.name);
const active = () => (plan?.items || []).filter(it => !skipped(it));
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
  $('stores').innerHTML = STORES.map(s => `<div class="store${s === best ? ' best' : ''}"><div class="name">${esc(s)}${s === 'Kroger' ? '' : '<span class="est">est.</span>'}</div><div class="track"><div class="fill" style="width:${(t[s] / max * 100).toFixed(1)}%"></div></div><div class="amt">${money(t[s])}</div></div>${missing[s] ? `<div class="muted missing">${missing[s]} item${missing[s] > 1 ? 's' : ''} not usually carried here</div>` : ''}`).join('');
  $('plans').innerHTML = `<div class="plan"><span>Cheapest store for every item</span><b>${money(each)}</b></div>` +
    (pair ? `<div class="plan"><span>Best two stores: ${esc(pair.a)} + ${esc(pair.b)}</span><b>${money(pair.sum)}</b></div>` : '') +
    `<div class="plan"><span>All at ${esc(best)}</span><b>${money(t[best])}</b></div>`;
  const liveCount = plan.items.filter(it => it.live).length;
  const anchored = plan.items.filter(it => it.anchored).length;
  const storeName = plan.krogerStore?.name && plan.krogerStore.name !== 'Set in Vercel' ? plan.krogerStore.name : 'your Kroger store';
  $('priceNote').textContent = liveCount
    ? `Kroger prices are live from ${storeName} for ${liveCount} of ${plan.items.length} items, sale prices included. Walmart, Sam's Club and Publix are estimates${anchored ? ', adjusted to match today\'s real Kroger prices' : ''}.`
    : (plan.krogerStatus ? plan.krogerStatus + ' ' : '') + 'Prices are estimates of typical shelf prices, not live store prices.';

  const sales = plan.items.filter(it => it.live?.onSale && !skipped(it));
  $('sales').innerHTML = sales.map(it => {
    const q = it.quantity || 1;
    return `<li><span>${esc(it.name)}<span class="amt-line">${esc(it.live.product)}${it.live.size ? ', ' + esc(it.live.size) : ''} · ${money(it.live.price)} each, was ${money(it.live.regular)}${q > 1 ? ` · ${q} needed` : ''}</span></span><span class="save">Save ${money((it.live.regular - it.live.price) * q)}</span></li>`;
  }).join('');
  $('saleCard').classList.toggle('hide', !sales.length);

  const cats = {};
  plan.items.forEach((it, i) => { (cats[it.category || 'Other'] = cats[it.category || 'Other'] || []).push(i); });
  let rows = `<tr><th>Item</th>${STORES.map(s => `<th>${esc(s)}${s === 'Kroger' ? '' : ' <span class="est">est.</span>'}</th>`).join('')}</tr>`;
  for (const [c, ids] of Object.entries(cats)) {
    rows += `<tr class="cat"><td colspan="5">${esc(c)}</td></tr>`;
    for (const i of ids) {
      const it = plan.items[i];
      const ps = STORES.map(s => priceOf(it, s));
      const known = ps.filter(v => v !== null);
      const lo = known.length ? Math.min(...known) : null;
      const liveLine = it.live ? ` · Kroger item: ${esc(it.live.product)}${it.live.size ? ', ' + esc(it.live.size) : ''}${it.live.onSale ? ' (on sale)' : ''}` : '';
      const checks = STORES.filter(s => priceOf(it, s) !== null).map(s => storeLink(s, it, short(s))).join('');
      const coupons = FMS.COUPON_SITES.map(site => `<a href="${esc(FMS.couponUrl(site, it))}" target="_blank" rel="noopener" aria-label="Find coupons for ${esc(it.name)} on ${esc(site)}">${esc(site)}</a>`).join('');
      rows += `<tr class="${skipped(it) ? 'have' : ''}"><td><label class="item"><input type="checkbox" data-k="${i}" ${skipped(it) ? '' : 'checked'} aria-label="Need ${esc(it.name)}"><span><span class="nm">${esc(it.name)}</span><span class="amt-line">${esc(it.amount)}${it.meals?.length ? ' · ' + esc(it.meals.join(', ')) : ''}${liveLine}</span>${checks ? `<span class="checks">Check: ${checks}</span>` : ''}<span class="checks">Coupons: ${coupons}</span></span></label></td>` +
        ps.map((v, k) => `<td class="${v !== null && v === lo ? 'low' : ''}">${v === null ? '—' : money(v)}${k === 0 ? (it.live ? '<span class="live">live</span>' : '<span class="est">est.</span>') : ''}</td>`).join('') + '</tr>';
    }
  }
  $('list').innerHTML = rows;
  const used = (plan.recipes || []).filter(r => r.title);
  $('recipeNote').textContent = used.length ? 'Recipes used: ' + used.map(r => `${r.meal} (${r.chosen ? 'your saved recipe: ' : ''}${r.title}, ${r.source})`).join('; ') + '.' : '';
  $('tips').innerHTML = (plan.tips || []).map(x => `<li>${esc(x)}</li>`).join('') || '<li>No specific deals suggested this time.</li>';
  renderSavings();
  renderCoupons();
  for (const id of ['results', 'listCard', 'tipsCard', 'couponCard']) $(id).classList.remove('hide');
}
$('list').onchange = e => {
  const c = e.target.closest('[data-k]'); if (!c) return;
  const name = plan.items[+c.dataset.k].name;
  shop.skip = c.checked ? shop.skip.filter(n => n !== name) : [...new Set([...shop.skip, name])];
  render(); saveSoon('shop', { shop }, 400);
};

// ---------------------------------------------------------------- check links, savings check, coupons
const short = s => (s === "Sam's Club" ? "Sam's" : s);
const storeLink = (s, it, label) => `<a href="${esc(FMS.searchUrl(s, it))}" target="_blank" rel="noopener" aria-label="Check ${esc(it.name)} at ${esc(s)}">${esc(label)}</a>`;
function renderSavings() {
  const check = FMS.savingsCheck(active(), STORES, priceOf);
  $('savingsCard').classList.toggle('hide', !check.top.length);
  if (!check.top.length) return;
  const n = check.top.length;
  $('savingsSummary').textContent = check.count > n
    ? `These ${n} items make up ${money(check.topTotal)} of the ${money(check.total)} price difference between stores on your list. Confirm these first.`
    : `${n === 1 ? 'This item is' : `These ${n} items are`} where the stores differ most (${money(check.total)} in all). Confirm ${n === 1 ? 'it' : 'these'} first.`;
  $('gaps').innerHTML = check.top.map(r => {
    const tag = s => (s === 'Kroger' && r.item.live ? ' (live)' : s === 'Kroger' ? '' : ' (est.)');
    return `<li><span><span class="nm">${esc(r.item.name)}</span><span class="where">Lowest ${esc(r.low.store)} ${money(r.low.price)}${tag(r.low.store)} · highest ${esc(r.high.store)} ${money(r.high.price)}${tag(r.high.store)}</span>` +
      `<span class="checks">Check: ${storeLink(r.low.store, r.item, short(r.low.store))}${storeLink(r.high.store, r.item, short(r.high.store))}</span></span><span class="gap">${money(r.gap)}</span></li>`;
  }).join('');
}
const savingsLinks = stores => FMS.SAVINGS.filter(x => !stores || stores.includes(x.store))
  .map(x => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.label)}</a>`).join('');
function renderCoupons() {
  const targets = FMS.couponTargets(active(), STORES, priceOf);
  $('couponTargets').textContent = targets.length ? `Worth searching for coupons first (your priciest items): ${targets.map(it => FMS.cleanName(it.name)).join(', ')}.` : '';
  $('couponLinks').innerHTML = savingsLinks();
  $('appLinks').innerHTML = FMS.APPS.map(x => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.label)}</a>`).join('');
}

// ---------------------------------------------------------------- shop (check off in the store)
function storeFor(it, mode, pair) {
  if (STORES.includes(mode)) return mode;
  const pool = mode === 'pair' && pair ? [pair.a, pair.b] : STORES;
  return pool.filter(x => priceOf(it, x) !== null).reduce((a, x) => (a === null || priceOf(it, x) < priceOf(it, a) ? x : a), null) || 'Anywhere';
}
function shopGroups() {
  const { pair } = totals();
  const mode = $('planPick').value || local.get('fms-mode') || 'each';
  const groups = {};
  for (const it of active()) (groups[storeFor(it, mode, pair)] = groups[storeFor(it, mode, pair)] || []).push(it);
  return { groups, pair };
}
function renderShop() {
  if (!plan) { $('shopBody').classList.add('hide'); $('shopSub').textContent = 'Build a list on the Plan tab first.'; return; }
  $('shopBody').classList.remove('hide');
  const meals = Array.isArray(plan.meals) ? plan.meals.join(', ') : plan.meals;
  $('shopSub').textContent = `For: ${meals}. Tap items as they go in the cart.`;
  const { pair } = totals();
  const opts = ['each', ...(pair ? ['pair'] : []), ...STORES];
  const cur = $('planPick').value || local.get('fms-mode') || 'each';
  $('planPick').innerHTML = opts.map(o => `<option value="${esc(o)}">${o === 'each' ? 'Cheapest store for each item' : o === 'pair' ? `${esc(pair.a)} + ${esc(pair.b)}` : 'Everything at ' + esc(o)}</option>`).join('');
  $('planPick').value = opts.includes(cur) ? cur : 'each';
  const { groups } = shopGroups();
  $('shopCoupons').innerHTML = savingsLinks(Object.keys(groups)) +
    (groups.Walmart ? '<span class="muted" style="align-self:center;font-size:13px">Walmart: no store coupons, but check Walmart Cash or Ibotta.</span>' : '');
  const total = active().length;
  const done = active().filter(it => shop.checked.includes(it.name)).length;
  $('progressBar').style.width = total ? `${(done / total * 100).toFixed(0)}%` : '0%';
  $('progressText').textContent = total ? `${done} of ${total} items in the cart` : 'Nothing left to buy.';
  $('shopGroups').innerHTML = Object.entries(groups).map(([s, its]) => {
    const sum = its.reduce((a, it) => a + (priceOf(it, s) ?? 0), 0);
    return `<section class="card"><h2>${esc(s)} <span class="muted" style="font:500 15px Inter,sans-serif">about ${money(sum)}</span></h2><ul class="checklist">` +
      its.map(it => {
        const on = shop.checked.includes(it.name);
        return `<li class="${on ? 'done' : ''}"><label><input type="checkbox" data-n="${esc(it.name)}" ${on ? 'checked' : ''}><span><span class="nm">${esc(it.name)}</span><span class="amt-line">${esc(it.amount)}${s === 'Kroger' && it.live ? ' · ' + esc(it.live.product) : ''}</span></span><b>${priceOf(it, s) === null ? '' : money(priceOf(it, s))}</b></label></li>`;
      }).join('') + '</ul></section>';
  }).join('');
}
$('planPick').onchange = () => { local.set('fms-mode', $('planPick').value); renderShop(); };
$('shopGroups').onchange = e => {
  const c = e.target.closest('[data-n]'); if (!c) return;
  const name = c.dataset.n;
  shop.checked = c.checked ? [...new Set([...shop.checked, name])] : shop.checked.filter(n => n !== name);
  renderShop(); saveSoon('shop', { shop }, 400);
};
$('clearChecks').onclick = () => { shop.checked = []; renderShop(); save({ shop }); };
$('copy').onclick = async () => {
  const { groups } = shopGroups();
  const text = Object.entries(groups).map(([s, its]) => `${s}\n` + its.filter(it => !shop.checked.includes(it.name)).map(it => `- ${it.name}, ${it.amount}`).join('\n')).join('\n\n');
  try { await navigator.clipboard.writeText(text); $('copy').textContent = 'Copied'; }
  catch { $('copy').textContent = 'Copy not allowed here'; }
  setTimeout(() => { $('copy').textContent = 'Copy list'; }, 2000);
};

// ---------------------------------------------------------------- build
$('build').onclick = async () => {
  const meals = plannedEntries();
  if (!meals.length) { $('status').textContent = 'Add a meal to at least one day first.'; return; }
  $('build').disabled = true;
  $('status').textContent = `Finding recipes and pricing ${meals.length} meal${meals.length > 1 ? 's' : ''} at four stores. This takes about 20 to 60 seconds.`;
  try {
    plan = await api('/api/plan', { method: 'POST', body: JSON.stringify({ meals, servings: week.servings || 6 }) });
    shop = { built: plan.built, checked: [], skip: [] };
    render();
    $('status').textContent = `List ready: ${plan.items.length} items. Open the Shop tab when you're at the store.`;
    $('results').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  } catch (e) {
    if (e.status === 401) return showLogin('Please enter the passcode again.');
    $('status').textContent = e.message || 'Something went wrong. Try again.';
  } finally {
    $('build').disabled = false;
  }
};

// ---------------------------------------------------------------- recipes
const dayOptions = () => '<option value="">Next open day</option>' + DAYS.map(([k, l]) => `<option value="${k}">${l}${week.days[k] ? ' (replace ' + esc(week.days[k]) + ')' : ''}</option>`).join('');
function recipeItem(r, kind, i) {
  const serves = r.servings
    ? `Serves ${r.servings}${r.servings !== (week.servings || 6) ? ` (list scales it to ${week.servings || 6})` : ''}`
    : 'Servings not listed';
  const meta = [serves, `${r.ingredients.length} ingredients`, r.source].filter(Boolean).map(esc).join(' · ');
  const actions = kind === 'box'
    ? `<select data-rday="${esc(r.id)}" aria-label="Day for ${esc(r.title)}">${dayOptions()}</select>
       <button type="button" data-radd="${esc(r.id)}">Add to plan</button>
       <button type="button" class="link" data-rdel="${esc(r.id)}">Remove</button>`
    : `<button type="button" data-rsave="${i}">${recipeBox.some(b => b.title === r.title && b.url === r.url) ? 'Saved' : 'Save to recipe box'}</button>`;
  return `<li class="recipe"><span class="nm">${esc(r.title)}</span>
    <span class="amt-line">${meta}${r.url ? ` · <a href="${esc(r.url)}" target="_blank" rel="noopener">Open recipe</a>` : ''}</span>
    <details><summary>Ingredients</summary><ul class="ing">${r.ingredients.map(x => `<li>${esc(x)}</li>`).join('')}</ul></details>
    <div class="row">${actions}</div></li>`;
}
function renderRecipes() {
  $('boxCount').textContent = recipeBox.length ? `(${recipeBox.length})` : '';
  $('box').innerHTML = recipeBox.length
    ? recipeBox.map(r => recipeItem(r, 'box')).join('')
    : '<li class="muted">No saved recipes yet. Import one from a link, search, or type one in.</li>';
  $('found').innerHTML = found.map((r, i) => recipeItem(r, 'found', i)).join('');
}
async function saveRecipe(body, statusId) {
  const d = await api('/api/recipes', { method: 'POST', body: JSON.stringify(body) });
  recipeBox = d.box; renderRecipes(); renderDays();
  $('boxStatus').textContent = '';
  $(statusId).textContent = `Saved "${d.recipe.title}"${d.recipe.servings ? ` (serves ${d.recipe.servings})` : ''} to your recipe box. Pick a day for it below.`;
  return d.recipe;
}
const failed = (e, id) => { if (e.status === 401) return showLogin('Please enter the passcode again.'); $(id).textContent = e.message || 'Something went wrong. Try again.'; };
$('importRecipe').onclick = async () => {
  const url = $('recipeUrl').value.trim();
  if (!url) { $('importStatus').textContent = 'Paste a recipe link first.'; return; }
  $('importRecipe').disabled = true; $('importStatus').textContent = 'Reading the recipe…';
  try { await saveRecipe({ url }, 'importStatus'); $('recipeUrl').value = ''; }
  catch (e) { failed(e, 'importStatus'); }
  finally { $('importRecipe').disabled = false; }
};
$('recipeUrl').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('importRecipe').click(); } });
$('searchRecipes').onclick = async () => {
  const q = $('recipeQuery').value.trim();
  if (!q) { $('searchStatus').textContent = 'Type what you\'d like to cook.'; return; }
  $('searchRecipes').disabled = true; $('searchStatus').textContent = 'Searching…';
  try {
    const d = await api('/api/recipes?q=' + encodeURIComponent(q));
    found = d.results || [];
    $('searchStatus').textContent = (d.note ? d.note + ' ' : '') + (found.length ? `${found.length} recipe${found.length > 1 ? 's' : ''} found${d.source ? ` on ${d.source}` : ''}. Save the ones you like.` : 'No recipes found. Try a simpler word, or import one from a recipe site above.');
    renderRecipes();
  } catch (e) { failed(e, 'searchStatus'); }
  finally { $('searchRecipes').disabled = false; }
};
$('recipeQuery').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('searchRecipes').click(); } });
$('found').onclick = async e => {
  const b = e.target.closest('[data-rsave]'); if (!b || b.textContent === 'Saved') return;
  b.disabled = true;
  try { await saveRecipe({ recipe: found[+b.dataset.rsave] }, 'searchStatus'); }
  catch (err) { failed(err, 'searchStatus'); b.disabled = false; }
};
$('typeForm').onsubmit = async e => {
  e.preventDefault();
  try {
    await saveRecipe({ recipe: { title: $('typeTitle').value, servings: $('typeServes').value, ingredients: $('typeIngredients').value } }, 'typeStatus');
    $('typeForm').reset();
  } catch (err) { failed(err, 'typeStatus'); }
};
$('box').onclick = async e => {
  const add = e.target.closest('[data-radd]');
  if (add) {
    const r = boxRecipe(add.dataset.radd);
    const day = addMealToWeek(r.title, document.querySelector(`[data-rday="${r.id}"]`).value || null, r.id);
    $('boxStatus').textContent = day ? `Added "${r.title}" to ${day}. Build the shopping list on the Plan tab.` : 'Every day already has a dinner. Pick a day to replace.';
    renderRecipes();
    return;
  }
  const del = e.target.closest('[data-rdel]');
  if (del) {
    if (del.dataset.confirm !== '1') { del.dataset.confirm = '1'; del.textContent = 'Tap again to remove'; setTimeout(() => { del.dataset.confirm = ''; del.textContent = 'Remove'; }, 4000); return; }
    try {
      recipeBox = (await api('/api/recipes?id=' + encodeURIComponent(del.dataset.rdel), { method: 'DELETE' })).box;
      for (const id of ['importStatus', 'searchStatus', 'typeStatus']) $(id).textContent = '';
      $('boxStatus').textContent = 'Recipe removed.';
      renderRecipes(); renderDays();
    } catch (err) { failed(err, 'boxStatus'); }
  }
};

// ---------------------------------------------------------------- deals
function renderDeals() {
  if (!deals) return;
  $('refreshDeals').classList.toggle('hide', !deals.sales?.length);
  $('dealMeals').innerHTML = (deals.meals || []).map((m, i) => `
    <section class="card meal">
      <h2>${esc(m.name)}</h2>
      <p style="margin:0 0 8px">${esc(m.description)}</p>
      <p class="amt-line"><b class="save">On sale:</b> ${esc(m.saleItems.join(', '))}</p>
      ${m.otherIngredients.length ? `<p class="amt-line">Also needs: ${esc(m.otherIngredients.join(', '))}</p>` : ''}
      <div class="row" style="margin-top:10px">
        <select data-day-for="${i}" aria-label="Day for ${esc(m.name)}"><option value="">Next open day</option>${DAYS.map(([k, l]) => `<option value="${k}">${l}${week.days[k] ? ' (replace ' + esc(week.days[k]) + ')' : ''}</option>`).join('')}</select>
        <button type="button" data-add="${i}">Add to plan</button>
      </div>
    </section>`).join('');
  $('dealSales').innerHTML = (deals.sales || []).map(s => `<li><span>${esc(s.product)}<span class="amt-line">${esc(s.size)}</span></span><span class="save">${money(s.price)}<s class="muted">${money(s.regular)}</s></span></li>`).join('');
  $('dealSalesCard').classList.toggle('hide', !deals.sales?.length);
}
async function loadDeals(refresh) {
  $('findDeals').disabled = true; $('refreshDeals').disabled = true;
  $('dealStatus').textContent = 'Checking this week\'s sales at your Kroger and thinking up meals. This takes about 30 to 60 seconds.';
  try {
    deals = await api('/api/deals', { method: 'POST', body: JSON.stringify({ refresh, servings: week.servings || 6 }) });
    renderDeals();
    const n = deals.meals.length, k = deals.sales.length;
    $('dealStatus').textContent = deals.note || `${n} meal idea${n === 1 ? '' : 's'} from ${k} item${k === 1 ? '' : 's'} on sale${deals.cached ? ' (checked earlier today)' : ''}.`;
  } catch (e) {
    if (e.status === 401) return showLogin('Please enter the passcode again.');
    $('dealStatus').textContent = e.message || 'Something went wrong. Try again.';
  } finally {
    $('findDeals').disabled = false; $('refreshDeals').disabled = false;
  }
}
$('findDeals').onclick = () => loadDeals(false);
$('refreshDeals').onclick = () => loadDeals(true);
$('dealMeals').onclick = e => {
  const b = e.target.closest('[data-add]'); if (!b) return;
  const i = +b.dataset.add;
  const day = addMealToWeek(deals.meals[i].name, document.querySelector(`[data-day-for="${i}"]`).value || null);
  b.textContent = day ? `Added to ${day}` : 'Every day is full';
  b.disabled = Boolean(day);
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
code ? start() : showLogin();
}
