// openconstructor Pro through Patreon (same flow as Kyvon's):
//   POST /api/patreon/start     a signed-in user asks to connect; we answer with Patreon's sign-in URL
//   GET  /api/patreon/callback  Patreon sends them back; we read their membership and remember it
//   POST /api/patreon/webhook   Patreon tells us when a membership starts, changes or ends
// Settings: PATREON_CLIENT_ID, PATREON_TIER_ID (vars, tier id optional: any paid tier counts without it);
//           PATREON_CLIENT_SECRET, PATREON_WEBHOOK_SECRET (secrets). Rows live in public.patrons (supabase/pro.sql).

const te = new TextEncoder();
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const site = env => env.PATREON_API || 'https://www.patreon.com';
const redirectUri = url => `${url.origin}/api/patreon/callback`;
const svc = env => ({ apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' });

export const patreonReady = env => !!(env.PATREON_CLIENT_ID && env.PATREON_CLIENT_SECRET && env.SUPABASE_SERVICE_ROLE_KEY);

async function hmac256(key, msg){
  const k = await crypto.subtle.importKey('raw', te.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, te.encode(msg)));
}
// Patreon signs webhooks with HMAC-MD5. Web Crypto has no HMAC-MD5, but Workers can digest MD5, so build HMAC by hand.
async function hmacMd5(key, msg){
  let k = te.encode(key);
  if (k.length > 64) k = new Uint8Array(await crypto.subtle.digest('MD5', k));
  const pad = x => { const b = new Uint8Array(64); b.set(k); return b.map(v => v ^ x); };
  const cat = (a, b) => { const c = new Uint8Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; };
  const inner = new Uint8Array(await crypto.subtle.digest('MD5', cat(pad(0x36), te.encode(msg))));
  return hex(await crypto.subtle.digest('MD5', cat(pad(0x5c), inner)));
}

// The state carries who is connecting, for ten minutes, signed so nobody can attach their Patreon to someone else.
async function makeState(env, userId){
  const body = `${userId}.${Date.now() + 10 * 60e3}`;
  return `${body}.${await hmac256(env.PATREON_CLIENT_SECRET, body)}`;
}
async function readState(env, state){
  const [id, exp, sig] = String(state || '').split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  return same(sig, await hmac256(env.PATREON_CLIENT_SECRET, `${id}.${exp}`)) ? id : null;
}

// Paying now, and on the Pro tier (any tier counts if PATREON_TIER_ID is not set)
const isActive = (env, status, tierIds) => status === 'active_patron' && (!env.PATREON_TIER_ID || tierIds.includes(String(env.PATREON_TIER_ID)));

async function store(env, row, filter){
  const r = filter
    ? await fetch(`${env.SUPABASE_URL}/rest/v1/patrons?${filter}`, { method: 'PATCH', headers: { ...svc(env), Prefer: 'return=minimal' }, body: JSON.stringify(row) })
    : await fetch(`${env.SUPABASE_URL}/rest/v1/patrons?on_conflict=patreon_id`, { method: 'POST', headers: { ...svc(env), Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error(`patrons ${r.status} ${(await r.text()).slice(0, 200)}`);
}

export async function patreonStart(env, url, userId){
  if (!patreonReady(env)) return json(503, { error: "Pro through Patreon isn't open yet." });
  if (!userId) return json(401, { error: 'Sign in first.' });
  const q = new URLSearchParams({
    response_type: 'code', client_id: env.PATREON_CLIENT_ID, redirect_uri: redirectUri(url),
    scope: 'identity identity.memberships', state: await makeState(env, userId),
  });
  return json(200, { url: `${site(env)}/oauth2/authorize?${q}` });
}

export async function patreonCallback(env, url, onChange){
  const back = result => Response.redirect(`${url.origin}/?pro=${result}`, 302);
  if (!patreonReady(env)) return back('error');
  const userId = await readState(env, url.searchParams.get('state'));
  const code = url.searchParams.get('code');
  if (!userId || !code) return back(url.searchParams.get('error') ? 'cancelled' : 'error');

  const tok = await fetch(`${site(env)}/api/oauth2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, grant_type: 'authorization_code', client_id: env.PATREON_CLIENT_ID, client_secret: env.PATREON_CLIENT_SECRET, redirect_uri: redirectUri(url) }),
  });
  if (!tok.ok) { console.error('patreon token', tok.status, (await tok.text()).slice(0, 200)); return back('error'); }
  const { access_token } = await tok.json();

  const q = 'include=memberships.currently_entitled_tiers&fields%5Bmember%5D=patron_status&fields%5Buser%5D=full_name';
  const me = await fetch(`${site(env)}/api/oauth2/v2/identity?${q}`, { headers: { Authorization: `Bearer ${access_token}` } });
  if (!me.ok) { console.error('patreon identity', me.status, (await me.text()).slice(0, 200)); return back('error'); }
  const data = await me.json();
  const patreonId = String(data.data?.id || '');
  if (!patreonId) return back('error');
  // With the creator's own client, the memberships listed are the ones to this creator's campaign.
  const active = (data.included || []).some(m => m.type === 'member' &&
    isActive(env, m.attributes?.patron_status, (m.relationships?.currently_entitled_tiers?.data || []).map(t => String(t.id))));

  // One Patreon account unlocks one openconstructor account
  const taken = await fetch(`${env.SUPABASE_URL}/rest/v1/patrons?patreon_id=eq.${encodeURIComponent(patreonId)}&select=user_id`, { headers: svc(env) });
  const rows = taken.ok ? await taken.json() : [];
  if (rows.some(x => x.user_id && x.user_id !== userId)) return back('taken');
  try {
    // a user who reconnects with a different Patreon account: the old link goes
    await fetch(`${env.SUPABASE_URL}/rest/v1/patrons?user_id=eq.${encodeURIComponent(userId)}&patreon_id=neq.${encodeURIComponent(patreonId)}`, { method: 'DELETE', headers: svc(env) });
    await store(env, { patreon_id: patreonId, user_id: userId, active, updated_at: new Date().toISOString() });
  } catch (e) { console.error('patreon: store failed', e.message); return back('error'); }
  onChange?.();
  return back(active ? 'on' : 'none');
}

export async function patreonWebhook(env, request, onChange){
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!env.PATREON_WEBHOOK_SECRET || !patreonReady(env)) return json(503, { error: 'not set up' });
  const raw = await request.text();
  if (!same(request.headers.get('X-Patreon-Signature') || '', await hmacMd5(env.PATREON_WEBHOOK_SECRET, raw))) return json(401, { error: 'bad signature' });
  let body; try { body = JSON.parse(raw); } catch { return json(400, { error: 'bad body' }); }
  const event = request.headers.get('X-Patreon-Event') || '';
  const m = body.data || {};
  const patreonId = String(m.relationships?.user?.data?.id || '');
  if (m.type !== 'member' || !patreonId) return json(200, { ok: true, ignored: true });
  const tiers = (m.relationships?.currently_entitled_tiers?.data || []).map(t => String(t.id));
  const active = !event.endsWith(':delete') && isActive(env, m.attributes?.patron_status, tiers);
  // Someone who pays before connecting gets a row without user_id; "connect Patreon" fills it in later.
  try { await store(env, { patreon_id: patreonId, active, updated_at: new Date().toISOString() }); }
  catch (e) { console.error('patreon: webhook store failed', e.message); return json(502, { error: 'store failed' }); }
  onChange?.();
  return json(200, { ok: true });
}
