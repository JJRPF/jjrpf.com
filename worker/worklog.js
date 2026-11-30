// The S2R work log viewer: jjrpf.com/S2R/worklog
//
// Reads docs/worklog.md from JJRPF/Aurora-DeepIdle live (cached for about a
// minute), splits it into numbered entries at its "## " and "### " headings, and
// serves it two ways:
//
//   Humans  /S2R/worklog            search, filter by day, pages of 20, permalinks
//           /S2R/worklog/<n>        one entry
//   Agents  /S2R/worklog/llms.txt   how to use the endpoints below (also what
//                                   curl gets at /S2R/worklog)
//           /latest /index /dates /<n> /<a>-<b> /run/<id> /search /since /meta
//
// Agent responses are Markdown (served as text/plain so browsers show them) or
// JSON (.json or ?format=json), and never the whole log: every response is capped
// at CAP characters and ends with a "Next:" URL when there is more.

export const REPO = 'JJRPF/Aurora-DeepIdle';
export const SOURCE = `https://raw.githubusercontent.com/${REPO}/main/docs/worklog.md`;
const GH = `https://github.com/${REPO}`;
const BLOB = `${GH}/blob/main/docs/worklog.md`;
export const BASE = '/S2R/worklog';
const SITE = 'https://jjrpf.com';
const TTL = 60 * 1000;          // how long a parsed copy is reused
export const CAP = 32000;       // max characters of Markdown per response (~8k tokens)
const PAGE = 20;                // entries per page on the human view

/* ---------------------------------------------------------------- parsing */

const DATE_TIME = /(\d{4}-\d{2}-\d{2})(?:[ T(]+(\d{1,2}:\d{2}(?::\d{2})?)(?![\d:]))?/;
const LEAD_TIME = /^(\d{1,2}:\d{2}(?::\d{2})?)(?![\d:])/;

// "2026-11-29 18:30 C11: refused..." -> "C11: refused..."
function cleanTitle(head) {
  let t = head
    .replace(/^\d{4}-\d{2}-\d{2}(?:[ T]+\d{1,2}:[\dx]{1,2}(?::\d{2})?(?:\s*(?:-|->|to)\s*(?:\d{4}-\d{2}-\d{2}\s+|\d{2}-\d{2}\s+)?\d{1,2}(?::[\dx]{1,2})?(?::\d{2})?)?)?/, '')
    .replace(/^\d{1,2}:\d{2}(?::\d{2})?(?=\s)/, '')
    .replace(/^\s*\((?:night|morning|afternoon|evening|late|early)\)/i, '')
    .replace(/^\s+(?:night|morning|afternoon|evening|late|early)(?=\s*[:,])/i, '')
    .replace(/^\s*[:,—–-]\s*/, '')
    .replace(/\s*\(\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\)/, '')
    .replace(/\s+:/, ':')
    .trim();
  if (!t) t = head;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function parseLog(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const entries = [];
  const intro = [];
  let title = '', cur = null, lastDate = '', lastTop = 0, fence = false;
  lines.forEach((line, idx) => {
    if (/^\s*```/.test(line)) fence = !fence;
    const h = fence ? null : /^(#{1,3}) +(.+?)\s*#*\s*$/.exec(line);
    if (h && h[1].length === 1 && !cur && !title) { title = h[2]; return; }
    if (h && h[1].length >= 2) {
      const level = h[1].length, heading = h[2].trim();
      const dm = DATE_TIME.exec(heading);
      const lt = dm ? null : LEAD_TIME.exec(heading);
      const n = entries.length + 1;
      cur = {
        n, level, heading,
        title: cleanTitle(heading),
        date: dm ? dm[1] : lastDate,
        time: dm ? (dm[2] || '') : (lt ? lt[1] : ''),
        dated: !!dm,
        line: idx + 1,
        parent: level === 3 && lastTop ? lastTop : 0,
        raw: [],
      };
      if (dm) lastDate = dm[1];
      if (level === 2) lastTop = n;
      entries.push(cur);
      return;
    }
    if (cur) cur.raw.push(line);
    else intro.push(line);
  });
  for (const e of entries) {
    // drop trailing blank lines but keep line numbers of what stays
    while (e.raw.length && !e.raw[e.raw.length - 1].trim()) e.raw.pop();
    e.body = e.raw.join('\n').replace(/^\n+/, '');
    e.lower = (e.heading + '\n' + e.body).toLowerCase();
  }
  return { title: title || 'Work log', intro: intro.join('\n').trim(), entries };
}

/* --------------------------------------------------------- fetching, cache */

let memo = null, inflight = null;

export function resetCache() { memo = null; inflight = null; }

export async function getLog(fetcher = fetch) {
  if (memo && Date.now() - memo.fetched < TTL) return memo;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await fetcher(SOURCE, { cf: { cacheTtl: 60, cacheEverything: true } });
      if (!r.ok) throw new Error(`GitHub returned ${r.status}`);
      const text = await r.text();
      memo = { log: parseLog(text), fetched: Date.now(), bytes: text.length, stale: false };
      return memo;
    } catch (err) {
      if (memo) { memo.stale = true; return memo; }
      throw err;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/* -------------------------------------------------------------- utilities */

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso, year = true) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${MONTHS[+m[2] - 1]} ${+m[3]}${year ? ', ' + m[1] : ''}` : '';
}
const int = (v, def, min, max) => {
  const x = parseInt(v, 10);
  return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : def;
};
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

// Search terms: words, or "quoted phrases"; lower-cased.
export function parseTerms(q) {
  const out = [];
  String(q || '').replace(/"([^"]+)"|(\S+)/g, (m, phrase, word) => {
    const t = (phrase || word).trim().toLowerCase();
    if (t) out.push(t);
    return '';
  });
  return out.slice(0, 12);
}

// One tester per term: substring by default, whole word with word=1.
function testers(terms, word) {
  return terms.map((t) => {
    if (!word) return (s) => s.includes(t);
    const re = new RegExp(`(^|[^a-z0-9_])${reEsc(t)}(?![a-z0-9_])`);
    return (s) => re.test(s);
  });
}

function matches(e, terms, { any = false, titleOnly = false, word = false } = {}) {
  const hay = titleOnly ? e.heading.toLowerCase() : e.lower;
  const ts = testers(terms, word);
  return any ? ts.some((f) => f(hay)) : ts.every((f) => f(hay));
}

function inDates(e, { date, since, until }) {
  if (date && e.date !== date) return false;
  if (since && (!e.date || e.date < since)) return false;
  if (until && (!e.date || e.date > until)) return false;
  return true;
}

// Run or test ids in headings: "C12", "R57AL", "N14", "TB10", "B1"...
function hasToken(e, id) {
  return new RegExp(`(^|[^A-Za-z0-9])${reEsc(id)}([^A-Za-z0-9]|$)`, 'i').test(e.heading);
}

const url = (path, params) => {
  const u = new URL(SITE + BASE + path);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '' && v !== false) u.searchParams.set(k, String(v));
  return u.toString();
};
export const permalink = (n) => `${SITE}${BASE}/${n}`;
const sourceLink = (line) => `${BLOB}#L${line}`;

/* ------------------------------------------------------ Markdown -> HTML */

function highlight(html, terms) {
  if (!terms || !terms.length) return html;
  const re = new RegExp(terms.map((t) => reEsc(esc(t))).sort((a, b) => b.length - a.length).join('|'), 'gi');
  return html.split(/(<[^>]+>)/g).map((p) => (p.startsWith('<') ? p : p.replace(re, (m) => `<mark>${m}</mark>`))).join('');
}

export function inline(s, terms) {
  const parts = String(s).split(/(`[^`]+`)/g);
  const html = parts.map((p) => {
    if (/^`[^`]+`$/.test(p)) return `<code>${esc(p.slice(1, -1))}</code>`;
    let h = esc(p);
    h = h.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    h = h.replace(/(^|[^\w*])\*([^\s*](?:[^*]*?[^\s*])?)\*(?![\w*])/g, '$1<i>$2</i>');
    h = h.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
      let href = u.replace(/&amp;/g, '&');
      if (!/^(https?:|#|\/)/.test(href)) href = `${GH}/blob/main/docs/${href.replace(/^\.\//, '')}`;
      return `<a href="${esc(href)}">${t}</a>`;
    });
    h = h.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:])/g, (m, pre, u) => `${pre}<a href="${u}">${u}</a>`);
    return h;
  }).join('');
  return highlight(html, terms);
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const blockStart = (l) => /^\s*(```|\|)|^#{1,6} |^>/.test(l) || ITEM.test(l);

function renderList(lines, i, terms) {
  const root = { kids: [] };
  const stack = [{ indent: -1, list: null, item: root }];
  const newList = (ord, marker) => ({ ord, start: ord ? parseInt(marker, 10) : 1, items: [] });
  while (i < lines.length) {
    const l = lines[i];
    const m = ITEM.exec(l);
    if (m) {
      const ind = m[1].replace(/\t/g, '    ').length, ord = /\d/.test(m[2]);
      while (stack.length > 1 && ind < stack[stack.length - 1].indent) stack.pop();
      let top = stack[stack.length - 1];
      if (ind > top.indent) {
        const nl = newList(ord, m[2]);
        top.item.kids.push(nl);
        stack.push({ indent: ind, list: nl, item: null });
        top = stack[stack.length - 1];
      } else if (top.list.ord !== ord) {
        const nl = newList(ord, m[2]);
        stack[stack.length - 2].item.kids.push(nl);
        top.list = nl;
      }
      const it = { text: m[3], kids: [] };
      top.list.items.push(it);
      top.item = it;
      i++;
      continue;
    }
    if (l.trim() && stack.length > 1 && (/^\s+\S/.test(l) || !blockStart(l))) {
      stack[stack.length - 1].item.text += '\n' + l.trim();
      i++;
      continue;
    }
    if (!l.trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && ITEM.test(lines[j])) { i = j; continue; }
    }
    break;
  }
  const out = (lists) => lists.map((L) => {
    const tag = L.ord ? 'ol' : 'ul';
    const start = L.ord && L.start !== 1 ? ` start="${L.start}"` : '';
    return `<${tag}${start}>` + L.items.map((it) => `<li>${inline(it.text, terms).replace(/\n/g, ' ')}${out(it.kids)}</li>`).join('') + `</${tag}>`;
  }).join('');
  return [out(root.kids), i];
}

export function renderMd(md, terms) {
  const lines = String(md).split('\n');
  let html = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (/^\s*```/.test(l)) {
      const buf = []; i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      html += `<pre><code>${highlight(esc(buf.join('\n')), terms)}</code></pre>`;
      continue;
    }
    if (/^\s*\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const body = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r));
      const [head, ...rest] = body;
      html += '<div class="tbl"><table><thead><tr>' + cells(head).map((c) => `<th>${inline(c, terms)}</th>`).join('') + '</tr></thead><tbody>' +
        rest.map((r) => '<tr>' + cells(r).map((c) => `<td>${inline(c, terms)}</td>`).join('') + '</tr>').join('') + '</tbody></table></div>';
      continue;
    }
    if (/^#{1,6} /.test(l)) { html += `<h4>${inline(l.replace(/^#+ /, ''), terms)}</h4>`; i++; continue; }
    if (/^>/.test(l)) {
      const buf = [];
      while (i < lines.length && /^>/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      html += `<blockquote>${renderMd(buf.join('\n'), terms)}</blockquote>`;
      continue;
    }
    if (ITEM.test(l)) {
      const [h, j] = renderList(lines, i, terms);
      html += h; i = j;
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !blockStart(lines[i])) buf.push(lines[i++].trim());
    html += `<p>${buf.map((b) => inline(b, terms)).join('<br>\n')}</p>`;
  }
  return html;
}

/* ---------------------------------------------------- Markdown responses */

function metaLine(e, log) {
  const when = e.date ? `${e.date}${e.time ? ' ' + e.time : ''}${e.dated ? '' : ' (date from the entry before)'}` : 'no date';
  const parent = e.parent ? ` · part of #${e.parent}` : '';
  return `${when}${parent} · ${permalink(e.n)} · worklog.md line ${e.line}`;
}

function entryMd(e, log, body = e.body) {
  return `## #${e.n} · ${e.heading}\n${metaLine(e, log)}\n\n${body}\n`;
}

const indexLine = (e) => {
  const t = e.title.length > 180 ? e.title.slice(0, 177) + '...' : e.title;
  return `${String(e.n).padStart(4)}  ${(e.date || '----------')}${e.time ? ' ' + e.time.slice(0, 5).padEnd(5) : '      '}  ${e.level === 3 ? '  ' : ''}${t}`;
};

// Cut one entry's body into parts no longer than `room`, at line breaks.
function parts(body, room) {
  const out = [];
  let cur = '';
  for (const line of body.split('\n')) {
    let l = line;
    while (l.length > room) { if (cur) { out.push(cur); cur = ''; } out.push(l.slice(0, room)); l = l.slice(room); }
    if (cur.length + l.length + 1 > room && cur) { out.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + l;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

// Adds whole entries until the cap; returns how many fit (at least one, cut if needed).
function packEntries(list, log, head, nextFor) {
  let md = head;
  let used = 0;
  for (const e of list) {
    const chunk = entryMd(e, log) + '\n';
    if (md.length + chunk.length > CAP) {
      if (used === 0) {
        const ps = parts(e.body, CAP - md.length - 600);
        md += entryMd(e, log, ps[0] + `\n\n[Entry cut here: it is ${ps.length} parts long. Part 2: ${url('/' + e.n, { part: 2 })}]`) + '\n';
        used = 1;
      }
      break;
    }
    md += chunk;
    used++;
  }
  const next = used < list.length ? nextFor(used) : null;
  return { md, used, next };
}

function tail(next, extra) {
  const lines = [];
  if (next) lines.push(`Next: ${next}`);
  if (extra) lines.push(extra);
  lines.push(`Help: ${SITE}${BASE}/llms.txt`);
  return '\n---\n' + lines.join('\n') + '\n';
}

function summary(log) {
  const E = log.entries, last = E[E.length - 1];
  const first = E.find((e) => e.date);
  return `${E.length} entries, ${first ? first.date : '?'} to ${last ? last.date : '?'}. Source: ${BLOB}`;
}

/* ------------------------------------------------------- JSON shapes */

const entryJson = (e, withBody) => ({
  n: e.n, date: e.date || null, time: e.time || null, date_inferred: !e.dated,
  heading: e.heading, title: e.title, level: e.level, parent: e.parent || null,
  line: e.line, url: permalink(e.n), source: sourceLink(e.line),
  ...(withBody ? { body: e.body } : {}),
});

/* ----------------------------------------------------------- agent views */

function helpText(log) {
  const E = log ? log.entries : [];
  const last = E[E.length - 1];
  return `# S2R work log, for agents

Justin Pfister's work log for suspend to RAM (S2R) on the 14-inch MacBook Pro M2 Pro (T6020, J414s) under Aurora Silicon Linux, read live from docs/worklog.md in ${REPO} (new entries show up within about 5 minutes).
${log ? `Right now: ${E.length} entries, newest #${E.length} (${last.date}): ${last.title}\n` : ''}
The log is over 1 MB. Do not fetch it whole: use the endpoints below. Every response is capped at about ${Math.round(CAP / 1000)} KB of text and ends with a "Next:" URL when there is more.

Base URL: ${SITE}${BASE}
Entries are numbered in file order, #1 oldest. The log is append-only, so numbers stay put.
Plain Markdown by default. Add .json to the path, or ?format=json, for JSON.

## Endpoints
- /latest?n=5            newest n entries in full (n up to 50); older ones: &before=<n>
- /index?limit=100       one line per entry: number, date, time, title; filters date=, since=, until=, q= (words in the heading); order=asc; offset=
- /dates                 each day with its entry count and number range
- /<n>                   one entry, e.g. /838; a range: /830-838 (up to 20); a long entry: ?part=2
- /run/<id>              entries whose heading names a run or test id: /run/C12, /run/R57AL, /run/N14
- /search?q=...          grep-style: matching lines with their line numbers and context, newest entries first
                         words are ANDed, "quoted phrases" work, any=1 for OR, word=1 for whole words
                         (so ANS skips "transition"), in=title for headings only,
                         context=0..3 (default 1), full=1 for whole entries, limit= (up to 50), offset=,
                         date=, since=, until= (YYYY-MM-DD)
- /since?date=YYYY-MM-DD full entries from that day on, oldest first; or /since?after=<n>; until= to stop
- /meta                  entry count, newest entry, source and cache times

## Examples
curl -s ${SITE}${BASE}/latest?n=3
curl -s '${SITE}${BASE}/search?q=slpa+ANS&word=1&limit=5'
curl -s '${SITE}${BASE}/search?q="dead-man"&context=0'
curl -s ${SITE}${BASE}/index?since=2026-11-28
curl -s ${SITE}${BASE}/run/C29
curl -s ${SITE}${BASE}/838.json

## How to use it well
1. Orient with /latest?n=3 or /index?since=<a recent date>.
2. Use /search for registers, drivers, files, run ids or error text, then fetch only the entries you need with /<n>.
3. Line numbers (L6480) are lines of docs/worklog.md: ${BLOB}#L6480
4. Headings are "## <date> <time> <what>"; "###" headings are parts of the "##" entry before them (shown as "part of #n").

People: ${SITE}${BASE} (search, days, permalinks). Project overview: ${SITE}/S2R/
`;
}

function viewLatest(log, q) {
  const E = log.entries;
  const n = int(q.get('n'), 5, 1, 50);
  const before = int(q.get('before'), E.length + 1, 1, E.length + 1);
  const list = E.slice(0, before - 1).slice(-n).reverse();
  const head = `# S2R work log: latest ${list.length}${before <= E.length ? ` before #${before}` : ''}\n${summary(log)}\n\n`;
  const r = packEntries(list, log, head, (used) => url('/latest', { n, before: list[used - 1].n }));
  const older = list.length && list[list.length - 1].n > 1 ? url('/latest', { n, before: list[list.length - 1].n }) : null;
  return {
    md: r.md + tail(r.next || older),
    json: { view: 'latest', total: E.length, entries: list.slice(0, r.used).map((e) => entryJson(e, true)), next: r.next || older },
  };
}

function viewIndex(log, q) {
  const terms = parseTerms(q.get('q'));
  const f = { date: isDate(q.get('date')) ? q.get('date') : '', since: isDate(q.get('since')) ? q.get('since') : '', until: isDate(q.get('until')) ? q.get('until') : '' };
  const asc = q.get('order') === 'asc';
  let list = log.entries.filter((e) => inDates(e, f) && (!terms.length || matches(e, terms, { titleOnly: true })));
  if (!asc) list = list.slice().reverse();
  const limit = int(q.get('limit'), 100, 1, 1000), offset = int(q.get('offset'), 0, 0, 1e6);
  const page = list.slice(offset, offset + limit);
  let md = `# S2R work log: index${f.date ? ' for ' + f.date : ''}${f.since ? ' since ' + f.since : ''}${f.until ? ' until ' + f.until : ''}${terms.length ? ` (heading has: ${terms.join(', ')})` : ''}\n` +
    `${list.length} ${list.length === 1 ? 'entry matches' : 'entries match'}${page.length ? `; ${offset + 1}-${offset + page.length}, ${asc ? 'oldest' : 'newest'} first` : ''}. Columns: number, date, time, title (indented = part of the entry above).\n\n`;
  let used = 0;
  for (const e of page) {
    const l = indexLine(e) + '\n';
    if (md.length + l.length > CAP) break;
    md += l; used++;
  }
  const params = { date: f.date, since: f.since, until: f.until, q: q.get('q'), order: asc ? 'asc' : '', limit: limit === 100 ? '' : limit };
  const next = offset + used < list.length ? url('/index', { ...params, offset: offset + used }) : null;
  return {
    md: md + tail(next, 'One entry: ' + `${SITE}${BASE}/<n>`),
    json: { view: 'index', total: list.length, offset, entries: page.slice(0, used).map((e) => entryJson(e, false)), next },
  };
}

function viewDates(log) {
  const days = new Map();
  for (const e of log.entries) {
    const k = e.date || 'undated';
    const d = days.get(k) || { date: k, count: 0, first: e.n, last: e.n };
    d.count++; d.last = e.n; days.set(k, d);
  }
  const list = [...days.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
  const md = `# S2R work log: days\n${summary(log)}\nNewest first. Columns: date, entries, numbers.\n\n` +
    list.map((d) => `${d.date}  ${String(d.count).padStart(3)}  #${d.first}-#${d.last}`).join('\n') + '\n';
  return { md: md + tail(null, `A day's entries: ${SITE}${BASE}/since?date=<date>&until=<date>`), json: { view: 'dates', days: list } };
}

function viewEntries(log, q, from, to) {
  const E = log.entries;
  if (from < 1 || from > E.length) return null;
  to = Math.min(to, E.length, from + 19);
  const list = E.slice(from - 1, to);
  if (list.length === 1) {
    const e = list[0];
    const ps = parts(e.body, CAP - 1500);
    const p = int(q.get('part'), 1, 1, ps.length);
    const partNote = ps.length > 1 ? `\n\n[Part ${p} of ${ps.length}.${p < ps.length ? ' Next part: ' + url('/' + e.n, { part: p + 1 }) : ''}]` : '';
    const nav = [e.n > 1 ? `Previous: ${permalink(e.n - 1)}` : '', e.n < E.length ? `Next entry: ${permalink(e.n + 1)}` : ''].filter(Boolean).join('\n');
    return {
      md: entryMd(e, log, ps[p - 1] + partNote) + tail(null, nav),
      json: { view: 'entry', total: E.length, part: p, parts: ps.length, entry: { ...entryJson(e, false), body: ps[p - 1] }, prev: e.n > 1 ? e.n - 1 : null, next: e.n < E.length ? e.n + 1 : null },
      entry: e,
    };
  }
  const head = `# S2R work log: #${from} to #${to}\n${summary(log)}\n\n`;
  const r = packEntries(list, log, head, (used) => `${SITE}${BASE}/${list[used].n}-${to}`);
  return { md: r.md + tail(r.next), json: { view: 'range', entries: list.slice(0, r.used).map((e) => entryJson(e, true)), next: r.next } };
}

function viewRun(log, id) {
  const list = log.entries.filter((e) => hasToken(e, id)).reverse();
  const head = `# S2R work log: entries whose heading names ${id}\n${list.length} found${list.length ? ', newest first' : ''}.${list.length ? '' : ` Try ${url('/search', { q: id })}`}\n\n`;
  const r = packEntries(list, log, head, (used) => null);
  const more = r.used < list.length ? `${list.length - r.used} more: ` + list.slice(r.used).map((e) => '#' + e.n).join(', ') + ` (fetch each at ${SITE}${BASE}/<n>)` : '';
  return { md: r.md + tail(null, more), json: { view: 'run', id, total: list.length, entries: list.slice(0, r.used).map((e) => entryJson(e, true)), more: list.slice(r.used).map((e) => e.n) } };
}

function cutAround(line, terms, max = 320) {
  if (line.length <= max) return line;
  const low = line.toLowerCase();
  let at = Math.min(...terms.map((t) => { const i = low.indexOf(t); return i < 0 ? Infinity : i; }));
  if (!Number.isFinite(at)) at = 0;
  const start = Math.max(0, at - Math.floor(max / 3));
  return (start ? '...' : '') + line.slice(start, start + max) + (start + max < line.length ? '...' : '');
}

export function searchEntries(log, q) {
  const terms = parseTerms(q.get('q'));
  const opts = { any: q.get('any') === '1', titleOnly: q.get('in') === 'title', word: q.get('word') === '1' };
  const f = { date: isDate(q.get('date')) ? q.get('date') : '', since: isDate(q.get('since')) ? q.get('since') : '', until: isDate(q.get('until')) ? q.get('until') : '' };
  const list = terms.length ? log.entries.filter((e) => inDates(e, f) && matches(e, terms, opts)).reverse() : [];
  return { terms, list, opts, f };
}

function hitLines(e, terms, opts) {
  const raw = e.raw;
  const ts = testers(terms, opts.word);
  const hits = [];
  raw.forEach((l, i) => { const low = l.toLowerCase(); if (ts.some((f) => f(low))) hits.push(i); });
  return { hits, bodyStart: e.line + 1, raw };
}

function viewSearch(log, q) {
  const { terms, list, opts, f } = searchEntries(log, q);
  if (!terms.length) return { status: 400, md: `Add ?q=<words>. ${SITE}${BASE}/llms.txt explains the options.\n`, json: { error: 'Add ?q=<words>.' } };
  const limit = int(q.get('limit'), 10, 1, 50), offset = int(q.get('offset'), 0, 0, 1e6);
  const context = int(q.get('context'), 1, 0, 3), full = q.get('full') === '1';
  const page = list.slice(offset, offset + limit);
  let md = `# S2R work log: search ${terms.map((t) => (t.includes(' ') ? `"${t}"` : t)).join(opts.any ? ' OR ' : ' ')}${opts.titleOnly ? ' (headings only)' : ''}${opts.word ? ' (whole words)' : ''}\n` +
    `${list.length} ${list.length === 1 ? 'entry matches' : 'entries match'}${list.length ? `; ${offset + 1}-${offset + page.length}, newest first` : ''}. ${full ? 'Whole entries.' : 'Lines are "L<line>:" for a match and "L<line>-" for context, as in grep.'}\n\n`;
  const out = [];
  let used = 0;
  for (const e of page) {
    let chunk;
    let jsonHits = [];
    if (full) chunk = entryMd(e, log) + '\n';
    else {
      const { hits, bodyStart, raw } = hitLines(e, terms, opts);
      const shown = hits.slice(0, 6);
      const keep = new Set();
      for (const h of shown) for (let k = h - context; k <= h + context; k++) if (k >= 0 && k < raw.length && raw[k].trim() && !/^\s*\|[\s:|-]+\|\s*$/.test(raw[k])) keep.add(k);
      const idx = [...keep].sort((a, b) => a - b);
      let lines = '', prev = -2;
      for (const k of idx) {
        if (prev >= 0 && k > prev + 1) lines += '  --\n';
        const isHit = hits.includes(k);
        lines += `  L${bodyStart + k}${isHit ? ':' : '-'} ${cutAround(raw[k].trim(), terms)}\n`;
        if (isHit) jsonHits.push({ line: bodyStart + k, text: cutAround(raw[k].trim(), terms) });
        prev = k;
      }
      const more = hits.length > shown.length ? `  (+${hits.length - shown.length} more matching lines: ${permalink(e.n)})\n` : '';
      chunk = `## #${e.n} · ${e.heading}\n${metaLine(e, log)}\n${lines || '  (match is in the heading)\n'}${more}\n`;
    }
    if (md.length + chunk.length > CAP && used) break;
    md += used === 0 && md.length + chunk.length > CAP ? chunk.slice(0, CAP - md.length) + '\n[cut]\n' : chunk;
    out.push(full ? entryJson(e, true) : { ...entryJson(e, false), hits: jsonHits });
    used++;
  }
  const params = { q: q.get('q'), any: opts.any ? 1 : '', word: opts.word ? 1 : '', in: opts.titleOnly ? 'title' : '', context: context === 1 ? '' : context, full: full ? 1 : '', limit: limit === 10 ? '' : limit, ...f };
  const next = offset + used < list.length ? url('/search', { ...params, offset: offset + used }) : null;
  return { md: md + tail(next), json: { view: 'search', terms, total: list.length, offset, results: out, next } };
}

function viewSince(log, q) {
  const E = log.entries;
  const date = isDate(q.get('date')) ? q.get('date') : '';
  const until = isDate(q.get('until')) ? q.get('until') : '';
  const after = int(q.get('after'), 0, 0, E.length);
  if (!date && !q.has('after')) return { status: 400, md: `Add ?date=YYYY-MM-DD or ?after=<n>. Help: ${SITE}${BASE}/llms.txt\n`, json: { error: 'Add ?date=YYYY-MM-DD or ?after=<n>.' } };
  const limit = int(q.get('limit'), 10, 1, 50);
  const all = E.filter((e) => e.n > after && (!date || (e.date && e.date >= date)) && (!until || (e.date && e.date <= until)));
  const list = all.slice(0, limit);
  const head = `# S2R work log: ${date ? 'from ' + date : 'after #' + after}${until ? ' until ' + until : ''}\n${all.length} entries, oldest first.\n\n`;
  const r = packEntries(list, log, head, (used) => url('/since', { date, until, after: list[used - 1].n, limit: limit === 10 ? '' : limit }));
  const next = r.next || (all.length > list.length ? url('/since', { date, until, after: list[list.length - 1].n, limit: limit === 10 ? '' : limit }) : null);
  return { md: r.md + tail(next), json: { view: 'since', total: all.length, entries: list.slice(0, r.used).map((e) => entryJson(e, true)), next } };
}

function viewMeta(log, cache) {
  const E = log.entries, last = E[E.length - 1];
  const j = {
    entries: E.length,
    first: E[0] ? entryJson(E[0], false) : null,
    newest: last ? entryJson(last, false) : null,
    days: new Set(E.map((e) => e.date).filter(Boolean)).size,
    source: SOURCE, source_html: BLOB, bytes: cache.bytes,
    read_at: new Date(cache.fetched).toISOString(), stale: !!cache.stale,
    help: `${SITE}${BASE}/llms.txt`,
  };
  const md = `# S2R work log: about\n- entries: ${j.entries} over ${j.days} days\n- newest: #${E.length} (${last.date}${last.time ? ' ' + last.time : ''}) ${last.title}\n- source: ${BLOB} (${Math.round(j.bytes / 1024)} KB)\n- read from GitHub at ${j.read_at}${j.stale ? ' (GitHub unreachable since; this copy may be behind)' : ''}\n- help: ${j.help}\n`;
  return { md, json: j };
}

/* ------------------------------------------------------------ HTML views */

const CSS = `
  :root { --bg:#EEF1EC; --surface:#E2E7E0; --ink:#17201C; --muted:#56625B; --line:#C3CCC3; --moss:#2E5E45; --blaze:#F2C12E; --contour:#9DB0A2; --rust:#A8522F; --mark:#F7DF8C; color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg:#141A17; --surface:#1C2420; --ink:#E4EAE3; --muted:#97A49B; --line:#2F3A34; --moss:#8FC4A3; --blaze:#E8B828; --contour:#33443A; --rust:#DB8A68; --mark:#5A4A12; color-scheme: dark; } }
  :root[data-theme="dark"] { --bg:#141A17; --surface:#1C2420; --ink:#E4EAE3; --muted:#97A49B; --line:#2F3A34; --moss:#8FC4A3; --blaze:#E8B828; --contour:#33443A; --rust:#DB8A68; --mark:#5A4A12; color-scheme: dark; }
  *, *::before, *::after { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; scroll-padding-top: 5rem; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: "Bricolage Grotesque", "Avenir Next", "Segoe UI", system-ui, sans-serif; font-optical-sizing: auto; font-size: 1.0625rem; line-height: 1.6; }
  a { color: inherit; text-decoration-color: var(--line); text-underline-offset: 0.2em; text-decoration-thickness: 1.5px; }
  a:hover { text-decoration-color: var(--moss); }
  a:focus-visible, button:focus-visible, summary:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--moss); outline-offset: 3px; border-radius: 2px; }
  code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.86em; background: var(--surface); padding: 0.1em 0.35em; border-radius: 4px; overflow-wrap: anywhere; }
  mark { background: var(--mark); color: inherit; border-radius: 2px; padding: 0 0.1em; }
  .wrap { max-width: 56rem; margin: 0 auto; padding-inline: 1.5rem; }
  [hidden] { display: none !important; }

  .hero { position: relative; overflow: hidden; border-bottom: 1px solid var(--line); }
  .topo { position: absolute; inset: 0; width: 100%; height: 100%; color: var(--contour); -webkit-mask-image: linear-gradient(100deg, transparent 18%, #000 70%); mask-image: linear-gradient(100deg, transparent 18%, #000 70%); pointer-events: none; }
  .topo path { fill: none; stroke: currentColor; stroke-width: 1; vector-effect: non-scaling-stroke; }
  .topo path.index { stroke-width: 1.8; }
  .hero .wrap { position: relative; padding-top: clamp(1.5rem, 4vw, 2rem); padding-bottom: clamp(1.5rem, 4vw, 2.25rem); }
  .crumbs { display: flex; gap: 0.5rem; color: var(--muted); font-size: 0.95rem; margin-bottom: clamp(1.75rem, 6vw, 3rem); }
  .crumbs a { text-decoration: none; }
  .crumbs a:hover { color: var(--ink); }
  h1 { font-size: clamp(2.4rem, 8vw, 4.25rem); font-weight: 800; line-height: 0.95; letter-spacing: -0.035em; margin: 0 0 1.1rem; }
  h1.entry-h { font-size: clamp(1.6rem, 5vw, 2.5rem); line-height: 1.1; letter-spacing: -0.02em; }
  .intro { font-size: 1.15rem; line-height: 1.5; max-width: 36rem; margin: 0 0 1rem; }
  .where { color: var(--muted); font-size: 0.95rem; margin: 0; display: flex; flex-wrap: wrap; gap: 0.3rem 1.25rem; }
  .live::before { content: ""; display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--moss); margin-right: 0.45rem; vertical-align: 0.08em; }
  .live[data-on="0"]::before { background: var(--rust); }

  .bar { position: sticky; top: 0; z-index: 5; background: var(--bg); border-bottom: 1px solid var(--line); }
  .bar form { display: flex; gap: 0.6rem; align-items: center; padding: 0.7rem 0; flex-wrap: wrap; }
  .bar input[type=search] { flex: 1 1 14rem; min-width: 0; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 0.5rem 0.75rem; }
  .bar input::placeholder { color: var(--muted); }
  .bar select { font: inherit; font-size: 0.95rem; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 0.5rem 0.5rem; max-width: 11rem; }
  .btn { appearance: none; font: inherit; font-weight: 700; font-size: 0.95rem; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 0.5rem 0.9rem; cursor: pointer; text-decoration: none; white-space: nowrap; display: inline-block; line-height: 1.5; }
  .btn:hover { border-color: var(--moss); }
  .btn.go { background: var(--ink); color: var(--bg); border-color: var(--ink); }
  .btn.small { font-size: 0.85rem; padding: 0.25rem 0.65rem; font-weight: 600; }

  .share { position: relative; }
  .share > summary { list-style: none; }
  .share > summary::-webkit-details-marker { display: none; }
  .share-panel { position: absolute; right: 0; top: calc(100% + 0.4rem); width: min(26rem, 88vw); background: var(--bg); border: 1px solid var(--line); border-left: 4px solid var(--blaze); border-radius: 0 8px 8px 0; padding: 0.9rem 1rem 1rem; box-shadow: 0 10px 30px rgba(0,0,0,0.12); z-index: 10; font-size: 0.93rem; }
  .share-panel p { margin: 0 0 0.6rem; color: var(--muted); }
  .share-panel .row { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.7rem; }
  .share-panel input { width: 100%; font: 0.85rem ui-monospace, "SF Mono", Menlo, Consolas, monospace; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 0.4rem 0.55rem; margin-bottom: 0.6rem; }
  .share-panel .hint { font-size: 0.85rem; margin: 0; }

  main { padding: 1.25rem 0 0; }
  .count { color: var(--muted); font-size: 0.92rem; margin: 0 0 0.75rem; display: flex; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
  .log { border-top: 1px solid var(--line); }
  details.entry { border-bottom: 1px solid var(--line); }
  details.entry > summary { cursor: pointer; list-style: none; padding: 0.75rem 0; display: grid; grid-template-columns: 7rem 1fr; gap: 1rem; }
  details.entry > summary::-webkit-details-marker { display: none; }
  details.entry > summary time { color: var(--muted); font-size: 0.88rem; padding-top: 0.12rem; white-space: nowrap; }
  details.entry > summary .t { font-weight: 600; }
  details.entry > summary .n { color: var(--muted); font-weight: 500; font-size: 0.85rem; margin-right: 0.4rem; font-variant-numeric: tabular-nums; }
  details.entry[open] > summary .t { color: var(--moss); }
  details.entry.sub > summary .t::before { content: "↳ "; color: var(--muted); }
  .snip { display: block; color: var(--muted); font-weight: 400; font-size: 0.9rem; margin-top: 0.15rem; overflow-wrap: anywhere; }
  .entry-body { padding: 0 0 1.1rem 8rem; font-size: 0.97rem; }
  .acts { display: flex; flex-wrap: wrap; gap: 0.4rem; margin: 0.25rem 0 0.25rem; }
  @media (max-width: 36rem) { details.entry > summary { grid-template-columns: 1fr; gap: 0; } .entry-body { padding-left: 0; } }

  .md { overflow-wrap: anywhere; }
  .md p { margin: 0 0 0.75rem; }
  .md ul, .md ol { margin: 0 0 0.75rem; padding-left: 1.25rem; }
  .md li { margin-bottom: 0.3rem; }
  .md li > ul, .md li > ol { margin: 0.3rem 0 0; }
  .md h4 { margin: 1rem 0 0.4rem; font-size: 1rem; }
  .md pre { background: var(--surface); padding: 0.75rem; border-radius: 6px; overflow-x: auto; font-size: 0.85rem; }
  .md pre code { background: none; padding: 0; }
  .md blockquote { margin: 0 0 0.75rem; padding-left: 1rem; border-left: 3px solid var(--line); color: var(--muted); }
  .tbl { overflow-x: auto; margin: 0 0 0.9rem; border-top: 1px solid var(--line); }
  table { border-collapse: collapse; width: 100%; font-size: 0.88rem; }
  th, td { text-align: left; vertical-align: top; padding: 0.5rem 0.9rem 0.5rem 0; border-bottom: 1px solid var(--line); }
  th { font-weight: 700; color: var(--muted); font-size: 0.82rem; }

  .pager { display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin: 1.25rem 0 0; color: var(--muted); font-size: 0.92rem; }
  .entry-page .md { font-size: 1rem; }
  .meta { color: var(--muted); font-size: 0.95rem; margin: 0 0 1rem; display: flex; flex-wrap: wrap; gap: 0.3rem 1.1rem; }
  .empty { padding: 1.25rem 0; color: var(--muted); }
  .error { border-left: 3px solid var(--rust); padding: 0.4rem 0 0.4rem 0.9rem; color: var(--muted); }
  footer { margin-top: 4rem; padding: 2rem 0 3rem; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.95rem; }
  footer .wrap { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 1rem; }
  footer nav { display: flex; gap: 1.25rem; flex-wrap: wrap; }
  /* phones: a bar that doesn't eat the screen, a share sheet from the bottom, bigger tap targets */
  @media (max-width: 40rem) {
    .wrap { padding-inline: max(1rem, env(safe-area-inset-left)) max(1rem, env(safe-area-inset-right)); }
    html { scroll-padding-top: 1rem; }
    .bar { position: static; }
    .bar form { gap: 0.5rem; padding: 0.75rem 0; }
    .bar input[type=search] { order: 1; flex: 1 1 10rem; font-size: 1rem; }
    .bar .btn.go { order: 2; }
    .bar select { order: 3; flex: 1 1 7rem; max-width: none; min-width: 0; font-size: 1rem; }
    .bar .share { order: 4; }
    .share { position: static; }
    .share-panel { position: fixed; left: 0.5rem; right: 0.5rem; top: auto; bottom: calc(0.5rem + env(safe-area-inset-bottom)); width: auto; border-radius: 10px; border-left: 1px solid var(--line); border-top: 4px solid var(--blaze); box-shadow: 0 -6px 30px rgba(0,0,0,0.25); max-height: 80vh; overflow-y: auto; }
    .share-panel .row .btn { flex: 1 1 auto; text-align: center; }
    main { padding-top: 0.75rem; }
    details.entry > summary { padding: 0.85rem 0; }
    details.entry > summary time { font-size: 0.82rem; }
    .entry-body { padding-bottom: 1.25rem; font-size: 0.98rem; }
    .md ul, .md ol { padding-left: 1.1rem; }
    .acts { gap: 0.5rem; }
    .acts .btn { flex: 1 1 calc(50% - 0.5rem); text-align: center; }
    .pager { flex-wrap: wrap; }
    .pager > span { order: -1; flex-basis: 100%; text-align: center; }
    .pager > span:empty { display: none; }
    .pager .btn { flex: 1 1 0; text-align: center; }
    .meta, .where { font-size: 0.9rem; }
    footer { margin-top: 2.5rem; padding-bottom: calc(2rem + env(safe-area-inset-bottom)); }
  }
  @media (pointer: coarse) { .btn, .btn.small { min-height: 2.75rem; padding-top: 0.55rem; padding-bottom: 0.55rem; } .bar select, .bar input[type=search] { min-height: 2.75rem; } }
  .toast { position: fixed; left: 50%; bottom: calc(1.5rem + env(safe-area-inset-bottom)); transform: translateX(-50%); background: var(--ink); color: var(--bg); padding: 0.5rem 1rem; border-radius: 6px; font-size: 0.92rem; font-weight: 600; z-index: 20; }
`;

// The topo map from / and /S2R/, a neighbouring patch.
const TOPO_JS = `
function topo(){var svg=document.querySelector('.topo');if(!svg)return;
function hash(x,y){var h=x*374761393+y*668265263+1442695041;h=(h^(h>>>13))*1274126177;return((h^(h>>>16))>>>0)/4294967295;}
var sm=function(t){return t*t*(3-2*t);};
function noise(x,y){var xi=Math.floor(x),yi=Math.floor(y),xf=sm(x-xi),yf=sm(y-yi),a=hash(xi,yi),b=hash(xi+1,yi),c=hash(xi,yi+1),d=hash(xi+1,yi+1);return a+(b-a)*xf+(c-a)*yf+(a-b-c+d)*xf*yf;}
function height(x,y){var v=0,amp=1,f=1/260,tot=0;for(var o=0;o<4;o++){v+=noise(x*f,y*f)*amp;tot+=amp;amp*=0.5;f*=2;}return v/tot;}
function draw(){var w=svg.clientWidth,h=svg.clientHeight;if(!w||!h)return;svg.setAttribute('viewBox','0 0 '+w+' '+h);
var st=8,cols=Math.ceil(w/st)+1,rows=Math.ceil(h/st)+1,g=new Float32Array(cols*rows);
for(var j=0;j<rows;j++)for(var i=0;i<cols;i++)g[j*cols+i]=height(i*st+3100,j*st+1400);
var out=[];for(var l=1;l<22;l++){var t=0.18+(l/22)*0.64,d='';
for(j=0;j<rows-1;j++)for(i=0;i<cols-1;i++){var a=g[j*cols+i],b=g[j*cols+i+1],c=g[(j+1)*cols+i+1],e=g[(j+1)*cols+i];
var idx=(a>t)|((b>t)<<1)|((c>t)<<2)|((e>t)<<3);if(idx===0||idx===15)continue;var x=i*st,y=j*st;
var T=[x+st*(t-a)/(b-a),y],R=[x+st,y+st*(t-b)/(c-b)],B=[x+st*(t-e)/(c-e),y+st],L=[x,y+st*(t-a)/(e-a)];
var s=function(p,q){d+='M'+p[0].toFixed(1)+' '+p[1].toFixed(1)+'L'+q[0].toFixed(1)+' '+q[1].toFixed(1);};
switch(idx){case 1:case 14:s(L,T);break;case 2:case 13:s(T,R);break;case 3:case 12:s(L,R);break;case 4:case 11:s(R,B);break;case 6:case 9:s(T,B);break;case 7:case 8:s(L,B);break;case 5:s(L,T);s(R,B);break;case 10:s(T,R);s(L,B);break;}}
out.push('<path'+(l%5===0?' class="index"':'')+' d="'+d+'"/>');}svg.innerHTML=out.join('');}
draw();var tm;window.addEventListener('resize',function(){clearTimeout(tm);tm=setTimeout(draw,150);});}
topo();`;

// Copy buttons: data-copy="<text>" copies the text; data-copy-url="<url>" fetches it and copies the reply.
const PAGE_JS = `
(function(){
function toast(m){var t=document.createElement('div');t.className='toast';t.setAttribute('role','status');t.textContent=m;document.body.appendChild(t);setTimeout(function(){t.remove();},1800);}
function copy(text){if(navigator.clipboard&&window.isSecureContext)return navigator.clipboard.writeText(text);
return new Promise(function(ok,bad){var a=document.createElement('textarea');a.value=text;a.style.position='fixed';a.style.opacity='0';document.body.appendChild(a);a.select();try{document.execCommand('copy')?ok():bad();}catch(e){bad(e);}a.remove();});}
document.addEventListener('click',function(ev){
  var b=ev.target.closest('[data-copy],[data-copy-url]');if(!b)return;ev.preventDefault();
  if(b.hasAttribute('data-copy')){copy(b.getAttribute('data-copy')).then(function(){toast(b.getAttribute('data-done')||'Copied');},function(){toast('Copy failed');});return;}
  var u=b.getAttribute('data-copy-url');
  var job=fetch(u,{headers:{accept:'text/markdown'}}).then(function(r){if(!r.ok)throw new Error(r.status);return r.text();});
  if(window.ClipboardItem&&navigator.clipboard&&navigator.clipboard.write){
    navigator.clipboard.write([new ClipboardItem({'text/plain':job.then(function(t){return new Blob([t],{type:'text/plain'});})})]).then(function(){toast(b.getAttribute('data-done')||'Copied');},function(){job.then(copy).then(function(){toast('Copied');},function(){toast('Copy failed');});});
  } else job.then(copy).then(function(){toast(b.getAttribute('data-done')||'Copied');},function(){toast('Copy failed');});
});
document.addEventListener('click',function(ev){document.querySelectorAll('details.share[open]').forEach(function(d){if(!d.contains(ev.target))d.removeAttribute('open');});});
var sel=document.getElementById('date');if(sel)sel.addEventListener('change',function(){sel.form.submit();});
function openHash(){var id=location.hash.slice(1);var d=id&&document.getElementById(id);if(d&&d.tagName==='DETAILS'){d.open=true;d.scrollIntoView();}}
openHash();window.addEventListener('hashchange',openHash);
document.addEventListener('keydown',function(ev){var q=document.getElementById('q');if(ev.key==='/'&&q&&document.activeElement!==q&&!/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)){ev.preventDefault();q.focus();}});
})();`;

function shareBox(agentUrl, label) {
  const curl = `curl -s '${agentUrl}'`;
  return `<details class="share"><summary class="btn">Share with your agent</summary>
  <div class="share-panel">
    <p>Give your agent ${esc(label)} as Markdown, without the rest of the log.</p>
    <div class="row">
      <button class="btn go small" data-copy-url="${esc(agentUrl)}" data-done="Markdown copied, paste it to your agent">Copy as Markdown</button>
      <button class="btn small" data-copy="${esc(agentUrl)}" data-done="Link copied">Copy link</button>
      <a class="btn small" href="${esc(agentUrl)}">Open</a>
    </div>
    <input readonly value="${esc(curl)}" aria-label="curl command" onfocus="this.select()">
    <p class="hint">To let it look around the whole log on its own, give it <a href="${SITE}${BASE}/llms.txt">${SITE.replace('https://', '')}${BASE}/llms.txt</a>.</p>
  </div></details>`;
}

function entryActions(e) {
  return `<div class="acts">
    <a class="btn small" href="${BASE}/${e.n}">Permalink</a>
    <button class="btn small" data-copy-url="${BASE}/${e.n}.md" data-done="Entry copied as Markdown">Copy for agent</button>
    <a class="btn small" href="${BASE}/${e.n}.md">Markdown</a>
    <a class="btn small" href="${sourceLink(e.line)}">Source</a>
  </div>`;
}

function layout({ title, desc, canonical, alt, hero, body }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(canonical)}">
<link rel="alternate" type="text/markdown" href="${esc(alt)}" title="Markdown for agents">
<link rel="help" href="${SITE}${BASE}/llms.txt">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect x='11' y='4' width='10' height='24' rx='1.5' fill='%23F2C12E'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,500;12..96,700;12..96,800&display=swap" rel="stylesheet">
<style>${CSS}</style>
</head>
<body>
<header class="hero">
  <svg class="topo" aria-hidden="true"></svg>
  <div class="wrap">
    <nav class="crumbs"><a href="/">Justin Pfister</a><span>/</span><a href="/S2R/">S2R</a><span>/</span><a href="${BASE}">Work log</a></nav>
    ${hero}
  </div>
</header>
${body}
<footer>
  <div class="wrap">
    <span>Justin Pfister, New Hampshire</span>
    <nav><a href="/S2R/">S2R overview</a><a href="${BLOB}">worklog.md on GitHub</a><a href="${BASE}/llms.txt">For agents</a><a href="/">Home</a></nav>
  </div>
</footer>
<script>${TOPO_JS}${PAGE_JS}</script>
</body>
</html>`;
}

function htmlList(log, q, cache) {
  const E = log.entries;
  const qs = (q.get('q') || '').trim();
  const date = isDate(q.get('date')) ? q.get('date') : '';
  const { terms, list: found } = qs ? searchEntries(log, new URLSearchParams({ q: qs, ...(date ? { date } : {}) })) : { terms: [], list: null };
  const list = found || E.filter((e) => !date || e.date === date).slice().reverse();
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  const page = int(q.get('page'), 1, 1, pages);
  const shown = list.slice((page - 1) * PAGE, page * PAGE);
  const last = E[E.length - 1];

  const days = new Map();
  for (const e of E) if (e.date) days.set(e.date, (days.get(e.date) || 0) + 1);
  const dayOpts = [...days.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([d, c]) => `<option value="${d}"${d === date ? ' selected' : ''}>${fmtDate(d)} (${c})</option>`).join('');

  let agentUrl, agentLabel;
  if (qs) { agentUrl = url('/search', { q: qs, date }) ; agentLabel = `the search results for “${qs}”`; }
  else if (date) { agentUrl = url('/since', { date, until: date }); agentLabel = `the entries from ${fmtDate(date)}`; }
  else { agentUrl = url('/latest', { n: 5 }); agentLabel = 'the newest 5 entries'; }

  const rows = shown.map((e, i) => {
    const open = (!qs && page === 1 && i === 0) || (qs && page === 1 && i < 2);
    let snip = '';
    if (qs) {
      // the line with the most of the search words; prose before table rows
      let best = -1, score = 0;
      e.raw.forEach((l, k) => {
        const low = l.toLowerCase();
        const sc = terms.filter((t) => low.includes(t)).length * 2 - (/^\s*\|/.test(l) ? 1 : 0);
        if (sc > score) { score = sc; best = k; }
      });
      if (best >= 0) {
        const line = e.raw[best].replace(/^\s*([-*+]|\d+[.)])\s+/, '').replace(/^\s*\||\|\s*$/g, '').replace(/\s*\|\s*/g, ' · ').trim();
        snip = `<span class="snip">${inline(cutAround(line, terms, 200), terms)}</span>`;
      }
    }
    return `<details class="entry${e.level === 3 ? ' sub' : ''}" id="e${e.n}"${open ? ' open' : ''}>
  <summary><time datetime="${esc(e.date)}">${fmtDate(e.date) || '—'}${e.time ? ' ' + esc(e.time.slice(0, 5)) : ''}</time><span><span class="t"><span class="n">#${e.n}</span>${inline(e.title, terms)}</span>${snip}</span></summary>
  <div class="entry-body"><div class="md">${renderMd(e.body, terms)}</div>${entryActions(e)}</div>
</details>`;
  }).join('\n');

  const link = (p) => `${BASE}?${new URLSearchParams({ ...(qs ? { q: qs } : {}), ...(date ? { date } : {}), ...(p > 1 ? { page: p } : {}) }).toString()}`.replace(/\?$/, '');
  const pager = pages > 1 ? `<nav class="pager">${page > 1 ? `<a class="btn" href="${esc(link(page - 1))}">← Newer</a>` : '<span></span>'}<span>Page ${page} of ${pages}</span>${page < pages ? `<a class="btn" href="${esc(link(page + 1))}">Older →</a>` : '<span></span>'}</nav>` : '';
  const what = qs ? `${list.length} ${list.length === 1 ? 'entry matches' : 'entries match'} “${esc(qs)}”${date ? ' on ' + fmtDate(date) : ''}`
    : date ? `${list.length} ${list.length === 1 ? 'entry' : 'entries'} on ${fmtDate(date)}` : `${E.length} entries, newest first`;
  const clear = qs || date ? `<a href="${BASE}">Show all</a>` : '';

  const hero = `<h1>Work log</h1>
    <p class="intro">Every run on the M2 Pro and what it showed, on the way to suspend to RAM. Read live from <code>docs/worklog.md</code>.</p>
    <p class="where"><span class="live" data-on="${cache.stale ? 0 : 1}">${cache.stale ? 'GitHub unreachable, showing an older copy' : 'Live from GitHub'}</span><span>${E.length} entries over ${days.size} days</span><span>Newest: <a href="${BASE}/${last.n}">${fmtDate(last.date)}</a></span></p>`;

  const body = `<div class="bar"><div class="wrap">
  <form action="${BASE}" method="get" role="search">
    <input type="search" id="q" name="q" value="${esc(qs)}" placeholder="Search, e.g. slpa, ANS, C29, dead-man" aria-label="Search the work log">
    <select id="date" name="date" aria-label="Day"><option value="">All days</option>${dayOpts}</select>
    <button class="btn go" type="submit">Search</button>
    ${shareBox(agentUrl, agentLabel)}
  </form>
</div></div>
<main class="wrap">
  <p class="count"><span>${what}</span>${clear}</p>
  <div class="log">${rows || `<p class="empty">Nothing matches. Try fewer or shorter words, or <a href="${BASE}">show all</a>.</p>`}</div>
  ${pager}
</main>`;
  const canonical = SITE + link(page);
  return layout({ title: qs ? `“${qs}” in the S2R work log | Justin Pfister` : 'S2R work log | Justin Pfister', desc: 'Searchable work log for suspend to RAM on the M2 Pro (Aurora Silicon), read live from the Aurora-DeepIdle repo.', canonical, alt: agentUrl, hero, body });
}

function htmlEntry(log, e, q) {
  const E = log.entries;
  const terms = parseTerms(q.get('q'));
  const agentUrl = `${SITE}${BASE}/${e.n}.md`;
  const hero = `<h1 class="entry-h">${inline(e.title)}</h1>
    <p class="where"><span>#${e.n}</span><span>${fmtDate(e.date) || 'No date'}${e.time ? ', ' + esc(e.time) : ''}${e.dated ? '' : ' (from the entry before)'}</span>${e.parent ? `<span>Part of <a href="${BASE}/${e.parent}">#${e.parent}</a></span>` : ''}<a href="${sourceLink(e.line)}">Line ${e.line} on GitHub</a></p>`;
  const nav = `<nav class="pager">${e.n > 1 ? `<a class="btn" href="${BASE}/${e.n - 1}">← #${e.n - 1}</a>` : '<span></span>'}<a href="${BASE}#e${e.n}">In the log</a>${e.n < E.length ? `<a class="btn" href="${BASE}/${e.n + 1}">#${e.n + 1} →</a>` : '<span></span>'}</nav>`;
  const body = `<div class="bar"><div class="wrap"><form action="${BASE}" method="get" role="search">
    <input type="search" id="q" name="q" placeholder="Search the work log" aria-label="Search the work log">
    <button class="btn go" type="submit">Search</button>
    ${shareBox(agentUrl, 'this entry')}
  </form></div></div>
<main class="wrap entry-page">
  <div class="md">${renderMd(e.body, terms)}</div>
  ${entryActions(e)}
  ${nav}
</main>`;
  return layout({ title: `#${e.n} ${e.title} | S2R work log`, desc: `${fmtDate(e.date)}: ${e.title}`.slice(0, 300), canonical: permalink(e.n), alt: agentUrl, hero, body });
}

/* --------------------------------------------------------------- routing */

const HDR = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60', 'x-robots-tag': 'noindex' };

function send(body, type, status = 200, extra = {}) {
  return new Response(body, { status, headers: { 'content-type': type, ...HDR, ...extra } });
}
const sendMd = (md, status = 200) => send(md, 'text/plain; charset=utf-8', status, { 'x-content-type': 'text/markdown' });
const sendJson = (j, status = 200) => send(JSON.stringify(j, null, 2), 'application/json; charset=utf-8', status);
const sendHtml = (h, status = 200) => send(h, 'text/html; charset=utf-8', status, { 'x-robots-tag': 'all' });

function wantsHtml(request) {
  const a = request.headers.get('accept') || '';
  return /text\/html/.test(a) && !/text\/markdown/.test(a);
}

export async function handleWorklog(request, opts = {}) {
  const u = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') return send('Use GET.\n', 'text/plain; charset=utf-8', 405);
  let rest = u.pathname.slice(BASE.length).replace(/^\/+|\/+$/g, '');
  let fmt = (u.searchParams.get('format') || '').toLowerCase();
  const ext = /\.(md|json|txt)$/i.exec(rest);
  if (ext) { rest = rest.slice(0, -ext[0].length); fmt = fmt || (ext[1].toLowerCase() === 'json' ? 'json' : 'md'); }
  if (fmt === 'markdown' || fmt === 'text' || fmt === 'txt') fmt = 'md';
  const html = !fmt && wantsHtml(request);
  if (!fmt) fmt = 'md';
  const q = u.searchParams;

  let cache;
  try {
    cache = await getLog(opts.fetcher);
  } catch (err) {
    const msg = `The work log couldn't be read from GitHub just now (${err.message}). It is at ${BLOB}`;
    return fmt === 'json' ? sendJson({ error: msg }, 502) : html ? sendHtml(layout({ title: 'S2R work log', desc: msg, canonical: SITE + BASE, alt: SITE + BASE + '/llms.txt', hero: '<h1>Work log</h1>', body: `<main class="wrap"><p class="error">${esc(msg)}</p></main>` }), 502) : sendMd(msg + '\n', 502);
  }
  const log = cache.log;
  const out = (v) => (v.status && v.status >= 400
    ? (fmt === 'json' ? sendJson(v.json, v.status) : sendMd(v.md, v.status))
    : (fmt === 'json' ? sendJson(v.json) : sendMd(v.md)));

  if (rest === '') {
    if (html) return sendHtml(htmlList(log, q, cache));
    if (fmt === 'json') return sendJson(viewMeta(log, cache).json);
    const newest = log.entries.slice(-5).reverse().map(indexLine).join('\n');
    return sendMd(helpText(log) + `\n## Newest entries\n${newest}\n`);
  }
  if (rest === 'llms' || rest === 'help') return sendMd(helpText(log));
  if (rest === 'latest') return out(viewLatest(log, q));
  if (rest === 'index') return out(viewIndex(log, q));
  if (rest === 'dates') return out(viewDates(log));
  if (rest === 'search') {
    if (html) return Response.redirect(`${u.origin}${BASE}?${new URLSearchParams({ q: q.get('q') || '' })}`, 302);
    return out(viewSearch(log, q));
  }
  if (rest === 'since') return out(viewSince(log, q));
  if (rest === 'meta') return out(viewMeta(log, cache));
  let m = /^run\/([A-Za-z0-9_.-]{1,24})$/.exec(rest);
  if (m) return out(viewRun(log, m[1]));
  m = /^(?:entry\/|e\/)?(\d{1,6})(?:-(\d{1,6}))?$/.exec(rest);
  if (m) {
    const from = +m[1], to = m[2] ? +m[2] : from;
    const v = to >= from ? viewEntries(log, q, from, to) : null;
    if (!v) {
      const msg = `No entry #${m[1]}${m[2] ? '-' + m[2] : ''}. The log has #1 to #${log.entries.length}.`;
      return fmt === 'json' ? sendJson({ error: msg }, 404) : html ? sendHtml(layout({ title: 'Not found | S2R work log', desc: msg, canonical: SITE + BASE, alt: SITE + BASE + '/llms.txt', hero: '<h1>Work log</h1>', body: `<main class="wrap"><p class="error">${esc(msg)} <a href="${BASE}">Back to the log</a>.</p></main>` }), 404) : sendMd(msg + '\n', 404);
    }
    if (html && v.entry) return sendHtml(htmlEntry(log, v.entry, q));
    return out(v);
  }
  const msg = `Unknown path ${u.pathname}. Help: ${SITE}${BASE}/llms.txt`;
  return fmt === 'json' ? sendJson({ error: msg }, 404) : sendMd(msg + '\n', 404);
}
