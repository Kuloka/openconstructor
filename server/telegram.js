// Form messages in Telegram: an author links a chat once, then every form message on their pages comes there too.
//   GET    /api/telegram          { ready, linked, bot }            (signed in)
//   POST   /api/telegram/start    { url }  a t.me link with a signed one-time code (signed in)
//   DELETE /api/telegram          unlink                            (signed in)
//   POST   /api/telegram/webhook  Telegram sends /start <code> and /stop here
// Settings: TELEGRAM_BOT (var: the bot's username, without @); TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET (secrets).
// The webhook is registered once with setWebhook and secret_token = TELEGRAM_WEBHOOK_SECRET (PRO_SETUP.md → Telegram).
// Links live in public.telegram_links (supabase/telegram.sql), read and written only by this worker.

const te = new TextEncoder();
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const svc = env => ({ apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' });
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

export const telegramReady = env => !!(env.TELEGRAM_BOT && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET && env.SUPABASE_SERVICE_ROLE_KEY);

async function hmac(key, msg){
  const k = await crypto.subtle.importKey('raw', te.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, te.encode(msg)));
}
// /start takes up to 64 characters of [A-Za-z0-9_-]: the user id without dashes, when it expires (minutes, base 36) and a short signature
export async function makeCode(env, userId, now = Date.now()){
  const id = String(userId).replace(/-/g, ''), exp = Math.floor(now / 60e3 + 30).toString(36);
  return `${id}_${exp}_${(await hmac(env.TELEGRAM_WEBHOOK_SECRET, `${id}.${exp}`)).slice(0, 20)}`;
}
export async function readCode(env, code, now = Date.now()){
  const [id, exp, sig] = String(code || '').split('_');
  if (!/^[0-9a-f]{32}$/.test(id || '') || !exp || !sig || parseInt(exp, 36) < now / 60e3) return null;
  if (!same(sig, (await hmac(env.TELEGRAM_WEBHOOK_SECRET, `${id}.${exp}`)).slice(0, 20))) return null;
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

const db = (env, q, init = {}) => fetch(`${env.SUPABASE_URL}/rest/v1/${q}`, { ...init, headers: { ...svc(env), ...(init.headers || {}) } });
async function send(env, chatId, text){
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  if (!r.ok) throw new Error(`telegram ${r.status} ${(await r.text()).slice(0, 200)}`);
}

// the editor's account menu: is Telegram linked, and the link to connect it
export async function telegramApi(request, env, url, userId){
  if (!userId) return json(401, { error: { message: 'Sign in first.' } });
  if (!telegramReady(env)) return json(200, { ready: false, linked: false });
  if (request.method === 'GET') {
    const r = await db(env, `telegram_links?owner=eq.${userId}&select=chat_id`);
    const rows = r.ok ? await r.json() : [];
    return json(200, { ready: true, linked: rows.length > 0, bot: env.TELEGRAM_BOT });
  }
  if (request.method === 'POST' && url.pathname === '/api/telegram/start') {
    return json(200, { url: `https://t.me/${env.TELEGRAM_BOT}?start=${await makeCode(env, userId)}` });
  }
  if (request.method === 'DELETE') {
    await db(env, `telegram_links?owner=eq.${userId}`, { method: 'DELETE' });
    return json(200, { linked: false });
  }
  return json(405, { error: { message: 'Method not allowed' } });
}

// what the bot receives: /start <code> links this chat to the account in the code, /stop unlinks it
export async function telegramWebhook(request, env){
  if (!telegramReady(env)) return json(503, { error: 'not set up' });
  if (!same(request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '', env.TELEGRAM_WEBHOOK_SECRET)) return json(401, { error: 'bad secret' });
  let u; try { u = await request.json(); } catch { return json(200, { ok: true }); }
  const msg = u?.message, chatId = msg?.chat?.id, text = String(msg?.text || '').trim();
  if (!chatId) return json(200, { ok: true });
  try {
    const start = /^\/start(?:@\w+)?\s+(\S+)/.exec(text);
    if (start) {
      const owner = await readCode(env, start[1]);
      if (!owner) { await send(env, chatId, 'This link has expired. Open the editor → account → Telegram and press “connect” again.'); return json(200, { ok: true }); }
      // one chat per account: a new chat replaces the old one; a chat can serve only one account
      await db(env, `telegram_links?chat_id=eq.${chatId}`, { method: 'DELETE' });
      const r = await db(env, 'telegram_links?on_conflict=owner', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ owner, chat_id: chatId }) });
      if (!r.ok) throw new Error(`telegram_links ${r.status}`);
      await send(env, chatId, '✓ Connected. Messages from the forms on your openconstructor pages will come here.\nSend /stop to turn them off.');
    } else if (/^\/stop\b/.test(text)) {
      await db(env, `telegram_links?chat_id=eq.${chatId}`, { method: 'DELETE' });
      await send(env, chatId, 'Turned off. Connect again from the editor any time.');
    } else if (/^\/start\b/.test(text)) {
      await send(env, chatId, 'To get form messages here, open the editor → account → Telegram and press “connect”.');
    }
  } catch (err) { console.error('telegram webhook:', err?.message); }
  return json(200, { ok: true }); // always 200, or Telegram retries the same update
}

// a new form message on one of the author's pages → their linked chat
export async function notifyTelegram(env, owner, slug, title, rows, home){
  if (!telegramReady(env) || !owner) return;
  const r = await db(env, `telegram_links?owner=eq.${owner}&select=chat_id`);
  if (!r.ok) throw new Error(`telegram_links ${r.status}`);
  const chat = (await r.json())[0]?.chat_id;
  if (!chat) return;
  const body = rows.map(([k, v]) => `<b>${esc(k)}</b>: ${esc(String(v).slice(0, 600))}`).join('\n').slice(0, 3500);
  await send(env, chat, `✉ New message · <a href="${home}/p/${slug}">${esc(title || slug)}</a>\n\n${body}`);
}
