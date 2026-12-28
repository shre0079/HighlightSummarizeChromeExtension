// Loads the real extension in real Chromium. All AI sites are local fakes (DNS is remapped), so no key or network is needed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || 'playwright');

const EXT = fileURLToPath(new URL('../extension', import.meta.url));
const SHOTS = fileURLToPath(new URL('../shots', import.meta.url));
const ARTICLE = 'The Ganges is a river that flows through India and Bangladesh. It rises in the Himalayas and supports hundreds of millions of people along its banks.';
let server, ctx, page, sw, extId, requests = [], aborted = 0, reply;

const article = `<!doctype html><title>Article</title><body style="font:18px/1.6 Georgia;max-width:640px;margin:60px auto"><h1>Rivers</h1><p id=p>${ARTICLE}</p><p id=s>tiny</p><textarea id=ta rows=4 cols=60>${ARTICLE}</textarea><iframe srcdoc="<p id=f>${ARTICLE}</p>"></iframe>`;
const editorJs = buildSync({ entryPoints: [fileURLToPath(new URL('./fake-editor.js', import.meta.url))], bundle: true, format: 'iife', write: false }).outputFiles[0].text.replaceAll('</script', '<\\/script');
// Like the real site: a plain textarea first, replaced by the ProseMirror editor once scripts are ready.
let mountDelay = 600;
const gpt = () => `<!doctype html><title>Fake ChatGPT</title><body><textarea id="ssr"></textarea><script>${editorJs}</script><script>setTimeout(window.mountEditor, ${mountDelay})</script>`;
const ds = `<!doctype html><title>Fake DeepSeek</title><body><form onsubmit="window.sent=1;return false"><textarea style="width:400px;height:100px" oninput="window.inputs=(window.inputs||0)+1"></textarea><button>Send</button></form><script>window.sent=0</script>`;
const sse = (t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;

before(async () => {
  mkdirSync(SHOTS, { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'hs-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
  server = https.createServer({ key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }, (req, res) => {
    const host = req.headers.host.split(':')[0];
    if (host.startsWith('api.')) {
      let b = ''; req.on('data', (d) => (b += d)).on('end', () => {
        requests.push({ host, url: req.url, auth: req.headers.authorization, body: b ? JSON.parse(b) : null });
        res.on('close', () => { if (!res.writableFinished) aborted++; });
        reply(res);
      });
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    // A strict CSP, like the real sites have.
    if (host === 'article.test') res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-src *");
    res.end(host === 'chatgpt.com' ? gpt() : host === 'chat.deepseek.com' ? ds : article);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const at = `127.0.0.1:${server.address().port}`;
  ctx = await chromium.launchPersistentContext(join(dir, 'profile'), {
    channel: 'chromium', headless: true, viewport: { width: 1000, height: 720 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--host-resolver-rules=MAP * ${at}`, '--ignore-certificate-errors', '--no-proxy-server'],
  });
  sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  extId = sw.url().split('/')[2];
});
after(async () => { await ctx?.close(); server?.closeAllConnections(); server?.close(); });

const ok = (...parts) => (res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const p of parts) res.write(sse(p)); res.end('data: [DONE]\n\n'); };
const set = (settings) => sw.evaluate((s) => chrome.storage.local.set({ settings: s }), settings);
const api = (o = {}) => ({ mode: 'api', provider: 'chatgpt', keys: { chatgpt: 'sk-TESTKEY', deepseek: 'ds-TESTKEY' }, ...o });

beforeEach(async () => {
  for (const p of ctx.pages().slice(1)) await p.close();
  page = ctx.pages()[0] || await ctx.newPage();
  mountDelay = 600; requests = []; aborted = 0; reply = ok('A river ', 'summary.');
  await page.goto('https://article.test/');
  await page.waitForTimeout(200);
});
async function select(sel = '#p') { await page.locator(sel).click({ clickCount: 3 }); }
const btn = () => page.locator('#hs-button'), body = () => page.locator('#hs-body');

test('button shows only for a real selection, and hides after', async () => {
  assert.equal(await btn().isVisible(), false);
  await select('#s'); await page.waitForTimeout(250); assert.equal(await btn().isVisible(), false, 'short text');
  await page.locator('#ta').click({ clickCount: 3 }); await page.waitForTimeout(250); assert.equal(await btn().isVisible(), false, 'inside a text box');
  await select(); await btn().waitFor({ state: 'visible' });
  await page.screenshot({ path: join(SHOTS, '1-button.png') });
  const b = await btn().boundingBox(); assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= 1000 && b.y + b.height <= 720);
  await page.mouse.click(5, 5); await btn().waitFor({ state: 'hidden' });
});

for (const [provider, host, key] of [['chatgpt', 'api.openai.com', 'sk-TESTKEY'], ['deepseek', 'api.deepseek.com', 'ds-TESTKEY']])
  test(`api mode streams a summary: ${provider}`, async () => {
    await set(api({ provider })); await select(); await btn().click();
    await page.waitForFunction(() => document.querySelector('#hs-host')?.shadowRoot.querySelector('#hs-body')?.textContent.includes('A river summary.'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].host, host); assert.equal(requests[0].auth, `Bearer ${key}`);
    assert.ok(JSON.stringify(requests[0].body).includes('The Ganges is a river'));
    assert.equal(await page.locator('#hs-copy').isEnabled(), true);
    await page.screenshot({ path: join(SHOTS, `2-panel-${provider}.png`) });
    assert.ok(!(await page.evaluate(() => document.querySelector('#hs-host').shadowRoot.innerHTML)).includes('TESTKEY'));
    await page.keyboard.press('Escape'); await page.locator('#hs-panel').waitFor({ state: 'hidden' });
  });

test('model output is shown as text, never as HTML', async () => {
  reply = ok('<img src=x onerror="window.pwned=1"><b>hi</b>');
  await set(api()); await select(); await btn().click();
  await page.waitForFunction(() => document.querySelector('#hs-host')?.shadowRoot.querySelector('#hs-body')?.textContent.includes('<b>hi</b>'));
  assert.equal(await page.evaluate(() => document.querySelector('#hs-host').shadowRoot.querySelectorAll('#hs-body img, #hs-body b').length), 0);
});

test('a page cannot trigger a paid request with a fake click', async () => {
  await set(api()); await select(); await btn().waitFor();
  await page.evaluate(() => { const b = document.querySelector('#hs-host').shadowRoot.querySelector('#hs-button'); b.click(); b.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await page.waitForTimeout(500); assert.equal(requests.length, 0);
});

test('errors: bad key explained, no raw body; retry works', async () => {
  reply = (res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"RAWBODY sk-TESTKEY"}}'); };
  await set(api()); await select(); await btn().click();
  await page.locator('#hs-settings').waitFor({ state: 'visible' });
  const t = await body().textContent(); assert.match(t, /key/i); assert.doesNotMatch(t, /RAWBODY|TESTKEY/);
  await page.screenshot({ path: join(SHOTS, '3-error.png') });
  reply = ok('Recovered.'); await page.locator('#hs-retry').click();
  await page.waitForFunction(() => document.querySelector('#hs-host').shadowRoot.querySelector('#hs-body').textContent.includes('Recovered.'));
});

test('missing key and empty reply give clear errors', async () => {
  await set(api({ keys: {} })); await select(); await btn().click();
  await page.locator('#hs-settings').waitFor({ state: 'visible' }); assert.equal(requests.length, 0);
  await page.keyboard.press('Escape');
  reply = (res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: [DONE]\n\n'); };
  await set(api()); await page.mouse.click(5, 5); await select(); await btn().click();
  await page.waitForFunction(() => /empty|no summary|nothing/i.test(document.querySelector('#hs-host').shadowRoot.querySelector('#hs-body').textContent));
});

test('closing the panel cancels the request', async () => {
  reply = (res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(sse('Partial')); };
  await set(api()); await select(); await btn().click();
  await page.waitForFunction(() => document.querySelector('#hs-host')?.shadowRoot.querySelector('#hs-body')?.textContent.includes('Partial'));
  await page.locator('#hs-close').click();
  for (let i = 0; i < 30 && !aborted; i++) await page.waitForTimeout(100);
  assert.equal(aborted, 1);
});

for (const [provider, read] of [['chatgpt', () => document.querySelector('#prompt-textarea')?.innerText || ''], ['deepseek', () => document.querySelector('textarea')?.value || '']])
  test(`account mode fills ${provider}, does not send, fills once`, async () => {
    await set({ mode: 'account', provider }); await select();
    const [win] = await Promise.all([ctx.waitForEvent('page'), btn().click()]);
    await win.waitForFunction(`(${read})().includes('The Ganges is a river')`, null, { timeout: 10000 });
    assert.equal(await win.evaluate('window.sent'), 0); assert.equal(requests.length, 0);
    assert.ok(!win.url().includes('Ganges'), 'text must not be in the URL');
    if (provider === 'deepseek') assert.ok(await win.evaluate('window.inputs') > 0);
    await page.waitForFunction(() => /Enter/.test(document.querySelector('#hs-host').shadowRoot.querySelector('#hs-body').textContent));
    await win.waitForTimeout(2500); await win.reload(); await win.waitForTimeout(2500);
    assert.equal((await win.evaluate(`(${read})()`)).trim(), '', 'not filled again on reload');
  });

const MULTI = 'First paragraph about rivers in India.\n\nSecond paragraph about dams.\nThird line about fish and boats.';
async function openWith(text) {
  await set({ mode: 'account', provider: 'chatgpt' });
  await page.evaluate((t) => { const p = document.querySelector('#p'); p.style.whiteSpace = 'pre-wrap'; p.textContent = t; const r = document.createRange(); r.selectNodeContents(p); getSelection().removeAllRanges(); getSelection().addRange(r); }, text);
  await page.keyboard.press('Shift'); await btn().waitFor({ state: 'visible' });
  const [win] = await Promise.all([ctx.waitForEvent('page'), btn().click()]);
  return win;
}
const doc = () => (window.view ? window.view.state.doc.textBetween(0, window.view.state.doc.content.size, '\n') : '');

test('multi-line text lands whole in a ProseMirror box, unsent, even when the page is slow', async () => {
  mountDelay = 5000;
  const win = await openWith(MULTI);
  await win.waitForFunction(`(${doc})().includes('fish and boats')`, null, { timeout: 15000 });
  await win.waitForTimeout(2000);
  const t = await win.evaluate(doc);
  for (const part of MULTI.split(/\n+/)) assert.equal(t.split(part).length, 2, `once: ${part}`);
  assert.equal(await win.evaluate('window.sent'), 0);
  assert.equal(await win.locator('#hs-fill-help').count(), 0);
});

test('pressing Enter straight away sends once and is not filled again', async () => {
  const win = await openWith(MULTI);
  await win.waitForFunction(`(${doc})().includes('fish and boats')`);
  await win.locator('#prompt-textarea').press('Enter');
  await win.waitForTimeout(3500);
  assert.equal(await win.evaluate('window.sent'), 1); assert.equal(await win.evaluate(doc), '');
});

test('30,000 characters fill without trouble', async () => {
  const win = await openWith('Lorem ipsum dolor sit amet.\n'.repeat(1050) + 'THE END');
  await win.waitForFunction(`(${doc})().length > 29000`, null, { timeout: 20000 });
  assert.equal(await win.evaluate('window.sent'), 0);
});

test('ordinary visits to ChatGPT are left alone', async () => {
  const p = await ctx.newPage(); await p.goto('https://chatgpt.com/'); await p.waitForTimeout(2500);
  assert.equal((await p.evaluate(() => document.querySelector('#prompt-textarea').innerText)).trim(), '');
  assert.equal(await p.locator('#hs-fill-help').count(), 0);
});

test('content scripts cannot read stored keys', async () => {
  await set(api());
  const level = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const results = [];
    for (const t of tab ? [tab] : await chrome.tabs.query({})) {
      try { const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: async () => { try { return JSON.stringify(await chrome.storage.local.get()); } catch (e) { return 'DENIED'; } } }); results.push(r.result); } catch { results.push('NOINJECT'); }
    }
    return results.join();
  });
  assert.ok(!level.includes('TESTKEY'), level);
  assert.match(readFileSync(join(EXT, 'background.js'), 'utf8'), /setAccessLevel\(\s*\{\s*accessLevel:\s*'TRUSTED_CONTEXTS'/);
});

test('settings page saves, reloads and toggles API fields', async () => {
  await sw.evaluate(() => chrome.storage.local.clear());
  const o = await ctx.newPage(); const errs = []; o.on('pageerror', (e) => errs.push(e.message));
  await o.goto(`chrome-extension://${extId}/options.html`);
  assert.equal(await o.locator('#api-fields').isVisible(), false);
  await o.screenshot({ path: join(SHOTS, '4-options-account.png'), fullPage: true });
  await o.locator('input[name=mode][value=api]').check(); await o.locator('input[name=provider][value=deepseek]').check();
  assert.equal(await o.locator('#api-fields').isVisible(), true);
  await o.locator('#key-deepseek').fill('ds-NEW'); await o.locator('#length').selectOption('bullets'); await o.locator('#language').fill('Hindi');
  await o.locator('#save').click(); await o.waitForFunction(() => /saved/i.test(document.querySelector('#status').textContent));
  await o.reload();
  assert.equal(await o.locator('#key-deepseek').inputValue(), 'ds-NEW'); assert.equal(await o.locator('#language').inputValue(), 'Hindi');
  assert.equal(await o.locator('#key-deepseek').getAttribute('type'), 'password');
  await o.screenshot({ path: join(SHOTS, '5-options-api.png'), fullPage: true });
  await o.locator('#test').click(); await o.waitForFunction(() => /work/i.test(document.querySelector('#status').textContent));
  assert.equal(requests.at(-1).auth, 'Bearer ds-NEW');
  assert.deepEqual(errs, []);
});

test('dark mode panel', async () => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await set(api()); await select(); await btn().click(); await page.locator('#hs-copy:enabled').waitFor();
  await page.screenshot({ path: join(SHOTS, '6-dark.png') }); await page.emulateMedia({ colorScheme: 'light' });
});
