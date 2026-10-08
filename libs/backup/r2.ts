import { AwsClient } from 'aws4fetch';
import { browser } from 'wxt/browser';
import { releaseOptionalOriginPermission } from '../optional-origin-permissions';

export const R2_BACKUP_SETTINGS_KEY = 'r2BackupSettings';
export const R2_BACKUP_STATE_KEY = 'r2BackupState';
const SETTINGS_LOCK = 'bok-r2-settings';

export interface R2BackupSettings {
  schemaVersion: 1;
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface R2BackupState {
  schemaVersion: 1;
  lastSuccessfulBackupAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  lastUploadedFileCount: number;
  lastSuccessfulBackupDay: string | null;
  lastSuccessfulWeeklyBackupWeek: string | null;
  deviceName: string | null;
  claimId: string | null;
}

const EMPTY_STATE: R2BackupState = {
  schemaVersion: 1,
  lastSuccessfulBackupAt: null,
  lastAttemptAt: null,
  lastError: null,
  lastUploadedFileCount: 0,
  lastSuccessfulBackupDay: null,
  lastSuccessfulWeeklyBackupWeek: null,
  deviceName: null,
  claimId: null,
};

export function createR2BackupSettings(value: Omit<R2BackupSettings, 'schemaVersion'>): R2BackupSettings {
  let endpoint: URL;
  try { endpoint = new URL(value.endpoint.trim()); } catch {
    throw new Error('请填写完整的 R2 HTTPS Endpoint');
  }
  if (endpoint.protocol !== 'https:' ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)?\.r2\.cloudflarestorage\.com$/.test(endpoint.hostname) ||
      endpoint.port || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.pathname !== '/') {
    throw new Error('Endpoint 必须是 R2 HTTPS S3 地址，不能包含路径、端口或认证信息');
  }
  const bucket = value.bucket.trim();
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error('请填写有效的 R2 Bucket 名称（3–63 个小写字母、数字或连字符）');
  }
  const accessKeyId = value.accessKeyId.trim();
  const secretAccessKey = value.secretAccessKey.trim();
  if (!accessKeyId || !secretAccessKey || /\s/.test(accessKeyId + secretAccessKey)) {
    throw new Error('请填写有效的 R2 Access Key ID 和 Secret Access Key');
  }
  return { schemaVersion: 1, endpoint: endpoint.origin, bucket, accessKeyId, secretAccessKey };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function getR2BackupSettings(): Promise<R2BackupSettings | null> {
  const value = (await browser.storage.local.get(R2_BACKUP_SETTINGS_KEY))[R2_BACKUP_SETTINGS_KEY];
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.endpoint !== 'string' ||
      typeof value.bucket !== 'string' || typeof value.accessKeyId !== 'string' ||
      typeof value.secretAccessKey !== 'string') return null;
  try {
    return createR2BackupSettings({ endpoint: value.endpoint, bucket: value.bucket,
      accessKeyId: value.accessKeyId, secretAccessKey: value.secretAccessKey });
  } catch { return null; }
}

export async function getR2BackupState(): Promise<R2BackupState> {
  const value = (await browser.storage.local.get(R2_BACKUP_STATE_KEY))[R2_BACKUP_STATE_KEY];
  if (!isRecord(value) || value.schemaVersion !== 1) return { ...EMPTY_STATE };
  const state = { ...EMPTY_STATE };
  for (const key of ['lastSuccessfulBackupAt', 'lastAttemptAt'] as const) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) state[key] = value[key];
  }
  for (const key of ['lastError', 'lastSuccessfulBackupDay', 'lastSuccessfulWeeklyBackupWeek', 'deviceName', 'claimId'] as const) {
    if (typeof value[key] === 'string') state[key] = value[key];
  }
  if (typeof value.lastUploadedFileCount === 'number' && Number.isInteger(value.lastUploadedFileCount) && value.lastUploadedFileCount >= 0) {
    state.lastUploadedFileCount = value.lastUploadedFileCount;
  }
  return state;
}

function equalSettings(a: R2BackupSettings | null, b: R2BackupSettings | null): boolean {
  return a?.endpoint === b?.endpoint && a?.bucket === b?.bucket &&
    a?.accessKeyId === b?.accessKeyId && a?.secretAccessKey === b?.secretAccessKey;
}

function origin(settings: R2BackupSettings): string { return `${settings.endpoint}/*`; }

export async function saveR2BackupSettings(next: R2BackupSettings | null, current: R2BackupSettings | null): Promise<void> {
  next = next ? createR2BackupSettings(next) : null;
  // Request from the click handler before yielding to the cross-context lock.
  if (next && !(await browser.permissions.request({ origins: [origin(next)] }))) {
    throw new Error('未允许 Bok 访问此 R2 Endpoint');
  }
  await navigator.locks.request(SETTINGS_LOCK, async () => {
    const stored = await getR2BackupSettings();
    if (!equalSettings(stored, current)) {
      if (next && (!stored || origin(next) !== origin(stored))) {
        await releaseOptionalOriginPermission(origin(next), 'r2-backup').catch(() => undefined);
      }
      throw new Error('R2 配置已在其他页面修改，请重新打开设置');
    }
    const oldOrigin = stored ? origin(stored) : null;
    const newOrigin = next ? origin(next) : null;
    let removed = false;
    try {
      if (oldOrigin && oldOrigin !== newOrigin) {
        if (!(await releaseOptionalOriginPermission(oldOrigin, 'r2-backup'))) {
          throw new Error('无法移除原 R2 Endpoint 权限');
        }
        removed = true;
      }
      await browser.storage.local.set({
        [R2_BACKUP_SETTINGS_KEY]: next,
        ...(!equalSettings(stored, next) ? { [R2_BACKUP_STATE_KEY]: { ...EMPTY_STATE } } : {}),
      });
    } catch (error) {
      if (removed && oldOrigin) await browser.permissions.request({ origins: [oldOrigin] }).catch(() => undefined);
      if (newOrigin && newOrigin !== oldOrigin) {
        await releaseOptionalOriginPermission(newOrigin, 'r2-backup').catch(() => undefined);
      }
      throw error;
    }
  });
}

export async function saveR2BackupState(settings: R2BackupSettings, state: R2BackupState): Promise<boolean> {
  return navigator.locks.request(SETTINGS_LOCK, async () => {
    if (!equalSettings(settings, await getR2BackupSettings())) return false;
    await browser.storage.local.set({ [R2_BACKUP_STATE_KEY]: state });
    return true;
  });
}

const SAFE_FAILURE_MESSAGES = {
  'claim-conflict': 'R2 机器名称已被占用或认领文件无效，请换一个机器名称',
  'identity-changed': '备份设备名称已在操作期间改变，请重试',
  'configuration-changed': 'R2 配置已改变，请使用新配置重新备份',
} as const;

export class R2BackupError extends Error {
  constructor(reason: keyof typeof SAFE_FAILURE_MESSAGES) {
    super(SAFE_FAILURE_MESSAGES[reason]);
    this.name = 'R2BackupError';
  }
}

export async function recordR2BackupFailure(settings: R2BackupSettings, error: unknown): Promise<R2BackupState | null> {
  return navigator.locks.request(SETTINGS_LOCK, async () => {
    if (!equalSettings(settings, await getR2BackupSettings())) return null;
    const state: R2BackupState = {
      ...await getR2BackupState(), lastAttemptAt: Date.now(),
      lastError: error instanceof R2BackupError ? error.message
        : error instanceof DOMException && error.name === 'TimeoutError'
        ? 'R2 备份请求超时，请重试'
        : 'R2 备份失败，请检查配置、Bucket 权限和网络后重试',
    };
    await browser.storage.local.set({ [R2_BACKUP_STATE_KEY]: state });
    return state;
  });
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function xmlValue(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  if (!match) return null;
  return match[1].replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (named[entity]) return named[entity];
    const number = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return String.fromCodePoint(number);
  });
}

export function createR2Client(input: R2BackupSettings) {
  const settings = createR2BackupSettings(input);
  const signer = new AwsClient({ accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey, service: 's3', region: 'auto' });
  const base = `${settings.endpoint}/${settings.bucket}`;
  function objectUrl(path: string): string {
    const segments = path.split('/');
    if (!path || segments.some((part) => !part || part === '.' || part === '..')) {
      throw new Error('R2 备份文件路径无效');
    }
    return `${base}/${segments.map(encodeURIComponent).join('/')}`;
  }
  async function request(url: string, init: RequestInit): Promise<Response> {
    if (!(await browser.permissions.contains({ origins: [origin(settings)] }))) {
      throw new Error('未允许 Bok 访问此 R2 Endpoint');
    }
    const signal = AbortSignal.timeout(30_000);
    try {
      const signed = await signer.sign(url, { ...init, signal, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
      const response = await fetch(signed);
      // Consume the body under the same timeout; callers never expose server error bodies.
      const body = await response.arrayBuffer();
      return new Response(body.byteLength ? body : null, { status: response.status, headers: response.headers });
    } catch {
      if (signal.aborted) throw new DOMException('R2 request timed out', 'TimeoutError');
      throw new Error('无法连接 R2，请检查网络和配置');
    }
  }
  function check(response: Response): void {
    if (!response.ok) throw new Error(`R2 请求失败（HTTP ${response.status}）`);
  }
  async function get(path: string): Promise<Uint8Array | null> {
    const response = await request(objectUrl(path), { method: 'GET' });
    if (response.status === 404) return null;
    check(response);
    return new Uint8Array(await response.arrayBuffer());
  }
  return {
    get,
    async put(path: string, bytes: Uint8Array, options?: { ifNoneMatch?: string }): Promise<void> {
      const checksum = await sha256(bytes);
      const response = await request(objectUrl(path), {
        method: 'PUT', body: new Uint8Array(bytes),
        headers: {
          'Content-Type': path.endsWith('.json') ? 'application/json' : path.endsWith('.zip') ? 'application/zip' : 'application/octet-stream',
          'x-amz-content-sha256': checksum,
          ...(options?.ifNoneMatch ? { 'If-None-Match': options.ifNoneMatch } : {}),
        },
      });
      check(response);
      const uploaded = await get(path);
      if (!uploaded || uploaded.length !== bytes.length || await sha256(uploaded) !== checksum) {
        throw new Error('R2 上传后的内容校验失败');
      }
    },
    async list(prefix: string): Promise<string[]> {
      const result: string[] = [];
      const tokens = new Set<string>();
      let token: string | null = null;
      do {
        const url = new URL(base);
        url.searchParams.set('list-type', '2');
        url.searchParams.set('encoding-type', 'url');
        url.searchParams.set('prefix', prefix);
        if (token) url.searchParams.set('continuation-token', token);
        const response = await request(url.toString(), { method: 'GET' });
        check(response);
        const xml = await response.text();
        if (!/<ListBucketResult(?:\s|>)/.test(xml) || !/<\/ListBucketResult>/.test(xml)) {
          throw new Error('R2 文件列表返回无效');
        }
        for (const entry of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = xmlValue(entry[1], 'Key');
          if (key === null) throw new Error('R2 文件列表缺少文件路径');
          const decoded = xmlValue(xml, 'EncodingType') === 'url' ? decodeURIComponent(key) : key;
          if (!decoded.startsWith(prefix)) throw new Error('R2 文件列表包含范围外的路径');
          result.push(decoded);
        }
        const truncated = xmlValue(xml, 'IsTruncated');
        if (truncated !== 'true' && truncated !== 'false') throw new Error('R2 文件列表分页信息无效');
        token = truncated === 'true' ? xmlValue(xml, 'NextContinuationToken') : null;
        if (truncated === 'true' && (!token || tokens.has(token))) throw new Error('R2 文件列表分页信息无效');
        if (token) tokens.add(token);
      } while (token);
      return result;
    },
    async delete(path: string): Promise<void> {
      const response = await request(objectUrl(path), { method: 'DELETE' });
      if (response.status !== 404) check(response);
    },
  };
}

export async function testR2BackupConnection(): Promise<void> {
  const settings = await getR2BackupSettings();
  if (!settings) throw new Error('请先保存 R2 备份配置');
  const client = createR2Client(settings);
  const probe = `.bok-read-check-${crypto.randomUUID()}`;
  await client.list(probe);
  await client.get(probe);
}
