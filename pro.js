// openconstructor Pro in the editor: the Pro window, page analytics and export to a GitHub repository.
// The server side is server/pro.js; who is Pro is decided there (Patreon, or GitHub Sponsors + a linked GitHub account).
// Loaded on demand (account menu, export menu, the 👁 chip in "your published pages").
import { supabase, openAuth } from './auth.js';
import { studio } from './studio.js';
import './pro.css';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PATREON = 'https://www.patreon.com/openconstructor';
const BACK = { on: 'Patreon connected: Pro is on.', none: "Patreon connected, but there's no active Pro membership on it yet.", taken: 'That Patreon account is already connected to another openconstructor account.', cancelled: 'Patreon connection cancelled.', error: "Couldn't connect Patreon. Try again in a minute." };
const PERKS = [
  ['kyvon-1', 'Our own design model answers every generation: sharper type, palettes and layouts.'],
  ['Analytics', 'Views of each published page by day, country and the site visitors came from.'],
  ['GitHub export', 'The project goes straight into a new repository of yours, ready to deploy.'],
  ['No badge', 'Published pages and your own domains without the openconstructor badge.'],
];

async function session(){ return (await supabase?.auth.getSession())?.data?.session || null; }

let status = null, statusAt = 0;
export async function proStatus(force = false){
  if (!force && status && Date.now() - statusAt < 60e3) return status;
  const s = await session();
  try {
    const r = await fetch('/api/pro', { headers: s ? { Authorization: 'Bearer ' + s.access_token } : {} });
    status = r.ok ? await r.json() : { pro: false, signedIn: !!s };
  } catch { status = { pro: false, signedIn: !!s }; }
  statusAt = Date.now();
  return status;
}

function modal(id){
  let m = document.getElementById(id);
  if (!m) {
    m = Object.assign(document.createElement('div'), { id, className: 'modal hidden pro-modal' });
    m.addEventListener('click', e => { if (e.target === m || e.target.closest('[data-close]')) m.classList.add('hidden'); });
    addEventListener('keydown', e => { if (e.key === 'Escape') m.classList.add('hidden'); });
    document.body.append(m);
  }
  m.classList.remove('hidden');
  return m;
}
const head = title => `<div class="modal-head"><h2>${esc(title)}</h2><button class="btn icon" type="button" data-close aria-label="Close">×</button></div>`;

// ---------------------------------------------------------------- the Pro window
export async function openPro(){
  const m = modal('proModal');
  m.innerHTML = `<div class="modal-card pro-card" role="dialog">${head('openconstructor Pro')}<div class="pro-body"><p class="pro-muted">loading…</p></div></div>`;
  const st = await proStatus(true);
  const usage = st.usage ? `<div class="pro-usage"><div class="pro-usage-row"><span>kyvon-1 today</span><span>${st.usage.today}%</span></div><div class="pro-bar"><i style="width:${st.usage.today}%"></i></div>
    <div class="pro-usage-row"><span>this week</span><span>${st.usage.week}%</span></div><div class="pro-bar"><i style="width:${st.usage.week}%"></i></div>
    <p class="pro-muted">When it runs out, generations keep going on the free model.</p></div>` : '';
  const viaPatreon = st.patreonReady || !st.sponsor;
  const open = st.patreonReady || !!st.sponsor;
  const steps = !open ? '<p class="pro-muted">Pro opens in a few days. Everything above is already built.</p>'
    : !st.signedIn
    ? `<div class="pro-actions"><button class="btn primary" type="button" data-pro="signin">sign in to get Pro</button></div>`
    : st.pro ? '' : viaPatreon ? `<ol class="pro-steps">
        <li><span>Join the Pro tier on Patreon, $9.99 a month</span><a class="btn primary" href="${esc(st.patreon || PATREON)}" target="_blank" rel="noopener">join</a></li>
        <li class="${st.patreonLinked ? 'done' : ''}"><span>Connect Patreon to this account</span>${st.patreonLinked ? '<b>connected</b>' : '<button class="btn" type="button" data-pro="patreon">connect Patreon</button>'}</li>
        <li><span>Pro turns on within a minute</span><button class="btn" type="button" data-pro="check">check again</button></li>
      </ol>` : `<ol class="pro-steps">
        <li class="${st.github ? 'done' : ''}"><span>Link your GitHub account</span>${st.github ? `<b>@${esc(st.github)}</b>` : '<button class="btn" type="button" data-pro="link">link GitHub</button>'}</li>
        <li><span>Sponsor on GitHub, $10 a month</span><a class="btn primary" href="${esc(st.sponsor)}" target="_blank" rel="noopener">sponsor</a></li>
        <li><span>Pro turns on within a minute</span><button class="btn" type="button" data-pro="check">check again</button></li>
      </ol>`;
  m.querySelector('.pro-body').innerHTML = `
    <p class="pro-state">${st.pro ? '<b>Pro is on.</b> Thank you for keeping openconstructor going.' : `Pro is ${viaPatreon ? '$9.99 a month through Patreon' : '$10 a month through GitHub Sponsors'}. Everything free stays free.`}</p>
    ${usage}
    <ul class="pro-perks">${PERKS.map(([t, d]) => `<li><b>${esc(t)}</b><span>${esc(d)}</span></li>`).join('')}</ul>
    ${steps}
    ${st.signedIn && st.ready === false ? '<p class="pro-muted">Pro isn\'t switched on on the server yet.</p>' : ''}`;
  m.querySelector('[data-pro="signin"]')?.addEventListener('click', () => { m.classList.add('hidden'); openAuth('signin'); });
  m.querySelector('[data-pro="check"]')?.addEventListener('click', openPro);
  m.querySelector('[data-pro="patreon"]')?.addEventListener('click', async e => {
    e.target.disabled = true;
    const s = await session();
    try {
      const r = await fetch('/api/patreon/start', { method: 'POST', headers: { Authorization: 'Bearer ' + (s?.access_token || '') } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.url) throw new Error(j.error || 'Patreon is not available right now');
      location.href = j.url;
    } catch (err) { e.target.disabled = false; studio.status(`couldn't open Patreon: ${err.message}`, 'error'); }
  });
  m.querySelector('[data-pro="link"]')?.addEventListener('click', async e => {
    e.target.disabled = true;
    const { error } = await supabase.auth.linkIdentity({ provider: 'github', options: { redirectTo: location.origin + location.pathname + '?pro=1' } });
    if (error) { e.target.disabled = false; studio.status(`couldn't link GitHub: ${error.message}`, 'error'); }
  });
}
window.addEventListener('oc:pro', openPro);

// ---------------------------------------------------------------- page analytics
export async function openStats(slug){
  const st = await proStatus();
  if (!st.pro) return openPro();
  const m = modal('statsModal');
  m.innerHTML = `<div class="modal-card pro-card wide" role="dialog">${head('/p/' + slug)}<div class="pro-body"><p class="pro-muted">loading…</p></div></div>`;
  const since = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const { data, error } = await supabase.from('page_stats').select('day, country, source, views').eq('slug', slug).gte('day', since).limit(5000);
  const body = m.querySelector('.pro-body');
  if (error) { body.innerHTML = `<p class="pro-muted">couldn't load the numbers: ${esc(error.message)}</p>`; return; }
  const days = [...Array(30)].map((_, i) => new Date(Date.now() - (29 - i) * 864e5).toISOString().slice(0, 10));
  const byDay = Object.fromEntries(days.map(d => [d, 0])), byCountry = {}, bySource = {};
  let total = 0;
  for (const r of data || []) {
    const v = Number(r.views) || 0; total += v;
    if (r.day in byDay) byDay[r.day] += v;
    byCountry[r.country || '—'] = (byCountry[r.country || '—'] || 0) + v;
    bySource[r.source || 'direct'] = (bySource[r.source || 'direct'] || 0) + v;
  }
  const max = Math.max(1, ...Object.values(byDay));
  const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const list = (title, rows) => `<div class="pro-list"><h3>${title}</h3>${rows.length ? rows.map(([k, v]) => `<div class="pro-list-row"><span>${esc(k)}</span><i style="width:${Math.round(v / total * 100)}%"></i><b>${v}</b></div>`).join('') : '<p class="pro-muted">nothing yet</p>'}</div>`;
  body.innerHTML = `<div class="pro-total"><b>${total}</b><span>views in the last 30 days</span></div>
    <div class="pro-chart" role="img" aria-label="Views per day">${days.map(d => `<i style="height:${Math.max(2, Math.round(byDay[d] / max * 100))}%" title="${d}: ${byDay[d]}"></i>`).join('')}</div>
    <div class="pro-chart-axis"><span>${days[0]}</span><span>today</span></div>
    <div class="pro-lists">${list('Countries', top(byCountry))}${list('Came from', top(bySource))}</div>
    <p class="pro-muted">One view per visitor every 30 minutes; bots don't count. No cookies, no IP addresses kept.</p>`;
}

// ---------------------------------------------------------------- export to a GitHub repository
// GitHub needs a token with the public_repo scope. Supabase hands it over only right after a GitHub sign-in
// (session.provider_token), so the first export goes through GitHub once and comes back to finish the job.
const GH = 'https://api.github.com';
const PENDING = 'oc-gh-export';

export async function openGitHubExport(){
  const st = await proStatus();
  if (!st.pro) return openPro();
  const m = modal('ghModal');
  const name = studio.name().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'my-site';
  m.innerHTML = `<div class="modal-card pro-card" role="dialog">${head('export to GitHub')}<form class="pro-body" id="ghForm">
    <label class="pro-field"><span>repository name</span><input id="ghName" value="${esc(name)}" spellcheck="false" autocomplete="off" required pattern="[A-Za-z0-9._-]{1,100}"></label>
    <div class="pro-kind"><label><input type="radio" name="ghKind" value="react" checked> Vite + React project</label><label><input type="radio" name="ghKind" value="static"> static site</label></div>
    <p class="pro-muted">A new public repository on your GitHub account. The first time, GitHub asks you to allow it.</p>
    <p class="pro-gh-msg" id="ghMsg" aria-live="polite"></p>
    <div class="modal-actions"><button class="btn primary" type="submit" id="ghGo">create repository</button></div></form></div>`;
  m.querySelector('#ghForm').onsubmit = e => { e.preventDefault(); exportToGitHub(m.querySelector('#ghName').value.trim(), m.querySelector('[name=ghKind]:checked').value); };
}

async function exportToGitHub(repo, kind, reauth = false){
  const msg = (t, err) => { const el = document.getElementById('ghMsg'); if (el) { el.textContent = t; el.classList.toggle('err', !!err); } };
  const go = document.getElementById('ghGo');
  const s = await session();
  const token = reauth ? null : s?.provider_token;
  if (!token) {
    // through GitHub once: it asks for repository access and sends the user back here with a token
    sessionStorage.setItem(PENDING, JSON.stringify({ repo, kind, at: Date.now() }));
    msg('opening GitHub…');
    const opts = { provider: 'github', options: { scopes: 'public_repo', redirectTo: location.origin + location.pathname } };
    const st = await proStatus();
    const { error } = st.github ? await supabase.auth.signInWithOAuth(opts) : await supabase.auth.linkIdentity(opts);
    if (error) { sessionStorage.removeItem(PENDING); msg(error.message, true); }
    return;
  }
  if (go) go.disabled = true;
  try {
    msg('packing the project…');
    const out = await studio.pack(kind);
    if (!out) throw new Error('the page is empty');
    const api = async (path, method = 'GET', body) => {
      const r = await fetch(GH + path, { method, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const j = r.status === 204 ? null : await r.json().catch(() => null);
      if (r.status === 401) throw Object.assign(new Error('GitHub access expired'), { expired: true });
      if (!r.ok) throw new Error(j?.errors?.[0]?.message || j?.message || `GitHub ${r.status}`);
      return j;
    };
    msg('creating the repository…');
    const created = await api('/user/repos', 'POST', { name: repo, description: `${out.title} · made with openconstructor`, homepage: 'https://openconstructor.pw', auto_init: true });
    const full = created.full_name, branch = created.default_branch || 'main';
    const ref = await api(`/repos/${full}/git/ref/heads/${branch}`);
    const base = await api(`/repos/${full}/git/commits/${ref.object.sha}`);
    msg(`uploading ${out.files.length} files…`);
    const tree = [];
    for (const f of out.files) {
      const blob = typeof f.data === 'string'
        ? await api(`/repos/${full}/git/blobs`, 'POST', { content: f.data, encoding: 'utf-8' })
        : await api(`/repos/${full}/git/blobs`, 'POST', { content: b64(f.data), encoding: 'base64' });
      tree.push({ path: f.name, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const t = await api(`/repos/${full}/git/trees`, 'POST', { base_tree: base.tree.sha, tree });
    const c = await api(`/repos/${full}/git/commits`, 'POST', { message: `${out.title} from openconstructor`, tree: t.sha, parents: [ref.object.sha] });
    await api(`/repos/${full}/git/refs/heads/${branch}`, 'PATCH', { sha: c.sha });
    msg('');
    document.getElementById('ghModal')?.classList.add('hidden');
    studio.status(`pushed to github.com/${full}`, 'ok');
    open(created.html_url, '_blank', 'noopener');
  } catch (e) {
    if (e.expired && !reauth) return exportToGitHub(repo, kind, true);
    msg(`couldn't export: ${e.message}`, true);
  } finally { if (go) go.disabled = false; }
}
function b64(bytes){ let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }

// Back from GitHub: finish the export that was waiting for the token; back from linking: show the Pro window again.
(async () => {
  const q = new URLSearchParams(location.search);
  const back = q.get('pro');
  if (back) {
    history.replaceState(null, '', location.pathname + location.hash);
    if (BACK[back]) setTimeout(() => studio.status(BACK[back], back === 'on' ? 'ok' : back === 'none' || back === 'cancelled' ? 'warn' : 'error'), 800);
    setTimeout(openPro, 600);
  }
  const pending = JSON.parse(sessionStorage.getItem(PENDING) || 'null');
  if (!pending) return;
  sessionStorage.removeItem(PENDING);
  if (Date.now() - pending.at > 10 * 60e3) return;
  // wait for Supabase to read the session from the address
  for (let i = 0; i < 20 && !(await session())?.provider_token; i++) await new Promise(r => setTimeout(r, 250));
  if (!(await session())?.provider_token) { studio.status('GitHub did not give access, so nothing was exported', 'warn'); return; }
  await openGitHubExport();
  exportToGitHub(pending.repo, pending.kind);
})();
