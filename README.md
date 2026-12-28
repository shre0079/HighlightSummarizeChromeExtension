# Highlight Summarizer

Highlight text on any page, click **Summarize**, and get a summary from your own ChatGPT or DeepSeek.

## Install

1. Unzip this folder somewhere you will keep it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `extension` folder.
4. Refresh any tabs that were already open.

## Use

- Highlight at least 20 characters and click the button that appears, or
- right-click the highlighted text and choose **Summarize selection**, or
- press `Alt+Shift+S`.

Click the toolbar icon to open settings.

## Two ways to connect

| | Your account (default) | API key |
|---|---|---|
| Needs | Being signed in to ChatGPT or DeepSeek | A key from platform.openai.com or platform.deepseek.com |
| What happens | The text goes into your open chat tab (or a new tab); you press Enter | The summary appears in a panel on the page |
| Cost | Your normal plan | Billed per use, separately from ChatGPT Plus |

## Privacy

- Highlighted text goes only to the provider you choose, and only when you ask for a summary.
- API keys are stored in this browser (`chrome.storage.local`, not encrypted) and are not exposed to web pages. Set a spending limit on the key.
- There is no server and no tracking.

## Limits

- If the chat box already holds your own draft, it is left alone and a **Copy prompt** button appears.

- Text over 30,000 characters is cut, and the panel says so.
- It does not run on `chrome://` pages, the Chrome Web Store or Chrome's PDF viewer.
- Account mode types into the ChatGPT and DeepSeek websites. If they redesign the page and filling fails, a **Copy prompt** button appears instead.

## Tests

```
npm install
npx playwright install chromium
npm test
```

The browser tests load the real extension in Chromium with fake local AI servers. They need `openssl` and no API key.
