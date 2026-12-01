/**
 * Runs the real popup (popup.html + popup.js) against a fake DOM and a
 * scripted worker, then drives it the way a person would: clicks, keys,
 * storage writes. Each check reads what the popup drew or sent, never its
 * source. Runs in its own process: importing popup.js starts timers and
 * holds module state that would leak into the rest of the suite.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { installChromeMock } from './helpers/chrome-mock.js';
import { parseHtml, keyEvent, FakeEvent } from './helpers/fake-dom.js';
import { DEFAULT_SETTINGS } from '../src/lib/settings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checks = [];
const errors = [];

function check(label, ok, detail = '') {
  checks.push({ label, ok: !!ok, detail: detail ? String(detail) : '' });
}

process.on('unhandledRejection', (err) => {
  errors.push(err && err.stack ? err.stack : String(err));
});

const NOW = Date.now();
const HOUR = 3_600_000;

function channel(id, title, extra = {}) {
  return { id, title, handle: '@' + title.toLowerCase(), addedAt: NOW - 30 * 24 * HOUR, lastVideoAt: NOW - HOUR, ...extra };
}

function video(v, c, ageHours, extra = {}) {
  return { v, c, t: `Video ${v}`, at: NOW - ageHours * HOUR, ...extra };
}

const state = {
  settings: structuredClone(DEFAULT_SETTINGS),
  channels: [
    channel('UCaaaaaaaaaaaaaaaaaaaaaa', 'Alpha', { favorite: true, groups: ['Music'] }),
    channel('UCbbbbbbbbbbbbbbbbbbbbbb', 'Bravo'),
    channel('UCcccccccccccccccccccccc', 'Charlie', { lastError: { message: 'Feed failed (500)', at: NOW } }),
  ],
  feed: [
    video('aaaaaaaaaa1', 'UCaaaaaaaaaaaaaaaaaaaaaa', 1),
    video('bbbbbbbbbb1', 'UCbbbbbbbbbbbbbbbbbbbbbb', 5),
    video('aaaaaaaaaa2', 'UCaaaaaaaaaaaaaaaaaaaaaa', 30),
    video('bbbbbbbbbb2', 'UCbbbbbbbbbbbbbbbbbbbbbb', 50, { k: 'live' }),
    video('bbbbbbbbbb3', 'UCbbbbbbbbbbbbbbbbbbbbbb', 60, { k: 'premiere', st: NOW + 2 * HOUR }),
  ],
  queue: [],
  pollState: { lastSeenAt: NOW },
  previousLastSeenAt: NOW - 3 * HOUR,
};
state.settings.ui = { ...state.settings.ui, locale: 'en', theme: 'system' };

// What the stylesheet would compute; the language setting is separate.
const layout = { direction: 'ltr' };

const sent = [];
// Tests swap in a reply for one message type; everything else gets the stored state.
const replies = {};

function snapshot() {
  return {
    ok: true,
    settings: structuredClone(state.settings),
    channels: structuredClone(state.channels),
    feed: structuredClone(state.feed),
    queue: structuredClone(state.queue),
    queueOpen: false,
    whatsNewSeen: '9.9',
    pollState: structuredClone(state.pollState),
  };
}

async function workerReply(msg) {
  sent.push(structuredClone(msg));
  if (replies[msg.type]) return replies[msg.type](msg);
  switch (msg.type) {
    case 'popupOpened':
      return { ...snapshot(), previousLastSeenAt: state.previousLastSeenAt };
    case 'getState':
      return snapshot();
    case 'audioMode.shortcut':
      return { ok: true, shortcut: '' };
    default:
      return { ok: true, state: snapshot() };
  }
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// Lets the popup's awaits settle after an action.
async function settle(ms = 30) {
  await delay(ms);
}

async function waitFor(fn, ms = 2000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return true;
    await delay(15);
  }
  return false;
}

function sentOf(type) {
  return sent.filter((m) => m.type === type);
}

async function main() {
  const html = fs.readFileSync(path.join(ROOT, 'src/popup/popup.html'), 'utf8');
  const document = parseHtml(html);
  const win = document.defaultView;
  let closes = 0;
  Object.assign(win, {
    close() { closes += 1; },
    getSelection() { return { removeAllRanges() {}, addRange() {} }; },
    innerHeight: 600,
    setTimeout: (...a) => setTimeout(...a),
    clearTimeout: (id) => clearTimeout(id),
  });
  const observers = [];
  globalThis.document = document;
  globalThis.window = win;
  globalThis.HTMLElement = document.body.constructor;
  globalThis.IntersectionObserver = class {
    constructor(fn) { this.fn = fn; this.targets = []; observers.push(this); }
    observe(el) { this.targets.push(el); }
    unobserve() {}
    disconnect() { this.targets = []; }
  };
  globalThis.getComputedStyle = () => ({ direction: layout.direction, fontSize: '14px' });
  globalThis.CSS = { escape: (v) => String(v) };
  globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const copied = [];
  const blobs = [];
  URL.createObjectURL = (blob) => { blobs.push(blob); return `blob:test/${blobs.length}`; };
  URL.revokeObjectURL = () => {};
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      language: 'en-US',
      userAgent: 'node-test',
      clipboard: { async writeText(text) { copied.push(text); } },
    },
  });

  vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'src/content/core.js'), 'utf8'), {
    filename: 'src/content/core.js',
  });

  const mock = installChromeMock();
  globalThis.chrome.runtime.sendMessage = workerReply;
  globalThis.fetch = async (url) => {
    const rel = String(url).replace(/^chrome-extension:\/\/youtube-companion\//, '');
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    return { ok: true, async json() { return JSON.parse(text); } };
  };

  const $ = (id) => document.getElementById(id);

  await import('../src/popup/popup.js');

  const opened = await waitFor(() => $('feeds') && !$('feeds').hidden && $('feed-list')?.children.length > 0);
  check('the popup opens on Feeds with rows drawn', opened, errors.join('\n') || `feeds hidden=${$('feeds')?.hidden}`);
  if (!opened) return;

  await scenarios({ document, $, mock, win, observers, copied, blobs, closes: () => closes });
}

const A = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const B = 'UCbbbbbbbbbbbbbbbbbbbbbb';
const C = 'UCcccccccccccccccccccccc';

function press(target, key, init = {}) {
  target.dispatchEvent(keyEvent(key, init));
}

function rowKeys(list) {
  return list.children.map((row) => row.dataset.rowKey);
}

async function scenarios(ctx) {
  const { $, document, mock } = ctx;
  const active = () => document.activeElement;

  // Feeds
  const feedList = $('feed-list');
  check('Feeds draws one row per stored video, newest first', rowKeys(feedList).join() === 'aaaaaaaaaa1,bbbbbbbbbb1,aaaaaaaaaa2,bbbbbbbbbb2,bbbbbbbbbb3', rowKeys(feedList).join());
  const newTags = feedList.querySelectorAll('.feed-tag--new').map((el) => el.closest('[data-row-key]').dataset.rowKey);
  check(
    'New marks only videos after the previous open, as a word',
    newTags.join() === 'aaaaaaaaaa1' && feedList.querySelector('.feed-tag--new').textContent === 'New',
    newTags.join(),
  );
  check(
    'the New marker sits with the row buttons, not in the title',
    feedList.querySelector('.feed-tag--new').parentElement.className === 'feed-row__actions',
  );
  const liveRow = feedList.children.find((row) => row.dataset.rowKey === 'bbbbbbbbbb2');
  const premiereRow = feedList.children.find((row) => row.dataset.rowKey === 'bbbbbbbbbb3');
  check(
    'live and premiere rows have no queue button; a normal row does',
    !liveRow.querySelector('.feed-row__queue')
      && !premiereRow.querySelector('.feed-row__queue')
      && !!feedList.children[0].querySelector('.feed-row__queue'),
  );
  check(
    'thumbnails load lazily',
    feedList.querySelectorAll('img').every((img) => img.loading === 'lazy'),
  );

  const chips = $('feed-groups');
  check(
    'a group puts a chip row with All pressed',
    !chips.hidden
      && chips.children.map((b) => b.dataset.group).join('|') === '|Music'
      && chips.children[0].getAttribute('aria-pressed') === 'true'
      && chips.children.every((b) => b.tagName === 'BUTTON' && b.type === 'button'),
    chips.children.map((b) => `${b.dataset.group}:${b.getAttribute('aria-pressed')}`).join(),
  );
  sent.length = 0;
  replies.updateSettings = (msg) => {
    state.settings.feed = { ...state.settings.feed, ...msg.patch.feed };
    return snapshot();
  };
  chips.children[1].click();
  await settle();
  check(
    'a chip writes feed.group and the feed narrows to it',
    sentOf('updateSettings')[0]?.patch?.feed?.group === 'Music'
      && rowKeys(feedList).join() === 'aaaaaaaaaa1,aaaaaaaaaa2'
      && chips.children[1].getAttribute('aria-pressed') === 'true',
    JSON.stringify(sentOf('updateSettings')) + ' ' + rowKeys(feedList).join(),
  );
  chips.children[0].click();
  await settle();

  sent.length = 0;
  const favBox = $('feed-favorites-only');
  favBox.click();
  await settle();
  check(
    'Favourites only writes feed.favoritesOnly and narrows the feed',
    sentOf('updateSettings')[0]?.patch?.feed?.favoritesOnly === true
      && rowKeys(feedList).join() === 'aaaaaaaaaa1,aaaaaaaaaa2',
    JSON.stringify(sentOf('updateSettings')),
  );

  // The channel sheet lists the channel's videos whatever Feeds filters by.
  feedList.querySelector('.feed-row__channel').click();
  await settle();
  const sheet = $('channel-sheet');
  check(
    'a channel name in Feeds opens that channel\'s sheet',
    !sheet.hidden && $('channel-sheet-name').textContent === 'Alpha' && active() === $('channel-sheet-close'),
    $('channel-sheet-name').textContent,
  );
  press(active(), 'Escape');
  await settle();
  favBox.click();
  await settle();
  const bravoName = feedList.querySelectorAll('.feed-row__channel').find((el) => el.dataset.channelId === B);
  bravoName.click();
  await settle();
  check(
    'the sheet lists only that channel\'s videos',
    rowKeys($('channel-sheet-videos')).join() === 'bbbbbbbbbb1,bbbbbbbbbb2,bbbbbbbbbb3',
    rowKeys($('channel-sheet-videos')).join(),
  );

  sent.length = 0;
  let releaseSweep;
  replies.sweep = () => new Promise((resolve) => { releaseSweep = () => resolve({ ok: true }); });
  $('channel-sheet-refresh').click();
  await settle();
  check(
    'sheet refresh checks only that channel',
    sentOf('sweep').length === 1 && sentOf('sweep')[0].onlyId === B,
    JSON.stringify(sentOf('sweep')),
  );
  check(
    'while it runs the sheet shows the spinner instead of refresh',
    $('channel-sheet-refresh').hidden && !$('channel-sheet-spinner').hidden,
  );
  releaseSweep();
  delete replies.sweep;
  await settle();

  // Tab stays inside the open sheet.
  const inSheet = sheet.querySelector('.sheet__panel');
  const focusables = inSheet.querySelectorAll('button').filter((el) => !el.disabled && !el.closest('[hidden]'));
  focusables[focusables.length - 1].focus();
  const tabFwd = keyEvent('Tab');
  active().dispatchEvent(tabFwd);
  check('Tab past the last control wraps to the first in the sheet', tabFwd.defaultPrevented && active() === focusables[0], active().className);
  const tabBack = keyEvent('Tab', { shiftKey: true });
  active().dispatchEvent(tabBack);
  check('Shift+Tab from the first wraps to the last', tabBack.defaultPrevented && active() === focusables[focusables.length - 1]);

  press(active(), 'Escape');
  await settle();
  check(
    'Escape closes the sheet and focus returns to the channel name',
    sheet.hidden && active().className === 'feed-row__channel' && active().dataset.channelId === B,
    active().className,
  );

  // A storage write from a check redraws Feeds, and keyboard focus stays put.
  const bravoRowBtn = feedList.children.find((r) => r.dataset.rowKey === 'bbbbbbbbbb1').querySelector('.feed-row__open-alt');
  bravoRowBtn.focus();
  const added = video('cccccccccc1', C, 0.5);
  state.feed = [added, ...state.feed];
  await chrome.storage.local.set({ feed: structuredClone(state.feed) });
  await settle();
  check('a storage write of the feed redraws the open tab', rowKeys(feedList)[0] === 'cccccccccc1', rowKeys(feedList).join());
  check(
    'focus stays on the same button of the same row across the redraw',
    active() !== bravoRowBtn
      && active().className.includes('feed-row__open-alt')
      && active().closest('[data-row-key]')?.dataset.rowKey === 'bbbbbbbbbb1',
    active().className,
  );

  sent.length = 0;
  replies.sweep = () => ({ ok: true });
  await chrome.storage.local.set({ pollState: { ...state.pollState, running: true } });
  await settle();
  check(
    'a check the worker is running shows as sweeping: refresh hides, spinner shows',
    $('feed-refresh').hidden && !$('feed-refresh-spinner').hidden,
  );
  await chrome.storage.local.set({
    pollState: {
      ...state.pollState,
      running: true,
      lastPollAt: NOW - 2 * HOUR,
      progress: { done: 120, total: 480 },
    },
  });
  await settle();
  check(
    'a long check says how many channels are loaded',
    $('feed-last-poll').textContent === 'Loading videos: 120 of 480 channels'
      && !$('feed-last-poll').hidden
      && !$('feed-last-poll').hasAttribute('title'),
    $('feed-last-poll').textContent,
  );
  await chrome.storage.local.set({
    pollState: {
      ...state.pollState,
      running: false,
      lastPollAt: NOW - 2 * HOUR,
      progress: null,
    },
  });
  await settle();
  check(
    'when the check ends the last-check line comes back',
    $('feed-last-poll').textContent === 'Last check 2h ago' && $('feed-last-poll').hasAttribute('title'),
    $('feed-last-poll').textContent,
  );
  await chrome.storage.local.set({ pollState: { ...state.pollState, running: false } });
  await settle();
  check('refresh comes back when the check ends', !$('feed-refresh').hidden && $('feed-refresh-spinner').hidden);
  $('feed-refresh').click();
  await settle();
  check('Feeds refresh checks every channel', sentOf('sweep').length === 1 && !sentOf('sweep')[0].onlyId, JSON.stringify(sentOf('sweep')));
  delete replies.sweep;

  // Adding from Feeds
  const filter = $('feed-filter');
  sent.length = 0;
  filter.value = 'lofi music';
  filter.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  $('feed-add-form').requestSubmit();
  await settle();
  check('typing words and submitting only filters: nothing is added', sentOf('addChannel').length === 0);

  filter.value = '';
  filter.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  mock.activeTab = { id: 3, url: 'https://www.youtube.com/@delta' };
  replies.addChannel = () => ({ ok: true, channel: { id: 'UCdddddddddddddddddddddd', title: 'Delta' }, state: snapshot() });
  $('feed-add-form').requestSubmit();
  await settle();
  check(
    'an empty Add adds the focused tab\'s channel and names it',
    sentOf('addChannel')[0]?.input === 'https://www.youtube.com/@delta'
      && !$('feed-ok').hidden && $('feed-ok').textContent.includes('Delta'),
    JSON.stringify(sentOf('addChannel')) + ' ' + $('feed-ok').textContent,
  );

  sent.length = 0;
  mock.activeTab = { id: 3, url: 'https://example.com/' };
  $('feed-add-form').requestSubmit();
  await settle();
  check(
    'an empty Add on a non-YouTube tab says so and sends nothing',
    sentOf('addChannel').length === 0 && !$('feed-error').hidden && $('feed-error').textContent.length > 0,
  );
  sent.length = 0;
  mock.activeTab = { id: 3, url: 'https://www.youtube.com/@echo' };
  replies.addChannel = () => ({ ok: false, error: 'TypeError: something broke' });
  $('feed-add-form').requestSubmit();
  await settle();
  check(
    'a failure the popup has no sentence for reads as a plain one, not raw text',
    $('feed-error').textContent === 'Something went wrong. Try again.',
    $('feed-error').textContent,
  );
  delete replies.addChannel;

  // Watchlist
  $('tab-watchlist').click();
  await settle();
  const wl = $('watchlist-list');
  const rowOf = (id) => wl.children.find((r) => r.dataset.rowKey === id);
  check('the Watchlist draws one row per channel', wl.children.length === 3, rowKeys(wl).join());
  const favMark = rowOf(A).querySelector('.channel-row__fav');
  check(
    'a favourite row carries a named mark',
    !!favMark && favMark.getAttribute('role') === 'img' && favMark.getAttribute('aria-label') === 'Favourite',
    favMark?.getAttribute('aria-label'),
  );
  check('a failed channel reads Check failed', rowOf(C).querySelector('.channel-row__warn')?.textContent === 'Check failed', rowOf(C).querySelector('.channel-row__warn')?.textContent);

  const failingChip = $('watchlist-failing');
  check(
    'a failing channel puts an unpressed "1 failing" chip on the Watchlist',
    !$('watchlist-filters').hidden && failingChip.textContent === '1 failing' && failingChip.getAttribute('aria-pressed') === 'false',
    failingChip.textContent,
  );
  failingChip.click();
  await settle();
  check(
    'pressing it shows only the failing channel',
    rowKeys(wl).join() === C && failingChip.getAttribute('aria-pressed') === 'true' && $('watchlist-count').textContent === 'Showing 1 of 3',
    rowKeys(wl).join() + ' ' + $('watchlist-count').textContent,
  );
  failingChip.click();
  await settle();
  check('pressing it again shows the whole list', wl.children.length === 3 && $('watchlist-count').hidden);

  const toggle = rowOf(B).querySelector('.menu__toggle');
  const list = rowOf(B).querySelector('.menu__list');
  toggle.click();
  const items = list.querySelectorAll('[role="menuitem"]');
  check(
    '⋯ opens a menu and focuses its first item',
    !list.hidden && list.getAttribute('role') === 'menu' && toggle.getAttribute('aria-expanded') === 'true' && active() === items[0],
  );
  check(
    'the menu offers favourite, mute, Groups… and a danger Remove, in that order',
    items.length === 4
      && items[2].textContent === 'Groups…'
      && !items[2].className.includes('danger')
      && items[3].className.includes('menu__item--danger'),
    items.map((i) => i.textContent).join('|'),
  );
  press(active(), 'ArrowDown');
  const afterDown = active();
  press(active(), 'End');
  const afterEnd = active();
  press(active(), 'ArrowDown');
  const afterWrap = active();
  press(active(), 'ArrowUp');
  const afterUp = active();
  press(active(), 'Home');
  check(
    'arrows, Home and End move through the menu and wrap',
    afterDown === items[1] && afterEnd === items[3] && afterWrap === items[0] && afterUp === items[3] && active() === items[0],
  );
  press(active(), 'Escape');
  check('Escape closes the menu and focus returns to ⋯', list.hidden && active() === toggle && toggle.getAttribute('aria-expanded') === 'false');

  press(toggle, 'ArrowDown');
  check('ArrowDown on ⋯ opens the menu at its first item', !list.hidden && active() === items[0]);
  press(active(), 'Tab');
  check('Tab closes the menu', list.hidden);
  toggle.click();
  document.body.click();
  check('a click outside closes the menu', list.hidden);

  // Mute from the menu
  sent.length = 0;
  replies.setMuted = (msg) => {
    state.channels = state.channels.map((ch) => (ch.id === msg.id ? { ...ch, muted: msg.on } : ch));
    return { ok: true };
  };
  toggle.click();
  items[1].click();
  await settle();
  check(
    'Mute sends setMuted and the row then says Muted',
    sentOf('setMuted')[0]?.id === B && sentOf('setMuted')[0]?.on === true
      && rowOf(B).querySelector('.channel-row__meta').textContent.includes('Alerts muted'),
    rowOf(B).querySelector('.channel-row__meta').textContent,
  );
  delete replies.setMuted;

  // Groups… opens the groups sheet; a tick sends setChannelGroup.
  sent.length = 0;
  rowOf(B).querySelector('.menu__toggle').click();
  rowOf(B).querySelectorAll('[role="menuitem"]')[2].click();
  await settle();
  const gsheet = $('groups-sheet');
  const boxes = $('groups-sheet-list').querySelectorAll('input');
  check('Groups… opens the groups sheet for that channel', !gsheet.hidden && $('groups-sheet-channel').textContent === 'Bravo' && boxes.length === 1 && boxes[0].checked === false);
  replies.setChannelGroup = (msg) => {
    state.channels = state.channels.map((ch) => (ch.id === msg.id ? { ...ch, groups: msg.on ? ['Music'] : [] } : ch));
    return { ok: true };
  };
  boxes[0].click();
  await settle();
  check(
    'ticking a group sends setChannelGroup',
    sentOf('setChannelGroup').length === 1
      && sentOf('setChannelGroup')[0].id === B
      && sentOf('setChannelGroup')[0].name === 'Music'
      && sentOf('setChannelGroup')[0].on === true
      && $('groups-sheet-list').querySelector('input').checked === true,
    JSON.stringify(sentOf('setChannelGroup')),
  );
  delete replies.setChannelGroup;
  const [renameBtn, deleteBtn] = $('groups-sheet-list').querySelectorAll('.groups-row__btn');
  check(
    'each group row has Rename and Delete named for the group',
    renameBtn?.getAttribute('aria-label') === 'Rename Music' && deleteBtn?.getAttribute('aria-label') === 'Delete Music',
    `${renameBtn?.getAttribute('aria-label')} | ${deleteBtn?.getAttribute('aria-label')}`,
  );
  renameBtn.click();
  await settle();
  const renameRow = $('groups-sheet-list').querySelector('.groups-row--edit');
  const renameInput = renameRow?.querySelector('input');
  check(
    'Rename turns the row into an inline field with Save and Cancel',
    !!renameInput && renameRow.querySelectorAll('button').map((b) => b.textContent).join('|') === 'Save|Cancel',
    renameRow?.querySelectorAll('button').map((b) => b.textContent).join('|'),
  );
  press(renameInput, 'Escape');
  await settle();
  check('Escape cancels the rename and keeps the sheet open', !gsheet.hidden && !$('groups-sheet-list').querySelector('.groups-row--edit'));
  press(active(), 'Escape');
  await settle();
  check('a second Escape closes the groups sheet, back on ⋯', gsheet.hidden && active() === $(`channel-menu-btn-${B}`), active().id);

  // Remove, then Undo
  sent.length = 0;
  replies.removeChannel = (msg) => {
    state.channels = state.channels.filter((ch) => ch.id !== msg.id);
    return { ok: true };
  };
  rowOf(B).querySelector('.menu__toggle').click();
  rowOf(B).querySelectorAll('[role="menuitem"]')[3].click();
  await settle();
  check(
    'Remove sends removeChannel at once and focus lands on Undo',
    sentOf('removeChannel')[0]?.id === B && !rowOf(B) && !$('watchlist-undo').hidden && active() === $('watchlist-undo-btn'),
    active().id,
  );
  delete replies.removeChannel;

  // Retry from a failed channel's sheet
  sent.length = 0;
  replies.sweep = () => ({ ok: true });
  rowOf(C).querySelector('.channel-row__main').click();
  await settle();
  check('a failed channel\'s sheet says why', !$('channel-sheet-problem').hidden && $('channel-sheet-problem-text').textContent.length > 0);
  $('channel-sheet-retry').click();
  await settle();
  check('Retry checks only that channel', sentOf('sweep').length === 1 && sentOf('sweep')[0].onlyId === C, JSON.stringify(sentOf('sweep')));
  delete replies.sweep;
  $('channel-sheet-close').click();
  await settle();
  check('closing the sheet returns focus to the row that opened it', active() === rowOf(C).querySelector('.channel-row__main'));

  // A quiet channel has no feed rows. Its own recent list fills the sheet,
  // and See more pages older ones from the worker.
  const D = 'UCdddddddddddddddddddddd';
  state.channels.push(channel(D, 'Delta', {
    recent: [
      { v: 'dddddddddd1', t: 'Old one', at: NOW - 100 * HOUR, vw: 10 },
      { v: 'dddddddddd2', t: 'Old two', at: NOW - 80 * HOUR, vw: 20 },
      { v: 'dddddddddd3', t: 'Old three', at: NOW - 90 * HOUR, vw: 30 },
    ],
  }));
  await chrome.storage.local.set({ channels: structuredClone(state.channels) });
  await settle();
  sent.length = 0;
  replies['channel.more'] = (msg) => {
    if (!msg.token) {
      return {
        ok: true,
        rows: [
          { v: 'eeeeeeeeee1', title: 'Older', views: 1500, ago: '2 years ago' },
          { v: 'dddddddddd2', title: 'Already shown', views: 1, ago: 'skip' },
        ],
        token: 'page-2',
      };
    }
    return {
      ok: true,
      rows: [{ v: 'eeeeeeeeee2', title: 'Oldest', views: 3, ago: '3 years ago' }],
      token: '',
    };
  };
  rowOf(D).querySelector('.channel-row__main').click();
  await settle();
  const sheetList = $('channel-sheet-videos');
  check(
    'a channel with no feed rows shows its recent videos and no empty line',
    rowKeys(sheetList).join() === 'dddddddddd2,dddddddddd3,dddddddddd1'
      && $('channel-sheet-empty').hidden
      && !$('channel-sheet-more').hidden
      && $('channel-sheet-more').textContent === 'See more',
    rowKeys(sheetList).join(),
  );
  $('channel-sheet-more').click();
  await settle();
  check(
    'See more asks with an empty token, appends the new rows, and keeps focus',
    sentOf('channel.more').length === 1
      && sentOf('channel.more')[0].token === ''
      && sentOf('channel.more')[0].id === D
      && rowKeys(sheetList).join() === 'dddddddddd2,dddddddddd3,dddddddddd1,eeeeeeeeee1'
      && sheetList.querySelector('[data-row-key="eeeeeeeeee1"]').textContent.includes('2 years ago')
      && active() === $('channel-sheet-more'),
    `${rowKeys(sheetList).join()} focus=${active().id}`,
  );
  sent.length = 0;
  $('channel-sheet-more').click();
  await settle();
  check(
    'the next press sends the returned token and hides the button when it is empty',
    sentOf('channel.more').length === 1
      && sentOf('channel.more')[0].token === 'page-2'
      && rowKeys(sheetList).join() === 'dddddddddd2,dddddddddd3,dddddddddd1,eeeeeeeeee1,eeeeeeeeee2'
      && $('channel-sheet-more').hidden,
    rowKeys(sheetList).join(),
  );
  delete replies['channel.more'];
  $('channel-sheet-close').click();
  await settle();
  state.channels = state.channels.filter((ch) => ch.id !== D);
  await chrome.storage.local.set({ channels: structuredClone(state.channels) });
  await settle();

  // A stale premiere stays out of the sheet. A live row has no Up next.
  // See more keeps an Arabic view line when the count did not parse.
  const E = 'UCeeeeeeeeeeeeeeeeeeeeee';
  state.channels.push(channel(E, 'Echo', {
    recent: [
      { v: 'eeeeeeeeee1', t: 'Old premiere', at: NOW - 3 * HOUR, k: 'premiere', st: NOW - 2 * HOUR },
      { v: 'eeeeeeeeee2', t: 'Live now', at: NOW - HOUR, k: 'live', st: NOW - HOUR },
    ],
  }));
  await chrome.storage.local.set({ channels: structuredClone(state.channels) });
  await settle();
  replies['channel.more'] = () => ({
    ok: true,
    rows: [{ v: 'eeeeeeeeee3', title: 'Arabic views', views: 0, viewsText: 'x مشاهدة', ago: 'قبل سنة' }],
    token: '',
  });
  rowOf(E).querySelector('.channel-row__main').click();
  await settle();
  const echoList = $('channel-sheet-videos');
  check(
    'a premiere more than an hour past its start is left out of the sheet',
    rowKeys(echoList).join() === 'eeeeeeeeee2',
    rowKeys(echoList).join(),
  );
  check(
    'a live row in the sheet has no Up next button',
    !echoList.querySelector('[data-row-key="eeeeeeeeee2"]')?.querySelector('.feed-row__queue'),
  );
  $('channel-sheet-more').click();
  await settle();
  const arabicRow = echoList.querySelector('[data-row-key="eeeeeeeeee3"]');
  check(
    'See more shows the Arabic view words when the count is 0',
    arabicRow?.querySelector('.feed-row__views')?.textContent === 'x مشاهدة',
    arabicRow?.textContent,
  );
  delete replies['channel.more'];
  $('channel-sheet-close').click();
  await settle();
  state.channels = state.channels.filter((ch) => ch.id !== E);
  await chrome.storage.local.set({ channels: structuredClone(state.channels) });
  await settle();

  // Open on YouTube
  rowOf(A).querySelector('.channel-row__main').click();
  await settle();
  const ytBtn = $('channel-sheet-youtube');
  check(
    'the sheet\'s YouTube button is named for the channel',
    !ytBtn.hidden && ytBtn.getAttribute('aria-label') === 'Open Alpha on YouTube' && ytBtn.title === 'Open Alpha on YouTube',
    ytBtn.getAttribute('aria-label'),
  );
  mock.tabsCreated.length = 0;
  const closesBefore = ctx.closes();
  ytBtn.click();
  await settle();
  check(
    'it opens the channel page in a new focused tab and closes the popup',
    mock.tabsCreated.length === 1
      && mock.tabsCreated[0].url === `https://www.youtube.com/channel/${A}`
      && mock.tabsCreated[0].active === true
      && ctx.closes() === closesBefore + 1,
    JSON.stringify(mock.tabsCreated),
  );
  press(active(), 'Escape');
  await settle();

  // Clear watchlist offers Export first
  $('tab-settings').click();
  await settle();
  $('settings-clear').click();
  await settle();
  const clearRow = $('settings-clear-confirm');
  check('Clear asks inline and names the count', !clearRow.hidden && $('settings-clear-prompt').textContent.includes('2'), $('settings-clear-prompt').textContent);
  sent.length = 0;
  ctx.blobs.length = 0;
  $('settings-clear-export').click();
  await settle();
  const exported = ctx.blobs[0] ? JSON.parse(await ctx.blobs[0].text()) : null;
  check(
    'Export my list first downloads the list and leaves the confirm open',
    exported?.channels?.length === 2
      && !clearRow.hidden
      && sentOf('clearChannels').length === 0
      && $('settings-backup-status').textContent === 'Exported 2 channels.',
    $('settings-backup-status').textContent,
  );
  $('settings-clear-cancel').click();
  await settle();

  // Show more in Feeds puts keyboard focus on the first new row.
  $('tab-feeds').click();
  await settle();
  const savedFeed = state.feed;
  const bulkFeed = Array.from({ length: 60 }, (_, i) => video(`bulkvid${String(i).padStart(4, '0')}`, A, 100 + i));
  state.feed = [...savedFeed, ...bulkFeed];
  await chrome.storage.local.set({ feed: structuredClone(state.feed) });
  await settle();
  const feedMore = $('feed-more');
  check('a long feed draws 50 rows and offers more', $('feed-list').children.length === 50 && !feedMore.hidden, String($('feed-list').children.length));
  feedMore.focus();
  feedMore.click();
  await settle();
  const firstNew = $('feed-list').children[50];
  check(
    'Show more in Feeds moves focus to the first new row\'s open button',
    $('feed-list').children.length > 50 && active() === firstNew?.querySelector('.feed-row__open'),
    active().className || active().id,
  );
  state.feed = savedFeed;
  await chrome.storage.local.set({ feed: structuredClone(state.feed) });
  await settle();

  // A settings write that fails from Feeds says so in Feeds.
  const okUpdate = replies.updateSettings;
  replies.updateSettings = () => ({ ok: false, error: 'failed' });
  $('feed-groups').children[1].click();
  await settle();
  check(
    'a group chip that fails to save says so on Feeds',
    !$('feed-notice').hidden
      && $('feed-notice').textContent === 'Something went wrong. Try again.'
      && $('feed-notice').className.includes('banner--error'),
    `${$('feed-notice').hidden} ${$('feed-notice').textContent}`,
  );
  replies.updateSettings = okUpdate;
  $('tab-settings').click();
  await settle();
  check(
    'and the Settings tab does not carry it',
    !$('settings-backup-status').textContent.includes('Something went wrong'),
    $('settings-backup-status').textContent,
  );

  // A long Watchlist is drawn a page at a time.
  $('tab-watchlist').click();
  await settle();
  const many = Array.from({ length: 120 }, (_, i) => channel(`UC${String(i).padStart(22, '0')}`, `Bulk${i}`));
  const savedChannels = state.channels;
  state.channels = [...savedChannels, ...many];
  await chrome.storage.local.set({ channels: structuredClone(state.channels) });
  await settle();
  const moreBtn = $('watchlist-more');
  check('a long Watchlist draws 50 rows and offers more', wl.children.length === 50 && !moreBtn.hidden, `${wl.children.length} ${moreBtn.hidden}`);
  moreBtn.click();
  await settle();
  check('Show more adds the next 50', wl.children.length === 100, String(wl.children.length));
  const moreObserver = ctx.observers.find((o) => o.targets.includes(moreBtn));
  moreObserver.fn([{ isIntersecting: true, target: moreBtn }]);
  await settle();
  check('scrolling to the end draws the rest', wl.children.length === 122 && moreBtn.hidden, String(wl.children.length));
  const wlInput = $('watchlist-input');
  wlInput.value = 'bulk';
  wlInput.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  await settle();
  check('a new search starts again at one page', wl.children.length === 50, String(wl.children.length));
  wlInput.value = '';
  wlInput.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  state.channels = savedChannels;
  await chrome.storage.local.set({ channels: structuredClone(state.channels) });
  await settle();

  // Tabs move with the arrow keys.
  $('tab-watchlist').click();
  await settle();
  const tabWatch = $('tab-watchlist');
  tabWatch.focus();
  press(tabWatch, 'ArrowRight');
  await settle();
  check('ArrowRight on a tab opens the next one', !$('settings').hidden && active() === $('tab-settings'));
  press(active(), 'ArrowRight');
  await settle();
  check('the arrows wrap from the last tab to the first', !$('audio').hidden && active() === $('tab-audio'));
  layout.direction = 'rtl';
  press(active(), 'ArrowRight');
  await settle();
  check(
    'in a right-to-left layout ArrowRight goes back, whatever the language',
    !$('settings').hidden && active() === $('tab-settings'),
    active().id,
  );
  layout.direction = 'ltr';

  $('tab-settings').click();
  await settle();
  sent.length = 0;
  const keepUpdate = replies.updateSettings;
  replies.updateSettings = (msg) => {
    if (msg.patch?.ui) state.settings.ui = { ...state.settings.ui, ...msg.patch.ui };
    if (msg.patch?.feed) state.settings.feed = { ...state.settings.feed, ...msg.patch.feed };
    if (msg.patch?.youtube) state.settings.youtube = { ...state.settings.youtube, ...msg.patch.youtube };
    return snapshot();
  };
  const darkOpt = document.querySelector('#settings-appearance input[name="ui-theme"][value="dark"]');
  darkOpt.closest('label').click();
  await settle();
  check(
    'clicking a Theme option saves ui.theme',
    sentOf('updateSettings')[0]?.patch?.ui?.theme === 'dark'
      && darkOpt.checked
      && state.settings.ui.theme === 'dark',
    JSON.stringify(sentOf('updateSettings')[0]?.patch),
  );
  document.querySelector('#settings-appearance input[name="ui-theme"][value="system"]').closest('label').click();
  await settle();
  const shorts = document.querySelector('#settings-youtube [data-setting="youtube.hideHomeShorts"]');
  check('the YouTube group shows Shorts by default', shorts?.checked === false);
  for (const hide of [true, false]) {
    shorts?.closest('label').click();
    await settle();
    check(`the Shorts switch saves ${hide ? 'Hide' : 'Show'}`,
      shorts?.checked === hide && state.settings.youtube.hideHomeShorts === hide);
  }
  replies.updateSettings = keepUpdate;

  mock.tabsCreated.length = 0;
  $('settings-feedback').click();
  await settle();
  const feedbackUrl = mock.tabsCreated[0]?.url || '';
  let feedbackKeys = [];
  try {
    feedbackKeys = [...new URL(feedbackUrl).searchParams.keys()];
  } catch {
    feedbackKeys = [];
  }
  check(
    'Send feedback opens the feedback page with only lang and v',
    feedbackUrl.startsWith('https://ashahinl.github.io/Youtube-Companion/feedback.html')
      && feedbackKeys.length === 2
      && feedbackKeys.includes('lang')
      && feedbackKeys.includes('v')
      && new URL(feedbackUrl).searchParams.get('lang') === 'en'
      && new URL(feedbackUrl).searchParams.get('v') === '9.9.9',
    feedbackUrl,
  );

  $('settings-support-open').click();
  await settle();
  check('Support opens the support sheet', !$('support-sheet').hidden);
  $('support-sheet-close').click();
  await settle();

  await reorderQueue(ctx);
  await playingRowHidden(ctx);
  await reportsQueuePlayer(ctx);
}

function pointer(target, type, clientY) {
  target.dispatchEvent(new FakeEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    button: 0,
    clientX: 12,
    clientY,
  }));
}

function stackQueueRows(list, pitch, height) {
  [...list.children].forEach((row, i) => {
    row._bounds = { top: i * pitch, left: 0, width: 352, height };
  });
}

function rowTranslate(row) {
  const raw = row.style.getPropertyValue('transform');
  const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(raw || '');
  return match ? Number(match[1]) : null;
}

async function reorderQueue(ctx) {
  const { $, document, mock } = ctx;
  const active = () => document.activeElement;

  $('tab-feeds').click();
  await settle();
  state.queue = [];
  replies['queue.add'] = (msg) => {
    const entry = msg.item;
    if (entry && !state.queue.some((row) => row.v === entry.v)) state.queue.push(structuredClone(entry));
    return { ok: true, queue: structuredClone(state.queue) };
  };
  replies['queue.move'] = (msg) => {
    const list = state.queue.slice();
    const from = list.findIndex((row) => row.v === msg.v);
    if (from >= 0 && Number.isInteger(msg.to) && msg.to !== from) {
      const [row] = list.splice(from, 1);
      list.splice(Math.max(0, Math.min(msg.to, list.length)), 0, row);
      state.queue = list;
    }
    return { ok: true, queue: structuredClone(state.queue) };
  };
  replies['queue.remove'] = (msg) => {
    state.queue = state.queue.filter((row) => row.v !== msg.v);
    return { ok: true, queue: structuredClone(state.queue) };
  };

  const addButtons = [...$('feed-list').querySelectorAll('.feed-row__queue')].slice(0, 3);
  check('three feed rows can be queued', addButtons.length === 3, String(addButtons.length));
  for (const btn of addButtons) {
    btn.click();
    await settle();
  }
  const [v1, v2, v3] = state.queue.map((row) => row.v);
  const title = state.queue[0].t;

  $('tab-audio').click();
  await settle();
  $('queue-toggle').click();
  await settle();

  const qList = $('queue-list');
  const qOrder = () => [...qList.children].map((row) => row.dataset.queueV);
  const qHandles = () => [...qList.querySelectorAll('.queue-row__handle')];
  const joined = (ids) => ids.join();

  check(
    'Up next draws the queued videos with a handle before the thumbnail',
    qOrder().join() === joined([v1, v2, v3])
      && qHandles().length === 3
      && qList.children[0].querySelector('.queue-row__thumb')
      && [...qList.children[0].children].indexOf(qHandles()[0])
        < [...qList.children[0].children].indexOf(qList.children[0].querySelector('.queue-row__thumb')),
    qOrder().join(),
  );
  check(
    'the handle is named for its video',
    qHandles()[0].getAttribute('aria-label') === `Move ${title} — use the arrow keys`
      && qHandles()[0].title === `Move ${title} — use the arrow keys`
      && qHandles()[0].querySelectorAll('circle').length === 6,
    qHandles()[0].getAttribute('aria-label'),
  );

  qHandles()[0].focus();
  press(active(), 'ArrowDown');
  await settle();
  check(
    'ArrowDown moves that video down one and keeps focus on its handle',
    sentOf('queue.move').at(-1)?.v === v1
      && sentOf('queue.move').at(-1)?.to === 1
      && qOrder().join() === joined([v2, v1, v3])
      && active() === qHandles()[1]
      && active().dataset.queueV === v1,
    `${qOrder().join()} focus=${active().className} ${active().dataset.queueV}`,
  );

  press(active(), 'ArrowUp');
  await settle();
  check(
    'ArrowUp moves that video back up and keeps focus on its handle',
    sentOf('queue.move').at(-1)?.v === v1
      && sentOf('queue.move').at(-1)?.to === 0
      && qOrder().join() === joined([v1, v2, v3])
      && active() === qHandles()[0]
      && active().dataset.queueV === v1,
    `${qOrder().join()} focus=${active().dataset.queueV}`,
  );

  qHandles()[2].focus();
  press(active(), 'Home');
  await settle();
  check(
    'Home moves that video to the top and keeps focus on its handle',
    sentOf('queue.move').at(-1)?.v === v3
      && sentOf('queue.move').at(-1)?.to === 0
      && qOrder().join() === joined([v3, v1, v2])
      && active() === qHandles()[0]
      && active().dataset.queueV === v3,
    `${qOrder().join()} focus=${active().dataset.queueV}`,
  );

  press(active(), 'End');
  await settle();
  check(
    'End moves that video to the bottom and keeps focus on its handle',
    sentOf('queue.move').at(-1)?.v === v3
      && sentOf('queue.move').at(-1)?.to === 2
      && qOrder().join() === joined([v1, v2, v3])
      && active() === qHandles()[2]
      && active().dataset.queueV === v3,
    `${qOrder().join()} focus=${active().dataset.queueV}`,
  );

  const savedQueue = state.queue.map((row) => structuredClone(row));
  const moveReply = replies['queue.move'];
  replies['queue.move'] = () => ({
    ok: false,
    error: 'invalid',
    queue: [structuredClone(savedQueue[1]), structuredClone(savedQueue[0])],
  });
  qHandles()[0].focus();
  press(active(), 'ArrowDown');
  await settle();
  check(
    'a refused move shows the queue the worker sent back',
    qOrder().join() === joined([v2, v1]),
    qOrder().join(),
  );
  replies['queue.move'] = () => ({ ok: true, queue: structuredClone(savedQueue) });
  qHandles()[0].focus();
  press(active(), 'ArrowDown');
  await settle();
  replies['queue.move'] = moveReply;
  check(
    'the worker queue replaces a refused list',
    qOrder().join() === joined([v1, v2, v3]),
    qOrder().join(),
  );

  const moreButtons = [...$('feed-list').querySelectorAll('.feed-row__queue')];
  check('a fourth video can be queued', moreButtons.length >= 4, String(moreButtons.length));
  moreButtons[3].click();
  await settle();
  const v4 = state.queue[3]?.v;
  check(
    'the fourth video is at the end of Up next',
    qOrder().join() === joined([v1, v2, v3, v4]),
    qOrder().join(),
  );

  // 8px between the recorded boxes, so a shift of "height" would be wrong.
  const rowHeight = 40;
  const rowPitch = 48;
  const shift = rowHeight + (rowPitch - rowHeight);
  const noShift = () => [...qList.children].every((row) => rowTranslate(row) == null);

  stackQueueRows(qList, rowPitch, rowHeight);
  const stillHandle = qHandles()[0];
  const orderBeforeNudge = qOrder().join();
  const movesBeforeNudge = sentOf('queue.move').length;
  pointer(stillHandle, 'pointerdown', 16);
  pointer(stillHandle, 'pointermove', 19);
  pointer(stillHandle, 'pointerup', 19);
  await settle(250);
  check(
    'a move under 4px sends nothing and changes nothing',
    sentOf('queue.move').length === movesBeforeNudge
      && qOrder().join() === orderBeforeNudge
      && !qList.querySelector('.queue-row--dragging')
      && noShift(),
    qOrder().join(),
  );

  stackQueueRows(qList, rowPitch, rowHeight);
  const dragHandle = qHandles()[0];
  const orderBeforeDrag = qOrder().join();
  const movesBeforeDrag = sentOf('queue.move').length;
  const downStart = 16;
  const downDelta = rowPitch * 2;
  pointer(dragHandle, 'pointerdown', downStart);
  pointer(dragHandle, 'pointermove', downStart + downDelta);
  check(
    'dragging past the next two rows slides them and leaves the list order',
    qOrder().join() === orderBeforeDrag
      && qList.querySelector('.queue-row--dragging')?.dataset.queueV === v1
      && rowTranslate(qList.children[0]) === downDelta
      && rowTranslate(qList.children[1]) === -shift
      && rowTranslate(qList.children[2]) === -shift
      && rowTranslate(qList.children[3]) == null,
    qList.children.map((row) => rowTranslate(row)).join(),
  );
  pointer(dragHandle, 'pointerup', downStart + downDelta);
  await settle(250);
  check(
    'releasing the drag sends one queue.move and clears the transforms',
    sentOf('queue.move').length === movesBeforeDrag + 1
      && sentOf('queue.move').at(-1)?.v === v1
      && sentOf('queue.move').at(-1)?.to === 2
      && qOrder().join() === joined([v2, v3, v1, v4])
      && noShift(),
    `${qOrder().join()} ${JSON.stringify(sentOf('queue.move').at(-1))}`,
  );

  stackQueueRows(qList, rowPitch, rowHeight);
  const cancelHandle = qHandles()[0];
  const orderBeforeCancel = qOrder().join();
  const movesBeforeCancel = sentOf('queue.move').length;
  pointer(cancelHandle, 'pointerdown', downStart);
  pointer(cancelHandle, 'pointermove', downStart + downDelta);
  document.dispatchEvent(keyEvent('Escape'));
  pointer(cancelHandle, 'pointerup', downStart + downDelta);
  await settle(250);
  check(
    'Escape mid-drag sends nothing and clears the transforms',
    sentOf('queue.move').length === movesBeforeCancel
      && qOrder().join() === orderBeforeCancel
      && !qList.querySelector('.queue-row--dragging')
      && noShift(),
    qOrder().join(),
  );

  stackQueueRows(qList, rowPitch, rowHeight);
  const upHandle = qHandles()[2];
  const upId = upHandle.dataset.queueV;
  const orderBeforeUp = qOrder().join();
  const movesBeforeUp = sentOf('queue.move').length;
  const upStart = rowPitch * 2 + 10;
  const upDelta = -(rowPitch * 2);
  pointer(upHandle, 'pointerdown', upStart);
  pointer(upHandle, 'pointermove', upStart + upDelta);
  check(
    'dragging up slides the passed rows the other way',
    qOrder().join() === orderBeforeUp
      && qList.querySelector('.queue-row--dragging')?.dataset.queueV === upId
      && rowTranslate(qList.children[2]) === upDelta
      && rowTranslate(qList.children[0]) === shift
      && rowTranslate(qList.children[1]) === shift
      && rowTranslate(qList.children[3]) == null,
    qList.children.map((row) => rowTranslate(row)).join(),
  );
  pointer(upHandle, 'pointerup', upStart + upDelta);
  await settle(250);
  check(
    'releasing an upward drag sends queue.move to the top',
    sentOf('queue.move').length === movesBeforeUp + 1
      && sentOf('queue.move').at(-1)?.v === upId
      && sentOf('queue.move').at(-1)?.to === 0
      && qOrder().join() === joined([v1, v2, v3, v4])
      && noShift(),
    `${qOrder().join()} ${JSON.stringify(sentOf('queue.move').at(-1))}`,
  );

  const tabsBeforeHandle = mock.tabsCreated.length;
  qHandles()[0].click();
  await settle();
  check(
    'clicking the handle does not play the video',
    mock.tabsCreated.length === tabsBeforeHandle,
    String(mock.tabsCreated.length),
  );

  const removeId = qOrder()[3];
  qList.children[3].querySelector('.queue-row__remove').click();
  await settle();
  check(
    'the remove button still drops that video',
    sentOf('queue.remove').at(-1)?.v === removeId
      && qOrder().join() === joined([v1, v2, v3]),
    qOrder().join(),
  );

  const playId = qOrder()[0];
  const tabsBeforePlay = mock.tabsCreated.length;
  qList.children[0].querySelector('.queue-row__open').click();
  await settle();
  check(
    'clicking the rest of a row plays that video',
    mock.tabsCreated.length === tabsBeforePlay + 1
      && mock.tabsCreated.at(-1).url === `https://www.youtube.com/watch?v=${playId}`
      && sentOf('queue.remove').at(-1)?.v === playId,
    mock.tabsCreated.at(-1)?.url,
  );
}

async function showPlaying(mock, videoId) {
  mock.urlTabs = [{
    id: 9,
    windowId: 1,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: 'Playing - YouTube',
  }];
  mock.onTabMessage = async () => ({
    ok: true,
    videoId,
    title: 'Playing',
    paused: false,
    currentTime: 1,
    duration: 10,
  });
  for (const fn of mock.tabUpdatedListeners) fn(9, { status: 'complete' });
  await settle(200);
}

async function clearPlaying(mock) {
  mock.urlTabs = [];
  mock.onTabMessage = async () => ({ ok: false });
  for (const fn of mock.tabUpdatedListeners) fn(9, { status: 'complete' });
  await settle(200);
}

async function setQueue($, ids) {
  if (!$('queue-clear').hidden) {
    $('queue-clear').click();
    await settle();
    $('queue-clear-yes').click();
    await settle();
  }
  for (const id of ids) {
    const row = [...$('feed-list').children].find((el) => el.dataset.rowKey === id);
    row.querySelector('.feed-row__queue').click();
    await settle();
  }
}

async function playingRowHidden(ctx) {
  const { $, document, mock } = ctx;
  const playingId = 'cccccccccc1';
  const nextId = 'aaaaaaaaaa1';
  const laterId = 'bbbbbbbbbb1';

  replies['queue.clear'] = () => {
    state.queue = [];
    return { ok: true, queue: [] };
  };

  $('tab-audio').click();
  await settle();
  if ($('queue-toggle').getAttribute('aria-expanded') !== 'true') {
    $('queue-toggle').click();
    await settle();
  }

  const qList = $('queue-list');
  const qOrder = () => [...qList.children].map((row) => row.dataset.queueV);
  const qHandles = () => [...qList.querySelectorAll('.queue-row__handle')];
  const joined = (ids) => ids.join();

  await setQueue($, [playingId, nextId, laterId]);
  await showPlaying(mock, playingId);

  check(
    'the playing video is left out of Up next and the title counts the rest',
    qOrder().join() === joined([nextId, laterId])
      && $('queue-toggle-label').textContent === 'Up next (2)'
      && !$('queue-play').hidden
      && !$('queue-clear').hidden,
    `${qOrder().join()} ${$('queue-toggle-label').textContent}`,
  );
  check('the player card has no queue button', $('audio-queue') == null);

  $('queue-play').click();
  await settle();
  check(
    'Play all skips the video that is playing',
    sentOf('queue.playAll').at(-1)?.skip === playingId,
    JSON.stringify(sentOf('queue.playAll').at(-1)),
  );

  qHandles()[1].focus();
  press(document.activeElement, 'Home');
  await settle();
  check(
    'moving the last drawn row to the top uses the full-list index when the playing row is first',
    sentOf('queue.move').at(-1)?.v === laterId
      && sentOf('queue.move').at(-1)?.to === 1
      && qOrder().join() === joined([laterId, nextId]),
    `${qOrder().join()} ${JSON.stringify(sentOf('queue.move').at(-1))}`,
  );

  const rowPitch = 48;
  stackQueueRows(qList, rowPitch, 40);
  const movesBeforeDrag = sentOf('queue.move').length;
  const dragHandle = qHandles()[1];
  pointer(dragHandle, 'pointerdown', rowPitch + 10);
  pointer(dragHandle, 'pointermove', 10);
  pointer(dragHandle, 'pointerup', 10);
  await settle(250);
  check(
    'dragging a drawn row to the top uses the full-list index when the playing row is first',
    sentOf('queue.move').length === movesBeforeDrag + 1
      && sentOf('queue.move').at(-1)?.v === nextId
      && sentOf('queue.move').at(-1)?.to === 1
      && qOrder().join() === joined([nextId, laterId]),
    `${qOrder().join()} ${JSON.stringify(sentOf('queue.move').at(-1))}`,
  );

  await setQueue($, [nextId, playingId, laterId]);
  qHandles()[1].focus();
  press(document.activeElement, 'ArrowUp');
  await settle();
  check(
    'ArrowUp past a hidden playing row in the middle uses the drawn row above it',
    sentOf('queue.move').at(-1)?.v === laterId
      && sentOf('queue.move').at(-1)?.to === 0
      && qOrder().join() === joined([laterId, nextId]),
    `${qOrder().join()} ${JSON.stringify(sentOf('queue.move').at(-1))}`,
  );

  await setQueue($, [nextId, laterId, playingId]);
  const movesBeforeDown = sentOf('queue.move').length;
  qHandles()[1].focus();
  press(document.activeElement, 'ArrowDown');
  await settle();
  check(
    'ArrowDown on the last drawn row does not move into a hidden playing row',
    sentOf('queue.move').length === movesBeforeDown
      && qOrder().join() === joined([nextId, laterId]),
    qOrder().join(),
  );

  await setQueue($, [playingId]);
  check(
    'a queue of only the playing video reads as empty',
    qList.hidden
      && qOrder().join() === ''
      && !$('queue-empty').hidden
      && $('queue-play').hidden
      && $('queue-clear').hidden
      && $('queue-toggle-label').textContent === 'Up next',
    `title=${$('queue-toggle-label').textContent} play=${$('queue-play').hidden} empty=${$('queue-empty').hidden}`,
  );

  await clearPlaying(mock);
  check(
    'the row comes back when that video stops',
    qOrder().join() === playingId
      && $('queue-toggle-label').textContent === 'Up next (1)'
      && !$('queue-play').hidden
      && !$('queue-clear').hidden,
    `${qOrder().join()} ${$('queue-toggle-label').textContent}`,
  );
}

async function reportsQueuePlayer(ctx) {
  const { $, mock } = ctx;
  // Let the previous clear finish reporting its Player tab before counting.
  await settle(250);
  const before = sentOf('queue.player').length;
  mock.urlTabs = [
    {
      id: 9,
      windowId: 1,
      url: 'https://www.youtube.com/watch?v=cccccccccc1',
      title: 'Playing - YouTube',
    },
    {
      id: 11,
      windowId: 1,
      url: 'https://www.youtube.com/watch?v=dddddddddd1',
      title: 'Other - YouTube',
    },
  ];
  mock.activeTab = { ...mock.urlTabs[0] };
  mock.onTabMessage = async (tabId) => ({
    ok: true,
    videoId: tabId === 11 ? 'dddddddddd1' : 'cccccccccc1',
    title: tabId === 11 ? 'Other' : 'Playing',
    paused: false,
    currentTime: 1,
    duration: 10,
  });
  for (const fn of mock.tabUpdatedListeners) fn(9, { status: 'complete' });
  await settle(250);
  const opened = sentOf('queue.player').slice(before);
  check(
    'a YouTube tab as the Player tab sends one queue.player with its id',
    opened.length === 1 && opened[0].tabId === 9,
    JSON.stringify(opened),
  );

  $('tab-audio').click();
  await settle(80);
  const picker = $('audio-picker');
  const other = picker?.querySelector('.audio-picker__tab[data-tab-id="11"]');
  check('the picker offers the other tab', !!other, `hidden=${picker?.hidden} children=${picker?.childElementCount}`);
  if (!other) return;
  const mid = sentOf('queue.player').length;
  other.click();
  await settle(200);
  const picked = sentOf('queue.player').slice(mid);
  check(
    'picking another tab sends one queue.player with the new id',
    picked.length === 1 && picked[0].tabId === 11,
    JSON.stringify(picked),
  );

  const afterPick = sentOf('queue.player').length;
  for (const fn of mock.tabUpdatedListeners) fn(11, { status: 'complete' });
  await settle(250);
  check(
    'a refresh with the same target sends nothing new',
    sentOf('queue.player').length === afterPick,
    JSON.stringify(sentOf('queue.player').slice(afterPick)),
  );
}

main().catch((err) => {
  check('popup run threw', false, err && err.stack ? err.stack : String(err));
}).finally(() => {
  if (errors.length) check('no unhandled rejections', false, errors.join('\n'));
  console.log('POPUP_RESULT ' + JSON.stringify({ checks }));
  process.exit(0);
});
