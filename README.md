# Search Autocomplete Engine

**Live demo:** https://search-autocomplete-engine.vercel.app

[![CI](https://github.com/krishbuilds01/Search-Autocomplete-Engine/actions/workflows/ci.yml/badge.svg)](https://github.com/krishbuilds01/Search-Autocomplete-Engine/actions/workflows/ci.yml)

An autocomplete API in Node.js and Express. You type a prefix, it returns matching words ranked by how often they get picked, the way real search boxes behave. Results come from a custom Trie held in memory, with Redis caching in front of it and MongoDB as the store.

![Demo](docs/demo.png)

## What it does

- Prefix search over 103,000+ terms, served from an in-memory Trie: 58,687 in MongoDB plus a bundled 50,000-term frequency-ranked vocabulary extension (deduped against the main dataset, weighted below every main term; adult/profane terms are blocklisted and never suggested)
- Results ranked by popularity, not alphabet. Every selection is counted, and words people pick rise to the top
- Starting popularity comes from a public word frequency list (google-10000-english), so common words rank first from day one
- Typo tolerance: if a prefix matches nothing, it falls back to edit-distance search (try `wrok` or `computter`)
- Two cache layers with a 60 second TTL: an in-memory L1 checked first (repeat queries answer with no network hop), then Redis as the shared L2. Cache writes are fire-and-forget so responses never wait on them. When a word is picked, only the cache keys for its prefixes are cleared (Redis with `SCAN`, never the blocking `KEYS`), so the new ranking shows up at once
- Per-instance in-memory rate limiting on the search and tracking endpoints (a Redis round trip per request cost more latency than the search itself), plus an admin token for writes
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

- **Top-K cached on each Trie node.** Term ids live only at terminal nodes (storing them at every node cost hundreds of MB at 100k terms). A short prefix like `a` matches thousands of words; the first request selects the best 50 without sorting every match and caches them on that node, later requests are just a slice. One-letter prefixes are pre-warmed at startup, and a change invalidates only the cache paths it touches.
- **Fuzzy search is a Levenshtein automaton walked over the Trie.** Each node carries one edit-distance DP row and a branch is pruned as soon as it cannot match within distance 2, so a typo query visits only plausible branches instead of scanning the dataset. Repeated typos are served from a small in-memory cache.

Each serverless instance holds its own Trie, so the app also reloads from MongoDB in the background every 5 minutes (`TRIE_REFRESH_MS`) — a selection tracked on one instance shows up on the others without a restart.

## Numbers

Measured with the committed benchmark (`benchmark.js`, 5,000 requests after a warm-up, keep-alive connections, a 22-query pool including two typos). Conditions, stated plainly: client and server on the same small VM, Node 24, the bundled fallback dataset (about 60,000 terms with the vocabulary extension), no Redis — repeat queries hit the in-memory L1 cache.

- About **5,000–7,500 requests/sec with 50 concurrent clients, zero errors**
- Single-client average latency about **0.35 ms** (p95 about 0.7 ms)
- Server-side average handler time about **0.05 ms** (see `/stats`)

Reproduce it:

```bash
RATE_LIMIT_PER_MIN=1000000 npm start   # in one terminal
node benchmark.js 5000 50              # in another
```

These are local numbers on small hardware, not production benchmarks. Repeated queries are answered by the L1 memory cache or Redis and never reach the Trie. On Vercel the function is pinned to the Mumbai region (`bom1`) next to the database; server-side average handler time in production is single-digit milliseconds (see `/stats`).

### Scale test: 1,000,000 terms

`node scripts/scale-test.js 1000000` builds a trie of 1M generated two-word search terms (Zipf-drawn from the frequency list, fixed seed) and measures it. On this VM:

- Build: **~15 s**, 4.71M trie nodes, **~1.0 GB heap**
- Warm prefix query (top-K cached): **~0.0005 ms** — effectively free at any dataset size
- Cold one-letter prefix (first query, before the startup pre-warm): ~260 ms; cold `comp`: ~21 ms
- Fuzzy typo query: ~25 ms for `computter`

The honest read: query speed scales, memory is the limit. A JS object per trie node is expensive, so the next step at this size would be a radix tree or an array-based trie to cut node count and memory.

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

24 tests: unit tests for the Trie (ranking, top-K cache invalidation, fuzzy search, weights) and integration tests that boot the real server and exercise the API end to end. The integration tests use a prefix that exists in neither the seeded dataset nor the fallback list, so they pass the same with MongoDB (CI) and without it (a fresh clone). CI runs both, plus a Docker build, on every push.

## Stack

Node.js, Express 5, MongoDB with Mongoose, Redis, vanilla JS demo page, Swagger UI.
