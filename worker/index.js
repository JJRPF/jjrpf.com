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
// /AOP/models/. Its review dashboard, /AOP/models/review/, and the review API
// are for the reviewers signed in through Cloudflare Access (worker/access.js);
// wrangler.jsonc runs this Worker before the dashboard's static files.
//
// /d and everything under it is a small text/script drop endpoint (worker/drop.js).

import { BASE as WORKLOG, handleWorklog } from './worklog.js';
import { BASE as MODELS, handleModels } from './models.js';
import { BASE as DROP, handleDrop } from './drop.js';
import { reviewer } from './access.js';

const REVIEW_PAGE = '/AOP/models/review';
const CLOSED = {
  'not-configured': [503, 'Review is closed: Cloudflare Access is not set up for it yet.'],
  'not-allowed': [403, 'This account may not review models.'],
};

function closedPage(status, text) {
  const body = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Review: wake word library</title>
<link rel="stylesheet" href="/AOP/sub.css"></head><body><main class="wrap" style="padding:3rem 0">
<h1>Review</h1><p class="lede">${text}</p><p><a href="/AOP/models/">Back to the library</a></p></main></body></html>`;
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' } });
}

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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const key = MESSAGES.get(url.pathname);
    if (key) return message(request, env, key);
    if (url.pathname === MODELS || url.pathname.startsWith(MODELS + '/')) return handleModels(request, env, ctx);
    if (url.pathname === DROP || url.pathname.startsWith(DROP + '/')) return handleDrop(request, env);

    const [, first = '', ...rest] = url.pathname.split('/');
    const canon = CANON.get(first.toLowerCase());
    if (canon && canon !== first) {
      url.pathname = '/' + [canon, ...rest].join('/');
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === REVIEW_PAGE || url.pathname.startsWith(REVIEW_PAGE + '/')) {
      const who = await reviewer(request, env);
      if (who.error) {
        const [status, text] = CLOSED[who.error] || [401, 'Sign in to review. <a href="/AOP/models/review/">Sign in</a>'];
        return closedPage(status, text);
      }
      const page = await env.ASSETS.fetch(request);
      const res = new Response(page.body, page);
      res.headers.set('cache-control', 'private, no-store');
      return res;
    }
    if (url.pathname === WORKLOG || url.pathname.startsWith(WORKLOG + '/')) return handleWorklog(request);
    return env.ASSETS.fetch(request);
  },
};
