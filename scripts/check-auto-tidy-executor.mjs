import assert from 'node:assert/strict';
import { fakeBrowser } from 'wxt/testing';

fakeBrowser.reset();
globalThis.browser = fakeBrowser;
globalThis.chrome = fakeBrowser;
const { executeAutoTidyBatch, recoverPendingAutoTidy } = await import('../libs/auto-tidy/executor.ts');
const { getAutoTidyLastResult } = await import('../libs/auto-tidy/journal.ts');
const { getSessions, writeSessions } = await import('../libs/saved-pages/persistence.ts');
const { createItemsSession } = await import('../libs/saved-pages/session-items.ts');
const { reconcileTaskGroup, restoreTaskGroupBindings } = await import('../libs/tab-group-sync/sync.ts');
const { AUTO_TIDY_COOLDOWN_MS, AUTO_TIDY_RUNTIME_KEY, AUTO_TIDY_PENDING_KEY, AUTO_TIDY_RESULT_KEY } = await import('../libs/auto-tidy/settings.ts');

const clone = (value) => structuredClone(value);
const savedTab = (id, url = `https://example.test/${id}`) => ({
  id, url, title: id, createdAt: 1, updatedAt: 1, tags: ['keep'], directory: null,
  taskStatus: null, taskCompletedAt: null, archivedAt: null,
});
const liveTab = (id, groupId = -1, options = {}) => ({
  id, windowId: 1, index: id, groupId, url: `https://example.test/${id}`,
  title: String(id), active: false, pinned: false, audible: false, status: 'complete', ...options,
});
const group = { id: 7, windowId: 1, title: 'Research', color: 'blue', collapsed: false };
let local, session, tabs, groups, removes, creates, failWrite, failAllQuery, afterWrite;

function reset(live = [liveTab(1)]) {
  local = {};
  session = { [AUTO_TIDY_RUNTIME_KEY]: { browserSessionId: 'browser-one' } };
  tabs = clone(live);
  groups = new Map([[group.id, clone(group)]]);
  removes = [];
  creates = [];
  failWrite = () => false;
  failAllQuery = false;
  afterWrite = () => {};
  for (const [area, getStore] of [['local', () => local], ['session', () => session]]) {
    fakeBrowser.storage[area].get = async (keys) => {
      const store = getStore();
      if (keys == null) return clone(store);
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return clone(Object.fromEntries(list.filter((key) => store[key] !== undefined).map((key) => [key, store[key]])));
    };
    fakeBrowser.storage[area].set = async (items) => {
      if (area === 'local' && failWrite(items)) throw new Error('storage unavailable');
      Object.assign(getStore(), clone(items));
      afterWrite(area, items);
    };
  }
  fakeBrowser.tabs.query = async (query) => {
    if (failAllQuery && Object.keys(query).length === 0) throw new Error('worker interrupted');
    return clone(tabs.filter((tab) => (query.windowId == null || tab.windowId === query.windowId) &&
      (query.groupId == null || tab.groupId === query.groupId)));
  };
  fakeBrowser.tabs.get = async (id) => {
    const tab = tabs.find((tab) => tab.id === id);
    if (!tab) throw new Error('missing tab');
    return clone(tab);
  };
  fakeBrowser.tabs.remove = async (ids) => {
    removes.push([...ids]);
    tabs = tabs.filter((tab) => !ids.includes(tab.id));
  };
  fakeBrowser.tabs.create = async (properties) => {
    creates.push(properties);
    const created = liveTab(100 + creates.length, -1, properties);
    tabs.push(created);
    return clone(created);
  };
  fakeBrowser.tabs.group = async ({ groupId, tabIds }) => {
    tabs.forEach((tab) => { if (tabIds.includes(tab.id)) tab.groupId = groupId; });
    return groupId;
  };
  fakeBrowser.tabGroups ??= {};
  fakeBrowser.tabGroups.query = async () => clone([...groups.values()].filter((group) =>
    tabs.some((tab) => tab.groupId === group.id)));
  fakeBrowser.tabGroups.get = async (id) => {
    if (!groups.has(id) || !tabs.some((tab) => tab.groupId === id)) throw new Error('missing group');
    return clone(groups.get(id));
  };
  fakeBrowser.tabGroups.update = async (id, changes) => {
    Object.assign(groups.get(id), changes);
    return clone(groups.get(id));
  };
}

const unit = () => ({
  key: tabs[0].groupId === -1 ? `tab:${tabs[0].id}` : `group:${tabs[0].groupId}`,
  kind: tabs[0].groupId === -1 ? 'tab' : 'group', windowId: 1, index: 0,
  title: tabs[0].groupId === -1 ? tabs[0].title : group.title,
  tabs: clone(tabs), ...(tabs[0].groupId === -1 ? {} : { group: clone(group) }),
  fingerprint: 'original', lastActivityAt: 1,
});

async function bindGroup({ ignored = false } = {}) {
  const saved = {
    id: 'saved-group', title: group.title, createdAt: 1, color: group.color, grouped: true,
    locked: true, pinned: true, restoredAt: null, archivedAt: null, taskStatus: 'doing',
    taskCompletedAt: null, tabs: tabs.slice(0, ignored ? 1 : undefined).map((tab) =>
      savedTab(`saved-${tab.id}`, tab.url)),
  };
  await writeSessions([createItemsSession('original-session', 1, [{ type: 'group', group: saved }], { title: 'Original' })]);
  session['task-group-bindings'] = {
    'original-session:saved-group': {
      sessionId: 'original-session', savedGroupId: 'saved-group', browserGroupId: 7, windowId: 1,
      savedTabIdByBrowserTabId: Object.fromEntries(tabs.slice(0, ignored ? 1 : undefined).map((tab) =>
        [tab.id, `saved-${tab.id}`])), ignoredBrowserTabIds: ignored ? [tabs[1].id] : [],
    },
  };
}

reset();
failWrite = (items) => items.sessions !== undefined;
await assert.rejects(() => executeAutoTidyBatch(1, [unit()], async () => true), /storage unavailable/);
assert.deepEqual(removes, [], 'failed saved-data write cannot close tabs');
assert.equal(local[AUTO_TIDY_PENDING_KEY].stage, 'prepared');
failWrite = () => false;
const preparedRecovery = await recoverPendingAutoTidy();
assert.equal(preparedRecovery.status, 'interrupted');
assert.equal(preparedRecovery.tabCount, 0);
assert.equal((await getSessions()).length, 0, 'prepared recovery does not invent a saved session');
assert.deepEqual(removes, [], 'prepared recovery never retries closing');
assert.deepEqual(preparedRecovery.records, []);

reset();
failWrite = (items) => items[AUTO_TIDY_PENDING_KEY]?.stage === 'closing';
await assert.rejects(() => executeAutoTidyBatch(1, [unit()], async () => true), /storage unavailable/);
assert.deepEqual(removes, []);
assert.equal(local[AUTO_TIDY_PENDING_KEY].stage, 'prepared');
assert.equal((await getSessions()).length, 1);
failWrite = () => false;
const savedBeforeStageWrite = await recoverPendingAutoTidy();
assert.equal(savedBeforeStageWrite.records.length, 1);
assert.equal(savedBeforeStageWrite.records[0].sessionId, (await getSessions())[0].id);
assert.deepEqual(removes, [], 'phase-write interruption only reports persisted records');

reset();
failWrite = (items) => items[AUTO_TIDY_RESULT_KEY] !== undefined;
await assert.rejects(() => executeAutoTidyBatch(1, [unit()], async () => true), /storage unavailable/);
assert.equal(local[AUTO_TIDY_PENDING_KEY].stage, 'closing');
assert.ok(session[AUTO_TIDY_RUNTIME_KEY].cooldownUntilByWindow['1'] > Date.now());
failWrite = () => false;
const completedRecovery = await recoverPendingAutoTidy();
assert.equal(session[AUTO_TIDY_RUNTIME_KEY].cooldownUntilByWindow['1'], completedRecovery.completedAt + AUTO_TIDY_COOLDOWN_MS);
assert.equal(local[AUTO_TIDY_PENDING_KEY], null);
assert.equal(removes.length, 1, 'finishing recovery never repeats removal');

reset([liveTab(1, 7), liveTab(2, 7)]);
await bindGroup();
const original = clone((await getSessions())[0]);
const completed = await executeAutoTidyBatch(1, [unit()], async () => true);
assert.equal(completed.status, 'completed');
assert.equal(completed.unitCount, 1);
assert.equal(completed.tabCount, 2);
let saved = await getSessions();
assert.equal(saved.length, 1, 'bound groups do not produce a duplicate session');
assert.equal(saved[0].id, original.id);
assert.equal(saved[0].items[0].group.id, original.items[0].group.id);
assert.equal(saved[0].items[0].group.locked, true);
assert.equal(saved[0].items[0].group.pinned, true, 'Bok pin state is preserved, not silently used as a browser exclusion');
assert.equal(saved[0].items[0].group.taskStatus, 'doing');
assert.deepEqual(saved[0].items[0].group.tabs.map((tab) => tab.tags), [['keep'], ['keep']]);
assert.deepEqual(session['task-group-bindings'], {});

for (const originallyBound of [true, false]) {
  reset([liveTab(1, 7), liveTab(2, 7)]);
  if (originallyBound) await bindGroup();
  fakeBrowser.tabs.remove = async (ids) => {
    removes.push([...ids]);
    tabs = tabs.filter((tab) => tab.id !== ids[0]);
    throw new Error('second tab could not close');
  };
  const result = await executeAutoTidyBatch(1, [unit()], async () => true);
  assert.equal(result.status, 'partial');
  assert.equal(result.unitCount, 0);
  assert.equal(result.tabCount, 1);
  const bindings = Object.values(session['task-group-bindings']);
  assert.equal(bindings.length, 1);
  assert.deepEqual(Object.keys(bindings[0].savedTabIdByBrowserTabId), ['2']);
  await restoreTaskGroupBindings();
  await reconcileTaskGroup(7);
  saved = await getSessions();
  assert.equal(saved[0].items[0].group.tabs.length, 2, 'partial close followed by sync preserves all saved members');
  assert.equal(creates.length, 0, 'partial close survivors do not cause closed members to be reopened');
  assert.equal(removes.length, 1, 'a failed group close is never retried');
}

for (const originallyBound of [true, false]) {
  reset([liveTab(1, 7), liveTab(2, 7)]);
  if (originallyBound) await bindGroup();
  fakeBrowser.tabs.remove = async (ids) => {
    removes.push([...ids]);
    tabs = tabs.filter((tab) => tab.id !== ids[0]);
    tabs.forEach((tab) => { tab.groupId = 17; tab.windowId = 2; });
    groups.set(17, { ...group, id: 17, windowId: 2 });
    groups.delete(7);
    throw new Error('surviving group moved while closing');
  };
  const result = await executeAutoTidyBatch(1, [unit()], async () => true);
  assert.equal(result.status, 'partial');
  const [binding] = Object.values(session['task-group-bindings']);
  assert.equal(binding.browserGroupId, 17);
  assert.equal(binding.windowId, 2);
  assert.deepEqual(Object.keys(binding.savedTabIdByBrowserTabId), ['2']);
  await restoreTaskGroupBindings();
  await reconcileTaskGroup(17);
  assert.equal((await getSessions())[0].items[0].group.tabs.length, 2);
  assert.equal(creates.length, 0, 'moving partial survivors does not reopen the closed member');
}

reset([liveTab(1, 7), liveTab(2, 7)]);
await bindGroup();
fakeBrowser.tabs.remove = async (ids) => {
  removes.push([...ids]);
  tabs = tabs.filter((tab) => tab.id !== ids[0]);
  tabs[0].groupId = 17;
  tabs[0].windowId = 2;
  tabs.push(liveTab(3, 17, { windowId: 2 }));
  groups.set(17, { ...group, id: 17, windowId: 2, title: 'Other work' });
  groups.delete(7);
  throw new Error('survivor dragged into an unrelated existing group');
};
await executeAutoTidyBatch(1, [unit()], async () => true);
assert.deepEqual(session['task-group-bindings'], {}, 'moving one member must not adopt another group');
await restoreTaskGroupBindings();
await reconcileTaskGroup(17);
assert.equal((await getSessions())[0].items[0].group.tabs.length, 2);
assert.equal((await getSessions())[0].items[0].group.title, 'Research');

reset([liveTab(1, 7), liveTab(2, 7)]);
await bindGroup({ ignored: true });
assert.equal(await executeAutoTidyBatch(1, [unit()], async () => true), null);
assert.deepEqual(removes, [], 'an ignored member protects its whole group');
assert.equal(local[AUTO_TIDY_PENDING_KEY], undefined);

reset([liveTab(1, 7), liveTab(2, 7, { url: 'chrome://settings/' })]);
assert.equal(await executeAutoTidyBatch(1, [unit()], async () => true), null);
assert.deepEqual(removes, [], 'a member that cannot be captured protects its whole group');

reset();
const changed = await executeAutoTidyBatch(1, [unit()], async () => local.sessions === undefined);
assert.equal(changed.tabCount, 0);
assert.deepEqual(removes, [], 'policy is checked again after saving');

reset();
let disabled = false;
afterWrite = (area, items) => {
  if (area === 'local' && items[AUTO_TIDY_PENDING_KEY]?.attemptedKeys.length) disabled = true;
};
await executeAutoTidyBatch(1, [unit()], async () => !disabled);
assert.deepEqual(removes, [], 'disabling while the closing journal is written cancels the close');

for (const change of [{ highlighted: true }, { pendingUrl: 'https://pending.test/' }]) {
  reset();
  afterWrite = (area, items) => {
    if (area === 'local' && items[AUTO_TIDY_PENDING_KEY]?.attemptedKeys.length) Object.assign(tabs[0], change);
  };
  await executeAutoTidyBatch(1, [unit()], async () => true);
  assert.deepEqual(removes, [], 'final capture rejects new highlight or pending navigation');
}

reset([liveTab(1, 7), liveTab(2, 7)]);
afterWrite = (area, items) => {
  if (area === 'local' && items[AUTO_TIDY_PENDING_KEY]?.attemptedKeys.length) groups.get(7).shared = true;
};
await executeAutoTidyBatch(1, [unit()], async () => true);
assert.deepEqual(removes, [], 'final group check rejects a changed sharing state');

reset([liveTab(1, 7), liveTab(2, 7)]);
afterWrite = (area, items) => {
  if (area === 'local' && items.sessions && !tabs.some((tab) => tab.id === 3)) tabs.push(liveTab(3, 7));
};
await executeAutoTidyBatch(1, [unit()], async () => true);
assert.deepEqual(removes, [], 'execution checks the entire group instead of closing the originally selected subset');

reset([liveTab(1, 7), liveTab(2, 7)]);
await bindGroup();
fakeBrowser.tabs.remove = async (ids) => {
  removes.push([...ids]);
  tabs = tabs.filter((tab) => tab.id !== ids[0]);
  failAllQuery = true;
  throw new Error('worker stopped during close');
};
await assert.rejects(() => executeAutoTidyBatch(1, [unit()], async () => true), /worker interrupted/);
assert.equal(local[AUTO_TIDY_PENDING_KEY].stage, 'closing');
const interruptedJournal = clone(local[AUTO_TIDY_PENDING_KEY]);
failAllQuery = false;
const recovered = await recoverPendingAutoTidy();
assert.equal(recovered.status, 'interrupted');
assert.equal(recovered.tabCount, 1);
assert.equal(removes.length, 1);
await reconcileTaskGroup(7);
assert.equal((await getSessions())[0].items[0].group.tabs.length, 2);
assert.equal(await recoverPendingAutoTidy(), null, 'recovery is idempotent');
assert.equal((await getAutoTidyLastResult()).operationId, recovered.operationId);

reset([liveTab(1, 7, { url: 'https://unrelated.test/' })]);
local[AUTO_TIDY_PENDING_KEY] = interruptedJournal;
session[AUTO_TIDY_RUNTIME_KEY].browserSessionId = 'different-browser';
session['task-group-bindings'] = { unrelated: { unchanged: true } };
failAllQuery = true;
const afterBrowserRestart = await recoverPendingAutoTidy();
assert.equal(afterBrowserRestart.status, 'interrupted');
assert.equal(afterBrowserRestart.tabCount, 0, 'old browser IDs cannot establish current close outcomes');
assert.deepEqual(session['task-group-bindings'], { unrelated: { unchanged: true } });
assert.deepEqual(removes, [], 'browser restart recovery cannot close tabs with reused IDs');
assert.equal((await getSessions())[0].items[0].group.tabs.length, 2);

reset();
local[AUTO_TIDY_PENDING_KEY] = { version: 99 };
await assert.rejects(() => recoverPendingAutoTidy(), /恢复记录无效/);
assert.deepEqual(local[AUTO_TIDY_PENDING_KEY], { version: 99 }, 'invalid recovery data is retained');
console.log('auto-tidy executor checks passed');
