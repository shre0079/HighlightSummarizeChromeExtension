import {
  PROVIDERS, mergeSettings, prepareText, buildChatPrompt, buildRequest, createSSEParser, friendlyError,
} from './lib/core.js';

// API keys live in storage.local: keep content scripts out of it.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

const PENDING_MS = 10 * 60 * 1000;
const pendingKey = (tabId) => `pending:${tabId}`;

async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return mergeSettings(settings);
}

async function openAccountChat(provider, prompt) {
  const win = await chrome.windows.create({ type: 'popup', url: PROVIDERS[provider].chatUrl, width: 520, height: 760 });
  await chrome.storage.session.set({
    [pendingKey(win.tabs[0].id)]: { prompt, expires: Date.now() + PENDING_MS },
  });
}

async function streamSummary(settings, text, signal, send) {
  const { provider } = settings;
  const { label } = PROVIDERS[provider];
  const fail = (message, needsSettings = false) => send({ type: 'error', message, needsSettings });

  let request;
  try {
    request = buildRequest(provider, settings, text);
  } catch (e) {
    return fail(e.message, e.code === 'NO_KEY');
  }

  // A slow first token must not let Chrome stop the worker mid-request.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  try {
    const res = await fetch(request.url, { ...request.init, signal });
    if (!res.ok) return fail(friendlyError(res.status, provider), [400, 401, 403, 404].includes(res.status));

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = createSSEParser();
    let hasText = false;
    for (;;) {
      const { value, done } = await reader.read();
      const result = parser.push(done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true }));
      for (const delta of result.deltas) {
        if (delta.trim()) hasText = true;
        send({ type: 'chunk', text: delta });
      }
      if (result.error) return fail(`${label} stopped with an error. Try again.`);
      if (done || result.done) break;
    }
    reader.cancel().catch(() => {});
    if (!hasText) return fail(`${label} returned an empty reply. Try again.`);
    send({ type: 'done' });
  } catch {
    if (!signal.aborted) fail(friendlyError(0, provider));
  } finally {
    clearInterval(keepAlive);
  }
}

async function summarize(raw, signal, send) {
  const settings = await loadSettings();
  const { label } = PROVIDERS[settings.provider];
  const { text, truncated } = prepareText(raw);
  if (!text) return send({ type: 'error', message: 'Select some text first.', needsSettings: false });
  send({ type: 'start', label, truncated });
  if (signal.aborted) return;
  if (settings.mode === 'account') {
    await openAccountChat(settings.provider, buildChatPrompt(text, settings));
    send({ type: 'opened', label });
  } else {
    await streamSummary(settings, text, signal, send);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.sender?.id !== chrome.runtime.id || port.name !== 'summarize') {
    port.disconnect();
    return;
  }
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  const send = (message) => {
    if (controller.signal.aborted) return;
    try {
      port.postMessage(message);
    } catch {
      controller.abort();
    }
  };
  let started = false;
  port.onMessage.addListener((message) => {
    if (started || typeof message?.text !== 'string') return;
    started = true;
    summarize(message.text, controller.signal, send).catch(() => {
      send({ type: 'error', message: 'Something went wrong. Try again.', needsSettings: false });
    });
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === 'open-options') {
    chrome.runtime.openOptionsPage();
    return false;
  }
  const tabId = sender.tab?.id;
  if (tabId === undefined) return false;
  const key = pendingKey(tabId);
  if (message?.type === 'get-pending') {
    chrome.storage.session.get(key).then((found) => {
      const entry = found[key];
      if (entry && entry.expires > Date.now()) return sendResponse(entry);
      if (entry) chrome.storage.session.remove(key);
      sendResponse(null);
    });
    return true;
  }
  if (message?.type === 'pending-done') chrome.storage.session.remove(key);
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(pendingKey(tabId)));

async function sendToTab(tabId, message) {
  const send = () => chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  try {
    await send();
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      await send();
    } catch {
      // Chrome does not allow extensions on this page.
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'summarize-selection', title: 'Summarize selection', contexts: ['selection'] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'summarize-selection' && tab?.id >= 0) {
    sendToTab(tab.id, { type: 'summarize', text: info.selectionText });
  }
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'summarize-selection') return;
  const target = tab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (target?.id >= 0) sendToTab(target.id, { type: 'summarize' });
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
