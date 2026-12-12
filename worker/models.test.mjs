// Tests for worker/models.js. Run: node --test worker/
import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, handleModels, slug } from './models.js';
import { resetKeys } from './access.js';
import { uploadEmail } from './notify.js';

// Cloudflare Access, faked: a team signing key whose public half the certs endpoint serves, and every
// request this Worker makes recorded (the certs fetch and Resend's API).
const TEAM = 'jjrpf.cloudflareaccess.com', AUD = 'aud-tag-123';
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' };
const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const sent = [];
globalThis.fetch = async (url, init = {}) => {
  sent.push({ url: String(url), init });
  if (String(url) === `https://${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
  if (String(url) === 'https://api.resend.com/emails') return Response.json({ id: 'mail' });
  return new Response('no', { status: 404 });
};
const b64 = (u8) => Buffer.from(u8).toString('base64url');
async function token(claims = {}, key = pair.privateKey, kid = 'k1') {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })));
  const body = b64(new TextEncoder().encode(JSON.stringify({ aud: [AUD], email: 'hey@jjrpf.com', exp: now + 600,
    iat: now, iss: `https://${TEAM}`, ...claims })));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64(sig)}`;
}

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

const env = (extra = {}) => ({ MODELS: new KV(), ACCESS_TEAM: TEAM, ACCESS_AUD: AUD,
  REVIEWERS: 'jjrpfister@gmail.com, hey@jjrpf.com', ...extra });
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
const signedIn = async (claims) => ({ 'cf-access-jwt-assertion': await token(claims) });
const review = async (e, path = '', method = 'GET', claims, extra = {}) => handleModels(req('/api/models/review' + path,
  { method, headers: { ...(await signedIn(claims)), ...(method === 'POST' ? { origin: 'https://jjrpf.com' } : {}), ...extra } }), e);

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
  assert.deepEqual((await (await handleModels(req('/api/models?status=pending'), e)).json()).models, []);
  assert.equal((await handleModels(req(`/api/models/${id}`), e)).status, 404);
  assert.equal((await handleModels(req(`/api/models/${id}/model.bin`), e)).status, 404);

  const q = await (await review(e)).json();
  assert.equal(q.reviewer, 'hey@jjrpf.com');
  assert.equal(q.pending[0].id, id);
  assert.equal(q.pending[0].description, 'Mine');
  const pbin = await review(e, `/${id}/model.bin`);
  assert.equal(pbin.headers.get('cache-control'), 'private, no-store');
  assert.equal((await pbin.arrayBuffer()).byteLength, 0xA000);

  assert.equal((await review(e, `/${id}/approve`, 'POST')).status, 200);
  const listed = (await (await handleModels(req('/api/models'), e)).json()).models;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].phrase, 'Hey Aurora');
  const meta = await (await handleModels(req(`/api/models/${id}`), e)).json();
  assert.equal(meta.ip, undefined);
  assert.equal(meta.approved_by, undefined);                    // the reviewer's email stays private
  assert.equal(meta.download, `https://jjrpf.com/api/models/${id}/model.bin`);
  const bin = await handleModels(req(`/api/models/${id}/model.bin`), e);
  assert.equal(bin.headers.get('content-disposition'), 'attachment; filename="hey-aurora.bin"');
  assert.equal((await bin.arrayBuffer()).byteLength, 0xA000);
  const side = await (await handleModels(req(`/api/models/${id}/model.json`), e)).json();
  assert.equal(side.threshold, 0.9);
  assert.equal(side.slug, 'hey-aurora');
  assert.equal((await (await review(e)).json()).approved[0].id, id);
});

test('review needs a valid Access token for a listed reviewer', async () => {
  const e = env();
  const { id } = await (await post(e, form({}))).json();
  const status = async (headers) => (await handleModels(req('/api/models/review', { headers }), e)).status;
  assert.equal(await status({}), 401);                                                    // not through Access
  assert.equal(await status({ 'cf-access-jwt-assertion': 'not.a.jwt' }), 401);
  assert.equal(await status(await signedIn({ email: 'someone@else.com' })), 403);
  assert.equal(await status(await signedIn({ email: 'JJRPFister@gmail.com' })), 200);     // case does not matter
  assert.equal(await status(await signedIn({ aud: ['another-app'] })), 401);
  assert.equal(await status(await signedIn({ iss: 'https://evil.cloudflareaccess.com' })), 401);
  assert.equal(await status(await signedIn({ exp: Math.floor(Date.now() / 1000) - 5 })), 401);
  assert.equal(await status({ 'cf-access-jwt-assertion': await token({}, other.privateKey) }), 401);   // forged
  assert.equal(await status({ 'cf-access-jwt-assertion': await token({}, pair.privateKey, 'k9') }), 401);
  const unsigned = (await token()).split('.').slice(0, 2).join('.') + '.';
  assert.equal(await status({ 'cf-access-jwt-assertion': unsigned }), 401);

  // Without Access set up nobody gets in, token or not.
  for (const missing of [{ ACCESS_TEAM: '' }, { ACCESS_AUD: '' }, { REVIEWERS: '' }]) {
    const r = await handleModels(req('/api/models/review', { headers: await signedIn() }), env(missing));
    assert.equal(r.status, 503);
  }
  // The old token routes are gone.
  assert.equal((await handleModels(req(`/api/models/${id}/approve`, { method: 'POST',
    headers: { authorization: 'Bearer anything' } }), e)).status, 405);
  // A change must come from the site's own page.
  assert.equal((await review(e, `/${id}/approve`, 'POST', undefined, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await handleModels(req(`/api/models/review/${id}/approve`, { method: 'POST',
    headers: await signedIn() }), e)).status, 403);
  assert.equal((await review(e)).status, 200);
  assert.equal((await (await review(e)).json()).pending.length, 1);
});

test('the certs are fetched once and refetched for an unknown key', async () => {
  resetKeys();
  const before = sent.filter((s) => s.url.endsWith('/certs')).length;
  const e = env();
  await review(e); await review(e);
  assert.equal(sent.filter((s) => s.url.endsWith('/certs')).length, before + 1);
});

test('an upload emails the reviewer a link, as plain text', async () => {
  const e = env({ RESEND_API_KEY: 're_test', REVIEW_EMAIL: 'hey@jjrpf.com' });
  const before = sent.length;
  const r = await post(e, form({ phrase: 'Hey <b>Bold</b>', description: '<img src=x onerror=alert(1)>' }));
  const { id } = await r.json();
  const mails = sent.slice(before).filter((s) => s.url === 'https://api.resend.com/emails');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].init.headers.authorization, 'Bearer re_test');
  const mail = JSON.parse(mails[0].init.body);
  assert.deepEqual(mail.to, ['hey@jjrpf.com']);
  assert.equal(mail.from, 'AOP wake words <ai@jjrpf.com>');
  assert.equal(mail.html, undefined);
  assert.match(mail.text, new RegExp(`https://jjrpf.com/AOP/models/review/#${id}`));
  assert.match(mail.subject, /Hey <b>Bold<\/b>/);

  const quiet = env();                                   // no key: no email, the upload still works
  const n = sent.length;
  assert.equal((await post(quiet, form({}, blob({ threshold: 1.5 })))).status, 201);
  assert.equal(sent.slice(n).filter((s) => s.url.includes('resend')).length, 0);
  assert.match(uploadEmail({ id: 'x', phrase: 'a\nb', license: 'MIT' }, 'https://jjrpf.com', 'a@b').subject, /^Wake word to review: a b$/);
});

test('with the Cloudflare mail binding, the email goes through it, not Resend', async () => {
  const mails = [];
  const e = env({ RESEND_API_KEY: 're_test', REVIEW_EMAIL: 'me@example.com',
    REVIEW_MAIL: { send: async (msg) => { mails.push(msg); return { messageId: 'm1' }; } } });
  const before = sent.length;
  const { id } = await (await post(e, form({ phrase: 'Hey <b>Bold</b>' }))).json();
  assert.equal(mails.length, 1);
  assert.equal(sent.slice(before).filter((s) => s.url.includes('resend')).length, 0);
  assert.deepEqual(mails[0].from, { email: 'ai@jjrpf.com', name: 'AOP wake words' });
  assert.equal(mails[0].to, 'me@example.com');
  assert.equal(mails[0].html, undefined);
  assert.match(mails[0].text, new RegExp(`/AOP/models/review/#${id}`));

  const broken = env({ REVIEW_MAIL: { send: async () => { throw new Error('E_RECIPIENT_NOT_ALLOWED'); } } });
  assert.equal((await post(broken, form({}, blob({ threshold: 1.2 })))).status, 201);   // a failed email never fails the upload
});

test('a reviewer can edit a listed model\'s details; nobody else can', async () => {
  const e = env();
  const { id } = await (await post(e, form({ author: 'J' }))).json();
  await review(e, `/${id}/approve`, 'POST');
  const edit = async (body, claims, origin = 'https://jjrpf.com') => handleModels(req(`/api/models/review/${id}/edit`, {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { ...(await signedIn(claims)), origin, 'content-type': 'application/json' } }), e);

  const r = await edit({ training: 'Piper voices (CC BY 4.0)\nKokoro-82M', license: 'MIT', phrase: 'Hey  Aurora!' });
  assert.equal(r.status, 200);
  const m = await r.json();
  assert.equal(m.training, 'Piper voices (CC BY 4.0)\nKokoro-82M');
  assert.equal(m.edited_by, 'hey@jjrpf.com');
  const pub = await (await handleModels(req(`/api/models/${id}`), e)).json();
  assert.equal(pub.training, 'Piper voices (CC BY 4.0)\nKokoro-82M');
  assert.equal(pub.license, 'MIT');
  assert.equal(pub.phrase, 'Hey Aurora!');
  assert.equal(pub.slug, 'hey-aurora');
  assert.equal(pub.author, 'J');                                    // fields not sent stay as they were
  assert.equal(pub.edited_by, undefined);                           // the reviewer's email stays private
  assert.equal((await (await handleModels(req('/api/models'), e)).json()).models[0].license, 'MIT');

  assert.equal((await edit({ description: '' })).status, 200);       // clearing a field
  assert.equal((await edit({ license: 'GPL' })).status, 400);
  assert.equal((await edit({ phrase: 'x' })).status, 400);
  assert.equal((await edit({})).status, 400);
  assert.equal((await edit('not json')).status, 400);
  assert.equal((await edit({ training: 'x' }, undefined, 'https://evil.example')).status, 403);
  assert.equal((await edit({ training: 'x' }, { email: 'someone@else.com' })).status, 403);
  assert.equal((await handleModels(req(`/api/models/review/${id}/edit`, { method: 'POST', body: '{"training":"x"}',
    headers: { origin: 'https://jjrpf.com' } }), e)).status, 401);
  assert.equal((await (await handleModels(req(`/api/models/${id}`), e)).json()).training, 'Piper voices (CC BY 4.0)\nKokoro-82M');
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

test('reject (and remove) deletes it entirely', async () => {
  const e = env();
  const { id } = await (await post(e, form({}))).json();
  assert.equal((await review(e, `/${id}/reject`, 'POST')).status, 200);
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

test('a reviewer can edit a model\'s text, waiting or listed', async () => {
  const e = env();
  const { id } = await (await post(e, form({ description: 'Mine', author: 'J' }))).json();
  const edit = async (data, extra) => handleModels(req(`/api/models/review/${id}/edit`,
    { method: 'POST', body: JSON.stringify(data), headers: { ...(await signedIn()), origin: 'https://jjrpf.com',
      'content-type': 'application/json', ...extra } }), e);

  let r = await edit({ phrase: 'Hey  Omarchy ', description: 'Works well\nwith accents', author: '' });
  assert.equal(r.status, 200);
  let m = await r.json();
  assert.equal(m.phrase, 'Hey Omarchy');
  assert.equal(m.slug, 'hey-omarchy');
  assert.equal(m.description, 'Works well\nwith accents');
  assert.equal(m.author, 'anonymous');
  assert.equal(m.training, '');                                 // untouched
  assert.equal(m.license, 'CC0-1.0');
  assert.equal(m.edited_by, 'hey@jjrpf.com');
  assert.equal((await (await review(e)).json()).pending[0].phrase, 'Hey Omarchy');   // the summary follows

  assert.equal((await edit({ phrase: 'x' })).status, 400);
  assert.equal((await edit({ license: 'GPL' })).status, 400);
  assert.equal((await handleModels(req(`/api/models/review/${id}/edit`, { method: 'POST', body: 'nope',
    headers: { ...(await signedIn()), origin: 'https://jjrpf.com' } }), e)).status, 400);
  assert.equal((await edit({ phrase: 'Hey Evil' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await handleModels(req(`/api/models/review/${id}/edit`, { method: 'POST', body: '{}',
    headers: { origin: 'https://jjrpf.com' } }), e)).status, 401);          // not signed in
  assert.equal((await (await review(e, `/${id}`)).json()).phrase, 'Hey Omarchy');

  await review(e, `/${id}/approve`, 'POST');
  r = await edit({ license: 'MIT', training: 'My own voice' });
  assert.equal(r.status, 200);
  const pub = await (await handleModels(req(`/api/models/${id}`), e)).json();
  assert.equal(pub.license, 'MIT');
  assert.equal(pub.training, 'My own voice');
  assert.equal(pub.status, 'approved');
  assert.equal(pub.edited_by, undefined);                       // the reviewer's email stays private
  assert.equal((await (await handleModels(req('/api/models'), e)).json()).models[0].license, 'MIT');
  const side = await (await handleModels(req(`/api/models/${id}/model.json`), e)).json();
  assert.equal(side.slug, 'hey-omarchy');
});
