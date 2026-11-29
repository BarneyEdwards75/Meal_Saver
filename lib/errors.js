// Turns an error into words for the family, keeping the technical detail for Barney.
// Errors made with a friendly message (e.friendly) are shown as they are.
export function forFamily(e, doing = 'that') {
  const msg = String(e?.message || '');
  let friendly;
  if (e?.friendly) friendly = msg;
  else if (/ANTHROPIC_API_KEY|Kroger sign-in failed|SPOONACULAR_API_KEY/.test(msg)) friendly = msg; // setup problems Barney needs to see
  else if (/Claude request failed \((401|403)\)/.test(msg)) friendly = 'The app\'s Claude key isn\'t working. Check ANTHROPIC_API_KEY in Vercel.';
  else if (/Claude request failed \((429|500|502|503|529)\)/.test(msg) || /overloaded/i.test(msg)) friendly = 'Claude is busy right now. Please try again in a minute.';
  else if (/fetch failed|ENOTFOUND|ECONNRESET|timeout|aborted/i.test(msg)) friendly = 'The app couldn\'t reach one of its services. Please try again in a minute.';
  else friendly = `Something went wrong with ${doing}. Please try again.`;
  const line = (e?.stack || '').split('\n').find(l => /\/(lib|api)\//.test(l)) || '';
  const where = (line.match(/(?:lib|api)\/[\w-]+\.js:\d+/) || [])[0];
  const detail = friendly === msg ? null : `${msg}${where ? ` [${where}]` : ''}`.slice(0, 400);
  return { error: friendly, detail };
}
