// GET  /api/data  -> { favorites, pantry, latest, krogerStore, krogerConfigured }
// POST /api/data  { favorites?: string[], pantry?: string[], krogerStore?: {id,name,address} | null }
import { checkPasscode, readJson } from '../lib/auth.js';
import { get, set } from '../lib/store.js';
import { krogerConfigured } from '../lib/kroger.js';

const DEFAULT_PANTRY = ['Salt', 'Black pepper', 'Cooking oil'];
const cleanList = v => (Array.isArray(v) ? v : []).map(x => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, 200);
const cleanStore = s => (s && /^[A-Za-z0-9]{1,20}$/.test(String(s.id || ''))
  ? { id: String(s.id), name: String(s.name || 'Kroger').slice(0, 80), address: String(s.address || '').slice(0, 120) }
  : null);

export default async function handler(req, res) {
  if (!checkPasscode(req, res)) return;
  try {
    if (req.method === 'GET') {
      return res.status(200).json({
        favorites: (await get('favorites')) || [],
        pantry: (await get('pantry')) || DEFAULT_PANTRY,
        latest: await get('latest'),
        krogerStore: process.env.KROGER_LOCATION_ID
          ? { id: process.env.KROGER_LOCATION_ID, name: 'Set in Vercel', address: '' }
          : await get('krogerStore'),
        krogerConfigured: krogerConfigured(),
      });
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      if ('favorites' in body) await set('favorites', cleanList(body.favorites));
      if ('pantry' in body) await set('pantry', cleanList(body.pantry));
      if ('krogerStore' in body) await set('krogerStore', cleanStore(body.krogerStore));
      return res.status(200).json({ ok: true });
    }
    res.status(405).json({ error: 'Use GET or POST.' });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Something went wrong.' });
  }
}
