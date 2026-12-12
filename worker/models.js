// Wake-word models for the AOP: a small public library people can upload to, share and download from.
//
//   GET    /api/models                       approved models, newest first
//   GET    /api/models/<id>                  one model's details
//   GET    /api/models/<id>/model.bin        the model file (CBLOB, 40960 bytes)
//   GET    /api/models/<id>/model.json       the details aopww reads beside it (aopww install <url>)
//   POST   /api/models                       upload (multipart form: file, phrase, description, author, license,
//                                            training, consent); it waits for review before it is listed
//
// Review, for the people in REVIEWERS signed in through Cloudflare Access (worker/access.js), shown on
// /AOP/models/review/. An upload emails the reviewer a link there (worker/notify.js).
//   GET    /api/models/review                     who is signed in, the waiting models in full, the listed ones
//   GET    /api/models/review/<id>                one model in full, whatever its status
//   GET    /api/models/review/<id>/model.bin      its file
//   POST   /api/models/review/<id>/approve        list it
//   POST   /api/models/review/<id>/reject|remove  delete it (a waiting one, or one already listed)
//   POST   /api/models/review/<id>/edit           change its phrase, author, license, description or training
//                                                 (JSON; the fields given), waiting or listed
//
// Storage is the MODELS KV namespace (free plan: 1 GB, 1000 writes a day; a model is 40 KB):
//   meta:<id>  JSON details; its KV metadata holds the summary that listing needs
//   bin:<id>   the model bytes
//   sha:<hex>  <id>, so the same file is stored once
//   rl:<day>:<ip hash>  uploads from one address today
// Every model is fed to the AOP's firmware, so a file must pass validate() and a person must approve it.

import { reviewer } from './access.js';
import { notifyUpload } from './notify.js';

export const BASE = '/api/models';
export const REVIEW = BASE + '/review';
const SIZE = 0xA000;
const MAX_PENDING = 50;
const PER_DAY = 5;
const LICENSES = ['CC0-1.0', 'CC-BY-4.0', 'MIT'];
const ID = /^[a-z0-9]{10}$/;

const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
             'access-control-allow-origin': '*', ...extra },
});

// The checks a model must pass before anyone else can download it: the container header and its section
// offsets, the decoder settings the AOP's engine reads, and nothing past the buffer the kernel hands over.
export function validate(buf) {
  const b = new Uint8Array(buf);
  if (b.byteLength !== SIZE) return { error: `A model is exactly ${SIZE} bytes; this file is ${b.byteLength}.` };
  if (new TextDecoder().decode(b.subarray(0, 8)) !== 'CBLOBv1\n') return { error: 'Not a CBLOB v1 model.' };
  const v = new DataView(buf instanceof ArrayBuffer ? buf : b.buffer, b.byteOffset, b.byteLength);
  const w = (i) => v.getUint32(8 + 4 * i, true);
  if (w(0) !== 2) return { error: 'Unknown CBLOB layout.' };
  const dec = w(1), fe = w(2), cmn = w(3), net = w(4), netLen = w(5), hmm = w(6), hmmLen = w(7);
  const work = w(8), workLen = w(9);
  const inside = (off, len) => Number.isInteger(off) && off >= 0x30 && len >= 0 && off + len <= SIZE;
  if (dec !== 0x30 || fe !== 0x60 || !inside(cmn, 0) || cmn < fe + 0x44) return { error: 'Bad section offsets.' };
  if (!inside(net, netLen) || !inside(hmm, hmmLen) || !inside(work, workLen) || netLen === 0 || hmmLen === 0) {
    return { error: 'A section runs past the end of the model.' };
  }
  if (net < cmn || hmm < net + netLen || work < hmm + hmmLen) return { error: 'Sections overlap.' };
  if (v.getUint32(dec, true) !== 16000) return { error: 'The sample rate must be 16000.' };
  const threshold = v.getFloat32(dec + 28, true);
  if (!Number.isFinite(threshold) || threshold < -10 || threshold > 10) return { error: 'Implausible threshold.' };
  return { threshold: Math.round(threshold * 1000) / 1000 };
}

async function sha256(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function newId() {
  const a = 'abcdefghijkmnpqrstuvwxyz23456789';
  const r = crypto.getRandomValues(new Uint8Array(10));
  return [...r].map((x) => a[x % a.length]).join('');
}

export function slug(s) {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'model';
}

const clean = (s, max) => (typeof s === 'string' ? s : '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  .replace(/[ \t]+/g, ' ').trim().slice(0, max);

// The review API's answers: for this site's own page only, never cached.
const priv = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
});

const summary = (m) => ({ id: m.id, phrase: m.phrase, slug: m.slug, status: m.status, created: m.created,
                          author: m.author, license: m.license, threshold: m.threshold });

function publicMeta(m, origin) {
  return { ...m, ip: undefined, approved_by: undefined, edited_by: undefined,
           download: `${origin}${BASE}/${m.id}/model.bin`, details: `${origin}${BASE}/${m.id}/model.json`,
           page: `${origin}/AOP/models/#${m.id}` };
}

// A reviewer's changes to a model's details, with the same limits as an upload. Only the fields sent change;
// an empty description or training clears it.
export function edits(body) {
  const out = {};
  if ('phrase' in body) {
    out.phrase = clean(body.phrase, 60);
    if (out.phrase.length < 2) return { error: 'Name the phrase it listens for.' };
    out.slug = slug(out.phrase);
  }
  if ('author' in body) out.author = clean(body.author, 60) || 'anonymous';
  if ('license' in body) {
    if (!LICENSES.includes(body.license)) return { error: `Choose a license: ${LICENSES.join(', ')}.` };
    out.license = body.license;
  }
  if ('description' in body) out.description = clean(body.description, 600);
  if ('training' in body) out.training = clean(body.training, 600);
  if (!Object.keys(out).length) return { error: 'Nothing to change.' };
  return out;
}

async function list(env, status) {
  const out = [];
  let cursor;
  do {
    const r = await env.MODELS.list({ prefix: 'meta:', cursor });
    for (const k of r.keys) if (k.metadata && k.metadata.status === status) out.push(k.metadata);
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return out.sort((a, b) => (a.created < b.created ? 1 : -1));
}

async function upload(request, env, ctx) {
  const type = request.headers.get('content-type') || '';
  if (!type.includes('multipart/form-data')) return json({ error: 'Send a multipart form.' }, 415);
  const len = Number(request.headers.get('content-length') || 0);
  if (len > 64 * 1024) return json({ error: 'Too large.' }, 413);
  let form;
  try { form = await request.formData(); } catch { return json({ error: 'Could not read the form.' }, 400); }
  if (clean(form.get('website'), 100)) return json({ error: 'Rejected.' }, 400);          // honeypot
  if (form.get('consent') !== 'yes') {
    return json({ error: 'Confirm that you may share it and that no one is recorded without their consent.' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: 'Attach the model file (model.bin).' }, 400);
  const buf = await file.arrayBuffer();
  const v = validate(buf);
  if (v.error) return json({ error: v.error }, 422);
  const phrase = clean(form.get('phrase'), 60);
  if (phrase.length < 2) return json({ error: 'Name the phrase it listens for.' }, 400);
  const license = LICENSES.includes(form.get('license')) ? form.get('license') : null;
  if (!license) return json({ error: `Choose a license: ${LICENSES.join(', ')}.` }, 400);

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const day = new Date().toISOString().slice(0, 10);
  const who = (await sha256(new TextEncoder().encode(`${ip}:${env.MODELS_SALT || 'aop'}`))).slice(0, 16);
  const rl = `rl:${day}:${who}`;
  const n = Number((await env.MODELS.get(rl)) || 0);
  if (n >= PER_DAY) return json({ error: `At most ${PER_DAY} uploads a day.` }, 429);
  if ((await list(env, 'pending')).length >= MAX_PENDING) {
    return json({ error: 'The review queue is full; try again in a day or two.' }, 503);
  }

  const hash = await sha256(buf);
  const dup = await env.MODELS.get(`sha:${hash}`);
  if (dup) return json({ error: 'This model is already in the library.', id: dup }, 409);

  const id = newId();
  const m = {
    id, phrase, slug: slug(phrase), status: 'pending', created: new Date().toISOString(),
    author: clean(form.get('author'), 60) || 'anonymous', license,
    description: clean(form.get('description'), 600), training: clean(form.get('training'), 600),
    threshold: v.threshold, sha256: hash, size: buf.byteLength,
  };
  await env.MODELS.put(`bin:${id}`, buf);
  await env.MODELS.put(`meta:${id}`, JSON.stringify(m), { metadata: summary(m) });
  await env.MODELS.put(`sha:${hash}`, id);
  await env.MODELS.put(rl, String(n + 1), { expirationTtl: 2 * 86400 });
  const mail = notifyUpload(env, m, new URL(request.url).origin);
  if (ctx && ctx.waitUntil) ctx.waitUntil(mail); else await mail;
  return json({ id, status: 'pending', note: 'Thanks: it is listed once it has been reviewed.' }, 201);
}

async function drop(env, m) {
  await Promise.all([env.MODELS.delete(`meta:${m.id}`), env.MODELS.delete(`bin:${m.id}`),
                     env.MODELS.delete(`sha:${m.sha256}`)]);
}

const REFUSED = {
  'not-configured': [503, 'Review is closed: Cloudflare Access is not set up for it yet.'],
  'signed-out': [401, 'Sign in to review.'],
  'invalid': [401, 'Sign in to review.'],
  'not-allowed': [403, 'This account may not review models.'],
};

async function reviewApi(request, env, parts, url) {
  const who = await reviewer(request, env);
  if (who.error) {
    const [status, error] = REFUSED[who.error] || REFUSED.invalid;
    return priv({ error, reason: who.error, email: who.email }, status);
  }
  const method = request.method;
  if (parts.length === 0) {
    if (method !== 'GET' && method !== 'HEAD') return priv({ error: 'Use GET.' }, 405);
    const pending = [];
    for (const s of await list(env, 'pending')) {
      const raw = await env.MODELS.get(`meta:${s.id}`);
      if (raw) pending.push(JSON.parse(raw));
    }
    return priv({ reviewer: who.email, pending, approved: await list(env, 'approved') });
  }
  const [id, sub] = parts;
  if (!ID.test(id) || parts.length > 2) return priv({ error: 'No such model.' }, 404);
  const raw = await env.MODELS.get(`meta:${id}`);
  if (!raw) return priv({ error: 'No such model.' }, 404);
  const m = JSON.parse(raw);

  if (method === 'POST') {
    // The Access cookie rides along on any request to this site, so a change must come from the site's own page.
    if (request.headers.get('origin') !== url.origin) return priv({ error: 'Review from the review page.' }, 403);
    if (sub === 'approve') {
      if (m.status !== 'approved') {
        m.status = 'approved';
        m.approved = new Date().toISOString();
        m.approved_by = who.email;
        await env.MODELS.put(`meta:${id}`, JSON.stringify(m), { metadata: summary(m) });
      }
      return priv({ id, status: m.status });
    }
    if (sub === 'edit') {
      let body;
      try { body = await request.json(); } catch { return priv({ error: 'Send the changes as JSON.' }, 400); }
      if (!body || typeof body !== 'object') return priv({ error: 'Send the changes as JSON.' }, 400);
      const changes = edits(body);
      if (changes.error) return priv({ error: changes.error }, 400);
      if (Object.keys(changes).some((k) => changes[k] !== (m[k] ?? ''))) {   // a save with nothing changed writes nothing
        Object.assign(m, changes, { edited: new Date().toISOString(), edited_by: who.email });
        await env.MODELS.put(`meta:${id}`, JSON.stringify(m), { metadata: summary(m) });
      }
      return priv(m);
    }
    if (sub === 'reject' || sub === 'remove') {
      await drop(env, m);
      return priv({ id, status: 'removed' });
    }
    return priv({ error: 'Approve, edit, reject or remove.' }, 404);
  }
  if (method !== 'GET' && method !== 'HEAD') return priv({ error: 'Use GET or POST.' }, 405);
  if (!sub) return priv(m);
  if (sub === 'model.bin') {
    const bin = await env.MODELS.get(`bin:${id}`, 'arrayBuffer');
    if (!bin) return priv({ error: 'The file is missing.' }, 404);
    return new Response(bin, { headers: {
      'content-type': 'application/octet-stream', 'cache-control': 'private, no-store',
      'content-disposition': `attachment; filename="${m.slug}.bin"`, 'x-content-sha256': m.sha256,
    } });
  }
  return priv({ error: 'No such path.' }, 404);
}

export async function handleModels(request, env, ctx) {
  if (!env.MODELS) return json({ error: 'The model library is not set up (no MODELS namespace).' }, 503);
  const url = new URL(request.url);
  const parts = url.pathname.slice(BASE.length).split('/').filter(Boolean);
  const method = request.method;
  if (parts[0] === 'review') return reviewApi(request, env, parts.slice(1), url);
  if (method === 'OPTIONS') {
    return new Response(null, { headers: { 'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type' } });
  }

  if (parts.length === 0) {
    if (method === 'POST') return upload(request, env, ctx);
    if (method !== 'GET' && method !== 'HEAD') return json({ error: 'Use GET or POST.' }, 405);
    return json({ models: await list(env, 'approved') });
  }

  const [id, sub] = parts;
  if (!ID.test(id)) return json({ error: 'No such model.' }, 404);
  if (method !== 'GET' && method !== 'HEAD') return json({ error: 'Use GET.' }, 405);
  const raw = await env.MODELS.get(`meta:${id}`);
  if (!raw) return json({ error: 'No such model.' }, 404);
  const m = JSON.parse(raw);
  if (m.status !== 'approved') return json({ error: 'No such model.' }, 404);

  if (!sub) return json(publicMeta(m, url.origin));
  if (sub === 'model.bin' && parts.length === 2) {
    const bin = await env.MODELS.get(`bin:${id}`, 'arrayBuffer');
    if (!bin) return json({ error: 'The file is missing.' }, 404);
    return new Response(bin, { headers: {
      'content-type': 'application/octet-stream', 'access-control-allow-origin': '*',
      'content-disposition': `attachment; filename="${m.slug}.bin"`, 'cache-control': 'public, max-age=86400',
      'x-content-sha256': m.sha256,
    } });
  }
  if (sub === 'model.json' && parts.length === 2) {
    return json({ phrase: m.phrase, slug: m.slug, threshold: m.threshold, license: m.license, author: m.author,
                  sha256: m.sha256, source: `${url.origin}/AOP/models/#${m.id}` });
  }
  return json({ error: 'No such path.' }, 404);
}
