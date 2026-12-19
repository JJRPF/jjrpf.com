// Small text/script drop endpoint under /d.
//
//   PUT    /d/<name>        (auth)   store UTF-8 text/script (max 1 MiB)
//                                    ?ttl=<seconds> (default 604800 = 7d; 0 or never = no expiry; else 60..2592000)
//   POST   /d | /d/         (auth)   same as PUT, generating a 12-char random slug
//                                    optional ?ext=<ext> (alnum) or ?name=<name>
//   GET    /d/<name>        (public) raw text/plain; charset=utf-8 with x-drop-sha256
//   HEAD   /d/<name>        (public) headers only
//   GET    /d | /d/         (auth)   list active drops (never unauthenticated)
//   DELETE /d/<name>        (auth)   delete immediately
//
// Storage: env.DROPS || env.STATUS KV namespace with key prefix "drop:".
// Auth:    env.DROP_TOKEN || env.STATUS_TOKEN checked with timing-safe equality
//          on "Authorization: Bearer <token>".

export const BASE = '/d';
export const MAX_BYTES = 1024 * 1024;
export const DEFAULT_TTL = 604800;
export const MIN_TTL = 60;
export const MAX_TTL = 2592000;

const PREFIX = 'drop:';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SLUG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex',
};

const json = (body, status = 200, extra = {}, isHead = false) => new Response(
  isHead ? null : JSON.stringify(body),
  {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
      ...extra,
    },
  },
);

const plain = (body, status = 200, extra = {}, isHead = false) => new Response(
  isHead ? null : body,
  {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      ...SECURITY_HEADERS,
      ...extra,
    },
  },
);

export function timingSafeEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  if (typeof crypto.subtle?.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function isValidName(name) {
  return typeof name === 'string' && NAME_RE.test(name) && !name.includes('..');
}

export function parseTtl(raw) {
  if (raw === null || raw === '') return { ttl: DEFAULT_TTL };
  if (raw === '0' || raw.toLowerCase() === 'never') return { ttl: null };
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= MIN_TTL && n <= MAX_TTL) return { ttl: n };
  }
  return { error: `ttl must be 0, never, or an integer between ${MIN_TTL} and ${MAX_TTL} seconds.` };
}

export function randomSlug(len = 12) {
  const max = 256 - (256 % SLUG_ALPHABET.length); // 248, eliminates modulo bias
  let out = '';
  while (out.length < len) {
    const buf = crypto.getRandomValues(new Uint8Array(Math.max(16, len - out.length)));
    for (const byte of buf) {
      if (byte < max) {
        out += SLUG_ALPHABET[byte % SLUG_ALPHABET.length];
        if (out.length === len) break;
      }
    }
  }
  return out;
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function getKv(env) {
  return env?.DROPS || env?.STATUS || null;
}

function requireAuth(request, env, isHead = false) {
  const expected = env?.DROP_TOKEN || env?.STATUS_TOKEN;
  if (!expected) {
    return json({ error: 'DROP_TOKEN (or STATUS_TOKEN) is not set on the Worker.' }, 503, {}, isHead);
  }
  const header = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return json({ error: 'Bad or missing token.' }, 401, {}, isHead);
  const encoder = new TextEncoder();
  const a = encoder.encode(match[1]);
  const b = encoder.encode(expected);
  if (!timingSafeEqual(a, b)) return json({ error: 'Bad or missing token.' }, 401, {}, isHead);
  return null;
}

function sanitizeExt(rawExt) {
  return (rawExt || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 16);
}

function parseItemName(rawPath) {
  if (!rawPath || rawPath.includes('/')) return null;
  let name;
  try {
    name = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  return isValidName(name) ? name : null;
}

async function readUtf8Body(request) {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    if (Number(contentLengthHeader) > MAX_BYTES) {
      return { error: `Body exceeds maximum size of ${MAX_BYTES} bytes.`, status: 413 };
    }
  }

  let bytes;
  if (request.body === null) {
    bytes = new Uint8Array(0);
  } else {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return { error: `Body exceeds maximum size of ${MAX_BYTES} bytes.`, status: 413 };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { error: 'Body must be valid UTF-8 text.', status: 400 };
  }
  return { bytes, text };
}

async function storeDrop(request, kv, url, name, status) {
  const parsedTtl = parseTtl(url.searchParams.get('ttl'));
  if (parsedTtl.error) return json({ error: parsedTtl.error }, 400);

  const body = await readUtf8Body(request);
  if (body.error) return json({ error: body.error }, body.status);

  const bytes = body.bytes.byteLength;
  const sha256 = await sha256Hex(body.bytes);
  const now = Date.now();
  const updated = new Date(now).toISOString();
  const expires = parsedTtl.ttl === null ? null : new Date(now + parsedTtl.ttl * 1000).toISOString();
  const metadata = { name, bytes, sha256, updated, expires };
  const putOpts = { metadata };
  if (parsedTtl.ttl !== null) putOpts.expirationTtl = parsedTtl.ttl;

  await kv.put(PREFIX + name, body.text, putOpts);

  return json({
    name,
    url: `${url.origin}${BASE}/${name}`,
    bytes,
    sha256,
    updated,
    expires,
  }, status);
}

async function listDrops(kv, origin, isHead) {
  const drops = [];
  let cursor;
  do {
    const res = await kv.list({ prefix: PREFIX, cursor });
    for (const key of res.keys) {
      const name = key.name.slice(PREFIX.length);
      const m = key.metadata || {};
      drops.push({
        name,
        url: `${origin}${BASE}/${name}`,
        bytes: m.bytes ?? null,
        sha256: m.sha256 ?? null,
        updated: m.updated ?? null,
        expires: m.expires ?? (key.expiration ? new Date(key.expiration * 1000).toISOString() : null),
      });
    }
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);

  drops.sort((a, b) => {
    const ua = a.updated || '';
    const ub = b.updated || '';
    if (ua !== ub) return ua < ub ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  return json({ drops }, 200, {}, isHead);
}

export async function handleDrop(request, env) {
  const url = new URL(request.url);
  const method = request.method;
  const isHead = method === 'HEAD';
  if (url.pathname !== BASE && !url.pathname.startsWith(BASE + '/')) {
    return plain('Not found.\n', 404, {}, isHead);
  }
  const rest = url.pathname.slice(BASE.length);
  const kv = getKv(env);

  // Collection routes: /d or /d/
  if (rest === '' || rest === '/') {
    if (method === 'GET' || method === 'HEAD') {
      const authError = requireAuth(request, env, isHead);
      if (authError) return authError;
      if (!kv) return json({ error: 'No KV namespace configured (DROPS or STATUS).' }, 503, {}, isHead);
      return listDrops(kv, url.origin, isHead);
    }
    if (method === 'POST') {
      const authError = requireAuth(request, env);
      if (authError) return authError;
      if (!kv) return json({ error: 'No KV namespace configured (DROPS or STATUS).' }, 503);

      let name;
      if (url.searchParams.has('name')) {
        const requested = url.searchParams.get('name');
        if (!isValidName(requested)) return json({ error: 'Invalid drop name.' }, 400);
        name = requested;
      } else {
        const ext = sanitizeExt(url.searchParams.get('ext'));
        const slug = randomSlug(12);
        name = ext ? `${slug}.${ext}` : slug;
      }
      return storeDrop(request, kv, url, name, 201);
    }
    return json({ error: 'Use GET, HEAD or POST.' }, 405, { allow: 'GET, HEAD, POST' });
  }

  if (!rest.startsWith('/')) {
    return plain('Not found.\n', 404, {}, isHead);
  }

  // Item routes: /d/<name>
  const name = parseItemName(rest.slice(1));

  if (method === 'GET' || method === 'HEAD') {
    if (!kv) return plain('Drop storage is not configured.\n', 503, {}, isHead);
    if (!name) return plain('Invalid drop name.\n', 400, {}, isHead);
    const { value, metadata } = await kv.getWithMetadata(PREFIX + name);
    if (value === null) return plain('Not found.\n', 404, {}, isHead);
    const encoded = new TextEncoder().encode(value);
    const bytes = metadata?.bytes ?? encoded.byteLength;
    const sha256 = metadata?.sha256 ?? await sha256Hex(encoded);
    return plain(value, 200, {
      'x-drop-sha256': sha256,
      'content-length': String(bytes),
    }, isHead);
  }

  if (method === 'PUT') {
    const authError = requireAuth(request, env);
    if (authError) return authError;
    if (!kv) return json({ error: 'No KV namespace configured (DROPS or STATUS).' }, 503);
    if (!name) return json({ error: 'Invalid drop name.' }, 400);
    return storeDrop(request, kv, url, name, 200);
  }

  if (method === 'DELETE') {
    const authError = requireAuth(request, env);
    if (authError) return authError;
    if (!kv) return json({ error: 'No KV namespace configured (DROPS or STATUS).' }, 503);
    if (!name) return json({ error: 'Invalid drop name.' }, 400);
    await kv.delete(PREFIX + name);
    return json({ deleted: true, name });
  }

  return json({ error: 'Use GET, HEAD, PUT or DELETE.' }, 405, { allow: 'GET, HEAD, PUT, DELETE' });
}
