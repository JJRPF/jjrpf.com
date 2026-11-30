// Tests for worker/worklog.js. Run: node --test worker/
// Against the real log too: WORKLOG_FILE=path/to/Aurora-DeepIdle/docs/worklog.md node --test worker/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseLog, renderMd, handleWorklog, resetCache, CAP } from './worklog.js';

const FIXTURE = `# Deep idle work log (GH-1-DeepIdle)

Running log of what was run.
Times are local.

## Before this log (summary)
- PD-always A/B: -0.99 W.

## 2026-10-14 22:07:40
- Committed doc edits: f22760c6e990

## idle_ab3 done (files idle_ab3.txt / .jsonl copied here)
- 12 rounds x 20 s, default vs pd-always.
  - nested point about \`ane_dart0\` and <prompt.txt>
    continued on an indented line
- DL_FLAG_RPM_ACTIVE stays as_is, *really* not italic_here_

## 2026-11-29 18:30 C11: refused before the commit; C12
1. first
2. second

| run | result |
|---|---|
| C11 | refused |

### C12 (2026-11-29 18:02): same as C11, entry incomplete again
No refusal this time. Notes end at 0xb9.
WD2 resets at 60 s.

### C13: no date in this heading
GPU bound after the unbind. See [the plan](s2r-plan.md).

## 21:48 no-PMP night: woke after 49 min
Big night.
`;

const fetcherFor = (text) => async () => new Response(text);
async function get(path, { accept = '*/*', text = FIXTURE } = {}) {
  resetCache();
  const r = await handleWorklog(new Request('https://jjrpf.com' + path, { headers: { accept } }), { fetcher: fetcherFor(text) });
  return { status: r.status, type: r.headers.get('content-type'), body: await r.text() };
}

test('parses entries at ## and ### headings', () => {
  const { title, intro, entries } = parseLog(FIXTURE);
  assert.equal(title, 'Deep idle work log (GH-1-DeepIdle)');
  assert.match(intro, /Running log/);
  assert.deepEqual(entries.map((e) => e.n), [1, 2, 3, 4, 5, 6, 7]);
  const [before, dated, undated, c11, c12, c13, night] = entries;
  assert.equal(before.date, '');
  assert.equal(dated.date, '2026-10-14');
  assert.equal(dated.time, '22:07:40');
  assert.equal(undated.date, '2026-10-14');
  assert.equal(undated.dated, false);
  assert.equal(c11.title, 'C11: refused before the commit; C12');
  assert.equal(c11.time, '18:30');
  assert.equal(c12.level, 3);
  assert.equal(c12.parent, c11.n);
  assert.equal(c12.date, '2026-11-29');
  assert.equal(c12.time, '18:02');
  assert.equal(c12.title, 'C12: same as C11, entry incomplete again');
  assert.equal(c13.date, '2026-11-29');
  assert.equal(night.time, '21:48');
  assert.equal(c11.line, 18);
  assert.equal(night.title, 'No-PMP night: woke after 49 min');
});

test('renders the Markdown the log uses', () => {
  const { entries } = parseLog(FIXTURE);
  const h = renderMd(entries[2].body);
  assert.match(h, /<ul><li>12 rounds x 20 s, default vs pd-always\.<ul><li>nested point about <code>ane_dart0<\/code> and &lt;prompt\.txt&gt; continued on an indented line<\/li><\/ul><\/li>/);
  assert.match(h, /as_is, <i>really<\/i> not italic_here_/);
  const t = renderMd(entries[3].body);
  assert.match(t, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(t, /<table><thead><tr><th>run<\/th><th>result<\/th><\/tr><\/thead><tbody><tr><td>C11<\/td><td>refused<\/td><\/tr>/);
  assert.match(renderMd(entries[5].body), /href="https:\/\/github.com\/JJRPF\/Aurora-DeepIdle\/blob\/main\/docs\/s2r-plan.md"/);
  // lines of a paragraph stay lines
  assert.match(renderMd(entries[4].body), /0xb9\.<br>\nWD2/);
  // highlights only text, never tags or attributes
  const hl = renderMd('See [code](https://example.com/code) and `code`.', ['code']);
  assert.match(hl, /href="https:\/\/example.com\/code"/);
  assert.match(hl, /<mark>code<\/mark><\/a>/);
});

test('curl at the base gets help and the newest entries; a browser gets the page', async () => {
  const a = await get('/S2R/worklog');
  assert.equal(a.status, 200);
  assert.match(a.type, /text\/plain/);
  assert.match(a.body, /# S2R work log, for agents/);
  assert.match(a.body, /## Newest entries\n {3}7 {2}2026-11-29 21:48 {2}No-PMP night/);
  const b = await get('/S2R/worklog', { accept: 'text/html,application/xhtml+xml' });
  assert.match(b.type, /text\/html/);
  assert.match(b.body, /<h1>Work log<\/h1>/);
  assert.match(b.body, /Share with your agent/);
  assert.match(b.body, /@media \(max-width: 40rem\)/);
  assert.match(b.body, /data-copy-url="https:\/\/jjrpf.com\/S2R\/worklog\/latest\?n=5"/);
  const c = await get('/S2R/worklog/llms.txt', { accept: 'text/html' });
  assert.match(c.body, /^# S2R work log, for agents/);
});

test('latest, index, dates, entry, range, run, since, meta', async () => {
  const latest = await get('/S2R/worklog/latest?n=2');
  assert.match(latest.body, /## #7 · 21:48 no-PMP night/);
  assert.match(latest.body, /2026-11-29 21:48 \(date from the entry before\)/);
  assert.match(latest.body, /## #6 · C13/);
  assert.doesNotMatch(latest.body, /## #5/);
  assert.match(latest.body, /Next: https:\/\/jjrpf.com\/S2R\/worklog\/latest\?n=2&before=6/);

  const idx = await get('/S2R/worklog/index?date=2026-11-29');
  assert.match(idx.body, /4 entries match/);
  assert.match(idx.body, / {3}6 {2}2026-11-29 {10}C13/);
  assert.match(idx.body, / {3}5 {2}2026-11-29 18:02 {4}C12/);

  const dates = await get('/S2R/worklog/dates.json');
  assert.deepEqual(JSON.parse(dates.body).days[0], { date: 'undated', count: 1, first: 1, last: 1 });

  const one = await get('/S2R/worklog/5.json');
  const j = JSON.parse(one.body);
  assert.equal(j.entry.n, 5);
  assert.equal(j.entry.parent, 4);
  assert.equal(j.entry.url, 'https://jjrpf.com/S2R/worklog/5');
  assert.equal(j.prev, 4);

  const md = await get('/S2R/worklog/5.md', { accept: 'text/html' });
  assert.match(md.type, /text\/plain/);
  assert.match(md.body, /^## #5 · C12 \(2026-11-29 18:02\)/);
  assert.match(md.body, /2026-11-29 18:02 · part of #4 · https:\/\/jjrpf.com\/S2R\/worklog\/5 · worklog.md line 26/);

  const range = await get('/S2R/worklog/4-5');
  assert.match(range.body, /## #4 ·[\s\S]*## #5 ·/);

  const run = await get('/S2R/worklog/run/C12');
  assert.match(run.body, /2 found/);
  assert.match(run.body, /## #5[\s\S]*## #4/);

  const since = await get('/S2R/worklog/since?date=2026-11-29&limit=2');
  assert.match(since.body, /## #4[\s\S]*## #5/);
  assert.match(since.body, /Next: https:\/\/jjrpf.com\/S2R\/worklog\/since\?date=2026-11-29&after=5&limit=2/);

  const meta = JSON.parse((await get('/S2R/worklog/meta.json')).body);
  assert.equal(meta.entries, 7);

  assert.equal((await get('/S2R/worklog/99')).status, 404);
  assert.equal((await get('/S2R/worklog/nope')).status, 404);
  assert.equal((await get('/S2R/worklog/search')).status, 400);
});

test('search gives grep-style lines, ANDs words, and pages', async () => {
  const s = await get('/S2R/worklog/search?q=C11&context=0');
  assert.match(s.body, /2 entries match/);
  assert.match(s.body, /## #5 · C12[\s\S]*\(match is in the heading\)[\s\S]*## #4 ·[\s\S]*L24: \| C11 \| refused \|/);
  const ctx = await get('/S2R/worklog/search?q=0xb9');
  assert.match(ctx.body, /L27: No refusal this time\. Notes end at 0xb9\.\n {2}L28- WD2 resets at 60 s\./);
  const both = await get('/S2R/worklog/search?q=refused+unbind&any=1');
  assert.match(both.body, /2 entries match/);
  const word = await get('/S2R/worklog/search?q=is&word=1');
  assert.match(word.body, /0 entries match/);
  const sub = await get('/S2R/worklog/search?q=is');
  assert.doesNotMatch(sub.body, /0 entries match/);
  const phrase = await get('/S2R/worklog/search.json?q=%22WD2+resets%22');
  assert.equal(JSON.parse(phrase.body).total, 1);
  const paged = await get('/S2R/worklog/search?q=C1&limit=1');
  assert.match(paged.body, /Next: .*offset=1/);
  const h = await get('/S2R/worklog?q=refused', { accept: 'text/html' });
  assert.match(h.body, /1 entry matches “refused”/);
  assert.match(h.body, /<mark>refused<\/mark>/);
});

test('no response is bigger than the cap, even for a huge entry', async () => {
  const huge = FIXTURE + '\n## 2026-12-01 a huge entry\n' + Array.from({ length: 3000 }, (_, i) => `- line ${i} ${'x'.repeat(60)}`).join('\n') + '\n';
  for (const p of ['/S2R/worklog/latest?n=50', '/S2R/worklog/8', '/S2R/worklog/search?q=line&full=1', '/S2R/worklog/since?after=0&limit=50', '/S2R/worklog/run/a']) {
    const r = await get(p, { text: huge });
    assert.ok(r.body.length <= CAP + 2000, `${p}: ${r.body.length}`);
  }
  const p1 = await get('/S2R/worklog/8', { text: huge });
  assert.match(p1.body, /Part 1 of \d+\. Next part: https:\/\/jjrpf.com\/S2R\/worklog\/8\?part=2/);
  const p2 = await get('/S2R/worklog/8?part=2', { text: huge });
  assert.match(p2.body, /Part 2 of/);
});

const REAL = process.env.WORKLOG_FILE;
test('the real worklog', { skip: !REAL && 'set WORKLOG_FILE to run' }, async () => {
  const text = readFileSync(REAL, 'utf8');
  const { entries } = parseLog(text);
  assert.ok(entries.length > 800, `${entries.length} entries`);
  for (const e of entries) {
    assert.ok(e.heading && e.title, `#${e.n} has a heading`);
    assert.ok(e.level === 2 || e.level === 3);
    if (e.level === 3) assert.ok(e.parent > 0 && e.parent < e.n);
    assert.ok(e.n === 1 || e.date, `#${e.n} has a date`);
    renderMd(e.body, ['the']);
  }
  const last = entries.length;
  const paths = ['', '/llms.txt', '/latest?n=50', '/index?limit=1000', '/index?order=asc', '/dates', `/${last}`, `/1-${last}`,
    '/run/C12', '/search?q=the&limit=50', '/search?q=the&full=1&limit=50', '/search?q=slpa+ANS&word=1', '/since?after=0&limit=50', '/meta'];
  for (const p of paths) {
    const r = await get('/S2R/worklog' + p, { text });
    assert.equal(r.status, 200, p);
    assert.ok(r.body.length <= CAP + 2000, `${p}: ${r.body.length} chars`);
  }
  for (const p of ['', '?q=dead-man', '?date=2026-11-29', `/${last}`, '?page=999']) {
    const r = await get('/S2R/worklog' + p, { accept: 'text/html', text });
    assert.equal(r.status, 200, p);
    assert.match(r.body, /<\/html>$/);
  }
});
