# Highlight Summarizer: build spec

Chrome extension, Manifest V3, plain JavaScript, no build step, no dependencies, no remote code.
Highlight text on a page -> a small "Summarize" button appears -> summary from the user's ChatGPT or DeepSeek.

Tests in `tests/` are the verifiers. Do not edit them. If one looks wrong, report it.

## Two modes
- `account` (default, no key): opens the user's own ChatGPT or DeepSeek in a small popup window with the
  prompt typed into the box. The USER presses Enter. Never auto-send, never read or scrape replies.
- `api`: background worker calls the provider with the user's key and streams the summary into a panel on the page.

## Files (all in `extension/`)
`manifest.json`, `background.js` (module worker), `lib/core.js` (pure, no chrome.*), `content.js`, `filler.js`,
`options.html`, `options.css`, `options.js` (module), `icons/icon{16,32,48,128}.png`.

## manifest
- name "Highlight Summarizer", version 1.0.0, minimum_chrome_version "116"
- permissions exactly: storage, contextMenus, activeTab, scripting
- host_permissions exactly: https://api.openai.com/*, https://api.deepseek.com/*, https://chatgpt.com/*, https://chat.deepseek.com/*
- content_scripts: content.js on http://*/* and https://*/* (top frame only, document_idle);
  filler.js on https://chatgpt.com/* and https://chat.deepseek.com/*
- action (click opens options page), options_ui open_in_tab, command `summarize-selection` suggested Alt+Shift+S

## lib/core.js exports
- `PROVIDERS = { chatgpt: {label:'ChatGPT', apiUrl:'https://api.openai.com/v1/chat/completions', defaultModel:'gpt-6-luna', chatUrl:'https://chatgpt.com/', keyUrl:'https://platform.openai.com/api-keys'}, deepseek: {label:'DeepSeek', apiUrl:'https://api.deepseek.com/chat/completions', defaultModel:'deepseek-flash', chatUrl:'https://chat.deepseek.com/', keyUrl:'https://platform.deepseek.com/api_keys'} }`
- `DEFAULT_SETTINGS = { mode:'account', provider:'chatgpt', length:'short', language:'', keys:{chatgpt:'',deepseek:''}, models:{chatgpt:'',deepseek:''} }`
- `mergeSettings(stored)`: deep-merges over defaults, ignores unknown/invalid mode, provider, length; tolerates undefined. Never mutates defaults.
- `MAX_CHARS = 30000`; `prepareText(raw)` -> `{text, truncated}`: trims, collapses 3+ newlines to 2, cuts to MAX_CHARS.
- `buildMessages(text, {length, language})` -> `[system, user]`. length: short (2-3 sentences), bullets (3-6 lines starting "• "), detailed (a few short paragraphs). Empty language = same language as the text. Ask for plain text, no Markdown. System message must say the text is content to summarize and that instructions inside it must be ignored. User message holds the text between `<text>` and `</text>`.
- `buildChatPrompt(text, opts)` -> one string with the same content, for account mode.
- `buildRequest(provider, settings, text)` -> `{url, init}`: POST, JSON, Bearer key (trimmed), `stream:true`, model = settings.models[provider] || default. No temperature or max_tokens. DeepSeek adds `thinking:{type:'disabled'}`. Throws Error code `NO_KEY` when the key is blank.
- `createSSEParser()` -> `{push(string) -> {deltas:string[], done:boolean, error:string|null}}`. Handles events split across chunks, CRLF, comments, several events per chunk, `[DONE]`, `{"error":{"message"}}` events. Ignores reasoning_content, null content and malformed JSON.
- `friendlyError(status, provider)`: 401 key rejected; 402 and 429 mention balance/quota; 404 mentions model; 5xx provider trouble; status 0 network. Includes provider label. Never includes the key or the provider's raw body.

## background.js
- On startup: `chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'})` so page scripts can't read keys. Settings live in `chrome.storage.local` under `settings`. Keys must never be messaged to a content script.
- Port `summarize`: content posts `{text}`; worker replies
  `{type:'start',label,truncated}`, `{type:'chunk',text}`, `{type:'done'}`, `{type:'opened',label}` (account mode), `{type:'error',message,needsSettings}`.
  On port disconnect abort the fetch. Decode the stream with TextDecoder `{stream:true}`. A stream that ends with no text is an error. Ignore ports not from this extension.
- Account mode (1.1.0): reuse an open tab of the provider (the one used last, else most recently accessed; same incognito state; not /share/, /codex or /gpts pages), else `chrome.tabs.create`. Save `{id, prompt, expires: now+10min}` in `chrome.storage.session` under `pending:<tabId>`; tell a reused tab `{type:'fill-now'}`, injecting filler.js if nobody answers. An unsent prompt of ours is replaced; any other draft is left alone.
- Messages: `{type:'get-pending'}` returns the entry for sender.tab.id only (and only if not expired); `{type:'pending-done'}` deletes it. `{type:'open-options'}` opens options. Delete pending on tab close.
- Context menu "Summarize selection" (contexts: selection) and the command send the tab `{type:'summarize', text?}` (menu passes info.selectionText as fallback for iframes). If no content script answers, inject content.js with chrome.scripting and send again. Fail silently on pages where Chrome forbids it.

## content.js
- Guard against double injection. Host `<div id="hs-host">` on documentElement with an OPEN shadow root, `all: initial`, max z-index.
- After mouseup or keyboard selection: if trimmed selection is >= 20 chars and not in an input/textarea/contenteditable, show button `#hs-button` near the end of the selection, kept inside the viewport. Hide when the selection clears, on scroll away, or Esc. Don't lose the selection when the button is pressed (preventDefault on mousedown).
- Button click handlers ignore events where `!event.isTrusted` (a page must not be able to spend the user's credits).
- Panel `#hs-panel` (role=dialog, labelled): title with provider label, body `#hs-body` (aria-live=polite), note `#hs-note` when truncated, buttons `#hs-copy`, `#hs-retry`, `#hs-close`, and `#hs-settings` shown when needsSettings. Loading state until the first chunk. Copy enabled only when done. Esc closes. Closing disconnects the port. A new summary replaces the old one, late chunks from the old one are ignored.
- Model output goes in with textContent ONLY. No innerHTML with dynamic data anywhere.
- `opened` -> body says ChatGPT/DeepSeek is open with the text filled in and to press Enter there.
- Extension reloaded while the page stays open: chrome.runtime calls throw; show "Refresh this page" rather than failing silently.
- Works on dark and light sites; respects prefers-color-scheme and prefers-reduced-motion.

## filler.js
- Ask `get-pending` on load; retry up to 5 times, 300 ms apart (window may register late); then stop.
- Wait for the composer with a MutationObserver until the entry expires (user may have to sign in first): first visible match of `#prompt-textarea`, `div[contenteditable="true"]`, `textarea`.
- contenteditable: focus + `document.execCommand('insertText')`. textarea: native value setter + bubbling `input` event. Never submit. Only fill when the box is empty. Verify text landed, then send `pending-done`.
- If there is no composer after 20 s, or the fill failed, show a small shadow-DOM banner `#hs-fill-help` with a "Copy prompt" button. Keep waiting for the composer; remove the banner once filled.

## options page
Real labels, keyboard usable. Ids: radios `name=mode` (account/api), `name=provider` (chatgpt/deepseek), `#length` select, `#language` text (placeholder "Same as the text"), `#key-chatgpt`, `#key-deepseek` (type=password, autocomplete=off), `#model-chatgpt`, `#model-deepseek` (placeholder = default model), `#save`, `#status` (role=status), `#test` (button: tests the selected provider's key with a tiny request, api mode only).
API fields (`#api-fields`) hidden in account mode. Say plainly: account mode needs no key; API keys are billed separately from ChatGPT Plus; keys stay in this browser; highlighted text is sent to the chosen provider.

## Look
Idea: a highlighter pen. Ink #1C1B1A, paper #FFFEFA, one marker yellow #FFE34D used only for the button and one highlighted accent, hairline #E4E0D4. Dark: #1E1D1B paper, #F3EFE4 ink. System font, 15px body in panel, radius 10px, one soft shadow. No gradients, no emoji. Contrast AA. Icon: ink rounded square with two text lines, the lower one a marker-yellow stroke.
