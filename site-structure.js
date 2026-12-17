// Page structure for the agent team (studio.js buildSwarm): the planner decides what the page is FOR — who it
// talks to, the one action it asks for, the story its sections tell — and every agent gets the same anchors,
// menu and main button. After assembly fixStructure() repairs what parallel writers still get wrong: menu links
// to sections that do not exist, sections without ids, more than one h1.

// What the planner adds to its JSON, and how it should think about order
export const STRUCTURE_RULES = `- Before the sections, decide what the page is for: "audience" (who visits, in a few words), "goal" (the ONE thing a visitor should do, e.g. book a table, start a trial, buy, get in touch) and "cta" {"label":"the main button text in the language of the request","to":"id of the section where that happens"}.
- Order the sections as a story for that visitor: hook (hero with the main button) → proof early (numbers, logos or a quote) → what it is and how it works → the details people decide on (menu, products, pricing, work) → doubts answered (FAQ, guarantees) → final call with the same main button → footer. Skip what this business does not need; never two sections that say the same thing.
- Every section gets "id": a short lowercase English anchor (menu, pricing, contact…), unique on the page, and "nav": a 1–2 word menu label in the language of the request, or null for sections that do not belong in the menu (header, hero, footer, small proof strips). Put 3–5 sections in the menu. The cta "to" must be one of the ids.`;

const slugId = (s, fallback) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || fallback;
const NOT_IN_NAV = /^(header|hero|intro|banner|footer|logos?|partners?|clients?|stats?|numbers?|cta|marquee|divider)$/;

// Cleans the planner's answer: unique ids, a sensible menu, a main button that points somewhere real
export function normalizePlan(data, secs){
  const seen = new Set();
  const out = secs.map((s, i) => {
    const raw = { id: s.id0, nav: s.nav0 };
    let id = slugId(raw.id || s.kind, `s${i + 1}`);
    if (s.kind === 'header' || s.kind === 'footer') id = s.kind === 'header' ? 'top' : 'footer';
    while (seen.has(id)) id = `${id}-${i + 1}`;
    seen.add(id);
    const nav = typeof raw.nav === 'string' && raw.nav.trim() && !NOT_IN_NAV.test(s.kind) ? raw.nav.trim().slice(0, 24) : null;
    return { ...s, id, nav };
  });
  // a menu the planner forgot: the middle sections with names worth a link
  if (!out.some(s => s.nav)) out.filter(s => !NOT_IN_NAV.test(s.kind)).slice(0, 5).forEach(s => { s.nav = s.kind[0].toUpperCase() + s.kind.slice(1); });
  let navd = out.filter(s => s.nav);
  if (navd.length > 6) navd.slice(6).forEach(s => { s.nav = null; });
  const label = String(data.cta?.label || '').trim().slice(0, 40);
  const ids = new Set(out.map(s => s.id));
  let to = slugId(data.cta?.to || '', '');
  if (!ids.has(to)) to = (out.find(s => /contact|booking|book|signup|pricing|order|cta|form/.test(s.kind)) || out.findLast?.(s => s.kind !== 'footer') || out[out.length - 1]).id;
  return {
    secs: out,
    goal: String(data.goal || '').trim().slice(0, 160),
    audience: String(data.audience || '').trim().slice(0, 120),
    cta: label ? { label, to } : null,
  };
}

// The part of each agent's brief that keeps the page one piece
export function structureBrief(s, plan){
  const menu = plan.secs.filter(x => x.nav).map(x => `"${x.nav}" → #${x.id}`).join(', ');
  const cta = plan.cta ? `"${plan.cta.label}" linking to #${plan.cta.to}` : null;
  const lines = [];
  if (plan.goal || plan.audience) lines.push(`PAGE PURPOSE: ${plan.audience ? 'for ' + plan.audience + '. ' : ''}${plan.goal ? 'The visitor should ' + plan.goal.replace(/^to\s+/i, '') + '.' : ''} Everything in your section should move them toward that.`);
  if (s.kind === 'header') lines.push(`Your root element gets id="${s.id}". The nav has exactly these links, in this order: ${menu || 'none'}.${cta ? ` The one header button is ${cta}.` : ''}`);
  else if (s.kind === 'footer') lines.push(`Your root element gets id="${s.id}". Repeat the menu as plain links: ${menu || 'none'}.`);
  else {
    lines.push(`Your root element gets id="${s.id}".`);
    if (/hero|intro|banner/.test(s.kind)) lines.push(`This is the only section with an <h1>.${cta ? ` Its primary button is ${cta}; a second, quieter button may link to #${(plan.secs.find(x => x.nav && x.id !== plan.cta?.to) || {}).id || plan.cta.to}.` : ''}`);
    else lines.push(`Start with an <h2> title (never <h1>; use <h3> inside).${cta && /cta|contact|booking|signup|pricing|newsletter/.test(s.kind) ? ` Its main button is ${cta}.` : cta ? ` If you put a main button here, it is ${cta} — no other main actions.` : ''}`);
  }
  lines.push('Links inside the page only go to these anchors: ' + plan.secs.map(x => '#' + x.id).join(' ') + '. Do not repeat what the other sections show.');
  return '\n\nSTRUCTURE:\n' + lines.join('\n');
}

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = s => String(s || '').replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').trim().toLowerCase();

// After assembly: one section = one code string in plan order
export function fixStructure(codes, plan){
  const ids = new Set(plan.secs.map(s => s.id));
  const byLabel = new Map(plan.secs.filter(s => s.nav).map(s => [norm(s.nav), s.id]));
  const out = codes.map((code, i) => {
    const s = plan.secs[i]; if (!s) return code;
    // the root element carries the section's id
    return code.replace(/<(header|section|footer)\b([^>]*)>/i, (m, tag, attrs) => /\sid\s*=/.test(attrs)
      ? m.replace(/\sid\s*=\s*(["'])[^"']*\1/, ` id="${s.id}"`)
      : `<${tag} id="${s.id}"${attrs}>`);
  });
  // ids written by the agents themselves count as targets too
  out.join('\n').replace(/\sid\s*=\s*["']([^"']+)["']/g, (_, id) => ids.add(id));
  const fallback = plan.cta?.to || plan.secs[1]?.id || 'top';
  let h1Seen = false;
  return out.map((code, i) => {
    // #links that go nowhere: match by the link text, else send them to the main action
    code = code.replace(/<a\b([^>]*?)href\s*=\s*(["'])#([^"']*)\2([^>]*)>([\s\S]*?)<\/a>/gi, (m, pre, q, target, post, inner) => {
      if (target && ids.has(target)) return m;
      if (!target) return `<a${pre}href="#${plan.secs[0]?.id || 'top'}"${post}>${inner}</a>`; // a bare # (the logo): back to the top
      const to = byLabel.get(norm(inner)) || [...byLabel].find(([l]) => l && norm(inner).includes(l))?.[1] || fallback;
      return `<a${pre}href="#${to}"${post}>${inner}</a>`;
    });
    // one h1 on the page: the first (the hero's); later ones become h2
    code = code.replace(/<h1\b([^>]*)>([\s\S]*?)<\/h1>/gi, (m, attrs, inner) => {
      if (!h1Seen && !/^(header|footer)$/.test(plan.secs[i]?.kind)) { h1Seen = true; return m; }
      return `<h2${attrs}>${inner}</h2>`;
    });
    return code;
  });
}
export const _test = { slugId, norm, esc };
