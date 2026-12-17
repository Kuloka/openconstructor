// Which service is a pasted API key from? Read from the key's prefix (gsk_ → Groq, sk-ant- → Anthropic…),
// taken from each provider's `hint` in providers.js plus a few known extra prefixes.
// The key is never sent anywhere to find out: guessing by trying it on several services would hand it to all of them.
import { PROVIDERS } from './providers.js';

// prefixes a service issues besides the one in its hint
const EXTRA = { openai: ['sk-proj-', 'sk-svcacct-', 'sk-admin-'] };
// for an ambiguous prefix (plain sk-), the services most people mean come first
const POPULAR = ['openai', 'deepseek', 'moonshot', 'alibaba', 'siliconflow'];

const prefixes = PROVIDERS.flatMap(p => [
  ...(p.hint ? [p.hint.replace(/…$/, '')] : []),
  ...(EXTRA[p.id] || []),
].filter(Boolean).map(pre => ({ pre, id: p.id })));

/** Tidies what people copy: spaces, quotes, `Bearer `, `OPENAI_API_KEY=` and the like. */
export function cleanKey(raw){
  let s = String(raw ?? '').trim();
  s = s.replace(/^(export\s+)?[A-Z][A-Z0-9_]*\s*[=:]\s*/, ''); // FOO_API_KEY=… / FOO_API_KEY: …
  s = s.replace(/^Bearer\s+/i, '');
  s = s.replace(/^["'`]+|["'`,;]+$/g, '').trim();
  return s;
}

const looksLikeKey = s => s.length >= 16 && s.length <= 400 && !/\s/.test(s);

/**
 * @returns {{ key: string, ids: string[] }} the tidied key and the services it may belong to:
 * one id when the prefix is certain, several for a shared prefix (sk-), none when it isn't recognizable.
 */
export function detectKey(raw){
  const key = cleanKey(raw);
  if (!looksLikeKey(key)) return { key: '', ids: [] };
  const hits = prefixes.filter(x => key.startsWith(x.pre));
  if (!hits.length) return { key, ids: [] };
  const best = Math.max(...hits.map(x => x.pre.length));
  const ids = [...new Set(hits.filter(x => x.pre.length === best).map(x => x.id))];
  const rank = id => { const i = POPULAR.indexOf(id); return i < 0 ? POPULAR.length : i; };
  return { key, ids: ids.sort((a, b) => rank(a) - rank(b)) };
}
