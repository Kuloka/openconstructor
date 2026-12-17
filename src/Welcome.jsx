import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import logoSvg from './logo.svg?raw';
import { templates } from './templates';
import { t as tr, LANGS, lang, setLang } from '../i18n.js';
import { loadTemplate, prefillPrompt, studio } from '../studio.js';
import { getChallenge, timeLeft } from '../challenge.js';
import { APP_EXAMPLES, appPreview } from '../apps.js';
import { openCode } from '../code.js';
import { go as goMode } from '../modes.js';
import { startNew } from '../local-projects.js';
import { openAuth, user as authUser } from '../auth.js';
import { starButton } from '../github-star.js';
import { openDonate } from '../donate.js';
import { track } from '../track.js';
import { reveal, tiltIn, countUp } from './home-fx.js';
import { swarmGlyph } from '../swarm-glyph.js';
import './welcome.css';

const Logo = ({ size = 28 }) => <span className="wl-logo" style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: logoSvg }} />;
// the same mark, every pixel numbered (--d) so the CTA can ripple through it
const PIXEL_LOGO = (() => { let i = 0; return logoSvg.replace(/<rect /g, () => `<rect style="--d:${i++}" `); })();
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const EXAMPLES = [
  'Coffee shop landing page with menu and reviews',
  'Portfolio for a product designer',
  'Dark analytics dashboard',
];
// ─── Template thumbnail: the same page as in the editor, scaled to the card ───
function tplDoc(t){
  const body = t.items.map(i => i.full
    ? `<div style="position:absolute;left:0;top:${i.y}px;width:${t.page.w}px">${i.code}</div>`
    : `<div style="position:absolute;left:${i.x}px;top:${i.y}px;padding:16px">${i.code}</div>`).join('');
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;overflow:hidden;background:${t.page.bg};color:#eee;font-family:system-ui}</style></head><body><div style="position:relative;width:${t.page.w}px;height:${t.page.h}px">${body}</div></body></html>`;
}
function Thumb({ t }){
  const box = useRef(null);
  const [scale, setScale] = useState(.2);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setScale(Math.max(e.contentRect.width / t.page.w, e.contentRect.height / t.page.h)));
    ro.observe(box.current); return () => ro.disconnect();
  }, [t.page.w, t.page.h]);
  return <div className="wl-thumb" ref={box}><iframe title={t.name} sandbox="" tabIndex={-1} loading="lazy" srcDoc={tplDoc(t)} style={{ width: t.page.w, height: t.page.h, transform: `scale(${scale})` }} /></div>;
}

// ─── The stage: three AI cursors build a page on a canvas, on repeat. ───
// Whatever is typed into the hero prompt becomes the headline of the page being built, live.
const SHOWS = [
  { prompt: 'Coffee shop landing page with menu and reviews', brand: 'Bean & Co', slug: 'bean-co', badge: 'Fresh roast daily', title: 'Coffee worth waking up for', sub: 'Single-origin beans, roasted every morning two streets away.', cta: 'See the menu', look: { '--pg-bg': '#f2e9dc', '--pg-fg': '#2a1b12', '--pg-card': '#f8f1e7', '--pg-display': "'Fraunces', Georgia, serif", '--pg-weight': 600, '--pg-track': '-.03em', '--pg-r': '3px', '--pg-ink': '#fff8ee' }, accent: '#b4532a', cards: ['Espresso bar', 'Fresh pastries', '4.9 ★ reviews'] },
  { prompt: 'Landing page for a fitness app', brand: 'Pulse', slug: 'pulse', badge: 'New: sleep-aware plans', title: 'Train smarter, not longer', sub: 'Plans that adapt to your week, your sleep and your mood.', cta: 'Start free', look: { '--pg-bg': '#10130f', '--pg-fg': '#eef4e6', '--pg-card': '#171c15', '--pg-display': "'Archivo Black', Impact, sans-serif", '--pg-weight': 400, '--pg-track': '-.01em', '--pg-case': 'uppercase', '--pg-size': '4.2cqw', '--pg-r': '0px', '--pg-ink': '#10130f' }, accent: '#c8f031', cards: ['Adaptive plans', 'Live coaching', 'Progress charts'] },
  { prompt: 'Homepage for an analytics startup', brand: 'Metricly', slug: 'metricly', badge: '50+ integrations', title: 'Every number, one calm dashboard', sub: 'Connect your tools in minutes and see what actually moves.', cta: 'Book a demo', look: { '--pg-bg': '#f3f3f0', '--pg-fg': '#111214', '--pg-card': '#ffffff', '--pg-display': "'Space Grotesk', system-ui, sans-serif", '--pg-weight': 600, '--pg-track': '-.04em', '--pg-r': '2px', '--pg-ink': '#ffffff' }, accent: '#1f4bff', cards: ['50+ sources', 'Real-time alerts', 'Team reports'] },
  { prompt: 'Portfolio for a product designer', brand: 'Mira Kova', slug: 'mira', badge: 'Open to projects', title: 'I design products people keep', sub: 'Ten years of apps, brands and systems for teams that ship.', cta: 'View work', look: { '--pg-bg': '#ebe6dd', '--pg-fg': '#191714', '--pg-card': '#f3efe8', '--pg-display': "'Instrument Serif', Georgia, serif", '--pg-weight': 400, '--pg-italic': 'italic', '--pg-track': '-.02em', '--pg-size': '5.6cqw', '--pg-r': '99px', '--pg-ink': '#fbf7f0' }, accent: '#c4422b', cards: ['Case studies', 'Design systems', 'Say hello'] },
];
const AGENTS = [
  { name: 'Navbar', color: '#a79dff' },
  { name: 'Hero', color: '#60a5fa' },
  { name: 'Features', color: '#34d399' },
];
const OFF = [112, 120];
// where each cursor stands in each phase (% of the page): 0 reset · 1 plan · 2 outlines · 3 nav · 4 typing · 5 hero rest · 6–8 cards · 9 done
function cursorAt(a, ph, typedShare){
  if (ph < 2 || ph >= 9) return OFF;
  if (a === 0) return ph === 2 ? [22, 7] : [86, 7];
  if (a === 1) { if (ph <= 3) return [30, 24]; if (ph === 4) return [22 + 58 * typedShare, 34]; return [60, 52]; }
  return [[18, 74], [18, 74], [18, 74], [18, 74], [22, 80], [53, 80], [84, 80]][ph - 2] || [84, 80];
}
const CursorSvg = ({ color }) => <svg viewBox="0 0 16 20" width="18" height="22" aria-hidden="true"><path d="M1 1v15.5l4.2-4 2.9 6.6 2.9-1.3-2.9-6.4H14z" fill={color} stroke="#0a0a0b" strokeWidth="1.4" strokeLinejoin="round"/></svg>;

function Stage({ text }){
  const ref = useRef(null);
  const [show, setShow] = useState(0);
  const [ph, setPh] = useState(calm() ? 9 : 0);
  const [typed, setTyped] = useState(0);
  const [secs, setSecs] = useState(0);
  const custom = text.trim();
  const base = SHOWS[show];
  const s = { ...base, title: custom || tr(base.title), prompt: custom || tr(base.prompt), sub: tr(base.sub), badge: tr(base.badge), cta: tr(base.cta), cards: base.cards.map(c => tr(c)) };
  const titleShown = ph < 4 ? '' : ph === 4 ? s.title.slice(0, typed) : s.title;
  const share = s.title.length ? Math.min(1, typed / s.title.length) : 1;

  useEffect(() => {
    if (calm()) return;
    let alive = true, visible = true, wake = null;
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible && wake) { wake(); wake = null; } });
    io.observe(ref.current);
    const wait = ms => new Promise(r => setTimeout(r, ms)).then(() => visible ? 0 : new Promise(r => { wake = r; }));
    (async () => {
      let n = 0;
      while (alive) {
        setShow(n % SHOWS.length); setPh(0); setTyped(0); setSecs(0);
        const t0 = performance.now();
        const steps = [[1, 350], [2, 750], [3, 700]];
        for (const [p, ms] of steps) { await wait(ms); if (!alive) return; setPh(p); }
        await wait(500); if (!alive) return; setPh(4);
        const len = (ref.current?.dataset.len | 0) || 24;
        for (let i = 1; i <= len && alive; i++) { setTyped(i); await wait(i % 7 === 0 ? 70 : 34); }
        for (const p of [5, 6, 7, 8]) { await wait(p === 5 ? 500 : 420); if (!alive) return; setPh(p); }
        await wait(600); if (!alive) return;
        setSecs(((performance.now() - t0) / 1000)); setPh(9);
        await wait(4200); if (!alive) return;
        setPh(10); await wait(700); n++;
      }
    })();
    return () => { alive = false; io.disconnect(); };
  }, []);

  const st = i => ph >= i ? ' on' : ph >= 2 ? ' out' : '';
  const status = a => {
    const [from, to] = [[3, 3], [4, 5], [6, 8]][a];
    if (ph < 1) return ['', tr('waiting')];
    if (ph < 2) return ['', tr('planning')];
    if (ph > to) return ['done', tr('done')];
    if (ph >= from) return ['busy', tr('building…')];
    return ['', tr('planning')];
  };
  return (
    <div className={'wl-stage' + (ph === 10 || ph === 0 ? ' fade' : '')} ref={ref} data-len={s.title.length} aria-hidden="true" data-no-i18n="" style={{ '--pa': s.accent, ...s.look }}>
      <div className="st-bar">
        <span className="st-dots"><i /><i /><i /></span>
        <span className="st-url"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>openconstructor.pw/p/<b>{custom ? 'my-page' : s.slug}</b></span>
        <span className="st-team">{AGENTS.map(a => <i key={a.name} style={{ background: a.color }} />)}<em>{ph >= 2 && ph < 9 ? tr('3 agents building') : ph >= 9 ? tr('ready') : tr('planning')}</em></span>
      </div>
      <div className="st-body">
        <div className="st-canvas">
          <div className="st-page" data-look="">
            <div className={'st-b st-nav' + st(3)} data-tag={tr('Navbar')}>
              <span className="st-brand"><i />{s.brand}</span>
              <span className="st-links"><i /><i /><i /></span>
              <span className="st-pill">{s.cta}</span>
            </div>
            <div className={'st-b st-hero' + (ph >= 4 ? ' on' : ph >= 2 ? ' out' : '') + (ph >= 5 ? ' full' : '')} data-tag={tr('Hero')}>
              <span className="st-badge">{s.badge}</span>
              <h4 className={ph === 4 ? 'typing' : ''}>{titleShown || ' '}</h4>
              <p>{s.sub}</p>
              <span className="st-btns"><b>{s.cta}</b><u>{tr('Learn more')}</u></span>
            </div>
            <div className={'st-b st-feat' + (ph >= 6 ? ' on' : ph >= 2 ? ' out' : '')} data-tag={tr('Features')}>
              {s.cards.map((c, i) => <div key={i} className={'st-card' + (ph >= 6 + i ? ' in' : '')}><i /><b>{c}</b><span /><span /></div>)}
            </div>
            <div className={'st-sel' + (ph === 9 ? ' on' : '')}><em>{tr('Hero')} · {tr('selected')}</em><i /><i /><i /><i /></div>
            {AGENTS.map((a, i) => { const [x, y] = cursorAt(i, ph, share); return (
              <div key={a.name} className="st-cur" style={{ transform: `translate(${x}cqw, ${y * .625}cqw)`, '--c': a.color }}><CursorSvg color={a.color} /><span>{tr(a.name)}</span></div>
            ); })}
          </div>
        </div>
        <aside className="st-side">
          <div className="st-msg">{s.prompt}</div>
          <small>{tr('AI team')}</small>
          {AGENTS.map((a, i) => { const [cls, label] = status(i); return (
            <div key={a.name} className={'st-agent ' + cls}><i style={{ background: a.color }} /><b>{tr(a.name)}</b><span>{label}</span></div>
          ); })}
          <div className={'st-done' + (ph === 9 ? ' on' : '')}>
            <b>✓ {tr('Page ready')}</b><span>{tr('3 sections')} · {secs.toFixed(1)} s</span>
            <em>{tr('Export HTML')} ↓</em>
          </div>
        </aside>
      </div>
    </div>
  );
}

// ─── Numbers that count up when they come into view ───
// ─── How it works: three steps, each one plays what happens ───
const STEP_PROMPT = 'Coffee shop landing page';
function Steps({ onStart }){
  return (
    <section className="wl-section wl-steps" id="wl-how">
      <small className="wl-eyebrow">how it works</small>
      <h2>From one sentence <span className="wl-accent-text">to a site at a link</span></h2>
      <div className="wl-steps-row">
        <div className="wl-step">
          <div className="wls-vis wls-1" aria-hidden="true" data-no-i18n="">
            <div className="wls-input"><span className="wls-typed">{tr(STEP_PROMPT)}</span></div>
            <div className="wls-mini"><i className="r1" /><i className="r2" /><i className="r3" /></div>
          </div>
          <em>01</em><h3>Describe</h3>
          <p>One sentence is enough. AI picks the sections, writes the copy and finds the photos.</p>
        </div>
        <div className="wl-step">
          <div className="wls-vis wls-2" aria-hidden="true" data-no-i18n="">
            <div className="wls-page"><i className="top" /><div className="wls-pick"><i /><span>{tr('make it darker')}</span></div><i className="bot" /></div>
          </div>
          <em>02</em><h3>Change any block</h3>
          <p>Select a block and say what to change. Or drag it, retype the text, swap the photo.</p>
        </div>
        <div className="wl-step">
          <div className="wls-vis wls-3" aria-hidden="true" data-no-i18n="">
            <div className="wls-url"><b>✓</b>openconstructor.pw/p/<span>bean-co</span></div>
            <div className="wls-toast"><i />{tr('New form message')}<small>{tr('just now')}</small></div>
          </div>
          <em>03</em><h3>Publish</h3>
          <p>A live page at a link, forms that send you messages, or the code: HTML, React, Vue, Roblox.</p>
        </div>
      </div>
      <button className="wl-btn ghost" onClick={onStart}>{tr('Try it now')} →</button>
    </section>
  );
}

const APP_IDEAS = ['Expense tracker with categories', 'Flashcards for learning words', 'Workout timer with rounds', 'Snake game'];
function AppCard({ app, onOpen, onBuild }){
  return (
    <div className="wl-app">
      <div className="wl-app-stage">
        <span className="wl-app-live"><i />live</span>
        <iframe title={app.name} sandbox="allow-scripts" tabIndex={-1} srcDoc={appPreview(app.code)} loading="lazy" />
      </div>
      <div className="wl-app-info">
        <h3>{tr(app.name)}</h3>
        <div className="wl-app-btns">
          <button className="wl-btn primary" onClick={onOpen}>Open in Code</button>
          <button className="wl-btn ghost" onClick={onBuild} title={tr(app.prompt)}>Make with AI</button>
        </div>
      </div>
    </div>
  );
}
function AppsSection({ close }){
  const [idea, setIdea] = useState('');
  const build = text => { const v = text.trim(); if (!v) return; track('template'); close(() => openCode({ prompt: v })); };
  const open = id => { track('template'); close(() => startNew(tr(APP_EXAMPLES.find(a => a.id === id).name)).then(() => { studio.addApp(id); openCode(); })); };
  return (
    <section className="wl-section wl-apps" id="wl-apps">
      <small className="wl-eyebrow">mini-apps</small>
      <h2>Not just pages. <span className="wl-accent-text">Apps that work.</span></h2>
      <p className="wl-section-sub">Describe a calculator, quiz, tracker or tiny game — the AI writes the logic, you click ▶ play and it works. Publish it by link, free.</p>
      <form className="wl-prompt wl-apps-prompt" onSubmit={e => { e.preventDefault(); build(idea); }}>
        <span className="wl-prompt-caret">›</span>
        <input value={idea} onChange={e => setIdea(e.target.value)} placeholder="Describe an app… e.g. a budget tracker for a trip" aria-label="What app to build" />
        <button type="submit" className="wl-btn primary" disabled={!idea.trim()}>Build app</button>
      </form>
      <div className="wl-chips">{APP_IDEAS.map(x => <button key={x} onClick={() => build(tr(x))}>{x}</button>)}</div>
      <p className="wl-apps-try">↓ these are running right now — try them</p>
      <div className="wl-apps-grid">
        {APP_EXAMPLES.map(a => <AppCard key={a.id} app={a} onOpen={() => open(a.id)} onBuild={() => build(tr(a.prompt))} />)}
      </div>
    </section>
  );
}

// ─── Export: the same block in four kinds of code ───
const CODE = {
  HTML: `<section class="hero">
  <span class="badge">Fresh roast daily</span>
  <h1>Coffee worth waking up for</h1>
  <p>Single-origin beans, roasted nearby.</p>
  <a class="btn" href="#menu">See the menu</a>
</section>
<style>
  .hero { display: grid; gap: 16px; padding: 96px 24px; }
  .btn { background: #b07a45; border-radius: 99px; }
</style>`,
  React: `export default function Hero() {
  return (
    <section className="hero">
      <span className="badge">Fresh roast daily</span>
      <h1>Coffee worth waking up for</h1>
      <p>Single-origin beans, roasted nearby.</p>
      <a className="btn" href="#menu">See the menu</a>
    </section>
  );
}`,
  Vue: `<template>
  <section class="hero">
    <span class="badge">{{ badge }}</span>
    <h1>{{ title }}</h1>
    <a class="btn" href="#menu">See the menu</a>
  </section>
</template>
<script setup>
const badge = 'Fresh roast daily'
const title = 'Coffee worth waking up for'
</script>`,
  Roblox: `local hero = Instance.new("Frame")
hero.Size = UDim2.fromScale(1, 0.6)
hero.BackgroundColor3 = Color3.fromRGB(24, 24, 27)

local title = Instance.new("TextLabel")
title.Text = "Coffee worth waking up for"
title.Font = Enum.Font.GothamBold
title.TextSize = 48
title.Parent = hero`,
};
const FILES = { HTML: 'hero.html', React: 'Hero.jsx', Vue: 'Hero.vue', Roblox: 'Hero.luau' };
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const HL = /(\/\/.*|--.*)|("[^"\n]*"|'[^'\n]*')|(<\/?[a-zA-Z][\w-]*|\/?>)|\b(const|let|return|export|default|function|local|setup|new)\b|\b(\d+(?:\.\d+)?)\b/g;
function hl(src){
  let out = '', last = 0;
  src.replace(HL, (m, c, s, t, k, n, i) => { out += esc(src.slice(last, i)) + `<span class="${c ? 'c' : s ? 's' : t ? 't' : k ? 'k' : 'n'}">${esc(m)}</span>`; last = i + m.length; return m; });
  return out + esc(src.slice(last));
}
function Export(){
  const keys = Object.keys(CODE);
  const [cur, setCur] = useState(0);
  const [auto, setAuto] = useState(true);
  const ref = useRef(null);
  useEffect(() => {
    if (!auto || calm()) return;
    let visible = false;
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; }); io.observe(ref.current);
    const t = setInterval(() => { if (visible) setCur(c => (c + 1) % keys.length); }, 3600);
    return () => { clearInterval(t); io.disconnect(); };
  }, [auto]);
  const k = keys[cur];
  return (
    <section className="wl-section wl-export" ref={ref}>
      <small className="wl-eyebrow">export</small>
      <h2>Your code. <span className="wl-accent-text">No lock-in.</span></h2>
      <p className="wl-section-sub">One page, many targets: a single HTML file, React, Vue, Svelte, Tailwind — even Roblox and LÖVE game UI. Or publish by link in one click.</p>
      <div className="wl-code">
        <div className="wl-code-tabs" role="tablist">
          {keys.map((x, i) => <button key={x} role="tab" aria-selected={i === cur} className={i === cur ? 'on' : ''} onClick={() => { setAuto(false); setCur(i); }}>{x}</button>)}
          <span className="wl-code-file" data-no-i18n="">{FILES[k]}</span>
        </div>
        <pre key={k} data-no-i18n="">{CODE[k].split('\n').map((line, i) => <div key={i} style={{ '--i': i }}><em>{i + 1}</em><span dangerouslySetInnerHTML={{ __html: hl(line) || ' ' }} /></div>)}</pre>
        {auto && <i className="wl-code-timer" key={'t' + cur} />}
      </div>
    </section>
  );
}

// ─── Templates: two rows drifting in opposite directions ───
function Templates({ close }){
  const half = Math.ceil(templates.length / 2);
  const rows = [templates.slice(0, half), templates.slice(half)];
  const open = t => close(() => startNew(t.name).then(() => loadTemplate(t)));
  return (
    <section className="wl-section wl-tpls" id="wl-templates">
      <small className="wl-eyebrow">templates</small>
      <h2>Start from a ready-made page</h2>
      <p className="wl-section-sub">Open a template, select any block and ask the AI to make it yours.</p>
      <div className="wl-marquee">
        {rows.map((row, r) => (
          <div key={r} className={'wl-marquee-row' + (r ? ' rev' : '')}>
            <div className="wl-marquee-track">
              {[...row, ...row].map((t, i) => (
                <button key={t.id + i} className="wl-tpl" onClick={() => open(t)} tabIndex={i >= row.length ? -1 : 0} aria-hidden={i >= row.length || undefined}>
                  <Thumb t={t} />
                  <span className="wl-tpl-info"><b>{t.name}</b><span>{t.desc}</span></span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="wl-tpls-btns">
        <button className="wl-btn ghost" onClick={() => close(() => startNew())}>+ Blank page</button>
        <a className="wl-btn ghost" href="/gallery">Gallery: what people built</a>
      </div>
    </section>
  );
}

export default function Welcome(){
  const shouldShow = () => location.hash === '#welcome' || !localStorage.getItem('oc-welcomed');
  const [open, setOpen] = useState(() => { try { return shouldShow(); } catch { return true; } });
  const [closing, setClosing] = useState(false);
  const [idea, setIdea] = useState('');
  const [more, setMore] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const moreRef = useRef(null);
  useEffect(() => { if (!more) return; const off = e => { if (!moreRef.current?.contains(e.target)) setMore(false); }; document.addEventListener('pointerdown', off); return () => document.removeEventListener('pointerdown', off); }, [more]);
  const scroller = useRef(null), swarmRef = useRef(null);

  // minimal motion only: the swarm in the prompt, sections that rise in, numbers that count (no cursor lights, no tilting cards)
  useEffect(() => {
    if (!open || !scroller.current) return;
    if (swarmRef.current && !swarmRef.current.firstChild) swarmRef.current.append(swarmGlyph());
    // the demo pages each have their own type: load those faces once
    if (!document.getElementById('wl-stage-fonts')) document.head.append(Object.assign(document.createElement('link'), { id: 'wl-stage-fonts', rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Archivo+Black&family=Fraunces:opsz,wght@9..144,600&family=Instrument+Serif:ital@0;1&family=Space+Grotesk:wght@600&display=swap' }));
    const root = scroller.current;
    const fx = [reveal(root), tiltIn(root, root?.querySelector('.wl-stage')), countUp(root)];
    const onScroll = () => setScrolled(root.scrollTop > 8);
    root.addEventListener('scroll', onScroll, { passive: true });
    return () => { fx.forEach(off => off()); root.removeEventListener('scroll', onScroll); };
  }, [open]);

  useEffect(() => {
    const reopen = e => { setClosing(false); setOpen(true); const to = e?.detail; setTimeout(() => { const el = to && document.getElementById(to); if (el) el.scrollIntoView(); else scroller.current?.scrollTo(0, 0); }, 60); };
    window.addEventListener('oc:welcome', reopen);
    return () => window.removeEventListener('oc:welcome', reopen);
  }, []);
  useEffect(() => {
    if (!open) return;
    const onKey = e => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  function close(after){
    try { localStorage.setItem('oc-welcomed', '1'); } catch {}
    track('editor', { once: true });
    if (location.hash === '#welcome') history.replaceState(null, '', location.pathname);
    // the chosen place opens at once underneath (the start screen sits above Chat and Code), then this fades away
    setClosing(true);
    after?.();
    setTimeout(() => { setOpen(false); setClosing(false); window.dispatchEvent(new CustomEvent('oc:welcome-closed')); }, 450);
  }
  const go = id => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
  const focusPrompt = () => { scroller.current?.scrollTo({ top: 0, behavior: 'smooth' }); setTimeout(() => heroInput.current?.focus({ preventScroll: true }), 500); };
  const [endIdea, setEndIdea] = useState('');
  const build = text => { const v = text.trim(); if (!v) return; close(() => prefillPrompt(v)); };
  const [challenge, setChallenge] = useState(null);
  useEffect(() => { getChallenge().then(c => c && setChallenge(c)); }, []);
  const heroInput = useRef(null);
  // one way in: describe a page → the editor's AI builds it. Code and Chat are a click away under the prompt.
  const start = text => { const v = text.trim(); if (!v) return; track('template'); setIdea(''); build(v); };

  if (!open) return null;
  return (
    <div className={`wl${closing ? ' wl-out' : ''}`} ref={scroller} role="dialog" aria-label="Welcome to openconstructor">
      <div className="wl-bg" aria-hidden="true" />
      <header className={'wl-nav' + (scrolled ? ' scrolled' : '')}>
        <div className="wl-brand"><Logo size={22} /><span><i>open</i>constructor</span></div>
        <nav className="wl-links" aria-label="Sections">
          <button onClick={() => go('wl-templates')}>{tr('Templates')}</button>
          <a href="/gallery">{tr('Gallery')}</a>
          <button onClick={() => go('wl-how')}>{tr('How it works')}</button>
        </nav>
        <div className="wl-nav-end">
          <span className="wl-star" ref={el => { if (el && !el.firstChild) el.append(starButton('in-welcome')); }} />
          <div className="wl-more" ref={moreRef}>
            <button className={'wl-more-btn' + (more ? ' on' : '')} onClick={() => setMore(v => !v)} aria-expanded={more}>{tr('More')}<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
            {more && <div className="wl-more-menu" role="menu">
              <button role="menuitem" onClick={() => close(() => goMode('code', { instant: true }))}>{tr('Code: apps with logic')}</button>
              <button role="menuitem" onClick={() => close(() => goMode('chat', { instant: true }))}>{tr('Chat with any model')}</button>
              <div className="wl-more-sep" />
              <a role="menuitem" href="/top-ai">{tr('Top AI models')}</a>
              <a role="menuitem" href="/ai-models">{tr('AI models')}</a>
              <a role="menuitem" href="https://kyvon.org/?ref=openconstructor" target="_blank" rel="noopener">{tr('Kyvon chat')} ↗</a>
              <a role="menuitem" href="https://github.com/Kuloka/openconstructor" target="_blank" rel="noreferrer"><svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12 .5a11.5 11.5 0 0 0-3.6 22.4c.6.1.8-.2.8-.6v-2.1c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.8.1 3.1.8.8 1.2 1.9 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A11.5 11.5 0 0 0 12 .5z"/></svg>GitHub</a>
              <div className="wl-more-sep" />
              <div className="wl-more-h">{tr('Language')}</div>
              <div className="wl-more-langs" data-no-i18n="">{LANGS.map(l => <button key={l.code} className={l.code === lang ? 'on' : ''} onClick={() => setLang(l.code)}>{l.name}</button>)}</div>
            </div>}
          </div>
          {!authUser && <button className="wl-btn ghost" onClick={() => openAuth('signup')}>Sign up</button>}
        </div>
      </header>

      <section className="wl-hero">
        {challenge
          ? <a className="wl-badge wl-challenge" href="/gallery#challenge"><span className="wl-dot" /><span>{tr('Weekly challenge')}: <b>{challenge.title}</b> · {timeLeft(challenge.ends)}</span><span aria-hidden="true">→</span></a>
          : <div className="wl-badge"><span className="wl-dot" /><span>AI interface builder · public beta</span></div>}
        <h1 className="wl-title">
          <span className="wl-title-line">Describe a page.</span>
          <span className="wl-title-line wl-title-2">Get a live site.</span>
        </h1>
        <p className="wl-sub">AI builds it on a canvas you can edit block by block. Publish it at a link with working forms, or take the code: HTML, React, Roblox.</p>

        <form className="wl-prompt wl-prompt-build" onSubmit={e => { e.preventDefault(); start(idea); }}>
          <span className="wl-prompt-swarm" ref={swarmRef} aria-hidden="true" />
          <input ref={heroInput} value={idea} onChange={e => setIdea(e.target.value)} placeholder={matchMedia('(max-width: 560px)').matches ? tr('Describe a page…') : tr('Describe a page… e.g. a coffee shop landing page')} aria-label={tr('Describe a page')} />
          <button type="submit" className="wl-btn primary" disabled={!idea.trim()}>{tr('Build it')}</button>
        </form>
        <div className="wl-chips">
          {EXAMPLES.map(x => <button key={x} onClick={() => start(tr(x))}>{tr(x)}</button>)}
        </div>
        <p className="wl-also">{idea.trim()
          ? <><i className="wl-live-dot" />{tr('Watch the canvas below — your words are already on it')}</>
          : <>{tr('Need an app with logic?')} <button onClick={() => close(() => goMode('code', { instant: true }))}>{tr('Try Code')}</button> · {tr('Just a question?')} <button onClick={() => close(() => goMode('chat', { instant: true }))}>{tr('Open Chat')}</button></>}</p>
      </section>

      <div className="wl-stage-wrap"><Stage text={idea} /></div>

      <div className="wl-actions">
        <button className="wl-btn ghost" onClick={() => go('wl-templates')}>Browse templates</button>
        <button className="wl-link" onClick={() => close()}>Start from scratch →</button>
      </div>

      <Steps onStart={focusPrompt} />
      <AppsSection close={close} />
      <Export />
      <Templates close={close} />

      {/* the last word: one big, calm invitation instead of the page just ending */}
      <section className="wl-cta">
        <span className="wl-cta-mark" aria-hidden="true" dangerouslySetInnerHTML={{ __html: PIXEL_LOGO }} />
        <h2>Your next idea is <span className="wl-accent-text">one sentence away</span></h2>
        <form className="wl-prompt wl-prompt-end" onSubmit={e => { e.preventDefault(); const v = endIdea; setEndIdea(''); start(v); }}>
          <input value={endIdea} onChange={e => setEndIdea(e.target.value)} placeholder={tr('Describe a page…')} aria-label={tr('Describe a page')} />
          <button type="submit" className="wl-btn primary" disabled={!endIdea.trim()}>{tr('Build it')}</button>
        </form>
      </section>

      <nav className="wl-guides" aria-label="Guides">
        <span>guides</span>
        <a href="/gallery">Gallery: what people built</a>
        <a href="/roblox-ui-builder">Roblox UI builder (Luau)</a>
        <a href="/html-to-react-vue-svelte">Export to React, Vue &amp; Svelte</a>
        <a href="/ai-ui-generator">AI UI generator</a>
        <a href="/components">500+ components</a>
        <a href="/love2d-ui">LÖVE 2D UI</a>
        <a href="https://github.com/Kuloka/openconstructor" target="_blank" rel="noreferrer">GitHub</a>
      </nav>

      <footer className="wl-foot">
        <div className="wl-brand small"><Logo size={18} /><span><i>open</i>constructor</span></div>
        <span><button className="wl-donate" onClick={openDonate}>support the project</button> · <a href="/privacy">privacy</a> · <a href="/terms">terms</a> · icons: Lobe Icons</span>
      </footer>
    </div>
  );
}
