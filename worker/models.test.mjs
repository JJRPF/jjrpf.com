// Tests for worker/models.js. Run: node --test worker/
import test from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { validate, handleModels, slug } from './models.js';

// The Workers runtime has crypto.subtle.timingSafeEqual; Node has it in node:crypto.
if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(a, b);

// A minimal model with the CBLOB v1 layout validate() checks (not a working wake word).
function blob({ size = 0xA000, threshold = 0.9, rate = 16000, magic = 'CBLOBv1\n' } = {}) {
  const buf = new ArrayBuffer(size);
  const b = new Uint8Array(buf), v = new DataView(buf);
  b.set(new TextEncoder().encode(magic), 0);
  const words = [2, 0x30, 0x60, 0xA4, 0xA4, 0x4000, 0x40A4, 0x200, 0x42A4, 0x5000, 0x3E80, 0];
  words.forEach((w, i) => { if (8 + 4 * i + 4 <= size) v.setUint32(8 + 4 * i, w, true); });
  if (size >= 0x60) { v.setUint32(0x30, rate, true); v.setFloat32(0x30 + 28, threshold, true); }
  return buf;
}

class KV {
  constructor() { this.m = new Map(); }
  async get(k, type) {
    const e = this.m.get(k);
    if (!e) return null;
    return type === 'arrayBuffer' ? e.value : e.value;
  }
  async put(k, value, opts = {}) { this.m.set(k, { value, metadata: opts.metadata }); }
  async delete(k) { this.m.delete(k); }
  async list({ prefix }) {
    return { keys: [...this.m.entries()].filter(([k]) => k.startsWith(prefix))
      .map(([name, e]) => ({ name, metadata: e.metadata })), list_complete: true };
  }
}

const env = () => ({ MODELS: new KV(), STATUS_TOKEN: 'sekret' });
const req = (path, init = {}) => new Request('https://jjrpf.com' + path, init);
function form(fields, file = blob()) {
  const f = new FormData();
  if (file) f.set('file', new Blob([file]), 'model.bin');
  for (const [k, v] of Object.entries({ phrase: 'Hey Aurora', license: 'CC0-1.0', consent: 'yes', ...fields })) {
    if (v !== undefined) f.set(k, v);
  }
  return f;
}
const post = (e, f, ip = '1.2.3.4') => handleModels(req('/api/models', { method: 'POST', body: f,
  headers: { 'cf-connecting-ip': ip } }), e);
const auth = { authorization: 'Bearer sekret' };

test('validate accepts the layout and reads the threshold', () => {
  assert.deepEqual(validate(blob({ threshold: 1.25 })), { threshold: 1.25 });
});

test('validate refuses wrong sizes, magic, rates, thresholds and offsets', () => {
  assert.match(validate(blob({ size: 100 })).error, /exactly 40960/);
  assert.match(validate(blob({ magic: 'NOTABLOB' })).error, /CBLOB/);
  assert.match(validate(blob({ rate: 8000 })).error, /16000/);
  assert.match(validate(blob({ threshold: NaN })).error, /threshold/);
  const bad = blob();
  new DataView(bad).setUint32(8 + 4 * 5, 0xA000, true);        // network runs past the end
  assert.match(validate(bad).error, /past the end/);
});

test('an upload waits for review, then is listed and downloadable', async () => {
  const e = env();
  const r = await post(e, form({ description: 'Mine', author: 'J' }));
  assert.equal(r.status, 201);
  const { id, status } = await r.json();
  assert.equal(status, 'pending');
  assert.deepEqual((await (await handleModels(req('/api/models'), e)).json()).models, []);
  assert.equal((await handleModels(req(`/api/models/${id}`), e)).status, 404);
  assert.equal((await handleModels(req('/api/models?status=pending'), e)).status, 401);
  const q = await (await handleModels(req('/api/models?status=pending', { headers: auth }), e)).json();
  assert.equal(q.models[0].id, id);

  assert.equal((await handleModels(req(`/api/models/${id}/approve`, { method: 'POST' }), e)).status, 401);
  assert.equal((await handleModels(req(`/api/models/${id}/approve`, { method: 'POST', headers: auth }), e)).status, 200);
  const listed = (await (await handleModels(req('/api/models'), e)).json()).models;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].phrase, 'Hey Aurora');
  const meta = await (await handleModels(req(`/api/models/${id}`), e)).json();
  assert.equal(meta.ip, undefined);
  assert.equal(meta.download, `https://jjrpf.com/api/models/${id}/model.bin`);
  const bin = await handleModels(req(`/api/models/${id}/model.bin`), e);
  assert.equal(bin.headers.get('content-disposition'), 'attachment; filename="hey-aurora.bin"');
  assert.equal((await bin.arrayBuffer()).byteLength, 0xA000);
  const side = await (await handleModels(req(`/api/models/${id}/model.json`), e)).json();
  assert.equal(side.threshold, 0.9);
  assert.equal(side.slug, 'hey-aurora');
});

test('uploads need consent, a phrase, a license and a valid file', async () => {
  const e = env();
  assert.equal((await post(e, form({ consent: undefined }))).status, 400);
  assert.equal((await post(e, form({ phrase: '' }))).status, 400);
  assert.equal((await post(e, form({ license: 'GPL' }))).status, 400);
  assert.equal((await post(e, form({}, null))).status, 400);
  assert.equal((await post(e, form({}, blob({ size: 1000 })))).status, 422);
  assert.equal((await post(e, form({ website: 'spam' }))).status, 400);
});

test('the same file is stored once', async () => {
  const e = env();
  const { id } = await (await post(e, form({}))).json();
  const r = await post(e, form({ phrase: 'Other' }));
  assert.equal(r.status, 409);
  assert.equal((await r.json()).id, id);
});

test('at most five uploads a day from one address', async () => {
  const e = env();
  for (let i = 0; i < 5; i++) assert.equal((await post(e, form({}, blob({ threshold: 0.5 + i / 10 })))).status, 201);
  assert.equal((await post(e, form({}, blob({ threshold: 2 })))).status, 429);
  assert.equal((await post(e, form({}, blob({ threshold: 2 })), '5.6.7.8')).status, 201);
});

test('reject removes it entirely', async () => {
  const e = env();
  const { id } = await (await post(e, form({}))).json();
  assert.equal((await handleModels(req(`/api/models/${id}/reject`, { method: 'POST', headers: auth }), e)).status, 200);
  assert.equal(e.MODELS.m.size, 1);                       // only the rate-limit counter is left
  assert.equal((await post(e, form({}))).status, 201);     // and the file can come again
});

test('bad ids and paths are 404, without a namespace 503', async () => {
  const e = env();
  assert.equal((await handleModels(req('/api/models/BAD_ID_123'), e)).status, 404);
  assert.equal((await handleModels(req('/api/models/abc'), e)).status, 404);
  assert.equal((await handleModels(req('/api/models'), {})).status, 503);
});

test('slug', () => {
  assert.equal(slug('Hey, Aurora!'), 'hey-aurora');
  assert.equal(slug('***'), 'model');
});
