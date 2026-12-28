// Types a waiting prompt into the chat box. It never submits and never reads replies.
(() => {
  const SELECTORS = ['#prompt-textarea', 'div[contenteditable="true"]'];
  // ChatGPT shows a throwaway textarea while it loads, and text typed there is lost.
  if (location.hostname !== 'chatgpt.com') SELECTORS.push('textarea');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const squash = (s) => s.replace(/\s+/g, '');

  function findComposer() {
    for (const selector of SELECTORS) {
      for (const node of document.querySelectorAll(selector)) {
        if (node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden') return node;
      }
    }
    return null;
  }

  const read = (box) => (box instanceof HTMLTextAreaElement ? box.value : box.innerText);

  function write(box, text) {
    box.focus();
    if (box instanceof HTMLTextAreaElement) {
      const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      set.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      document.execCommand('insertText', false, text);
    }
  }

  function landed(box, prompt) {
    const have = squash(read(box));
    const want = squash(prompt);
    return have.includes(want.slice(0, 100)) && have.includes(want.slice(-100));
  }

  function createBanner(prompt) {
    const host = document.createElement('div');
    host.id = 'hs-fill-help';
    host.style.cssText = 'all: initial; position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      div { display: flex; gap: 10px; align-items: center; width: max-content; max-width: calc(100vw - 24px);
        padding: 10px 12px; border: 1px solid #E4E0D4; border-radius: 10px; background: #FFFEFA; color: #1C1B1A;
        box-shadow: 0 8px 28px rgba(0,0,0,.2); font: 14px/1.4 system-ui, sans-serif; }
      button { font: 600 13px system-ui, sans-serif; padding: 7px 10px; border-radius: 10px; cursor: pointer;
        border: 1px solid #1C1B1A; background: #FFE34D; color: #1C1B1A; white-space: nowrap; }
      button + button { background: #FFFEFA; border-color: #E4E0D4; }
      @media (prefers-color-scheme: dark) {
        div, button + button { background: #1E1D1B; color: #F3EFE4; border-color: #45423B; }
      }`;
    const box = document.createElement('div');
    box.setAttribute('role', 'status');
    const label = document.createElement('span');
    label.textContent = 'The prompt is not in the chat box yet. You can copy it and paste it yourself.';
    const copy = document.createElement('button');
    copy.textContent = 'Copy prompt';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(prompt);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Copy failed';
      }
    });
    const dismiss = document.createElement('button');
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => host.remove());
    box.append(label, copy, dismiss);
    root.append(style, box);
    return host;
  }

  function fill({ prompt, expires }) {
    const banner = createBanner(prompt);
    let shown = false;
    let busy = false;
    let finished = false;
    let attempts = 0;

    const showBanner = () => {
      if (shown || finished) return;
      shown = true;
      document.documentElement.append(banner);
    };
    const stop = () => {
      finished = true;
      observer.disconnect();
      clearInterval(timer);
      clearTimeout(help);
    };
    const succeed = () => {
      stop();
      banner.remove();
      chrome.runtime.sendMessage({ type: 'pending-done' }).catch(() => {});
    };

    // Once the user acts after our text is in, an empty box may mean they sent it.
    let touched = false;
    const onTouch = (event) => { if (event.isTrusted) touched = true; };
    const TOUCH_EVENTS = ['keydown', 'pointerdown', 'paste'];
    const watch = (on) => {
      for (const type of TOUCH_EVENTS) window[on ? 'addEventListener' : 'removeEventListener'](type, onTouch, true);
    };

    // Sites can reset the box while they are still loading. Put the text back if so.
    async function guard() {
      for (let i = 0; i < 16 && !touched; i += 1) {
        await sleep(500);
        const box = findComposer();
        if (!touched && box && !read(box).trim()) write(box, prompt);
      }
      watch(false);
    }

    async function attempt() {
      if (busy || finished) return;
      if (Date.now() > expires) return stop();
      const box = findComposer();
      if (!box) return;
      if (read(box).trim()) {
        // Someone else's draft: leave it alone.
        if (landed(box, prompt)) succeed();
        else showBanner();
        return;
      }
      if (attempts >= 3) return showBanner();
      busy = true;
      attempts += 1;
      touched = false;
      watch(true);
      write(box, prompt);
      // Give the editor a moment to re-render before checking.
      await sleep(50);
      const now = findComposer();
      busy = false;
      if (touched || (now && landed(now, prompt))) {
        succeed();
        guard();
      } else {
        showBanner();
      }
    }

    const observer = new MutationObserver(attempt);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    const timer = setInterval(attempt, 1000);
    const help = setTimeout(showBanner, 20000);
    attempt();
  }

  (async () => {
    // The popup can load before the background has saved its prompt.
    for (let i = 0; i <= 5; i += 1) {
      if (i) await sleep(300);
      const entry = await chrome.runtime.sendMessage({ type: 'get-pending' });
      if (entry) return fill(entry);
    }
  })().catch(() => {});
})();
