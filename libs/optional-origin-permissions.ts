import { browser } from 'wxt/browser';

export type OptionalOriginOwner = 'bookmark-ai' | 'cloudflare-backup' | 'r2-backup';

const ORIGIN_SETTINGS = {
  'r2-backup': { key: 'r2BackupSettings', urlField: 'endpoint' },
  'bookmark-ai': {
    key: 'bookmarkOrganizerAiSettings',
    urlField: 'endpoint',
  },
  'cloudflare-backup': {
    key: 'cloudflareBackupSettings',
    urlField: 'workerUrl',
  },
} as const;

function storedOriginPermission(value: unknown, urlField: string): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const urlValue = (value as Record<string, unknown>)[urlField];
  if (typeof urlValue !== 'string') return null;
  try {
    const url = new URL(urlValue);
    return url.protocol === 'https:' ? `${url.protocol}//${url.host}/*` : null;
  } catch {
    return null;
  }
}

export async function releaseOptionalOriginPermission(
  origin: string,
  owner: OptionalOriginOwner,
): Promise<boolean> {
  const others = Object.entries(ORIGIN_SETTINGS).filter(([name]) => name !== owner);
  const stored = await browser.storage.local.get(others.map(([, config]) => config.key));
  if (others.some(([, config]) =>
    storedOriginPermission(stored[config.key], config.urlField) === origin)) {
    return true;
  }
  return browser.permissions.remove({ origins: [origin] });
}
