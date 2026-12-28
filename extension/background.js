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

const chatTabKey = (provider) => `chatTab:${provider}`;

// The tab we used last if it is still on the chat site, else the one looked at most recently.
async function findChatTab(provider, incognito) {
  const { chatUrl, skipPath } = PROVIDERS[provider];
  const tabs = (await chrome.tabs.query({ url: `${chatUrl}*` })).filter((tab) => {
    // A tab that is still loading for the first time has only pendingUrl.
    const url = tab.url || tab.pendingUrl;
    // Never move text out of a private window.
    return Boolean(url) && tab.incognito === incognito && !skipPath.test(new URL(url).pathname);
  });
  const key = chatTabKey(provider);
  const remembered = (await chrome.storage.session.get(key))[key];
  return tabs.find((tab) => tab.id === remembered)
    ?? tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
}

// A page that is being replaced could take the prompt with it, so wait (up to 10 s)
// until an open tab has finished loading before saving the prompt for it.
async function settled(tabId) {
  for (let i = 0; i < 40; i += 1) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.status !== 'loading') return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// An open tab has to be told there is a new prompt. One opened before the extension
// was installed or reloaded has no script yet, so add it.
async function wakeFiller(tabId) {
  try {
    if (await chrome.tabs.sendMessage(tabId, { type: 'fill-now' }, { frameId: 0 }) === true) return;
  } catch {
    // Nothing is listening.
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['filler.js'] });
  } catch {
    // The tab was closed or is still loading. A loading page asks for the prompt itself.
  }
}

async function openAccountChat(provider, prompt, from) {
  const open = await findChatTab(provider, from?.incognito ?? false);
  if (open) await settled(open.id);
  const tab = open ?? await chrome.tabs.create({ url: PROVIDERS[provider].chatUrl, windowId: from?.windowId });
  await chrome.storage.session.set({
    [pendingKey(tab.id)]: { id: crypto.randomUUID(), prompt, expires: Date.now() + PENDING_MS },
    [chatTabKey(provider)]: tab.id,
  });
  if (!open) return false;
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  await wakeFiller(tab.id);
  return true;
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

async function summarize(raw, signal, send, from) {
  const settings = await loadSettings();
  const { label } = PROVIDERS[settings.provider];
  const { text, truncated } = prepareText(raw);
  if (!text) return send({ type: 'error', message: 'Select some text first.', needsSettings: false });
  send({ type: 'start', label, truncated });
  if (signal.aborted) return;
  if (settings.mode === 'account') {
    const reused = await openAccountChat(settings.provider, buildChatPrompt(text, settings), from);
    send({ type: 'opened', label, reused });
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
    summarize(message.text, controller.signal, send, port.sender.tab).catch(() => {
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
  if (message?.type === 'pending-done') {
    // A newer prompt may already be waiting: only clear the one that was filled.
    chrome.storage.session.get(key).then((found) => {
      if (found[key]?.id === message.id) chrome.storage.session.remove(key);
    });
  }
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
