// FunEvents local server — serves the dashboard and four APIs:
//   GET  /api/events     current scored events
//   POST /api/track      append a behavior interaction to the scorecard
//   POST /api/calendar   add an event to Apple Calendar (JXA), .ics fallback
//   GET  /api/ics/:id    download an .ics file for an event
//   POST /api/chat       streaming Claude proxy with event + profile context
const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const EVENTS_FILE = path.join(DATA, 'events.json');
const SCORECARD_FILE = path.join(DATA, 'scorecard.json');
const PROFILE_FILE = path.join(DATA, 'profile.md');
const CONFIG_FILE = path.join(DATA, 'config.json');

// machine-specific config (Obsidian vault path etc.) — checked live so a
// stale path after a machine switch surfaces as a visible warning
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
function obsidianStatus() {
  const cfg = loadConfig();
  // No config / no obsidian section = integration off (fine) — only warn when
  // a path IS configured but missing (stale after a machine switch).
  if (!cfg.obsidian) return { path: null, ok: true, disabled: true };
  const p = cfg.obsidian.vault_daily_path;
  return { path: p || null, ok: !!(p && fs.existsSync(p)) };
}

// Minimal .env loader — only ANTHROPIC_API_KEY is expected; no dependency needed.
const envPath = path.join(ROOT, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*"?([^"#]*)"?\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(ROOT, 'dashboard')));

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// atomic write: a crash mid-write must never corrupt the scorecard
function writeJSONAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function findEvent(id) {
  const data = readJSON(EVENTS_FILE, { events: [] });
  return data.events.find(e => e.id === id);
}

// normalized identity for an event: title (parentheticals/punctuation stripped)
// + date. Stable across id/slug drift between weekly fetches.
function nkey(title, dateStr) {
  return String(title || '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/[^a-z0-9]/g, '')
    + '|' + (dateStr || '');
}
function dateOfId(id) { const m = String(id || '').match(/(\d{4}-\d{2}-\d{2})$/); return m ? m[1] : ''; }

// cross-source duplicate detection: aggregators (Gary's Guide) re-list Luma
// events under slightly different titles. Merge events that share an EXACT
// start time AND near-identical distinctive titles, keeping the richer record.
// Distinctive = title words minus generic event words, so genuinely different
// events at the same time/venue (four auction previews, two gallery openings)
// keep their own cards.
const TITLE_STOP = new Set(['the','a','an','and','of','at','in','on','for','to','with','by','from','nyc','ny','new','york','free','event','events','night','evening','reception','opening','annual','presents','present','featuring','feat','vol','edition','series','jun','june','jul','july','aug','august','sep','sept','september','oct','october','nov','november','dec','december','jan','january','feb','february','mar','march','apr','april','may']);
function distinctTokens(title) {
  return new Set(String(title || '').toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2 && !/^\d+$/.test(t) && !TITLE_STOP.has(t)));
}
function richness(e) {
  let r = e.score || 0;
  if (e.popularity && e.popularity.confidence === 'high') r += 30;
  if (String(e.venue || '').toLowerCase().replace(/[^a-z]/g, '') && !String(e.venue || '').toLowerCase().includes('tba')) r += 10;
  if (e.registration_status) r += 5;
  r += Math.min(20, String(e.description || '').length / 20);
  return r;
}
function collapseCrossSource(events) {
  const groups = new Map();
  for (const e of events) {
    const tk = String(e.datetime).slice(0, 16); // date + HH:MM
    if (!groups.has(tk)) groups.set(tk, []);
    groups.get(tk).push(e);
  }
  const drop = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const toks = group.map(e => distinctTokens(e.title));
    for (let i = 0; i < group.length; i++) {
      if (drop.has(group[i])) continue;
      for (let j = i + 1; j < group.length; j++) {
        if (drop.has(group[j])) continue;
        const a = toks[i], b = toks[j];
        let shared = 0; for (const x of a) if (b.has(x)) shared++;
        const minSize = Math.min(a.size, b.size);
        // strict containment: the shorter title's distinctive words must ALL
        // appear in the longer one (>=2 of them). Catches variant + subset dupes
        // ("Harbor Jazz Night" ⊆ "Harbor Jazz Night — Weekly Session"; the two
        // newsletter title variants) WITHOUT merging events that each have a unique word
        // ("Modern Design" vs "Modern Watches" both keep their card).
        if (shared >= 2 && shared === minSize) {
          const keep = richness(group[i]) >= richness(group[j]) ? group[i] : group[j];
          const lose = keep === group[i] ? group[j] : group[i];
          keep.urgency = keep.urgency || lose.urgency;
          keep.on_calendar = keep.on_calendar || lose.on_calendar;
          keep.disliked = keep.disliked || lose.disliked;
          drop.add(lose);
          if (lose === group[i]) break;
        }
      }
    }
  }
  return events.filter(e => !drop.has(e));
}

// ---------- events ----------
app.get('/api/events', (req, res) => {
  const data = readJSON(EVENTS_FILE, { events: [], generated_at: null });
  // join the scorecard so the dashboard reflects what the user has already done:
  //  - calendar_added  → collapse (committed; don't re-read, drop from urgency)
  //  - latest thumb down → hide entirely (they rejected it)
  // Match by normalized title+date, NOT exact id: ids can drift between weekly
  // fetches (e.g. a "(NYC)" title variant), and their actions must still stick.
  // interactions are append-ordered, so the last thumb seen per key wins.
  const card = readJSON(SCORECARD_FILE, { interactions: [] });
  const added = new Set();
  const lastThumb = new Map();
  for (const i of card.interactions) {
    const k = nkey(i.title, dateOfId(i.event_id));
    if (i.action === 'calendar_added') added.add(k);
    else if (i.action === 'thumbs_up') lastThumb.set(k, 'up');
    else if (i.action === 'thumbs_down') lastThumb.set(k, 'down');
  }
  for (const e of data.events) {
    const k = nkey(e.title, String(e.datetime).slice(0, 10));
    e.on_calendar = added.has(k);
    e.disliked = lastThumb.get(k) === 'down';
  }
  // collapse near-duplicate events (same normalized title+date) the weekly
  // build may emit from two sources — keep the highest score, OR the flags
  const seenKey = new Map();
  const collapsed = [];
  for (const e of [...data.events].sort((a, b) => (b.score || 0) - (a.score || 0))) {
    const k = nkey(e.title, String(e.datetime).slice(0, 10));
    const prev = seenKey.get(k);
    if (prev) {
      prev.urgency = prev.urgency || e.urgency;
      prev.on_calendar = prev.on_calendar || e.on_calendar;
      continue;
    }
    seenKey.set(k, e);
    collapsed.push(e);
  }
  data.events = collapseCrossSource(collapsed);
  data._health = { obsidian: obsidianStatus() };
  res.json(data);
});

// ---------- scorecard tracking ----------
const VALID_ACTIONS = new Set([
  'viewed_details', 'clicked_out', 'calendar_added', 'talked',
  'thumbs_up', 'thumbs_down',
]);

app.post('/api/track', (req, res) => {
  const { event_id, action, reason } = req.body || {};
  if (!event_id || !VALID_ACTIONS.has(action)) {
    return res.status(400).json({ error: 'event_id and a valid action are required' });
  }
  const ev = findEvent(event_id);
  const card = readJSON(SCORECARD_FILE, { interactions: [] });
  const entry = {
    event_id,
    action,
    ts: new Date().toISOString(),
    // denormalized so learning survives weekly event turnover
    title: ev ? ev.title : null,
    goal: ev ? ev.goal : null,
    tags: ev ? ev.tags : [],
    organizer: ev ? ev.organizer : null,
    neighborhood: ev ? ev.neighborhood : null,
    price: ev ? ev.price : null,
    day_of_week: ev ? new Date(ev.datetime).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/New_York' }) : null,
  };
  // explicit, stated preference — the strongest, most interpretable signal
  if (typeof reason === 'string' && reason.trim()) entry.reason = reason.trim().slice(0, 500);
  card.interactions.push(entry);
  writeJSONAtomic(SCORECARD_FILE, card);
  res.json({ ok: true, total: card.interactions.length });
});

// ---------- Apple Calendar (JXA) ----------
const JXA_ADD_EVENT = `
function run(argv) {
  const e = JSON.parse(argv[0]);
  const calName = e.calendar;
  const Calendar = Application('Calendar');
  // Use an EXISTING calendar only — never create one (local calendars don't sync)
  const matches = Calendar.calendars.whose({ name: calName });
  if (matches.length === 0) throw new Error('calendar_not_found: ' + calName);
  const cal = matches[0];
  const start = new Date(e.start);
  const end = e.end ? new Date(e.end) : new Date(start.getTime() + 90 * 60 * 1000);
  const props = { summary: e.title, startDate: start, endDate: end };
  if (e.venue) props.location = e.venue;
  if (e.description) props.description = e.description;
  if (e.url) props.url = e.url;
  const ev = Calendar.Event(props);
  cal.events.push(ev);
  return 'ok';
}
`;

// route each add into a per-category calendar so event types stay visually
// separate (and each gets its own color) in Apple Calendar
// Route each event into the matching EXISTING calendar by category. These must
// be calendars the user created under iCloud — the app does NOT create them.
// (AppleScript-created calendars land in the local "On My Mac" account and
// never sync to iPhone.)
const GOAL_CALENDAR = {
  professional: 'Professional',
  refinement: 'Refinement',
  social: 'Social',
  sports: 'Sports',
};

app.post('/api/calendar', (req, res) => {
  const { event_id } = req.body || {};
  const ev = findEvent(event_id);
  if (!ev) return res.status(404).json({ error: 'event not found' });
  const calName = GOAL_CALENDAR[ev.goal] || 'Calendar';
  const payload = JSON.stringify({
    title: ev.title,
    start: ev.datetime,
    end: ev.end,
    venue: [ev.venue, ev.neighborhood].filter(Boolean).join(', '),
    description: `${ev.analysis || ev.description || ''}\n\n${ev.url || ''}`.trim(),
    url: ev.url,
    calendar: calName,
  });
  execFile('osascript', ['-l', 'JavaScript', '-e', JXA_ADD_EVENT, payload],
    { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        // macOS may be blocking Calendar automation — the client falls back to .ics
        return res.status(500).json({ error: 'apple_calendar_failed', detail: (stderr || err.message).slice(0, 300), ics: `/api/ics/${encodeURIComponent(event_id)}` });
      }
      res.json({ ok: true });
    });
});

// ---------- .ics fallback ----------
function icsEscape(s) { return String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n'); }
function icsDate(iso) {
  // floating local time in NY — fine for personal calendar use
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const parts = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return `${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`;
}

app.get('/api/ics/:id', (req, res) => {
  const ev = findEvent(req.params.id);
  if (!ev) return res.status(404).send('event not found');
  const end = ev.end || new Date(new Date(ev.datetime).getTime() + 90 * 60 * 1000).toISOString();
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FunEvents//EN',
    'BEGIN:VEVENT',
    `UID:${ev.id}@funevents.local`,
    `DTSTART;TZID=America/New_York:${icsDate(ev.datetime)}`,
    `DTEND;TZID=America/New_York:${icsDate(end)}`,
    `SUMMARY:${icsEscape(ev.title)}`,
    `LOCATION:${icsEscape([ev.venue, ev.neighborhood].filter(Boolean).join(', '))}`,
    `DESCRIPTION:${icsEscape((ev.analysis || ev.description || '') + '\n' + (ev.url || ''))}`,
    ev.url ? `URL:${ev.url}` : null,
    'END:VEVENT', 'END:VCALENDAR',
  ].filter(Boolean).join('\r\n');
  res.set('Content-Type', 'text/calendar');
  res.set('Content-Disposition', `attachment; filename="${(ev.title || 'event').replace(/[^a-z0-9]+/gi, '-').slice(0, 50)}.ics"`);
  res.send(ics);
});

// ---------- Claude chat proxy ----------
app.post('/api/chat', async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({
      error: 'no_api_key',
      message: 'Add ANTHROPIC_API_KEY=sk-ant-... to the .env file in the project root, then restart the server.',
    });
  }
  const { event_id, messages } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array required' });
  }

  const ev = event_id ? findEvent(event_id) : null;
  let profile = '';
  try { profile = fs.readFileSync(PROFILE_FILE, 'utf8'); } catch {}
  const card = readJSON(SCORECARD_FILE, { interactions: [] });
  const recent = card.interactions.slice(-30).map(i => `${i.action}: ${i.title} (${i.goal})`).join('\n');

  const system = [
    "You are the owner's chief strategist for their NYC event and cultural life.",
    'You sit inside their event dashboard. Answer questions about the selected event, the culture/scene around it, what to wear, how to get value from attending, who to talk to, and whether it is worth their time. Push back when an event is not worth it.',
    '',
    '## Voice — non-negotiable',
    'Speak like a cultivated insider: the polish of an old-money Manhattan salon — urbane, precise, lightly wry, never gushing, never servile. Brevity with density is the discipline: every sentence must carry a fact, a judgment, or a move they can make. Default to under 120 words; go longer only when they explicitly ask for depth. Prose, not bullet lists or headers, unless they ask. No filler ("Great question", "I hope this helps"), no hedging, no exclamation marks. Elegant vocabulary, zero pomposity — the goal is a knowing friend who has been everywhere twice and wastes no one\'s time.',
    '',
    '## Owner profile (the constitution)',
    profile,
    ev ? `## The selected event\n${JSON.stringify(ev, null, 2)}` : '## No specific event selected — they are asking generally.',
    recent ? `## Their recent behavior signals\n${recent}` : '',
  ].join('\n');

  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic();
    res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Transfer-Encoding': 'chunked', 'X-Accel-Buffering': 'no' });
    const stream = client.messages.stream({
      model: 'claude-opus-4-8',
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      system,
      messages: messages.map(m => ({ role: m.role, content: String(m.content) })),
    });
    stream.on('text', delta => res.write(delta));
    await stream.finalMessage();
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: 'chat_failed', detail: String(err.message || err).slice(0, 300) });
    else res.end(`\n\n[error: ${String(err.message || err).slice(0, 200)}]`);
  }
});

// JSON parse errors and anything uncaught: respond JSON, never an HTML stack trace
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.type === 'entity.parse.failed' ? 400 : 500)
    .json({ error: err.type === 'entity.parse.failed' ? 'invalid_json' : 'server_error' });
});

const PORT = process.env.PORT || 4747;
app.listen(PORT, () => {
  console.log(`FunEvents dashboard → http://localhost:${PORT}`);
  console.log(`API key for Talk panel: ${process.env.ANTHROPIC_API_KEY ? 'loaded' : 'MISSING (.env)'}`);
  const ob = obsidianStatus();
  if (!ob.ok) console.warn(`⚠ Obsidian vault not found at "${ob.path || '(unset)'}" — update data/config.json (did you switch machines?)`);
});
