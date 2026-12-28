import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import * as core from '../extension/lib/core.js';

const ext = new URL('../extension/', import.meta.url);
const read = (f) => readFileSync(new URL(f, ext), 'utf8');
const S = (o) => core.mergeSettings(o);

test('manifest: least privilege, files exist', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.equal(m.manifest_version, 3);
  assert.deepEqual([...m.permissions].sort(), ['activeTab', 'contextMenus', 'scripting', 'storage']);
  assert.deepEqual([...m.host_permissions].sort(), ['https://api.deepseek.com/*', 'https://api.openai.com/*', 'https://chat.deepseek.com/*', 'https://chatgpt.com/*']);
  const files = [m.background.service_worker, m.options_ui.page, ...Object.values(m.icons), ...m.content_scripts.flatMap((c) => c.js)];
  for (const f of files) assert.ok(existsSync(new URL(f, ext)), f);
});

test('source: no HTML sinks, eval or remote code', () => {
  for (const f of ['background.js', 'content.js', 'filler.js', 'options.js', 'lib/core.js'])
    assert.doesNotMatch(read(f), /insertAdjacentHTML|outerHTML|document\.write|\beval\(|new Function|\.innerHTML\s*\+?=\s*(?!['"`][^$]*['"`]\s*;)/, f);
  assert.doesNotMatch(read('options.html'), /<script(?![^>]*src=)|https?:\/\/[^"']+\.js/);
});

test('mergeSettings: defaults, nesting, bad values, no mutation', () => {
  assert.deepEqual(S(undefined), core.DEFAULT_SETTINGS);
  const s = S({ mode: 'hack', provider: 'nope', length: 5, keys: { deepseek: 'd' } });
  assert.equal(s.mode, 'account'); assert.equal(s.provider, 'chatgpt'); assert.equal(s.length, 'short');
  assert.deepEqual(s.keys, { chatgpt: '', deepseek: 'd' });
  assert.equal(core.DEFAULT_SETTINGS.keys.deepseek, '');
});

test('prepareText trims, collapses, truncates', () => {
  assert.deepEqual(core.prepareText('  a\n\n\n\nb '), { text: 'a\n\nb', truncated: false });
  const r = core.prepareText('x'.repeat(core.MAX_CHARS + 1));
  assert.equal(r.text.length, core.MAX_CHARS); assert.equal(r.truncated, true);
});

test('messages wrap the text and defend against injected instructions', () => {
  const [sys, user] = core.buildMessages('Hello world', { length: 'bullets', language: 'Hindi' });
  assert.equal(sys.role, 'system'); assert.equal(user.role, 'user');
  assert.match(sys.content, /ignore|do not follow/i); assert.match(sys.content, /Hindi/); assert.match(sys.content, /•/);
  assert.match(user.content, /<text>\s*Hello world\s*<\/text>/);
  assert.match(core.buildMessages('x', { length: 'short', language: '' })[0].content, /same language/i);
  assert.match(core.buildChatPrompt('Hello world', { length: 'short', language: '' }), /Hello world/);
});

test('buildRequest per provider', () => {
  const s = S({ keys: { chatgpt: ' sk-a ', deepseek: 'sk-b' }, models: { deepseek: 'custom' } });
  const a = core.buildRequest('chatgpt', s, 'hi'); const ab = JSON.parse(a.init.body);
  assert.equal(a.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(a.init.headers.Authorization, 'Bearer sk-a');
  assert.equal(ab.model, core.PROVIDERS.chatgpt.defaultModel); assert.equal(ab.stream, true);
  assert.ok(!('thinking' in ab) && !('temperature' in ab) && !('max_tokens' in ab));
  const d = core.buildRequest('deepseek', s, 'hi'); const db = JSON.parse(d.init.body);
  assert.equal(d.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(db.model, 'custom'); assert.deepEqual(db.thinking, { type: 'disabled' });
  assert.throws(() => core.buildRequest('chatgpt', S({ keys: { chatgpt: '  ' } }), 'hi'), (e) => e.code === 'NO_KEY');
});

test('SSE parser survives any split, CRLF, noise', () => {
  const ev = (c) => `data: ${JSON.stringify({ choices: [{ delta: c }] })}\r\n\r\n`;
  const raw = ': ping\n\n' + ev({ role: 'assistant', content: null }) + ev({ reasoning_content: 'secret' }) + ev({ content: 'Hé' }) + 'data: {bad\n\n' + ev({ content: 'llo' }) + 'data: {"choices":[],"usage":{}}\n\ndata: [DONE]\n\n';
  for (const size of [1, 2, 7, 50, raw.length]) {
    const p = core.createSSEParser(); let out = '', done = false;
    for (let i = 0; i < raw.length; i += size) { const r = p.push(raw.slice(i, i + size)); out += r.deltas.join(''); done ||= r.done; assert.equal(r.error, null); }
    assert.equal(out, 'Héllo', `size ${size}`); assert.equal(done, true);
  }
  assert.equal(core.createSSEParser().push('data: {"error":{"message":"overloaded"}}\n\n').error, 'overloaded');
});

test('friendlyError is specific', () => {
  assert.match(core.friendlyError(401, 'chatgpt'), /ChatGPT.*key|key.*ChatGPT/i);
  assert.match(core.friendlyError(402, 'deepseek'), /balance|quota|credit/i);
  assert.match(core.friendlyError(429, 'chatgpt'), /balance|quota|credit/i);
  assert.match(core.friendlyError(404, 'deepseek'), /model/i);
  assert.match(core.friendlyError(503, 'deepseek'), /DeepSeek/);
  assert.match(core.friendlyError(0, 'deepseek'), /connect|network|reach/i);
});
