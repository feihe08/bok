import { browser, type Browser } from 'wxt/browser';
import { collectGroupedTitles } from '../saved-pages/group-names';
import type { SavedGroup, SavedSession, SavedSessionItem } from '../saved-pages/model';
import { getSessions, writeSessions } from '../saved-pages/persistence';
import { buildSavedSessionItems } from '../saved-pages/save-tabs';
import { createItemsSession } from '../saved-pages/session-items';
import type { TaskGroupBinding } from '../tab-group-sync/model';
import {
  getTaskGroupBindingsForAutomaticSave,
  reconcileTaskGroup,
  restoreTaskGroupBindings,
  settleAutomaticallySavedGroups,
} from '../tab-group-sync/sync';
import {
  finishPendingAutoTidy,
  getPendingAutoTidy,
  writePendingAutoTidy,
  type AutoTidyPendingBatch,
} from './journal';
import type { AutoTidyResult, AutoTidyUnit } from './model';
import { AUTO_TIDY_RUNTIME_KEY } from './settings';

type CapturableTab = Browser.tabs.Tab & { id: number; url: string };

async function browserSessionId(): Promise<string | undefined> {
  const runtime = (await browser.storage.session.get(AUTO_TIDY_RUNTIME_KEY))[AUTO_TIDY_RUNTIME_KEY];
  if (!runtime || typeof runtime !== 'object') return undefined;
  const value = (runtime as Record<string, unknown>).browserSessionId;
  return typeof value === 'string' ? value : undefined;
}

function captureTabs(tabs: Browser.tabs.Tab[]): CapturableTab[] | null {
  const captured: CapturableTab[] = [];
  for (const tab of tabs) {
    const url = tab.pendingUrl || tab.url;
    if (tab.id == null || !url || !/^https?:\/\//i.test(url) || tab.incognito ||
        tab.active || tab.highlighted || tab.pinned || tab.audible || tab.pendingUrl || tab.status === 'loading') return null;
    captured.push({ ...tab, id: tab.id, url });
  }
  return captured.length > 0 ? captured : null;
}

/** Check complete membership again, independently of the activity policy callback. */
async function unchangedUnit(unit: AutoTidyUnit): Promise<boolean> {
  try {
    const current = unit.kind === 'group'
      ? await browser.tabs.query({ groupId: unit.group!.id })
      : [await browser.tabs.get(unit.tabs[0]!.id!)];
    const expected = [...unit.tabs].sort((a, b) => a.index - b.index);
    const tabs = [...current].sort((a, b) => a.index - b.index);
    if (!captureTabs(tabs) || tabs.length !== expected.length) return false;
    if (tabs.some((tab, index) => tab.id !== expected[index]!.id ||
      tab.windowId !== unit.windowId || tab.groupId !== expected[index]!.groupId ||
      (tab.pendingUrl || tab.url) !== (expected[index]!.pendingUrl || expected[index]!.url) ||
      tab.title !== expected[index]!.title)) return false;
    if (unit.kind === 'group') {
      const group = await browser.tabGroups.get(unit.group!.id);
      return group.windowId === unit.windowId && group.title === unit.group!.title &&
        group.color === unit.group!.color && group.collapsed === unit.group!.collapsed &&
        group.shared === unit.group!.shared;
    }
    return tabs[0]!.groupId == null || tabs[0]!.groupId === -1;
  } catch {
    return false;
  }
}

function snapshotItemId(item: SavedSessionItem): string {
  return item.type === 'group' ? item.group.id : item.tab.id;
}

/** Idempotently add missing records; never overwrite unrelated or newer saved data. */
async function ensureSnapshots(snapshots: SavedSession[]): Promise<void> {
  const sessions = await getSessions();
  let changed = false;
  for (const snapshot of snapshots) {
    const existing = sessions.find((session) => session.id === snapshot.id);
    if (!existing) {
      sessions.unshift(structuredClone(snapshot));
      changed = true;
      continue;
    }
    for (const item of snapshot.items) {
      const current = existing.items.find((candidate) => snapshotItemId(candidate) === snapshotItemId(item));
      if (!current) {
        existing.items.push(structuredClone(item));
        changed = true;
      } else if (item.type === 'group' && current.type === 'group') {
        const ids = new Set(current.group.tabs.map((tab) => tab.id));
        const missing = item.group.tabs.filter((tab) => !ids.has(tab.id));
        if (missing.length > 0) {
          const currentById = new Map(current.group.tabs.map((tab) => [tab.id, tab]));
          const snapshotIds = new Set(item.group.tabs.map((tab) => tab.id));
          current.group.tabs = [
            ...item.group.tabs.map((tab) => currentById.get(tab.id) ?? structuredClone(tab)),
            ...current.group.tabs.filter((tab) => !snapshotIds.has(tab.id)),
          ];
          changed = true;
        }
      }
    }
  }
  if (changed) await writeSessions(sessions);
}

function uniqueRecords(batch: AutoTidyPendingBatch) {
  return [...new Map(batch.units.map((unit) => [
    `${unit.record.sessionId}:${unit.record.groupId ?? ''}`, unit.record,
  ])).values()];
}

async function settleBatch(
  batch: AutoTidyPendingBatch,
  interrupted: boolean,
  error?: string,
): Promise<AutoTidyResult> {
  const sameSession = (await browserSessionId()) === batch.browserSessionId;
  // Never interpret browser IDs from an earlier browser session as current identities.
  const surviving = sameSession ? await browser.tabs.query({}) : null;
  if (batch.stage === 'closing') {
    await ensureSnapshots(batch.snapshots);
    if (surviving) await settleAutomaticallySavedGroups(batch.bindings, surviving);
  }
  const alive = new Set(surviving?.flatMap((tab) => tab.id == null ? [] : [tab.id]));
  const attempted = new Set(batch.attemptedKeys);
  const closedCounts = batch.units.map((unit) =>
    surviving && attempted.has(unit.key) ? unit.tabIds.filter((id) => !alive.has(id)).length : 0);
  const tabCount = closedCounts.reduce((total, count) => total + count, 0);
  const unitCount = closedCounts.filter((count, index) => count === batch.units[index]!.tabIds.length).length;
  const complete = unitCount === batch.units.length;
  let records = uniqueRecords(batch);
  if (batch.stage === 'prepared') {
    // Saving may have succeeded just before persisting the closing phase failed.
    const persisted = await getSessions();
    records = records.filter((record) => persisted.some((saved) => saved.id === record.sessionId &&
      (!record.groupId || saved.items.some((item) => item.type === 'group' && item.group.id === record.groupId))));
  }
  const result: AutoTidyResult = {
    operationId: batch.operationId,
    windowId: batch.windowId,
    completedAt: Date.now(),
    status: interrupted ? 'interrupted' : complete && !error ? 'completed' : tabCount > 0 ? 'partial' : 'failed',
    unitCount,
    tabCount,
    records,
    ...(error ? { error } : interrupted ? {
      error: sameSession ? '自动整理已中断，保存记录已保留，未继续关闭标签页' :
        '浏览器会话已改变，保存记录已保留，未使用旧标签页标识继续操作',
    } : !complete ? { error: '部分标签页状态已变化或未能关闭，保存记录已保留' } : {}),
  };
  await finishPendingAutoTidy(result);
  return result;
}

/** Must run before all queued saved-data mutations, including binding restoration. */
export async function recoverPendingAutoTidy(): Promise<AutoTidyResult | null> {
  const pending = await getPendingAutoTidy();
  return pending ? settleBatch(pending, true) : null;
}

/** Called only from the shared background mutation queue. */
export async function executeAutoTidyBatch(
  windowId: number,
  candidates: AutoTidyUnit[],
  revalidateUnit: (unit: AutoTidyUnit) => Promise<boolean>,
  mayCloseUnit: (unit: AutoTidyUnit) => boolean = () => true,
): Promise<AutoTidyResult | null> {
  if (await getPendingAutoTidy()) throw new Error('请先恢复上次自动整理');
  const sessionId = await browserSessionId();
  if (!sessionId) throw new Error('自动整理会话尚未就绪');
  // Reuse existing saved identities before constructing any new records.
  await restoreTaskGroupBindings();
  const units: AutoTidyUnit[] = [];
  const bound = new Map<string, TaskGroupBinding>();
  const usedTabIds = new Set<number>();
  for (const unit of candidates) {
    if (unit.windowId !== windowId || !captureTabs(unit.tabs) ||
        unit.tabs.some((tab) => usedTabIds.has(tab.id!)) ||
        !(await revalidateUnit(unit)) || !(await unchangedUnit(unit))) continue;
    if (unit.kind === 'group') {
      const matches = await getTaskGroupBindingsForAutomaticSave([unit.group!.id]);
      if (matches.length > 1 || matches.some((binding) => binding.ignoredBrowserTabIds.length > 0)) continue;
      if (matches.length === 1) {
        await reconcileTaskGroup(unit.group!.id);
        const refreshed = await getTaskGroupBindingsForAutomaticSave([unit.group!.id]);
        if (refreshed.length !== 1 || refreshed[0]!.ignoredBrowserTabIds.length > 0) continue;
        const binding = refreshed[0]!;
        const source = (await getSessions()).find((session) => session.id === binding.sessionId);
        const item = source?.items.find((entry) => entry.type === 'group' && entry.group.id === binding.savedGroupId);
        if (!item || item.type !== 'group' || unit.tabs.some((tab) => {
          const savedId = binding.savedTabIdByBrowserTabId[String(tab.id)];
          return !item.group.tabs.some((saved) => saved.id === savedId && saved.url === (tab.pendingUrl || tab.url));
        })) continue;
        bound.set(unit.key, binding);
      }
    }
    units.push(unit);
    unit.tabs.forEach((tab) => usedTabIds.add(tab.id!));
  }
  if (units.length === 0) return null;

  const sessions = await getSessions();
  const snapshots: SavedSession[] = [];
  for (const binding of bound.values()) {
    const source = sessions.find((session) => session.id === binding.sessionId)!;
    const group = source.items.find((item) => item.type === 'group' && item.group.id === binding.savedGroupId)!;
    const existing = snapshots.find((snapshot) => snapshot.id === source.id);
    if (existing) existing.items.push(structuredClone(group));
    else snapshots.push({ ...structuredClone(source), items: [structuredClone(group)] });
  }

  const unbound = units.filter((unit) => !bound.has(unit.key));
  const newTabs = unbound.flatMap((unit) => captureTabs(unit.tabs)!).sort((a, b) => a.index - b.index);
  const now = Date.now();
  let newSession: SavedSession | undefined;
  const newGroups = new Map<number, SavedGroup>();
  if (newTabs.length > 0) {
    const items = buildSavedSessionItems(newTabs, unbound.flatMap((unit) => unit.group ? [unit.group] : []),
      now, collectGroupedTitles(sessions));
    newSession = createItemsSession(crypto.randomUUID(), now, items, { title: '自动整理' });
    snapshots.unshift(newSession);
    let offset = 0;
    for (const item of items) {
      if (item.type === 'tab') { offset += 1; continue; }
      const tabs = newTabs.slice(offset, offset + item.group.tabs.length);
      offset += tabs.length;
      const groupId = tabs[0]!.groupId!;
      newGroups.set(groupId, item.group);
      const unit = unbound.find((candidate) => candidate.group?.id === groupId)!;
      bound.set(unit.key, {
        sessionId: newSession.id,
        savedGroupId: item.group.id,
        browserGroupId: groupId,
        windowId,
        savedTabIdByBrowserTabId: Object.fromEntries(tabs.map((tab, index) => [tab.id, item.group.tabs[index]!.id])),
        ignoredBrowserTabIds: [],
      });
    }
  }

  const pending: AutoTidyPendingBatch = {
    version: 1,
    operationId: crypto.randomUUID(),
    browserSessionId: sessionId,
    windowId,
    stage: 'prepared',
    snapshots,
    bindings: [...bound.values()],
    attemptedKeys: [],
    units: units.map((unit) => {
      const binding = bound.get(unit.key);
      return {
        key: unit.key,
        tabIds: unit.tabs.map((tab) => tab.id!),
        record: binding ? {
          sessionId: binding.sessionId, groupId: binding.savedGroupId,
          title: newGroups.get(binding.browserGroupId)?.title ?? unit.title,
        } : { sessionId: newSession!.id, title: newSession!.title },
      };
    }),
  };
  await writePendingAutoTidy(pending);
  await ensureSnapshots(snapshots);
  pending.stage = 'closing';
  await writePendingAutoTidy(pending);

  let error: string | undefined;
  for (const unit of units) {
    try {
      if (!(await revalidateUnit(unit)) || !(await unchangedUnit(unit))) continue;
      pending.attemptedKeys.push(unit.key);
      await writePendingAutoTidy(pending);
      if (!(await revalidateUnit(unit)) || !(await unchangedUnit(unit))) continue;
      if (!mayCloseUnit(unit)) continue;
      await browser.tabs.remove(unit.tabs.map((tab) => tab.id!));
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      break;
    }
  }
  return settleBatch(pending, false, error);
}
