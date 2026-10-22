import { browser } from 'wxt/browser';
import type { SavedSession } from '../saved-pages/model';
import type { TaskGroupBinding } from '../tab-group-sync/model';
import type { AutoTidyRecordReference, AutoTidyResult } from './model';
import {
  AUTO_TIDY_COOLDOWN_MS, AUTO_TIDY_PENDING_KEY, AUTO_TIDY_RESULT_KEY, AUTO_TIDY_RUNTIME_KEY,
} from './settings';

export interface AutoTidyPendingUnit {
  key: string;
  tabIds: number[];
  record: AutoTidyRecordReference;
}

export interface AutoTidyPendingBatch {
  version: 1;
  operationId: string;
  browserSessionId: string;
  windowId: number;
  stage: 'prepared' | 'closing';
  snapshots: SavedSession[];
  bindings: TaskGroupBinding[];
  units: AutoTidyPendingUnit[];
  attemptedKeys: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isTimestamp = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value);
const isNullableTimestamp = (value: unknown): boolean => value === null || isTimestamp(value);
const isTaskStatus = (value: unknown): boolean => value === null ||
  (typeof value === 'string' && ['todo', 'doing', 'done'].includes(value));
const isState = (value: Record<string, unknown>): boolean =>
  typeof value.title === 'string' && typeof value.locked === 'boolean' &&
  typeof value.pinned === 'boolean' && isNullableTimestamp(value.restoredAt) &&
  isNullableTimestamp(value.archivedAt) && isTaskStatus(value.taskStatus) &&
  isNullableTimestamp(value.taskCompletedAt);
const isTab = (value: unknown): boolean => isRecord(value) && isId(value.id) &&
  typeof value.url === 'string' && typeof value.title === 'string' &&
  (value.favIconUrl === undefined || typeof value.favIconUrl === 'string') &&
  isTimestamp(value.createdAt) && isTimestamp(value.updatedAt) &&
  Array.isArray(value.tags) && value.tags.every((tag) => typeof tag === 'string') &&
  (value.directory === null || (Array.isArray(value.directory) && value.directory.length > 0 &&
    value.directory.every((part) => typeof part === 'string'))) &&
  isTaskStatus(value.taskStatus) && isNullableTimestamp(value.taskCompletedAt) &&
  isNullableTimestamp(value.archivedAt);
const isReference = (value: unknown): boolean => isRecord(value) && isId(value.sessionId) &&
  (value.groupId === undefined || isId(value.groupId)) && typeof value.title === 'string';

function isSnapshot(value: unknown): value is SavedSession {
  if (!isRecord(value) || !isId(value.id) || !isTimestamp(value.createdAt) ||
      !isState(value) || !Array.isArray(value.items)) return false;
  return value.items.every((item) => isRecord(item) && (item.type === 'tab'
    ? isTab(item.tab)
    : item.type === 'group' && isRecord(item.group) && isId(item.group.id) &&
      isState(item.group) && isTimestamp(item.group.createdAt) && item.group.grouped === true &&
      (item.group.color === undefined || ['blue', 'cyan', 'green', 'grey', 'orange', 'pink', 'purple', 'red', 'yellow'].includes(String(item.group.color))) &&
      Array.isArray(item.group.tabs) && item.group.tabs.every(isTab)));
}

function isPendingBatch(value: unknown): value is AutoTidyPendingBatch {
  if (!isRecord(value) || value.version !== 1 || !isId(value.operationId) ||
      !isId(value.browserSessionId) || !Number.isSafeInteger(value.windowId) ||
      !['prepared', 'closing'].includes(String(value.stage)) ||
      !Array.isArray(value.snapshots) || !value.snapshots.every(isSnapshot) ||
      !Array.isArray(value.bindings) || !Array.isArray(value.units) ||
      !Array.isArray(value.attemptedKeys) || !value.attemptedKeys.every(isId)) return false;
  return value.units.every((unit) => isRecord(unit) && isId(unit.key) &&
    Array.isArray(unit.tabIds) && unit.tabIds.length > 0 && unit.tabIds.every(Number.isSafeInteger) &&
    isReference(unit.record)) &&
    value.bindings.every((binding) => isRecord(binding) && isId(binding.sessionId) &&
      isId(binding.savedGroupId) && Number.isSafeInteger(binding.browserGroupId) &&
      Number.isSafeInteger(binding.windowId) && isRecord(binding.savedTabIdByBrowserTabId) &&
      Object.entries(binding.savedTabIdByBrowserTabId).every(([id, savedId]) =>
        Number.isSafeInteger(Number(id)) && isId(savedId)) &&
      Array.isArray(binding.ignoredBrowserTabIds) && binding.ignoredBrowserTabIds.length === 0);
}

export async function getPendingAutoTidy(): Promise<AutoTidyPendingBatch | null> {
  const value = (await browser.storage.local.get(AUTO_TIDY_PENDING_KEY))[AUTO_TIDY_PENDING_KEY];
  if (value == null) return null;
  // A broken journal blocks closing and synchronization instead of discarding recovery data.
  if (!isPendingBatch(value)) throw new Error('自动整理恢复记录无效，已暂停整理并保留原始记录');
  return value;
}

export async function writePendingAutoTidy(batch: AutoTidyPendingBatch): Promise<void> {
  await browser.storage.local.set({ [AUTO_TIDY_PENDING_KEY]: batch });
}

export async function finishPendingAutoTidy(result: AutoTidyResult): Promise<void> {
  const runtime = (await browser.storage.session.get(AUTO_TIDY_RUNTIME_KEY))[AUTO_TIDY_RUNTIME_KEY];
  if (!isRecord(runtime) || !isId(runtime.browserSessionId)) throw new Error('自动整理会话尚未就绪');
  // Persist cooldown before clearing the journal, so a worker restart cannot skip it.
  await browser.storage.session.set({
    [AUTO_TIDY_RUNTIME_KEY]: {
      ...runtime,
      cooldownUntilByWindow: {
        ...(isRecord(runtime.cooldownUntilByWindow) ? runtime.cooldownUntilByWindow : {}),
        [result.windowId]: result.completedAt + AUTO_TIDY_COOLDOWN_MS,
      },
    },
  });
  await browser.storage.local.set({
    [AUTO_TIDY_RESULT_KEY]: result,
    [AUTO_TIDY_PENDING_KEY]: null,
  });
}

export async function getAutoTidyLastResult(): Promise<AutoTidyResult | null> {
  const value = (await browser.storage.local.get(AUTO_TIDY_RESULT_KEY))[AUTO_TIDY_RESULT_KEY];
  if (!isRecord(value) || !isId(value.operationId) || !Number.isSafeInteger(value.windowId) ||
      !Number.isFinite(value.completedAt) || !Number.isSafeInteger(value.unitCount) ||
      !Number.isSafeInteger(value.tabCount) || !Array.isArray(value.records) ||
      !value.records.every(isReference) || (value.error !== undefined && typeof value.error !== 'string') ||
      !['completed', 'partial', 'failed', 'interrupted'].includes(String(value.status))) return null;
  return value as unknown as AutoTidyResult;
}
