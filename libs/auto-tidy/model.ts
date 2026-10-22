import type { Browser } from 'wxt/browser';

export interface AutoTidySettings {
  enabled: boolean;
  threshold: number;
  batchSize: number;
  idleMinutes: number;
}

export interface AutoTidyActivity {
  fingerprint: string;
  lastActivityAt: number;
  windowId: number;
  tabIds: number[];
}

export interface AutoTidyRuntimeState {
  browserSessionId: string;
  units: Record<string, AutoTidyActivity>;
  cooldownUntilByWindow: Record<string, number>;
}

export interface AutoTidyUnit {
  key: string;
  kind: 'tab' | 'group';
  windowId: number;
  index: number;
  title: string;
  tabs: Browser.tabs.Tab[];
  group?: Browser.tabGroups.TabGroup;
  fingerprint: string;
  lastActivityAt: number;
}

export type AutoTidySkipReason =
  | 'active' | 'pinned' | 'audible' | 'loading' | 'unsupported' | 'recent';

export interface AutoTidyPreviewUnit {
  key: string;
  kind: 'tab' | 'group';
  title: string;
  tabCount: number;
  lastActivityAt: number;
}

export interface AutoTidyWindowPreview {
  windowId: number;
  unitCount: number;
  thresholdExceeded: boolean;
  cooldownUntil: number;
  selected: AutoTidyPreviewUnit[];
  skipped: Array<{ reason: AutoTidySkipReason; unitCount: number; tabCount: number }>;
}

export interface AutoTidyPreview {
  evaluatedAt: number;
  windows: AutoTidyWindowPreview[];
}

export interface AutoTidyRecordReference {
  sessionId: string;
  groupId?: string;
  title: string;
}

export interface AutoTidyResult {
  operationId: string;
  windowId: number;
  completedAt: number;
  status: 'completed' | 'partial' | 'failed' | 'interrupted';
  unitCount: number;
  tabCount: number;
  records: AutoTidyRecordReference[];
  error?: string;
}

export interface AutoTidyState {
  settings: AutoTidySettings;
  lastRun: AutoTidyResult | null;
}
