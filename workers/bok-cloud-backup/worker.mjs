const MAX_OBJECT_SIZE = 32 * 1024 * 1024;
const API_OBJECTS_PATH = '/v1/objects/';

const CURRENT_FILE_PATTERN = /^(?:devices\/[a-z0-9_-]{1,32}\/(?:device\.json|bok-saved-pages\.json|bok-settings\.json)|shared\/(?:bok-bookmarks\.json|bok-reading-list\.json|bok-bookmark-archive\.json))$/;
const DEVICE_HISTORY_PATTERN = /^devices\/([a-z0-9_-]{1,32})\/history\/bok-device-weekly-backup-\1-([0-9A-Za-z]+)-\d{4}-\d{2}-\d{2}\.zip$/;
const SHARED_HISTORY_PATTERN = /^shared\/history\/bok-shared-weekly-backup-([a-z0-9_-]{1,32})-([0-9A-Za-z]+)-\d{4}-\d{2}-\d{2}\.zip$/;

function jsonResponse(body, status) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function bytesToHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0')).join('');
}

async function secretsMatch(candidate, expected) {
  const encoder = new TextEncoder();
  const [candidateHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(candidate)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const left = new Uint8Array(candidateHash);
  const right = new Uint8Array(expectedHash);
  let difference = candidate.length === expected.length ? 0 : 1;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

async function isAuthorized(request, env) {
  if (typeof env.BACKUP_TOKEN !== 'string' || env.BACKUP_TOKEN.length < 32) {
    return false;
  }
  const authorization = request.headers.get('Authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) return false;
  return secretsMatch(authorization.slice('Bearer '.length), env.BACKUP_TOKEN);
}

function decodeObjectKey(pathname) {
  const markerIndex = pathname.lastIndexOf(API_OBJECTS_PATH);
  if (markerIndex < 0) return null;
  const encodedKey = pathname.slice(markerIndex + API_OBJECTS_PATH.length);
  if (!encodedKey || /%2f|%5c/i.test(encodedKey)) return null;
  let key;
  try {
    key = encodedKey.split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
  return CURRENT_FILE_PATTERN.test(key) ||
    DEVICE_HISTORY_PATTERN.test(key) ||
    SHARED_HISTORY_PATTERN.test(key)
    ? key
    : null;
}

function expectedContentType(key) {
  return key.endsWith('.zip') ? 'application/zip' : 'application/json';
}

function retentionPrefix(key) {
  const deviceMatch = key.match(DEVICE_HISTORY_PATTERN);
  if (deviceMatch) {
    return `devices/${deviceMatch[1]}/history/bok-device-weekly-backup-${deviceMatch[1]}-${deviceMatch[2]}-`;
  }
  const sharedMatch = key.match(SHARED_HISTORY_PATTERN);
  if (sharedMatch) {
    return `shared/history/bok-shared-weekly-backup-${sharedMatch[1]}-${sharedMatch[2]}-`;
  }
  return null;
}

async function pruneHistory(bucket, key) {
  const prefix = retentionPrefix(key);
  if (!prefix) return;
  const listed = await bucket.list({ prefix });
  const oldKeys = listed.objects
    .map((object) => object.key)
    .sort()
    .reverse()
    .slice(10);
  if (oldKeys.length > 0) await bucket.delete(oldKeys);
}

async function uploadObject(request, env, key) {
  const expectedSize = request.headers.get('X-Bok-Size') ?? '';
  if (!/^(?:0|[1-9]\d*)$/.test(expectedSize)) {
    return jsonResponse({ ok: false, error: 'Invalid size' }, 400);
  }
  const declaredSize = Number(expectedSize);
  if (!Number.isSafeInteger(declaredSize)) {
    return jsonResponse({ ok: false, error: 'Invalid size' }, 400);
  }
  if (declaredSize > MAX_OBJECT_SIZE) {
    return jsonResponse({ ok: false, error: 'Object too large' }, 413);
  }

  const declaredLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_OBJECT_SIZE) {
    return jsonResponse({ ok: false, error: 'Object too large' }, 413);
  }

  const expectedHash = request.headers.get('X-Bok-SHA256') ?? '';
  if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
    return jsonResponse({ ok: false, error: 'Invalid checksum' }, 400);
  }

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_OBJECT_SIZE) {
    return jsonResponse({ ok: false, error: 'Object too large' }, 413);
  }
  if (bytes.byteLength !== declaredSize) {
    return jsonResponse({ ok: false, error: 'Size mismatch' }, 422);
  }
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const actualHash = bytesToHex(hash);
  if (actualHash !== expectedHash) {
    return jsonResponse({ ok: false, error: 'Checksum mismatch' }, 422);
  }

  const object = await env.BACKUPS.put(key, bytes, {
    sha256: hash,
    httpMetadata: {
      contentType: expectedContentType(key),
      cacheControl: 'no-store',
    },
    customMetadata: { sha256: actualHash },
  });
  if (!object || object.size !== bytes.byteLength) {
    return jsonResponse({ ok: false, error: 'Storage verification failed' }, 502);
  }
  await pruneHistory(env.BACKUPS, key);
  return jsonResponse({
    ok: true,
    key,
    size: object.size,
    sha256: actualHash,
    etag: object.etag,
  }, 201);
}

export default {
  async fetch(request, env) {
    if (!(await isAuthorized(request, env))) {
      return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
    }

    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname.endsWith('/v1/health')) {
      return jsonResponse({ ok: true }, 200);
    }
    if (request.method !== 'PUT') {
      return jsonResponse({ ok: false, error: 'Not found' }, 404);
    }
    const key = decodeObjectKey(pathname);
    if (!key) return jsonResponse({ ok: false, error: 'Not found' }, 404);

    try {
      return await uploadObject(request, env, key);
    } catch {
      return jsonResponse({ ok: false, error: 'Upload failed' }, 500);
    }
  },
};
