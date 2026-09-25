import assert from 'node:assert/strict';
import { fakeBrowser } from 'wxt/testing';

fakeBrowser.reset();
globalThis.browser = fakeBrowser;
globalThis.chrome = fakeBrowser;

const operations = [];
const grantedOrigins = new Set();
let grantNextRequest = true;
let blockedRemovalOrigin = null;
fakeBrowser.permissions.request = async ({ origins }) => {
  operations.push(['request', ...origins]);
  if (!grantNextRequest) return false;
  origins.forEach((origin) => grantedOrigins.add(origin));
  return true;
};
fakeBrowser.permissions.remove = async ({ origins }) => {
  operations.push(['remove', ...origins]);
  if (origins.includes(blockedRemovalOrigin)) return false;
  origins.forEach((origin) => grantedOrigins.delete(origin));
  return true;
};
fakeBrowser.permissions.contains = async ({ origins }) =>
  origins.every((origin) => grantedOrigins.has(origin));

const cloudflare = await import('../libs/backup/cloudflare.ts');
const token = 'token-abcdefghijklmnopqrstuvwxyz-123456';
await fakeBrowser.storage.local.set({
  [cloudflare.CLOUDFLARE_BACKUP_SETTINGS_KEY]: { schemaVersion: 2 },
  [cloudflare.CLOUDFLARE_BACKUP_STATE_KEY]: { schemaVersion: 2 },
});
assert.equal(await cloudflare.getCloudflareBackupSettings(), null);
assert.deepEqual(await cloudflare.getCloudflareBackupState(), {
  schemaVersion: 1,
  lastSuccessfulUploadAt: null,
  lastAttemptAt: null,
  lastUploadedFileCount: 0,
  lastError: null,
});
const first = cloudflare.createCloudflareBackupSettings({
  workerUrl: ' https://first.example.com/worker/ ',
  accessToken: ` ${token} `,
});
assert.deepEqual(first, {
  schemaVersion: 1,
  workerUrl: 'https://first.example.com/worker',
  accessToken: token,
});
for (const [workerUrl, message] of [
  ['http://first.example.com', /必须使用 HTTPS/],
  ['https://token:secret@first.example.com', /不能包含用户名或密码/],
  ['https://first.example.com?key=value', /不能包含查询参数/],
  ['https://first.example.com#fragment', /不能包含片段/],
]) {
  assert.throws(
    () => cloudflare.createCloudflareBackupSettings({ workerUrl, accessToken: token }),
    message,
  );
}
assert.throws(
  () => cloudflare.createCloudflareBackupSettings({
    workerUrl: 'https://first.example.com',
    accessToken: 'short',
  }),
  /至少需要 32 个字符/,
);

await cloudflare.saveCloudflareBackupSettings(first, null);
assert.deepEqual(operations, [['request', 'https://first.example.com/*']]);
assert.deepEqual(await cloudflare.getCloudflareBackupSettings(), first);
assert.deepEqual(await cloudflare.getCloudflareBackupState(), {
  schemaVersion: 1,
  lastSuccessfulUploadAt: null,
  lastAttemptAt: null,
  lastUploadedFileCount: 0,
  lastError: null,
});

const second = cloudflare.createCloudflareBackupSettings({
  workerUrl: 'https://second.example.com:8443',
  accessToken: 'different-token-abcdefghijklmnopqrstuvwxyz',
});
operations.length = 0;
await cloudflare.saveCloudflareBackupSettings(second, first);
assert.deepEqual(operations, [
  ['request', 'https://second.example.com:8443/*'],
  ['remove', 'https://first.example.com/*'],
]);
assert.deepEqual(await cloudflare.getCloudflareBackupSettings(), second);

operations.length = 0;
blockedRemovalOrigin = 'https://second.example.com:8443/*';
await assert.rejects(
  () => cloudflare.saveCloudflareBackupSettings(first, second),
  /无法移除原 Cloudflare Worker 服务权限/,
);
assert.deepEqual(operations, [
  ['request', 'https://first.example.com/*'],
  ['remove', 'https://second.example.com:8443/*'],
  ['remove', 'https://first.example.com/*'],
]);
assert.deepEqual(await cloudflare.getCloudflareBackupSettings(), second);

operations.length = 0;
blockedRemovalOrigin = null;
grantNextRequest = false;
await assert.rejects(
  () => cloudflare.saveCloudflareBackupSettings(first, second),
  /未允许 Bok 访问此 Cloudflare Worker/,
);
assert.deepEqual(operations, [['request', 'https://first.example.com/*']]);
grantNextRequest = true;

const requests = [];
globalThis.fetch = async (url, init) => {
  requests.push({ url: String(url), init });
  if (String(url).endsWith('/v1/health')) {
    return Response.json({ ok: true });
  }
  const bytes = new Uint8Array(init.body);
  const digest = init.headers['X-Bok-SHA256'];
  const path = decodeURIComponent(String(url).split('/v1/objects/')[1]);
  return Response.json({ key: path, size: bytes.length, sha256: digest });
};

await cloudflare.testCloudflareBackupConnection();
assert.equal(requests[0].url, 'https://second.example.com:8443/v1/health');
assert.equal(requests[0].init.method, 'GET');
assert.equal(requests[0].init.headers.Authorization, `Bearer ${second.accessToken}`);

const files = [
  { path: 'devices/personal/bok-settings.json', bytes: new TextEncoder().encode('{"ok":true}\n') },
  { path: 'shared/history/weekly backup.zip', bytes: new Uint8Array([1, 2, 3]) },
];
const success = await cloudflare.runCloudflareBackup(files);
assert.deepEqual(success, await cloudflare.getCloudflareBackupState());
assert.equal(success.lastUploadedFileCount, 2);
assert.equal(success.lastError, null);
const uploads = requests.slice(2);
const settingsUpload = uploads.find(({ url }) =>
  url.endsWith('/v1/objects/devices/personal/bok-settings.json'));
const weeklyUpload = uploads.find(({ url }) =>
  url.endsWith('/v1/objects/shared/history/weekly%20backup.zip'));
assert.ok(settingsUpload);
assert.ok(weeklyUpload);
assert.equal(settingsUpload.init.headers.Authorization, `Bearer ${second.accessToken}`);
assert.equal(settingsUpload.init.headers['Content-Type'], 'application/json');
assert.equal(
  settingsUpload.init.headers['X-Bok-SHA256'],
  'e5f1eb4d806641698a35efe20e098efd20d7d57a9b90ee69079d5bb650920726',
);
assert.equal(settingsUpload.init.headers['X-Bok-Size'], String(files[0].bytes.length));
assert.deepEqual(Array.from(new Uint8Array(settingsUpload.init.body)), Array.from(files[0].bytes));
assert.equal(weeklyUpload.init.headers['Content-Type'], 'application/zip');

let releaseSlowUpload;
let markSlowUploadStarted;
const slowUploadStarted = new Promise((resolve) => {
  markSlowUploadStarted = resolve;
});
globalThis.fetch = async (url, init) => {
  const requestUrl = String(url);
  if (requestUrl.endsWith('/v1/health')) return Response.json({ ok: true });
  if (requestUrl.endsWith('/devices/personal/bok-settings.json')) {
    return new Response(null, { status: 503 });
  }
  const bytes = new Uint8Array(init.body);
  const path = decodeURIComponent(requestUrl.split('/v1/objects/')[1]);
  markSlowUploadStarted();
  return new Promise((resolve) => {
    releaseSlowUpload = () => resolve(Response.json({
      key: path,
      size: bytes.length,
      sha256: init.headers['X-Bok-SHA256'],
    }, { status: 201 }));
  });
};
let failedBatchSettled = false;
const failedBatchPromise = cloudflare.runCloudflareBackup(files).then((result) => {
  failedBatchSettled = true;
  return result;
});
await slowUploadStarted;
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(failedBatchSettled, false);
releaseSlowUpload();
const settledFailedBatch = await failedBatchPromise;
assert.match(settledFailedBatch.lastError ?? '', /Cloudflare 远端镜像失败/);

const replacementFiles = files.map((file) => ({
  ...file,
  bytes: new Uint8Array([...file.bytes, 9]),
}));
const replacementBodies = new Map();
globalThis.fetch = async (url, init) => {
  const requestUrl = String(url);
  if (requestUrl.endsWith('/v1/health')) return Response.json({ ok: true });
  const bytes = new Uint8Array(init.body);
  const path = decodeURIComponent(requestUrl.split('/v1/objects/')[1]);
  replacementBodies.set(path, Array.from(bytes));
  return Response.json({
    key: path,
    size: bytes.length,
    sha256: init.headers['X-Bok-SHA256'],
  }, { status: 201 });
};
const replacement = await cloudflare.runCloudflareBackup(replacementFiles);
assert.equal(replacement.lastError, null);
assert.deepEqual(
  replacementBodies.get(files[0].path),
  Array.from(replacementFiles[0].bytes),
);

globalThis.fetch = async () => new Response(null, { status: 503 });
const failed = await cloudflare.runCloudflareBackup(files);
assert.equal(failed.lastError?.includes(second.accessToken), false);
assert.equal(failed.lastSuccessfulUploadAt, replacement.lastSuccessfulUploadAt);
assert.equal(failed.lastUploadedFileCount, 2);

globalThis.fetch = async () => {
  throw new Error(`network rejected ${second.accessToken}`);
};
const networkFailure = await cloudflare.runCloudflareBackup(files);
assert.equal(networkFailure.lastError?.includes(second.accessToken), false);
assert.match(networkFailure.lastError ?? '', /远端镜像失败/);
const recorded = await cloudflare.recordCloudflareBackupFailure(
  new Error(second.accessToken),
);
assert.equal(recorded.lastError?.includes(second.accessToken), false);
assert.equal(JSON.stringify(recorded).includes(second.accessToken), false);

const changedToken = cloudflare.createCloudflareBackupSettings({
  workerUrl: second.workerUrl,
  accessToken: 'changed-token-abcdefghijklmnopqrstuvwxyz',
});
operations.length = 0;
await cloudflare.saveCloudflareBackupSettings(changedToken, second);
assert.deepEqual(operations, [['request', 'https://second.example.com:8443/*']]);
assert.deepEqual(await cloudflare.getCloudflareBackupState(), {
  schemaVersion: 1,
  lastSuccessfulUploadAt: null,
  lastAttemptAt: null,
  lastUploadedFileCount: 0,
  lastError: null,
});

operations.length = 0;
blockedRemovalOrigin = 'https://second.example.com:8443/*';
await assert.rejects(
  () => cloudflare.saveCloudflareBackupSettings(null, changedToken),
  /无法移除原 Cloudflare Worker 服务权限/,
);
assert.deepEqual(await cloudflare.getCloudflareBackupSettings(), changedToken);

await fakeBrowser.storage.local.set({
  [cloudflare.CLOUDFLARE_BACKUP_STATE_KEY]: success,
});
blockedRemovalOrigin = null;
operations.length = 0;
await cloudflare.saveCloudflareBackupSettings(null, changedToken);
assert.deepEqual(operations, [['remove', 'https://second.example.com:8443/*']]);
assert.equal(await cloudflare.getCloudflareBackupSettings(), null);
assert.deepEqual(await cloudflare.getCloudflareBackupState(), {
  schemaVersion: 1,
  lastSuccessfulUploadAt: null,
  lastAttemptAt: null,
  lastUploadedFileCount: 0,
  lastError: null,
});
assert.equal(await cloudflare.runCloudflareBackup(files), null);

await cloudflare.saveCloudflareBackupSettings(changedToken, null);
await fakeBrowser.storage.local.set({
  bookmarkOrganizerAiSettings: {
    schemaVersion: 1,
    endpoint: 'https://second.example.com:8443/v1/responses',
    apiKey: 'ai-key',
    model: 'model',
    preference: 'preference',
  },
});
operations.length = 0;
await cloudflare.saveCloudflareBackupSettings(null, changedToken);
assert.deepEqual(operations, []);
assert.equal(grantedOrigins.has('https://second.example.com:8443/*'), true);

console.log('cloudflare backup checks passed');
