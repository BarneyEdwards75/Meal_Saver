// Passcodes keep strangers out without accounts, and each one opens its own household.
// FAMILY_PASSCODE opens the main household (Barney's). HOUSEHOLDS adds more, like
//   parents:their-passcode,inlaws:other-passcode
// (names: letters, numbers, dashes; passcodes: at least 6 characters, no commas or colons).
import crypto from 'node:crypto';
import { enterHousehold } from './store.js';

export function households() {
  const list = [];
  if (process.env.FAMILY_PASSCODE) list.push({ id: 'main', code: process.env.FAMILY_PASSCODE });
  for (const part of String(process.env.HOUSEHOLDS || '').split(',')) {
    const i = part.indexOf(':');
    if (i < 1) continue;
    const id = part.slice(0, i).trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30);
    const code = part.slice(i + 1).trim();
    if (id && id !== 'main' && code.length >= 6 && !list.some(h => h.id === id || h.code === code)) list.push({ id, code });
  }
  return list;
}

const same = (a, b) => {
  const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

export function checkPasscode(req, res) {
  const all = households();
  if (!all.length) {
    res.status(500).json({ error: 'The server has no FAMILY_PASSCODE set yet.' });
    return false;
  }
  const given = String(req.headers['x-family-code'] || '');
  // Compare against every passcode (same work either way), then pick the match.
  const match = all.map(h => (same(given, h.code) ? h : null)).find(Boolean);
  if (!match) {
    res.status(401).json({ error: 'Wrong passcode.' });
    return false;
  }
  enterHousehold(match.id); // everything this request stores or reads is that household's
  req.household = match.id;
  return true;
}

export async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}
