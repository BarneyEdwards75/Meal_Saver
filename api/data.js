// GET  /api/data  -> { favorites, pantry, latest }
// POST /api/data  { favorites?: string[], pantry?: string[] }
import { checkPasscode, readJson } from '../lib/auth.js';
import { get, set } from '../lib/store.js';

const DEFAULT_PANTRY = ['Salt', 'Black pepper', 'Cooking oil'];
const cleanList = v => (Array.isArray(v) ? v : []).map(x => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, 200);

export default async function handler(req, res) {
  if (!checkPasscode(req, res)) return;
  try {
    if (req.method === 'GET') {
      return res.status(200).json({
        favorites: (await get('favorites')) || [],
        pantry: (await get('pantry')) || DEFAULT_PANTRY,
        latest: await get('latest'),
      });
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      if ('favorites' in body) await set('favorites', cleanList(body.favorites));
      if ('pantry' in body) await set('pantry', cleanList(body.pantry));
      return res.status(200).json({ ok: true });
    }
    res.status(405).json({ error: 'Use GET or POST.' });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Something went wrong.' });
  }
}
