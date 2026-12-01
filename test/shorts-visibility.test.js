/** Exercises the Shorts content script with Chrome storage changes. */
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { installChromeMock } from './helpers/chrome-mock.js';
import { parseHtml } from './helpers/fake-dom.js';

const script = new Script(readFileSync(new URL('../src/content/shorts-visibility.js', import.meta.url), 'utf8'));
const hide = { youtube: { hideHomeShorts: true } };
const show = { youtube: { hideHomeShorts: false } };
const hidden = (doc) => doc.documentElement.hasAttribute('data-ytc-hide-shorts');

export default async function run(t) {
  const mock = installChromeMock({ settings: hide });
  try {
    const { chrome } = globalThis;
    const document = parseHtml('<html></html>');
    script.runInNewContext({ document, chrome });
    await Promise.resolve();
    t.check('restores the saved hide preference when the page opens', hidden(document));

    await chrome.storage.session.set({ settings: show });
    t.check('a session storage change keeps Shorts hidden', hidden(document));
    await chrome.storage.local.set({ settings: show });
    t.check('turning off the switch shows Shorts', !hidden(document));
    await chrome.storage.local.set({ settings: hide });
    t.check('turning on the switch hides Shorts again', hidden(document));
    await chrome.storage.local.remove('settings');
    t.check('clearing settings shows Shorts', !hidden(document));

    const lateDocument = parseHtml('<html></html>');
    const initialRead = Promise.withResolvers();
    const delayedStorage = { ...chrome.storage, local: { get: () => initialRead.promise } };
    script.runInNewContext({ document: lateDocument, chrome: { storage: delayedStorage } });
    await chrome.storage.local.set({ settings: hide });
    initialRead.resolve({ settings: show });
    await initialRead.promise;
    t.check('a stale initial read cannot undo a newer setting', hidden(lateDocument));
  } finally {
    mock.restore();
  }
}
