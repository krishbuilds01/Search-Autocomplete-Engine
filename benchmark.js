const http = require('http');

// Usage: node benchmark.js [totalRequests] [concurrency]
// Defaults: 5000 requests, 50 concurrent clients, keep-alive connections.
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || 'localhost';
const TOTAL_REQUESTS = Number(process.argv[2]) || 5000;
const CONCURRENCY = Number(process.argv[3]) || 50;

// A pool of query terms to simulate search behavior
const queriesPool = [
  "th", "he", "an", "in", "de", "re", "con", "pre", "a", "b",
  "c", "s", "t", "m", "p", "st", "ch", "sh", "work", "play",
  "computter", "wrok" // a couple of typos, to exercise the fuzzy path
];

const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });

function makeRequest(query) {
  return new Promise((resolve) => {
    const start = performance.now();
    const url = `http://${HOST}:${PORT}/autocomplete?q=${encodeURIComponent(query)}`;

    http.get(url, { agent }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        const latency = performance.now() - start;
        if (res.statusCode === 200) {
          try {
            const json = JSON.parse(data);
            resolve({ success: true, latency, source: json.source, fuzzy: json.fuzzy });
          } catch (e) {
            resolve({ success: false, latency, error: 'JSON parsing failed' });
          }
        } else {
          resolve({ success: false, latency, error: `Status code ${res.statusCode}` });
        }
      });
    }).on('error', (err) => {
      resolve({ success: false, latency: performance.now() - start, error: err.message });
    });
  });
}

async function runBenchmark() {
  console.log(`Benchmarking http://${HOST}:${PORT}/autocomplete`);
  console.log(`${TOTAL_REQUESTS} requests, ${CONCURRENCY} concurrent clients\n`);

  const latencies = [];
  let hits = 0;
  let misses = 0;
  let fuzzy = 0;
  let successCount = 0;
  let failCount = 0;
  let next = 0;

  // Warm up first (JIT, top-K caches, fuzzy cache, connections) so the
  // timed run measures steady state, not cold start.
  for (let i = 0; i < 200; i++) {
    await makeRequest(queriesPool[i % queriesPool.length]);
  }

  const startedAt = performance.now();

  // Each worker pulls the next request as soon as it finishes one, so
  // CONCURRENCY requests are in flight for the whole run.
  async function worker() {
    while (next < TOTAL_REQUESTS) {
      const i = next;
      next += 1;
      const query = queriesPool[i % queriesPool.length];
      const result = await makeRequest(query);
      if (result.success) {
        successCount += 1;
        latencies.push(result.latency);
        if (result.source === 'redis' || result.source === 'memory') hits += 1;
        else misses += 1;
        if (result.fuzzy) fuzzy += 1;
      } else {
        failCount += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const elapsedSec = (performance.now() - startedAt) / 1000;
  latencies.sort((a, b) => a - b);
  const percentile = (p) => latencies.length
    ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))].toFixed(2)
    : 0;
  const avgLatency = latencies.length
    ? (latencies.reduce((sum, l) => sum + l, 0) / latencies.length).toFixed(2)
    : 0;
  const hitRate = hits + misses > 0 ? ((hits / (hits + misses)) * 100).toFixed(2) : 0;

  console.log('================ BENCHMARK RESULTS ================');
  console.log(`Total Requests:      ${TOTAL_REQUESTS}`);
  console.log(`Concurrency:         ${CONCURRENCY}`);
  console.log(`Total Time:          ${elapsedSec.toFixed(2)} s`);
  console.log(`Requests/sec:        ${(successCount / elapsedSec).toFixed(2)}`);
  console.log(`Successful:          ${successCount}`);
  console.log(`Failed:              ${failCount}`);
  console.log(`Average Latency:     ${avgLatency} ms`);
  console.log(`50th Percentile:     ${percentile(0.5)} ms`);
  console.log(`95th Percentile:     ${percentile(0.95)} ms`);
  console.log(`99th Percentile:     ${percentile(0.99)} ms`);
  console.log(`Cache Hits (L1+L2):    ${hits}`);
  console.log(`Cache Misses:        ${misses}`);
  console.log(`Cache Hit Rate:      ${hitRate}%`);
  console.log(`Fuzzy Served:        ${fuzzy}`);
  console.log('===================================================');
  agent.destroy();
}

runBenchmark().catch(console.error);
