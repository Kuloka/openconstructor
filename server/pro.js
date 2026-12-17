// openconstructor Pro (see supabase/pro.sql and PRO_SETUP.md)
//
//   /api/patreon/*              Pro through Patreon (server/patreon.js), the main way to pay
//   POST /api/sponsors/webhook  GitHub Sponsors tells us a sponsorship started, changed or ended
//   GET  /api/pro               the signed-in user's status: { pro, github, usage, sponsor }
//   proAI(...)                  Pro generations from /api/ai: our model first (kyvon-1 on RunPod), then a strong backup
//   ownerIsPro(...)             leaves the "Made with" badge off a Pro author's pages
//
// Settings (wrangler vars / secrets), all optional until Pro opens:
//   SPONSORS_URL           https://github.com/sponsors/<login>            (var)
//   PRO_MIN_USD            smallest monthly GitHub Sponsors tier that counts, default 9 (var)
//   SPONSORS_WEBHOOK_SECRET                                               (secret)
//   MODEL_BASE_URL, MODEL, MODEL_API_KEY       kyvon-1 (RunPod Serverless, OpenAI-compatible)
//   FALLBACK_BASE_URL, FALLBACK_MODEL, FALLBACK_API_KEY   backup (OpenRouter)
//   PRICE_IN_PER_M / PRICE_OUT_PER_M, FALLBACK_PRICE_IN_PER_M / FALLBACK_PRICE_OUT_PER_M   dollars per 1M tokens
//   BUDGET_PRO_USD         one Pro user's daily allowance in dollars, default 0.5; the week holds WEEK_DAYS_WORTH (4) days
//   GLOBAL_PRO_DAILY_USD   all Pro users together per day, default 20: past it Pro falls back to the free AI
//   DESIGN_RULES           house design instructions added to every Pro (and free) generation (secret: kept out of git)

const te = new TextEncoder();
const usd = (env, name, dflt) => Number(env[name] ?? dflt);
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

const svc = env => ({ apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' });
async function rpc(env, fn, args){
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: svc(env), body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`supabase ${fn}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
export const proReady = env => !!(env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_URL);

// ---------------------------------------------------------------- who is Pro
// Short in-memory cache per Worker instance: one lookup per user a minute, not one per request.
const proCache = new Map();
export const forgetPro = () => proCache.clear();
export async function isPro(env, uid){
  if (!uid || !proReady(env)) return false;
  const hit = proCache.get(uid);
  if (hit && hit.at > Date.now() - 60e3) return hit.pro;
  let pro = false;
  try { pro = (await rpc(env, 'is_pro', { uid, min_usd: usd(env, 'PRO_MIN_USD', 9) })) === true; }
  catch (e) { console.error('pro: lookup failed', e.message); }   // pro.sql not run yet: nobody is Pro
  proCache.set(uid, { pro, at: Date.now() });
  if (proCache.size > 5000) proCache.clear();
  return pro;
}

export async function ownerIsPro(env, slug){
  if (!proReady(env)) return false;
  try { return (await rpc(env, 'page_owner_pro', { p_slug: slug })) === true; }
  catch { return false; }
}

// ---------------------------------------------------------------- GitHub Sponsors webhook
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
async function sign(secret, body){
  const k = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return 'sha256=' + hex(await crypto.subtle.sign('HMAC', k, te.encode(body)));
}

export async function sponsorsWebhook(request, env){
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!env.SPONSORS_WEBHOOK_SECRET || !proReady(env)) return json(503, { error: 'not set up' });
  const raw = await request.text();
  if (!same(request.headers.get('X-Hub-Signature-256') || '', await sign(env.SPONSORS_WEBHOOK_SECRET, raw))) return json(401, { error: 'bad signature' });
  const event = request.headers.get('X-GitHub-Event') || '';
  if (event === 'ping') return json(200, { ok: true });
  if (event !== 'sponsorship') return json(200, { ok: true, ignored: event });
  let body; try { body = JSON.parse(raw); } catch { return json(400, { error: 'bad body' }); }
  const s = body.sponsorship || {}, who = s.sponsor || {}, tier = s.tier || {};
  if (!who.id || !who.login) return json(200, { ok: true, ignored: 'no sponsor' });
  const action = body.action;
  // pending_* only announce a change at the end of the billing period; the real one arrives later
  if (action === 'pending_cancellation' || action === 'pending_tier_change') return json(200, { ok: true, ignored: action });
  const oneTime = !!tier.is_one_time;
  const row = {
    github_id: who.id, login: who.login,
    monthly: Number(tier.monthly_price_in_dollars || 0),
    one_time: oneTime,
    active: action !== 'cancelled',
    // a one-time sponsorship of at least a Pro month's price unlocks Pro for 31 days
    until: oneTime ? new Date(Date.now() + 31 * 86400e3).toISOString() : null,
    updated_at: new Date().toISOString(),
  };
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/sponsors?on_conflict=github_id`, {
    method: 'POST', headers: { ...svc(env), Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row),
  });
  if (!r.ok) { console.error('sponsors: write failed', r.status, (await r.text()).slice(0, 200)); return json(502, { error: 'store failed' }); }
  proCache.clear();
  return json(200, { ok: true });
}

// ---------------------------------------------------------------- Pro AI allowance (Kyvon's model: a share of a dollar budget)
const weekMult = env => Number(env.WEEK_DAYS_WORTH ?? 4);
const pct = (spent, budget) => Math.min(100, Math.round(spent / budget * 100));
function usageView(env, s){
  const day = usd(env, 'BUDGET_PRO_USD', 0.5) * 1e6;
  const today = pct(s.mine, day), week = pct(s.week, day * weekMult(env));
  return { percent: Math.max(today, week), today, week };
}
async function spendToday(env, who){
  const rows = await rpc(env, 'spend_today', { p_who: who });
  const row = Array.isArray(rows) ? rows[0] : rows;
  return { mine: Number(row?.mine || 0), everyone: Number(row?.everyone || 0), week: Number(row?.week || 0) };
}
const spendAdd = (env, who, micro) => rpc(env, 'spend_add', { p_who: who, p_micro: Math.max(1, Math.round(micro)) });

export async function proStatus(request, env, token){
  if (request.method !== 'GET') return json(405, { error: 'Method not allowed' });
  const sponsor = env.SPONSORS_URL || null, patreon = env.PATREON_URL || null;
  const join = { sponsor, patreon, patreonReady: !!(env.PATREON_CLIENT_ID && env.PATREON_CLIENT_SECRET) };
  if (!token) return json(200, { pro: false, github: null, signedIn: false, ...join });
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/my_pro`, { method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
  if (r.status === 401 || r.status === 403) return json(401, { error: 'Your session has expired. Sign in again.' });
  if (!r.ok) return json(200, { pro: false, github: null, signedIn: true, ready: false, ...join });   // pro.sql not run yet
  const me = await r.json();
  let usage = null;
  if (me?.pro && proReady(env)) {
    const u = await userId(env, token);
    if (u) usage = usageView(env, await spendToday(env, `u:${u}`).catch(() => ({ mine: 0, week: 0 })));
  }
  return json(200, { pro: !!me?.pro, github: me?.github || null, patreonLinked: !!me?.patreon, signedIn: true, ready: true, usage, ...join });
}
async function userId(env, token){
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
  return r.ok ? (await r.json())?.id || null : null;
}

// ---------------------------------------------------------------- Pro AI
const rest = {};   // provider name -> time it may be tried again (per Worker instance)
function providers(env){
  const list = [];
  if (env.MODEL_BASE_URL && env.MODEL && env.MODEL_API_KEY) list.push({
    name: 'kyvon', base: env.MODEL_BASE_URL.trim().replace(/\/$/, ''), model: env.MODEL.trim(), key: env.MODEL_API_KEY.trim(), reasoning: env.REASONING_PARAM || 'qwen',
    priceIn: usd(env, 'PRICE_IN_PER_M', 0.10), priceOut: usd(env, 'PRICE_OUT_PER_M', 0.89),   // CoreWeave Forge prices
  });
  // backup: FALLBACK_* if set, else the free AI's own OpenRouter key with a strong Qwen (paid from its credit)
  const fbKey = (env.FALLBACK_API_KEY || env.OPENROUTER_API_KEY || '').trim();
  if (fbKey) list.push({
    name: 'backup', base: (env.FALLBACK_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, ''), model: env.FALLBACK_MODEL || 'qwen/qwen4-35b-a3b', key: fbKey, reasoning: env.FALLBACK_REASONING_PARAM || 'openrouter',
    priceIn: usd(env, 'FALLBACK_PRICE_IN_PER_M', 0.10), priceOut: usd(env, 'FALLBACK_PRICE_OUT_PER_M', 0.40),
  });
  return list.filter(p => !(rest[p.name] > Date.now()));
}
export const proAIReady = env => proReady(env) && providers(env).length > 0;

// House design rules go at the end of the system message: the editor's own format rules come first and still win.
export function withDesignRules(env, messages){
  const rules = String(env.DESIGN_RULES || '').trim();
  if (!rules) return messages;
  const note = `House design rules (follow them unless the user asks otherwise; the output format above always wins):\n${rules}`;
  const i = messages.findIndex(m => m.role === 'system');
  if (i < 0) return [{ role: 'system', content: note }, ...messages];
  return messages.map((m, j) => j === i ? { ...m, content: `${m.content}\n\n${note}` } : m);
}

function payload(p, body){
  const out = { model: p.model, messages: body.messages, max_tokens: Math.max(body.max_tokens, 12000), temperature: 0.7 };
  if (body.stream) { out.stream = true; out.stream_options = { include_usage: true }; }
  // generation needs the answer, not long hidden thinking: keep reasoning off or low
  if (p.reasoning === 'qwen') out.chat_template_kwargs = { enable_thinking: false };
  else if (p.reasoning === 'openai') out.reasoning_effort = 'low';
  else if (p.reasoning === 'openrouter') { out.reasoning = { effort: 'low' }; out.usage = { include: true }; }
  return out;
}

// Returns a Response for a Pro generation, or null when the free AI should answer instead
// (allowance used up, everyone's Pro budget spent for today, or no Pro model reachable).
// normalizeSSE turns any provider's stream into the slim OpenAI chunks the editor reads.
export async function proAI(env, ctx, uid, body, normalizeSSE){
  if (!proAIReady(env)) return null;
  const who = `u:${uid}`;
  let spent;
  try { spent = await spendToday(env, who); } catch (e) { console.error('pro: spend read failed', e.message); return null; }
  const usage = usageView(env, spent);
  if (usage.percent >= 100) return null;
  if (spent.everyone >= usd(env, 'GLOBAL_PRO_DAILY_USD', 20) * 1e6) return null;

  const sent = { ...body, messages: withDesignRules(env, body.messages) };
  const inChars = sent.messages.reduce((n, m) => n + String(m.content).length, 0);
  for (const p of providers(env)) {
    let r;
    try {
      r = await fetch(`${p.base}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}`, ...(/openrouter\.ai/.test(p.base) ? { 'HTTP-Referer': 'https://openconstructor.pw', 'X-Title': 'openconstructor' } : {}) },
        body: JSON.stringify(payload(p, sent)),
      });
    } catch (e) { console.error(`pro: ${p.name} unreachable`, e.message); rest[p.name] = Date.now() + 60e3; continue; }
    if (!r.ok || !r.body) {
      console.error(`pro: ${p.name} answered`, r.status, (await r.text().catch(() => '')).slice(0, 300));
      if (r.status === 402 || r.status === 403) rest[p.name] = Date.now() + 30 * 60e3;
      else if (r.status === 429 || r.status >= 500) rest[p.name] = Date.now() + 60e3;
      continue;
    }
    const bill = (reported, outChars) => {
      let micro;
      if (reported && typeof reported.cost === 'number') micro = reported.cost * 1e6;
      else micro = (reported?.prompt_tokens ?? inChars / 3.5) * p.priceIn + (reported?.completion_tokens ?? outChars / 3.5) * p.priceOut;
      ctx.waitUntil(spendAdd(env, who, micro).catch(e => console.error('pro: spend write failed', e.message)));
    };
    const headers = { 'Cache-Control': 'no-store', 'X-OC-Pro': String(usage.percent), 'X-OC-Model': p.name };
    if (!body.stream) {
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch {}
      bill(j?.usage, String(j?.choices?.[0]?.message?.content || '').length);
      return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
    }
    // Count what streams past (and the provider's own usage, when it sends it), then bill once at the end.
    const dec = new TextDecoder();
    let buf = '', outChars = 0, reported = null;
    const meter = new TransformStream({
      transform(chunk, ctrl){
        ctrl.enqueue(chunk);
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim());
            if (ev.usage) reported = ev.usage;
            const d = ev.choices?.[0]?.delta || {};
            outChars += String(d.content || '').length + String(d.reasoning || d.reasoning_content || '').length;
          } catch { /* [DONE] or a partial line */ }
        }
      },
      flush(){ bill(reported, outChars); },
    });
    return new Response(r.body.pipeThrough(meter).pipeThrough(normalizeSSE()), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers } });
  }
  return null;
}
