# Search Autocomplete Engine

**Live:** https://search-autocomplete-engine.vercel.app · **Docs:** https://search-autocomplete-engine.vercel.app/docs

[![CI](https://github.com/krishbuilds01/Search-Autocomplete-Engine/actions/workflows/ci.yml/badge.svg)](https://github.com/krishbuilds01/Search-Autocomplete-Engine/actions/workflows/ci.yml)

Autocomplete API in Node.js. Type a prefix, get suggestions ranked by how often people pick them. Typo-tolerant, served from memory, 247K+ terms.

![Demo](docs/demo.png)

## Features

- Prefix search over **247,053 terms** — 58,687 in MongoDB plus a bundled 200K frequency-ranked vocabulary, deduped and blocklist-filtered
- Ranked by popularity: seeded from word frequency, +1 on every pick (`POST /track`)
- Typo fallback at edit distance ≤ 2 when a prefix matches nothing (`computter` → `computer`)
- Later words match too: `athletic` finds `grey athletic shorts`
- Two-layer cache: memory L1 with pre-serialized responses, Redis L2 written in the background — never on the hot path
- Rate limiting, admin-token writes, health/stats/trending endpoints
- No MongoDB? Falls back to a bundled word list instead of crashing

## How it works

Terms live in a Trie whose nodes are stored in typed arrays (first-child / next-sibling links) instead of one JS object per node — same trie, a fraction of the memory. Top 50 results per prefix are cached. Fuzzy search walks the Trie with a Levenshtein DP row per node, pruning branches past distance 2.

At 1M terms: 4.71M nodes, **349 MB heap** (object-per-node was ~1 GB), build ~6 s, fuzzy ~23 ms.

Each instance reloads from MongoDB every 5 minutes, so picks on one instance show up on the others. On Vercel the function runs in Mumbai (`bom1`), next to the database; cold starts load a deploy-time snapshot.

## Measured

Local benchmark, same small VM, ~210K terms, repeat queries from L1 cache:

| | |
| --- | --- |
| Throughput | **7,237 req/s**, 50 concurrent, 20,000 requests, zero errors |
| Single client | **0.21 ms** average |
| Scale test | 1M terms, 349 MB heap, ~23 ms fuzzy |

```bash
RATE_LIMIT_PER_MIN=1000000 npm start   # terminal 1
node benchmark.js 20000 50              # terminal 2
node scripts/scale-test.js 1000000      # scale test
```

## API

| Endpoint | Description |
| --- | --- |
| `GET /autocomplete?q=wor` | Ranked suggestions. `limit` optional (default 20, max 50) |
| `POST /track` | Record a pick: `{ "value": "work" }` |
| `GET /trending` | Most picked since this instance started |
| `POST /items` | Add/update a term (`x-admin-token` required when set) |
| `DELETE /items/:itemId` | Remove a term |
| `GET /health` | Status, mode, term count, Redis state |
| `GET /stats` | Requests, cache hit rate, average latency |
| `GET /docs` | Swagger UI |

## Run it

```bash
docker compose up --build
docker compose --profile seed run seed   # load starter dataset
```

Or without Docker:

```bash
npm install
npm start
```

MongoDB on `localhost:27017` for the full dataset; without it the bundled list is served and `/health` reports `degraded`. Redis is optional. See `.env.example` for config.

## Tests

```bash
npm test          # 24 tests
npm run coverage  # 97% line coverage on the index
```

Unit tests for the index plus integration tests that boot the real server. CI runs both and a Docker build on every push.

## Stack

Node.js · Express 5 · MongoDB (Mongoose) · Redis · vanilla JS
