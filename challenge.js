// Weekly challenge (worker.js /api/challenge): one theme a week, entries are published gallery pages, signed-in people vote.
// /?challenge=1 (the gallery's "Build it") opens the editor with the theme in the prompt; publish.js offers to enter.
import { studio, prefillPrompt } from './studio.js';

const MARK = 'oc-challenge-week'; // the week this project was started for the challenge
let pending = null;
export function getChallenge(){
  pending ||= fetch('/api/challenge').then(r => r.ok ? r.json() : null).catch(() => null);
  return pending;
}
export const startedForChallenge = week => { try { return +localStorage.getItem(MARK) === week; } catch { return false; } };
export function timeLeft(ends){
  const ms = Date.parse(ends) - Date.now(); if (!(ms > 0)) return 'ending now';
  const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5);
  return d ? `${d}d ${h}h left` : `${h || 1}h left`;
}
export async function enterChallenge(slug, token){
  const r = await fetch('/api/challenge/enter', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ slug }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.error?.message || 'could not enter the challenge');
  return d;
}

async function open(){
  const params = new URLSearchParams(location.search);
  params.delete('challenge');
  const qs = params.toString();
  history.replaceState(history.state, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
  try { localStorage.setItem('oc-welcomed', '1'); } catch {}
  if (document.querySelector('.wl')) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  const c = await getChallenge();
  if (!c) { studio.status("couldn't load this week's challenge", 'error'); return; }
  try { localStorage.setItem(MARK, String(c.week)); } catch {}
  window.dispatchEvent(new CustomEvent('oc:open-chat'));
  prefillPrompt(c.prompt);
  studio.status(`Weekly challenge: ${c.title}. Build it, then publish to the gallery and tick "enter the challenge".`, 'ok');
}
if (new URLSearchParams(location.search).has('challenge')) setTimeout(open, 0);
