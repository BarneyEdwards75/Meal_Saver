// GET /api/kroger-stores?zip=40067  -> nearby Kroger stores and their location IDs
import { checkPasscode } from '../lib/auth.js';
import { findStores, krogerConfigured } from '../lib/kroger.js';

export default async function handler(req, res) {
  if (!checkPasscode(req, res)) return;
  try {
    if (!krogerConfigured()) return res.status(400).json({ error: 'Add KROGER_CLIENT_ID and KROGER_CLIENT_SECRET in Vercel first.' });
    const url = new URL(req.url, 'http://x');
    const zip = (url.searchParams.get('zip') || '').replace(/\D/g, '').slice(0, 5);
    if (zip.length !== 5) return res.status(400).json({ error: 'Enter a 5-digit ZIP code.' });
    res.status(200).json({ stores: await findStores(zip) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
