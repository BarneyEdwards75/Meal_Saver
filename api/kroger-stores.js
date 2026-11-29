// GET /api/kroger-stores?zip=40067  -> nearby Kroger stores and their location IDs (for setup)
import { checkPasscode } from '../lib/auth.js';
import { findStores } from '../lib/kroger.js';

export default async function handler(req, res) {
  if (!checkPasscode(req, res)) return;
  try {
    const url = new URL(req.url, 'http://x');
    const zip = (url.searchParams.get('zip') || '').replace(/\D/g, '').slice(0, 5);
    if (zip.length !== 5) return res.status(400).json({ error: 'Add ?zip= with a 5-digit ZIP code.' });
    res.status(200).json({ stores: await findStores(zip) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
