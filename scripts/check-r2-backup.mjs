import './helpers/web-locks.mjs';
import assert from 'node:assert/strict';
import { fakeBrowser } from 'wxt/testing';

fakeBrowser.reset();
globalThis.browser = fakeBrowser;
globalThis.chrome = fakeBrowser;
const origins = new Set();
fakeBrowser.permissions.request = async ({ origins: requested }) => {
  requested.forEach((origin) => origins.add(origin));
  return true;
};
fakeBrowser.permissions.remove = async ({ origins: removed }) => {
  removed.forEach((origin) => origins.delete(origin));
  return true;
};
fakeBrowser.permissions.contains = async ({ origins: requested }) => requested.every((origin) => origins.has(origin));
const r2 = await import('../libs/backup/r2.ts');
const settings = r2.createR2BackupSettings({ endpoint: ' https://account.eu.r2.cloudflarestorage.com/ ', bucket: 'bok-backup', accessKeyId: 'example-key', secretAccessKey: 'example-secret' });
for (const endpoint of ['http://account.r2.cloudflarestorage.com', 'https://account.r2.cloudflarestorage.com.evil.com', 'https://r2.cloudflarestorage.com', 'https://account.r2.cloudflarestorage.com/path', 'https://key:secret@account.r2.cloudflarestorage.com', 'https://account.r2.cloudflarestorage.com?q=1']) {
  assert.throws(() => r2.createR2BackupSettings({ ...settings, endpoint }));
}
await r2.saveR2BackupSettings(settings, null);
const client = r2.createR2Client(settings);
const objects = new Map();
const requests = [];
let corruptRead = false;
globalThis.fetch = async (request) => {
  assert.ok(request instanceof Request);
  assert.equal(request.credentials, 'omit');
  assert.equal(request.redirect, 'error');
  assert.match(request.headers.get('authorization'), /Credential=example-key\/\d{8}\/auto\/s3\/aws4_request/);
  const url = new URL(request.url);
  const key = decodeURIComponent(url.pathname.slice('/bok-backup/'.length));
  requests.push(request);
  if (request.method === 'PUT') {
    if (request.headers.get('if-none-match') === '*' && objects.has(key)) return new Response(null, { status: 412 });
    const bytes = new Uint8Array(await request.arrayBuffer());
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) => n.toString(16).padStart(2, '0')).join('');
    assert.equal(request.headers.get('x-amz-content-sha256'), digest);
    assert.match(request.headers.get('authorization'), /if-none-match/);
    objects.set(key, bytes);
    return new Response(null, { status: 200 });
  }
  if (url.searchParams.has('list-type')) {
    assert.equal(url.searchParams.get('encoding-type'), 'url');
    if (url.searchParams.get('prefix').startsWith('.bok-read-check-')) {
      return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
    }
    const continuation = url.searchParams.get('continuation-token');
    assert.ok(continuation === null || continuation === 'token&next');
    return new Response(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><EncodingType>url</EncodingType><Contents><Key>${continuation ? 'folder%2Fb.json' : 'folder%2Fa%20%26%20%E4%B8%AD.json'}</Key></Contents><IsTruncated>${continuation ? 'false' : 'true'}</IsTruncated>${continuation ? '' : '<NextContinuationToken>token&amp;next</NextContinuationToken>'}</ListBucketResult>`);
  }
  if (request.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
  if (!objects.has(key)) return new Response(null, { status: 404 });
  return new Response(corruptRead ? new Uint8Array([9]) : objects.get(key));
};
const key = 'folder/a & 中 %?#.json';
await client.put(key, new Uint8Array([1, 2, 3]), { ifNoneMatch: '*' });
assert.ok(requests[0].url.endsWith('/folder/a%20%26%20%E4%B8%AD%20%25%3F%23.json'));
await assert.rejects(() => client.put(key, new Uint8Array([4]), { ifNoneMatch: '*' }), /HTTP 412/);
assert.deepEqual(await client.get(key), new Uint8Array([1, 2, 3]));
assert.deepEqual(await client.list('folder/'), ['folder/a & 中.json', 'folder/b.json']);
corruptRead = true;
await assert.rejects(() => client.put('folder/c.json', new Uint8Array([1, 2]), { ifNoneMatch: '*' }), /校验失败/);
corruptRead = false;
await client.delete(key);
assert.equal(await client.get(key), null);
await r2.testR2BackupConnection();
const state = { ...await r2.getR2BackupState(), lastSuccessfulBackupAt: Date.now(), deviceName: 'desktop', claimId: 'claim' };
assert.equal(await r2.saveR2BackupState(settings, state), true);
const replacement = { ...settings, secretAccessKey: 'replacement-secret' };
await r2.saveR2BackupSettings(replacement, settings);
assert.equal(await r2.saveR2BackupState(settings, state), false);
assert.equal(await r2.recordR2BackupFailure(settings, new Error(settings.secretAccessKey)), null);
assert.equal((await r2.getR2BackupState()).lastSuccessfulBackupAt, null);
const failed = await r2.recordR2BackupFailure(replacement, new Error(replacement.secretAccessKey));
assert.ok(failed.lastError);
assert.ok(!JSON.stringify(failed).includes(replacement.secretAccessKey));
const conflict = await r2.recordR2BackupFailure(replacement, new r2.R2BackupError('claim-conflict'));
assert.match(conflict.lastError, /机器名称已被占用/);
globalThis.fetch = async () => { throw new Error(replacement.secretAccessKey); };
await assert.rejects(() => r2.createR2Client(replacement).get('file'), (error) => !error.message.includes(replacement.secretAccessKey));
const origin = `${settings.endpoint}/*`;
await fakeBrowser.storage.local.set({ bookmarkOrganizerAiSettings: { endpoint: `${settings.endpoint}/v1` } });
await r2.saveR2BackupSettings(null, replacement);
assert.equal(origins.has(origin), true);
await fakeBrowser.storage.local.remove('bookmarkOrganizerAiSettings');
await r2.saveR2BackupSettings(settings, null);
await fakeBrowser.storage.local.set({ cloudflareBackupSettings: { workerUrl: `${settings.endpoint}/legacy` } });
await r2.saveR2BackupSettings(null, settings);
assert.equal(origins.has(origin), true);
await fakeBrowser.storage.local.remove('cloudflareBackupSettings');
await r2.saveR2BackupSettings(settings, null);
await r2.saveR2BackupSettings(null, settings);
assert.equal(origins.has(origin), false);
assert.equal(await r2.getR2BackupSettings(), null);
console.log('R2 backup checks passed');
