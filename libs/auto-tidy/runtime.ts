import { browser } from 'wxt/browser';
import type {
  AutoTidyCommand,
} from './messages';
import type {
  AutoTidyPreview, AutoTidyResult, AutoTidyRuntimeState, AutoTidySettings,
  AutoTidyState, AutoTidyUnit,
} from './model';
import {
  AUTO_TIDY_COOLDOWN_MS, AUTO_TIDY_RUNTIME_KEY,
  getAutoTidySettings, setAutoTidySettings,
} from './settings';
import { planAutoTidy } from './planner';
import { executeAutoTidyBatch } from './executor';
import { getAutoTidyLastResult } from './journal';

export const AUTO_TIDY_ALARM = 'bok-auto-tidy';
const tabActivity = new Map<number, number>();
const groupActivity = new Map<number, number>();
let trackingEnabled: boolean | undefined;
let stopRequested = false;
let stopVersion = 0;
let observationQueued = false;

type Enqueue = (operation: () => Promise<void>) => Promise<void>;

function emptyRuntime(): AutoTidyRuntimeState {
  return { browserSessionId: crypto.randomUUID(), units: {}, cooldownUntilByWindow: {} };
}

async function readRuntime(): Promise<AutoTidyRuntimeState | null> {
  const value = (await browser.storage.session.get(AUTO_TIDY_RUNTIME_KEY))[AUTO_TIDY_RUNTIME_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const stored = value as Record<string, unknown>;
  if (typeof stored.browserSessionId !== 'string' || !stored.browserSessionId ||
      !stored.units || typeof stored.units !== 'object' || Array.isArray(stored.units) ||
      !stored.cooldownUntilByWindow || typeof stored.cooldownUntilByWindow !== 'object') return null;
  const units: AutoTidyRuntimeState['units'] = {};
  for (const [key, entry] of Object.entries(stored.units)) {
    if (entry && typeof entry === 'object' && typeof entry.fingerprint === 'string' &&
        typeof entry.lastActivityAt === 'number' && Number.isSafeInteger(entry.windowId) &&
        Array.isArray(entry.tabIds) && entry.tabIds.every(Number.isSafeInteger)) units[key] = entry;
  }
  const cooldownUntilByWindow: Record<string, number> = {};
  for (const [key, timestamp] of Object.entries(stored.cooldownUntilByWindow)) {
    if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp >= 0) {
      cooldownUntilByWindow[key] = timestamp;
    }
  }
  return { browserSessionId: stored.browserSessionId, units, cooldownUntilByWindow };
}

export async function ensureAutoTidyRuntime(): Promise<void> {
  if (!(await readRuntime())) {
    await browser.storage.session.set({ [AUTO_TIDY_RUNTIME_KEY]: emptyRuntime() });
  }
}

export function requestAutoTidyStop(): void {
  stopRequested = true;
  stopVersion += 1;
}

export function getAutoTidyStopVersion(): number {
  return stopVersion;
}

export async function recordAutoTidyCooldown(result: AutoTidyResult): Promise<void> {
  const state = await readRuntime();
  if (!state) return;
  state.cooldownUntilByWindow[String(result.windowId)] = result.completedAt + AUTO_TIDY_COOLDOWN_MS;
  await browser.storage.session.set({ [AUTO_TIDY_RUNTIME_KEY]: state });
}

async function evaluate(persist: boolean, revalidateWindowId?: number) {
  const [settings, stored, tabs, groups] = await Promise.all([
    getAutoTidySettings(), readRuntime(),
    browser.tabs.query({ windowType: 'normal' }), browser.tabGroups.query({}),
  ]);
  const state = stored ?? emptyRuntime();
  const capturedTabs = new Map(tabActivity);
  const capturedGroups = new Map(groupActivity);
  for (const [key, unit] of Object.entries(state.units)) {
    const lastEvent = Math.max(
      key.startsWith('group:') ? (capturedGroups.get(Number(key.slice(6))) ?? 0) : 0,
      ...unit.tabIds.map((id) => capturedTabs.get(id) ?? 0),
    );
    if (lastEvent > unit.lastActivityAt) unit.lastActivityAt = lastEvent;
  }
  const evaluationState = revalidateWindowId === undefined ? state : {
    ...state,
    cooldownUntilByWindow: { ...state.cooldownUntilByWindow, [revalidateWindowId]: 0 },
  };
  const limits = revalidateWindowId === undefined ? settings : {
    ...settings, threshold: 0, batchSize: Number.MAX_SAFE_INTEGER,
  };
  const plan = planAutoTidy(tabs, groups, evaluationState, limits, Date.now());
  if (persist) {
    plan.nextState.cooldownUntilByWindow = state.cooldownUntilByWindow;
    await browser.storage.session.set({ [AUTO_TIDY_RUNTIME_KEY]: plan.nextState });
    for (const [id, timestamp] of capturedTabs) {
      if (tabActivity.get(id) === timestamp) tabActivity.delete(id);
    }
    for (const [id, timestamp] of capturedGroups) {
      if (groupActivity.get(id) === timestamp) groupActivity.delete(id);
    }
  }
  return { ...plan, settings };
}

export async function previewAutoTidy(): Promise<AutoTidyPreview> {
  return (await evaluate(false)).preview;
}

export async function observeAutoTidy(): Promise<void> {
  if (trackingEnabled) await evaluate(true);
}

/** Record events immediately, even while a save is awaiting storage or Chrome. */
export function noteAutoTidyActivity(
  enqueue: Enqueue,
  event: { tabId?: number; groupId?: number },
): void {
  if (trackingEnabled === false) return;
  const now = Date.now();
  if (event.tabId !== undefined) tabActivity.set(event.tabId, now);
  if (event.groupId !== undefined && event.groupId >= 0) groupActivity.set(event.groupId, now);
  if (trackingEnabled === undefined || observationQueued) return;
  observationQueued = true;
  void enqueue(async () => {
    observationQueued = false;
    await observeAutoTidy();
  }).catch((error) => {
    observationQueued = false;
    console.error('[bok] failed to record automatic tidy activity', error);
  });
}

export async function initializeAutoTidy(): Promise<void> {
  const settings = await getAutoTidySettings();
  trackingEnabled = settings.enabled;
  if (!settings.enabled) stopRequested = true;
  if (settings.enabled) {
    if (!(await browser.alarms.get(AUTO_TIDY_ALARM))) {
      await browser.alarms.create(AUTO_TIDY_ALARM, { periodInMinutes: 1 });
    }
    await observeAutoTidy();
  } else {
    tabActivity.clear();
    groupActivity.clear();
    await browser.alarms.clear(AUTO_TIDY_ALARM);
  }
}

export async function getAutoTidyState(): Promise<AutoTidyState> {
  const [settings, lastRun] = await Promise.all([getAutoTidySettings(), getAutoTidyLastResult()]);
  return { settings, lastRun };
}

export async function updateAutoTidySettings(
  settings: AutoTidySettings, requestedAtStopVersion = stopVersion,
): Promise<AutoTidyState> {
  const previous = await getAutoTidySettings();
  await setAutoTidySettings(settings);
  if (!previous.enabled && settings.enabled) {
    const state = (await readRuntime()) ?? emptyRuntime();
    state.units = {};
    state.cooldownUntilByWindow = {};
    tabActivity.clear();
    groupActivity.clear();
    await browser.storage.session.set({ [AUTO_TIDY_RUNTIME_KEY]: state });
  }
  if (settings.enabled && requestedAtStopVersion === stopVersion) stopRequested = false;
  await initializeAutoTidy();
  return getAutoTidyState();
}

export async function executeAutoTidyCommand(
  command: AutoTidyCommand, requestedAtStopVersion = stopVersion,
): Promise<AutoTidyState | AutoTidyPreview> {
  if (command.type === 'bok/preview-auto-tidy') return previewAutoTidy();
  if (command.type === 'bok/set-auto-tidy-settings') return updateAutoTidySettings(command.settings, requestedAtStopVersion);
  return getAutoTidyState();
}

export async function runAutoTidy(): Promise<void> {
  if (stopRequested || !(await getAutoTidySettings()).enabled) return;
  const initial = await evaluate(true);
  for (const window of initial.preview.windows) {
    const selected = initial.candidates.filter((unit) => unit.windowId === window.windowId);
    if (selected.length === 0) continue;
    const mayClose = (unit: AutoTidyUnit) => !stopRequested && Math.max(
      unit.group ? (groupActivity.get(unit.group.id) ?? 0) : 0,
      ...unit.tabs.map((tab) => tabActivity.get(tab.id!) ?? 0),
    ) <= unit.lastActivityAt;
    const revalidate = async (unit: AutoTidyUnit) => {
      if (!mayClose(unit)) return false;
      const current = await evaluate(true, unit.windowId);
      if (!current.settings.enabled || !mayClose(unit) ||
          current.settings.threshold !== initial.settings.threshold ||
          current.settings.batchSize !== initial.settings.batchSize ||
          current.settings.idleMinutes !== initial.settings.idleMinutes) return false;
      return current.candidates.some((candidate) => candidate.key === unit.key &&
        candidate.windowId === unit.windowId && candidate.fingerprint === unit.fingerprint &&
        candidate.lastActivityAt <= unit.lastActivityAt);
    };
    const result = await executeAutoTidyBatch(window.windowId, selected, revalidate, mayClose);
    if (result) await recordAutoTidyCooldown(result);
  }
}
