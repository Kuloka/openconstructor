import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectKey, cleanKey } from '../../key-detect.js';

const pad = s => s + 'x'.repeat(30);

test('unique prefixes name one service', () => {
  assert.deepEqual(detectKey(pad('gsk_')).ids, ['groq']);
  assert.deepEqual(detectKey(pad('sk-ant-api03-')).ids, ['anthropic']);
  assert.deepEqual(detectKey(pad('sk-or-v1-')).ids, ['openrouter']);
  assert.deepEqual(detectKey(pad('AIza')).ids, ['gemini']);
  assert.deepEqual(detectKey(pad('nvapi-')).ids, ['nvidia']);
  assert.deepEqual(detectKey(pad('sk-proj-')).ids, ['openai']);
});

test('a plain sk- key is ambiguous, popular services first', () => {
  const { ids } = detectKey('sk-' + 'a1b2'.repeat(8));
  assert.ok(ids.length > 3);
  assert.equal(ids[0], 'openai');
  assert.ok(ids.includes('deepseek'));
  assert.ok(!ids.includes('anthropic'));
});

test('unknown or non-key text gives nothing', () => {
  assert.deepEqual(detectKey(pad('zzz')).ids, []);
  assert.equal(detectKey('hello world this is text').key, '');
  assert.equal(detectKey('short').key, '');
});

test('copied junk around the key is removed', () => {
  assert.equal(cleanKey('  GROQ_API_KEY="gsk_abc123abc123abc123"  '), 'gsk_abc123abc123abc123');
  assert.equal(cleanKey('Bearer sk-ant-xyz'), 'sk-ant-xyz');
  assert.equal(cleanKey('export OPENAI_API_KEY=sk-proj-1'), 'sk-proj-1');
  assert.deepEqual(detectKey('ANTHROPIC_API_KEY: ' + pad('sk-ant-')).ids, ['anthropic']);
});
