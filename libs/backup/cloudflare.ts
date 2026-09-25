import { browser } from 'wxt/browser';
import { releaseOptionalOriginPermission } from '../optional-origin-permissions';

export const CLOUDFLARE_BACKUP_SETTINGS_KEY = 'cloudflareBackupSettings';
export const CLOUDFLARE_BACKUP_STATE_KEY = 'cloudflareBackupState';

const REQUEST_TIMEOUT_MS = 30_000;

export interface CloudflareBackupSettings {
  schemaVersion: 1;
  workerUrl: string;
  accessToken: string;
}

export interface CloudflareBackupState {
  schemaVersion: 1;
  lastSuccessfulUploadAt: number | null;
  lastAttemptAt: number | null;
  lastUploadedFileCount: number;
  lastError: string | null;
}

export interface CloudflareBackupFile {
  path: string;
  bytes: Uint8Array;
}

const EMPTY_CLOUDFLARE_BACKUP_STATE: CloudflareBackupState = {
  schemaVersion: 1,
  lastSuccessfulUploadAt: null,
  lastAttemptAt: null,
  lastUploadedFileCount: 0,
  lastError: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeWorkerUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请填写完整的 HTTPS Cloudflare Worker URL');
  }
  if (url.protocol !== 'https:') {
    throw new Error('Cloudflare Worker URL 必须使用 HTTPS');
  }
  if (url.username || url.password) {
    throw new Error('Cloudflare Worker URL 不能包含用户名或密码');
  }
  if (url.search) {
    throw new Error('Cloudflare Worker URL 不能包含查询参数');
  }
  if (url.hash) {
    throw new Error('Cloudflare Worker URL 不能包含片段');
  }
  return url.toString().replace(/\/+$/, '');
}

function getOriginPermission(workerUrl: string): string {
  const url = new URL(normalizeWorkerUrl(workerUrl));
  return `${url.protocol}//${url.host}/*`;
}

function normalizeState(value: unknown): CloudflareBackupState {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !(value.lastSuccessfulUploadAt === null ||
      (typeof value.lastSuccessfulUploadAt === 'number' &&
        Number.isFinite(value.lastSuccessfulUploadAt))) ||
    !(value.lastAttemptAt === null ||
      (typeof value.lastAttemptAt === 'number' && Number.isFinite(value.lastAttemptAt))) ||
    typeof value.lastUploadedFileCount !== 'number' ||
    !Number.isInteger(value.lastUploadedFileCount) ||
    value.lastUploadedFileCount < 0 ||
    !(value.lastError === null || typeof value.lastError === 'string')
  ) {
    return { ...EMPTY_CLOUDFLARE_BACKUP_STATE };
  }
  return {
    schemaVersion: 1,
    lastSuccessfulUploadAt: value.lastSuccessfulUploadAt as number | null,
    lastAttemptAt: value.lastAttemptAt as number | null,
    lastUploadedFileCount: value.lastUploadedFileCount,
    lastError: value.lastError as string | null,
  };
}

function normalizeSettings(value: unknown): CloudflareBackupSettings | null {
  if (!isRecord(value) || value.schemaVersion !== 1) return null;
  if (typeof value.workerUrl !== 'string' || typeof value.accessToken !== 'string') {
    return null;
  }
  try {
    return createCloudflareBackupSettings({
      workerUrl: value.workerUrl,
      accessToken: value.accessToken,
    });
  } catch {
    return null;
  }
}

function settingsEqual(
  left: CloudflareBackupSettings | null,
  right: CloudflareBackupSettings | null,
): boolean {
  return left?.workerUrl === right?.workerUrl && left?.accessToken === right?.accessToken;
}

function timeoutError(signal: AbortSignal, error: unknown): boolean {
  return signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError');
}

function safeFailureMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return 'Cloudflare 远端镜像请求超时，请重试';
  }
  return 'Cloudflare 远端镜像失败，请检查 Worker URL、访问令牌和服务状态';
}

async function request(
  settings: CloudflareBackupSettings,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const origin = getOriginPermission(settings.workerUrl);
  if (!(await browser.permissions.contains({ origins: [origin] }))) {
    throw new Error('未允许 Bok 访问此 Cloudflare Worker');
  }
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      headers: {
        ...init.headers,
        Authorization: `Bearer ${settings.accessToken}`,
      },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
  } catch (error) {
    if (timeoutError(signal, error)) {
      throw new DOMException('Cloudflare request timed out', 'TimeoutError');
    }
    throw new Error('无法连接 Cloudflare Worker');
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error('Cloudflare Worker 返回不是有效 JSON');
  }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const input = new Uint8Array(bytes.length);
  input.set(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function objectUrl(workerUrl: string, path: string): string {
  const segments = path.split('/');
  if (!path || segments.some((segment) => !segment)) {
    throw new Error('Cloudflare 备份文件路径无效');
  }
  return `${workerUrl}/v1/objects/${segments.map(encodeURIComponent).join('/')}`;
}

function contentType(path: string): string {
  if (path.endsWith('.json')) return 'application/json';
  if (path.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

async function checkHealth(settings: CloudflareBackupSettings): Promise<void> {
  const response = await request(settings, `${settings.workerUrl}/v1/health`, {
    method: 'GET',
  });
  if (!response.ok) {
    throw new Error(`Cloudflare Worker 健康检查失败（HTTP ${response.status}）`);
  }
  const result = await readJson(response);
  if (!isRecord(result) || result.ok !== true) {
    throw new Error('Cloudflare Worker 健康检查返回无效');
  }
}

async function uploadFile(
  settings: CloudflareBackupSettings,
  file: CloudflareBackupFile,
): Promise<void> {
  const digest = await sha256(file.bytes);
  const body = new Uint8Array(file.bytes.length);
  body.set(file.bytes);
  const response = await request(settings, objectUrl(settings.workerUrl, file.path), {
    method: 'PUT',
    headers: {
      'Content-Type': contentType(file.path),
      'X-Bok-SHA256': digest,
      'X-Bok-Size': String(file.bytes.length),
    },
    body,
  });
  if (!response.ok) {
    throw new Error(`Cloudflare Worker 上传失败（HTTP ${response.status}）`);
  }
  const result = await readJson(response);
  if (
    !isRecord(result) ||
    result.key !== file.path ||
    result.size !== file.bytes.length ||
    result.sha256 !== digest
  ) {
    throw new Error('Cloudflare Worker 上传确认无效');
  }
}

async function writeState(state: CloudflareBackupState): Promise<CloudflareBackupState> {
  await browser.storage.local.set({ [CLOUDFLARE_BACKUP_STATE_KEY]: state });
  return state;
}

export function createCloudflareBackupSettings(value: {
  workerUrl: string;
  accessToken: string;
}): CloudflareBackupSettings {
  const accessToken = value.accessToken.trim();
  if (accessToken.length < 32) {
    throw new Error('Cloudflare 访问令牌至少需要 32 个字符');
  }
  return {
    schemaVersion: 1,
    workerUrl: normalizeWorkerUrl(value.workerUrl),
    accessToken,
  };
}

export async function getCloudflareBackupSettings(): Promise<CloudflareBackupSettings | null> {
  const stored = await browser.storage.local.get(CLOUDFLARE_BACKUP_SETTINGS_KEY);
  return normalizeSettings(stored[CLOUDFLARE_BACKUP_SETTINGS_KEY]);
}

export async function getCloudflareBackupState(): Promise<CloudflareBackupState> {
  const stored = await browser.storage.local.get(CLOUDFLARE_BACKUP_STATE_KEY);
  return normalizeState(stored[CLOUDFLARE_BACKUP_STATE_KEY]);
}

export async function saveCloudflareBackupSettings(
  next: CloudflareBackupSettings | null,
  current: CloudflareBackupSettings | null,
): Promise<void> {
  const currentOrigin = current ? getOriginPermission(current.workerUrl) : null;
  const nextOrigin = next ? getOriginPermission(next.workerUrl) : null;
  const changed = !settingsEqual(current, next);

  if (next === null) {
    if (currentOrigin) {
      const removed = await releaseOptionalOriginPermission(
        currentOrigin,
        'cloudflare-backup',
      );
      if (!removed) throw new Error('无法移除原 Cloudflare Worker 服务权限');
    }
    try {
      await browser.storage.local.remove(CLOUDFLARE_BACKUP_SETTINGS_KEY);
      if (changed) await writeState({ ...EMPTY_CLOUDFLARE_BACKUP_STATE });
    } catch (error) {
      if (currentOrigin) {
        await browser.permissions.request({ origins: [currentOrigin] }).catch(() => undefined);
      }
      throw error;
    }
    return;
  }

  const granted = await browser.permissions.request({ origins: [nextOrigin!] });
  if (!granted) throw new Error('未允许 Bok 访问此 Cloudflare Worker');

  let currentOriginRemoved = false;
  try {
    if (currentOrigin && currentOrigin !== nextOrigin) {
      const removed = await releaseOptionalOriginPermission(
        currentOrigin,
        'cloudflare-backup',
      );
      if (!removed) throw new Error('无法移除原 Cloudflare Worker 服务权限');
      currentOriginRemoved = true;
    }
    await browser.storage.local.set({
      [CLOUDFLARE_BACKUP_SETTINGS_KEY]: next,
      ...(changed
        ? { [CLOUDFLARE_BACKUP_STATE_KEY]: { ...EMPTY_CLOUDFLARE_BACKUP_STATE } }
        : {}),
    });
  } catch (error) {
    if (currentOriginRemoved && currentOrigin) {
      await browser.permissions.request({ origins: [currentOrigin] }).catch(() => undefined);
    }
    if (currentOrigin !== nextOrigin) {
      await releaseOptionalOriginPermission(
        nextOrigin!,
        'cloudflare-backup',
      ).catch(() => undefined);
    }
    throw error;
  }
}

export async function testCloudflareBackupConnection(): Promise<void> {
  const settings = await getCloudflareBackupSettings();
  if (!settings) throw new Error('请先保存 Cloudflare 备份配置');
  await checkHealth(settings);
}

export async function recordCloudflareBackupFailure(
  error: unknown,
): Promise<CloudflareBackupState> {
  const previous = await getCloudflareBackupState().catch(
    () => ({ ...EMPTY_CLOUDFLARE_BACKUP_STATE }),
  );
  const failed: CloudflareBackupState = {
    ...previous,
    lastAttemptAt: Date.now(),
    lastError: safeFailureMessage(error),
  };
  return writeState(failed).catch(() => failed);
}

export async function runCloudflareBackup(
  files: CloudflareBackupFile[],
): Promise<CloudflareBackupState | null> {
  const settings = await getCloudflareBackupSettings();
  if (!settings) return null;

  const attemptedAt = Date.now();
  try {
    await checkHealth(settings);
    const uploads = await Promise.allSettled(
      files.map((file) => uploadFile(settings, file)),
    );
    const failedUpload = uploads.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failedUpload) throw failedUpload.reason;
    return await writeState({
      schemaVersion: 1,
      lastSuccessfulUploadAt: attemptedAt,
      lastAttemptAt: attemptedAt,
      lastUploadedFileCount: files.length,
      lastError: null,
    });
  } catch (error) {
    return recordCloudflareBackupFailure(error);
  }
}
