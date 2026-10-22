import { browser } from 'wxt/browser';
import type { AutoTidySettings } from './model';

export const AUTO_TIDY_SETTINGS_KEY = 'autoTidySettings';
export const AUTO_TIDY_RESULT_KEY = 'autoTidyLastResult';
export const AUTO_TIDY_RUNTIME_KEY = 'autoTidyRuntime';
export const AUTO_TIDY_PENDING_KEY = 'autoTidyPending';
export const AUTO_TIDY_COOLDOWN_MS = 10 * 60_000;
export const DEFAULT_AUTO_TIDY_SETTINGS: AutoTidySettings = {
  enabled: false, threshold: 30, batchSize: 10, idleMinutes: 30,
};

export function isAutoTidySettings(value: unknown): value is AutoTidySettings {
  if (!value || typeof value !== 'object') return false;
  const settings = value as Record<string, unknown>;
  return typeof settings.enabled === 'boolean' &&
    ['threshold', 'batchSize', 'idleMinutes'].every((field) =>
      Number.isSafeInteger(settings[field]) && Number(settings[field]) >= 1 &&
      Number(settings[field]) <= 10_000);
}

export async function getAutoTidySettings(): Promise<AutoTidySettings> {
  const stored = (await browser.storage.local.get(AUTO_TIDY_SETTINGS_KEY))[AUTO_TIDY_SETTINGS_KEY];
  // Invalid persisted settings must never turn on automatic closing.
  return isAutoTidySettings(stored) ? { ...stored } : { ...DEFAULT_AUTO_TIDY_SETTINGS };
}

export async function setAutoTidySettings(settings: AutoTidySettings): Promise<void> {
  if (!isAutoTidySettings(settings)) throw new Error('请输入 1–10000 之间的整数');
  await browser.storage.local.set({ [AUTO_TIDY_SETTINGS_KEY]: settings });
}
