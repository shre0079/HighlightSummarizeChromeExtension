// Same editor engine as ChatGPT's box: Enter sends, Shift+Enter makes a new line.
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from 'prosemirror-schema-basic';
import { keymap } from 'prosemirror-keymap';
import { baseKeymap } from 'prosemirror-commands';
window.sent = 0;
window.mountEditor = () => {
  document.querySelector('#ssr')?.remove();
  const v = new EditorView(document.body, { state: EditorState.create({ schema, plugins: [
    keymap({ Enter: (s, d) => { if (!s.doc.textContent) return true; window.sent++; d?.(s.tr.delete(0, s.doc.content.size)); return true; } }), keymap(baseKeymap)] }) });
  v.dom.id = 'prompt-textarea'; v.dom.style.cssText = 'min-height:80px;border:1px solid;white-space:pre-wrap';
  window.view = v;
};
