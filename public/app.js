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
let settings = { weeklyBudget: 230 };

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
  $('view-settings').classList.add('hide');
  local.set('fms-tab', name);
  if (name === 'shop') renderShop();
  syncWake();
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
    settings = d.settings || settings;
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
    return `<label class="day${r?.image ? ' has-pic' : ''}"><span>${label}</span><span class="dayin"><input data-day="${k}" maxlength="80" placeholder="No dinner planned" value="${esc(week.days[k] || '')}">${r ? `<span class="linked">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy">` : ''}Uses your saved recipe${r.servings ? `, scaled from ${r.servings} servings` : ''}</span>` : ''}</span></label>`;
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

// ---------------------------------------------------------------- list numbers (real prices only)
// Only Kroger prices are live. Other stores' prices are rough estimates, so they never go into
// totals or savings; they only power "often cheaper at ..." hints with a link to check.
const AISLES = ['Produce', 'Meat', 'Dairy and eggs', 'Bakery', 'Pantry', 'Frozen', 'Other'];
const priceOf = (it, s) => { const v = it.prices && it.prices[s]; return typeof v === 'number' && v > 0 ? v : null; };
const skipped = it => shop.skip.includes(it.name);
const inCart = it => shop.checked.includes(it.name);
const active = () => (plan?.items || []).filter(it => !skipped(it));
const aisleOf = it => (AISLES.includes(it.category) ? it.category : 'Other');
// What an item costs at Kroger (live when matched); if Kroger doesn't usually carry it, the lowest estimate.
function itemPrice(it) {
  const k = priceOf(it, 'Kroger');
  if (k !== null) return { price: k, live: Boolean(it.live) };
  const ps = STORES.map(s => priceOf(it, s)).filter(v => v !== null);
  return { price: ps.length ? Math.min(...ps) : 0, live: false };
}
const saleSaving = it => (it.live?.onSale ? Math.max(0, (it.live.regular - it.live.price) * (it.quantity || 1)) : 0);
function listNumbers(items = active()) {
  const sales = items.filter(it => saleSaving(it) > 0);
  return {
    total: items.reduce((a, it) => a + itemPrice(it).price, 0),
    live: items.filter(it => it.live).length,
    count: items.length,
    sale: sales.reduce((a, it) => a + saleSaving(it), 0),
    saleCount: sales.length,
  };
}
const weeklyBudget = () => Number(settings.weeklyBudget) || 0;
function budgetLine(amount) {
  const b = weeklyBudget();
  if (!b) return { pct: 0, over: false, text: 'Set a weekly budget in Settings to see how this week compares.' };
  const left = b - amount;
  return {
    pct: Math.min(100, (amount / b) * 100),
    over: left < 0,
    text: left >= 0 ? `${money(amount)} of your ${money(b)} weekly budget · ${money(left)} left` : `${money(-left)} over your ${money(b)} weekly budget`,
  };
}

function render() {
  if (!plan) return;
  const n = listNumbers();
  $('sumTotal').textContent = money(n.total);
  $('sumWhere').textContent = n.count && n.live === n.count ? 'at Kroger' : n.live ? 'at Kroger, a few prices estimated' : 'estimated at Kroger';
  $('sumSale').classList.toggle('hide', !n.sale);
  $('sumSale').textContent = `Kroger sales save you ${money(n.sale)} on ${n.saleCount} item${n.saleCount === 1 ? '' : 's'} this week.`;
  const bl = budgetLine(n.total);
  $('budgetFill').style.width = bl.pct.toFixed(1) + '%';
  $('budgetBox').classList.toggle('over', bl.over);
  $('budgetText').textContent = bl.text;
  const storeName = plan.krogerStore?.name && plan.krogerStore.name !== 'Set in Vercel' ? plan.krogerStore.name : 'your Kroger store';
  const have = plan.items.length - n.count;
  $('priceNote').textContent = (n.live
    ? `Live prices from ${storeName} for ${n.live} of ${n.count} items, sale prices included.`
    : (plan.krogerStatus ? plan.krogerStatus + ' ' : '') + 'These are estimates of typical Kroger prices.')
    + (have ? ` ${have} item${have === 1 ? '' : 's'} you already have ${have === 1 ? 'isn\'t' : 'aren\'t'} counted.` : '');
  $('openList').textContent = `Open shopping list · ${n.count} item${n.count === 1 ? '' : 's'}`;
  const used = (plan.recipes || []).filter(r => r.title);
  $('recipeNote').textContent = used.length ? 'Recipes used: ' + used.map(r => `${r.meal} (${r.chosen ? 'your saved recipe: ' : ''}${r.title}, ${r.source})`).join('; ') + '.' : '';
  $('results').classList.remove('hide');
  renderShop();
}
$('openList').onclick = () => showTab('shop');

// ---------------------------------------------------------------- links, coupons
const short = s => (s === "Sam's Club" ? "Sam's" : s);
const storeLink = (s, it, label) => `<a href="${esc(FMS.searchUrl(s, it))}" target="_blank" rel="noopener" aria-label="Check ${esc(it.name)} at ${esc(s)}">${esc(label)}</a>`;
const couponLinks = it => FMS.COUPON_SITES.map(site => `<a href="${esc(FMS.couponUrl(site, it))}" target="_blank" rel="noopener" aria-label="Find coupons for ${esc(it.name)} on ${esc(site)}">${esc(site)}</a>`).join('');
const savingsLinks = stores => FMS.SAVINGS.filter(x => !stores || stores.includes(x.store))
  .map(x => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.label)}</a>`).join('');

// ---------------------------------------------------------------- shop (the list, built for the store aisle)
function itemRow(it, i, done) {
  const p = itemPrice(it);
  const hint = FMS.cheaperElsewhere(it, STORES, priceOf);
  const hintText = !hint ? '' : hint.gap === null ? `Kroger may not carry this. Try ${hint.store}.` : `Often cheaper at ${hint.store}`;
  const checks = STORES.filter(s => priceOf(it, s) !== null).map(s => storeLink(s, it, short(s))).join('');
  return `<li class="it${done ? ' done' : ''}">
    <label class="tap"><input type="checkbox" data-n="${i}" ${done ? 'checked' : ''} aria-label="${esc(it.name)} in the cart">
      <span class="txt"><span class="nm">${esc(it.name)}</span><span class="amt-line">${esc(it.amount)}${it.meals?.length ? ' · ' + esc(it.meals.join(', ')) : ''}</span>${hintText && !done ? `<span class="hint">${esc(hintText)}</span>` : ''}</span>
      <span class="pr">${money(p.price)}${it.live?.onSale ? '<span class="tag">Sale</span>' : ''}${p.live ? '' : '<span class="est">est.</span>'}</span></label>
    <button type="button" class="more" data-more="${i}" aria-expanded="false" aria-controls="more-${i}" aria-label="More about ${esc(it.name)}">⋯</button>
    <div class="morebox hide" id="more-${i}">
      ${it.live ? `<p>Kroger item: ${esc(it.live.product)}${it.live.size ? ', ' + esc(it.live.size) : ''}${it.live.onSale ? ` · on sale, was ${money(it.live.regular)}` : ''}</p>` : ''}
      ${hint && hint.gap !== null ? `<p>Rough estimate at ${esc(hint.store)}: about ${money(hint.price)}. Check the real price before you go.</p>` : ''}
      <p class="checks">Check price: ${checks}</p>
      <p class="checks">Coupons: ${couponLinks(it)}</p>
      <button type="button" data-have="${i}">Already have it</button>
    </div></li>`;
}
function renderShop() {
  if (!plan) { $('shopBody').classList.add('hide'); $('shopSub').textContent = 'Build a list on the Plan tab first.'; return; }
  $('shopBody').classList.remove('hide');
  const meals = Array.isArray(plan.meals) ? plan.meals.join(', ') : plan.meals;
  $('shopSub').textContent = `For: ${meals}. Tap items as they go in the cart.`;
  const rows = plan.items.map((it, i) => ({ it, i }));
  const act = rows.filter(x => !skipped(x.it));
  $('shopGroups').innerHTML = AISLES.map(a => {
    const xs = act.filter(x => aisleOf(x.it) === a);
    if (!xs.length) return '';
    const todo = xs.filter(x => !inCart(x.it)), done = xs.filter(x => inCart(x.it));
    return `<section class="card aisle-card"><h2>${esc(a)} <span class="count">${todo.length ? `${todo.length} left` : 'all in the cart'}</span></h2><ul class="aisle">${
      todo.map(x => itemRow(x.it, x.i, false)).join('') + done.map(x => itemRow(x.it, x.i, true)).join('')}</ul></section>`;
  }).join('');
  const have = rows.filter(x => skipped(x.it));
  $('haveCard').classList.toggle('hide', !have.length);
  $('haveTitle').textContent = `Already have (${have.length})`;
  $('haveList').innerHTML = have.map(x => `<li class="it have"><span class="nm">${esc(x.it.name)}</span><button type="button" class="link" data-need="${x.i}">Need it after all</button></li>`).join('');

  const n = listNumbers();
  const cartItems = act.filter(x => inCart(x.it)).map(x => x.it);
  const cart = cartItems.reduce((a, it) => a + itemPrice(it).price, 0);
  $('cartTotal').textContent = `${money(cart)} in the cart`;
  $('cartOf').textContent = `of ${money(n.total)}` + (weeklyBudget() ? ` · budget ${money(weeklyBudget())}` : '');
  $('progressBar').style.width = n.count ? `${((cartItems.length / n.count) * 100).toFixed(0)}%` : '0%';
  $('progressText').textContent = n.count ? `${cartItems.length} of ${n.count} items in the cart` : 'Nothing left to buy.';

  const compare = FMS.worthComparing(active(), STORES, priceOf);
  $('compareBox').classList.toggle('hide', !compare.length);
  $('gaps').innerHTML = compare.map(({ item, hint }) => `<li><span><span class="nm">${esc(item.name)}</span>` +
    `<span class="where">Kroger ${money(priceOf(item, 'Kroger'))}${item.live ? '' : ' (est.)'} · often cheaper at ${esc(hint.store)} (rough estimate ${money(hint.price)})</span>` +
    `<span class="checks">Check: ${storeLink(hint.store, item, short(hint.store))}${storeLink('Kroger', item, 'Kroger')}</span></span></li>`).join('');
  const targets = FMS.couponTargets(active(), STORES, priceOf);
  $('couponTargets').textContent = targets.length ? `Worth a coupon search first (your priciest items): ${targets.map(it => FMS.cleanName(it.name)).join(', ')}.` : '';
  $('couponLinks').innerHTML = savingsLinks();
  $('appLinks').innerHTML = FMS.APPS.map(x => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.label)}</a>`).join('');
  $('tips').innerHTML = (plan.tips || []).map(x => `<li>${esc(x)}</li>`).join('');
  $('tipsBox').classList.toggle('hide', !(plan.tips || []).length);
  $('beforeSub').textContent = compare.length ? `${compare.length} price${compare.length === 1 ? '' : 's'} worth comparing, plus coupons` : 'Coupons and weekly ads';
}
const nameAt = i => plan.items[+i].name;
$('shopGroups').onchange = e => {
  const c = e.target.closest('[data-n]'); if (!c) return;
  const name = nameAt(c.dataset.n);
  shop.checked = c.checked ? [...new Set([...shop.checked, name])] : shop.checked.filter(n => n !== name);
  renderShop(); saveSoon('shop', { shop }, 400);
};
$('shopGroups').onclick = e => {
  const more = e.target.closest('[data-more]');
  if (more) {
    const box = $('more-' + more.dataset.more);
    const open = box.classList.toggle('hide') === false;
    more.setAttribute('aria-expanded', String(open));
    return;
  }
  const have = e.target.closest('[data-have]');
  if (have) {
    shop.skip = [...new Set([...shop.skip, nameAt(have.dataset.have)])];
    render(); saveSoon('shop', { shop }, 400);
  }
};
$('haveList').onclick = e => {
  const b = e.target.closest('[data-need]'); if (!b) return;
  const name = nameAt(b.dataset.need);
  shop.skip = shop.skip.filter(n => n !== name);
  render(); saveSoon('shop', { shop }, 400);
};
$('clearChecks').onclick = () => { shop.checked = []; renderShop(); save({ shop }); };
$('copy').onclick = async () => {
  const text = AISLES.map(a => {
    const its = active().filter(it => aisleOf(it) === a && !inCart(it));
    return its.length ? `${a}\n` + its.map(it => `- ${it.name}, ${it.amount}`).join('\n') : '';
  }).filter(Boolean).join('\n\n');
  try { await navigator.clipboard.writeText(text); $('copy').textContent = 'Copied'; }
  catch { $('copy').textContent = 'Copy not allowed here'; }
  setTimeout(() => { $('copy').textContent = 'Copy list'; }, 2000);
};

// Keep the phone's screen on while the Shop tab is open (if the phone allows it).
let wakeLock = null;
const wakeWanted = () => local.get('fms-wake') !== '0';
async function syncWake() {
  const want = wakeWanted() && !$('view-shop').classList.contains('hide') && document.visibilityState === 'visible';
  if (want && !wakeLock && 'wakeLock' in navigator) {
    try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    catch { wakeLock = null; }
  } else if (!want && wakeLock) {
    wakeLock.release().catch(() => {}); wakeLock = null;
  }
}
$('wake').checked = wakeWanted();
if (!('wakeLock' in navigator)) $('wakeRow').classList.add('hide');
$('wake').onchange = () => { local.set('fms-wake', $('wake').checked ? '1' : '0'); syncWake(); };
document.addEventListener('visibilitychange', syncWake);

// ---------------------------------------------------------------- settings
function openSettings() {
  for (const t of TABS) { $('tab-' + t).setAttribute('aria-selected', 'false'); $('view-' + t).classList.add('hide'); }
  $('view-settings').classList.remove('hide');
  $('budgetIn').value = weeklyBudget() || '';
  $('budgetStatus').textContent = '';
  syncWake(); window.scrollTo(0, 0);
}
$('openSettings').onclick = openSettings;
$('closeSettings').onclick = () => showTab('plan');
$('budgetSave').onclick = () => {
  const v = Math.round(Number($('budgetIn').value) || 0);
  if (v < 0 || v > 5000) { $('budgetStatus').textContent = 'Enter an amount between $0 and $5,000.'; return; }
  settings.weeklyBudget = v;
  save({ settings });
  $('budgetStatus').textContent = v ? `Saved. Each list is compared with ${money(v)} a week.` : 'Budget turned off.';
  render();
};
$('budgetIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('budgetSave').click(); } });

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
// A photo that fails to load is just hidden.
document.addEventListener('error', e => { if (e.target.tagName === 'IMG') e.target.remove(); }, true);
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
  return `<li class="recipe${r.image ? ' has-pic' : ''}">${r.image ? `<img class="pic" src="${esc(r.image)}" alt="" loading="lazy">` : ''}<span class="nm">${esc(r.title)}</span>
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
