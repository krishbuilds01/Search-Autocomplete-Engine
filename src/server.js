try { process.loadEnvFile(); } catch { /* no .env file (Vercel sets env itself) */ }
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const connectDB = require('./config/db');
const { client: redisClient, isConnected: isRedisConnected } = require('./config/redis');
const { Trie } = require('./ds/trie');
const Item = require('./models/Item');
const { getSnapshot, putSnapshot, snapshotDownloadUrl } = require('./config/s3');

const app = express();

// Behind Vercel/Render's proxy, req.ip is the proxy unless we trust it,
// which would put every visitor in one rate-limit bucket.
if (process.env.VERCEL || process.env.RENDER) app.set('trust proxy', 1);

app.disable('x-powered-by');
app.disable('etag');
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', process.env.CORS_ORIGIN || '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, x-admin-token');
  res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '10kb' }));

const swaggerDocument = {
  openapi: "3.0.0",
  info: { title: "Autocomplete API", version: "1.0.0" },
  paths: {
    "/autocomplete": {
      get: {
        summary: "Search for autocomplete items, ranked by popularity",
        parameters: [
          { name: "q", in: "query", required: true, schema: { type: "string", maxLength: 64 } },
          { name: "limit", in: "query", required: false, schema: { type: "integer", default: 20, maximum: 50 } }
        ],
        responses: { 200: { description: "Success" }, 400: { description: "Missing or invalid q" } }
      }
    },
    "/track": {
      post: {
        summary: "Record that a suggestion was selected, so it ranks higher",
        requestBody: {
          content: { "application/json": { schema: { type: "object", properties: { value: { type: "string" } } } } }
        },
        responses: { 200: { description: "Tracked" }, 404: { description: "Item not found" } }
      }
    },
    "/trending": {
      get: { summary: "Most picked suggestions since this instance started", responses: { 200: { description: "Success" } } }
    },
    "/health": {
      get: { summary: "Service health (status is 'degraded' on the fallback word list)", responses: { 200: { description: "Success" } } }
    },
    "/stats": {
      get: { summary: "Request, cache and latency counters since startup", responses: { 200: { description: "Success" } } }
    },
    "/items": {
      post: {
        summary: "Create a new autocomplete item (needs x-admin-token)",
        requestBody: {
          content: { "application/json": { schema: { type: "object", properties: { itemId: { type: "integer" }, value: { type: "string" } } } } }
        },
        responses: { 201: { description: "Created" }, 401: { description: "Unauthorized" } }
      }
    },
    "/items/{itemId}": {
      delete: {
        summary: "Delete an autocomplete item (needs x-admin-token)",
        parameters: [ { name: "itemId", in: "path", required: true, schema: { type: "integer" } } ],
        responses: { 200: { description: "Deleted" }, 401: { description: "Unauthorized" } }
      }
    }
  }
};

// Swagger UI from CDN: swagger-ui-express serves its assets from
// node_modules, which are not bundled into the Vercel function, so
// /docs/* assets all fell through to the HTML page and docs broke.
app.get('/openapi.json', (req, res) => res.json(swaggerDocument));
app.get('/docs', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Autocomplete API docs</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
</head><body>
<div id="swagger-ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>
  window.onload = () => {
    window.ui = SwaggerUIBundle({ url: '/openapi.json', dom_id: '#swagger-ui' });
  };
</script></body></html>`);
});

app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('/how', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'how.html'));
});

// L1 cache: repeat queries answer from memory with no network hop.
// Redis is L2, shared across instances, checked only on an L1 miss.
const l1Cache = new Map(); // key -> { data, fuzzy, expires }
const L1_TTL_MS = 60 * 1000;
const l1Get = (key) => {
  const hit = l1Cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) { l1Cache.delete(key); return null; }
  return hit;
};
const l1Set = (key, data, fuzzy) => {
  if (l1Cache.size >= 2000) l1Cache.delete(l1Cache.keys().next().value);
  // Pre-serialized: a cache hit is one string concat + res.end,
  // no JSON.stringify of the result list per request.
  l1Cache.set(key, { dataJson: JSON.stringify(data), fuzzy, expires: Date.now() + L1_TTL_MS });
};

const stats = { requests: 0, cacheHits: 0, cacheMisses: 0, fuzzyServed: 0, tracks: 0, latencyTotalMs: 0, latencyCount: 0 };
const trending = new Map(); // value -> picks since this instance started
const startedAt = Date.now();

// Load items from DB into a Trie once per process (cold start on Vercel).
// Without a reachable MongoDB, fall back to the bundled word list so the
// demo still works; rankings then live in memory only. The trie is built
// fresh and swapped in, so a periodic refresh (below) never serves a
// half-loaded trie.
let trie = new Trie();
let dbConnected = false;
let ready = null;
let lastLoadedAt = 0;
let refreshing = null;
const REFRESH_MS = Number(process.env.TRIE_REFRESH_MS) || 5 * 60 * 1000;

// Adult/profane terms from the word lists never enter the trie, so they
// can never appear as suggestions in the demo.
const blocklist = new Set(
  fs.readFileSync(path.join(__dirname, '..', 'data', 'blocklist.txt'), 'utf-8')
    .split('\n').map((w) => w.trim()).filter(Boolean)
);
const isBlocked = (value) =>
  value.toLowerCase().split(/\s+/).some((word) => blocklist.has(word));

const loadFallbackWords = (target) => {
  const words = fs
    .readFileSync(path.join(__dirname, '..', 'data', 'frequent-words.txt'), 'utf-8')
    .split('\n')
    .map((w) => w.trim())
    .filter(Boolean);
  let loaded = 0;
  words.forEach((word, rank) => {
    if (isBlocked(word)) return;
    target.insert(rank + 1, word, words.length - rank);
    loaded += 1;
  });
  console.log(`Loaded ${loaded} fallback words into Trie`);
  return loaded;
};

const insertItems = (target, items) => {
  let loaded = 0;
  for (const item of items) {
    if (isBlocked(item.value)) continue;
    target.insert(item.itemId, item.value, item.searchCount || 0);
    loaded += 1;
  }
  return loaded;
};

const loadFromDb = async (target) => {
  await connectDB();
  const items = await Item.find({}).select('itemId value searchCount').lean();
  const loaded = insertItems(target, items);
  console.log(`Loaded ${loaded} items into Trie`);
  return loaded;
};

// Frequency-ranked vocabulary beyond the main dataset, bundled with the
// app. Weight below 1 keeps every tracked/main term ahead of these;
// they only fill prefixes the main dataset does not cover. Duplicates
// of existing terms are skipped so suggestions never repeat.
const loadExtraTerms = (target) => {
  const existing = new Set([...target.lookup.values()].map((v) => v.toLowerCase()));
  const words = fs
    .readFileSync(path.join(__dirname, '..', 'data', 'extra-terms.txt'), 'utf-8')
    .split('\n').map((w) => w.trim()).filter(Boolean);
  let loaded = 0;
  words.forEach((word, rank) => {
    if (existing.has(word) || isBlocked(word)) return;
    target.insert(2000000 + rank, word, 1 - rank / (words.length + 1));
    loaded += 1;
  });
  console.log(`Loaded ${loaded} extra terms into Trie`);
  return loaded;
};

const loadSnapshot = async (target) => {
  let items = null;
  try {
    items = await getSnapshot(); // AWS S3, when configured
  } catch (error) {
    console.error('S3 snapshot load failed, trying local file:', error.message);
  }
  if (!items) {
    const file = path.join(__dirname, '..', 'data', 'snapshot.json');
    if (!fs.existsSync(file)) return 0;
    items = JSON.parse(fs.readFileSync(file, 'utf-8'));
  }
  const loaded = insertItems(target, items);
  console.log(`Loaded ${loaded} items from snapshot`);
  return loaded;
};

const initializeTrie = () => {
  if (!ready) {
    ready = (async () => {
      const fresh = new Trie();
      // Snapshot first (fast cold start), MongoDB refresh follows in
      // the background via refreshTrieIfStale.
      if (process.env.MONGO_URI && (await loadSnapshot(fresh)) > 0) {
        dbConnected = true;
        loadExtraTerms(fresh);
        trie = fresh;
        warmShortPrefixes();
        lastLoadedAt = 0; // stale on purpose: refresh from MongoDB next
        return;
      }
      if (!process.env.MONGO_URI && process.env.VERCEL) {
        loadFallbackWords(fresh);
      } else {
        try {
          await loadFromDb(fresh);
          dbConnected = true;
        } catch (error) {
          console.error('MongoDB unavailable, using fallback words:', error.message);
          loadFallbackWords(fresh);
        }
      }
      loadExtraTerms(fresh);
      trie = fresh;
      warmShortPrefixes();
      lastLoadedAt = Date.now();
    })();
  }
  return ready;
};

// One-letter prefixes have the biggest match sets and the slowest first
// (cold) query, so pay that cost at startup instead of on a user request.
const warmShortPrefixes = () => {
  for (const ch of 'abcdefghijklmnopqrstuvwxyz0123456789') {
    trie.findRanked(ch, 50);
  }
};

// Other instances (Vercel) have their own trie, so a /track or /items
// change elsewhere is invisible here. Reload from Mongo in the
// background every few minutes so instances converge; requests keep
// using the current trie until the fresh one is ready.
const refreshTrieIfStale = () => {
  if (!dbConnected || refreshing || Date.now() - lastLoadedAt < REFRESH_MS) return;
  refreshing = (async () => {
    try {
      const fresh = new Trie();
      await loadFromDb(fresh);
      loadExtraTerms(fresh);
      // Keep the S3 snapshot current: new instances cold-start from it
      // instead of fetching every row from MongoDB.
      putSnapshot([...fresh.lookup].map(([itemId, value]) => ({
        itemId, value, searchCount: fresh.getWeight(itemId),
      }))).catch((error) => console.error('S3 snapshot backup failed:', error.message));
      trie = fresh;
      warmShortPrefixes();
      lastLoadedAt = Date.now();
    } catch (error) {
      console.error('Trie refresh failed, keeping current trie:', error.message);
      lastLoadedAt = Date.now(); // don't retry on every request
    } finally {
      refreshing = null;
    }
  })();
};

app.use(async (req, res, next) => {
  try {
    await initializeTrie();
    refreshTrieIfStale();
  } catch (error) {
    console.error('Init error:', error);
  }
  next();
});

// SCAN, not KEYS: KEYS blocks Redis while it walks the whole keyspace.
const deleteByPattern = async (pattern) => {
  // redis v5 scanIterator yields arrays of keys, not single keys.
  for await (const keys of redisClient.scanIterator({ MATCH: pattern, COUNT: 100 })) {
    const batch = Array.isArray(keys) ? keys : [keys];
    if (batch.length > 0) await redisClient.del(batch);
  }
};

const clearAutocompleteCache = async () => {
  l1Cache.clear();
  if (!isRedisConnected()) return;
  try {
    await deleteByPattern('ac:*');
  } catch (error) {
    console.error('Redis cache clear error', error);
  }
};

const clearCacheForWord = async (word) => {
  const normalizedWord = trie.normalize(word, false);
  for (const key of l1Cache.keys()) {
    const prefix = key.split(':')[1] || '';
    if (normalizedWord.startsWith(prefix)) l1Cache.delete(key);
  }
  if (!isRedisConnected()) return;
  try {
    for (let i = 1; i <= normalizedWord.length; i++) {
      await deleteByPattern(`ac:${normalizedWord.slice(0, i)}:*`);
    }
    // Typo-query cache entries (e.g. "computter") are not prefixes of the
    // word, so they are left to expire on their 60s TTL.
  } catch (error) {
    console.error('Redis cache clear error', error);
  }
};

// Fixed-window rate limit, in memory. It used to go through Redis so
// the limit was shared across instances, but that put a network round
// trip on every request; per-instance limits are the right trade for
// a demo-scale API. (A shared limit belongs in a gateway, not here.)
const rateLimit = (maxRequests, windowMs) => {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    if (hits.size > 5000) { // sweep expired entries so the map can't grow forever
      for (const [k, entry] of hits) {
        if (now - entry.start > windowMs) hits.delete(k);
      }
    }
    const entry = hits.get(key);
    if (!entry || now - entry.start > windowMs) {
      hits.set(key, { start: now, count: 1 });
      return next();
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      return res.status(429).json({ error: 'Too many requests, slow down' });
    }
    next();
  };
};

const isValidValue = (value) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 128;

// --- APIs ---

// RATE_LIMIT_PER_MIN exists so local benchmarks are not throttled to 5 req/sec.
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN) || 300;

app.get('/autocomplete', rateLimit(RATE_LIMIT, 60 * 1000), async (req, res) => {
  const started = performance.now();
  res.once('finish', () => {
    stats.latencyTotalMs += performance.now() - started;
    stats.latencyCount += 1;
  });

  const { q } = req.query;
  if (typeof q !== 'string' || q.trim() === '') {
    return res.status(400).json({ error: 'Missing query parameter q' });
  }
  if (q.length > 64) {
    return res.status(400).json({ error: 'Query parameter q is too long (max 64)' });
  }

  let limit = parseInt(req.query.limit, 10);
  if (!Number.isInteger(limit) || limit < 1) limit = 20;
  if (limit > 50) limit = 50;

  stats.requests += 1;
  const cacheKey = `ac:${trie.normalize(q, false)}:${limit}`;

  const l1 = l1Get(cacheKey);
  if (l1) {
    stats.cacheHits += 1;
    res.set('Content-Type', 'application/json');
    return res.end(`{"source":"memory","fuzzy":${l1.fuzzy},"data":${l1.dataJson}}`);
  }

  stats.cacheMisses += 1;

  let results = trie.findRanked(q, limit);
  let fuzzy = false;

  if (results.length === 0) {
    results = trie.findFuzzy(q, limit);
    fuzzy = results.length > 0;
    if (fuzzy) stats.fuzzyServed += 1;
  }

  l1Set(cacheKey, results, fuzzy);
  if (isRedisConnected()) {
    // Fire and forget: the response must not wait on a cache write.
    redisClient.setEx(cacheKey, 60, JSON.stringify({ data: results, fuzzy }))
      .catch((error) => console.error('Redis setEx error', error));
  }

  return res.json({ source: 'trie', fuzzy, data: results });
});


const trackInMemory = (value) => {
  for (const [id, word] of trie.lookup) {
    if (word === value) {
      trie.incrementWeight(id);
      return trie.getWeight(id);
    }
  }
  return null;
};

app.post('/track', rateLimit(RATE_LIMIT, 60 * 1000), async (req, res) => {
  const { value } = req.body || {};
  if (!isValidValue(value)) {
    return res.status(400).json({ error: 'Missing value in body' });
  }
  if (isBlocked(value)) {
    return res.status(404).json({ error: 'Item not found' });
  }

  try {
    let searchCount;
    if (!dbConnected) {
      searchCount = trackInMemory(value);
      if (searchCount === null) return res.status(404).json({ error: 'Item not found' });
    } else {
      const item = await Item.findOneAndUpdate(
        { value },
        { $inc: { searchCount: 1 } },
        { returnDocument: 'after' }
      );
      if (!item) {
        // Bundled extra terms are not in MongoDB; track them in memory.
        searchCount = trackInMemory(value);
        if (searchCount === null) return res.status(404).json({ error: 'Item not found' });
      } else {
        trie.setWeight(item.itemId, item.searchCount);
        searchCount = item.searchCount;
      }
    }
    stats.tracks += 1;
    if (trending.size > 1000 && !trending.has(value)) {
      trending.delete(trending.keys().next().value);
    }
    trending.set(value, (trending.get(value) || 0) + 1);
    await clearCacheForWord(value);
    res.json({ ok: true, value, searchCount });
  } catch (error) {
    console.error('Error tracking selection', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/trending', (req, res) => {
  const top = [...trending.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([value, picks]) => ({ value, picks }));
  res.json({ data: top, note: 'Picks since this instance started' });
});

app.get('/health', (req, res) => {
  res.json({
    status: dbConnected ? 'ok' : 'degraded',
    mode: dbConnected ? 'mongodb' : 'fallback',
    items: trie.lookup.size,
    db: dbConnected,
    redis: isRedisConnected(),
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
  });
});

app.get('/stats', (req, res) => {
  const lookups = stats.cacheHits + stats.cacheMisses;
  res.json({
    items: trie.lookup.size,
    requests: stats.requests,
    cacheHits: stats.cacheHits,
    cacheMisses: stats.cacheMisses,
    cacheHitRate: lookups === 0 ? null : Number((stats.cacheHits / lookups).toFixed(4)),
    fuzzyServed: stats.fuzzyServed,
    tracks: stats.tracks,
    avgLatencyMs: stats.latencyCount === 0 ? null : Number((stats.latencyTotalMs / stats.latencyCount).toFixed(3)),
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    note: 'Counters reset when the server restarts'
  });
});

const requireAdmin = (req, res, next) => {
  const token = process.env.ADMIN_TOKEN;
  // On Vercel, fail closed if ADMIN_TOKEN was not copied over yet.
  if (token || process.env.VERCEL) {
    const given = req.get('x-admin-token') || '';
    const ok = token && given.length === token.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
    if (!ok) return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
};

app.get('/admin/snapshot-url', requireAdmin, async (req, res) => {
  const url = await snapshotDownloadUrl();
  if (!url) return res.status(404).json({ error: 'S3 snapshot not configured' });
  res.json({ url, expiresInSec: 300 });
});

app.post('/items', requireAdmin, async (req, res) => {
  const { itemId, value } = req.body || {};

  if (itemId === undefined || value === undefined) {
    return res.status(400).json({ error: 'Missing itemId or value in body' });
  }
  if (!isValidValue(value)) {
    return res.status(400).json({ error: 'value must be a non-empty string (max 128 chars)' });
  }
  if (isBlocked(value)) {
    return res.status(400).json({ error: 'value is on the blocklist' });
  }

  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'itemId must be a positive integer' });
  }

  try {
    if (!dbConnected) {
      trie.insert(id, value, trie.getWeight(id));
      await clearAutocompleteCache();
      return res.status(201).json({ message: 'Item saved', item: { itemId: id, value } });
    }
    // Save to DB
    const newItem = await Item.findOneAndUpdate(
       { itemId: id },
       { value },
       { upsert: true, returnDocument: 'after' }
    );

    // Update Trie, keeping the stored popularity weight
    trie.insert(id, value, newItem.searchCount || 0);
    await clearAutocompleteCache();

    res.status(201).json({ message: 'Item saved', item: newItem });
  } catch (error) {
    console.error('Error saving item:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.delete('/items/:itemId', requireAdmin, async (req, res) => {
  const itemId = Number(req.params.itemId);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'itemId must be a positive integer' });
  }

  try {
    if (!dbConnected) {
      if (!trie.lookup.has(itemId)) return res.status(404).json({ error: 'Item not found' });
      trie.remove(itemId);
      await clearAutocompleteCache();
      return res.json({ message: 'Item deleted' });
    }
    const item = await Item.findOneAndDelete({ itemId });
    if (item) {
      trie.remove(itemId);
      await clearAutocompleteCache();
      res.json({ message: 'Item deleted' });
    } else {
      res.status(404).json({ error: 'Item not found' });
    }
  } catch (error) {
    console.error('Error deleting item', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// JSON errors, not Express's default HTML page (bad JSON, body too large).
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large' });
  }
  if (err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Invalid JSON in body' });
  }
  next(err);
});

const PORT = process.env.PORT || 3000;

if (require.main === module) {
  initializeTrie().then(() => {
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  });
}

module.exports = app;
