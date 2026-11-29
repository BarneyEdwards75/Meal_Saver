// A shared family passcode keeps strangers out without accounts.
import crypto from 'node:crypto';

export function checkPasscode(req, res) {
  const expected = process.env.FAMILY_PASSCODE;
  if (!expected) {
    res.status(500).json({ error: 'The server has no FAMILY_PASSCODE set yet.' });
    return false;
  }
  const given = String(req.headers['x-family-code'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'Wrong passcode.' });
    return false;
  }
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
