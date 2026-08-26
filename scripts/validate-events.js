// Deterministic validation gate for data/events.json.
// The weekly fetch agent MUST run this before committing (part of the private weekly build);
// it catches the bug classes a model can plausibly produce: phantom dates,
// schema drift, unsafe URLs, broken pick invariants.
// Usage: node scripts/validate-events.js   (exit 0 = pass, 1 = fail)
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'data', 'events.json');
const errors = [];
const warns = [];

let data;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch (e) { console.error(`FAIL: events.json unreadable: ${e.message}`); process.exit(1); }

if (!data.generated_at || isNaN(new Date(data.generated_at))) errors.push('generated_at missing/invalid');
if (typeof data.newsletters_scanned !== 'boolean') errors.push('newsletters_scanned must be boolean');
if (!Array.isArray(data.events)) { console.error('FAIL: events is not an array'); process.exit(1); }

const GOALS = new Set(['professional', 'sports', 'social', 'refinement']);
const REQUIRED = ['id', 'title', 'datetime', 'goal', 'score'];
const now = new Date();
const yearOut = new Date(now.getTime() + 366 * 86400000);
const ids = new Set();
const nkeys = new Map(); // normalized title+date → first title seen (near-dup detection)
const nkey = (t, d) => String(t || '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/[^a-z0-9]/g, '') + '|' + d;

for (const e of data.events) {
  const tag = `[${e.id || e.title || '?'}]`;
  for (const f of REQUIRED) if (e[f] == null) errors.push(`${tag} missing ${f}`);
  if (e.id) {
    if (ids.has(e.id)) errors.push(`${tag} duplicate id`);
    ids.add(e.id);
  }
  if (e.title && e.datetime) {
    const k = nkey(e.title, String(e.datetime).slice(0, 10));
    if (nkeys.has(k)) errors.push(`${tag} near-duplicate of "${nkeys.get(k)}" (same title+date, different id) — dedupe`);
    else nkeys.set(k, e.title);
  }
  const dt = new Date(e.datetime);
  if (isNaN(dt)) errors.push(`${tag} unparseable datetime "${e.datetime}"`);
  else {
    if (dt > yearOut) errors.push(`${tag} datetime more than a year out — likely a wrong-year/stale-source date`);
    const livesUntil = e.end ? new Date(e.end) : dt;
    if (livesUntil < new Date(now.getTime() - 2 * 86400000)) warns.push(`${tag} already over — should have been pruned`);
  }
  if (e.end && !isNaN(dt) && !isNaN(new Date(e.end)) && new Date(e.end) < dt) errors.push(`${tag} end before start`);
  if (!GOALS.has(e.goal)) errors.push(`${tag} invalid goal "${e.goal}"`);
  if (typeof e.score !== 'number' || e.score < 0 || e.score > 100) errors.push(`${tag} score out of range`);
  if (e.url != null && !/^https?:\/\//i.test(String(e.url))) errors.push(`${tag} non-http(s) url "${String(e.url).slice(0, 60)}"`);
  if (e.top_pick && !e.analysis) errors.push(`${tag} top_pick without analysis`);
  if (e.top_pick && e.registration_status === 'sold_out') errors.push(`${tag} top_pick is sold out — can't be a plan`);
  if (e.popularity && (typeof e.popularity.score !== 'number' || e.popularity.score < 0 || e.popularity.score > 100)) {
    errors.push(`${tag} popularity.score out of range`);
  }
  for (const field of ['title', 'description', 'analysis', 'one_liner']) {
    if (e[field] && /&(amp|lt|gt|quot|#39);/.test(e[field])) warns.push(`${tag} undecoded HTML entity in ${field}`);
  }
}

const picks = data.events.filter(e => e.top_pick);
if (picks.length < 4 || picks.length > 9) errors.push(`top_pick count ${picks.length} (expect 5-8, ±1)`);
const wilds = data.events.filter(e => e.wildcard);
if (wilds.length !== 1) errors.push(`wildcard count ${wilds.length} (expect exactly 1)`);
const urgent = data.events.filter(e => e.urgency);
if (urgent.length > 6) errors.push(`urgency count ${urgent.length} (cap ~5)`);
const goalsCovered = new Set(picks.map(e => e.goal));
if (goalsCovered.size < 3) warns.push(`top picks cover only ${goalsCovered.size} goals — one goal may be sweeping`);
if (data.events.length < 30) warns.push(`only ${data.events.length} events — multiple sources may have silently failed`);

for (const w of warns) console.log(`WARN  ${w}`);
for (const er of errors) console.log(`ERROR ${er}`);
console.log(`\n${data.events.length} events | ${picks.length} picks | ${urgent.length} urgent | ${errors.length} errors, ${warns.length} warnings`);
process.exit(errors.length ? 1 : 0);
