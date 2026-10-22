import './helpers/web-locks.mjs';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createJiti } from 'jiti';
import { fakeBrowser } from 'wxt/testing';

fakeBrowser.reset();
globalThis.browser = fakeBrowser;
globalThis.chrome = fakeBrowser;
fakeBrowser.runtime.getURL = (path) => `chrome-extension://bok${path}`;

function event() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => [...listeners].map((listener) => listener(...args)),
  };
}
const events = {};
for (const [area, names] of Object.entries({
  runtime: ['onInstalled', 'onStartup', 'onMessage'],
  storage: ['onChanged'], alarms: ['onAlarm'],
  tabs: ['onCreated', 'onUpdated', 'onActivated', 'onMoved', 'onRemoved', 'onAttached', 'onDetached'],
  tabGroups: ['onUpdated', 'onCreated', 'onMoved', 'onRemoved'],
  permissions: ['onAdded', 'onRemoved'], windows: ['onFocusChanged', 'onRemoved'],
  action: ['onClicked'], contextMenus: ['onClicked'],
})) {
  fakeBrowser[area] ??= {};
  for (const name of names) {
    events[`${area}.${name}`] = event();
    fakeBrowser[area][name] = events[`${area}.${name}`];
  }
}
fakeBrowser.permissions.contains = async () => false;
fakeBrowser.action.setBadgeText = async () => {};
fakeBrowser.action.setBadgeBackgroundColor = async () => {};
fakeBrowser.action.setTitle = async () => {};
fakeBrowser.contextMenus.create = () => {};
fakeBrowser.contextMenus.removeAll = async () => {};
fakeBrowser.contextMenus.update = async () => {};
const alarms = new Map();
fakeBrowser.alarms.get = async (name) => structuredClone(alarms.get(name));
fakeBrowser.alarms.create = async (name, info) => { alarms.set(name, { name, ...info }); };
fakeBrowser.alarms.clear = async (name) => alarms.delete(name);

const stores = { local: {}, session: {}, sync: {} };
const writes = [];
let beforeWrite;
let beforeTabRead;
for (const area of Object.keys(stores)) {
  fakeBrowser.storage[area].get = async (keys) => {
    const data = stores[area];
    if (keys == null) return structuredClone(data);
    if (typeof keys === 'string') return structuredClone({ [keys]: data[keys] });
    const result = {};
    for (const key of Array.isArray(keys) ? keys : Object.keys(keys)) {
      result[key] = key in data ? data[key] : keys[key];
    }
    return structuredClone(result);
  };
  fakeBrowser.storage[area].set = async (items) => {
    const snapshot = structuredClone(items);
    if (beforeWrite) await beforeWrite(area, snapshot);
    const changes = {};
    for (const [key, value] of Object.entries(snapshot)) {
      changes[key] = { oldValue: structuredClone(stores[area][key]), newValue: value };
      stores[area][key] = value;
    }
    writes.push({ area, items: snapshot });
    events['storage.onChanged'].emit(changes, area);
  };
  fakeBrowser.storage[area].remove = async (keys) => {
    for (const key of Array.isArray(keys) ? keys : [keys]) delete stores[area][key];
    writes.push({ area, remove: keys });
  };
  fakeBrowser.storage[area].clear = async () => {
    stores[area] = {};
    writes.push({ area, clear: true });
  };
}

const tabs = new Map();
const groups = new Map();
const removed = [];
let emitBrowserEvents = false;
fakeBrowser.tabs.query = async (query = {}) => structuredClone([...tabs.values()].filter((tab) =>
  (query.windowId === undefined || tab.windowId === query.windowId) &&
  (query.groupId === undefined || tab.groupId === query.groupId) &&
  (query.active === undefined || tab.active === query.active) &&
  (query.url === undefined || tab.url === query.url) &&
  (query.windowType === undefined || (tab.windowType ?? 'normal') === query.windowType)));
fakeBrowser.tabs.get = async (id) => {
  if (beforeTabRead) await beforeTabRead(id);
  if (!tabs.has(id)) throw new Error(`No tab ${id}`);
  return structuredClone(tabs.get(id));
};
fakeBrowser.tabs.remove = async (ids) => {
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    const tab = tabs.get(id);
    assert.ok(tab, `cannot close missing tab ${id}`);
    tabs.delete(id);
    removed.push(id);
    if (emitBrowserEvents) events['tabs.onRemoved'].emit(id, { windowId: tab.windowId, isWindowClosing: false });
    if (tab.groupId >= 0 && ![...tabs.values()].some((entry) => entry.groupId === tab.groupId)) {
      const metadata = groups.get(tab.groupId);
      groups.delete(tab.groupId);
      if (emitBrowserEvents && metadata) events['tabGroups.onRemoved'].emit(metadata);
    }
  }
  for (const windowId of new Set([...tabs.values()].map((tab) => tab.windowId))) {
    [...tabs.values()].filter((tab) => tab.windowId === windowId).sort((a, b) => a.index - b.index)
      .forEach((tab, index) => { tab.index = index; });
  }
};
fakeBrowser.tabGroups.query = async () => structuredClone([...groups.values()]);
fakeBrowser.tabGroups.get = async (id) => {
  if (!groups.has(id)) throw new Error(`No group ${id}`);
  return structuredClone(groups.get(id));
};
fakeBrowser.tabGroups.update = async (id, changes) => {
  Object.assign(groups.get(id), changes);
  return structuredClone(groups.get(id));
};

const runtime = await import('../libs/auto-tidy/runtime.ts');
const constants = await import('../libs/auto-tidy/settings.ts');
const { getSessions } = await import('../libs/saved-pages/persistence.ts');
const { buildSavedSessionItems } = await import('../libs/saved-pages/save-tabs.ts');
const { createItemsSession } = await import('../libs/saved-pages/session-items.ts');
const SETTINGS = constants.AUTO_TIDY_SETTINGS_KEY;
const STATE = constants.AUTO_TIDY_RUNTIME_KEY;
const PENDING = constants.AUTO_TIDY_PENDING_KEY;
const RESULT = constants.AUTO_TIDY_RESULT_KEY;
const defaults = { ...constants.DEFAULT_AUTO_TIDY_SETTINGS };
const enabled = { ...defaults, enabled: true };
const START = 1_800_000_000_000;
const IDLE = 30 * 60_000;
const COOL = 10 * 60_000;
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });

const makeTab = (id, changes = {}) => ({
  id, windowId: 1, index: id, groupId: -1,
  url: `https://example.com/${id}`, title: `Page ${id}`,
  active: false, highlighted: false, pinned: false, audible: false,
  status: 'complete', incognito: false, lastAccessed: START - IDLE,
  ...changes,
});
function populate(count = 31, windowId = 1, firstId = 1) {
  for (let i = 0; i < count; i++) {
    const tab = makeTab(firstId + i, { windowId, index: i });
    tabs.set(tab.id, tab);
  }
}
async function flush() {
  for (let i = 0; i < 8; i++) await nextTurn();
}
async function advance(ms) {
  mock.timers.tick(ms);
  await flush();
}
async function reset(count = 31) {
  await flush();
  beforeWrite = undefined;
  beforeTabRead = undefined;
  runtime.requestAutoTidyStop();
  for (const area of Object.keys(stores)) stores[area] = {};
  alarms.clear(); tabs.clear(); groups.clear(); removed.length = 0;
  populate(count);
  await runtime.initializeAutoTidy();
  writes.length = 0;
}
async function enable() { await runtime.updateAutoTidySettings(enabled); }
let checks = 0;
async function check(name, run) {
  await run();
  checks += 1;
  console.log(`PASS ${name}`);
}

try {
  await check('default off never schedules automatic tidy or closes tabs', async () => {
    await reset();
    await advance(IDLE);
    await runtime.runAutoTidy();
    assert.equal(alarms.has(runtime.AUTO_TIDY_ALARM), false);
    assert.equal(removed.length, 0);
    assert.equal(stores.local.sessions, undefined);
  });

  await check('GET and PREVIEW do not write any storage, including first observation', async () => {
    await reset();
    const before = structuredClone(stores);
    assert.equal((await runtime.getAutoTidyState()).settings.enabled, false);
    assert.equal((await runtime.previewAutoTidy()).windows[0].unitCount, 31);
    assert.equal(writes.length, 0);
    assert.deepEqual(stores, before);
  });

  await check('enabling creates a one-minute alarm and waits a complete idle period', async () => {
    await reset();
    const began = Date.now();
    await enable();
    assert.equal(alarms.get(runtime.AUTO_TIDY_ALARM).periodInMinutes, 1);
    assert.equal(stores.session[STATE].units['tab:1'].lastActivityAt, began);
    await advance(IDLE - 1);
    await runtime.runAutoTidy();
    assert.equal(removed.length, 0);
    await advance(1);
    await runtime.runAutoTidy();
    assert.equal(removed.length, 10, '31 units must close the full batch after crossing back below 30');
    assert.equal(tabs.size, 21);
    assert.equal(stores.local[RESULT].unitCount, 10);
    assert.equal(stores.local[RESULT].tabCount, 10);
    assert.equal(stores.local[RESULT].status, 'completed');
    assert.equal((await getSessions())[0].items.length, 10);
  });

  await check('a whole group is one selected unit while all its pages are saved', async () => {
    await reset(30);
    groups.set(7, { id: 7, windowId: 1, title: 'Whole group', color: 'blue', collapsed: false, shared: false });
    for (let i = 0; i < 12; i++) tabs.set(100 + i, makeTab(100 + i, { index: i - 20, groupId: 7 }));
    await enable();
    await advance(IDLE);
    await runtime.runAutoTidy();
    assert.equal(stores.local[RESULT].unitCount, 10);
    assert.equal(stores.local[RESULT].tabCount, 21);
    assert.equal(removed.length, 21);
    assert.equal((await getSessions())[0].items.find((item) => item.type === 'group').group.tabs.length, 12);
  });

  await check('cooldown prevents repeated batches and is independent for each window', async () => {
    await reset(55);
    populate(31, 2, 100);
    await enable();
    await advance(IDLE);
    stores.session[STATE].cooldownUntilByWindow['2'] = Date.now() + COOL;
    await runtime.runAutoTidy();
    assert.equal(removed.length, 10);
    assert.ok(removed.every((id) => id < 100));
    assert.equal(stores.session[STATE].cooldownUntilByWindow['1'], Date.now() + COOL);
    await runtime.runAutoTidy();
    assert.equal(removed.length, 10);
    await advance(COOL);
    await runtime.runAutoTidy();
    assert.equal(removed.length, 30);
    assert.equal(removed.filter((id) => id >= 100).length, 10);
  });

  await check('disable then re-enable begins a new observation period', async () => {
    await reset();
    await enable();
    await advance(IDLE);
    await runtime.updateAutoTidySettings(defaults);
    await runtime.runAutoTidy();
    assert.equal(removed.length, 0);
    assert.equal(alarms.has(runtime.AUTO_TIDY_ALARM), false);
    await enable();
    await runtime.runAutoTidy();
    assert.equal(removed.length, 0);
    assert.equal(stores.session[STATE].units['tab:1'].lastActivityAt, Date.now());
  });

  await check('fresh service-worker module preserves the current browser-session observation', async () => {
    await reset();
    await enable();
    const before = structuredClone(stores.session[STATE]);
    await advance(IDLE);
    const freshImport = createJiti(import.meta.url, { moduleCache: false, tryNative: false });
    const fresh = await freshImport.import('../libs/auto-tidy/runtime.ts');
    await fresh.ensureAutoTidyRuntime();
    await fresh.initializeAutoTidy();
    assert.equal(stores.session[STATE].browserSessionId, before.browserSessionId);
    assert.equal(stores.session[STATE].units['tab:1'].lastActivityAt, before.units['tab:1'].lastActivityAt);
    assert.equal((await fresh.previewAutoTidy()).windows[0].selected.length, 10);
  });

  await check('a waking worker retains the movement event before initialization', async () => {
    await reset();
    await enable();
    await advance(IDLE);
    const freshImport = createJiti(import.meta.url, { moduleCache: false, tryNative: false });
    const fresh = await freshImport.import('../libs/auto-tidy/runtime.ts');
    fresh.noteAutoTidyActivity(() => { throw new Error('startup event must wait for initialization'); }, { tabId: 1 });
    await fresh.initializeAutoTidy();
    assert.equal(stores.session[STATE].units['tab:1'].lastActivityAt, Date.now());
    assert.equal((await fresh.previewAutoTidy()).windows[0].selected.some((unit) => unit.key === 'tab:1'), false);
  });

  await check('initialization and earlier queued enabling cannot erase a later stop request', async () => {
    await reset();
    await enable();
    await advance(IDLE);
    const version = runtime.getAutoTidyStopVersion();
    runtime.requestAutoTidyStop();
    await runtime.initializeAutoTidy();
    await runtime.runAutoTidy();
    assert.equal(removed.length, 0);
    await runtime.updateAutoTidySettings(enabled, version);
    await runtime.runAutoTidy();
    assert.equal(removed.length, 0);
    await runtime.updateAutoTidySettings(enabled);
    await runtime.runAutoTidy();
    assert.equal(removed.length, 10, 'an explicit newer enable request can start tidying again');
  });

  await check('new browser-session storage resets observation without closing old numeric IDs', async () => {
    await reset();
    await enable();
    const previousSession = stores.session[STATE].browserSessionId;
    await advance(IDLE);
    stores.session = {};
    await runtime.ensureAutoTidyRuntime();
    await runtime.initializeAutoTidy();
    await runtime.runAutoTidy();
    assert.notEqual(stores.session[STATE].browserSessionId, previousSession);
    assert.equal(stores.session[STATE].units['tab:1'].lastActivityAt, Date.now());
    assert.equal(removed.length, 0);
  });

  await check('activity events update timestamps and prevent selecting the affected tab', async () => {
    await reset();
    await enable();
    await advance(IDLE);
    let queue = Promise.resolve();
    runtime.noteAutoTidyActivity((task) => { queue = queue.then(task); return queue; }, { tabId: 1 });
    await queue;
    assert.equal(stores.session[STATE].units['tab:1'].lastActivityAt, Date.now());
    await runtime.runAutoTidy();
    assert.equal(removed.includes(1), false);
    assert.equal(removed.length, 10);
  });

  await check('activity arriving during runtime storage persistence cancels that closing candidate', async () => {
    await reset();
    await enable();
    await advance(IDLE);
    let injected = false;
    const deferredObservations = [];
    beforeWrite = async (area, items) => {
      if (injected || area !== 'session' || !items[STATE] || stores.local[PENDING]?.stage !== 'closing') return;
      injected = true;
      mock.timers.tick(1);
      runtime.noteAutoTidyActivity((operation) => {
        deferredObservations.push(operation);
        return Promise.resolve();
      }, { tabId: 1 });
    };
    await runtime.runAutoTidy();
    beforeWrite = undefined;
    for (const operation of deferredObservations) await operation();
    assert.equal(injected, true);
    assert.equal(removed.includes(1), false);
    assert.equal(removed.length, 9);
  });

  let setup;
  globalThis.defineBackground = (callback) => { setup = callback; return { main: callback }; };
  await reset();
  await import('../entrypoints/background.ts');
  emitBrowserEvents = true;
  setup();
  await flush();
  function message(command) {
    return new Promise((resolve, reject) => {
      const handled = events['runtime.onMessage'].emit(command, { tab: { windowId: 1 } }, resolve);
      if (!handled.some((value) => value === true || value === false)) reject(new Error(`Unhandled ${command.type}`));
    });
  }

  await check('background GET/PREVIEW routes are read-only and invalid updates are rejected', async () => {
    writes.length = 0;
    const before = structuredClone(stores);
    const state = await message({ type: 'bok/get-auto-tidy-state' });
    const preview = await message({ type: 'bok/preview-auto-tidy' });
    const invalid = await message({ type: 'bok/set-auto-tidy-settings', settings: { ...enabled, batchSize: 0 } });
    assert.equal(state.ok, true);
    assert.equal(preview.ok, true);
    assert.equal(invalid.ok, false);
    assert.equal(writes.length, 0);
    assert.deepEqual(stores, before);
  });

  await check('background enable and activity routes reach the real runtime', async () => {
    const result = await message({ type: 'bok/set-auto-tidy-settings', settings: enabled });
    assert.equal(result.ok, true);
    assert.equal(alarms.get(runtime.AUTO_TIDY_ALARM).periodInMinutes, 1);
    await advance(IDLE);
    events['tabs.onMoved'].emit(1, { windowId: 1, fromIndex: 0, toIndex: 1 });
    await flush();
    assert.equal(stores.session[STATE].units['tab:1'].lastActivityAt, Date.now());
  });

  await check('disable message stops an in-flight queued batch before its settings write', async () => {
    let releaseWrite;
    let enteredWrite;
    const entered = new Promise((resolve) => { enteredWrite = resolve; });
    const gate = new Promise((resolve) => { releaseWrite = resolve; });
    let blocked = false;
    beforeWrite = async (area, items) => {
      if (blocked || area !== 'local' || items[PENDING]?.stage !== 'closing') return;
      blocked = true;
      enteredWrite();
      await gate;
    };
    events['alarms.onAlarm'].emit({ name: runtime.AUTO_TIDY_ALARM });
    await entered;
    const disabled = message({ type: 'bok/set-auto-tidy-settings', settings: defaults });
    assert.equal(stores.local[SETTINGS].enabled, true, 'settings mutation should remain queued behind the batch');
    releaseWrite();
    assert.equal((await disabled).ok, true);
    beforeWrite = undefined;
    await flush();
    assert.equal(removed.length, 0, 'synchronous stop must cancel closure before queued setting persistence');
    assert.equal(stores.local[SETTINGS].enabled, false);
    assert.equal(alarms.has(runtime.AUTO_TIDY_ALARM), false);
  });

  await check('disable during the final Chrome lookup blocks the not-yet-issued close', async () => {
    await reset();
    await message({ type: 'bok/set-auto-tidy-settings', settings: enabled });
    await advance(IDLE);
    let releaseRead;
    let enteredRead;
    const entered = new Promise((resolve) => { enteredRead = resolve; });
    const gate = new Promise((resolve) => { releaseRead = resolve; });
    let blocked = false;
    beforeTabRead = async (id) => {
      if (blocked || !stores.local[PENDING]?.attemptedKeys.includes(`tab:${id}`)) return;
      blocked = true;
      enteredRead();
      await gate;
    };
    events['alarms.onAlarm'].emit({ name: runtime.AUTO_TIDY_ALARM });
    await entered;
    const disabled = message({ type: 'bok/set-auto-tidy-settings', settings: defaults });
    releaseRead();
    assert.equal((await disabled).ok, true);
    beforeTabRead = undefined;
    assert.equal(removed.length, 0);
  });

  await check('ordinary saved-page mutation restores pending snapshots before changing saved data', async () => {
    const recoveryTab = makeTab(9999);
    const snapshot = createItemsSession('runtime-recovery', Date.now(),
      buildSavedSessionItems([recoveryTab], [], Date.now(), new Set()), { title: 'Before recovery' });
    stores.local[PENDING] = {
      version: 1, operationId: 'runtime-recovery-op',
      browserSessionId: stores.session[STATE].browserSessionId,
      windowId: 1, stage: 'closing', snapshots: [snapshot], bindings: [],
      units: [{ key: 'tab:9999', tabIds: [9999], record: { sessionId: snapshot.id, title: snapshot.title } }],
      attemptedKeys: [],
    };
    const result = await message({ type: 'bok/rename-session', sessionId: snapshot.id, title: 'Recovered and renamed' });
    assert.equal(result.ok, true);
    assert.equal(stores.local[PENDING], null);
    assert.equal(stores.local[RESULT].status, 'interrupted');
    const restored = (await getSessions()).find((session) => session.id === snapshot.id);
    assert.equal(restored.title, 'Recovered and renamed');
    assert.equal(restored.items[0].tab.url, recoveryTab.url);
    assert.equal(removed.length, 0);
  });

  console.log(`Auto tidy runtime checks passed (${checks} cases).`);
} finally {
  beforeWrite = undefined;
  mock.timers.reset();
}
