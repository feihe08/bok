import type { Browser } from 'wxt/browser';
import type {
  AutoTidyPreview, AutoTidyRuntimeState, AutoTidySettings,
  AutoTidySkipReason, AutoTidyUnit, AutoTidyWindowPreview,
} from './model';

function isWebPage(tab: Browser.tabs.Tab): boolean {
  if (!tab.url) return false;
  try {
    const url = new URL(tab.url);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function observedTime(value: number, now: number): number {
  return Number.isFinite(value) && value >= 0 && value <= now ? value : now;
}

function protectionReason(unit: AutoTidyUnit): AutoTidySkipReason | null {
  if ((unit.kind === 'group' && !unit.group) || unit.tabs.some((tab) =>
    !isWebPage(tab) || !Number.isSafeInteger(tab.id) || Number(tab.id) < 0)) {
    return 'unsupported';
  }
  if (unit.tabs.some((tab) => tab.active || tab.highlighted)) return 'active';
  if (unit.tabs.some((tab) => tab.pinned)) return 'pinned';
  if (unit.tabs.some((tab) => tab.audible)) return 'audible';
  if (unit.tabs.some((tab) => tab.status === 'loading' || tab.pendingUrl)) return 'loading';
  return null;
}

export function planAutoTidy(
  tabs: Browser.tabs.Tab[],
  groups: Browser.tabGroups.TabGroup[],
  state: AutoTidyRuntimeState,
  settings: AutoTidySettings,
  now: number,
): {
  preview: AutoTidyPreview;
  candidates: AutoTidyUnit[];
  nextState: AutoTidyRuntimeState;
} {
  if (!Number.isFinite(now) || now < 0) throw new Error('Invalid auto tidy evaluation time');
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const members = new Map<string, Browser.tabs.Tab[]>();
  for (const tab of tabs) {
    if (tab.incognito || !Number.isSafeInteger(tab.windowId) || tab.windowId < 0) continue;
    const key = tab.groupId >= 0
      ? `group:${tab.groupId}`
      : `tab:${tab.id ?? `missing:${tab.windowId}:${tab.index}`}`;
    const bucket = members.get(key) ?? [];
    bucket.push(tab);
    members.set(key, bucket);
  }

  const nextState: AutoTidyRuntimeState = {
    browserSessionId: state.browserSessionId,
    units: {},
    cooldownUntilByWindow: { ...state.cooldownUntilByWindow },
  };
  const windows = new Map<number, Array<{ unit: AutoTidyUnit; reason: AutoTidySkipReason | null }>>();
  for (const [key, memberTabs] of members) {
    if (!memberTabs.some(isWebPage)) continue;
    memberTabs.sort((left, right) => left.index - right.index);
    const first = memberTabs[0];
    const kind = first.groupId >= 0 ? 'group' : 'tab';
    const metadata = kind === 'group' ? groupById.get(first.groupId) : undefined;
    const group = metadata?.windowId === first.windowId ? metadata : undefined;
    const fingerprint = JSON.stringify([
      kind,
      first.windowId,
      kind === 'group' ? [group?.title, group?.color, group?.collapsed, group?.shared] : null,
      memberTabs.map((tab) => [tab.id, tab.url, tab.pinned]),
    ]);
    const previous = state.units[key];
    let lastActivityAt = previous?.fingerprint === fingerprint
      ? observedTime(previous.lastActivityAt, now)
      : now;
    for (const tab of memberTabs) {
      if (tab.lastAccessed !== undefined) {
        lastActivityAt = Math.max(lastActivityAt, observedTime(tab.lastAccessed, now));
      }
    }
    const unit: AutoTidyUnit = {
      key, kind, windowId: first.windowId, index: first.index,
      title: kind === 'group' ? group?.title || '未命名标签组' : first.title || first.url || '',
      tabs: memberTabs, group, fingerprint, lastActivityAt,
    };
    const protectedReason = protectionReason(unit);
    // Protected work begins its idle period only after its protection ends.
    if (protectedReason) unit.lastActivityAt = now;
    const reason = protectedReason ??
      (now - unit.lastActivityAt < settings.idleMinutes * 60_000 ? 'recent' : null);
    nextState.units[key] = {
      fingerprint, lastActivityAt: unit.lastActivityAt, windowId: unit.windowId,
      tabIds: memberTabs.flatMap((tab) => tab.id === undefined ? [] : [tab.id]),
    };
    const windowUnits = windows.get(unit.windowId) ?? [];
    windowUnits.push({ unit, reason });
    windows.set(unit.windowId, windowUnits);
  }

  const candidates: AutoTidyUnit[] = [];
  const preview: AutoTidyPreview = { evaluatedAt: now, windows: [] };
  for (const [windowId, units] of [...windows].sort(([left], [right]) => left - right)) {
    const storedCooldown = state.cooldownUntilByWindow[String(windowId)];
    const cooldownUntil = Number.isFinite(storedCooldown) && storedCooldown >= 0 ? storedCooldown : 0;
    const windowPreview: AutoTidyWindowPreview = {
      windowId, unitCount: units.length, thresholdExceeded: units.length > settings.threshold,
      cooldownUntil, selected: [], skipped: [],
    };
    for (const { unit, reason } of units) {
      if (!reason) continue;
      let skipped = windowPreview.skipped.find((entry) => entry.reason === reason);
      if (!skipped) {
        skipped = { reason, unitCount: 0, tabCount: 0 };
        windowPreview.skipped.push(skipped);
      }
      skipped.unitCount += 1;
      skipped.tabCount += unit.tabs.length;
    }
    if (windowPreview.thresholdExceeded && cooldownUntil <= now) {
      const selected = units.filter(({ reason }) => !reason).map(({ unit }) => unit)
        .sort((left, right) => left.lastActivityAt - right.lastActivityAt || left.index - right.index)
        .slice(0, settings.batchSize);
      candidates.push(...selected);
      windowPreview.selected = selected.map((unit) => ({
        key: unit.key, kind: unit.kind, title: unit.title,
        tabCount: unit.tabs.length, lastActivityAt: unit.lastActivityAt,
      }));
    }
    preview.windows.push(windowPreview);
  }
  return { preview, candidates, nextState };
}
