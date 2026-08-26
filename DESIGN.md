# FunEvents — Personal NYC Event Intelligence System

A weekly-refreshed, interactive local dashboard that fetches events from your
sources, scores them against your goals and learned behavior, and presents them
with sharp chief-strategist analysis.

## Decisions made (2026-06-10)

| Question | Decision |
|---|---|
| Delivery | Local interactive web dashboard |
| Frequency | Scheduled task, Monday morning (auto) |
| Sources | Luma/Eventbrite/Meetup organizer pages, organizers' own websites, Gmail newsletters |
| Ranking | Written interest profile + behavioral feedback loop, balanced |
| Digest size | 5–8 top picks with deep analysis + full scored list below |
| Calendar | Apple Calendar, one-click (AppleScript via local server; .ics fallback) |
| Talk feature | Embedded chat panel calling the Claude API (key stays server-side) |

## The popularity / release-date problem (and the proposed solution)

Problem: popular events sell out long before they happen. Fetching only "events
happening this week" misses them; fetching by announcement date makes the
"this week" view messy.

**Solution: two tracks + one urgency strip.** Every weekly run fetches *all
upcoming events* from every source and dedupes against the local database, so
the system always knows which events are *newly announced* vs already seen.
The dashboard then offers:

1. **This Week / Next 2 Weeks tab** — ordered by event date. Your default
   planning view.
2. **Just Announced tab** — everything first seen in this run, regardless of
   event date. This is where you catch the September gala announced today.
3. **⚡ Register Now strip** — pinned at the top of every view: events (any
   date) where urgency = high. Never more than ~5 items. This is the safety
   net so a far-future hot event can't hide in a tab you didn't open.

**Popularity bar (0–100, honest about confidence):**
- Platform events (Luma/Eventbrite/Meetup): real signals — registration count
  vs capacity, waitlist status, "almost full" flags. High confidence.
- Website-only events: heuristic — organizer's track record of selling out,
  venue size, ticket-release patterns. Shown with a "estimated" marker.

**Urgency flag** = popularity high × (fills fast historically OR registration
window closing OR capacity > 70% full). Drives the Register Now strip.

## Architecture

```
                         ┌──────────────────────────────┐
  Monday 8am             │  WEEKLY FETCH AGENT          │
  scheduled task ──────▶ │  (Claude Code headless run)  │
                         │  • fetch every source        │
                         │  • parse → normalized events │
                         │  • dedupe vs events.json     │
                         │  • score (see Ranking)       │
                         │  • write strategist analysis │
                         │  • estimate popularity       │
                         └──────────┬───────────────────┘
                                    │ writes
                                    ▼
   data/                   ┌────────────────┐
   ├─ sources.yaml         │  data files    │
   ├─ profile.md           │  events.json   │
   ├─ events.json          │  scorecard.json│
   └─ scorecard.json       └───────┬────────┘
                                   │ reads/writes
                                   ▼
                         ┌──────────────────────────────┐
                         │  LOCAL SERVER (Node/Express) │
                         │  serves dashboard +          │
                         │  /api/events                 │
                         │  /api/track   (scorecard)    │
                         │  /api/calendar (AppleScript) │
                         │  /api/chat    (Claude proxy) │
                         └──────────┬───────────────────┘
                                    ▼
                         ┌──────────────────────────────┐
                         │  DASHBOARD (browser)         │
                         │  tabs · top picks · analysis │
                         │  popularity bars · ⚡ strip   │
                         │  [Add to Calendar] [Details] │
                         │  [Talk] → chat panel w/ ctx  │
                         └──────────────────────────────┘
```

### Components

**1. Sources registry — `data/sources.yaml`**
One entry per organizer: name, URL(s), type (luma | eventbrite | meetup |
website | newsletter), fetch hints (e.g. CSS selector quirks), and notes
("this organizer's events sell out in 48h"). Editable by hand; the fetch agent
reads it every run. Newsletter sources are Gmail search queries
(e.g. `from:events@someorg.com newer_than:14d`).

**2. Weekly fetch agent (scheduled Claude run)**
- Fetches each source, extracts events into a normalized schema:
  `{id, title, organizer, datetime, venue, neighborhood, price, url,
  description, tags, capacity_signal, first_seen, source}`
- Dedupes (same event from Luma + newsletter = one entry, best data wins).
- Scores and writes a 2–4 sentence strategist analysis per event (tone:
  sharp, efficient, "here's why this matters for *you* / here's the catch").
- Estimates popularity + urgency.
- Outputs `events.json`; archives the previous week to `data/history/`.
- Gmail caveat: the Gmail connector is authenticated interactively, so the
  scheduled run uses it when available; if unavailable, the newsletter pass
  is skipped and flagged in the dashboard ("newsletters not scanned this
  week") rather than failing silently.

**3. Local server**
Single small Node/Express app (`server/`):
- `GET /api/events` — current scored events.
- `POST /api/track` — appends interaction events to `scorecard.json`:
  `{event_id, action: viewed_details | clicked_out | calendar_added |
  talked | thumbs_up | thumbs_down, ts}`.
- `POST /api/calendar` — runs `osascript` to create the event in Apple
  Calendar (dedicated "FunEvents" calendar so it's easy to manage);
  falls back to serving an `.ics` file.
- `POST /api/chat` — proxies to the Claude API (streaming). The system prompt
  is assembled server-side: the selected event's full data + your profile +
  recent scorecard themes. API key lives in `.env`, never in the browser.

**4. Dashboard (single-page app, no framework needed)**
- Header: week of, ⚡ Register Now strip, "newsletters scanned ✓/✗".
- **Top Picks** section: 5–8 cards, full strategist analysis, popularity bar.
- **Full list** below: compact rows, score + one-line take, expandable.
- Tabs: *This Week* · *Next 2 Weeks* · *Just Announced* · *All Upcoming*.
- Each card: [Add to Calendar] [Event Page ↗] [Talk] and 👍/👎.
- [Talk] opens a side chat panel pre-loaded with that event's context.
- Every meaningful interaction silently POSTs to `/api/track`.

**5. Ranking — balancing goals vs learned behavior**

```
score = 0.50 × goal_alignment      (vs profile.md goal weights — the anchor)
      + 0.30 × learned_affinity    (from scorecard: topics/formats/days/
                                    neighborhoods/price you actually engage)
      + 0.20 × event_quality       (organizer caliber, speaker/lineup,
                                    uniqueness, value for money)
      + exploration bonus: ~1 wildcard per digest deliberately outside
        your pattern, labeled as such — prevents a filter bubble
```

The balance rule: learned behavior *refines within* your stated
goals (e.g. learns you prefer small dinners over big mixers for networking)
but cannot silently *override* goal weights (if you stop clicking professional
events, the dashboard says "you've skipped 6 networking events — deprioritize
this goal?" instead of quietly dropping it). Your profile stays the
constitution; behavior is case law.

**6. Interest profile — `data/profile.md`**
Plain markdown you can edit anytime: who you are, goals with weights
(e.g. professional network 40% / new hobbies 30% / culture & fun 30%),
hard filters (budget, neighborhoods, days that never work), anti-interests.
The weekly agent appends a short "what I learned about you this week" section
(from the scorecard) which you can keep, edit, or delete — full transparency.

## V1 scope

1. `sources.yaml` + `profile.md` (from your inputs)
2. Fetch agent prompt/skill + normalized schema + dedupe
3. Scoring + strategist analysis + popularity estimate
4. Server (events, track, calendar via AppleScript, chat proxy)
5. Dashboard with tabs, top picks, popularity bars, ⚡ strip, talk panel
6. Monday-morning scheduled task

V2 ideas (explicitly deferred): social-media sources, Google Calendar,
friend-sharing, post-event "was it good?" follow-ups feeding the scorecard,
auto-registration.
