// FunEvents dashboard
let DATA = { events: [] };
let activeTab = 'top';
let hideGoing = false;       // hide events already on the user's calendar
let chatEvent = null;       // event the chat panel is anchored to
let chatHistory = [];       // points at the current event's history (in chatHistories)
const chatHistories = {};   // per-event persisted history: { [key]: [{role,content}] }

const $ = sel => document.querySelector(sel);
const list = $('#event-list');

const NY = 'America/New_York';
const now = () => new Date();
const dayMs = 86400000;

function fmtDate(iso) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: NY });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: NY });
  return `${date} · ${time}`;
}

function track(event_id, action, reason) {
  fetch('/api/track', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reason ? { event_id, action, reason } : { event_id, action }),
  }).catch(() => {});
}

// ---------- thumbs reason panel ----------
// A vote is recorded exactly once: on Save (with reason) or Skip/close (without).
let pendingVote = null;
function openReason(e, action) {
  commitPendingVote();              // any open vote becomes a skip
  pendingVote = { id: e.id, action };
  const up = action === 'thumbs_up';
  $('#reason-title').innerHTML = `<span class="thumb-tag ${up ? 'up' : 'down'}">${up ? '👍 more like this' : '👎 less like this'}</span>`;
  const ta = $('#reason-input');
  ta.value = '';
  $('#reason-panel').classList.remove('hidden');
  ta.focus();
}
function commitPendingVote(reason) {
  if (!pendingVote) return;
  track(pendingVote.id, pendingVote.action, reason);
  pendingVote = null;
}
function closeReason(save) {
  const reason = save ? $('#reason-input').value.trim() : '';
  commitPendingVote(reason || undefined);
  $('#reason-panel').classList.add('hidden');
  toast(save && reason ? 'Saved — the strategist will weight this' : 'Noted');
}
$('#reason-save').addEventListener('click', () => closeReason(true));
$('#reason-skip').addEventListener('click', () => closeReason(false));
$('#reason-close').addEventListener('click', () => closeReason(false));
$('#reason-input').addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) closeReason(true);
  if (ev.key === 'Escape') closeReason(false);
});

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), ms);
}

// ---------- filtering per tab ----------
function eventsFor(tab) {
  // an event is live until it ENDS — multi-day viewings stay visible through
  // their closing date, not just their start date
  const evs = DATA.events.slice()
    .filter(e => new Date(e.end || e.datetime) > new Date(now() - 3600000))
    .filter(e => !e.disliked)                       // thumbed-down events are dismissed
    .filter(e => !(hideGoing && e.on_calendar));
  const byDate = evs.sort((a, b) => new Date(a.datetime) - new Date(b.datetime));
  const byScore = evs.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
  const horizon = d => new Date(e0(d));
  function e0(days) { return now().getTime() + days * dayMs; }
  switch (tab) {
    case 'top': return byScore.filter(e => e.top_pick);
    case 'week': return byDate.filter(e => new Date(e.datetime) <= horizon(7));
    case 'nextweek': return byDate.filter(e => { const t = new Date(e.datetime); return t > horizon(7) && t <= horizon(14); });
    case 'new': return byScore.filter(e => e.just_announced);
    case 'all': default: return byDate;
  }
}

const SECTION_NOTES = {
  top: 'Ranked by fit with your goals — full strategist analysis on each.',
  week: 'Everything in the next 7 days, in date order.',
  nextweek: 'Days 8–14 — the week after this one, with no repeats from This Week.',
  new: 'First seen in the latest fetch — including far-out events worth booking early.',
  all: 'Every upcoming event the system knows about.',
};

// ---------- rendering ----------
function popClass(p) { return p >= 75 ? 'hot' : p >= 45 ? 'mid' : ''; }

// compact card for events already on the user's calendar — they're committed, so don't
// make them re-read the analysis; just a glance-and-skip row
function goingCard(e) {
  const el = document.createElement('article');
  el.className = 'card on-cal';
  el.innerHTML = `
    <div class="card-head">
      <div class="card-title">${esc(e.title)}</div>
      <div class="badges"><span class="badge going">✓ going</span></div>
    </div>
    <div class="card-meta">${fmtDate(e.datetime)}<span class="sep">·</span>${esc([e.venue, e.neighborhood].filter(Boolean).join(', ') || 'Venue TBA')}</div>
    <div class="going-row">
      ${safeUrl(e.url) ? `<a class="btn act-out" href="${escAttr(safeUrl(e.url))}" target="_blank" rel="noopener">Event Page ↗</a>` : ''}
      <button class="btn act-talk">Talk</button>
    </div>`;
  const out = el.querySelector('.act-out');
  if (out) out.addEventListener('click', () => track(e.id, 'clicked_out'));
  el.querySelector('.act-talk').addEventListener('click', () => openChat(e));
  return el;
}

function card(e, full) {
  if (e.on_calendar) return goingCard(e);
  const el = document.createElement('article');
  el.className = 'card' + (full ? ' top-pick' : '') + (e.wildcard ? ' wildcard' : '');
  const pop = e.popularity ? e.popularity.score : null;
  const popConf = e.popularity && e.popularity.confidence === 'estimated' ? ' (est.)' : '';
  const price = e.price && /free/i.test(e.price)
    ? '<span class="free">Free</span>' : (e.price && e.price !== 'Unknown' ? e.price : '');

  el.innerHTML = `
    <div class="card-head">
      <div class="card-title">${esc(e.title)}</div>
      <div class="badges">
        ${e.wildcard ? '<span class="badge wild">wildcard</span>' : ''}
        <span class="badge goal-${e.goal}">${e.goal}</span>
        <span class="score">${e.score != null ? e.score : ''}</span>
      </div>
    </div>
    <div class="card-meta">
      ${fmtDate(e.datetime)}<span class="sep">·</span>${esc([e.venue, e.neighborhood].filter(Boolean).join(', ') || 'Venue TBA')}
      ${price ? `<span class="sep">·</span>${price}` : ''}
      ${e.organizer ? `<span class="sep">·</span>${esc(e.organizer)}` : ''}
    </div>
    ${pop != null ? `
    <div class="pop-row">
      <div class="pop-bar"><div class="pop-fill ${popClass(pop)}" style="width:${pop}%"></div></div>
      <span class="pop-label">popularity ${pop}${popConf}</span>
      ${e.urgency ? '<span class="urgency-tag">⚡ register now</span>' : ''}
      ${e.registration_status === 'waitlist' ? '<span class="urgency-tag">waitlist</span>' : ''}
      ${e.registration_status === 'sold_out' ? '<span class="urgency-tag">sold out</span>' : ''}
    </div>` : (e.urgency ? '<div class="pop-row"><span class="urgency-tag">⚡ register now</span></div>' : '')}
    ${full && e.analysis
      ? `<div class="analysis">${esc(e.analysis)}</div>`
      : (e.one_liner || e.analysis
        ? `<div class="one-liner">${esc(e.one_liner || truncate(e.analysis, 140))}</div>` : '')}
    ${!full && e.analysis && e.analysis !== e.one_liner ? '<button class="expand-link">full analysis ↓</button>' : ''}
    <div class="card-actions">
      <button class="btn primary act-cal">Add to Calendar</button>
      ${safeUrl(e.url) ? `<a class="btn act-out" href="${escAttr(safeUrl(e.url))}" target="_blank" rel="noopener">Event Page ↗</a>` : ''}
      <button class="btn act-talk">Talk</button>
      <div class="thumbs">
        <button class="thumb up" title="More like this">👍</button>
        <button class="thumb down" title="Less like this">👎</button>
      </div>
    </div>`;

  const expand = el.querySelector('.expand-link');
  if (expand) expand.addEventListener('click', () => {
    expand.outerHTML = `<div class="analysis">${esc(e.analysis)}</div>`;
    track(e.id, 'viewed_details');
  });

  const out = el.querySelector('.act-out');
  if (out) out.addEventListener('click', () => track(e.id, 'clicked_out'));

  el.querySelector('.act-cal').addEventListener('click', async (ev2) => {
    const btn = ev2.currentTarget;
    btn.disabled = true; btn.textContent = 'Adding…';
    try {
      const r = await fetch('/api/calendar', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event_id: e.id }),
      });
      if (r.ok) {
        btn.textContent = '✓ In Calendar'; btn.classList.add('added');
        track(e.id, 'calendar_added');
        toast('Added to the FunEvents calendar in Apple Calendar');
      } else {
        const body = await r.json().catch(() => ({}));
        btn.textContent = 'Add to Calendar'; btn.disabled = false;
        if (body.ics) {
          toast('Direct add blocked — downloading .ics instead (open it to add)');
          window.location.href = body.ics;
          track(e.id, 'calendar_added');
        } else toast('Calendar add failed');
      }
    } catch { btn.disabled = false; btn.textContent = 'Add to Calendar'; toast('Calendar add failed'); }
  });

  el.querySelector('.act-talk').addEventListener('click', () => openChat(e));

  el.querySelector('.thumb.up').addEventListener('click', ev2 => {
    ev2.currentTarget.classList.add('active');
    el.querySelector('.thumb.down').classList.remove('active');
    openReason(e, 'thumbs_up');
  });
  el.querySelector('.thumb.down').addEventListener('click', ev2 => {
    ev2.currentTarget.classList.add('active');
    el.querySelector('.thumb.up').classList.remove('active');
    openReason(e, 'thumbs_down');
  });

  return el;
}

function render() {
  list.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'section-note';
  note.textContent = SECTION_NOTES[activeTab];
  list.appendChild(note);
  const evs = eventsFor(activeTab);
  if (!evs.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = 'Nothing here yet.';
    list.appendChild(d);
    return;
  }
  const full = activeTab === 'top';
  evs.forEach(e => list.appendChild(card(e, full)));
}

function renderHeader() {
  const gen = DATA.generated_at ? new Date(DATA.generated_at) : null;
  $('#week-label').textContent = gen
    ? `fetched ${gen.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${DATA.events.length} events`
    : '';
  $('#newsletter-flag').textContent = DATA.newsletters_scanned ? '✉ newsletters ✓' : '✉ newsletters not scanned';
  const ob = DATA._health && DATA._health.obsidian;
  const obFlag = $('#obsidian-flag');
  if (obFlag) {
    if (ob && !ob.ok) {
      obFlag.textContent = '⚠ Obsidian path missing — update data/config.json';
      obFlag.style.color = 'var(--bad)';
      obFlag.title = ob.path ? `Configured: ${ob.path}` : 'No path set';
    } else { obFlag.textContent = ''; }
  }

  // "hide events I'm going to" toggle — only shown when there are any
  const goingCount = DATA.events.filter(e => e.on_calendar && !e.disliked && new Date(e.end || e.datetime) > now()).length;
  const hg = $('#hide-going');
  if (hg) {
    if (goingCount > 0) {
      hg.classList.remove('hidden');
      hg.classList.toggle('active', hideGoing);
      hg.textContent = hideGoing ? `✓ hiding ${goingCount} you're going to` : `hide ${goingCount} you're going to`;
    } else hg.classList.add('hidden');
  }

  const urgent = DATA.events
    // never nag about things they've already committed to or rejected
    .filter(e => e.urgency && !e.on_calendar && !e.disliked && new Date(e.datetime) > now())
    .sort((a, b) => (b.popularity?.score || 0) - (a.popularity?.score || 0))
    .slice(0, 5);
  const strip = $('#urgent-strip');
  if (!urgent.length) { strip.classList.add('hidden'); return; }
  strip.classList.remove('hidden');
  strip.innerHTML = '<div class="u-title">⚡ Register now — these fill up</div>' + urgent.map(e =>
    `<div class="u-item"><a href="${escAttr(safeUrl(e.url) || '#')}" target="_blank" rel="noopener" data-id="${escAttr(e.id)}">${esc(e.title)}</a>
     <span class="u-why">— ${fmtDate(e.datetime)}${e.popularity?.signal ? ' · ' + esc(e.popularity.signal) : ''}</span></div>`
  ).join('');
  strip.querySelectorAll('a[data-id]').forEach(a =>
    a.addEventListener('click', () => track(a.dataset.id, 'clicked_out')));
}

document.addEventListener('click', e => {
  if (e.target && e.target.id === 'hide-going') {
    hideGoing = !hideGoing;
    renderHeader();
    render();
  }
});

// ---------- chat ----------
const BRIEFING_PROMPT = [
  'Brief me on this event before I ask anything. Cover, concretely:',
  '(1) what this event really is, and the history of the event, venue, organizer, or scene behind it;',
  '(2) the cultural background someone new to this scene would not know — etiquette, dress codes, social codes, who goes, and why locals care;',
  '(3) how to get the most out of attending.',
  'Be sharp, specific, and brief enough to read in a minute.',
].join(' ');

function currentKey() { return chatEvent ? chatEvent.id : '__general__'; }
function loadHist(k) { try { return JSON.parse(localStorage.getItem('fe_chat_' + k) || 'null'); } catch { return null; } }
function saveHist() { try { localStorage.setItem('fe_chat_' + currentKey(), JSON.stringify(chatHistory || [])); } catch {} }

function openChat(e) {
  chatEvent = e || null;
  const key = currentKey();
  $('#chat-messages').innerHTML = '';
  $('#chat-context').textContent = chatEvent ? `Context: ${chatEvent.title}` : 'General — no event selected';
  $('#chat-panel').classList.remove('hidden');
  $('#chat-input').focus();
  // hydrate from localStorage on first open this session
  if (!chatHistories[key]) { const saved = loadHist(key); if (saved && saved.length) chatHistories[key] = saved; }
  // resume only if there's a real answer in history — a briefing that never
  // completed (no assistant reply) should re-brief rather than stay stuck
  const resumable = chatHistories[key] && chatHistories[key].some(m => m.role === 'assistant');
  if (resumable) {
    chatHistory = chatHistories[key];
    chatHistory.forEach(m => {
      if (m.role === 'user' && m.content === BRIEFING_PROMPT) addMsg('note', `Briefing on “${chatEvent ? chatEvent.title : 'this event'}”`);
      else addMsg(m.role, m.content);
    });
    if (chatEvent) track(chatEvent.id, 'talked');
    return;
  }
  // first time for this event — start fresh and auto-brief once
  chatHistory = chatHistories[key] = [];
  if (chatEvent) {
    track(chatEvent.id, 'talked');
    sendTurn(BRIEFING_PROMPT, { asNote: `Briefing you on “${chatEvent.title}”…` });
  }
}

$('#chat-close').addEventListener('click', () => $('#chat-panel').classList.add('hidden'));

async function sendTurn(text, opts = {}) {
  if (opts.asNote) addMsg('note', opts.asNote);
  else addMsg('user', text);
  chatHistory.push({ role: 'user', content: text });
  const asst = addMsg('assistant', '…');
  const tnode = asst.querySelector('.msg-text');
  try {
    const r = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_id: chatEvent ? chatEvent.id : null, messages: chatHistory }),
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      asst.classList.add('error');
      asst.textContent = body.message || body.detail || 'Chat failed.';
      chatHistory.pop();
      return;
    }
    tnode.textContent = '';
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let full = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      full += dec.decode(value, { stream: true });
      tnode.textContent = full;
      asst.parentElement.scrollTop = asst.parentElement.scrollHeight;
    }
    chatHistory.push({ role: 'assistant', content: full });
    saveHist();
  } catch (err) {
    asst.classList.add('error');
    asst.textContent = 'Connection error: ' + err.message;
    chatHistory.pop();
  }
}

$('#chat-form').addEventListener('submit', ev => {
  ev.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  sendTurn(text);
});

function addMsg(role, text) {
  const m = document.createElement('div');
  m.className = `msg ${role}`;
  const t = document.createElement('span');
  t.className = 'msg-text';
  t.textContent = text;
  m.appendChild(t);
  if (role === 'assistant') {
    const cp = document.createElement('button');
    cp.className = 'msg-copy';
    cp.type = 'button';
    cp.textContent = 'copy';
    cp.title = 'Copy this answer';
    cp.addEventListener('click', () => {
      navigator.clipboard.writeText(t.textContent).then(() => toast('Copied to clipboard')).catch(() => toast('Copy failed'));
    });
    m.appendChild(cp);
  }
  const box = $('#chat-messages');
  box.appendChild(m);
  box.scrollTop = box.scrollHeight;
  return m;
}

// ---------- utils ----------
function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }
// event URLs come from scraped pages — never render non-http(s) schemes
function safeUrl(u) { return typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : null; }
function truncate(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

// ---------- tabs + boot ----------
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
  t.classList.add('active');
  activeTab = t.dataset.tab;
  render();
}));

fetch('/api/events').then(r => r.json()).then(d => {
  DATA = d;
  renderHeader();
  render();
}).catch(() => {
  list.innerHTML = '<div class="empty">Could not load events — is the server running?</div>';
});
