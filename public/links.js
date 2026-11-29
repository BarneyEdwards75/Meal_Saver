// Links to each store's own search and savings pages, plus the "savings check".
// Nothing here fetches anything: the links just open the store's website or app,
// where she can see the real price and clip coupons with her own account.
(function (root) {
  const enc = s => encodeURIComponent(String(s || '').trim());
  // "Ground beef (80/20)" -> "Ground beef", so store searches stay simple.
  const cleanName = name => String(name || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();

  const SEARCH = {
    Kroger: q => `https://www.kroger.com/search?query=${enc(q)}`,
    Walmart: q => `https://www.walmart.com/search?q=${enc(q)}`,
    "Sam's Club": q => `https://www.samsclub.com/s/${enc(q)}`,
    Publix: q => `https://www.publix.com/search?searchTerm=${enc(q)}`,
  };

  // Coupon and weekly-ad sites that can be searched by item name from a link.
  const COUPON_SEARCH = {
    Flipp: q => `https://flipp.com/en-us/search/${enc(q)}`,
    'Southern Savers': q => `https://www.southernsavers.com/?s=${enc(q)}`,
  };
  const couponUrl = (site, item) => (COUPON_SEARCH[site] ? COUPON_SEARCH[site](cleanName(item.name)) : null);

  // Coupon apps that can't be searched by link: one button each.
  const APPS = [
    { label: 'Flipp weekly ads', url: 'https://flipp.com/' },
    { label: 'Ibotta cash back', url: 'https://ibotta.com/' },
    { label: 'Fetch receipts', url: 'https://fetch.com/' },
    { label: 'Southern Savers', url: 'https://www.southernsavers.com/' },
  ];

  const SAVINGS = [
    { store: 'Kroger', label: 'Kroger digital coupons', url: 'https://www.kroger.com/savings/cl/coupons/' },
    { store: 'Kroger', label: 'Kroger weekly ad', url: 'https://www.kroger.com/weeklyad' },
    { store: 'Publix', label: 'Publix digital coupons', url: 'https://www.publix.com/digitalcoupons' },
    { store: 'Publix', label: 'Publix weekly ad', url: 'https://www.publix.com/savings/weekly-ad' },
    { store: "Sam's Club", label: "Sam's Club Instant Savings", url: 'https://www.samsclub.com/instantsavings' },
  ];

  function searchUrl(store, item) {
    const q = store === 'Kroger' ? (item.krogerSearch || cleanName(item.name)) : cleanName(item.name);
    return SEARCH[store] ? SEARCH[store](q) : null;
  }

  // Another store whose typical price is clearly lower than Kroger's (at least 15% and $1 less).
  // Other stores' prices are rough estimates, so this is a hint to go check, never a price to trust.
  // gap is null when Kroger doesn't usually carry the item.
  function cheaperElsewhere(it, stores, priceOf) {
    const k = priceOf(it, 'Kroger');
    const others = stores.filter(s => s !== 'Kroger').map(s => ({ store: s, price: priceOf(it, s) }))
      .filter(x => x.price !== null).sort((a, b) => a.price - b.price);
    if (!others.length) return null;
    const best = others[0];
    if (k === null) return { store: best.store, price: best.price, gap: null };
    const gap = Math.round((k - best.price) * 100) / 100;
    return gap >= 1 && best.price <= k * 0.85 ? { store: best.store, price: best.price, gap } : null;
  }

  // The items most worth a price check before shopping, biggest typical gap first.
  function worthComparing(items, stores, priceOf, limit = 5) {
    return items.map(item => ({ item, hint: cheaperElsewhere(item, stores, priceOf) }))
      .filter(x => x.hint && x.hint.gap !== null)
      .sort((a, b) => b.hint.gap - a.hint.gap)
      .slice(0, limit);
  }

  // The priciest items: the ones most worth a coupon search.
  function couponTargets(items, stores, priceOf, limit = 5) {
    return items
      .map(it => ({ it, p: Math.min(...stores.map(s => priceOf(it, s)).filter(v => v !== null)) }))
      .filter(x => Number.isFinite(x.p))
      .sort((a, b) => b.p - a.p)
      .slice(0, limit)
      .map(x => x.it);
  }

  root.FMS = { searchUrl, couponUrl, COUPON_SITES: Object.keys(COUPON_SEARCH), APPS, SAVINGS, cheaperElsewhere, worthComparing, couponTargets, cleanName };
})(typeof window !== 'undefined' ? window : globalThis);
