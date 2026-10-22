import assert from 'node:assert/strict';
import { planAutoTidy } from '../libs/auto-tidy/planner.ts';

const START = 1_800_000_000_000;
const IDLE = 30 * 60_000;
const settings = { enabled: true, threshold: 30, batchSize: 10, idleMinutes: 30 };
const emptyState = () => ({ browserSessionId: 'session-1', units: {}, cooldownUntilByWindow: {} });
const tab = (id, changes = {}) => ({
  id, windowId: 1, index: id, groupId: -1,
  url: `https://example.com/${id}`, title: `Page ${id}`,
  active: false, highlighted: false, pinned: false, audible: false,
  status: 'complete', incognito: false, lastAccessed: START - IDLE,
  ...changes,
});
const group = (id, changes = {}) => ({
  id, windowId: 1, title: `Group ${id}`, color: 'blue', collapsed: false, shared: false,
  ...changes,
});
const manyTabs = (count = 31, changes = {}) => Array.from({ length: count }, (_, i) => tab(i + 1, changes));
const observe = (tabs, groups = [], options = settings) =>
  planAutoTidy(tabs, groups, emptyState(), options, START).nextState;
const ready = (tabs, groups = [], options = settings) =>
  planAutoTidy(tabs, groups, observe(tabs, groups, options), options, START + IDLE);
const selectedKeys = (result) => result.candidates.map((unit) => unit.key);
let checks = 0;
function check(name, run) {
  run();
  checks += 1;
  console.log(`PASS ${name}`);
}

check('threshold is strictly greater than 30; batch is at most 10', () => {
  assert.equal(ready(manyTabs(30)).candidates.length, 0);
  const result = ready(manyTabs());
  assert.equal(result.preview.windows[0].unitCount, 31);
  assert.deepEqual(selectedKeys(result), Array.from({ length: 10 }, (_, i) => `tab:${i + 1}`));
});

check('50 grouped pages count as one unit and are never split', () => {
  const tabs = [
    ...Array.from({ length: 50 }, (_, i) => tab(i + 1, { groupId: 1 })),
    ...Array.from({ length: 30 }, (_, i) => tab(i + 51)),
  ];
  const result = ready(tabs, [group(1)]);
  assert.equal(result.preview.windows[0].unitCount, 31);
  assert.equal(result.candidates.length, 10);
  assert.equal(result.candidates[0].kind, 'group');
  assert.equal(result.candidates[0].tabs.length, 50);
  assert.equal(result.preview.windows[0].selected[0].tabCount, 50);
});

check('25 independent pages and 6 groups are exactly 31 units', () => {
  const groups = Array.from({ length: 6 }, (_, i) => group(i + 1));
  const tabs = [...manyTabs(25), ...groups.flatMap((entry, i) => [
    tab(100 + i * 2, { groupId: entry.id }), tab(101 + i * 2, { groupId: entry.id }),
  ])];
  assert.equal(ready(tabs, groups).preview.windows[0].unitCount, 31);
});

for (const [reason, changes] of [
  ['active', { active: true }],
  ['active', { highlighted: true }],
  ['pinned', { pinned: true }],
  ['audible', { audible: true }],
  ['loading', { status: 'loading' }],
  ['loading', { pendingUrl: 'https://example.com/loading' }],
  ['unsupported', { url: 'chrome://settings/' }],
]) {
  check(`one ${reason} member protects its complete group: ${JSON.stringify(changes)}`, () => {
    const tabs = [...manyTabs(), tab(100, { groupId: 1 }), tab(101, { groupId: 1, ...changes })];
    const result = ready(tabs, [group(1)]);
    assert.equal(result.preview.windows[0].unitCount, 32);
    assert.ok(!selectedKeys(result).includes('group:1'));
    assert.deepEqual(result.preview.windows[0].skipped.find((entry) => entry.reason === reason), {
      reason, unitCount: 1, tabCount: 2,
    });
  });
}

check('only supported pages count; incognito is excluded', () => {
  const tabs = [
    ...manyTabs(30),
    tab(101, { url: 'chrome-extension://bok/saved.html' }),
    tab(102, { url: 'chrome://newtab/' }),
    tab(103, { url: 'not-a-url' }),
    tab(104, { url: 'file:///tmp/example.html' }),
    tab(105, { incognito: true }),
    tab(106, { groupId: 1, url: 'chrome://settings/' }),
  ];
  const result = ready(tabs, [group(1)]);
  assert.equal(result.preview.windows[0].unitCount, 30);
  assert.equal(result.candidates.length, 0);
});

check('missing or wrong-window group metadata protects the whole group', () => {
  const tabs = [...manyTabs(), tab(100, { groupId: 1 })];
  for (const groups of [[], [group(1, { windowId: 2 })]]) {
    const result = ready(tabs, groups);
    assert.equal(result.preview.windows[0].unitCount, 32);
    assert.ok(!selectedKeys(result).includes('group:1'));
    assert.equal(result.preview.windows[0].skipped.find((entry) => entry.reason === 'unsupported').unitCount, 1);
  }
});

check('idle boundary includes exactly 30 minutes', () => {
  const tabs = manyTabs();
  const state = observe(tabs);
  assert.equal(planAutoTidy(tabs, [], state, settings, START + IDLE - 1).candidates.length, 0);
  assert.equal(planAutoTidy(tabs, [], state, settings, START + IDLE).candidates.length, 10);
});

check('first observation protects old browser tabs for a full idle period', () => {
  const result = planAutoTidy(manyTabs(), [], emptyState(), settings, START);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.nextState.units['tab:1'].lastActivityAt, START);
});

check('new and reopened tabs do not inherit old activity', () => {
  const tabs = manyTabs();
  const state = observe(tabs);
  const changed = [tab(99, { index: 1 }), ...tabs.slice(1)];
  const result = planAutoTidy(changed, [], state, settings, START + IDLE);
  assert.ok(!selectedKeys(result).includes('tab:99'));
  assert.equal(result.nextState.units['tab:99'].lastActivityAt, START + IDLE);
  assert.equal(result.nextState.units['tab:1'], undefined);
});

check('latest activity controls candidate order independently of tab order', () => {
  const tabs = manyTabs();
  const state = observe(tabs);
  state.units['tab:1'].lastActivityAt = START + 1000;
  state.units['tab:2'].lastActivityAt = START + 2000;
  const result = planAutoTidy(tabs, [], state, settings, START + IDLE + 2000);
  assert.equal(result.candidates[0].key, 'tab:3');
  assert.ok(!selectedKeys(result).includes('tab:1'));
});

check('viewing any group member resets the entire group idle period', () => {
  const tabs = [...manyTabs(), tab(100, { groupId: 1 }), tab(101, { groupId: 1 })];
  const groups = [group(1)];
  const state = observe(tabs, groups);
  const changed = tabs.map((entry) => entry.id === 101 ? { ...entry, lastAccessed: START + 1 } : entry);
  const result = planAutoTidy(changed, groups, state, { ...settings, batchSize: 100 }, START + IDLE);
  assert.ok(!selectedKeys(result).includes('group:1'));
  assert.equal(result.nextState.units['group:1'].lastActivityAt, START + 1);
});

check('membership, URL, relative order and metadata changes reset group activity', () => {
  const tabs = [...manyTabs(), tab(100, { groupId: 1 }), tab(101, { groupId: 1 })];
  const groups = [group(1)];
  const state = observe(tabs, groups);
  const cases = [
    [[...tabs, tab(102, { groupId: 1 })], groups],
    [tabs.filter((entry) => entry.id !== 101), groups],
    [tabs.map((entry) => entry.id === 101 ? { ...entry, url: 'https://example.com/changed' } : entry), groups],
    [tabs.map((entry) => entry.id === 101 ? { ...entry, index: 99 } : entry), groups],
    [tabs, [group(1, { title: 'Renamed' })]],
    [tabs, [group(1, { color: 'red' })]],
    [tabs, [group(1, { collapsed: true })]],
  ];
  for (const [changedTabs, changedGroups] of cases) {
    const result = planAutoTidy(changedTabs, changedGroups, state, { ...settings, batchSize: 100 }, START + IDLE);
    assert.ok(!selectedKeys(result).includes('group:1'));
    assert.equal(result.nextState.units['group:1'].lastActivityAt, START + IDLE);
  }
});

check('passive absolute index shifts preserve candidate fingerprints', () => {
  const tabs = [...manyTabs(), tab(100, { groupId: 1 }), tab(101, { groupId: 1 })];
  const groups = [group(1)];
  const state = observe(tabs, groups);
  const changed = tabs.slice(1).map((entry) => ({ ...entry, index: entry.index - 1 }));
  const result = planAutoTidy(changed, groups, state, { ...settings, batchSize: 100 }, START + IDLE);
  assert.equal(result.nextState.units['group:1'].fingerprint, state.units['group:1'].fingerprint);
  assert.ok(selectedKeys(result).includes('group:1'));
});

check('page title and favicon updates do not reset activity', () => {
  const tabs = [...manyTabs(), tab(100, { groupId: 1 })];
  const groups = [group(1)];
  const state = observe(tabs, groups);
  const changed = tabs.map((entry) => ({ ...entry, title: '(1) New notification', favIconUrl: 'https://example.com/new.png' }));
  const result = planAutoTidy(changed, groups, state, { ...settings, batchSize: 100 }, START + IDLE);
  assert.equal(result.candidates.length, 32);
  assert.equal(result.nextState.units['tab:1'].lastActivityAt, START);
  assert.equal(result.nextState.units['group:1'].lastActivityAt, START);
});

check('threshold, batch limit and cooldown are per window', () => {
  const tabs = [
    ...manyTabs(30),
    ...manyTabs(31, { windowId: 2 }).map((entry) => ({ ...entry, id: entry.id + 100 })),
    ...manyTabs(31, { windowId: 3 }).map((entry) => ({ ...entry, id: entry.id + 200 })),
  ];
  const state = observe(tabs);
  state.cooldownUntilByWindow['3'] = START + IDLE + 1;
  const result = planAutoTidy(tabs, [], state, settings, START + IDLE);
  assert.equal(result.candidates.length, 10);
  assert.ok(result.candidates.every((unit) => unit.windowId === 2));
  assert.deepEqual(result.preview.windows.map((entry) => entry.selected.length), [0, 10, 0]);
  const expired = planAutoTidy(tabs, [], state, settings, START + IDLE + 1);
  assert.equal(expired.candidates.length, 20);
});

check('moving a group across windows resets activity', () => {
  const tabs = [...manyTabs(), tab(100, { groupId: 1 })];
  const groups = [group(1)];
  const state = observe(tabs, groups);
  const moved = tabs.map((entry) => entry.groupId === 1 ? { ...entry, windowId: 2 } : entry);
  const result = planAutoTidy(moved, [group(1, { windowId: 2 })], state, settings, START + IDLE);
  assert.equal(result.nextState.units['group:1'].lastActivityAt, START + IDLE);
  assert.equal(result.nextState.units['group:1'].windowId, 2);
});

check('missing lastAccessed uses observation; malformed or future times never select early', () => {
  const tabs = manyTabs().map(({ lastAccessed, ...entry }) => entry);
  assert.equal(ready(tabs).candidates.length, 10);
  for (const invalid of [NaN, Infinity, -1, START + IDLE + 1000]) {
    const state = observe(tabs);
    state.units['tab:1'].lastActivityAt = invalid;
    const result = planAutoTidy(tabs, [], state, { ...settings, batchSize: 100 }, START + IDLE);
    assert.ok(!selectedKeys(result).includes('tab:1'));
    const withInvalidNativeTime = tabs.map((entry) => entry.id === 1 ? { ...entry, lastAccessed: invalid } : entry);
    const nativeResult = planAutoTidy(withInvalidNativeTime, [], observe(tabs), { ...settings, batchSize: 100 }, START + IDLE);
    assert.ok(!selectedKeys(nativeResult).includes('tab:1'));
  }
});

check('clearing a protection starts a new idle period', () => {
  const tabs = manyTabs().map((entry) => entry.id === 1 ? { ...entry, audible: true } : entry);
  const observed = observe(tabs);
  const playing = planAutoTidy(tabs, [], observed, settings, START + IDLE);
  const silent = tabs.map((entry) => ({ ...entry, audible: false }));
  const immediately = planAutoTidy(silent, [], playing.nextState, { ...settings, batchSize: 100 }, START + IDLE + 1);
  assert.ok(!selectedKeys(immediately).includes('tab:1'));
  const later = planAutoTidy(silent, [], immediately.nextState, { ...settings, batchSize: 100 }, START + IDLE * 2);
  assert.ok(selectedKeys(later).includes('tab:1'));
});

check('disabled settings still allow read-only preview; inputs remain unchanged', () => {
  const tabs = manyTabs();
  const state = observe(tabs);
  state.cooldownUntilByWindow['5'] = START + IDLE;
  const before = JSON.stringify({ tabs, state });
  for (const entry of tabs) Object.freeze(entry);
  Object.freeze(tabs);
  const result = planAutoTidy(tabs, [], state, { ...settings, enabled: false }, START + IDLE);
  assert.equal(result.candidates.length, 10);
  assert.equal(JSON.stringify({ tabs, state }), before);
  assert.equal(result.nextState.browserSessionId, state.browserSessionId);
  assert.deepEqual(result.nextState.cooldownUntilByWindow, state.cooldownUntilByWindow);
});

console.log(`Auto tidy planner checks passed (${checks} cases).`);
