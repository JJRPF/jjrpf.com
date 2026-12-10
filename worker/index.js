// Serves the static site, plus one small API for the status message on each
// project page (/S2R/, /GPU/ and /AOP/).
//
//   GET    /api/s2r-message   -> {"text": "...", "updated": "ISO time" | null}
//   PUT    /api/s2r-message   -> set it; body is plain text or {"text": "..."}
//   DELETE /api/s2r-message   -> clear it
//
// The same for /api/gpu-message and /api/aop-message. PUT and DELETE need
// "Authorization: Bearer <STATUS_TOKEN>", a Worker secret. A message can also be
// edited by hand in the Cloudflare dashboard (KV namespace jjrpf-com-status,
// keys s2r-message, gpu-message and aop-message); that just has no timestamp.
//
// /S2R/worklog and everything under it is the S2R work log viewer, for people
// and agents (worker/worklog.js).
//
// /api/models is the AOP wake-word model library (worker/models.js), shown on
// /AOP/models/.

import { BASE as WORKLOG, handleWorklog } from './worklog.js';
import { BASE as MODELS, handleModels } from './models.js';

// API path -> KV key
const MESSAGES = new Map([
  ['/api/s2r-message', 's2r-message'],
  ['/api/gpu-message', 'gpu-message'],
  ['/api/aop-message', 'aop-message'],
]);

// Page folders and their canonical spelling. A request that differs only in
// letter case (/gpu, /Gpu/, /s2r/index.html) is redirected to the canonical one.
const PAGES = ['S2R', 'GPU', 'AOP'];
const CANON = new Map(PAGES.map((p) => [p.toLowerCase(), p]));
const MAX = 280;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  },
});

async function authorized(request, env) {
  if (!env.STATUS_TOKEN) return false;
  const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const a = new TextEncoder().encode(got), b = new TextEncoder().encode(env.STATUS_TOKEN);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

async function readText(request) {
  const raw = await request.text();
  if ((request.headers.get('content-type') || '').includes('json')) {
    try { const j = JSON.parse(raw); return typeof j.text === 'string' ? j.text : ''; } catch { return null; }
  }
  return raw;
}

async function message(request, env, KEY) {
  if (request.method === 'GET' || request.method === 'HEAD') {
    const { value, metadata } = await env.STATUS.getWithMetadata(KEY);
    const text = (value || '').trim();
    return json({ text: text || null, updated: text && metadata ? metadata.updated || null : null });
  }
  if (request.method !== 'PUT' && request.method !== 'POST' && request.method !== 'DELETE') {
    return json({ error: 'Use GET, PUT or DELETE.' }, 405);
  }
  if (!env.STATUS_TOKEN) return json({ error: 'STATUS_TOKEN is not set on the Worker.' }, 503);
  if (!(await authorized(request, env))) return json({ error: 'Bad or missing token.' }, 401);

  const text = request.method === 'DELETE' ? '' : await readText(request);
  if (text === null) return json({ error: 'Body is not valid JSON.' }, 400);
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length > MAX) return json({ error: `Keep it to ${MAX} characters.` }, 400);
  if (!clean) {
    await env.STATUS.delete(KEY);
    return json({ text: null, updated: null });
  }
  const updated = new Date().toISOString();
  await env.STATUS.put(KEY, clean, { metadata: { updated } });
  return json({ text: clean, updated });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = MESSAGES.get(url.pathname);
    if (key) return message(request, env, key);
    if (url.pathname === MODELS || url.pathname.startsWith(MODELS + '/')) return handleModels(request, env);

    const [, first = '', ...rest] = url.pathname.split('/');
    const canon = CANON.get(first.toLowerCase());
    if (canon && canon !== first) {
      url.pathname = '/' + [canon, ...rest].join('/');
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === WORKLOG || url.pathname.startsWith(WORKLOG + '/')) return handleWorklog(request);
    return env.ASSETS.fetch(request);
  },
};
