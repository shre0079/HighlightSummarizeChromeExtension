(() => {
  // After an extension reload the old copy is orphaned, and a fresh one may take over.
  if (globalThis.__hsAlive?.()) return;
  const alive = () => Boolean(globalThis.chrome?.runtime?.id);
  globalThis.__hsAlive = alive;
  document.getElementById('hs-host')?.remove();

  const MIN_CHARS = 20;
  const REFRESH = 'The extension was updated or reloaded. Refresh this page to keep using it.';
  const CSS = `
    :host { all: initial; --ink: #1C1B1A; --paper: #FFFEFA; --line: #E4E0D4; --mark: #FFE34D; }
    @media (prefers-color-scheme: dark) { :host { --ink: #F3EFE4; --paper: #1E1D1B; --line: #45423B; } }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    [hidden] { display: none !important; }
    button { font: 600 13px/1 system-ui, sans-serif; cursor: pointer; border-radius: 10px; padding: 8px 12px;
      border: 1px solid var(--line); background: var(--paper); color: var(--ink); }
    button:disabled { cursor: default; opacity: .45; }
    button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
    #hs-button { position: fixed; background: var(--mark); color: #1C1B1A; border-color: #1C1B1A;
      box-shadow: 0 4px 16px rgba(0,0,0,.22); white-space: nowrap; }
    #hs-panel { position: fixed; top: 16px; right: 16px; width: min(360px, calc(100vw - 32px));
      max-height: calc(100vh - 32px); display: flex; flex-direction: column; gap: 12px; padding: 16px;
      background: var(--paper); color: var(--ink); border: 1px solid var(--line); border-radius: 10px;
      box-shadow: 0 8px 28px rgba(0,0,0,.2); font: 15px/1.55 system-ui, sans-serif; text-align: left;
      animation: in .15s ease-out; }
    #hs-panel:focus { outline: none; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    #hs-title { font-size: 15px; font-weight: 650; background: var(--mark); color: #1C1B1A; padding: 0 6px; border-radius: 3px; }
    #hs-body { overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; min-height: 24px; }
    #hs-body.loading { animation: pulse 1.2s ease-in-out infinite alternate; }
    #hs-note { font-size: 13px; border-top: 1px solid var(--line); padding-top: 8px; }
    footer { display: flex; gap: 8px; flex-wrap: wrap; }
    @keyframes in { from { opacity: 0; transform: translateY(-6px); } }
    @keyframes pulse { to { opacity: .4; } }
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
  `;

  let ui = null;
  let selected = '';
  let lastText = '';
  let port = null;
  let summary = '';
  let returnFocus = null;

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  // Ignore scripted clicks: a page must not be able to spend the user's credits.
  function button(id, label, onClick) {
    const node = el('button', { id, type: 'button', textContent: label });
    node.addEventListener('click', (event) => {
      if (event.isTrusted) onClick();
    });
    return node;
  }

  function mount() {
    if (ui) {
      if (!ui.host.isConnected) document.documentElement.append(ui.host);
      return ui;
    }
    const host = el('div', { id: 'hs-host' });
    host.style.cssText = 'all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; z-index: 2147483647 !important;';
    const root = host.attachShadow({ mode: 'open' });

    const trigger = button('hs-button', 'Summarize', () => summarize(selected));
    trigger.hidden = true;
    trigger.addEventListener('mousedown', (event) => event.preventDefault());

    const title = el('h2', { id: 'hs-title' });
    const body = el('div', { id: 'hs-body' });
    body.setAttribute('aria-live', 'polite');
    const note = el('p', { id: 'hs-note', textContent: 'Long selection: only the first 30,000 characters were used.' });
    const copy = button('hs-copy', 'Copy', copySummary);
    const retry = button('hs-retry', 'Retry', () => summarize(lastText));
    const settings = button('hs-settings', 'Open settings', openSettings);
    const close = button('hs-close', 'Close', closePanel);
    const panel = el('section', { id: 'hs-panel', tabIndex: -1, hidden: true },
      el('header', {}, title, close), body, note, el('footer', {}, copy, retry, settings));
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-labelledby', 'hs-title');

    root.append(el('style', { textContent: CSS }), trigger, panel);
    document.documentElement.append(host);
    ui = { host, root, trigger, panel, title, body, note, copy, retry, settings };
    return ui;
  }

  function isEditable() {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (active && (active.matches('input, textarea') || active.isContentEditable)) return true;
    const node = window.getSelection()?.anchorNode;
    const element = node instanceof Element ? node : node?.parentElement;
    return Boolean(element?.isContentEditable || element?.closest('input, textarea'));
  }

  function hideButton() {
    if (ui) ui.trigger.hidden = true;
  }

  function placeButton() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return hideButton();
    const range = selection.getRangeAt(0);
    const rects = [...range.getClientRects()].filter((r) => r.width && r.height);
    const rect = rects.at(-1) ?? range.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    const height = window.innerHeight;
    // A long selection can end off screen: hide only when none of it is visible.
    const all = range.getBoundingClientRect();
    if (all.bottom < 0 || all.top > height || all.right < 0 || all.left > width) return hideButton();
    const { trigger } = mount();
    trigger.hidden = false;
    const w = trigger.offsetWidth;
    const h = trigger.offsetHeight;
    const top = rect.bottom + 6 + h > height - 4 ? rect.top - h - 6 : rect.bottom + 6;
    trigger.style.left = `${Math.max(4, Math.min(rect.right - w / 2, width - w - 4))}px`;
    trigger.style.top = `${Math.max(4, Math.min(top, height - h - 4))}px`;
  }

  function checkSelection() {
    const text = window.getSelection()?.toString().trim() ?? '';
    if (text.length < MIN_CHARS || isEditable()) return hideButton();
    // Releasing the shortcut keys must not offer the text that is already open.
    if (ui && !ui.panel.hidden && text === lastText) return hideButton();
    selected = text;
    placeButton();
  }

  function setState({ text, loading = false, done = false, needsSettings = false }) {
    const { body, copy, settings } = ui;
    body.textContent = text;
    body.classList.toggle('loading', loading);
    copy.disabled = !done;
    copy.textContent = 'Copy';
    settings.hidden = !needsSettings;
  }

  function disconnect() {
    const old = port;
    port = null;
    try {
      old?.disconnect();
    } catch {
      // Already gone.
    }
  }

  function summarize(text) {
    disconnect();
    hideButton();
    const view = mount();
    lastText = text;
    summary = '';
    if (view.panel.hidden) returnFocus = document.activeElement;
    view.panel.hidden = false;
    view.title.textContent = 'Summary';
    view.note.hidden = true;
    view.retry.disabled = false;
    setState({ text: 'Summarizing…', loading: true });
    view.panel.focus({ preventScroll: true });

    let current;
    try {
      current = chrome.runtime.connect({ name: 'summarize' });
    } catch {
      setState({ text: REFRESH });
      return;
    }
    port = current;
    const finish = () => {
      port = null;
      current.disconnect();
    };

    current.onMessage.addListener((message) => {
      if (port !== current) return; // Late messages from a replaced summary.
      switch (message.type) {
        case 'start':
          view.title.textContent = `${message.label} summary`;
          view.note.hidden = !message.truncated;
          break;
        case 'chunk':
          summary += message.text;
          setState({ text: summary });
          break;
        case 'done':
          setState({ text: summary, done: true });
          finish();
          break;
        case 'opened':
          setState({ text: message.reused
            ? `Sending your text to your open ${message.label} tab. Press Enter there once it appears.`
            : `No open ${message.label} tab was found, so a new one was opened. Press Enter there once your text appears.` });
          finish();
          break;
        case 'error':
          setState({ text: message.message, needsSettings: message.needsSettings });
          finish();
          break;
      }
    });
    current.onDisconnect.addListener(() => {
      if (port !== current) return;
      port = null;
      setState({ text: alive() ? 'The connection to the extension was lost. Try again.' : REFRESH });
    });
    current.postMessage({ text });
  }

  function closePanel() {
    disconnect();
    if (!ui || ui.panel.hidden) return;
    ui.panel.hidden = true;
    if (returnFocus?.isConnected) returnFocus.focus?.({ preventScroll: true });
    returnFocus = null;
  }

  function openSettings() {
    const failed = () => setState({ text: REFRESH });
    try {
      chrome.runtime.sendMessage({ type: 'open-options' }).catch(failed);
    } catch {
      failed();
    }
  }

  async function copySummary() {
    try {
      await navigator.clipboard.writeText(summary);
    } catch {
      // Clipboard API is missing on plain http pages.
      const box = el('textarea', { value: summary });
      ui.root.append(box);
      box.select();
      const ok = document.execCommand('copy');
      box.remove();
      if (!ok) return;
    }
    ui.copy.textContent = 'Copied';
  }

  const fromUs = (event) => Boolean(ui) && event.composedPath().includes(ui.host);
  const superseded = () => {
    const other = document.getElementById('hs-host');
    return !alive() && other !== null && other !== ui?.host;
  };
  const later = () => setTimeout(checkSelection, 10);

  document.addEventListener('mouseup', (event) => {
    if (!superseded() && !fromUs(event)) later();
  }, true);
  document.addEventListener('keyup', (event) => {
    if (superseded() || fromUs(event) || event.key === 'Escape') return;
    if (event.shiftKey || event.key === 'Shift' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a')) later();
  }, true);
  document.addEventListener('selectionchange', () => {
    if (ui && !ui.trigger.hidden && !window.getSelection()?.toString().trim()) hideButton();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    hideButton();
    closePanel();
  }, true);
  const reposition = (event) => {
    if (ui && !ui.trigger.hidden && !fromUs(event)) placeButton();
  };
  window.addEventListener('scroll', reposition, { capture: true, passive: true });
  window.addEventListener('resize', reposition);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'summarize') return;
    const text = window.getSelection()?.toString().trim() || message.text?.trim();
    if (text) summarize(text);
    sendResponse(true);
  });
})();
