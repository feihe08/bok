import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fakeBrowser } from 'wxt/testing';

fakeBrowser.reset();
globalThis.browser = fakeBrowser;
globalThis.chrome = fakeBrowser;
fakeBrowser.runtime.getURL = (path) => `chrome-extension://bok${path}`;

function createEvent() {
  const listeners = new Set();
  return {
    addListener(listener) {
      listeners.add(listener);
    },
    removeListener(listener) {
      listeners.delete(listener);
    },
    emit(...args) {
      for (const listener of listeners) listener(...args);
    },
  };
}

async function flushAsyncWork() {
  for (let index = 0; index < 4; index += 1) {
    await nextTurn();
  }
}

async function waitForAsyncWork(delayMs) {
  mock.timers.tick(delayMs);
  await flushAsyncWork();
}

async function waitForStartupWork() {
  await waitForAsyncWork(1_100);
}

let backgroundSetup;
globalThis.defineBackground = (setup) => {
  backgroundSetup = setup;
  return { main: setup };
};

const installed = createEvent();
const startup = createEvent();
const contextMenuClicked = createEvent();
const tabCreated = createEvent();
const tabUpdated = createEvent();
const actionClicked = createEvent();
const tabRemoved = createEvent();
const menuDefinitions = [];
const badgeUpdates = [];
const titleUpdates = [];
fakeBrowser.runtime.onInstalled = installed;
fakeBrowser.runtime.onStartup = startup;
fakeBrowser.runtime.onMessage = createEvent();
fakeBrowser.storage.onChanged = createEvent();
fakeBrowser.alarms.onAlarm = createEvent();
fakeBrowser.alarms.get = async () => undefined;
fakeBrowser.alarms.create = async () => undefined;
fakeBrowser.alarms.clear = async () => undefined;
fakeBrowser.tabs.onCreated = tabCreated;
fakeBrowser.tabs.onUpdated = tabUpdated;
fakeBrowser.tabs.onActivated = createEvent();
fakeBrowser.tabs.onMoved = createEvent();
fakeBrowser.tabs.onRemoved = tabRemoved;
fakeBrowser.permissions.contains = async () => false;
fakeBrowser.permissions.onAdded = createEvent();
fakeBrowser.permissions.onRemoved = createEvent();
fakeBrowser.windows.onFocusChanged = createEvent();
fakeBrowser.action.onClicked = actionClicked;
fakeBrowser.action.setBadgeText = async (details) => badgeUpdates.push(details);
fakeBrowser.action.setBadgeBackgroundColor = async () => undefined;
fakeBrowser.action.setTitle = async (details) => titleUpdates.push(details);
fakeBrowser.contextMenus = {
  create: (details) => menuDefinitions.push(details),
  removeAll: async () => {
    menuDefinitions.length = 0;
  },
  update: async () => undefined,
  onClicked: contextMenuClicked,
};
fakeBrowser.tabGroups = {
  query: async () => [],
  update: async () => undefined,
  onUpdated: createEvent(),
  onCreated: createEvent(),
  onMoved: createEvent(),
  onRemoved: createEvent(),
};

const tabsById = new Map();
const createdTabs = [];
const updatedTabs = [];
const updatedWindows = [];
const removedTabs = [];
let afterTabCreated;
let afterTabsQueried;
let beforeTabReturned;
let tabGetCalls = 0;

fakeBrowser.tabs.get = async (tabId) => {
  tabGetCalls += 1;
  const tab = tabsById.get(tabId);
  await beforeTabReturned?.(tab);
  return tab;
};
fakeBrowser.tabs.query = async (query) => {
  if (query.url) {
    return [...tabsById.values()].filter((tab) => tab.url === query.url);
  }
  const tabs = [...tabsById.values()];
  await afterTabsQueried?.();
  return tabs;
};
fakeBrowser.tabs.create = async (details) => {
  const tab = {
    id: 100 + createdTabs.length,
    windowId: details.windowId ?? 10,
    groupId: -1,
    ...details,
  };
  createdTabs.push(tab);
  tabsById.set(tab.id, tab);
  tabCreated.emit(tab);
  await afterTabCreated?.(tab);
  return tab;
};
fakeBrowser.tabs.update = async (tabId, details) => {
  updatedTabs.push({ tabId, details });
  const tab = tabsById.get(tabId);
  if (tab) Object.assign(tab, details);
  return tab;
};
fakeBrowser.tabs.remove = async (tabId) => {
  removedTabs.push(tabId);
  const tab = tabsById.get(tabId);
  tabsById.delete(tabId);
  tabRemoved.emit(tabId, { windowId: tab?.windowId ?? 10, isWindowClosing: false });
};
fakeBrowser.windows.update = async (windowId, details) => {
  updatedWindows.push({ windowId, details });
};
const {
  addReadingListTabSnapshot,
  executeReadingListCommand,
} = await import('../libs/reading-list/operations.ts');
const { getReadingListItems } = await import('../libs/reading-list/store.ts');
const { isReadingListCommand } = await import('../libs/reading-list/messages.ts');
await import('../entrypoints/background.ts');
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
backgroundSetup();
installed.emit();
await flushAsyncWork();

assert.deepEqual(
  menuDefinitions.find((item) => item.id === 'bok/add-to-reading-list'),
  {
    id: 'bok/add-to-reading-list',
    title: '收藏',
    contexts: ['action'],
    enabled: true,
  },
);
assert.deepEqual(
  menuDefinitions.find((item) => item.id === 'bok/page/add-to-reading-list'),
  {
    id: 'bok/page/add-to-reading-list',
    parentId: 'bok/page',
    title: '收藏',
    contexts: [
      'page',
      'frame',
      'selection',
      'link',
      'editable',
      'image',
      'video',
      'audio',
    ],
    enabled: true,
  },
);
assert.equal(
  menuDefinitions.some((item) => item.title === '打开好文'),
  false,
  'reading list must only be entered from Bok navigation',
);
const clickedTab = {
  id: 11,
  windowId: 10,
  pendingUrl: 'https://pending-at-click.example/article',
  url: 'https://tab-at-click.example/article',
  title: 'Title at click',
};
contextMenuClicked.emit(
  {
    menuItemId: 'bok/page/add-to-reading-list',
    pageUrl: 'https://page-at-click.example/article?exact=1',
    linkUrl: 'https://clicked-link.example/must-not-be-saved',
  },
  clickedTab,
);
clickedTab.pendingUrl = 'https://navigated.example/new-page';
clickedTab.url = 'https://navigated.example/new-page';
clickedTab.title = 'Title after navigation';
tabsById.delete(clickedTab.id);
tabUpdated.emit(
  clickedTab.id,
  { url: 'https://navigated.example/new-page' },
  clickedTab,
);
await flushAsyncWork();

let items = await getReadingListItems();
assert.equal(items.length, 1);
assert.equal(items[0].url, 'https://tab-at-click.example/article');
assert.equal(items[0].title, 'Title at click');
assert.equal(tabGetCalls, 0, 'context-menu collection must not read the tab after enqueueing');
assert.deepEqual(badgeUpdates, [], 'navigation must invalidate delayed feedback');
assert.deepEqual(titleUpdates, [], 'navigation must invalidate delayed feedback');

contextMenuClicked.emit(
  {
    menuItemId: 'bok/page/add-to-reading-list',
    pageUrl: 'https://page-at-click.example/article?exact=1',
  },
  {
    id: 11,
    windowId: 10,
    pendingUrl: 'https://different.example',
    url: 'https://tab-at-click.example/article',
    title: 'Different duplicate title',
  },
);
await flushAsyncWork();

items = await getReadingListItems();
assert.equal(items.length, 1);
assert.equal(items[0].title, 'Title at click');
assert.deepEqual(badgeUpdates.at(-1), { tabId: 11, text: '✓' });
assert.deepEqual(titleUpdates.at(-1), { tabId: 11, title: '已收藏（未重复添加）' });
tabUpdated.emit(
  11,
  { url: 'https://after-feedback.example' },
  { id: 11, windowId: 10, url: 'https://after-feedback.example' },
);
await flushAsyncWork();
assert.deepEqual(badgeUpdates.at(-1), { tabId: 11, text: '' });
assert.deepEqual(titleUpdates.at(-1), { tabId: 11, title: '保存并关闭全部标签' });

contextMenuClicked.emit(
  {
    menuItemId: 'bok/add-to-reading-list',
    pageUrl: 'https://must-not-be-used-for-action-context.example',
  },
  {
    id: 12,
    windowId: 10,
    pendingUrl: 'https://action-tab-at-click.example/pending',
    url: 'https://action-tab-at-click.example/loaded',
    title: 'Action title at click',
  },
);
await flushAsyncWork();
items = await getReadingListItems();
assert.equal(items.length, 2);
assert.equal(items[0].url, 'https://action-tab-at-click.example/loaded');
assert.equal(items[0].title, 'Action title at click');
assert.deepEqual(badgeUpdates.at(-1), { tabId: 12, text: '✓' });
assert.deepEqual(titleUpdates.at(-1), { tabId: 12, title: '已收藏' });

contextMenuClicked.emit(
  { menuItemId: 'bok/add-to-reading-list' },
  {
    id: 13,
    windowId: 10,
    pendingUrl: 'https://pending-only.example/article',
    title: 'Pending navigation title',
  },
);
await flushAsyncWork();
items = await getReadingListItems();
assert.equal(items.length, 2, 'a pending URL must not be collected as the current page');
assert.deepEqual(badgeUpdates.at(-1), { tabId: 13, text: '!' });
assert.deepEqual(titleUpdates.at(-1), {
  tabId: 13,
  title: '收藏失败：只能收藏 http 或 https 网页',
});
tabUpdated.emit(
  13,
  { url: 'https://pending-only.example/article' },
  { id: 13, windowId: 10, url: 'https://pending-only.example/article' },
);
await flushAsyncWork();
await executeReadingListCommand({ type: 'bok/reading-list/delete-item', id: items[0].id });

const backgroundSource = await readFile(
  new URL('../entrypoints/background.ts', import.meta.url),
  'utf8',
);
assert.match(
  backgroundSource,
  /browser\.action\.onClicked\.addListener\(async \(tab\) => \{[\s\S]*?enqueueOperation\(\(\) => saveAndCloseTabs\(tab\.windowId\)\)/,
);

const createdBeforeEmptyStartup = createdTabs.length;
startup.emit();
await waitForStartupWork();
assert.equal(createdTabs.length, createdBeforeEmptyStartup + 1);
assert.deepEqual(createdTabs.at(-1), {
  id: 100 + createdBeforeEmptyStartup,
  windowId: 10,
  groupId: -1,
  url: 'chrome-extension://bok/saved.html',
  active: true,
  pinned: true,
});

tabsById.clear();
const restoredTab = {
  id: 21,
  windowId: 20,
  active: false,
  pinned: false,
};
const createdBeforeRestoredStartup = createdTabs.length;
const updatedBeforeRestoredStartup = updatedTabs.length;
const windowsBeforeRestoredStartup = updatedWindows.length;
startup.emit();
await waitForAsyncWork(600);
tabsById.set(restoredTab.id, restoredTab);
tabCreated.emit(restoredTab);
await waitForAsyncWork(600);
restoredTab.pendingUrl = 'chrome-extension://bok/saved.html';
tabsById.set(22, {
  id: 22,
  windowId: 30,
  url: 'chrome-extension://bok/saved.html',
  active: false,
  pinned: true,
});
tabUpdated.emit(restoredTab.id, { status: 'loading' }, restoredTab);
await waitForAsyncWork(600);
assert.equal(
  createdTabs.length,
  createdBeforeRestoredStartup,
  'each restore event must reset the startup quiet window',
);
assert.equal(updatedTabs.length, updatedBeforeRestoredStartup);
await waitForAsyncWork(500);
assert.equal(createdTabs.length, createdBeforeRestoredStartup);
assert.deepEqual(updatedTabs.slice(updatedBeforeRestoredStartup), [
  { tabId: 21, details: { pinned: true } },
]);
assert.equal(updatedWindows.length, windowsBeforeRestoredStartup);
assert.equal(tabsById.get(21).active, false);
assert.equal(tabsById.get(22).active, false);

const savedPageUrl = 'chrome-extension://bok/saved.html';

function addRestoredSavedTab(id, details = {}) {
  const tab = {
    id,
    windowId: 20,
    groupId: -1,
    url: savedPageUrl,
    active: false,
    pinned: true,
    ...details,
  };
  tabsById.set(id, tab);
  tabCreated.emit(tab);
  return tab;
}

async function startWithoutSavedPage() {
  tabsById.clear();
  startup.emit();
  await waitForStartupWork();
  const tab = createdTabs.at(-1);
  assert.equal(tab.url, savedPageUrl);
  assert.equal(tabsById.has(tab.id), true);
  return tab;
}

for (const suffix of ['#saved-groups', '?source=bookmark', '?source=bookmark#saved-groups']) {
  for (const pending of [false, true]) {
    tabsById.clear();
    const tab = addRestoredSavedTab(40, {
      url: pending ? 'about:blank' : savedPageUrl + suffix,
      ...(pending ? { pendingUrl: savedPageUrl + suffix } : {}),
      pinned: false,
    });
    const before = createdTabs.length;
    const updated = updatedTabs.length;
    const focused = updatedWindows.length;
    startup.emit();
    await waitForStartupWork();
    assert.equal(createdTabs.length, before, 'query/hash variants must reuse the existing page');
    assert.deepEqual(updatedTabs.slice(updated), [{ tabId: tab.id, details: { pinned: true } }]);
    assert.equal(updatedWindows.length, focused);
    assert.equal(tab.active, false);
    tab.pinned = false;
    tabUpdated.emit(tab.id, { pinned: false }, tab);
    await waitForStartupWork();
    assert.equal(tab.pinned, false, 'startup must stop once an existing page was found');
  }
}

for (const details of [
  { url: 'chrome-extension://other/saved.html#saved-groups' },
  { url: 'chrome-extension://bok/options.html' },
  { url: 'chrome-extension://bok/saved.html/other' },
  { url: savedPageUrl, pendingUrl: 'https://example.com/leaving-bok' },
]) {
  tabsById.clear();
  addRestoredSavedTab(41, details);
  const before = createdTabs.length;
  startup.emit();
  await waitForStartupWork();
  assert.equal(createdTabs.length, before + 1, 'unrelated or outgoing pages must not suppress startup');
}

const autoBeforeLateRestore = await startWithoutSavedPage();
const createdBeforeLateRestore = createdTabs.length;
const removedBeforeLateRestore = removedTabs.length;
const focusedBeforeLateRestore = updatedWindows.length;
addRestoredSavedTab(51, { url: savedPageUrl + '#saved-groups', pinned: false });
addRestoredSavedTab(52, { windowId: 30, url: undefined, pendingUrl: savedPageUrl + '?restored=1' });
await waitForStartupWork();
assert.equal(createdTabs.length, createdBeforeLateRestore);
assert.deepEqual(removedTabs.slice(removedBeforeLateRestore), [autoBeforeLateRestore.id]);
assert.equal(tabsById.get(51).pinned, true);
assert.equal(tabsById.get(52).pinned, true);
assert.equal(tabsById.get(51).active, false);
assert.equal(updatedWindows.length, focusedBeforeLateRestore);
assert.equal(tabsById.has(52), true, 'historical duplicate pages must be preserved');

// Chrome may restore a tab after the initial query snapshot, before create starts.
tabsById.clear();
let injectedAfterQuery = false;
afterTabsQueried = async () => {
  afterTabsQueried = undefined;
  injectedAfterQuery = true;
  addRestoredSavedTab(53);
};
const removedBeforeQueryRace = removedTabs.length;
startup.emit();
await waitForStartupWork();
assert.equal(injectedAfterQuery, true);
assert.equal(tabsById.has(53), true);
assert.deepEqual(removedTabs.slice(removedBeforeQueryRace), [createdTabs.at(-1).id]);

// onCreated can precede the resolution of the tabs.create promise.
tabsById.clear();
afterTabCreated = async () => {
  afterTabCreated = undefined;
  addRestoredSavedTab(54);
};
const removedBeforeCreateRace = removedTabs.length;
startup.emit();
await waitForStartupWork();
assert.equal(tabsById.has(54), true);
assert.deepEqual(removedTabs.slice(removedBeforeCreateRace), [createdTabs.at(-1).id]);

for (const change of ['navigate', 'hash', 'query', 'pending', 'unpin', 'close']) {
  tabsById.clear();
  const before = removedTabs.length;
  let changedTab;
  afterTabCreated = async (tab) => {
    afterTabCreated = undefined;
    changedTab = tab;
    if (change === 'close') {
      tabsById.delete(tab.id);
      tabRemoved.emit(tab.id, { windowId: tab.windowId, isWindowClosing: false });
    } else {
      const info = change === 'unpin'
        ? { pinned: false }
        : change === 'pending'
          ? { status: 'loading' }
          : { url: change === 'navigate' ? 'https://example.com/user-page' : savedPageUrl + (change === 'hash' ? '#saved-groups' : '?user=1') };
      Object.assign(tab, info);
      if (change === 'pending') tab.pendingUrl = 'https://example.com/pending';
      tabUpdated.emit(tab.id, info, tab);
      // Returning to the original shape must not re-arm automatic removal.
      Object.assign(tab, { url: savedPageUrl, pendingUrl: undefined, pinned: true });
    }
    addRestoredSavedTab(55);
  };
  startup.emit();
  await waitForStartupWork();
  assert.equal(removedTabs.length, before, `${change} before create resolves must relinquish ownership`);
  assert.equal(tabsById.has(55), true);
  assert.equal(tabsById.has(changedTab.id), change !== 'close');
}

for (const change of ['navigate', 'pending', 'unpin', 'close', 'window']) {
  const candidate = await startWithoutSavedPage();
  const before = removedTabs.length;
  const created = createdTabs.length;
  if (change === 'close') {
    tabsById.delete(candidate.id);
    tabRemoved.emit(candidate.id, { windowId: candidate.windowId, isWindowClosing: false });
  } else if (change === 'window') {
    candidate.windowId = 99;
  } else {
    const info = change === 'unpin' ? { pinned: false }
      : change === 'pending' ? { status: 'loading' }
        : { url: 'https://example.com/user-page' };
    Object.assign(candidate, info);
    if (change === 'pending') candidate.pendingUrl = 'https://example.com/pending';
    tabUpdated.emit(candidate.id, info, candidate);
  }
  addRestoredSavedTab(56);
  await waitForStartupWork();
  assert.equal(removedTabs.length, before, `${change} must protect the startup page`);
  assert.equal(createdTabs.length, created, 'a relinquished startup page must never be recreated');
  if (change === 'unpin') assert.equal(candidate.pinned, false);
}

const ownerChangedDuringGet = await startWithoutSavedPage();
addRestoredSavedTab(57);
const removedBeforeFinalGet = removedTabs.length;
beforeTabReturned = async (tab) => {
  if (tab?.id !== ownerChangedDuringGet.id) return;
  beforeTabReturned = undefined;
  tabUpdated.emit(tab.id, { url: savedPageUrl + '#saved-groups' }, { ...tab, url: savedPageUrl + '#saved-groups' });
};
await waitForStartupWork();
beforeTabReturned = undefined;
assert.equal(removedTabs.length, removedBeforeFinalGet, 'a URL change during final get must invalidate ownership');

const ownerWithDisappearingOriginal = await startWithoutSavedPage();
addRestoredSavedTab(58, { pinned: false });
const normalUpdateTab = fakeBrowser.tabs.update;
fakeBrowser.tabs.update = async (tabId, details) => {
  const tab = await normalUpdateTab(tabId, details);
  if (tabId === 58) {
    tabsById.delete(tabId);
    tabRemoved.emit(tabId, { windowId: 20, isWindowClosing: false });
  }
  return tab;
};
const removedBeforeDisappearingOriginal = removedTabs.length;
await waitForStartupWork();
fakeBrowser.tabs.update = normalUpdateTab;
assert.equal(removedTabs.length, removedBeforeDisappearingOriginal, 'a disappearing original must not cause the last Bok page to close');
assert.equal(tabsById.has(ownerWithDisappearingOriginal.id), true);

const ownerWhenOriginalClosesDuringGet = await startWithoutSavedPage();
addRestoredSavedTab(60);
const removedBeforeOriginalClosesDuringGet = removedTabs.length;
beforeTabReturned = async (tab) => {
  if (tab?.id !== ownerWhenOriginalClosesDuringGet.id) return;
  beforeTabReturned = undefined;
  tabsById.delete(60);
  tabRemoved.emit(60, { windowId: 20, isWindowClosing: false });
};
await waitForStartupWork();
beforeTabReturned = undefined;
assert.equal(removedTabs.length, removedBeforeOriginalClosesDuringGet, 'the last Bok must survive if the original closes during final get');
assert.equal(tabsById.has(ownerWhenOriginalClosesDuringGet.id), true);

// An in-flight initial query must not create a tab after startup has expired.
tabsById.clear();
afterTabsQueried = async () => {
  afterTabsQueried = undefined;
  mock.timers.tick(15_000);
};
const createdBeforeExpiredQuery = createdTabs.length;
startup.emit();
await waitForStartupWork();
assert.equal(createdTabs.length, createdBeforeExpiredQuery);

const ownerDuringBusyLateRestore = await startWithoutSavedPage();
addRestoredSavedTab(61, { pinned: false });
const removedBeforeBusyLateRestore = removedTabs.length;
for (let index = 0; index < 17; index += 1) {
  await waitForAsyncWork(900);
  tabUpdated.emit(2000 + index, { status: 'loading' }, { id: 2000 + index, windowId: 20, url: 'https://example.com/' });
}
assert.deepEqual(removedTabs.slice(removedBeforeBusyLateRestore), [ownerDuringBusyLateRestore.id]);
assert.equal(tabsById.get(61).pinned, true, 'unrelated loading events must not starve late-restore reconciliation');

const ownerNearDeadline = await startWithoutSavedPage();
await waitForAsyncWork(13_700);
const removedBeforeNearDeadline = removedTabs.length;
addRestoredSavedTab(62);
await waitForAsyncWork(50);
assert.deepEqual(removedTabs.slice(removedBeforeNearDeadline), [ownerNearDeadline.id], 'a recognized late Bok should be reconciled promptly near the deadline');

const ownerAfterDeadline = await startWithoutSavedPage();
const removedBeforeDeadline = removedTabs.length;
await waitForAsyncWork(15_000);
addRestoredSavedTab(59, { pinned: false });
await waitForStartupWork();
assert.equal(removedTabs.length, removedBeforeDeadline, 'startup cleanup must stop at its deadline');
assert.equal(tabsById.has(ownerAfterDeadline.id), true);
assert.equal(tabsById.get(59).pinned, false, 'later manual opening must not restart startup behavior');

// A stream of restoring tabs must not extend the startup deadline indefinitely.
tabsById.clear();
startup.emit();
const createdBeforeBusyRestore = createdTabs.length;
for (let index = 0; index < 17; index += 1) {
  await waitForAsyncWork(900);
  tabCreated.emit({ id: 1000 + index, windowId: 20, url: 'https://example.com/' });
}
await waitForStartupWork();
assert.equal(createdTabs.length, createdBeforeBusyRestore + 1, 'startup still checks once when restore never becomes quiet');
await waitForAsyncWork(15_000);

tabsById.clear();
const createdBeforeActionClick = createdTabs.length;
actionClicked.emit({ id: 12, windowId: 10 });
await flushAsyncWork();
assert.equal(createdTabs.length, createdBeforeActionClick + 1);
assert.equal(createdTabs.at(-1).url, 'chrome-extension://bok/saved.html');
assert.equal((await getReadingListItems()).length, 1);

await assert.rejects(
  () =>
    addReadingListTabSnapshot({
      url: 'chrome://settings/',
      title: 'Settings',
    }),
  /只能收藏 http 或 https 网页/,
);

const [{ id }] = await getReadingListItems();
assert.equal(isReadingListCommand({ type: 'bok/reading-list/update-note', id, note: 'plain text' }), true);
assert.equal(isReadingListCommand({ type: 'bok/reading-list/update-note', id, note: 1 }), false);
assert.equal(isReadingListCommand({ type: 'bok/reading-list/open-random' }), true);
await executeReadingListCommand({ type: 'bok/reading-list/update-note', id, note: 'plain text' });
assert.equal((await getReadingListItems())[0].note, 'plain text');

assert.deepEqual(
  await executeReadingListCommand({ type: 'bok/reading-list/open-random' }),
  { opened: true },
);
assert.equal(createdTabs.at(-1).url, 'https://tab-at-click.example/article');
await executeReadingListCommand({ type: 'bok/reading-list/delete-item', id });
assert.deepEqual(await getReadingListItems(), []);
assert.deepEqual(
  await executeReadingListCommand({ type: 'bok/reading-list/open-random' }),
  { opened: false },
);

mock.timers.reset();
console.log('reading-list background checks passed');
