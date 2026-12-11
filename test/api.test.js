const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');

const PORT = 3210;
const BASE = `http://localhost:${PORT}`;
let server;

// Test words use a prefix that exists in neither the seeded dataset nor
// the bundled fallback word list, so these tests pass the same with a
// real MongoDB (CI) and in fallback mode (a fresh clone, no Mongo).
const PREFIX = 'zxquest';
const ITEMS = [
  { itemId: 9101, value: 'zxquestword' },
  { itemId: 9102, value: 'zxquestline' },
  { itemId: 9103, value: 'zxquestmark' }
];

async function waitForHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch (err) {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('server did not start');
}

before(async () => {
  server = spawn('node', ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      MONGO_URI: process.env.MONGO_URI || 'mongodb://localhost:27017/autocomplete_test',
      REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
      ADMIN_TOKEN: ''
    },
    stdio: 'ignore'
  });
  await waitForHealth();
  for (const item of ITEMS) {
    await fetch(`${BASE}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(item)
    });
  }
});

after(async () => {
  for (const item of ITEMS) {
    await fetch(`${BASE}/items/${item.itemId}`, { method: 'DELETE' }).catch(() => {});
  }
  if (server) server.kill();
});

test('autocomplete returns prefix matches', async () => {
  const res = await fetch(`${BASE}/autocomplete?q=${PREFIX}`);
  const json = await res.json();
  assert.strictEqual(json.data.length, 3);
  assert.ok(json.data.includes('zxquestword'));
});

test('tracked selections move a word to the top', async () => {
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`${BASE}/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'zxquestmark' })
    });
    assert.strictEqual(res.status, 200);
  }
  const res = await fetch(`${BASE}/autocomplete?q=${PREFIX}`);
  const json = await res.json();
  assert.strictEqual(json.data[0], 'zxquestmark');
});

test('fuzzy fallback finds a misspelling, flag survives caching', async () => {
  // Twice: the second answer may come from the Redis cache, and must
  // still carry fuzzy: true.
  for (let i = 0; i < 2; i++) {
    const res = await fetch(`${BASE}/autocomplete?q=zxquestwrod`);
    const json = await res.json();
    assert.strictEqual(json.fuzzy, true);
    assert.ok(json.data.includes('zxquestword'));
  }
});

test('limit caps the number of results', async () => {
  const res = await fetch(`${BASE}/autocomplete?q=${PREFIX}&limit=2`);
  const json = await res.json();
  assert.strictEqual(json.data.length, 2);
});

test('missing query returns 400', async () => {
  const res = await fetch(`${BASE}/autocomplete`);
  assert.strictEqual(res.status, 400);
});

test('over-long query returns 400', async () => {
  const res = await fetch(`${BASE}/autocomplete?q=${'a'.repeat(65)}`);
  assert.strictEqual(res.status, 400);
});

test('invalid item value returns 400', async () => {
  const res = await fetch(`${BASE}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: 9104, value: 42 })
  });
  assert.strictEqual(res.status, 400);
});

test('trending lists picked words', async () => {
  const res = await fetch(`${BASE}/trending`);
  const json = await res.json();
  assert.ok(json.data.some(entry => entry.value === 'zxquestmark' && entry.picks >= 3));
});

test('health and stats respond', async () => {
  const health = await (await fetch(`${BASE}/health`)).json();
  // 'degraded' is correct in fallback mode (no MongoDB).
  assert.ok(['ok', 'degraded'].includes(health.status));
  assert.ok(health.items > 0);
  const stats = await (await fetch(`${BASE}/stats`)).json();
  assert.ok(stats.requests >= 1);
  assert.ok(stats.tracks >= 3);
  assert.ok(stats.avgLatencyMs >= 0);
});

test('demo page has the elements its script expects', async () => {
  const html = await (await fetch(`${BASE}/`)).text();
  for (const id of ['searchInput', 'resultsBox', 'metaLine', 'trendingBox']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
});
