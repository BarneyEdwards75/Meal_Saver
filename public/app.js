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
let lastWeek = null;
let staples = [];
let krogerAccount = { connected: false };

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'x-family-code': code, ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = data.error || `Error ${res.status}`;
    if (data.resetsAt) msg += ` It starts over at ${new Date(data.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} today.`;
    const e = new Error(msg); e.status = res.status; e.detail = data.detail || null; throw e;
  }
  return data;
}
const save = body => api('/api/data', { method: 'POST', body: JSON.stringify(body) }).catch(() => { $('status').textContent = 'Could not save. Check the connection.'; });
const timers = {};
// An error for the family, with the technical detail tucked away for Barney.
const showError = (id, e) => {
  $(id).innerHTML = esc(e.message || 'Something went wrong. Try again.') +
    (e.detail ? ` <details class="info inline"><summary>Details</summary><span class="note">${esc(e.detail)}</span></details>` : '');
};

// "Removed. Undo" message. done() runs when it goes away without Undo.
let toastTimer = null, toastUndo = null, toastDone = null;
function finishToast() {
  clearTimeout(toastTimer);
  const d = toastDone; toastDone = toastUndo = null;
  $('toast').classList.add('hide');
  d?.();
}
function toast(text, { undo, done, ms = 6000 } = {}) {
  finishToast();
  $('toastText').textContent = text;
  $('toastUndo').classList.toggle('hide', !undo);
  toastUndo = undo || null; toastDone = done || null;
  $('toast').classList.remove('hide');
  toastTimer = setTimeout(finishToast, ms);
}
$('toastUndo').onclick = () => { clearTimeout(toastTimer); const u = toastUndo; toastDone = toastUndo = null; $('toast').classList.add('hide'); u?.(); };
window.addEventListener('pagehide', finishToast);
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
  local.set('fms-welcomed', '1');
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
    lastWeek = d.lastWeek || null;
    staples = d.staples || [];
    shop = d.shop || shop;
    $('login').classList.add('hide'); $('app').classList.remove('hide');
    renderDays(); renderFavs(); renderPantry(); renderKroger(); renderStaples();
    if (krogerConfigured) api('/api/kroger-cart').then(d => { krogerAccount = d; renderKrogerAccount(); renderShop(); }).catch(() => {});
    $('serv').textContent = week.servings || 6;
    if (d.latest && Array.isArray(d.latest.items)) {
      plan = d.latest;
      render();
      $('status').textContent = 'Showing the last list built.';
    }
    $('famServ').textContent = week.servings || 6;
    // A recipe shared to the app from another app (Share > Meal Saver) or a link like /?url=...
    const shared = sharedLink();
    const kr = new URLSearchParams(location.search).get('kroger');
    if (kr) {
      // Back from Kroger's sign-in page.
      history.replaceState(null, '', '/');
      showTab('shop');
      toast({ connected: 'Kroger account connected. You can send the list to your Kroger cart now.', declined: 'Kroger sign-in was canceled.', expired: 'That Kroger sign-in took too long. Tap Connect again.' }[kr] || 'Kroger sign-in didn\'t finish. Tap Connect again.', { ms: 8000 });
    } else if (shared) {
      history.replaceState(null, '', '/');
      showTab('recipes');
      $('recipeFind').value = shared;
      findRecipe(shared);
    } else if (!krogerStore && !plan && !hasMeals(week) && local.get('fms-welcomed') !== '1') {
      openSettings(true); // first time: a short setup
    } else {
      showTab(local.get('fms-tab') || 'plan');
    }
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
    const i = DAYS.findIndex(([d]) => d === k), date = dayDate(i);
    const today = sameDay(date, new Date());
    return `<label class="day${today ? ' today' : ''}"><span class="dname">${label}<small class="date">${today ? 'Today' : fmtDay(date)}</small></span><span class="dayin"><input data-day="${k}" maxlength="80" placeholder="No dinner planned" value="${esc(week.days[k] || '')}">${r ? `<span class="linked">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy">` : ''}Uses your saved recipe${r.servings ? `, scaled from ${r.servings} servings` : ''}</span>` : ''}</span><button type="button" class="pick" data-pick="${k}" aria-label="Choose a dinner for ${label}">${PICK_ICON}</button></label>`;
  }).join('');
  renderRepeat();
  renderWeekBar();
}
const PICK_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
// ---- which week: week.start is that week's Monday (YYYY-MM-DD, local time)
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fromIso = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const sameDay = (a, b) => isoDay(a) === isoDay(b);
const fmtDay = d => d.toLocaleDateString([], { month: 'short', day: 'numeric' });
const addDays = (s, n) => { const d = fromIso(s); d.setDate(d.getDate() + n); return isoDay(d); };
// This week's Monday; on Saturday and Sunday, the coming Monday (that's when the planning happens).
function upcomingMonday() {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const sinceMon = (t.getDay() + 6) % 7;
  t.setDate(t.getDate() - sinceMon + (sinceMon >= 5 ? 7 : 0));
  return isoDay(t);
}
const weekStart = () => week.start || upcomingMonday();
const dayDate = i => fromIso(addDays(weekStart(), i));
const weekRange = start => `${fmtDay(fromIso(start))} – ${fmtDay(fromIso(addDays(start, 6)))}`;
function renderWeekBar() {
  $('weekLabel').textContent = weekRange(weekStart());
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const thisMon = isoDay(new Date(t.getFullYear(), t.getMonth(), t.getDate() - ((t.getDay() + 6) % 7)));
  const diff = Math.round((fromIso(weekStart()) - fromIso(thisMon)) / 864e5 / 7);
  $('weekTag').textContent = diff === 0 ? 'This week' : diff === 1 ? 'Next week' : diff === -1 ? 'Last week' : '';
}
function moveWeek(n) { week.start = addDays(weekStart(), 7 * n); renderDays(); save({ week }); }
$('prevWeek').onclick = () => moveWeek(-1);
$('nextWeek').onclick = () => moveWeek(1);
const hasMeals = w => Boolean(w && Object.values(w.days || {}).some(v => String(v || '').trim()));
function renderRepeat() { $('repeatWeek').classList.toggle('hide', !(hasMeals(lastWeek) && !hasMeals(week))); }

// ---- the day sheet: pick a dinner from the recipe box, favorites or this week's sale meals
let pickDay = null;
function openPick(k) {
  pickDay = k;
  const label = DAYS.find(([d]) => d === k)[1];
  $('pick-h').textContent = `Dinner for ${label}`;
  const sec = (title, html) => (html ? `<h3 class="sub-h">${title}</h3>${html}` : '');
  const box = recipeBox.length
    ? `<div class="pick-list">${recipeBox.map(r => `<button type="button" data-pr="${esc(r.id)}">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy">` : '<span class="nopic" aria-hidden="true"></span>'}<span>${esc(r.title)}${r.servings ? `<small>Serves ${r.servings}</small>` : ''}</span></button>`).join('')}</div>`
    : '<p class="muted">Recipes you save on the Recipes tab show up here.</p>';
  const fav = favs.length ? `<div class="row">${favs.map((f, i) => `<button type="button" class="chip" data-pf="${i}">${esc(f)}</button>`).join('')}</div>` : '';
  const deal = deals?.meals?.length ? `<div class="row">${deals.meals.map((m, i) => `<button type="button" class="chip" data-pd="${i}">${esc(m.name)}</button>`).join('')}</div>` : '';
  $('pickBody').innerHTML = sec('From your recipe box', box) + sec('Favorites', fav) + sec('From this week\'s sales', deal) +
    (week.days[k] ? `<p style="margin-top:16px"><button type="button" class="link" data-pclear="1">Clear ${label}</button></p>` : '');
  $('pickSheet').showModal();
}
$('days').addEventListener('click', e => { const b = e.target.closest('[data-pick]'); if (b) { e.preventDefault(); openPick(b.dataset.pick); } });
$('pickClose').onclick = () => $('pickSheet').close();
$('pickSheet').onclick = e => { if (e.target === $('pickSheet')) $('pickSheet').close(); };
$('pickBody').onclick = e => {
  const k = pickDay, label = DAYS.find(([d]) => d === k)[1];
  const r = e.target.closest('[data-pr]'), f = e.target.closest('[data-pf]'), d = e.target.closest('[data-pd]'), c = e.target.closest('[data-pclear]');
  if (r) { const rec = boxRecipe(r.dataset.pr); addMealToWeek(rec.title, k, rec.id); }
  else if (f) addMealToWeek(favs[+f.dataset.pf], k);
  else if (d) addMealToWeek(deals.meals[+d.dataset.pd].name, k);
  else if (c) { week.days[k] = ''; delete week.recipes[k]; renderDays(); save({ week }); }
  else return;
  $('pickSheet').close();
  $('status').textContent = c ? `${label} cleared.` : `Added to ${label}.`;
};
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
const setServ = n => { week.servings = Math.min(20, Math.max(1, n)); $('serv').textContent = week.servings; $('famServ').textContent = week.servings; saveSoon('week', { week }); };
$('famMinus').onclick = () => setServ((week.servings || 6) - 1);
$('famPlus').onclick = () => setServ((week.servings || 6) + 1);
$('minus').onclick = () => setServ((week.servings || 6) - 1);
$('plus').onclick = () => setServ((week.servings || 6) + 1);
$('newWeek').onclick = () => {
  if (!hasMeals(week)) { $('status').textContent = 'The week is already empty.'; return; }
  const before = { week: structuredClone(week), lastWeek };
  lastWeek = structuredClone(week);
  const next = upcomingMonday() > weekStart() ? upcomingMonday() : addDays(weekStart(), 7);
  week = { days: {}, recipes: {}, start: next, servings: week.servings || 6 };
  renderDays(); save({ week, lastWeek });
  $('status').textContent = '';
  toast(`New week: ${weekRange(next)}. Last week is saved.`, { undo: () => { week = before.week; lastWeek = before.lastWeek; renderDays(); save({ week, lastWeek }); } });
};
$('repeatWeek').onclick = () => {
  week = { ...structuredClone(lastWeek), start: weekStart(), servings: week.servings || lastWeek.servings || 6 };
  week.recipes = week.recipes || {};
  renderDays(); save({ week });
  toast('Last week\'s dinners are back.', { undo: () => { week = { days: {}, recipes: {}, start: week.start, servings: week.servings }; renderDays(); save({ week }); } });
};

// ---------------------------------------------------------------- favorites
function renderFavs() {
  $('favs').innerHTML = favs.length
    ? '<span class="muted" style="width:100%">Tap a favorite to add it to the next open day:</span>' + favs.map((f, i) => `<button type="button" class="chip" data-i="${i}">${esc(f)}<span class="x" data-del="${i}" aria-label="Remove ${esc(f)}">×</span></button>`).join('')
    : '<span class="muted">Saved favorites show up here.</span>';
}
$('favs').onclick = e => {
  const del = e.target.closest('[data-del]');
  if (del) {
    const i = +del.dataset.del, [gone] = favs.splice(i, 1);
    renderFavs(); save({ favorites: favs });
    toast(`Removed "${gone}" from favorites.`, { undo: () => { favs.splice(i, 0, gone); renderFavs(); save({ favorites: favs }); } });
    return;
  }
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

// ---------------------------------------------------------------- weekly staples
const STAPLE_IDEAS = [['Milk', '2 gallons'], ['Bread', '2 loaves'], ['Eggs', '2 dozen'], ['Cereal', '3 boxes'], ['Bananas', '2 bunches'], ['Apples', '3 lb bag'],
  ['Peanut butter', '1 jar'], ['Lunch meat', '2 lb'], ['Sliced cheese', '2 packs'], ['Yogurt', '12 cups'], ['Coffee', ''], ['Paper towels', '']];
function renderStaples() {
  $('staples').innerHTML = staples.length
    ? staples.map((x, i) => `<button type="button" class="chip" data-st="${i}" aria-label="Remove ${esc(x.name)}">${x.kroger ? '<span class="ktag">Kroger</span>' : ''}${esc(x.name)}${x.amount ? ` <span class="muted">· ${esc(x.amount)}</span>` : ''}<span class="x">×</span></button>`).join('')
    : '<span class="muted">Nothing yet. Tap an idea below or add your own.</span>';
  const have = new Set(staples.map(x => x.name.toLowerCase()));
  const ideas = STAPLE_IDEAS.filter(([n]) => !have.has(n.toLowerCase()));
  $('stapleIdeas').innerHTML = ideas.length ? '<span class="muted" style="width:100%">Ideas:</span>' + ideas.map(([n, a]) => `<button type="button" class="chip" data-idea="${esc(n)}" data-amt="${esc(a)}">+ ${esc(n)}</button>`).join('') : '';
  $('staplesRow').classList.toggle('hide', !staples.length);
  $('staplesLabel').textContent = `Add weekly staples (${staples.length} item${staples.length === 1 ? '' : 's'})`;
}
function addStaple(name, amount, kroger = false) {
  name = name.trim(); amount = (amount || '').trim();
  if (!name) return;
  const i = staples.findIndex(x => x.name.toLowerCase() === name.toLowerCase());
  if (i >= 0) { staples[i].amount = amount || staples[i].amount; staples[i].kroger = kroger || staples[i].kroger; } else staples.push({ name, amount, kroger });
  renderStaples(); save({ staples });
}
$('stapleAdd').onclick = () => { addStaple($('stapleName').value, $('stapleAmt').value); $('stapleName').value = ''; $('stapleAmt').value = ''; $('stapleName').focus(); };
for (const id of ['stapleName', 'stapleAmt']) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('stapleAdd').click(); } });
// Look the item up at the family's Kroger and pick the exact product.
let krogerFound = [];
$('stapleFind').onclick = async () => {
  const q = $('stapleName').value.trim();
  if (!q) { $('stapleStatus').textContent = 'Type what to look for first, like milk.'; return; }
  $('stapleFind').disabled = true; $('stapleStatus').textContent = 'Looking at Kroger…'; $('stapleProducts').innerHTML = '';
  try {
    const d = await api('/api/kroger-search?q=' + encodeURIComponent(q));
    krogerFound = d.products || [];
    $('stapleStatus').textContent = krogerFound.length ? `${krogerFound.length} at ${d.store}, today's prices. Tap one to buy it every week.` : `Nothing priced at ${d.store} for that. Try a simpler word.`;
    $('stapleProducts').innerHTML = krogerFound.map((p, i) => `<li><button type="button" data-kp="${i}"><span><span class="nm">${esc(p.product)}</span><span class="amt-line">${esc(p.size)}</span></span><span class="pr">${money(p.price)}${p.onSale ? `<span class="tag">Sale</span><s class="muted">${money(p.regular)}</s>` : ''}</span></button></li>`).join('');
  } catch (e) { failed(e, 'stapleStatus'); }
  finally { $('stapleFind').disabled = false; }
};
$('stapleProducts').onclick = e => {
  const b = e.target.closest('[data-kp]'); if (!b) return;
  const p = krogerFound[+b.dataset.kp];
  const amount = $('stapleAmt').value.trim() || (p.size ? `1 × ${p.size}` : '1');
  addStaple(p.product, amount, true);
  $('stapleProducts').innerHTML = ''; $('stapleName').value = ''; $('stapleAmt').value = '';
  $('stapleStatus').textContent = `Added ${p.product} (${amount} a week).`;
};
$('stapleIdeas').onclick = e => { const b = e.target.closest('[data-idea]'); if (b) addStaple(b.dataset.idea, b.dataset.amt); };
$('staples').onclick = e => {
  const b = e.target.closest('[data-st]'); if (!b) return;
  const i = +b.dataset.st, [gone] = staples.splice(i, 1);
  renderStaples(); save({ staples });
  toast(`Removed ${gone.name} from your weekly staples.`, { undo: () => { staples.splice(i, 0, gone); renderStaples(); save({ staples }); } });
};
$('useStaples').checked = local.get('fms-staples') !== '0';
$('useStaples').onchange = () => local.set('fms-staples', $('useStaples').checked ? '1' : '0');
$('editStaples').onclick = () => { openSettings(false); $('staplesCard').scrollIntoView(); };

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
// The store she buys each item at: Kroger unless she picked another one on the Shop tab.
const storeOf = it => (STORES.includes(shop.stores?.[it.name]) ? shop.stores[it.name] : 'Kroger');
// What an item costs at its store. Only Kroger prices are live; others are rough estimates.
// If the store doesn't usually carry it, the lowest estimate anywhere stands in.
function itemPrice(it) {
  const st = storeOf(it), v = priceOf(it, st);
  if (v !== null) return { price: v, live: st === 'Kroger' && Boolean(it.live), store: st };
  const ps = STORES.map(s => priceOf(it, s)).filter(x => x !== null);
  return { price: ps.length ? Math.min(...ps) : 0, live: false, store: st };
}
// Kroger's sale only counts when the item is bought at Kroger.
const saleSaving = it => (it.live?.onSale && storeOf(it) === 'Kroger' ? Math.max(0, (it.live.regular - it.live.price) * (it.quantity || 1)) : 0);
const storesUsed = items => STORES.filter(s => items.some(it => storeOf(it) === s));
function listNumbers(items = active()) {
  const sales = items.filter(it => saleSaving(it) > 0);
  return {
    total: items.reduce((a, it) => a + itemPrice(it).price, 0),
    live: items.filter(it => itemPrice(it).live).length,
    stores: storesUsed(items),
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
  const where = n.stores.length ? n.stores.join(n.stores.length === 2 ? ' and ' : ', ') : 'Kroger';
  $('sumWhere').textContent = n.count && n.live === n.count ? `at ${where}` : n.live ? `at ${where}, some prices estimated` : `estimated at ${where}`;
  $('sumSale').classList.toggle('hide', !n.sale);
  $('sumSale').textContent = `Kroger sales save you ${money(n.sale)} on ${n.saleCount} item${n.saleCount === 1 ? '' : 's'} this week.`;
  const bl = budgetLine(n.total);
  $('budgetFill').style.width = bl.pct.toFixed(1) + '%';
  $('budgetBox').classList.toggle('over', bl.over);
  $('budgetText').textContent = bl.text;
  const storeName = plan.krogerStore?.name && plan.krogerStore.name !== 'Set in Vercel' ? plan.krogerStore.name : 'your Kroger store';
  const have = plan.items.length - n.count;
  $('priceNote').textContent = (n.live
    ? `Live prices from ${storeName} for ${n.live} of ${n.count} items, sale prices included.${n.stores.some(s => s !== 'Kroger') ? ' Prices at other stores are rough estimates.' : ''}`
    : (plan.krogerStatus ? plan.krogerStatus + ' ' : '') + 'These are estimates of typical Kroger prices.')
    + (have ? ` ${have} item${have === 1 ? '' : 's'} you already have ${have === 1 ? 'isn\'t' : 'aren\'t'} counted.` : '');
  $('openList').textContent = `Open shopping list · ${n.count} item${n.count === 1 ? '' : 's'}`;
  $('sum-h').textContent = plan.weekStart ? `Shopping list for ${weekRange(plan.weekStart)}` : 'Shopping list';
  const used = (plan.recipes || []).filter(r => r.title);
  $('recipeNote').textContent = used.map(r => `${r.meal}: ${r.chosen ? 'your saved recipe, ' : ''}${r.title} (${r.source})`).join('; ') + '.';
  $('recipeInfo').classList.toggle('hide', !used.length);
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
  const st = storeOf(it);
  const hint = st === 'Kroger' ? FMS.cheaperElsewhere(it, STORES, priceOf) : null;
  const hintText = !hint ? '' : hint.gap === null ? `Kroger may not carry this. Try ${hint.store}.` : `Often cheaper at ${hint.store}`;
  // Short labels so the picker fits on a phone: "Kroger · $9.98", "Sam's · $3.50 est.", "Publix · no price".
  const opt = s => { const v = priceOf(it, s); const label = v === null ? `${short(s)} · no price` : `${short(s)} · ${money(v)}${s === 'Kroger' && it.live ? '' : ' est.'}`; return `<option value="${esc(s)}"${s === st ? ' selected' : ''}>${esc(label)}</option>`; };
  const picker = done ? `<span class="amt-line">At ${esc(st)}</span>` : `<span class="storepick"><select data-store="${i}" aria-label="Store for ${esc(it.name)}">${STORES.map(opt).join('')}</select></span>`;
  const checks = STORES.filter(s => priceOf(it, s) !== null).map(s => storeLink(s, it, short(s))).join('');
  return `<li class="it${done ? ' done' : ''}">
    <label class="tap"><input type="checkbox" data-n="${i}" ${done ? 'checked' : ''} aria-label="${esc(it.name)} in the cart">
      <span class="txt"><span class="nm">${esc(it.name)}</span><span class="amt-line">${esc(it.amount)}${it.meals?.length ? ' · ' + esc(it.meals.join(', ')) : ''}</span>${picker}${hintText && !done ? `<span class="hint">${esc(hintText)}</span>` : ''}${done ? '' : `<button type="button" class="linkish" data-more="${i}" aria-expanded="false" aria-controls="more-${i}">Check prices &amp; coupons</button>`}</span>
      <span class="pr">${money(p.price)}${it.live?.onSale ? '<span class="tag">Sale</span>' : ''}${p.live ? '' : '<span class="est">est.</span>'}</span></label>
    <button type="button" class="more" data-more="${i}" aria-expanded="false" aria-controls="more-${i}" aria-label="Prices, coupons and more for ${esc(it.name)}">⋯</button>
    <div class="morebox hide" id="more-${i}">
      ${it.live && st === 'Kroger' ? `<p>Kroger item: ${esc(it.live.product)}${it.live.size ? ', ' + esc(it.live.size) : ''}${it.live.onSale ? ` · on sale, was ${money(it.live.regular)}` : ''}</p>` : ''}
      ${hint && hint.gap !== null ? `<p>Rough estimate at ${esc(hint.store)}: about ${money(hint.price)}. Check the real price before you go.</p>` : ''}
      <p class="checks">Check price: ${checks}</p>
      <p class="checks">Coupons: ${couponLinks(it)}</p>
      <button type="button" data-have="${i}">Already have it</button>
    </div></li>`;
}
function renderShop() {
  if (!plan) { $('shopBody').classList.add('hide'); $('shopSub').textContent = 'Build a list on the Plan tab first.'; return; }
  $('shopBody').classList.remove('hide');
  const meals = [...(Array.isArray(plan.meals) ? plan.meals : [plan.meals]).filter(Boolean), ...(plan.items.some(it => it.meals?.includes('Weekly staples')) ? ['weekly staples'] : [])].join(', ');
  $('shopSub').textContent = `${plan.weekStart ? `Week of ${weekRange(plan.weekStart)}. ` : ''}For: ${meals || 'this week'}. Tap items as they go in the cart.`;
  const rows = plan.items.map((it, i) => ({ it, i }));
  const act = rows.filter(x => !skipped(x.it));
  // One section per store (when more than one is used), each grouped by aisle.
  const used = storesUsed(act.map(x => x.it));
  const aisleCards = xs => AISLES.map(a => {
    const ys = xs.filter(x => aisleOf(x.it) === a);
    if (!ys.length) return '';
    const todo = ys.filter(x => !inCart(x.it)), done = ys.filter(x => inCart(x.it));
    return `<section class="card aisle-card"><h2>${esc(a)} <span class="count">${todo.length ? `${todo.length} left` : 'all in the cart'}</span></h2><ul class="aisle">${
      todo.map(x => itemRow(x.it, x.i, false)).join('') + done.map(x => itemRow(x.it, x.i, true)).join('')}</ul></section>`;
  }).join('');
  $('shopGroups').innerHTML = used.length > 1
    ? used.map(st => {
      const xs = act.filter(x => storeOf(x.it) === st);
      const sum = xs.reduce((a, x) => a + itemPrice(x.it).price, 0);
      const left = xs.filter(x => !inCart(x.it)).length;
      return `<div class="store-block" data-store-block="${esc(st)}"><h2 class="store-h">${esc(st)} <span class="count">${xs.length} item${xs.length === 1 ? '' : 's'} · ${st === 'Kroger' ? '' : 'about '}${money(sum)}${left ? '' : ' · done'}</span></h2>${
        savingsLinks([st]) ? `<div class="coupons small">${savingsLinks([st])}</div>` : ''}${aisleCards(xs)}</div>`;
    }).join('')
    : aisleCards(act);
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
  const finished = n.count > 0 && cartItems.length === n.count;
  const justFinished = finished && $('doneCard').classList.contains('hide');
  $('doneCard').classList.toggle('hide', !finished);
  if (justFinished && !$('view-shop').classList.contains('hide')) {
    requestAnimationFrame(() => $('doneCard').scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }));
  }
  if (finished) {
    const b = weeklyBudget();
    $('doneText').textContent = [
      n.sale ? `Kroger sales saved you ${money(n.sale)} this week.` : '',
      b ? (n.total <= b ? `About ${money(n.total)}, ${money(b - n.total)} under your ${money(b)} budget.` : `About ${money(n.total)}, ${money(n.total - b)} over your ${money(b)} budget.`) : `About ${money(n.total)} in all.`,
    ].filter(Boolean).join(' ');
  }

  const compare = FMS.worthComparing(active().filter(it => storeOf(it) === 'Kroger'), STORES, priceOf);
  $('compareBox').classList.toggle('hide', !compare.length);
  $('gaps').innerHTML = compare.map(({ item, hint }) => `<li><span><span class="nm">${esc(item.name)}</span>` +
    `<span class="where">Kroger ${money(priceOf(item, 'Kroger'))}${item.live ? '' : ' (est.)'} · often cheaper at ${esc(hint.store)} (rough estimate ${money(hint.price)})</span>` +
    `<span class="checks">Check: ${storeLink(hint.store, item, short(hint.store))}${storeLink('Kroger', item, 'Kroger')}</span>` +
    `<button type="button" class="move" data-move="${plan.items.indexOf(item)}" data-to="${esc(hint.store)}">Buy at ${esc(short(hint.store))}</button></span></li>`).join('');
  const targets = FMS.couponTargets(active(), STORES, priceOf);
  $('couponTargets').textContent = targets.length ? `Worth a coupon search first (your priciest items): ${targets.map(it => FMS.cleanName(it.name)).join(', ')}.` : '';
  $('couponLinks').innerHTML = savingsLinks();
  $('appLinks').innerHTML = FMS.APPS.map(x => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.label)}</a>`).join('');
  $('tips').innerHTML = (plan.tips || []).map(x => `<li>${esc(x)}</li>`).join('');
  $('tipsBox').classList.toggle('hide', !(plan.tips || []).length);
  renderKrogerCart();
  $('beforeSub').textContent = compare.length ? `${compare.length} price${compare.length === 1 ? '' : 's'} worth comparing, plus coupons` : 'Coupons and weekly ads';
}
const nameAt = i => plan.items[+i].name;
function setStore(i, store) {
  const name = nameAt(i);
  shop.stores = { ...(shop.stores || {}) };
  if (store === 'Kroger') delete shop.stores[name]; else shop.stores[name] = store;
  render(); saveSoon('shop', { shop }, 400);
}
$('gaps').onclick = e => {
  const b = e.target.closest('[data-move]'); if (!b) return;
  setStore(b.dataset.move, b.dataset.to);
  toast(`${nameAt(b.dataset.move)} moved to ${b.dataset.to}.`, { undo: () => setStore(b.dataset.move, 'Kroger') });
};
$('shopGroups').onchange = e => {
  const sel = e.target.closest('[data-store]');
  if (sel) { setStore(sel.dataset.store, sel.value); return; }
  const c = e.target.closest('[data-n]'); if (!c) return;
  const name = nameAt(c.dataset.n);
  shop.checked = c.checked ? [...new Set([...shop.checked, name])] : shop.checked.filter(n => n !== name);
  renderShop(); saveSoon('shop', { shop }, 400);
};
$('shopGroups').onclick = e => {
  const more = e.target.closest('[data-more]');
  if (more) {
    e.preventDefault(); // don't tick the item
    const box = $('more-' + more.dataset.more);
    const open = box.classList.toggle('hide') === false;
    for (const b of document.querySelectorAll(`[data-more="${more.dataset.more}"]`)) b.setAttribute('aria-expanded', String(open));
    const link = document.querySelector(`.linkish[data-more="${more.dataset.more}"]`);
    if (link) link.innerHTML = open ? 'Hide prices &amp; coupons' : 'Check prices &amp; coupons';
    return;
  }
  const have = e.target.closest('[data-have]');
  if (have) {
    const name = nameAt(have.dataset.have);
    shop.skip = [...new Set([...shop.skip, name])];
    render(); saveSoon('shop', { shop }, 400);
    toast(`${name} moved to Already have.`, { undo: () => { shop.skip = shop.skip.filter(n => n !== name); render(); saveSoon('shop', { shop }, 400); } });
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
  const byAisle = items => AISLES.map(a => {
    const its = items.filter(it => aisleOf(it) === a && !inCart(it));
    return its.length ? `${a}\n` + its.map(it => `- ${it.name}, ${it.amount}`).join('\n') : '';
  }).filter(Boolean).join('\n\n');
  const used = storesUsed(active());
  const text = used.length > 1
    ? used.map(st => { const t = byAisle(active().filter(it => storeOf(it) === st)); return t ? `${st.toUpperCase()}\n\n${t}` : ''; }).filter(Boolean).join('\n\n')
    : byAisle(active());
  try { await navigator.clipboard.writeText(text); $('copy').textContent = 'Copied'; }
  catch { $('copy').textContent = 'Copy not allowed here'; }
  setTimeout(() => { $('copy').textContent = 'Copy list'; }, 2000);
};

// ---------------------------------------------------------------- send the Kroger part of the list to the Kroger cart
// Items she'll buy at Kroger that matched an exact Kroger product (the cart needs its UPC).
const krogerItems = () => active().filter(it => storeOf(it) === 'Kroger');
function renderKrogerCart() {
  const its = krogerItems(), ready = its.filter(it => it.live?.upc), missing = its.filter(it => !it.live?.upc);
  $('kcartCard').classList.toggle('hide', !krogerConfigured || !its.length);
  if (!krogerConfigured || !its.length) return;
  const connected = krogerAccount.connected;
  $('kcartConnectRow').classList.toggle('hide', connected);
  $('kcartSendRow').classList.toggle('hide', !connected || !ready.length);
  $('kcartText').textContent = !connected
    ? 'Send the Kroger part of this list to your Kroger cart, then clip coupons and check out in the Kroger app. Connect your Kroger account once to start.'
    : ready.length
      ? `${ready.length} Kroger item${ready.length === 1 ? '' : 's'} ready to add to your Kroger cart. Clip coupons and check out in the Kroger app.`
      : 'Build the list again to send it: this list was made before Kroger cart sending was added.';
  $('kcartSend').textContent = shop.sent ? 'Send again' : `Send ${ready.length} item${ready.length === 1 ? '' : 's'} to Kroger cart`;
  $('kcartMissing').classList.toggle('hide', !missing.length || !connected);
  $('kcartMissing').textContent = missing.length ? `Not matched to an exact Kroger product, so add these in the Kroger app: ${missing.map(it => it.name).join(', ')}.` : '';
  $('kcartOpen').classList.toggle('hide', !shop.sent);
  if (shop.sent && !$('kcartStatus').textContent) $('kcartStatus').textContent = `Sent to your Kroger cart at ${new Date(shop.sent).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Sending again adds the items again.`;
}
$('kcartConnect').onclick = async () => {
  $('kcartConnect').disabled = true;
  try { location.href = (await api('/api/kroger-cart', { method: 'POST', body: JSON.stringify({ connect: true }) })).url; }
  catch (e) { failed(e, 'kcartStatus'); $('kcartConnect').disabled = false; }
};
$('kcartSend').onclick = async () => {
  const ready = krogerItems().filter(it => it.live?.upc);
  $('kcartSend').disabled = true; $('kcartStatus').textContent = 'Adding to your Kroger cart…';
  try {
    const d = await api('/api/kroger-cart', { method: 'POST', body: JSON.stringify({ modality: $('kcartMode').value, items: ready.map(it => ({ upc: it.live.upc, quantity: it.quantity || 1 })) }) });
    shop.sent = new Date().toISOString(); save({ shop });
    $('kcartStatus').textContent = `Added ${d.added} item${d.added === 1 ? '' : 's'} to your Kroger cart for ${$('kcartMode').value === 'DELIVERY' ? 'delivery' : 'pickup'}. Open the Kroger app to clip coupons and check out.`;
    renderKrogerCart();
  } catch (e) {
    if (e.status === 401) { krogerAccount = { connected: false }; renderKrogerAccount(); renderKrogerCart(); }
    failed(e, 'kcartStatus');
  } finally { $('kcartSend').disabled = false; }
};
function renderKrogerAccount() {
  $('kacctRow').classList.toggle('hide', !krogerConfigured);
  $('kacctText').textContent = krogerAccount.connected ? 'Kroger account: connected for sending the list to your cart.' : 'Kroger account: not connected.';
  $('kacctBtn').textContent = krogerAccount.connected ? 'Disconnect' : 'Connect';
}
$('kacctBtn').onclick = async () => {
  if (!krogerAccount.connected) return $('kcartConnect').onclick();
  try { krogerAccount = await api('/api/kroger-cart', { method: 'DELETE' }); renderKrogerAccount(); renderShop(); toast('Kroger account disconnected.'); }
  catch (e) { failed(e, 'krogerNow'); }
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
// welcome: the first-time setup (numbered steps and a Start planning button).
function openSettings(welcome = false) {
  for (const t of TABS) { $('tab-' + t).setAttribute('aria-selected', 'false'); $('view-' + t).classList.add('hide'); }
  $('view-settings').classList.remove('hide');
  $('view-settings').classList.toggle('welcome', welcome);
  $('set-h').textContent = welcome ? 'Welcome to Meal Saver' : 'Settings';
  $('setSub').textContent = welcome ? 'A few quick things and you\'re ready to plan your first week. You can change these any time with the gear on the Plan tab.' : 'These apply to every list.';
  for (const n of document.querySelectorAll('#view-settings .num')) n.classList.toggle('hide', !welcome);
  $('startPlanning').classList.toggle('hide', !welcome);
  $('closeSettings').parentElement.classList.toggle('hide', welcome);
  $('famServ').textContent = week.servings || 6;
  $('budgetIn').value = weeklyBudget() || '';
  $('budgetStatus').textContent = '';
  syncWake(); window.scrollTo(0, 0);
}
$('openSettings').onclick = () => openSettings(false);
$('closeSettings').onclick = () => showTab('plan');
$('startPlanning').onclick = () => { local.set('fms-welcomed', '1'); showTab('plan'); $('days').querySelector('input')?.focus(); };
// The first link in what was shared (some apps put it in the text).
function sharedLink() {
  const q = new URLSearchParams(location.search);
  const all = [q.get('url'), q.get('text'), q.get('title')].filter(Boolean).join(' ');
  return (all.match(/https?:\/\/[^\s]+/) || [])[0] || null;
}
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
// Shows the steps while the list is built (it takes 20 to 60 seconds). Returns stop(ok).
function startSteps() {
  const li = [...$('buildSteps').children], t0 = Date.now();
  li.forEach(x => { x.className = ''; });
  li[0].className = 'now';
  $('buildSteps').classList.remove('hide');
  const tick = () => {
    const sec = Math.round((Date.now() - t0) / 1000);
    if (sec >= 4 && li[0].className === 'now') { li[0].className = 'done'; li[1].className = 'now'; }
    $('status').textContent = `Working on it: ${sec} second${sec === 1 ? '' : 's'} so far. This usually takes 20 to 60 seconds.`;
  };
  tick();
  const timer = setInterval(tick, 1000);
  let stopped = false;
  return okDone => {
    if (stopped) return; stopped = true;
    clearInterval(timer);
    if (okDone) { li.forEach(x => { x.className = 'done'; }); setTimeout(() => $('buildSteps').classList.add('hide'), 1500); }
    else $('buildSteps').classList.add('hide');
  };
}
$('build').onclick = async () => {
  const meals = plannedEntries();
  const withStaples = staples.length > 0 && $('useStaples').checked;
  if (!meals.length && !withStaples) { $('status').textContent = 'Add a meal to at least one day first.'; return; }
  $('build').disabled = true;
  const stop = startSteps();
  let ok = false;
  try {
    if (!week.start) { week.start = weekStart(); save({ week }); }
    plan = await api('/api/plan', { method: 'POST', body: JSON.stringify({ meals, servings: week.servings || 6, staples: withStaples, weekStart: week.start }) });
    ok = true; stop(true);
    shop = { built: plan.built, checked: [], skip: [] };
    render();
    $('status').textContent = `List ready: ${plan.items.length} items. Open the Shop tab when you're at the store.`;
    $('results').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  } catch (e) {
    stop(false);
    if (e.status === 401) return showLogin('Please enter the passcode again.');
    showError('status', e);
  } finally {
    if (!ok) stop(false);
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
  $(statusId).textContent = `Saved "${d.recipe.title}"${d.recipe.servings ? ` (serves ${d.recipe.servings})` : ''} to your recipe box. Pick a day for it there.`;
  return d.recipe;
}
const failed = (e, id) => { if (e.status === 401) return showLogin('Please enter the passcode again.'); showError(id, e); };
// One box: a link imports that recipe, anything else searches.
const looksLikeLink = v => /^https?:\/\//i.test(v) || /^[\w-]+(\.[\w-]+)+\/\S*$/.test(v);
async function findRecipe(v) {
  $('recipeGo').disabled = true;
  try {
    if (looksLikeLink(v)) {
      $('findStatus').textContent = 'Reading the recipe…';
      found = []; renderRecipes();
      await saveRecipe({ url: /^https?:/i.test(v) ? v : 'https://' + v }, 'findStatus');
      $('recipeFind').value = '';
    } else {
      $('findStatus').textContent = 'Searching…';
      const d = await api('/api/recipes?q=' + encodeURIComponent(v));
      found = d.results || [];
      $('findStatus').textContent = (d.note ? d.note + ' ' : '') + (found.length ? `${found.length} recipe${found.length > 1 ? 's' : ''} found${d.source ? ` on ${d.source}` : ''}. Save the ones you like.` : 'No recipes found. Try a simpler word, or paste a link from a recipe site.');
      renderRecipes();
    }
  } catch (e) { failed(e, 'findStatus'); }
  finally { $('recipeGo').disabled = false; }
}
$('recipeGo').onclick = () => {
  const v = $('recipeFind').value.trim();
  if (!v) { $('findStatus').textContent = 'Paste a recipe link, or type what you\'d like to cook.'; return; }
  findRecipe(v);
};
$('recipeFind').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('recipeGo').click(); } });
$('found').onclick = async e => {
  const b = e.target.closest('[data-rsave]'); if (!b || b.textContent === 'Saved') return;
  b.disabled = true;
  try { await saveRecipe({ recipe: found[+b.dataset.rsave] }, 'findStatus'); }
  catch (err) { failed(err, 'findStatus'); b.disabled = false; }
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
    const i = recipeBox.findIndex(r => r.id === del.dataset.rdel), gone = recipeBox[i];
    recipeBox.splice(i, 1); renderRecipes(); renderDays();
    $('boxStatus').textContent = '';
    // Removed for real when the message goes away, unless Undo is tapped.
    toast(`Removed "${gone.title}".`, {
      undo: () => { recipeBox.splice(i, 0, gone); renderRecipes(); renderDays(); },
      done: () => api('/api/recipes?id=' + encodeURIComponent(gone.id), { method: 'DELETE' }).then(d => { recipeBox = d.box; renderRecipes(); renderDays(); }).catch(err => failed(err, 'boxStatus')),
    });
  }
};

// ---------------------------------------------------------------- deals
function renderDeals() {
  if (!deals) return;
  $('refreshDeals').classList.toggle('hide', !deals.sales?.length);
  $('dealMeals').innerHTML = (deals.meals || []).map((m, i) => `
    <section class="card meal">
      ${m.image ? `<img class="meal-pic" src="${esc(m.image)}" alt="" loading="lazy">` : ''}
      <h2>${esc(m.name)}</h2>
      ${m.saving > 0 ? `<p class="saveline" style="margin:-4px 0 8px">About ${money(m.saving)} off with this week's sales</p>` : ''}
      <p style="margin:0 0 8px">${esc(m.description)}</p>
      <p class="amt-line"><b class="save">On sale:</b> ${esc(m.saleItems.join(', '))}</p>
      ${m.otherIngredients.length ? `<p class="amt-line">Also needs: ${esc(m.otherIngredients.join(', '))}</p>` : ''}
      <div class="row" style="margin-top:10px">
        <select data-day-for="${i}" aria-label="Day for ${esc(m.name)}"><option value="">Next open day</option>${DAYS.map(([k, l]) => `<option value="${k}">${l}${week.days[k] ? ' (replace ' + esc(week.days[k]) + ')' : ''}</option>`).join('')}</select>
        <button type="button" data-add="${i}">Add to plan</button>
        <button type="button" class="go" data-findr="${i}">Find a recipe</button>
      </div>
      <div class="status muted" id="dealRStatus-${i}" role="status"></div>
      <ul class="recipes" id="dealR-${i}"></ul>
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
    showError('dealStatus', e);
  } finally {
    $('findDeals').disabled = false; $('refreshDeals').disabled = false;
  }
}
$('findDeals').onclick = () => loadDeals(false);
$('refreshDeals').onclick = () => loadDeals(true);
// Real recipes for a deal meal, built around its sale ingredient.
const dealFound = {};
// The day picked on a deal card, in words.
const dayChoice = i => { const v = document.querySelector(`[data-day-for="${i}"]`).value; return v ? DAYS.find(([k]) => k === v)[1] : 'the next open day'; };
const saleTerm = m => (m.saleItems || []).map(n => deals.sales?.find(x => x.product === n)?.term).filter(Boolean)[0] || '';
async function findDealRecipes(i, btn) {
  const m = deals.meals[i];
  btn.disabled = true;
  $(`dealRStatus-${i}`).textContent = 'Finding recipes…';
  try {
    const d = await api(`/api/recipes?n=3&q=${encodeURIComponent(m.name)}&with=${encodeURIComponent(saleTerm(m))}`);
    dealFound[i] = d.results || [];
    $(`dealRStatus-${i}`).textContent = (d.note ? d.note + ' ' : '') + (dealFound[i].length
      ? `Pick one to use. It's saved to your recipe box and added to ${dayChoice(i)}, and the list uses its exact ingredients.`
      : 'No recipes found for this one. You can still add the meal to your plan.');
    $(`dealR-${i}`).innerHTML = dealFound[i].map((r, j) => {
      const meta = [r.servings ? `Serves ${r.servings}` : '', `${r.ingredients.length} ingredients`, r.source].filter(Boolean).map(esc).join(' · ');
      return `<li class="recipe${r.image ? ' has-pic' : ''}">${r.image ? `<img class="pic" src="${esc(r.image)}" alt="" loading="lazy">` : ''}<span class="nm">${esc(r.title)}</span>
        <span class="amt-line">${meta}${r.url ? ` · <a href="${esc(r.url)}" target="_blank" rel="noopener">Open recipe</a>` : ''}</span>
        <details><summary>Ingredients</summary><ul class="ing">${r.ingredients.map(x => `<li>${esc(x)}</li>`).join('')}</ul></details>
        <div class="row"><button type="button" data-user="${i}:${j}">Use this recipe</button></div></li>`;
    }).join('');
  } catch (e) { failed(e, `dealRStatus-${i}`); }
  finally { btn.disabled = false; }
}
async function useDealRecipe(i, j, btn) {
  btn.disabled = true;
  try {
    const d = await api('/api/recipes', { method: 'POST', body: JSON.stringify({ recipe: dealFound[i][j] }) });
    recipeBox = d.box; renderRecipes();
    const day = addMealToWeek(d.recipe.title, document.querySelector(`[data-day-for="${i}"]`).value || null, d.recipe.id);
    $(`dealRStatus-${i}`).textContent = day ? `Saved to your recipe box and added to ${day}.` : 'Saved to your recipe box. Every day already has a dinner, so pick a day to replace.';
    btn.textContent = day ? `Added to ${day}` : 'Saved';
    if (!day) btn.disabled = false;
  } catch (e) { failed(e, `dealRStatus-${i}`); btn.disabled = false; }
}
$('dealMeals').onclick = e => {
  const f = e.target.closest('[data-findr]'); if (f) return findDealRecipes(+f.dataset.findr, f);
  const u = e.target.closest('[data-user]'); if (u) { const [i, j] = u.dataset.user.split(':').map(Number); return useDealRecipe(i, j, u); }
  const b = e.target.closest('[data-add]'); if (!b) return;
  const i = +b.dataset.add;
  const day = addMealToWeek(deals.meals[i].name, document.querySelector(`[data-day-for="${i}"]`).value || null);
  b.textContent = day ? `Added to ${day}` : 'Every day is full';
  b.disabled = Boolean(day);
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
code ? start() : showLogin();
}
