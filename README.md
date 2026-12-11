# Search Autocomplete Engine

**Live demo:** https://search-autocomplete-engine.onrender.com

[![CI](https://github.com/krishbuilds01/Search-Autocomplete-Engine/actions/workflows/ci.yml/badge.svg)](https://github.com/krishbuilds01/Search-Autocomplete-Engine/actions/workflows/ci.yml)

An autocomplete API in Node.js and Express. You type a prefix, it returns matching words ranked by how often they get picked, the way real search boxes behave. Results come from a custom Trie held in memory, with Redis caching in front of it and MongoDB as the store.

![Demo](docs/demo.png)

## What it does

- Prefix search over 58,718 words, served from an in-memory Trie
- Results ranked by popularity, not alphabet. Every selection is counted, and words people pick rise to the top
- Starting popularity comes from a public word frequency list (google-10000-english), so common words rank first from day one
- Typo tolerance: if a prefix matches nothing, it falls back to edit-distance search (try `wrok` or `computter`)
- Redis cache-aside with a 60 second TTL. When a word is picked, only the cache keys for its prefixes are cleared (with `SCAN`, never the blocking `KEYS`), so the new ranking shows up at once
- Rate limiting on the search and tracking endpoints (Redis-backed when Redis is up, so the limit is shared across instances), plus an admin token for writes
- Health, stats and trending endpoints. Health reports `degraded` when the app is running on its bundled fallback word list instead of MongoDB
- If MongoDB is unreachable the demo still works: it serves a bundled 10,000-word list from memory instead of crashing

## How it works

```
            ┌─────────────┐   cache hit    ┌─────────┐
  query ──▶ │   Express   │ ─────────────▶ │  Redis  │
            │             │ ◀───────────── │ (60s)   │
            │             │   cache miss   └─────────┘
            │             │ ─────────────▶ ┌─────────┐
            │             │                │  Trie   │  top-K cached per node
            └──────┬──────┘                │ (memory)│  fuzzy: length buckets
                   │ /track, /items        └────▲────┘
                   ▼                            │ loaded at startup,
            ┌─────────────┐                     │ refreshed every 5 min
            │   MongoDB   │ ────────────────────┘
            └─────────────┘
```

Two ideas keep search fast at any dataset size:

- **Top-K cached on each Trie node.** A short prefix like `a` matches thousands of words. The first request for a prefix sorts its matches once and caches the top 50 on that node; later requests are just a slice. Any insert, delete or popularity change bumps a version counter that lazily invalidates the caches.
- **Fuzzy search only scans plausible words.** Edit distance 2 means the length can differ by at most 2, so words are bucketed by length and normalized once at insert time. A typo query scans a few length buckets instead of the whole dataset, and repeated typos are served from a small in-memory cache.

Each serverless instance holds its own Trie, so the app also reloads from MongoDB in the background every 5 minutes (`TRIE_REFRESH_MS`) — a selection tracked on one instance shows up on the others without a restart.

## Numbers

Measured with the committed benchmark (`benchmark.js`, 5,000 requests after a warm-up, keep-alive connections, a 22-query pool including two typos). Conditions, stated plainly: client and server on the same small VM, Node 24, the bundled 10,000-word dataset, no Redis — so this measures the Trie path, not the cache.

- About **5,000–7,500 requests/sec with 50 concurrent clients, zero errors**
- Single-client average latency about **0.25 ms** (p95 about 0.5 ms)
- Server-side average handler time about **0.05 ms** (see `/stats`)

Reproduce it:

```bash
RATE_LIMIT_PER_MIN=1000000 npm start   # in one terminal
node benchmark.js 5000 50              # in another
```

These are local numbers on small hardware, not production benchmarks. With Redis in front, repeated queries never reach the Trie at all.

## How ranking works

Each word has a `searchCount`. It starts from the word's rank in the frequency list (the most common English word starts at 10,000) and goes up by 1 every time someone selects that word through `POST /track`. The Trie keeps the count next to each word and sorts matches by count first, then alphabetically. Counts live in MongoDB, so rankings survive restarts.

The Trie also indexes the later words of multi-word entries, so searching `athletic` finds `grey athletic shorts`.

## API

| Endpoint | What it does |
| --- | --- |
| `GET /autocomplete?q=wor` | Suggestions for a prefix, ranked. Optional `limit` (default 20, max 50). Response says whether it came from `redis` or `trie`, and whether it is a fuzzy match |
| `POST /track` | Body `{ "value": "work" }`. Records a selection and re-ranks |
| `GET /trending` | Most picked suggestions since this instance started |
| `POST /items` | Add or update a word. Needs `x-admin-token` if `ADMIN_TOKEN` is set |
| `DELETE /items/:itemId` | Remove a word |
| `GET /health` | Status (`ok` / `degraded`), mode, item count, Redis state, uptime |
| `GET /stats` | Request counts, cache hit rate and average latency since startup |
| `GET /docs` | Swagger UI |

## Run it

With Docker (app, MongoDB and Redis together):

```bash
docker compose up --build
docker compose --profile seed run seed
```

The seed profile loads the 10,000 word frequency list as a starter dataset. For the full dataset, pass a bigger dictionary file to `seed.js`.

Without Docker:

```bash
npm install
npm start
```

MongoDB on `localhost:27017` gives the full dataset; without it the app falls back to the bundled 10,000 words and `/health` reports `degraded`. Redis is optional; without it the API still works, just with no cache. Copy `.env.example` to `.env` to change ports, URLs or set an `ADMIN_TOKEN`.

## Tests

```bash
npm test
```

22 tests: unit tests for the Trie (ranking, top-K cache invalidation, fuzzy search, weights) and integration tests that boot the real server and exercise the API end to end. The integration tests use a prefix that exists in neither the seeded dataset nor the fallback list, so they pass the same with MongoDB (CI) and without it (a fresh clone). CI runs both, plus a Docker build, on every push.

## Stack

Node.js, Express 5, MongoDB with Mongoose, Redis, vanilla JS demo page, Swagger UI.
