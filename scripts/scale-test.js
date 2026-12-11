// Scale proof: build a trie of N generated search terms and measure
// build time, memory, and query latency.
//
//   node scripts/scale-test.js [terms]     (default 1000000)
//
// Terms are two-word combinations drawn Zipf-style from the bundled
// frequency list (frequent words appear in more terms, like real
// search queries), with a fixed seed so runs are comparable.
const fs = require('fs');
const path = require('path');
const { Trie } = require('../src/ds/trie');

const N = Number(process.argv[2]) || 1000000;
const words = fs.readFileSync(path.join(__dirname, '..', 'data', 'frequent-words.txt'), 'utf-8')
  .split('\n').map(w => w.trim()).filter(Boolean);

// mulberry32: small deterministic PRNG
let a = 42;
const rand = () => {
  a |= 0; a = a + 0x6D2B79F5 | 0;
  let t = Math.imul(a ^ a >>> 15, 1 | a);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = () => words[Math.floor(words.length * Math.pow(rand(), 2))];

const terms = new Set();
while (terms.size < N) terms.add(pick() + ' ' + pick());

const trie = new Trie();
const buildStart = performance.now();
let id = 1;
for (const term of terms) {
  trie.insert(id, term, Math.floor(100000 / id));
  id += 1;
}
const buildMs = performance.now() - buildStart;

let nodes = 0;
const stack = [trie.root];
while (stack.length) {
  const node = stack.pop();
  nodes += 1;
  for (const ch in node.children) stack.push(node.children[ch]);
}

const mem = process.memoryUsage();
console.log(`Terms:        ${N.toLocaleString()}`);
console.log(`Build time:   ${(buildMs / 1000).toFixed(2)} s`);
console.log(`Trie nodes:   ${nodes.toLocaleString()}`);
console.log(`Heap used:    ${Math.round(mem.heapUsed / 1048576)} MB`);
console.log(`RSS:          ${Math.round(mem.rss / 1048576)} MB`);
console.log('');

for (const q of ['a', 'th', 'comp', 'work']) {
  let start = performance.now();
  trie.findRanked(q, 20);
  const cold = performance.now() - start;
  start = performance.now();
  for (let i = 0; i < 1000; i++) trie.findRanked(q, 20);
  const warm = (performance.now() - start) / 1000;
  console.log(`prefix "${q}": cold ${cold.toFixed(2)} ms, warm ${warm.toFixed(4)} ms/call`);
}
for (const q of ['computter', 'wrok']) {
  const start = performance.now();
  const results = trie.findFuzzy(q, 20);
  console.log(`fuzzy "${q}": ${(performance.now() - start).toFixed(2)} ms, top: ${results[0] || '(none)'}`);
}
