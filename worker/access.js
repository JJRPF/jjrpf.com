// Who is signed in through Cloudflare Access, checked here as well as at Cloudflare's edge.
//
// An Access application in front of a path signs every request it lets through with a JWT in the
// Cf-Access-Jwt-Assertion header. reviewer() verifies that token against the team's public keys, its
// audience (the application's AUD tag) and issuer, and that its email is one of REVIEWERS. Without
// ACCESS_TEAM, ACCESS_AUD and REVIEWERS nobody is let in: the review pages stay closed until Access is set up.
//
//   ACCESS_TEAM  the team domain, e.g. jjrpf.cloudflareaccess.com
//   ACCESS_AUD   the Access application's Application Audience (AUD) tag
//   REVIEWERS    the emails allowed to review, comma or space separated

let cache = { team: '', at: 0, keys: new Map() };
const KEYS_TTL = 60 * 60 * 1000;

function b64url(s) {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const part = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

async function teamKeys(team, fetcher, fresh) {
  if (!fresh && cache.team === team && Date.now() - cache.at < KEYS_TTL) return cache.keys;
  const r = await fetcher(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error(`certs: ${r.status}`);
  const { keys = [] } = await r.json();
  const map = new Map();
  for (const k of keys) {
    if (k.kty !== 'RSA' || !k.kid) continue;
    map.set(k.kid, await crypto.subtle.importKey('jwk', { kty: k.kty, n: k.n, e: k.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  }
  cache = { team, at: Date.now(), keys: map };
  return map;
}

export const reviewers = (env) => String(env.REVIEWERS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);

// { email } for a signed-in reviewer, else { error } ('not-configured', 'signed-out', 'invalid', 'not-allowed').
export async function reviewer(request, env, fetcher = fetch) {
  const team = String(env.ACCESS_TEAM || '').trim().replace(/^https:\/\//, '').replace(/\/+$/, '');
  const aud = String(env.ACCESS_AUD || '').trim();
  const allow = reviewers(env);
  if (!team || !aud || !allow.length) return { error: 'not-configured' };
  const jwt = request.headers.get('cf-access-jwt-assertion');
  if (!jwt) return { error: 'signed-out' };
  const bits = jwt.split('.');
  if (bits.length !== 3) return { error: 'invalid' };
  let head, claims;
  try { head = part(bits[0]); claims = part(bits[1]); } catch { return { error: 'invalid' }; }
  if (head.alg !== 'RS256' || typeof head.kid !== 'string') return { error: 'invalid' };
  let key;
  try {
    key = (await teamKeys(team, fetcher, false)).get(head.kid) || (await teamKeys(team, fetcher, true)).get(head.kid);
  } catch { return { error: 'invalid' }; }
  if (!key) return { error: 'invalid' };
  let sig;
  try { sig = b64url(bits[2]); } catch { return { error: 'invalid' }; }
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, new TextEncoder().encode(`${bits[0]}.${bits[1]}`));
  if (!ok) return { error: 'invalid' };
  const now = Date.now() / 1000;
  if (typeof claims.exp !== 'number' || claims.exp < now) return { error: 'signed-out' };
  if (typeof claims.nbf === 'number' && claims.nbf > now + 60) return { error: 'invalid' };
  if (claims.iss !== `https://${team}`) return { error: 'invalid' };
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) return { error: 'invalid' };
  const email = String(claims.email || '').toLowerCase();
  if (!email || !allow.includes(email)) return { error: 'not-allowed', email };
  return { email };
}

export function resetKeys() { cache = { team: '', at: 0, keys: new Map() }; }
