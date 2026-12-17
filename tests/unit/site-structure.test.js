// Page structure for the agent team (site-structure.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePlan, structureBrief, fixStructure } from '../../site-structure.js';

const secs = [
  { kind: 'header', i: 0, id0: 'nav', nav0: null },
  { kind: 'hero', i: 1, id0: 'hero', nav0: 'Home' },
  { kind: 'menu', i: 2, id0: 'Menu', nav0: 'Меню' },
  { kind: 'menu', i: 3, id0: 'menu', nav0: 'Ещё меню' },
  { kind: 'contact', i: 4, id0: 'contact', nav0: 'Контакты' },
  { kind: 'footer', i: 5 },
];
const data = { goal: 'book a table', audience: 'locals', cta: { label: 'Забронировать', to: 'nowhere' } };

test('normalizePlan: unique ids, no hero in the menu, cta points to a real section', () => {
  const p = normalizePlan(data, secs);
  assert.deepEqual(p.secs.map(s => s.id), ['top', 'hero', 'menu', 'menu-4', 'contact', 'footer']);
  assert.equal(p.secs[1].nav, null);
  assert.deepEqual(p.secs.filter(s => s.nav).map(s => s.nav), ['Меню', 'Ещё меню', 'Контакты']);
  assert.deepEqual(p.cta, { label: 'Забронировать', to: 'contact' });
});

test('normalizePlan: a planner without menu still gets one', () => {
  const p = normalizePlan({}, [{ kind: 'header' }, { kind: 'hero' }, { kind: 'pricing' }, { kind: 'faq' }, { kind: 'footer' }].map((s, i) => ({ ...s, i })));
  assert.deepEqual(p.secs.filter(s => s.nav).map(s => s.id), ['pricing', 'faq']);
  assert.equal(p.cta, null);
});

test('structureBrief: header gets the menu and the button, others the anchors', () => {
  const p = normalizePlan(data, secs);
  const h = structureBrief(p.secs[0], p);
  assert.match(h, /"Меню" → #menu, "Ещё меню" → #menu-4, "Контакты" → #contact/);
  assert.match(h, /"Забронировать" linking to #contact/);
  assert.match(structureBrief(p.secs[1], p), /only section with an <h1>/);
  assert.match(structureBrief(p.secs[2], p), /never <h1>/);
});

test('fixStructure: ids on roots, dead links repaired, one h1', () => {
  const p = normalizePlan(data, secs);
  const codes = [
    '<header class="s1"><a href="#">Logo</a><a href="#menyu">Меню</a><a href="#contact">Контакты</a><a href="#x">Забронировать</a></header>',
    '<section class="s2 sec"><h1>Кафе</h1></section>',
    '<style>.s3{}</style><section id="food" class="s3 sec"><h1>Меню</h1></section>',
    '',
    '<section class="s5"><h2>Контакты</h2></section>',
    '<footer class="s6"><a href="#top">Наверх</a></footer>',
  ];
  const out = fixStructure(codes, p);
  assert.match(out[0], /^<header id="top" class="s1">/);
  assert.match(out[0], /<a href="#menu">Меню<\/a>/);
  assert.match(out[0], /<a href="#contact">Забронировать<\/a>/);
  assert.match(out[0], /<a href="#top">Logo<\/a>/);
  assert.match(out[1], /<h1>Кафе<\/h1>/);
  assert.match(out[2], /<section id="menu" class="s3 sec"><h2>Меню<\/h2>/);
  assert.equal(out[3], '');
  assert.match(out[5], /href="#top"/);
});
