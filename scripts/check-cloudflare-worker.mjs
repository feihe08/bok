import assert from 'node:assert/strict';
import worker from '../workers/bok-cloud-backup/worker.mjs';

const token = 'a'.repeat(64);
const objects = new Map();
const deleted = [];
const bucket = {
  async put(key, value, options) {
    const bytes = new Uint8Array(value);
    objects.set(key, { bytes, options });
    return { key, size: bytes.byteLength, etag: `etag-${key}` };
  },
  async list({ prefix }) {
    return {
      objects: [...objects.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key })),
    };
  },
  async delete(keys) {
    const values = Array.isArray(keys) ? keys : [keys];
    deleted.push(...values);
    values.forEach((key) => objects.delete(key));
  },
};
const env = { BACKUP_TOKEN: token, BACKUPS: bucket };

async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, '0')).join('');
}

async function request(path, init = {}) {
  return worker.fetch(new Request(`https://backup.example${path}`, init), env);
}

assert.equal((await request('/v1/health')).status, 401);
assert.deepEqual(
  await (await request('/v1/health', {
    headers: { Authorization: `Bearer ${token}` },
  })).json(),
  { ok: true },
);

const jsonBytes = new TextEncoder().encode('{"ok":true}\n');
const key = 'shared/bok-bookmarks.json';
const uploaded = await request(`/v1/objects/${key}`, {
  method: 'PUT',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'text/plain',
    'X-Bok-SHA256': await digest(jsonBytes),
    'X-Bok-Size': String(jsonBytes.length),
  },
  body: jsonBytes,
});
assert.equal(uploaded.status, 201);
assert.deepEqual(new Uint8Array(objects.get(key).bytes), jsonBytes);
assert.equal(objects.get(key).options.httpMetadata.contentType, 'application/json');

const invalidPaths = [
  'shared/unknown.json',
  'shared/%2e%2e/secret.json',
  'shared%2fbok-bookmarks.json',
  'devices/PERSONAL/bok-settings.json',
];
for (const invalidPath of invalidPaths) {
  assert.equal((await request(`/v1/objects/${invalidPath}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Bok-SHA256': await digest(jsonBytes),
    },
    body: jsonBytes,
  })).status, 404);
}

assert.equal((await request(`/v1/objects/${key}`, {
  method: 'PUT',
  headers: {
    Authorization: `Bearer ${token}`,
    'X-Bok-SHA256': '0'.repeat(64),
    'X-Bok-Size': String(jsonBytes.length),
  },
  body: jsonBytes,
})).status, 422);

assert.equal((await request(`/v1/objects/${key}`, {
  method: 'PUT',
  headers: {
    Authorization: `Bearer ${token}`,
    'X-Bok-SHA256': await digest(jsonBytes),
    'X-Bok-Size': String(jsonBytes.length + 1),
  },
  body: jsonBytes,
})).status, 422);

assert.equal((await request(`/v1/objects/${key}`, {
  method: 'PUT',
  headers: {
    Authorization: `Bearer ${token}`,
    'X-Bok-SHA256': await digest(jsonBytes),
    'X-Bok-Size': '01',
  },
  body: jsonBytes,
})).status, 400);

async function uploadHistory(historyKey) {
  const response = await request(`/v1/objects/${historyKey}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Bok-SHA256': await digest(jsonBytes),
      'X-Bok-Size': String(jsonBytes.length),
    },
    body: jsonBytes,
  });
  assert.equal(response.status, 201);
}

const historyPrefixes = [
  'devices/personal/history/bok-device-weekly-backup-personal-GENERATIONA-',
  'devices/work/history/bok-device-weekly-backup-work-GENERATIONB-',
  'shared/history/bok-shared-weekly-backup-personal-GENERATIONA-',
  'shared/history/bok-shared-weekly-backup-work-GENERATIONB-',
];
for (const prefix of historyPrefixes) {
  for (let week = 1; week <= 12; week += 1) {
    const date = `2026-09-${String(week).padStart(2, '0')}`;
    await uploadHistory(`${prefix}${date}.zip`);
  }
}
assert.equal(deleted.length, historyPrefixes.length * 2);
for (const prefix of historyPrefixes) {
  const retained = [...objects.keys()].filter((objectKey) => objectKey.startsWith(prefix));
  assert.equal(retained.length, 10);
  assert.equal(retained.some((objectKey) => objectKey.endsWith('2026-09-01.zip')), false);
  assert.equal(retained.some((objectKey) => objectKey.endsWith('2026-09-12.zip')), true);
}

console.log('Cloudflare backup worker checks passed');
