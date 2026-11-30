// The family's Kroger account, for sending the list to their Kroger cart.
// POST   /api/kroger-cart { connect: true }                -> { url }  (Kroger sign-in page to open)
// GET    /api/kroger-cart?code=...&state=...               (Kroger sends her back here after she approves)
// GET    /api/kroger-cart                                  -> { connected, connectedAt }
// POST   /api/kroger-cart { items: [{upc, quantity}], modality } -> { added }
// DELETE /api/kroger-cart                                  -> { connected: false }
// Register https://<this site>/api/kroger-cart as a redirect URI in the Kroger developer app.
import crypto from 'node:crypto';
import { checkPasscode, readJson } from '../lib/auth.js';
import { get, set, getTemp, setTemp, usingRedis, currentHousehold, runAsHousehold } from '../lib/store.js';
import { krogerConfigured, authorizeUrl, exchangeCode, refreshUserToken, addToCart } from '../lib/kroger.js';
import { forFamily } from '../lib/errors.js';

const redirectUri = req => {
  if (process.env.KROGER_REDIRECT_URI) return process.env.KROGER_REDIRECT_URI;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (/^(localhost|127\.)/.test(host) ? 'http' : 'https');
  return `${proto}://${host}/api/kroger-cart`;
};
const back = (res, msg) => { res.statusCode = 302; res.setHeader('Location', '/?kroger=' + encodeURIComponent(msg)); res.end(); };

// The one-time "state" code that proves Kroger's redirect belongs to a sign-in started here
// (10 minutes). It also remembers which household started it, since Kroger's redirect
// comes back without the passcode.
const stateKey = s => 'krogerState:' + s;
async function saveState(s) {
  const household = currentHousehold();
  if (usingRedis) await setTemp(stateKey(s), { household }, 600); else await set(stateKey(s), { household, at: Date.now() });
}
async function takeState(s) {
  if (!/^[a-f0-9]{32}$/.test(s)) return null;
  if (usingRedis) { const v = await getTemp(stateKey(s)); await setTemp(stateKey(s), null, 1); return v?.household || null; }
  const v = await get(stateKey(s)); await set(stateKey(s), null);
  return v && Date.now() - v.at < 600_000 ? v.household : null;
}

// A working access token, refreshed when it's about to expire. null if not connected.
async function userToken() {
  const t = await get('krogerUser');
  if (!t) return null;
  if (t.expires > Date.now() + 60_000) return t.access;
  if (!t.refresh) return null;
  const fresh = await refreshUserToken(t.refresh);
  await set('krogerUser', { ...t, ...fresh, refresh: fresh.refresh || t.refresh });
  return fresh.access;
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  try {
    // Kroger's redirect after she approves (a browser visit, so no passcode header; the state proves it).
    if (req.method === 'GET' && (url.searchParams.has('code') || url.searchParams.has('error'))) {
      const household = await takeState(url.searchParams.get('state') || '');
      if (!household) return back(res, 'expired');
      if (url.searchParams.has('error')) return back(res, 'declined');
      const tokens = await exchangeCode(url.searchParams.get('code'), redirectUri(req));
      await runAsHousehold(household, () => set('krogerUser', { ...tokens, connectedAt: new Date().toISOString() }));
      return back(res, 'connected');
    }
    if (!checkPasscode(req, res)) return;
    if (!krogerConfigured()) return res.status(400).json({ error: 'Kroger is off: the Kroger keys are not set in Vercel.' });
    if (req.method === 'GET') {
      const t = await get('krogerUser');
      return res.status(200).json({ connected: Boolean(t), connectedAt: t?.connectedAt || null });
    }
    if (req.method === 'DELETE') { await set('krogerUser', null); return res.status(200).json({ connected: false }); }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use GET, POST or DELETE.' });
    const body = await readJson(req);
    if (body.connect) {
      const state = crypto.randomBytes(16).toString('hex');
      await saveState(state);
      return res.status(200).json({ url: authorizeUrl(redirectUri(req), state) });
    }
    const items = (Array.isArray(body.items) ? body.items : [])
      .map(i => ({ upc: String(i?.upc || '').replace(/\D/g, '').slice(0, 14), quantity: Math.min(50, Math.max(1, Math.round(Number(i?.quantity) || 1))) }))
      .filter(i => i.upc.length >= 8).slice(0, 150);
    if (!items.length) return res.status(400).json({ error: 'No Kroger items to send.' });
    const token = await userToken();
    if (!token) return res.status(401).json({ error: 'Connect your Kroger account first.', needsConnect: true });
    await addToCart(token, items, body.modality === 'DELIVERY' ? 'DELIVERY' : 'PICKUP');
    res.status(200).json({ added: items.length });
  } catch (e) {
    console.error('kroger cart failed:', e.stack || e);
    if (e.status === 401 || e.status === 403) { await set('krogerUser', null).catch(() => {}); return res.status(401).json({ error: 'Kroger needs you to connect your account again.', needsConnect: true }); }
    res.status(500).json(forFamily(e, 'sending the list to Kroger'));
  }
}
