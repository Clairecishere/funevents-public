# FunEvents — taste-based NYC event intelligence

A personal event-intelligence system I built and use every week. A scheduled
AI agent fetches every upcoming event from ~90 NYC sources (Luma calendars,
Eventbrite, organizer sites, museum iCal feeds, Gmail newsletters), scores
them against a written **interest profile** plus **learned behavior**, writes
a short strategist's take on each, and serves it all as a local dashboard —
with one-click Apple Calendar add and an embedded Claude chat panel that
knows the event, my profile, and my recent behavior.

Last real weekly run: **230 scored events** from a single fetch.

![Dashboard](docs/dashboard.png)

*Screenshot shows the bundled sample data — events, dates, and figures are
illustrative; public institutions are named only to depict the kinds of
recurring series the system tracks.*

## Why it exists

Event discovery in NYC is a firehose with no taste. Aggregators rank by
popularity; newsletters arrive pre-curated for someone else. I wanted the
inverse: everything fetched, then ranked by *my* constitution — with the
system honest about why it recommends something ("worth it because…") and
honest about uncertainty (popularity bars carry a confidence marker).

## How it works

```
Monday 8am               WEEKLY FETCH AGENT (Claude Code, headless)
scheduled task ────────▶ fetch every source → normalize → dedupe
                         → score → write strategist analysis
                         → estimate popularity/urgency
                                   │ writes data/events.json
                                   ▼
                         LOCAL SERVER (Node/Express)
                         /api/events · /api/track · /api/calendar
                         /api/ics/:id · /api/chat (Claude proxy)
                                   ▼
                         DASHBOARD (vanilla JS, no framework)
                         Top Picks · This Week · Just Announced
                         popularity bars · ⚡ Register Now strip
                         [Add to Calendar] [Talk] 👍/👎
```

**Scoring is a constitution, not a black box:**

```
score = 0.50 × goal_alignment    (vs profile.md goal weights — the anchor)
      + 0.30 × learned_affinity  (from the behavior scorecard)
      + 0.20 × event_quality     (organizer caliber, lineup, value)
      + 1 wildcard per digest, deliberately outside the pattern
```

The rule that matters: learned behavior refines *within* stated goals but
cannot silently override them. If I stop clicking networking events, the
system asks "deprioritize this goal?" instead of quietly dropping it.
**The profile is the constitution; behavior is case law.**

Design decisions, the popularity/sell-out problem, and the two-track
"Just Announced" solution are documented in [DESIGN.md](DESIGN.md).

## What's in this repo

| Path | What |
|---|---|
| `server/server.js` | Express server: events API, behavior tracking (atomic writes), Apple Calendar via JXA with .ics fallback, streaming Claude chat proxy (key stays server-side) |
| `dashboard/` | Single-page dashboard, no framework |
| `scripts/validate-events.js` | Schema guard the weekly build must pass |
| `data/profile.md` | Interest-profile **template** — the scoring constitution |
| `data/sources.example.yaml` | Source registry format, with fetchability ratings and per-source workarounds |
| `data/events.json` | **Sample data** so the dashboard runs out of the box |
| `DESIGN.md` | Full design doc: architecture, ranking, popularity model |

Not included: my personal profile, source registry, behavior scorecard, and
the weekly one-off build scripts — those contain personal data. The fetch
agent itself is a Claude Code scheduled run driven by `DESIGN.md` +
`sources.yaml` + `profile.md`; the fetch layer prefers structured feeds
(iCal and Luma's discover data: real guest counts, waitlist state, pricing)
and falls back to Gmail-newsletter ingestion for bot-walled sources.

Note: `data/events.json` and `data/scorecard.json` are working files the app
rewrites at runtime. If you fork this for real use, keep your live copies of
those two files out of version control.

## Run it

```bash
npm install
npm start          # → http://localhost:4747  (sample data)
```

Optional, for the Talk panel: copy `.env.example` to `.env` and add an
Anthropic API key. Optional Apple Calendar integration requires macOS and
per-category calendars you create yourself (the app never creates calendars).

## Honest limitations

- The weekly fetch is an agent run, not a cron script you can `node` — this
  repo is the serving/feedback half of the system plus the full design.
- Popularity for website-only sources is heuristic and labeled `estimated`.
- Built for one user on one machine, on purpose. It's a personal system that
  happens to be documented like a product, not a product.

---

Built by [Yu (Claire) Cui](https://www.linkedin.com/in/clairecareer/) —
investment professional turned agent-native builder. Part of a six-month run
of building personal AI systems daily with Claude and Claude Code.
