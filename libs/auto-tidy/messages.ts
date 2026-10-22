import type { AutoTidyPreview, AutoTidySettings, AutoTidyState } from './model';
import { isAutoTidySettings } from './settings';

export type AutoTidyCommand =
  | { type: 'bok/get-auto-tidy-state' }
  | { type: 'bok/set-auto-tidy-settings'; settings: AutoTidySettings }
  | { type: 'bok/preview-auto-tidy' };

export type AutoTidyResponse<T = AutoTidyState | AutoTidyPreview> =
  | { ok: true; result: T }
  | { ok: false; error: string };

export function isAutoTidyMessage(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'type' in value &&
    typeof value.type === 'string' && [
      'bok/get-auto-tidy-state', 'bok/set-auto-tidy-settings', 'bok/preview-auto-tidy',
    ].includes(value.type);
}

export function isAutoTidyCommand(value: unknown): value is AutoTidyCommand {
  if (!isAutoTidyMessage(value)) return false;
  const command = value as Record<string, unknown>;
  return command.type !== 'bok/set-auto-tidy-settings' || isAutoTidySettings(command.settings);
}
