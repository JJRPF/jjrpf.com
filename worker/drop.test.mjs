// Tests for worker/drop.js. Run: node --test worker/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import {
  handleDrop,
  isValidName,
  parseTtl,
  randomSlug,
  timingSafeEqual,
  MAX_BYTES,
  DEFAULT_TTL,
  MIN_TTL,
  MAX_TTL,
} from './drop.js';
import worker from './index.js';

class KV {
  constructor(pageSize = 100) {
    this.m = new Map();
    this.pageSize = pageSize;
  }
  async get(k) {
    const e = this.m.get(k);
    return e ? e.value : null;
  }
  async getWithMetadata(k) {
    const e = this.m.get(k);
    if (!e) return { value: null, metadata: null };
    return { value: e.value, metadata: e.metadata ?? null };
  }
  async put(k, value, opts = {}) {
    this.m.set(k, {
      value,
      metadata: opts.metadata ?? null,
      expirationTtl: opts.expirationTtl,
    });
  }
  async delete(k) {
    this.m.delete(k);
  }
  async list({ prefix = '', cursor } = {}) {
    const all = [...this.m.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([name, e]) => ({ name, metadata: e.metadata }));
    const start = cursor ? Number(cursor) : 0;
    const keys = all.slice(start, start + this.pageSize);
    const next = start + this.pageSize;
    const list_complete = next >= all.length;
    return list_complete
      ? { keys, list_complete: true }
      : { keys, list_complete: false, cursor: String(next) };
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const req = (path, init = {}) => new Request('https://jjrpf.com' + path, init);
const auth = (token = 'secret-token') => ({ authorization: `Bearer ${token}` });
const env = (extra = {}) => ({ STATUS: new KV(), STATUS_TOKEN: 'secret-token', ...extra });

test('auth and KV binding fallback/precedence', async () => {
  // Missing token on all auth-required routes -> 503
  const noToken = { STATUS: new KV() };
  for (const [path, method] of [['/d/a.sh', 'PUT'], ['/d', 'POST'], ['/d/', 'GET'], ['/d', 'HEAD'], ['/d/a.sh', 'DELETE']]) {
    const r = await handleDrop(req(path, { method, headers: auth() }), noToken);
    assert.equal(r.status, 503, `${method} ${path} without token`);
  }

  // Missing, wrong, or malformed Authorization header -> 401
  const e = env();
  for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer ' }, { authorization: 'Bearer wrong' }]) {
    for (const [path, method] of [['/d/a.sh', 'PUT'], ['/d', 'POST'], ['/d', 'GET'], ['/d/', 'GET'], ['/d', 'HEAD'], ['/d/a.sh', 'DELETE']]) {
      const r = await handleDrop(req(path, { method, headers, body: method === 'PUT' || method === 'POST' ? 'hi' : undefined }), e);
      assert.equal(r.status, 401, `${method} ${path} with ${JSON.stringify(headers)}`);
    }
  }

  // DROP_TOKEN overrides STATUS_TOKEN
  const bothTokens = env({ DROP_TOKEN: 'drop-only' });
  assert.equal((await handleDrop(req('/d', { headers: auth('secret-token') }), bothTokens)).status, 401);
  assert.equal((await handleDrop(req('/d', { headers: auth('drop-only') }), bothTokens)).status, 200);

  // Missing both KV namespaces -> 503
  const noKv = { STATUS_TOKEN: 'secret-token' };
  assert.equal((await handleDrop(req('/d/a.sh'), noKv)).status, 503);
  assert.equal((await handleDrop(req('/d', { headers: auth() }), noKv)).status, 503);
  assert.equal((await handleDrop(req('/d/a.sh', { method: 'PUT', headers: auth(), body: 'x' }), noKv)).status, 503);
  assert.equal((await handleDrop(req('/d', { method: 'POST', headers: auth(), body: 'x' }), noKv)).status, 503);
  assert.equal((await handleDrop(req('/d/a.sh', { method: 'DELETE', headers: auth() }), noKv)).status, 503);

  // DROPS overrides STATUS KV
  const dropsKv = new KV();
  const statusKv = new KV();
  const bothKv = { DROPS: dropsKv, STATUS: statusKv, STATUS_TOKEN: 'secret-token' };
  assert.equal((await handleDrop(req('/d/x.txt', { method: 'PUT', headers: auth(), body: 'hi' }), bothKv)).status, 200);
  assert.equal(dropsKv.m.has('drop:x.txt'), true);
  assert.equal(statusKv.m.has('drop:x.txt'), false);
});

test('timing-safe token check uses crypto.subtle.timingSafeEqual safely', async () => {
  const enc = new TextEncoder();
  assert.equal(timingSafeEqual(enc.encode('abc'), enc.encode('abc')), true);
  assert.equal(timingSafeEqual(enc.encode('abc'), enc.encode('abd')), false);
  assert.equal(timingSafeEqual(enc.encode('abc'), enc.encode('abcd')), false);

  const original = crypto.subtle.timingSafeEqual;
  let calls = 0;
  crypto.subtle.timingSafeEqual = (a, b) => {
    calls++;
    // Match Cloudflare Workers behavior: throws TypeError on unequal byte lengths.
    return nodeTimingSafeEqual(a, b);
  };
  try {
    const e = env({ STATUS_TOKEN: '1234567890' });
    // Same-length mismatch invokes crypto.subtle.timingSafeEqual
    assert.equal((await handleDrop(req('/d', { headers: auth('0987654321') }), e)).status, 401);
    assert.equal(calls, 1);
    // Different-length mismatch must not throw (guard runs first)
    assert.equal((await handleDrop(req('/d', { headers: auth('short') }), e)).status, 401);
    assert.equal(calls, 1);
    // Matching token invokes crypto.subtle.timingSafeEqual and succeeds
    assert.equal((await handleDrop(req('/d', { headers: auth('1234567890') }), e)).status, 200);
    assert.equal(calls, 2);
  } finally {
    crypto.subtle.timingSafeEqual = original;
  }
});

test('PUT / GET / HEAD / DELETE lifecycle, headers, BOM, and SHA-256', async () => {
  const e = env();
  const bomAndUnicode = '\uFEFF#!/bin/sh\necho "héllo 🚀"\n';
  const expectedBytes = new TextEncoder().encode(bomAndUnicode);
  const expectedHash = sha256(expectedBytes);

  const put = await handleDrop(req('/d/setup.sh', {
    method: 'PUT',
    headers: auth(),
    body: expectedBytes,
  }), e);
  assert.equal(put.status, 200);
  const meta = await put.json();
  assert.equal(meta.name, 'setup.sh');
  assert.equal(meta.url, 'https://jjrpf.com/d/setup.sh');
  assert.equal(meta.bytes, expectedBytes.byteLength);
  assert.equal(meta.sha256, expectedHash);
  assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  assert.ok(meta.updated);
  assert.ok(meta.expires);
  assert.equal(e.STATUS.m.has('drop:setup.sh'), true);

  // Public GET (no auth)
  const get = await handleDrop(req('/d/setup.sh'), e);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(get.headers.get('cache-control'), 'no-store');
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(get.headers.get('x-robots-tag'), 'noindex');
  assert.equal(get.headers.get('x-drop-sha256'), expectedHash);
  assert.equal(get.headers.get('content-length'), String(expectedBytes.byteLength));
  const fetchedBytes = new Uint8Array(await get.arrayBuffer());
  assert.deepEqual(fetchedBytes, expectedBytes);

  // Public HEAD (no auth)
  const head = await handleDrop(req('/d/setup.sh', { method: 'HEAD' }), e);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(head.headers.get('cache-control'), 'no-store');
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(head.headers.get('x-robots-tag'), 'noindex');
  assert.equal(head.headers.get('x-drop-sha256'), expectedHash);
  assert.equal(head.headers.get('content-length'), String(expectedBytes.byteLength));
  assert.equal(await head.text(), '');

  // Empty (0-byte) drop works and is not treated as missing
  const emptyPut = await handleDrop(req('/d/empty.txt', { method: 'PUT', headers: auth(), body: '' }), e);
  assert.equal(emptyPut.status, 200);
  assert.equal((await emptyPut.json()).bytes, 0);
  const emptyGet = await handleDrop(req('/d/empty.txt'), e);
  assert.equal(emptyGet.status, 200);
  assert.equal(await emptyGet.text(), '');
  assert.equal(emptyGet.headers.get('x-drop-sha256'), sha256(''));

  // Missing drop -> 404 plain text
  const missing = await handleDrop(req('/d/does-not-exist'), e);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-type'), 'text/plain; charset=utf-8');

  // DELETE removes immediately
  const del = await handleDrop(req('/d/setup.sh', { method: 'DELETE', headers: auth() }), e);
  assert.equal(del.status, 200);
  assert.deepEqual(await del.json(), { deleted: true, name: 'setup.sh' });
  assert.equal((await handleDrop(req('/d/setup.sh'), e)).status, 404);
});

test('POST generates random 12-char slug and supports ?ext= and ?name=', async () => {
  const e = env();

  const r1 = await handleDrop(req('/d', { method: 'POST', headers: auth(), body: 'one' }), e);
  assert.equal(r1.status, 201);
  const j1 = await r1.json();
  assert.match(j1.name, /^[A-Za-z0-9]{12}$/);
  assert.equal(j1.url, `https://jjrpf.com/d/${j1.name}`);
  assert.equal(await (await handleDrop(req(`/d/${j1.name}`), e)).text(), 'one');

  const r2 = await handleDrop(req('/d/', { method: 'POST', headers: auth(), body: 'two' }), e);
  assert.equal(r2.status, 201);
  assert.match((await r2.json()).name, /^[A-Za-z0-9]{12}$/);

  const rExt = await handleDrop(req('/d?ext=sh', { method: 'POST', headers: auth(), body: '#!/bin/sh' }), e);
  assert.equal(rExt.status, 201);
  assert.match((await rExt.json()).name, /^[A-Za-z0-9]{12}\.sh$/);

  const rDotExt = await handleDrop(req('/d?ext=.py', { method: 'POST', headers: auth(), body: 'print(1)' }), e);
  assert.equal(rDotExt.status, 201);
  assert.match((await rDotExt.json()).name, /^[A-Za-z0-9]{12}\.py$/);

  const rSan = await handleDrop(req('/d?ext=../bad!', { method: 'POST', headers: auth(), body: 'ok' }), e);
  assert.equal(rSan.status, 201);
  assert.match((await rSan.json()).name, /^[A-Za-z0-9]{12}\.bad$/);

  const rEmptyExt = await handleDrop(req('/d?ext=...', { method: 'POST', headers: auth(), body: 'ok' }), e);
  assert.equal(rEmptyExt.status, 201);
  assert.match((await rEmptyExt.json()).name, /^[A-Za-z0-9]{12}$/);

  const rName = await handleDrop(req('/d?name=custom_1.txt', { method: 'POST', headers: auth(), body: 'named' }), e);
  assert.equal(rName.status, 201);
  assert.equal((await rName.json()).name, 'custom_1.txt');
  assert.equal(await (await handleDrop(req('/d/custom_1.txt'), e)).text(), 'named');

  const rBadName = await handleDrop(req('/d?name=bad..name', { method: 'POST', headers: auth(), body: 'no' }), e);
  assert.equal(rBadName.status, 400);

  // randomSlug always yields valid names of requested length
  for (let i = 0; i < 20; i++) {
    const s = randomSlug(12);
    assert.equal(s.length, 12);
    assert.equal(isValidName(s), true);
  }
});

test('slug validation accepts valid names and rejects invalid ones', async () => {
  const e = env();
  for (const ok of ['a', 'A1._-b', 'z'.repeat(80)]) {
    assert.equal(isValidName(ok), true, ok);
    assert.equal((await handleDrop(req(`/d/${ok}`, { method: 'PUT', headers: auth(), body: 'ok' }), e)).status, 200);
  }

  for (const bad of ['.hidden', '-leading', 'foo..bar', 'foo%2e%2ebar', '%2e%2e%2fetc', 'foo/bar', 'z'.repeat(81), 'foo$bar', 'has space']) {
    const decoded = (() => { try { return decodeURIComponent(bad); } catch { return bad; } })();
    if (!bad.includes('/')) assert.equal(isValidName(decoded), false, bad);
    assert.equal((await handleDrop(req(`/d/${bad}`, { method: 'PUT', headers: auth(), body: 'no' }), e)).status, 400, `PUT ${bad}`);
    assert.equal((await handleDrop(req(`/d/${bad}`), e)).status, 400, `GET ${bad}`);
    assert.equal((await handleDrop(req(`/d/${bad}`, { method: 'DELETE', headers: auth() }), e)).status, 400, `DELETE ${bad}`);
  }
  assert.equal(isValidName('..'), false);
  assert.equal((await handleDrop(req('/d?name=%2e%2e', { method: 'POST', headers: auth(), body: 'no' }), e)).status, 400);
  // WHATWG URL normalizes /d/%2e%2e to /, which handleDrop safely rejects as 404.
  assert.equal((await handleDrop(req('/d/%2e%2e', { method: 'PUT', headers: auth(), body: 'no' }), e)).status, 404);
});

test('size limit (1 MiB) and UTF-8 validation', async () => {
  const e = env();

  // Exact 1 MiB succeeds
  const exact = new Uint8Array(MAX_BYTES).fill(0x61);
  const ok = await handleDrop(req('/d/exact.txt', { method: 'PUT', headers: auth(), body: exact }), e);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).bytes, MAX_BYTES);

  // Over 1 MiB with content-length header -> 413
  const over = new Uint8Array(MAX_BYTES + 1).fill(0x61);
  const rHeader = await handleDrop(req('/d/over-header.txt', {
    method: 'PUT',
    headers: { ...auth(), 'content-length': String(over.byteLength) },
    body: over,
  }), e);
  assert.equal(rHeader.status, 413);

  // Over 1 MiB via stream without content-length header -> 413
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_BYTES).fill(0x62));
      controller.enqueue(new Uint8Array([0x62]));
      controller.close();
    },
  });
  const rStream = await handleDrop(new Request('https://jjrpf.com/d/over-stream.txt', {
    method: 'PUT',
    headers: auth(),
    body: stream,
    duplex: 'half',
  }), e);
  assert.equal(rStream.status, 413);
  assert.equal(e.STATUS.m.has('drop:over-stream.txt'), false);

  // Invalid UTF-8 bytes -> 400
  const invalidUtf8 = await handleDrop(req('/d/bad-utf8.txt', {
    method: 'PUT',
    headers: auth(),
    body: new Uint8Array([0xff, 0xfe]),
  }), e);
  assert.equal(invalidUtf8.status, 400);
});

test('TTL handling: default 7d, 0/never, boundaries 60..2592000, and invalid values', async () => {
  assert.deepEqual(parseTtl(null), { ttl: DEFAULT_TTL });
  assert.deepEqual(parseTtl(''), { ttl: DEFAULT_TTL });
  assert.deepEqual(parseTtl('0'), { ttl: null });
  assert.deepEqual(parseTtl('never'), { ttl: null });
  assert.deepEqual(parseTtl('NEVER'), { ttl: null });
  assert.deepEqual(parseTtl(String(MIN_TTL)), { ttl: MIN_TTL });
  assert.deepEqual(parseTtl(String(MAX_TTL)), { ttl: MAX_TTL });
  for (const bad of ['59', '2592001', '-1', 'abc', '60.5']) {
    assert.ok(parseTtl(bad).error, `expected error for ${bad}`);
  }

  const e = env();
  const rDef = await (await handleDrop(req('/d/def.txt', { method: 'PUT', headers: auth(), body: 'd' }), e)).json();
  assert.equal(e.STATUS.m.get('drop:def.txt').expirationTtl, DEFAULT_TTL);
  const delta = Date.parse(rDef.expires) - Date.parse(rDef.updated);
  assert.equal(delta, DEFAULT_TTL * 1000);

  for (const param of ['0', 'never', 'NEVER']) {
    const key = `perm-${param}.txt`;
    const r = await (await handleDrop(req(`/d/${key}?ttl=${param}`, { method: 'PUT', headers: auth(), body: 'p' }), e)).json();
    assert.equal(e.STATUS.m.get(`drop:${key}`).expirationTtl, undefined);
    assert.equal(r.expires, null);
  }

  for (const ttl of [MIN_TTL, MAX_TTL]) {
    const key = `t-${ttl}.txt`;
    const res = await handleDrop(req(`/d/${key}?ttl=${ttl}`, { method: 'PUT', headers: auth(), body: 't' }), e);
    assert.equal(res.status, 200);
    assert.equal(e.STATUS.m.get(`drop:${key}`).expirationTtl, ttl);
  }

  for (const bad of ['59', '2592001', '-1', 'abc', '60.5']) {
    const res = await handleDrop(req(`/d/bad.txt?ttl=${bad}`, { method: 'PUT', headers: auth(), body: 'b' }), e);
    assert.equal(res.status, 400, `ttl=${bad}`);
  }
});

test('list requires auth, filters drop: prefix, paginates, and sorts newest first', async () => {
  const kv = new KV(1); // force pagination across every key
  await kv.put('s2r-message', 'unrelated status message', { metadata: { updated: '2026-12-01T00:00:00.000Z' } });
  const e = env({ STATUS: kv });

  // Unauthenticated list refusal
  for (const [path, method] of [['/d', 'GET'], ['/d/', 'GET'], ['/d', 'HEAD']]) {
    assert.equal((await handleDrop(req(path, { method }), e)).status, 401);
  }

  // Insert drops with explicit distinct timestamps
  await kv.put('drop:older.sh', 'old', {
    metadata: { name: 'older.sh', bytes: 3, sha256: sha256('old'), updated: '2026-12-01T00:00:00.000Z', expires: null },
  });
  await kv.put('drop:newer.sh', 'new', {
    metadata: { name: 'newer.sh', bytes: 3, sha256: sha256('new'), updated: '2026-12-02T00:00:00.000Z', expires: null },
  });

  const r1 = await handleDrop(req('/d', { headers: auth() }), e);
  assert.equal(r1.status, 200);
  const { drops } = await r1.json();
  assert.deepEqual(drops.map((d) => d.name), ['newer.sh', 'older.sh']);
  assert.equal(drops[0].url, 'https://jjrpf.com/d/newer.sh');
  assert.equal(drops[0].sha256, sha256('new'));

  const r2 = await handleDrop(req('/d/', { headers: auth() }), e);
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).drops.length, 2);
});

test('worker/index.js routes /d without hijacking other paths', async () => {
  const assetsSeen = [];
  const e = env({
    ASSETS: {
      fetch: async (r) => {
        assetsSeen.push(new URL(r.url).pathname);
        return new Response('asset', { status: 200 });
      },
    },
  });

  const put = await worker.fetch(req('/d/hello.txt', { method: 'PUT', headers: auth(), body: 'hello' }), e, {});
  assert.equal(put.status, 200);
  const get = await worker.fetch(req('/d/hello.txt'), e, {});
  assert.equal(get.status, 200);
  assert.equal(await get.text(), 'hello');
  assert.equal((await worker.fetch(req('/d'), e, {})).status, 401);
  assert.equal((await worker.fetch(req('/d', { headers: auth() }), e, {})).status, 200);

  const other = await worker.fetch(req('/docs'), e, {});
  assert.equal(other.status, 200);
  assert.deepEqual(assetsSeen, ['/docs']);
});
