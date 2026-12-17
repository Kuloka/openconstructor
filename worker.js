// Cloudflare Worker for openconstructor.pw
// /p/<slug> -> a page published from the editor (Supabase table `pages`, see supabase/publish.sql)
//   forms on it post to /api/form/<slug> (stored in `form_submissions`, the author gets an e-mail via Resend), each visit counts a view (supabase/manage.sql)
// /api/ai, /api/ai/quota -> free AI without a key for signed-in users (Groq, quota in supabase/ai.sql)
// /api/pro, /api/sponsors/webhook -> openconstructor Pro (server/pro.js, supabase/pro.sql, PRO_SETUP.md)
// everything else -> the static site (assets binding, SPA fallback)
import { sponsorsWebhook, proStatus, proAI, isPro, ownerIsPro, withDesignRules, forgetPro } from './server/pro.js';
import { patreonStart, patreonCallback, patreonWebhook } from './server/patreon.js';
import { telegramApi, telegramWebhook, notifyTelegram } from './server/telegram.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const HOME = 'https://openconstructor.pw';
const ISSUES = 'https://github.com/Kuloka/openconstructor/issues';

// User content lives on our main domain: sandbox it (no allow-same-origin -> opaque
// origin, no access to openconstructor.pw cookies/storage) and forbid scripts.
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': `sandbox allow-popups allow-popups-to-escape-sandbox allow-forms; script-src 'none'; object-src 'none'; base-uri 'none'; form-action ${HOME}/api/form/`,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
};
// Pages with mini-apps (editor marks them with <meta name="oc-app">, see apps.js): scripts run, still on an
// opaque origin and with one network door only — the app-data API (connect-src /api/db/, see dbApi), so they
// can't reach cookies or send data anywhere else.
const APP_HEADERS = {
  ...PAGE_HEADERS,
  'Content-Security-Policy': `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms; script-src 'unsafe-inline' 'unsafe-eval'; connect-src ${HOME}/api/db/; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action ${HOME}/api/form/`,
};
// Pages with live 3D objects load one script: our own oc3d.js (three.js inside, no network); inline scripts stay off
// unless the page also has mini-apps
const csp3d = app => `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms; script-src ${HOME}/oc3d.js${app ? " 'unsafe-inline' 'unsafe-eval'" : ''}; connect-src ${app ? `${HOME}/api/db/` : "'none'"}; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action ${HOME}/api/form/`;
const headersFor = html => {
  const app = /<meta name="oc-app"/.test(html), live3d = /<script src="https:\/\/openconstructor\.pw\/oc3d\.js"/.test(html);
  return live3d ? { ...PAGE_HEADERS, 'Content-Security-Policy': csp3d(app) } : app ? APP_HEADERS : PAGE_HEADERS;
};

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function badge(slug){
  const report = `${ISSUES}/new?title=${encodeURIComponent(`Report published page /p/${slug}`)}&body=${encodeURIComponent(`Page: ${HOME}/p/${slug}\nReason: `)}`;
  const box = 'all:initial;position:fixed;right:12px;bottom:12px;z-index:2147483647;display:flex;align-items:center;gap:10px;padding:6px 10px;border:1px solid #363636;border-radius:6px;background:#111111ee;box-shadow:0 6px 24px #0008;font:12px/1.4 ui-monospace,Consolas,monospace;color:#c4c4c4';
  const link = 'all:unset;cursor:pointer;color:#f2f2f2;font:inherit';
  const muted = 'all:unset;cursor:pointer;color:#8e8e8e;font:inherit;text-decoration:underline';
  return `\n<div data-oc-badge style="${box}"><a href="${HOME}" target="_blank" rel="noopener" style="${link}">Made with <b style="all:unset;color:#f2f2f2;font-weight:600">openconstructor</b></a><a href="${esc(report)}" target="_blank" rel="noopener" style="${muted}">report</a></div>\n`;
}

// Social preview tags (each skipped when the page already declares its own)
// The picture address carries the hash of the page it shows: cached forever, and a new one after each change
function ogTags(html, slug, title, hash = ''){
  const t = String(title || '').trim() || 'Made with openconstructor';
  const has = k => new RegExp(`<meta[^>]+(?:property|name)\\s*=\\s*["']?${k.replace(/[.:]/g, '\\$&')}["'\\s/>]`, 'i').test(html);
  const image = `${HOME}/api/og/${slug}${hash ? '/' + hash : ''}`;
  return [
    ['property', 'og:title', t],
    ['property', 'og:description', 'Made with openconstructor'],
    ['property', 'og:image', image],
    ['property', 'og:image:width', '1200'],
    ['property', 'og:image:height', '630'],
    ['name', 'twitter:image', image],
    ['property', 'og:url', `${HOME}/p/${slug}`],
    ['property', 'og:type', 'website'],
    ['name', 'twitter:card', 'summary_large_image'],
  ].filter(([, k]) => !has(k)).map(([a, k, v]) => `<meta ${a}="${k}" content="${esc(v)}">`).join('\n');
}

function inject(html, slug, title, hash = '', noBadge = false){
  let meta = ogTags(html, slug, title, hash);
  // oc.db (apps.js APP_DB) reads the page's address from here
  if (/<meta name="oc-app"/.test(html)) meta = `<meta name="oc-slug" content="${slug}">\n` + (meta || '');
  if (meta) {
    const h = /<head\b[^>]*>/i.exec(html);
    if (h) {
      const at = h.index + h[0].length;
      html = html.slice(0, at) + '\n' + meta + html.slice(at);
    } else {
      // no <head>: put one right after <!doctype>/<html> if present, else at the very start
      const lead = /^\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>)?/i.exec(html);
      const at = lead ? lead[0].length : 0;
      html = html.slice(0, at) + `\n<head>\n${meta}\n</head>\n` + html.slice(at);
    }
  }
  if (noBadge) return html; // a Pro author's page: no "Made with" badge
  const i = html.toLowerCase().lastIndexOf('</body>');
  return i === -1 ? html + badge(slug) : html.slice(0, i) + badge(slug) + html.slice(i);
}

function notice(status, title, text, link = { href: HOME, label: 'open openconstructor' }){
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · openconstructor</title>
<style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0a0a0a;color:#f2f2f2;font:14px/1.6 "JetBrains Mono",Consolas,ui-monospace,monospace}
main{max-width:440px;text-align:center}.code{font-size:56px;font-weight:700;color:#f2f2f2;letter-spacing:-.02em;margin:0}h1{font-size:15px;font-weight:600;margin:6px 0 4px;text-transform:uppercase;letter-spacing:.08em;color:#c4c4c4}p{color:#8e8e8e;margin:0 0 22px}
a{display:inline-block;padding:8px 16px;border-radius:4px;background:#f2f2f2;color:#ffffff;font-weight:600;text-decoration:none}a:hover{background:#d4d4d4}</style></head>
<body><main><p class="code">${status}</p><h1>${esc(title)}</h1><p>${esc(text)}</p><a href="${esc(link.href)}">${esc(link.label)}</a></main></body></html>`;
  return new Response(body, { status, headers: { ...PAGE_HEADERS, 'Cache-Control': 'no-store' } });
}

// Forms on published pages: a <form> without its own action posts to /api/form/<slug>; inputs without
// a name get one (from the placeholder or label) so their values arrive; a hidden field catches bots.
function formsWork(res, slug){
  return new HTMLRewriter()
    .on('form', { element(el){
      const action = (el.getAttribute('action') || '').trim();
      if (action && !action.startsWith('#') && !/^javascript:/i.test(action)) return;
      el.setAttribute('action', `${HOME}/api/form/${slug}`);
      el.setAttribute('method', 'post');
      el.removeAttribute('enctype');
      el.append('<input type="text" name="_oc_hp" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0">', { html: true });
    } })
    .on('form input, form textarea, form select', { element(el){
      if (el.getAttribute('name')) return;
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (['submit', 'button', 'reset', 'image', 'file', 'hidden'].includes(type)) return;
      const label = el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('id') || type || el.tagName.toLowerCase();
      el.setAttribute('name', label.replace(/[\r\n]+/g, ' ').trim().slice(0, 60) || 'field');
    } })
    .transform(res);
}

// Views: one per visitor per page every 30 minutes; bots and link previews don't count
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|monitor|curl|wget|python|headless|lighthouse/i;
async function countView(request, env, slug){
  if (BOT_UA.test(request.headers.get('user-agent') || '')) return;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const seen = new Request(`${HOME}/__views/${slug}/${encodeURIComponent(ip)}`);
  const cache = caches.default;
  if (await cache.match(seen)) return;
  await cache.put(seen, new Response('1', { headers: { 'Cache-Control': 'max-age=1800' } }));
  const headers = { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' };
  // page_hit (supabase/pro.sql) also keeps views per day, country and source site for Pro analytics; no IP is stored
  let source = '';
  try { const ref = request.headers.get('referer'); if (ref) { const h = new URL(ref).hostname.replace(/^www\./, ''); if (!isMainHost(h)) source = h; } } catch {}
  const country = /^[A-Z]{2}$/.test(request.cf?.country || '') ? request.cf.country : '';
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/page_hit`, { method: 'POST', headers, body: JSON.stringify({ p_slug: slug, p_country: country, p_source: source }) });
  if (r.status === 404) await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/page_view`, { method: 'POST', headers, body: JSON.stringify({ p_slug: slug }) });
}

// A form sent from a published page: stored for the page's author (see supabase/manage.sql)
async function formSubmit(request, env, ctx, slug){
  const back = { href: `${HOME}/p/${slug}`, label: 'back to the page' };
  if (!SLUG_RE.test(slug)) return notice(404, 'page not found', 'There is no published page at this address.');
  if ((+request.headers.get('content-length') || 0) > 60000) return notice(413, 'too much text', 'The form is too large to send.', back);
  // one submission per visitor every 15 seconds
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const cache = caches.default, gate = new Request(`${HOME}/__forms/${encodeURIComponent(ip)}`);
  if (await cache.match(gate)) return notice(429, 'just a moment', 'Please wait a few seconds before sending again.', back);
  let fd;
  try { fd = await request.formData(); } catch { return notice(400, 'nothing sent', 'The form could not be read.', back); }
  const thanks = () => notice(200, 'sent ✓', 'Thank you! Your message has been delivered to the author of this page.', back);
  if (String(fd.get('_oc_hp') || '').trim()) return thanks(); // a bot filled the hidden field
  const data = {}; let n = 0;
  for (const [k, v] of fd) {
    if (k === '_oc_hp' || typeof v !== 'string') continue;
    if (++n > 40) break;
    const key = String(k).slice(0, 80) || 'field', val = v.slice(0, 3000);
    data[key] = key in data ? [].concat(data[key], val) : val;
  }
  if (!Object.values(data).some(v => String(v).trim())) return notice(400, 'empty form', 'Fill in the form before sending.', back);
  await cache.put(gate, new Response('1', { headers: { 'Cache-Control': 'max-age=15' } }));
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/submit_form`, {
      method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_slug: slug, p_data: data }),
    });
    if (!r.ok) {
      const t = await r.text();
      if (/too many/i.test(t)) return notice(429, 'try again tomorrow', 'This page has received too many messages today.', back);
      if (/page not found/i.test(t)) return notice(404, 'page not found', 'This page is not accepting messages right now.', back);
      throw new Error(`supabase ${r.status}`);
    }
  } catch (err) {
    console.error('form: store failed', slug, err?.message);
    return notice(502, 'not sent', 'Your message could not be sent right now. Please try again in a minute.', back);
  }
  ctx.waitUntil(notifyAuthor(env, slug, data).catch(err => console.error('form: notify failed', slug, err?.message)));
  return thanks();
}

// App data (oc.db in published mini-apps, supabase/appdata.sql). Apps run in an opaque-origin sandbox, so this
// answers any origin (no cookies are involved); POST bodies come as text/plain to skip the preflight.
//   GET  /api/db/<slug>?c=<collection>&limit=50  → { rows: [{ id, data, created_at }] }  (public records only)
//   POST /api/db/<slug>  { c, data, private }     → { row }
const DB_COL_RE = /^[a-z0-9_-]{1,40}$/;
const DB_CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', 'Cache-Control': 'no-store' };
async function dbApi(request, env, slug, url){
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: DB_CORS });
  const no = (status, message) => json(status, { error: { message } }, DB_CORS);
  if (!SLUG_RE.test(slug)) return no(404, 'page not found');
  const rpc = (fn, body) => fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const why = async r => { const t = await r.text(); return /too many/i.test(t) ? no(429, 'this page saved too many records today') : /page not found/i.test(t) ? no(404, 'page not found') : no(502, 'could not reach the database'); };
  try {
    if (request.method === 'GET') {
      const c = String(url.searchParams.get('c') || '').toLowerCase();
      if (!DB_COL_RE.test(c)) return no(400, 'bad collection name');
      const limit = Math.max(1, Math.min(200, +url.searchParams.get('limit') || 50));
      const r = await rpc('db_list', { p_slug: slug, p_col: c, p_limit: limit });
      if (!r.ok) return why(r);
      return json(200, { rows: await r.json() }, DB_CORS);
    }
    if (request.method !== 'POST') return no(405, 'method not allowed');
    if ((+request.headers.get('content-length') || 0) > 10000) return no(413, 'one record is limited to 7 KB');
    // one write per visitor and page every second (the database adds a daily cap per page)
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const cache = caches.default, gate = new Request(`${HOME}/__db/${encodeURIComponent(slug)}/${encodeURIComponent(ip)}`);
    if (await cache.match(gate)) return no(429, 'too fast — wait a second');
    let body; try { body = JSON.parse(await request.text()); } catch { return no(400, 'send JSON'); }
    const c = String(body?.c || '').toLowerCase(), data = body?.data;
    if (!DB_COL_RE.test(c)) return no(400, 'bad collection name');
    if (!data || typeof data !== 'object' || Array.isArray(data)) return no(400, 'data must be an object');
    if (JSON.stringify(data).length > 7000) return no(413, 'one record is limited to 7 KB');
    await cache.put(gate, new Response('1', { headers: { 'Cache-Control': 'max-age=1' } }));
    const r = await rpc('db_add', { p_slug: slug, p_col: c, p_data: data, p_private: body.private === true });
    if (!r.ok) return why(r);
    return json(201, { row: await r.json() }, DB_CORS);
  } catch (err) {
    console.error('db:', slug, err?.message);
    return no(502, 'could not reach the database');
  }
}

// E-mail the page's author about a new form message (Resend). Needs two secrets:
//   RESEND_API_KEY             — wrangler secret put RESEND_API_KEY
//   SUPABASE_SERVICE_ROLE_KEY  — to look up the author's address (it never leaves the worker)
// MAIL_FROM (optional var) — a sender on a domain verified in Resend, default forms@openconstructor.pw
// The same message also goes to the author's Telegram when they linked one (server/telegram.js).
async function notifyAuthor(env, slug, data){
  if (!env.SUPABASE_SERVICE_ROLE_KEY) return;
  const svc = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, Accept: 'application/json' };
  const base = `${env.SUPABASE_URL}/rest/v1/pages?slug=eq.${encodeURIComponent(slug)}`;
  let r = await fetch(base + '&select=owner,title,notify_email', { headers: svc });
  if (r.status === 400) r = await fetch(base + '&select=owner,title', { headers: svc });
  if (!r.ok) throw new Error(`pages ${r.status}`);
  const page = (await r.json())[0];
  if (!page) return;
  const rows = Object.entries(data).map(([k, v]) => [k, [].concat(v).join(', ')]);
  const tg = notifyTelegram(env, page.owner, slug, page.title, rows, HOME).catch(err => console.error('form: telegram failed', slug, err?.message));
  if (!env.RESEND_API_KEY || page.notify_email === false) return tg;
  const u = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${page.owner}`, { headers: svc });
  if (!u.ok) throw new Error(`user ${u.status}`);
  const to = (await u.json())?.email;
  if (!to) return tg;
  const replyTo = rows.map(([, v]) => v).find(v => /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(v.trim()));
  const pageUrl = `${HOME}/p/${slug}`, title = page.title || slug;
  const html = `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:560px;margin:0 auto;color:#18181b">
<p style="margin:0 0 4px;color:#71717a;font-size:13px">New message from your page</p>
<h2 style="margin:0 0 16px;font-size:20px"><a href="${pageUrl}" style="color:#18181b;text-decoration:none">${esc(title)}</a></h2>
<table style="width:100%;border-collapse:collapse;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:8px 12px 8px 0;color:#71717a;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:8px 0;white-space:pre-wrap">${esc(v)}</td></tr>`).join('')}</table>
<p style="margin:20px 0 0;color:#71717a;font-size:12px">All messages are in the editor: publish → your published pages → ✉. ${replyTo ? 'Reply to this e-mail to answer the sender.' : ''} To stop these e-mails, switch off ✉ e-mail for this page there.</p>
<p style="margin:8px 0 0;color:#a1a1aa;font-size:12px">openconstructor · <a href="${HOME}" style="color:#a1a1aa">openconstructor.pw</a></p></div>`;
  const text = `New message from ${pageUrl}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nAll messages: open the editor → publish → your published pages → ✉.`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || 'openconstructor <forms@openconstructor.pw>', to: [to], subject: `New message from /p/${slug}`, html, text, ...(replyTo ? { reply_to: replyTo.trim() } : {}) }),
  });
  await tg;
  if (!res.ok) throw new Error(`resend ${res.status} ${(await res.text()).slice(0, 200)}`);
}

async function servePage(request, env, ctx, slug, screen = '', base = null){
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  if (!SLUG_RE.test(slug)) return notice(404, 'page not found', 'There is no published page at this address.');

  const cache = caches.default;
  const key = new Request(`${HOME}/p/${slug}`, { method: 'GET' });
  let res = await cache.match(key);
  if (!res) {
    let rows;
    try {
      const headers = { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, Accept: 'application/json' };
      const base = `${env.SUPABASE_URL}/rest/v1/pages?slug=eq.${encodeURIComponent(slug)}`;
      // moderated pages (hidden = true) disappear; fall back step by step if migrations haven't been run yet
      let api = await fetch(base + '&select=html,title,paused&hidden=eq.false', { headers });
      if (api.status === 400) api = await fetch(base + '&select=html,title&hidden=eq.false', { headers });
      if (api.status === 400) api = await fetch(base + '&select=html,title', { headers });
      if (!api.ok) throw new Error(`supabase ${api.status}`);
      rows = await api.json();
    } catch (err) {
      console.error('publish: fetch failed', slug, err?.message);
      return notice(502, 'temporarily unavailable', 'This page could not be loaded right now. Please try again in a minute.');
    }
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || typeof row.html !== 'string') {
      return notice(404, 'page not found', 'This page does not exist or was unpublished by its author.');
    }
    if (row.paused) return notice(404, 'page is turned off', 'The author has turned this page off for now. Try again later.');
    const [hash, pro] = await Promise.all([shotHash(env, slug).catch(() => ''), ownerIsPro(env, slug)]);
    res = formsWork(new Response(inject(row.html, slug, row.title, hash, pro), { status: 200, headers: { ...headersFor(row.html), 'Cache-Control': 'public, max-age=60' } }), slug);
    ctx.waitUntil(cache.put(key, res.clone()));
  }
  res = await routeScreens(res, screen, base ?? `/p/${slug}`, base === '');
  if (!res) return notice(404, 'page not found', 'This page has no screen with that name.');
  if (request.method === 'GET') ctx.waitUntil(countView(request, env, slug).catch(() => {}));
  return request.method === 'HEAD' ? new Response(null, res) : res;
}

// Screens of a multi-screen page get their own addresses: /p/slug/<screen> (or /<screen> on a custom
// domain). Links to "#screen" become real links, and the asked screen is the one shown.
const SCREEN_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
async function routeScreens(res, screen, base, custom){
  const html = await res.text();
  const ids = [...html.matchAll(/<section class="oc-screen" id="([a-z0-9-]+)"/g)].map(m => m[1]);
  if (screen && !ids.includes(screen)) return null;
  const headers = new Headers(res.headers);
  if (custom) headers.delete('X-Robots-Tag'); // the owner's own domain may be indexed
  const out = new Response(html, { status: res.status, headers });
  if (!ids.length) return out;
  const set = new Set(ids), first = ids[0];
  const link = id => id === first ? (base || '/') : `${base}/${id}`;
  let rw = new HTMLRewriter().on('a[href^="#"]', { element(el){ const id = el.getAttribute('href').slice(1); if (set.has(id)) el.setAttribute('href', link(id)); } });
  if (screen && screen !== first) rw = rw.on('head', { element(el){ el.append(`<style>.oc-screen{display:none!important}#${screen}{display:block!important}</style>`, { html: true }); } });
  return rw.transform(out);
}

// ---------- custom domains (Cloudflare for SaaS): mysite.com → a published page ----------
// Visitors' domains point a CNAME at DOMAIN_TARGET; a second deploy of this worker (wrangler.domains.jsonc,
// route */*) receives that traffic. The host → slug map is the `domains` table (supabase/domains.sql).
const MAIN_HOSTS = new Set(['openconstructor.pw', 'www.openconstructor.pw', 'localhost', '127.0.0.1']);
const DOMAIN_TARGET = 'domains.openconstructor.pw';
const HOST_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_DOMAINS = 3;
const isMainHost = h => MAIN_HOSTS.has(h) || h.endsWith('.workers.dev');
async function domainSlug(env, ctx, host){
  const cache = caches.default, key = new Request(`${HOME}/__domain/${encodeURIComponent(host)}`);
  const hit = await cache.match(key);
  if (hit) return (await hit.text()) || null;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/domains?host=eq.${encodeURIComponent(host)}&select=slug`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, Accept: 'application/json' } });
  const rows = r.ok ? await r.json() : [];
  const slug = (Array.isArray(rows) && rows[0]?.slug) || '';
  ctx.waitUntil(cache.put(key, new Response(slug, { headers: { 'Cache-Control': 'max-age=120' } })));
  return slug || null;
}
async function customDomain(request, env, ctx, url){
  if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (url.pathname === '/favicon.ico') return new Response(null, { status: 404 });
  const slug = await domainSlug(env, ctx, url.hostname.toLowerCase());
  if (!slug) return notice(404, 'domain not connected', 'This domain is not connected to a page on openconstructor yet.');
  const m = /^\/(?:([a-z0-9][a-z0-9-]{0,47})\/?)?$/.exec(url.pathname);
  if (!m) return notice(404, 'page not found', 'There is nothing at this address.');
  return servePage(request, env, ctx, slug, m[1] || '', '');
}
// /api/domain — GET ?slug= (domains of my page + status), POST {slug, host} (connect), DELETE ?host= (disconnect)
async function domainApi(request, env, ctx, url){
  const token = bearer(request);
  const user = token && await supabaseUser(env, token);
  if (!user) return fail(401, 'Sign in first.');
  if (!env.CF_API_TOKEN || !env.CF_ZONE_ID || !env.SUPABASE_SERVICE_ROLE_KEY) return fail(503, 'Custom domains are not set up on this server yet.');
  const svc = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' };
  const db = (q, init = {}) => fetch(`${env.SUPABASE_URL}/rest/v1/${q}`, { ...init, headers: { ...svc, ...(init.headers || {}) } });
  const cf = async (path, init = {}) => { const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/custom_hostnames${path}`, { ...init, headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' } }); return r.json().catch(() => ({ success: false })); };
  const view = (host, h) => ({ host, target: DOMAIN_TARGET, status: h?.status || 'pending', ssl: h?.ssl?.status || 'pending', txt: h?.ownership_verification || null, errors: [...(h?.verification_errors || []), ...(h?.ssl?.validation_errors || []).map(e => e.message)].filter(Boolean).slice(0, 3) });
  const purge = host => ctx.waitUntil(caches.default.delete(new Request(`${HOME}/__domain/${encodeURIComponent(host)}`)));

  if (request.method === 'GET') {
    const slug = url.searchParams.get('slug') || '';
    if (!SLUG_RE.test(slug)) return fail(400, 'Bad page.');
    const rows = await (await db(`domains?owner=eq.${user.id}&slug=eq.${slug}&select=host,cf_id`)).json();
    const list = await Promise.all((Array.isArray(rows) ? rows : []).map(async r => view(r.host, r.cf_id ? (await cf('/' + r.cf_id)).result : null)));
    return json(200, { domains: list, target: DOMAIN_TARGET });
  }
  if (request.method === 'POST') {
    let d; try { d = await request.json(); } catch { return fail(400, 'Bad request.'); }
    const slug = String(d?.slug || '');
    const host = String(d?.host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
    if (!SLUG_RE.test(slug)) return fail(400, 'Bad page.');
    if (!HOST_RE.test(host) || isMainHost(host) || host.endsWith('.openconstructor.pw')) return fail(400, 'That doesn\'t look like a domain you own (example: www.mysite.com).');
    const page = await (await db(`pages?slug=eq.${slug}&owner=eq.${user.id}&select=slug`)).json();
    if (!Array.isArray(page) || !page.length) return fail(403, 'This is not your page.');
    const existing = await (await db(`domains?host=eq.${encodeURIComponent(host)}&select=owner,cf_id`)).json();
    if (existing?.[0] && existing[0].owner !== user.id) return fail(409, 'This domain is already connected to another page.');
    if (existing?.[0]) {
      await db(`domains?host=eq.${encodeURIComponent(host)}`, { method: 'PATCH', body: JSON.stringify({ slug }) });
      purge(host);
      return json(200, view(host, existing[0].cf_id ? (await cf('/' + existing[0].cf_id)).result : null));
    }
    const mine = await (await db(`domains?owner=eq.${user.id}&select=host`)).json();
    if (Array.isArray(mine) && mine.length >= MAX_DOMAINS) return fail(429, `Up to ${MAX_DOMAINS} domains per account for now.`);
    let made = await cf('', { method: 'POST', body: JSON.stringify({ hostname: host, ssl: { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } } }) });
    if (!made.success) {
      const found = await cf('?hostname=' + encodeURIComponent(host));
      if (found.result?.[0]) made = { success: true, result: found.result[0] };
      else return fail(502, `Cloudflare: ${made.errors?.[0]?.message || 'could not add the domain'}`);
    }
    const ins = await db('domains', { method: 'POST', body: JSON.stringify({ host, slug, owner: user.id, cf_id: made.result.id }) });
    if (!ins.ok) return fail(502, 'Could not save the domain.');
    purge(host);
    return json(200, view(host, made.result));
  }
  if (request.method === 'DELETE') {
    const host = String(url.searchParams.get('host') || '').toLowerCase();
    const rows = await (await db(`domains?host=eq.${encodeURIComponent(host)}&owner=eq.${user.id}&select=cf_id`)).json();
    if (!Array.isArray(rows) || !rows.length) return fail(404, 'Not found.');
    if (rows[0].cf_id) await cf('/' + rows[0].cf_id, { method: 'DELETE' });
    await db(`domains?host=eq.${encodeURIComponent(host)}&owner=eq.${user.id}`, { method: 'DELETE' });
    purge(host);
    return json(200, { ok: true });
  }
  return fail(405, 'Method not allowed', { Allow: 'GET, POST, DELETE' });
}

// ---------- brand kit: colours, fonts and logo of a website (for the editor's "brand" window) ----------
const BRAND_MAX = 1_500_000;
async function fetchText(url, max = BRAND_MAX){
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; openconstructor-brand/1.0)', Accept: 'text/html,text/css,*/*' }, redirect: 'follow', cf: { cacheTtl: 3600 } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const t = await r.text();
  return t.slice(0, max);
}
const hexOf = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
function normColor(c){
  c = c.trim().toLowerCase();
  let m = c.match(/^#([0-9a-f]{3})$/); if (m) return '#' + m[1].split('').map(x => x + x).join('');
  m = c.match(/^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/); if (m) return '#' + m[1];
  m = c.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?/); if (m) { if (m[4] && parseFloat(m[4]) < (m[4].endsWith('%') ? 50 : 0.5)) return null; return hexOf(+m[1], +m[2], +m[3]); }
  return null;
}
const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const lum = h => { const [r, g, b] = rgb(h).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
const sat = h => { const [r, g, b] = rgb(h).map(v => v / 255), mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx === 0 ? 0 : (mx - mn) / mx; };
const far = (a, b) => rgb(a).reduce((s, v, i) => s + Math.abs(v - rgb(b)[i]), 0) > 90;
// ---------- Web access for the AI: /api/web?q=search words  or  /api/web?url=https://… ----------
// Search via DuckDuckGo's HTML page (Wikipedia as a fallback), then the text of the top pages. Results are
// cached for an hour; one lookup per visitor per second.
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[|.*\.local$|.*\.internal$)/i;
const publicUrl = raw => {
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) return null; // file:, data:, ftp: …
  let u; try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || PRIVATE_HOST.test(u.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(u.hostname)) return null;
  return u;
};
const decodeEntities = t => t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x?([0-9a-f]+);/gi, (m, n) => { const c = parseInt(n, /x/i.test(m) ? 16 : 10); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ' '; }).replace(/&[a-z]+;/gi, ' ');
const pageText = html => decodeEntities(html.replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t\r\f\v]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
async function readPage(u, max){
  const r = await fetch(u.href, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; openconstructor-web/1.0; +https://openconstructor.pw)', Accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' }, redirect: 'follow', signal: AbortSignal.timeout(5000), cf: { cacheTtl: 3600 } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const type = r.headers.get('Content-Type') || '';
  if (!/text\/html|text\/plain|application\/xhtml/i.test(type)) throw new Error('not a web page');
  const html = (await r.text()).slice(0, 600_000);
  const title = decodeEntities(((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim()).slice(0, 160);
  const desc = decodeEntities((html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i) || [])[1] || '').slice(0, 300);
  return { url: r.url || u.href, title, text: ((desc ? desc + '\n' : '') + pageText(html)).slice(0, max) };
}
async function ddgSearch(q){
  const r = await fetch('https://html.duckduckgo.com/html/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0 (compatible; openconstructor-web/1.0)' }, body: 'q=' + encodeURIComponent(q), signal: AbortSignal.timeout(5000) });
  if (!r.ok) return [];
  const html = await r.text(), out = [];
  for (const m of html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g)) {
    let link = decodeEntities(m[1]); const uddg = link.match(/[?&]uddg=([^&]+)/); if (uddg) link = decodeURIComponent(uddg[1]);
    if (/duckduckgo\.com\/y\.js|ad_provider/.test(link)) continue; // ads
    out.push({ title: decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim(), url: link, snippet: decodeEntities(m[3].replace(/<[^>]+>/g, '')).trim() });
    if (out.length >= 6) break;
  }
  return out;
}
// DuckDuckGo's text-only page: answers when the html page turns server requests away
async function ddgLite(q){
  const r = await fetch('https://lite.duckduckgo.com/lite/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0 (compatible; openconstructor-web/1.0)' }, body: 'q=' + encodeURIComponent(q), signal: AbortSignal.timeout(5000) });
  if (!r.ok) return [];
  const html = await r.text(), out = [], snippets = [...html.matchAll(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g)].map(m => decodeEntities(m[1].replace(/<[^>]+>/g, '')).trim());
  for (const [i, m] of [...html.matchAll(/<a[^>]+href=['"]([^'"]+)['"][^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/g)].entries()) {
    let link = decodeEntities(m[1]); const uddg = link.match(/[?&]uddg=([^&]+)/); if (uddg) link = decodeURIComponent(uddg[1]);
    if (/duckduckgo\.com\/y\.js|ad_provider/.test(link)) continue;
    out.push({ title: decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim(), url: link.startsWith('//') ? 'https:' + link : link, snippet: snippets[i] || '' });
    if (out.length >= 6) break;
  }
  return out;
}
async function wikiSearch(q){
  const r = await fetch('https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=' + encodeURIComponent(q), { headers: { 'User-Agent': 'openconstructor-web/1.0 (https://openconstructor.pw)' }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) return [];
  const j = await r.json();
  return (j?.query?.search || []).map(x => ({ title: x.title, url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(x.title.replace(/ /g, '_')), snippet: decodeEntities(String(x.snippet).replace(/<[^>]+>/g, '')) }));
}
async function web(request, ctx, url){
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200), raw = (url.searchParams.get('url') || '').trim();
  if (!q && !raw) return fail(400, 'Ask for ?q=words or ?url=address');
  const ip = request.headers.get('cf-connecting-ip') || 'unknown', cache = caches.default;
  const key = new Request(`${HOME}/__web/${q ? 'q/' + encodeURIComponent(q.toLowerCase()) : 'u/' + encodeURIComponent(raw)}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  const gate = new Request(`${HOME}/__webgate/${encodeURIComponent(ip)}`);
  if (await cache.match(gate)) return fail(429, 'Please wait a second');
  await cache.put(gate, new Response('1', { headers: { 'Cache-Control': 'max-age=1' } }));
  let data;
  if (raw) {
    const u = publicUrl(raw); if (!u) return fail(400, 'Only public websites can be read');
    try { data = { pages: [await readPage(u, 7000)] }; } catch (e) { return fail(502, `Couldn't open the site (${e.message})`); }
  } else {
    let results = await ddgSearch(q).catch(() => []);
    if (!results.length) results = await ddgLite(q).catch(() => []);
    if (!results.length) results = await wikiSearch(q).catch(() => []);
    // the text of the first two readable results, for facts the snippets don't carry
    const pages = (await Promise.all(results.slice(0, 3).map(r => { const u = publicUrl(r.url); return u ? readPage(u, 2500).catch(() => null) : null; }))).filter(Boolean).slice(0, 2);
    data = { query: q, results, pages };
  }
  const res = json(200, data, { 'Cache-Control': 'public, max-age=3600' });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function brand(request, url){
  const target = url.searchParams.get('url') || '';
  let u;
  try { u = new URL(/^https?:\/\//i.test(target) ? target : 'https://' + target); } catch { return fail(400, 'That address doesn\'t look like a website'); }
  if (!/^https?:$/.test(u.protocol) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[)/i.test(u.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(u.hostname)) return fail(400, 'Only public websites can be read');
  // one request per visitor every 5 seconds
  const ip = request.headers.get('cf-connecting-ip') || 'unknown', cache = caches.default, gate = new Request(`${HOME}/__brand/${encodeURIComponent(ip)}`);
  if (await cache.match(gate)) return fail(429, 'Please wait a few seconds');
  await cache.put(gate, new Response('1', { headers: { 'Cache-Control': 'max-age=5' } }));
  let html;
  try { html = await fetchText(u.href); } catch (e) { return fail(502, `Couldn't open the site (${e.message})`); }
  const abs = h => { try { return new URL(h, u).href; } catch { return null; } };
  const attr = (tag, name) => (tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, 'i')) || [])[1];
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map(m => m[0]);
  const meta = key => { const t = metas.find(x => new RegExp(`(?:name|property)\\s*=\\s*["']${key}["']`, 'i').test(x)); return t ? attr(t, 'content') : null; };
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map(m => m[0]);
  // CSS: inline styles plus up to 3 stylesheets
  let css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n') + '\n' + [...html.matchAll(/style\s*=\s*"([^"]*)"/gi)].map(m => m[1]).join(';');
  const sheets = links.filter(l => /rel\s*=\s*["'][^"']*stylesheet/i.test(l)).map(l => abs(attr(l, 'href'))).filter(Boolean).slice(0, 3);
  for (const href of sheets) { try { css += '\n' + await fetchText(href, 400_000); } catch {} }
  // colours by frequency; CSS custom properties named like brand/primary/accent count extra
  const counts = new Map();
  const bump = (c, w = 1) => { const h = normColor(c); if (h) counts.set(h, (counts.get(h) || 0) + w); };
  for (const m of css.matchAll(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi)) bump(m[0]);
  for (const m of css.matchAll(/--[\w-]*(?:primary|brand|accent|main|highlight)[\w-]*\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\))/gi)) bump(m[1], 25);
  const theme = meta('theme-color'); if (theme) bump(theme, 30);
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const vivid = sorted.filter(h => sat(h) > .35 && lum(h) > .03 && lum(h) < .85);
  const primary = vivid[0] || sorted.find(h => lum(h) > .05 && lum(h) < .8) || '#e8875c';
  const accent = vivid.find(h => far(h, primary)) || null;
  // background / text from the body rule if present, else the most used very light / very dark colours
  const bodyRule = (css.match(/(?:^|[}\s,])(?:html|body)\s*\{([^}]*)\}/i) || [])[1] || '';
  const bodyBg = normColor((bodyRule.match(/background(?:-color)?\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i) || [])[1] || '');
  const bodyFg = normColor((bodyRule.match(/(?:^|;)\s*color\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i) || [])[1] || '');
  const background = bodyBg || sorted.find(h => lum(h) > .85) || '#ffffff';
  const text = bodyFg || (lum(background) > .5 ? sorted.find(h => lum(h) < .08) || '#18181b' : sorted.find(h => lum(h) > .8) || '#fafafa');
  // fonts: the most used family that isn't a generic or icon font
  const fonts = new Map();
  for (const m of css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
    const first = m[1].split(',')[0].trim().replace(/^["']|["']$/g, '');
    if (!first || /^(inherit|initial|unset|var\(|system-ui|sans-serif|serif|monospace|-apple-system|blinkmacsystemfont)|icon|awesome|material|katex|mathjax/i.test(first)) continue;
    fonts.set(first, (fonts.get(first) || 0) + 1);
  }
  const font = [...fonts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const radii = [...css.matchAll(/border-radius\s*:\s*(\d+(?:\.\d+)?)px/gi)].map(m => +m[1]).filter(v => v > 0 && v < 60);
  const radius = radii.length ? radii.sort((a, b) => a - b)[Math.floor(radii.length / 2)] : null;
  // logo: og:image is often a big banner, so prefer icons; embed small images as data URLs (the canvas allows no remote images)
  const iconHref = (links.find(l => /rel\s*=\s*["'][^"']*apple-touch-icon/i.test(l)) || links.find(l => /rel\s*=\s*["'][^"']*\bicon\b/i.test(l)));
  let logo = null;
  for (const src of [iconHref && abs(attr(iconHref, 'href')), abs('/favicon.ico')].filter(Boolean)) {
    try {
      const r = await fetch(src, { cf: { cacheTtl: 3600 } });
      const type = r.headers.get('content-type') || '';
      if (!r.ok || !/^image\//.test(type)) continue;
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length > 150_000) continue;
      let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      logo = `data:${type.split(';')[0]};base64,${btoa(bin)}`; break;
    } catch {}
  }
  const name = (meta('og:site_name') || (html.match(/<title[^>]*>([^<]*)/i) || [])[1] || u.hostname).trim().split(/\s[|–—-]\s/)[0].slice(0, 60);
  const description = (meta('description') || meta('og:description') || '').trim().slice(0, 300);
  return json(200, { name, description, primary, accent, background, text, font, radius, logo, palette: sorted.slice(0, 12), source: u.origin });
}

// ---------- free AI (no key): signed-in users, AI_DAILY generations a day via our Groq key ----------
const AI_DAILY = 20;
const AI_GLOBAL = 900; // keep both <= the ceilings in supabase/ai.sql
const AI_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
const AI_MAX_BODY = 200_000;
const AI_MAX_TOKENS = 8000;
// Open models on Cloudflare's GPUs through the AI binding: no API keys. Tried first, in this order
// (both work on the Workers Free plan; ~10k neurons a day, then the keyed backends below answer).
// the last one is the thrifty fallback: Qwen3 30B-A3B costs the fewest neurons (~2M input / ~330k output tokens a day free)
const WORKERS_AI_MODELS = ['@cf/openai/gpt-oss-120b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/qwen/qwen3-30b-a3b-fp8'];
// output limit per Workers AI model: gpt-oss takes a whole page (8000), llama 3.3 stops at 4096
const waiMax = (model, max) => Math.min(max, /gpt-oss/.test(model) ? AI_MAX_TOKENS : 4096);

// Free-AI upstreams, tried in this order. Each one is used only if its secret is set
// (`npx wrangler secret put <SECRET>`); when one is out of quota (429) or down (5xx), the next one answers.
// Cloudflare Workers AI needs no key and goes first.
const BACKENDS = [
  { id: 'openrouter', secret: 'OPENROUTER_API_KEY', url: 'https://openrouter.ai/api/v1/chat/completions', model: 'openrouter/free', extra: { }, usage: true },
  // first: the best free designer (scripts/eval/out/after-gemini vs before-gemini). Its free tier is ~10 requests a minute, so
  // a refusal (429, or 400 'location not supported' in the EU) falls through at once to Flash-Lite, then to the rest.
  { id: 'gemini', first: true, secret: 'GEMINI_API_KEY', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: 'gemini-flash-latest', extra: { reasoning_effort: 'low' }, usage: true },
  { id: 'gemini-lite', first: true, secret: 'GEMINI_API_KEY', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: 'gemini-flash-lite-latest', extra: { reasoning_effort: 'low' }, usage: true },
  // Gemma on the same key: ~14k free requests a day. It takes no system message and at most 8192 output tokens.
  { id: 'gemma', secret: 'GEMINI_API_KEY', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: 'gemma-3-27b-it', noSystem: true, maxOut: 8192, extra: { }, usage: true },
  { id: 'mistral', secret: 'MISTRAL_API_KEY', url: 'https://api.mistral.ai/v1/chat/completions', model: 'mistral-medium-latest', extra: { } },
  { id: 'groq', secret: 'GROQ_API_KEY', url: 'https://api.groq.com/openai/v1/chat/completions', model: 'openai/gpt-oss-120b', extra: { reasoning_effort: 'low' }, usage: true },
  // Cerebras: ~1M free tokens a day, very fast; skipped until CEREBRAS_API_KEY is set (npx wrangler secret put CEREBRAS_API_KEY)
  { id: 'cerebras', secret: 'CEREBRAS_API_KEY', url: 'https://api.cerebras.ai/v1/chat/completions', model: 'gpt-oss-120b', extra: { reasoning_effort: 'low' }, usage: true },
];
const freeBackends = env => [...BACKENDS.filter(b => b.first && env[b.secret]), ...(env.AI ? WORKERS_AI_MODELS.map(model => ({ id: 'workers-ai', model })) : []), ...BACKENDS.filter(b => !b.first && env[b.secret])];
// worth trying the next backend: limits, outages, auth, size, a retired model (404 — Nov 2026: a gone Gemini model took the
// whole free AI down) — and a region the backend refuses (Gemini's free tier in the EU)
const tryNext = r => r.status === 404 || r.status === 429 || r.status === 413 || r.status >= 500 || r.status === 402 || r.status === 401 || r.status === 403 || (r.status === 400 && /location|region|country|not supported/i.test(String(r.text)));
const freeBackend = env => freeBackends(env)[0]?.id || null;

// Call the upstreams in order and always answer in OpenAI chat-completions shape: { status, text, be }.
async function callUpstream(env, body){
  let last = null;
  for (const b of freeBackends(env)) {
    const r = b.id === 'workers-ai' ? await callWorkersAI(env, body, b.model) : await callOpenAICompatible(env, b, body);
    if (r.status >= 200 && r.status < 300) return r;
    last = r;
    console.error('ai: backend failed, trying next', b.id, r.status, String(r.text).slice(0, 200));
    if (!tryNext(r)) break; // a real request error: don't retry elsewhere (413: the next backend may take bigger requests)
  }
  return last || { status: 503, text: 'no backend', be: null };
}
// System messages folded into the first user message, for models that take none
function foldSystem(messages){
  const sys = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const rest = messages.filter(m => m.role !== 'system');
  if (!sys) return rest;
  const i = rest.findIndex(m => m.role === 'user');
  if (i < 0) return [{ role: 'user', content: sys }, ...rest];
  const u = rest[i];
  const content = typeof u.content === 'string' ? sys + '\n\n' + u.content : [{ type: 'text', text: sys }, ...(u.content || [])];
  return rest.map((m, j) => j === i ? { ...m, content } : m);
}
const upstreamBody = (b, body, stream, usage = true) => JSON.stringify({ model: b.model, messages: b.noSystem ? foldSystem(body.messages) : body.messages, max_tokens: b.maxOut ? Math.min(body.max_tokens, b.maxOut) : body.max_tokens, ...(stream ? { stream: true, ...(b.usage && usage ? { stream_options: { include_usage: true } } : {}) } : {}), ...b.extra });
async function callOpenAICompatible(env, b, body){
  const headers = { Authorization: `Bearer ${env[b.secret]}`, 'Content-Type': 'application/json' };
  if (b.id === 'openrouter') { headers['HTTP-Referer'] = 'https://openconstructor.pw'; headers['X-Title'] = 'openconstructor'; }
  try {
    const r = await fetch(b.url, { method: 'POST', headers, body: upstreamBody(b, body, false) });
    return { status: r.status, text: await r.text(), be: b.id };
  } catch (err) { return { status: 502, text: String(err?.message || err), be: b.id }; }
}
async function callWorkersAI(env, body, model){
  const be = 'workers-ai';
  // Workers AI binding: returns { response } — wrap it like an OpenAI completion
  try {
    const out = await env.AI.run(model, { messages: body.messages, max_tokens: waiMax(model, body.max_tokens) });
    const content = typeof out === 'string' ? out : out?.response ?? out?.choices?.[0]?.message?.content ?? '';
    return { status: 200, be, text: JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: out?.finish_reason === 'length' ? 'length' : 'stop' }], ...(out?.usage ? { usage: out.usage } : {}) }) };
  } catch (err) {
    const msg = String(err?.message || err);
    return { status: /limit|quota|neurons|429/i.test(msg) ? 429 : 502, text: msg, be };
  }
}

const json = (status, data, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});
const fail = (status, message, headers) => json(status, { error: { message } }, headers);

// AI services whose API the browser can't call directly (no CORS): the editor talks to them through
// /api/relay/<id>/models and /api/relay/<id>/chat/completions. Only these hosts and these two paths;
// the user's key passes through untouched and is never stored or logged. Same list as `relay: true` in providers.js.
const RELAY = {
  kilo: 'https://api.kilo.ai/api/gateway',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  sambanova: 'https://api.sambanova.ai/v1',
  ollama: 'https://ollama.com/v1',
  itera: 'https://api.iteracompute.com/v1',
  freeinference: 'https://freeinference.org/v1',
  llmkiwi: 'https://api.llm.kiwi/v1',
  simplellm: 'https://api.simplellm.eu/v1',
  avian: 'https://api.avian.io/v1',
  friendli: 'https://api.friendli.ai/serverless/v1',
  hpcai: 'https://api.hpc-ai.com/inference/v1',
  stepfun: 'https://api.stepfun.ai/v1',
  tencent: 'https://tokenhub.tencentmaas.com/v1',
  vlmrun: 'https://gateway.vlm.run/v1/openai',
  meldport: 'https://api.meldport.com/v1',
  router9: 'https://api.router9.com/v1',
  blockrun: 'https://api.blockrun.ai/v1',
  plugsky: 'https://plugsky.com/v1',
  clod: 'https://api.clod.io/v1',
  inferbase: 'https://api.inferbase.ai/v1',
};
async function relay(request, id, path){
  const base = RELAY[id];
  if (!base) return fail(404, 'Unknown service');
  const method = path === 'models' ? 'GET' : 'POST';
  if (request.method !== method) return fail(405, 'Method not allowed', { Allow: method });
  // only the editor itself: a browser on another site sends its own Origin
  const origin = request.headers.get('Origin');
  if (origin) { let h = ''; try { h = new URL(origin).hostname; } catch {} if (!isMainHost(h)) return fail(403, 'Not allowed'); }
  const headers = { Accept: request.headers.get('Accept') || 'application/json', 'User-Agent': 'openconstructor' };
  const auth = request.headers.get('Authorization');
  if (auth && /^Bearer\s+\S{8,400}$/i.test(auth)) headers.Authorization = auth;
  let body;
  if (method === 'POST') {
    body = await request.text();
    if (body.length > 4_000_000) return fail(413, 'Request too large');
    headers['Content-Type'] = 'application/json';
  }
  let r;
  try { r = await fetch(`${base}/${path}`, { method, headers, body, signal: request.signal }); }
  catch (e) { return fail(502, `${id} did not answer: ${String(e?.message || e).slice(0, 120)}`); }
  // the answer streams straight back; nothing from the service's own cookies or caching comes along
  const out = new Headers({ 'Cache-Control': 'no-store' });
  for (const k of ['Content-Type', 'Retry-After', 'X-RateLimit-Remaining', 'X-RateLimit-Reset']) { const v = r.headers.get(k); if (v) out.set(k, v); }
  return new Response(r.body, { status: r.status, headers: out });
}

function bearer(request){
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') || '');
  return m && m[1].split('.').length === 3 ? m[1] : null;
}
const sbHeaders = (env, token) => ({ apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' });

// Validate and normalize { model?, messages, max_tokens? }. Returns { body } or { error: Response }.
function parseAiBody(raw){
  let d;
  try { d = JSON.parse(raw); } catch { return { error: fail(400, 'Request body must be JSON.') }; }
  if (!d || !Array.isArray(d.messages) || !d.messages.length || d.messages.length > 50) return { error: fail(400, '`messages` must be a non-empty array.') };
  const messages = [];
  for (const m of d.messages) {
    if (!m || !['system', 'user', 'assistant'].includes(m.role)) return { error: fail(400, 'Each message needs a role: system, user or assistant.') };
    let content = m.content;
    if (Array.isArray(content)) {
      if (content.some(c => c && (c.type === 'image_url' || c.type === 'image' || c.image_url))) {
        return { error: fail(400, 'The free openconstructor AI is text-only: screenshots need a vision model. Connect Gemini or OpenAI with your own key.') };
      }
      content = content.map(c => (typeof c === 'string' ? c : c?.text || '')).join('');
    }
    if (typeof content !== 'string') return { error: fail(400, 'Message content must be text.') };
    messages.push({ role: m.role, content });
  }
  const model = AI_MODELS.includes(d.model) ? d.model : AI_MODELS[0];
  const max = Number.isFinite(+d.max_tokens) && +d.max_tokens > 0 ? Math.min(Math.floor(+d.max_tokens), AI_MAX_TOKENS) : AI_MAX_TOKENS;
  const body = { model, messages, max_tokens: max };
  if (model.startsWith('openai/gpt-oss')) body.reasoning_effort = 'low';
  if (d.stream === true) body.stream = true;
  return { body };
}

// ---------- streaming free AI: every backend's stream becomes OpenAI-style SSE chunks ----------
const sseChunk = (content, reasoning, finish) => `data: ${JSON.stringify({ choices: [{ delta: { ...(content ? { content } : {}), ...(reasoning ? { reasoning } : {}) }, finish_reason: finish || null }] })}\n\n`;
// Workers AI (OpenAI chunks, or {response} for older models) and OpenAI-compatible SSE → slim OpenAI chunks
function normalizeSSE(){
  const dec = new TextDecoder(), enc = new TextEncoder();
  let buf = '';
  const line = (l, ctrl) => {
    l = l.trim(); if (!l.startsWith('data:')) return;
    const d = l.slice(5).trim(); if (!d || d === '[DONE]') return;
    let j; try { j = JSON.parse(d); } catch { return; }
    if (j.error) { ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: String(j.error.message || j.error) } })}\n\n`)); return; }
    const ch = j.choices?.[0];
    const content = ch?.delta?.content ?? (typeof j.response === 'string' ? j.response : ''), reasoning = ch?.delta?.reasoning ?? ch?.delta?.reasoning_content ?? '';
    const finish = ch?.finish_reason === 'length' ? 'length' : ch?.finish_reason ? 'stop' : null;
    if (content || reasoning || finish) ctrl.enqueue(enc.encode(sseChunk(content, reasoning, finish)));
    if (j.usage && (j.usage.prompt_tokens || j.usage.completion_tokens)) ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: j.usage.prompt_tokens || 0, completion_tokens: j.usage.completion_tokens || 0 } })}\n\n`));
  };
  return new TransformStream({
    transform(chunk, ctrl){ buf += dec.decode(chunk, { stream: true }); let i; while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i), ctrl); buf = buf.slice(i + 1); } },
    flush(ctrl){ if (buf) line(buf, ctrl); ctrl.enqueue(enc.encode('data: [DONE]\n\n')); },
  });
}
// A whole (non-streamed) completion as a one-chunk stream, so the client handles one format
const oneShotSSE = text => { let content = '', usage = null; try { const j = JSON.parse(text); content = j.choices?.[0]?.message?.content || ''; usage = j.usage || null; } catch {} return new Response(sseChunk(content, '', 'stop') + (usage ? `data: ${JSON.stringify({ choices: [], usage })}\n\n` : '') + 'data: [DONE]\n\n').body; };
// Like callUpstream, but returns { status, stream } — falls through to the next backend until one starts answering
async function callUpstreamStream(env, body){
  let last = null;
  for (const b of freeBackends(env)) {
    let r;
    if (b.id === 'workers-ai') {
      try {
        const out = await env.AI.run(b.model, { messages: body.messages, max_tokens: waiMax(b.model, body.max_tokens), stream: true });
        if (out instanceof ReadableStream) return { status: 200, be: b.id, stream: out.pipeThrough(normalizeSSE()) };
        const content = typeof out === 'string' ? out : out?.response ?? out?.choices?.[0]?.message?.content ?? '';
        return { status: 200, be: b.id, stream: new Response(sseChunk(content, '', 'stop') + 'data: [DONE]\n\n').body };
      } catch (err) { const msg = String(err?.message || err); r = { status: /limit|quota|neurons|429/i.test(msg) ? 429 : 502, text: msg, be: b.id }; }
    } else {
      const headers = { Authorization: `Bearer ${env[b.secret]}`, 'Content-Type': 'application/json' };
      if (b.id === 'openrouter') { headers['HTTP-Referer'] = 'https://openconstructor.pw'; headers['X-Title'] = 'openconstructor'; }
      try {
        let res = await fetch(b.url, { method: 'POST', headers, body: upstreamBody(b, body, true) });
        // a backend that rejects stream_options still answers, just without token counts
        if ((res.status === 400 || res.status === 422) && b.usage) res = await fetch(b.url, { method: 'POST', headers, body: upstreamBody(b, body, true, false) });
        if (res.ok) return { status: 200, be: b.id, stream: /event-stream/i.test(res.headers.get('content-type') || '') ? res.body.pipeThrough(normalizeSSE()) : oneShotSSE(await res.text()) };
        r = { status: res.status, text: await res.text(), be: b.id };
      } catch (err) { r = { status: 502, text: String(err?.message || err), be: b.id }; }
    }
    last = r;
    console.error('ai stream: backend failed, trying next', b.id, r.status, String(r.text).slice(0, 200));
    if (!tryNext(r)) break;
  }
  return last || { status: 503, text: 'no backend', be: null };
}

async function aiChat(request, env, ctx){
  if (request.method !== 'POST') return fail(405, 'Method not allowed', { Allow: 'POST' });
  const token = bearer(request);
  if (!freeBackend(env)) return fail(503, 'The free openconstructor AI is not configured yet. Add your own key to keep going.');

  const tooBig = () => fail(413, 'Request is too large for the free AI (200 KB max).');
  if ((+request.headers.get('Content-Length') || 0) > AI_MAX_BODY) return tooBig();
  const raw = await request.text();
  if (raw.length > AI_MAX_BODY) return tooBig();
  const parsed = parseAiBody(raw);
  if (parsed.error) return parsed.error;
  parsed.body.messages = withDesignRules(env, parsed.body.messages);

  // Pro (server/pro.js): our own model with a dollar allowance instead of the daily count. When the allowance
  // is used up or no Pro model answers, the free AI below takes over, counted like for everyone else.
  if (token) {
    const u = await supabaseUser(env, token);
    if (u && await isPro(env, u.id)) {
      const res = await proAI(env, ctx, u.id, parsed.body, normalizeSSE).catch(e => { console.error('pro: failed', e?.message); return null; });
      if (res) return res;
    }
  }

  // Signed in: the user's JWT goes to PostgREST, auth.uid() is the user whose quota is counted.
  // Signed out: a few generations a day per visitor, so people can try it before making an account.
  // Calls that belong to one message (a web search and then the answer, a retry of a garbled answer)
  // carry the same X-OC-Turn id and count once: up to 16 calls per id (a planner + 9 agents + their retries) within 10 minutes (a page built by
  // parallel section agents is a planner call plus one call per section).
  const turn = /^[0-9a-f]{16,40}$/.test(request.headers.get('X-OC-Turn') || '') ? 'turn:' + request.headers.get('X-OC-Turn') : '';
  const seen = turn && env.SYNC ? +(await env.SYNC.get(turn)) || 0 : 0;
  let quota = {};
  if (seen > 0 && seen < 16) await env.SYNC.put(turn, String(seen + 1), { expirationTtl: 600 });
  else {
    const t = token ? await takeQuota(env, token) : await anonQuota(request, env);
    if (t.error) return t.error;
    quota = t.quota;
    if (turn && env.SYNC) await env.SYNC.put(turn, '1', { expirationTtl: 600 });
  }

  let g;
  try { g = await (parsed.body.stream ? callUpstreamStream : callUpstream)(env, parsed.body); }
  catch (err) {
    console.error('ai: upstream unreachable', err?.message);
    return fail(502, 'The free AI is unreachable right now. Try again in a minute.', quota);
  }
  const text = g.text;
  if (g.status < 200 || g.status >= 300) {
    console.error('ai: upstream error', g.be, g.status, String(text).slice(0, 300));
    if (g.status === 429) return fail(503, 'The free AI is busy right now. Try again in a minute or add your own key.', quota);
    if (g.status === 413 || (g.status === 400 && /context|too long|too large|tokens/i.test(text))) return fail(413, 'This request is too long for the free AI. Try a shorter prompt or add your own key.', quota);
    return fail(502, `The free AI failed (upstream ${g.status}). Try again or add your own key.`, quota);
  }
  if (g.stream) return new Response(g.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...quota } });
  return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...quota } });
}

async function takeQuota(env, token){
  let q;
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/consume_ai_quota`, {
      method: 'POST', headers: sbHeaders(env, token), body: JSON.stringify({ daily_limit: AI_DAILY, global_limit: AI_GLOBAL }),
    });
    if (r.status === 401 || r.status === 403) return { error: fail(401, 'Your session has expired. Sign in again to use the free AI.') };
    // supabase/ai.sql not run yet (no consume_ai_quota): count in KV so the free AI still works
    if (r.status === 404) {
      const u = await supabaseUser(env, token);
      if (!u) return { error: fail(401, 'Your session has expired. Sign in again to use the free AI.') };
      return kvQuota(env, 'uq:' + u.id, AI_DAILY, `Daily free limit reached (${AI_DAILY}/day). Add your own key for unlimited use.`);
    }
    if (!r.ok) throw new Error(`supabase ${r.status}`);
    q = await r.json();
  } catch (err) {
    console.error('ai: quota check failed', err?.message);
    return { error: fail(502, 'Could not check the free AI quota right now. Try again in a minute or add your own key.') };
  }
  if (!q || typeof q !== 'object') return { error: fail(502, 'Unexpected quota response.') };
  const limit = q.limit ?? AI_DAILY;
  const quota = { 'X-OC-Quota': `${q.used ?? 0}/${limit}` };
  if (!q.ok) {
    if (q.reason === 'auth') return { error: fail(401, 'Sign in to use the free openconstructor AI.') };
    if (q.reason === 'global') return { error: fail(429, 'The free AI has reached its limit for today. Add your own key for unlimited use.', quota) };
    return { error: fail(429, `Daily free limit reached (${limit}/day). Add your own key for unlimited use.`, quota) };
  }
  return { quota };
}

// Visitors without an account: ANON_DAILY generations a day, counted per hashed IP (the IP itself is not stored).
// The 429 carries code "signin" so the editor can offer an account (AI_DAILY a day) instead of a dead end.
const ANON_DAILY = 3;
async function anonQuota(request, env){
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('oc-anon:' + ip)))].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
  return kvQuota(env, 'aq:' + hash, ANON_DAILY, `You've used the ${ANON_DAILY} free tries for today. Sign in (free, 10 seconds) to get ${AI_DAILY} generations a day.`, 'signin');
}
// A per-day counter in KV ("<key>:<YYYY-MM-DD>", expires after two days). Not atomic, which is fine for a soft limit.
async function kvQuota(env, key, limit, message, code){
  if (!env.SYNC) return code ? { error: json(401, { error: { message: 'Sign in to use the free openconstructor AI.', code } }) } : { quota: {} };
  const k = `${key}:${new Date().toISOString().slice(0, 10)}`;
  const used = +(await env.SYNC.get(k)) || 0;
  const quota = { 'X-OC-Quota': `${used}/${limit}` };
  if (used >= limit) return { error: json(429, { error: { message, ...(code ? { code } : {}) } }, quota) };
  try { await env.SYNC.put(k, String(used + 1), { expirationTtl: 172800 }); }
  catch (err) { console.error('ai: kv quota write failed', err?.message); }
  return { quota: { 'X-OC-Quota': `${used + 1}/${limit}` } };
}

// ---------- AI images: FLUX schnell on Workers AI, one picture = one free generation ----------
async function image(request, env, url, test = false){
  if (!test && request.method !== 'POST') return fail(405, 'Method not allowed', { Allow: 'POST' });
  if (!env.AI) return fail(503, 'AI images are not available on this server.');
  let prompt = 'latte art in a white cup on a wooden table, warm morning light', quota = {};
  if (!test) {
    const token = bearer(request);
    if (!token) return fail(401, 'Sign in to generate images with the free AI.');
    let d; try { d = await request.json(); } catch { return fail(400, 'Bad request.'); }
    prompt = String(d?.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (prompt.length < 3) return fail(400, 'Describe the picture in a few words.');
    const t = await takeQuota(env, token);
    if (t.error) return t.error;
    quota = t.quota;
  }
  try {
    const out = await env.AI.run('@cf/black-forest-labs/flux-1-schnell', { prompt, steps: 6 });
    if (!out?.image) throw new Error('empty image');
    const bin = atob(out.image), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', ...quota } });
  } catch (err) {
    const msg = String(err?.message || err);
    console.error('image: failed', msg.slice(0, 200));
    return fail(/limit|quota|neurons|429/i.test(msg) ? 503 : 502, 'The image could not be made right now. Try again in a minute.', quota);
  }
}

async function aiQuota(request, env){
  if (request.method !== 'GET') return fail(405, 'Method not allowed', { Allow: 'GET' });
  const token = bearer(request);
  if (!token) return fail(401, 'Sign in to use the free openconstructor AI.');
  const day = new Date().toISOString().slice(0, 10); // Supabase current_date is UTC
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/ai_usage?day=eq.${day}&select=count`, { headers: sbHeaders(env, token) });
    if (r.status === 401 || r.status === 403) return fail(401, 'Your session has expired. Sign in again.');
    if (r.status === 404 && env.SYNC) { // no ai_usage table yet: the KV counter kvQuota keeps
      const u = await supabaseUser(env, token);
      if (!u) return fail(401, 'Your session has expired. Sign in again.');
      return json(200, { used: +(await env.SYNC.get(`uq:${u.id}:${day}`)) || 0, limit: AI_DAILY });
    }
    if (!r.ok) throw new Error(`supabase ${r.status}`);
    const rows = await r.json();
    return json(200, { used: (Array.isArray(rows) && rows[0]?.count) || 0, limit: AI_DAILY });
  } catch (err) {
    console.error('ai: quota read failed', err?.message);
    return fail(502, 'Could not read the free AI quota right now.');
  }
}

/* ── Stock photos for AI-built pages ─────────────────────────
   GET /api/photo?q=latte+art&o=landscape|portrait|square&i=0
   Returns one image (bytes) for a short search query. Pexels when PEXELS_API_KEY is set, otherwise Openverse
   CC0 / public domain (no key): StockSnap first, then all photographs, only results whose title or tags name the
   subject. No real match → a photo-real FLUX picture on Workers AI (PHOTO_AI_DAILY a day).
   The editor turns it into a data: URL, so pages stay self-contained. Cached at the edge for a week. */
const PHOTO_UA = 'openconstructor/1.0 (+https://openconstructor.pw)';
async function photoSearch(env, q, o){
  if (env.PEXELS_API_KEY) {
    const r = await fetch(`https://api.pexels.com/v1/search?query=${encodeURIComponent(q)}&per_page=8&orientation=${o}`, { headers: { Authorization: env.PEXELS_API_KEY } });
    if (r.ok) {
      const d = await r.json();
      const list = (d.photos || []).map(p => ({ urls: [o === 'portrait' && p.src.portrait ? p.src.portrait : p.src.large], credit: `Photo by ${p.photographer} on Pexels` }));
      if (list.length) return list;
    }
  }
  const aspect = o === 'landscape' ? 'wide' : o === 'portrait' ? 'tall' : 'square';
  // Relevance: a result counts only if its title or tags name the subject. The subject = the query's words minus
  // generic ones ("shot", "close up", "interior", "dark"…): "espresso shot" must show espresso, never a golf shot.
  const all = q.split(' ').filter(w => w.length > 1);
  const keys = all.filter(w => !PHOTO_GENERIC.has(w));
  const subject = (keys.length ? keys : all).map(photoStem);
  const score = x => {
    const hay = ' ' + [x.title, ...(x.tags || []).map(t => t.name)].join(' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ';
    return subject.reduce((n, k) => n + (hay.includes(' ' + k) ? 1 : 0), 0);
  };
  const search = async (words, extra) => {
    const r = await fetch(`https://api.openverse.org/v1/images/?q=${encodeURIComponent(words)}&page_size=20&license=cc0,pdm&mature=false${extra}`, { headers: { 'User-Agent': PHOTO_UA } });
    if (!r.ok) return [];
    const d = await r.json();
    return (d.results || []).filter(x => !x.mature);
  };
  const pack = x => ({ urls: [x.thumbnail + '?full_size=true', x.thumbnail], credit: `${x.title || 'Photo'} — ${x.creator || 'unknown'} (${String(x.license).toUpperCase()})` });
  // StockSnap first (curated CC0 stock photography), then all photographs on Openverse; each query tried as is,
  // then reduced to its subject words (never to a generic word alone). At most 6 lookups.
  const subj = (keys.length ? keys : all);
  const tries = [...new Set([q, subj.join(' '), ...[...subj].sort((x, y) => y.length - x.length)])].filter(w => w.length > 2).slice(0, 3);
  const need = Math.max(1, Math.ceil(subject.length / 2));
  let lookups = 0;
  for (const where of ['&source=stocksnap', '&category=photograph']) {
    for (const w of tries) {
      if (++lookups > 6) break;
      const found = (await search(w, `${where}&aspect_ratio=${aspect}`)).map(x => [score(x), x]).filter(([n]) => n >= need);
      if (found.length) return found.sort((x, y) => y[0] - x[0]).slice(0, 8).map(([, x]) => pack(x));
    }
  }
  // nothing real matched: a photo-real picture made by FLUX on Workers AI (free; capped per day, the chat comes first)
  if (env.AI) return [{ ai: true, prompt: q, credit: 'AI-generated image (FLUX.1 schnell)' }];
  return [];
}
// words that describe a photo, not its subject
const PHOTO_GENERIC = new Set('shot shots close closeup up top view overhead flat lay background backdrop interior exterior modern minimal minimalist aesthetic beautiful dark light bright warm cozy cosy fresh hot cold style stylish photo image picture concept detail details lifestyle scene texture wide portrait square the a an of with and in on for at by'.split(' '));
const photoStem = w => w.length > 4 ? w.replace(/ies$/, 'y').replace(/(?<=[^s])s$/, '') : w;
const PHOTO_AI_DAILY = 40;
async function photoAI(env, prompt, o){
  const day = new Date().toISOString().slice(0, 10), k = `photo-ai:${day}`;
  const used = env.SYNC ? +(await env.SYNC.get(k)) || 0 : 0;
  if (used >= PHOTO_AI_DAILY) return null;
  if (env.SYNC) await env.SYNC.put(k, String(used + 1), { expirationTtl: 172800 });
  const frame = o === 'portrait' ? 'vertical composition' : o === 'square' ? 'square composition' : 'wide composition';
  const out = await env.AI.run('@cf/black-forest-labs/flux-1-schnell', { prompt: `professional stock photograph of ${prompt}, ${frame}, natural light, realistic, high detail, no text`, steps: 6 });
  if (!out?.image) return null;
  const bin = atob(out.image), bytes = new Uint8Array(bin.length);
  for (let n = 0; n < bin.length; n++) bytes[n] = bin.charCodeAt(n);
  return bytes;
}
async function photo(request, env, ctx, url){
  const q = (url.searchParams.get('q') || '').replace(/[^\p{L}\p{N} &'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).toLowerCase();
  if (!q) return fail(400, 'Missing ?q= search words.');
  const o = ['landscape', 'portrait', 'square'].includes(url.searchParams.get('o')) ? url.searchParams.get('o') : 'landscape';
  const i = Math.min(7, Math.max(0, parseInt(url.searchParams.get('i')) || 0));
  const cache = caches.default, key = new Request(`https://photo-cache.invalid/v6/${o}/${i}/${encodeURIComponent(q)}`);
  const hit = await cache.match(key); if (hit) return hit;
  let list;
  try { list = await photoSearch(env, q, o); } catch { list = []; }
  if (!list.length) return fail(404, 'No photo found.');
  if (list[0].ai) {
    let bytes = null;
    try { bytes = await photoAI(env, list[0].prompt, o); } catch (err) { console.error('photo: ai failed', String(err?.message || err).slice(0, 200)); }
    if (!bytes) return fail(404, 'No photo found.');
    const res = new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800', 'X-Photo-Credit': encodeURIComponent(list[0].credit) } });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }
  // start at the requested result, fall through to the next ones when a host refuses
  let img = null, pick = null, type = '';
  for (let k = 0; k < Math.min(4, list.length) && !img; k++) {
    pick = list[(i + k) % list.length];
    for (const u of pick.urls) {
      try {
        const r = await fetch(u, { headers: { 'User-Agent': PHOTO_UA }, cf: { cacheTtl: 604800 } });
        type = r.headers.get('Content-Type') || '';
        if (r.ok && type.startsWith('image/') && (+r.headers.get('Content-Length') || 0) <= 12e6) { img = r; break; }
        r.body?.cancel();
      } catch {}
    }
  }
  if (!img) return fail(502, 'Could not load the photo.');
  const res = new Response(img.body, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=604800', 'X-Photo-Credit': encodeURIComponent(pick.credit).slice(0, 400) } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

/* ── Roblox Studio sync ──────────────────────────────────────
   POST /api/sync        (signed in) { code?, spec } → { code }   stores the UI tree under a sync code
   GET  /api/sync/<code> (public, the code is the secret)        → spec, read by the Studio plugin
   One KV entry per code: { owner, updated, spec }. Re-syncing with your own code overwrites it. */
const SYNC_MAX = 1_500_000; // bytes of JSON
const SYNC_CODE = /^[a-z2-7]{12}$/;
function newCode(){
  const abc = 'abcdefghijklmnopqrstuvwxyz234567', b = crypto.getRandomValues(new Uint8Array(12));
  return [...b].map(x => abc[x & 31]).join('');
}
async function supabaseUser(env, token){
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const u = await r.json();
  return u?.id ? u : null;
}
// ---------- Page pictures: made in the editor at publish time (page-shot.js), kept in KV ----------
// Stored by content: ogc:<owner>:<hash> 1200×630 link preview · fullc:<owner>:<hash> whole page, 480px
// wide, for the gallery · hasc:<owner>:<hash> marker. shothash:<slug> points a page at a hash (owner in
// its metadata), so a rename or a re-publish of the same HTML reuses the pictures. Per account, not
// global: otherwise anyone could upload fake pictures for the hash of someone else's HTML.
// Older pages still have og:<slug> / shot:<slug>.
// shothash:<slug>   hash of the page HTML the pictures were made from. The editor skips making new
// pictures when it matches; /api/<kind>/<slug>/<hash> is cached forever (a new hash = a new address,
// so link previews refresh too); /api/<kind>/<slug> answers 304 to a matching If-None-Match.
const SHOT_MAX = 600_000;
const HASH_RE = /^[0-9a-f]{16}$/;
async function shotPut(request, env, slug){
  if (!env.SYNC) return fail(503, 'Page pictures are not configured.');
  if (!SLUG_RE.test(slug)) return fail(404, 'Unknown page.');
  const token = bearer(request);
  if (!token) return fail(401, 'Sign in first.');
  if ((+request.headers.get('Content-Length') || 0) > SHOT_MAX * 2 + 4096) return fail(413, 'Pictures are too large.');
  const user = await supabaseUser(env, token);
  if (!user) return fail(401, 'Your session has expired. Sign in again.');
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/pages?slug=eq.${encodeURIComponent(slug)}&select=owner`, { headers: sbHeaders(env, env.SUPABASE_ANON_KEY) });
  const row = r.ok ? (await r.json())[0] : null;
  if (!row || row.owner !== user.id) return fail(403, 'This is not your page.');
  let form; try { form = await request.formData(); } catch { return fail(400, 'Bad request.'); }
  const at = Date.now(), sent = String(form.get('hash') || ''), own = user.id;
  const point = async hash => {
    await env.SYNC.put('shothash:' + slug, hash, { metadata: { o: own, at } });
    // the page itself too: its og:image address carries the hash
    await Promise.all([`${HOME}/api/og/${slug}`, `${HOME}/api/shot/${slug}`, `${HOME}/p/${slug}`].map(u => caches.default.delete(new Request(u)))).catch(() => {});
    return hash;
  };
  // only a hash: reuse this account's pictures of the same HTML if they exist
  if (!form.get('og')) {
    if (!HASH_RE.test(sent) || !await env.SYNC.get(`hasc:${own}:${sent}`)) return fail(404, 'No pictures of this page yet.');
    return json(200, { ok: true, hash: await point(sent), reused: true });
  }
  const jpeg = async f => {
    if (!f || typeof f.arrayBuffer !== 'function' || f.size > SHOT_MAX) return null;
    const b = new Uint8Array(await f.arrayBuffer());
    return b[0] === 0xff && b[1] === 0xd8 ? b : null; // JPEG only
  };
  const og = await jpeg(form.get('og')), full = await jpeg(form.get('full'));
  if (!og || !full) return fail(400, 'Send two JPEG pictures under 600 KB.');
  const hash = HASH_RE.test(sent) ? sent : at.toString(16).padStart(16, '0').slice(-16);
  await Promise.all([env.SYNC.put(`ogc:${own}:${hash}`, og), env.SYNC.put(`fullc:${own}:${hash}`, full)]);
  await env.SYNC.put(`hasc:${own}:${hash}`, '1');
  await Promise.all([env.SYNC.delete('og:' + slug), env.SYNC.delete('shot:' + slug)]).catch(() => {});
  return json(200, { ok: true, hash: await point(hash) });
}
const shotRef = async (env, slug) => { const r = env.SYNC ? await env.SYNC.getWithMetadata('shothash:' + slug) : null; return { hash: r?.value || '', owner: r?.metadata?.o || '' }; };
const shotHash = async (env, slug) => (await shotRef(env, slug)).hash;
async function shotGet(request, env, ctx, kind, slug, want = ''){
  if (!SLUG_RE.test(slug) || (want && !HASH_RE.test(want))) return fail(404, 'Unknown page.');
  const { hash: cur, owner } = await shotRef(env, slug);
  const etag = cur ? `"${cur}"` : '';
  // the editor asks "is the picture for this HTML already there?" with HEAD; browsers revalidate with If-None-Match
  if (etag && (request.method === 'HEAD' || request.headers.get('If-None-Match') === etag)) {
    return new Response(null, { status: request.method === 'HEAD' ? 200 : 304, headers: { ETag: etag, 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' } });
  }
  // an old hashed address: send to the current picture
  if (want && want !== cur) return new Response(null, { status: 302, headers: { Location: `${HOME}/api/${kind}/${slug}${cur ? '/' + cur : ''}`, 'Cache-Control': 'public, max-age=300' } });
  const cache = caches.default, key = new Request(`${HOME}/api/${kind}/${slug}${want ? '/' + want : ''}`);
  let res = await cache.match(key);
  if (res) return res;
  const bytes = !env.SYNC ? null : owner && cur ? await env.SYNC.get(`${kind === 'og' ? 'ogc' : 'fullc'}:${owner}:${cur}`, 'arrayBuffer')
    : await env.SYNC.get((kind === 'og' ? 'og:' : 'shot:') + slug, 'arrayBuffer');
  if (!bytes) return kind === 'og' ? Response.redirect(`${HOME}/og.png`, 302) : fail(404, 'No picture yet.');
  res = new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': want ? 'public, max-age=31536000, immutable' : 'public, max-age=300', ...(etag ? { ETag: etag } : {}), 'Access-Control-Allow-Origin': '*' } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function syncPut(request, env){
  if (!env.SYNC) return fail(503, 'Roblox sync is not configured.');
  const token = bearer(request);
  if (!token) return fail(401, 'Sign in to sync with Roblox Studio.');
  if ((+request.headers.get('Content-Length') || 0) > SYNC_MAX) return fail(413, 'This UI is too large to sync (1.5 MB max).');
  const raw = await request.text();
  if (raw.length > SYNC_MAX) return fail(413, 'This UI is too large to sync (1.5 MB max).');
  let d; try { d = JSON.parse(raw); } catch { return fail(400, 'Request body must be JSON.'); }
  const spec = d?.spec;
  if (!spec || spec.v !== 1 || !spec.tree || spec.tree.c !== 'ScreenGui') return fail(400, 'Not a Roblox UI spec.');
  const user = await supabaseUser(env, token);
  if (!user) return fail(401, 'Your session has expired. Sign in again.');
  // one sync per user every 3 seconds (KV allows one write per key per second anyway)
  const gate = new Request(`https://sync-gate.invalid/${user.id}`);
  if (await caches.default.match(gate)) return fail(429, 'Syncing too fast — wait a few seconds.');
  await caches.default.put(gate, new Response('1', { headers: { 'Cache-Control': 'max-age=3' } }));

  let code = typeof d.code === 'string' && SYNC_CODE.test(d.code) ? d.code : null;
  if (code) {
    const prev = await env.SYNC.get('sync:' + code, 'json');
    if (prev && prev.owner !== user.id) code = null; // someone else's code: issue a fresh one
  }
  code ||= newCode();
  const updated = Date.now();
  await env.SYNC.put('sync:' + code, JSON.stringify({ owner: user.id, updated, spec }), { metadata: { updated } });
  return json(200, { code, updated });
}
async function syncGet(request, env, ctx, code){
  if (!env.SYNC) return fail(503, 'Roblox sync is not configured.');
  if (!SYNC_CODE.test(code)) return fail(404, 'Unknown sync code.');
  // the plugin's live mode polls: a 3-second edge cache keeps KV reads low
  const cache = caches.default, key = new Request(new URL(`/api/sync/${code}`, request.url).toString());
  let res = await cache.match(key);
  if (!res) {
    const row = await env.SYNC.get('sync:' + code, 'json');
    if (!row) return fail(404, 'Unknown sync code. Copy it again from openconstructor → Export → Sync to Roblox Studio.');
    res = new Response(JSON.stringify({ updated: row.updated, spec: row.spec }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3' } });
    ctx.waitUntil(cache.put(key, res.clone()));
  }
  return res;
}

// Every worker response on the main domain (/p/*, /api/*) is HTTPS-only and not MIME-sniffed.
// Static files get the full set from public/_headers. Customers' own domains are left alone:
// HSTS there is their decision.
const SECURITY = { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains', 'X-Content-Type-Options': 'nosniff' };
function secure(res){
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY)) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(request, env, ctx){
    const res = await route(request, env, ctx);
    return isMainHost(new URL(request.url).hostname) ? secure(res) : res;
  },
};

// ---------- Weekly challenge: one theme a week (UTC, Monday to Monday), entries and votes in KV ----------
// ch:<week> = { entries: { <slug>: { title, owner, votes, at } } } · chv:<week>:<slug>:<user> = a vote (one per person per page)
// Entering needs your own listed page; voting needs an account. Nothing here needs SQL.
const WEEK_MS = 7 * 864e5, WEEK0 = Date.UTC(1970, 0, 5); // a Monday
const CH_THEMES = [
  ['A coffee shop that roasts its own beans', 'Landing page for a small coffee roastery: menu, beans of the month, visit us'],
  ['Login screen', 'A login and sign-up screen for an app, with a memorable look'],
  ['Portfolio of a photographer', 'Portfolio site for a street photographer: big photos, series, contact'],
  ['Pricing page', 'A pricing page with three plans, a comparison table and FAQ'],
  ['Weather app', 'A weather app screen: now, hourly, 7 days'],
  ['Music festival', 'Landing page for a summer music festival: lineup, tickets, map'],
  ['Dashboard for a tiny startup', 'Analytics dashboard: revenue, users, a chart and a table'],
  ['Recipe page', 'A recipe page: ingredients with servings, steps, timer'],
  ['Game main menu', 'Main menu for an indie game: play, settings, credits, animated background'],
  ['Bookstore', 'Online shop for an independent bookstore: featured books, staff picks, cart'],
  ['Personal link page', 'A one-page link-in-bio for a creator'],
  ['Error 404', 'A 404 page people would want to share'],
  ['Fitness tracker', 'A fitness tracker app: today, workouts, progress'],
  ['Travel agency', 'Landing page for trips to one country: routes, prices, reviews'],
  ['Product launch', 'Launch page for a new gadget: hero, features, specs, pre-order'],
  ['Chat app', 'A messenger screen: chats list, conversation, composer'],
  ['Museum exhibition', 'Page for a museum exhibition: works, dates, tickets'],
  ['Habit tracker', 'A habit tracker mini-app that saves progress'],
  ['Restaurant menu', 'A restaurant menu page with categories and dishes'],
  ['Conference', 'Website for a tech conference: speakers, schedule, venue'],
  ['Settings screen', 'A settings screen for an app: account, notifications, theme, privacy'],
  ['Plant shop', 'Shop for house plants: catalog, care tips, delivery'],
  ['Space mission', 'A site about a space mission: timeline, crew, live status'],
  ['Newsletter', 'Landing page for a weekly newsletter: past issues, sign-up'],
  ['Calculator', 'A beautiful calculator mini-app'],
  ['Hotel booking', 'Hotel page: rooms, dates picker, amenities, booking'],
];
const chWeek = (t = Date.now()) => Math.floor((t - WEEK0) / WEEK_MS);
const chTheme = w => { const [title, prompt] = CH_THEMES[((w % CH_THEMES.length) + CH_THEMES.length) % CH_THEMES.length]; return { title, prompt }; };
const chEnds = w => new Date(WEEK0 + (w + 1) * WEEK_MS).toISOString();
async function chLoad(env, w){ return (await env.SYNC.get('ch:' + w, 'json')) || { entries: {} }; }
const chList = d => Object.entries(d.entries).map(([slug, e]) => ({ slug, title: e.title, votes: e.votes || 0, at: e.at })).sort((a, b) => b.votes - a.votes || a.at - b.at);

async function challenge(request, env, ctx, url, action){
  if (!env.SYNC) return fail(503, 'The challenge is not configured.');
  const w = chWeek();
  if (request.method === 'GET' && !action) {
    const cached = await caches.default.match(new Request(`https://challenge.invalid/${w}`));
    if (cached) return cached;
    const [now, prev] = await Promise.all([chLoad(env, w), chLoad(env, w - 1)]);
    const last = chList(prev);
    const res = json(200, { week: w, ...chTheme(w), ends: chEnds(w), entries: chList(now),
      last: { week: w - 1, ...chTheme(w - 1), winner: last[0] && last[0].votes > 0 ? last[0] : null, entries: last.length } },
      { 'Cache-Control': 'public, max-age=30' });
    ctx.waitUntil(caches.default.put(new Request(`https://challenge.invalid/${w}`), res.clone()));
    return res;
  }
  if (request.method !== 'POST' || !['enter', 'vote', 'leave'].includes(action)) return fail(405, 'Method not allowed');
  const token = bearer(request);
  if (!token) return fail(401, action === 'vote' ? 'Sign in to vote.' : 'Sign in to enter.');
  let body; try { body = await request.json(); } catch { return fail(400, 'Request body must be JSON.'); }
  const slug = String(body?.slug || '');
  if (!/^[a-z0-9][a-z0-9-]{2,47}$/.test(slug)) return fail(400, 'Unknown page.');
  const user = await supabaseUser(env, token);
  if (!user) return fail(401, 'Your session has expired. Sign in again.');
  const gate = new Request(`https://challenge-gate.invalid/${user.id}`);
  if (await caches.default.match(gate)) return fail(429, 'Too fast — try again in a moment.');
  await caches.default.put(gate, new Response('1', { headers: { 'Cache-Control': 'max-age=2' } }));
  const d = await chLoad(env, w);

  if (action === 'enter' || action === 'leave') {
    // the page must be the user's own and shown in the gallery (read with the user's own token: RLS decides)
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/pages?select=slug,title,owner,listed,hidden&slug=eq.${slug}`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    const page = r.ok ? (await r.json())[0] : null;
    if (!page || page.owner !== user.id) return fail(403, 'You can only enter your own pages.');
    if (action === 'leave') { delete d.entries[slug]; }
    else {
      if (!page.listed || page.hidden) return fail(400, 'Show the page in the community gallery first.');
      const mine = Object.values(d.entries).filter(e => e.owner === user.id).length;
      if (!d.entries[slug] && mine >= 3) return fail(400, 'Three entries a week at most.');
      d.entries[slug] = { title: String(page.title || slug).slice(0, 120), owner: user.id, votes: d.entries[slug]?.votes || 0, at: d.entries[slug]?.at || Date.now() };
    }
  } else {
    const e = d.entries[slug];
    if (!e) return fail(404, 'That page is not in this week\'s challenge.');
    if (e.owner === user.id) return fail(400, 'You can\'t vote for your own page.');
    const key = `chv:${w}:${slug}:${user.id}`;
    if (await env.SYNC.get(key)) return json(200, { ok: true, already: true, votes: e.votes || 0 });
    await env.SYNC.put(key, '1', { expirationTtl: 60 * 864e2 });
    e.votes = (e.votes || 0) + 1;
  }
  await env.SYNC.put('ch:' + w, JSON.stringify(d));
  ctx.waitUntil(caches.default.delete(new Request(`https://challenge.invalid/${w}`)));
  return json(200, { ok: true, votes: d.entries[slug]?.votes || 0, entered: !!d.entries[slug] });
}

async function route(request, env, ctx){
    const url = new URL(request.url);
    if (url.protocol === 'http:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') { url.protocol = 'https:'; return Response.redirect(url.toString(), 301); }
    if (!isMainHost(url.hostname)) return customDomain(request, env, ctx, url);
    if (url.pathname === '/api/domain') return domainApi(request, env, ctx, url);
    if (url.pathname === '/api/ai' || url.pathname === '/api/ai/') return aiChat(request, env, ctx);
    if (url.pathname === '/api/pro') return proStatus(request, env, bearer(request));
    if (url.pathname === '/api/sponsors/webhook') return sponsorsWebhook(request, env);
    if (url.pathname === '/api/patreon/start') {
      if (request.method !== 'POST') return fail(405, 'Method not allowed', { Allow: 'POST' });
      const t = bearer(request), u = t ? await supabaseUser(env, t) : null;
      return patreonStart(env, url, u?.id || null);
    }
    if (url.pathname === '/api/patreon/callback') return patreonCallback(env, url, forgetPro);
    if (url.pathname === '/api/patreon/webhook') return patreonWebhook(env, request, forgetPro);
    if (url.pathname === '/api/telegram/webhook') return request.method === 'POST' ? telegramWebhook(request, env) : fail(405, 'Method not allowed', { Allow: 'POST' });
    if (url.pathname === '/api/telegram' || url.pathname === '/api/telegram/start') {
      const t = bearer(request), u = t ? await supabaseUser(env, t) : null;
      return telegramApi(request, env, url, u?.id || null);
    }
    if (url.pathname === '/api/ai/quota') return aiQuota(request, env);
    const rm = /^\/api\/relay\/([a-z0-9-]+)\/(models|chat\/completions)$/.exec(url.pathname);
    if (rm) return relay(request, rm[1], rm[2]);
    if (url.pathname === '/api/image') return image(request, env, url);
    if (url.pathname === '/api/photo') return request.method === 'GET' ? photo(request, env, ctx, url) : fail(405, 'Method not allowed', { Allow: 'GET' });
    if (url.pathname === '/api/sync') return request.method === 'POST' ? syncPut(request, env) : fail(405, 'Method not allowed', { Allow: 'POST' });
    const pm = /^\/api\/(shot|og)\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
    if (pm) return request.method === 'POST' && pm[1] === 'shot' && !pm[3] ? shotPut(request, env, decodeURIComponent(pm[2])) : request.method === 'GET' || request.method === 'HEAD' ? shotGet(request, env, ctx, pm[1], decodeURIComponent(pm[2]), pm[3] || '') : fail(405, 'Method not allowed', { Allow: 'GET, POST' });
    const sm = /^\/api\/sync\/([^/]+)$/.exec(url.pathname);
    if (sm) return request.method === 'GET' ? syncGet(request, env, ctx, sm[1]) : fail(405, 'Method not allowed', { Allow: 'GET' });
    const dm = /^\/api\/db\/([^/]+)$/.exec(url.pathname);
    if (dm) return dbApi(request, env, decodeURIComponent(dm[1]), url);
    const fm = /^\/api\/form\/([^/]+)$/.exec(url.pathname);
    if (fm) return request.method === 'POST' ? formSubmit(request, env, ctx, decodeURIComponent(fm[1])) : fail(405, 'Method not allowed', { Allow: 'POST' });
    const cm = /^\/api\/challenge(?:\/(enter|vote|leave))?\/?$/.exec(url.pathname);
    if (cm) return challenge(request, env, ctx, url, cm[1]);
    if (url.pathname === '/api/web') return request.method === 'GET' ? web(request, ctx, url) : fail(405, 'Method not allowed', { Allow: 'GET' });
    if (url.pathname === '/api/brand') return request.method === 'GET' ? brand(request, url) : fail(405, 'Method not allowed', { Allow: 'GET' });
    if (url.pathname.startsWith('/api/')) return fail(404, 'Not found');
    const m = /^\/p\/([^/]+)(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (m) {
      let slug = '', screen = ''; try { slug = decodeURIComponent(m[1]); screen = m[2] ? decodeURIComponent(m[2]) : ''; } catch {}
      if (screen && !SCREEN_RE.test(screen)) return notice(404, 'page not found', 'There is no published page at this address.');
      return servePage(request, env, ctx, slug, screen);
    }
    if (url.pathname === '/p/' || url.pathname.startsWith('/p/')) return notice(404, 'page not found', 'There is no published page at this address.');
    return env.ASSETS.fetch(request);
}
