import { PROVIDERS, mergeSettings, buildRequest, createSSEParser, friendlyError } from './lib/core.js';

const $ = (selector) => document.querySelector(selector);
const form = $('#form');
const status = (message) => { $('#status').textContent = message; };
const checked = (name) => form.querySelector(`input[name=${name}]:checked`).value;

function readForm() {
  const byProvider = (prefix) => Object.fromEntries(
    Object.keys(PROVIDERS).map((id) => [id, $(`#${prefix}-${id}`).value.trim()]),
  );
  return mergeSettings({
    mode: checked('mode'),
    provider: checked('provider'),
    length: $('#length').value,
    language: $('#language').value.trim(),
    keys: byProvider('key'),
    models: byProvider('model'),
  });
}

function toggleApiFields() {
  const api = checked('mode') === 'api';
  $('#api-fields').hidden = !api;
  $('#test').hidden = !api;
}

async function load() {
  const settings = mergeSettings((await chrome.storage.local.get('settings')).settings);
  for (const name of ['mode', 'provider']) form.querySelector(`input[name=${name}][value=${settings[name]}]`).checked = true;
  $('#length').value = settings.length;
  $('#language').value = settings.language;
  for (const [id, info] of Object.entries(PROVIDERS)) {
    $(`#key-${id}`).value = settings.keys[id];
    $(`#model-${id}`).value = settings.models[id];
    $(`#model-${id}`).placeholder = info.defaultModel;
    $(`#keylink-${id}`).href = info.keyUrl;
  }
  toggleApiFields();
}

async function testKey() {
  const settings = readForm();
  const { provider } = settings;
  const { label } = PROVIDERS[provider];
  let request;
  try {
    request = buildRequest(provider, settings, 'Hello.');
  } catch (e) {
    return status(e.message);
  }
  status(`Testing ${label}…`);
  $('#test').disabled = true;
  try {
    const res = await fetch(request.url, { ...request.init, signal: AbortSignal.timeout(30000) });
    if (!res.ok) return status(friendlyError(res.status, provider));
    const result = createSSEParser().push(`${await res.text()}\n\n`);
    status(result.error || !result.deltas.length
      ? `${label} accepted the key but sent no reply. Try again.`
      : `Your ${label} key works. Press Save to keep it.`);
  } catch {
    status(friendlyError(0, provider));
  } finally {
    $('#test').disabled = false;
  }
}

form.addEventListener('change', (event) => {
  if (event.target.name === 'mode') toggleApiFields();
});
form.addEventListener('input', () => status(''));
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await chrome.storage.local.set({ settings: readForm() });
    status('Saved.');
  } catch {
    status('Could not save. Try again.');
  }
});
$('#test').addEventListener('click', testKey);
load();
