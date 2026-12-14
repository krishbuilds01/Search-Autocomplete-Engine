// Trie for autocomplete.
//
// Nodes are stored in parallel arrays (first-child / next-sibling
// links) instead of one JS object per node: same trie, a fraction of
// the memory. Each term is inserted under its full normalized form
// and under each later word, so "athletic" finds "grey athletic
// shorts". The top 50 results per prefix are cached until the next
// change. Fuzzy search walks the trie with a Levenshtein DP row per
// node and prunes branches that cannot match within distance 2.
class Trie {
  constructor() {
    this.lookup = new Map(); // id -> string
    this.weights = new Map(); // id -> popularity weight
    this.dirty = false;
    this.prefixCache = new Map();
    this.fuzzyCache = new Map();
    this._resetNodes();
  }

  _resetNodes() {
    this.capacity = 1024;
    this.nodeCount = 1;
    this.child = new Int32Array(this.capacity).fill(-1);
    this.sibling = new Int32Array(this.capacity).fill(-1);
    this.char = new Uint16Array(this.capacity);
    this.termIds = [null]; // node -> ids ending here
  }

  _newNode(c) {
    if (this.nodeCount === this.capacity) {
      this.capacity *= 2;
      const grow = (arr, fill) => {
        const next = new arr.constructor(this.capacity);
        next.set(arr);
        if (fill !== undefined) next.fill(fill, arr.length);
        return next;
      };
      this.child = grow(this.child, -1);
      this.sibling = grow(this.sibling, -1);
      this.char = grow(this.char);
    }
    const node = this.nodeCount++;
    this.char[node] = c;
    this.termIds[node] = null;
    return node;
  }

  normalize(value, preserveSpaces) {
    let result = '';
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || (preserveSpaces && c === 32)) {
        result += String.fromCharCode(c);
      } else if (c >= 65 && c <= 90) {
        result += String.fromCharCode(c + 32);
      }
    }
    return result;
  }

  _partials(value) {
    const parts = this.normalize(value, true).split(' ');
    const partials = [];
    for (let i = 0; i < parts.length; i++) {
      const partial = parts.slice(i).join('');
      if (partial && !partials.some(p => p.startsWith(partial))) partials.push(partial);
    }
    return partials;
  }

  _changed() {
    this.dirty = true;
    this.prefixCache.clear();
    this.fuzzyCache.clear();
  }

  insert(id, value, weight = 0) {
    this.lookup.set(id, value);
    this.weights.set(id, weight);
    this._changed();
  }

  setWeight(id, weight) {
    if (this.lookup.has(id) && this.weights.get(id) !== weight) {
      this.weights.set(id, weight);
      this.prefixCache.clear();
      this.fuzzyCache.clear();
    }
  }

  incrementWeight(id) {
    if (this.lookup.has(id)) {
      this.weights.set(id, (this.weights.get(id) || 0) + 1);
      this.prefixCache.clear();
      this.fuzzyCache.clear();
    }
  }

  getWeight(id) {
    return this.weights.get(id) || 0;
  }

  remove(id) {
    if (!this.lookup.has(id)) return;
    this.lookup.delete(id);
    this.weights.delete(id);
    this._changed();
  }

  _insertWord(word, id) {
    let node = 0;
    for (let i = 0; i < word.length; i++) {
      const c = word.charCodeAt(i);
      let next = this.child[node];
      let prev = -1;
      while (next !== -1 && this.char[next] !== c) {
        prev = next;
        next = this.sibling[next];
      }
      if (next === -1) {
        next = this._newNode(c);
        if (prev === -1) this.child[node] = next;
        else this.sibling[prev] = next;
      }
      node = next;
    }
    if (!this.termIds[node]) this.termIds[node] = [];
    if (!this.termIds[node].includes(id)) this.termIds[node].push(id);
  }

  _rebuild() {
    if (!this.dirty) return;
    this._resetNodes();
    for (const [id, value] of this.lookup) {
      for (const partial of this._partials(value)) this._insertWord(partial, id);
    }
    this.dirty = false;
  }

  _walk(prefix) {
    this._rebuild();
    let node = 0;
    for (let i = 0; i < prefix.length; i++) {
      const c = prefix.charCodeAt(i);
      let next = this.child[node];
      while (next !== -1 && this.char[next] !== c) next = this.sibling[next];
      if (next === -1) return -1;
      node = next;
    }
    return node;
  }

  // All term ids in the subtree under node.
  _collect(node, out) {
    const stack = [node];
    while (stack.length) {
      const n = stack.pop();
      if (this.termIds[n]) for (const id of this.termIds[n]) out.add(id);
      for (let c = this.child[n]; c !== -1; c = this.sibling[c]) stack.push(c);
    }
    return out;
  }

  find(value) {
    const node = this._walk(this.normalize(value, false));
    if (node === -1) return [];
    return [...this._collect(node, new Set())];
  }

  findRanked(value, limit = 20) {
    const prefix = this.normalize(value, false);
    if (!prefix) return [];
    const cached = this.prefixCache.get(prefix);
    if (cached && (cached.complete || cached.top.length >= limit)) {
      return cached.top.slice(0, limit);
    }
    const node = this._walk(prefix);
    const cacheSize = Math.max(limit, 50);
    const top = [];
    let matchCount = 0;
    if (node !== -1) {
      for (const id of this._collect(node, new Set())) {
        const text = this.lookup.get(id);
        if (!text) continue;
        matchCount += 1;
        const weight = this.weights.get(id) || 0;
        const last = top[top.length - 1];
        if (top.length >= cacheSize &&
            (weight < last.weight || (weight === last.weight && text >= last.text))) {
          continue;
        }
        let j = top.length;
        while (j > 0 && (top[j - 1].weight < weight ||
               (top[j - 1].weight === weight && top[j - 1].text > text))) j -= 1;
        top.splice(j, 0, { text, weight });
        if (top.length > cacheSize) top.pop();
      }
    }
    const result = { top: top.map(e => e.text), complete: matchCount <= cacheSize };
    if (this.prefixCache.size > 5000) this.prefixCache.clear();
    this.prefixCache.set(prefix, result);
    return result.top.slice(0, limit);
  }

  findFuzzy(value, limit = 20) {
    const query = this.normalize(value, false);
    if (query.length < 3) return [];
    const cacheKey = `${query}:${limit}`;
    const cached = this.fuzzyCache.get(cacheKey);
    if (cached) return cached.slice();
    this._rebuild();

    const maxDist = 2;
    const best = new Map(); // id -> distance
    const startRow = Array.from({ length: query.length + 1 }, (_, i) => i);

    const walk = (node, ch, prevRow) => {
      const row = [prevRow[0] + 1];
      let rowMin = row[0];
      for (let j = 1; j <= query.length; j++) {
        const cost = query[j - 1] === ch ? 0 : 1;
        row[j] = Math.min(prevRow[j] + 1, row[j - 1] + 1, prevRow[j - 1] + cost);
        if (row[j] < rowMin) rowMin = row[j];
      }
      if (this.termIds[node] && row[query.length] <= maxDist) {
        for (const id of this.termIds[node]) {
          if (!best.has(id) || best.get(id) > row[query.length]) {
            best.set(id, row[query.length]);
          }
        }
      }
      if (rowMin > maxDist) return;
      for (let c = this.child[node]; c !== -1; c = this.sibling[c]) {
        walk(c, String.fromCharCode(this.char[c]), row);
      }
    };

    for (let c = this.child[0]; c !== -1; c = this.sibling[c]) {
      walk(c, String.fromCharCode(this.char[c]), startRow);
    }

    const scored = [...best.entries()]
      .map(([id, distance]) => ({ text: this.lookup.get(id), distance, weight: this.weights.get(id) || 0 }))
      .filter(e => e.text);
    scored.sort((a, b) => (a.distance - b.distance) || (b.weight - a.weight) || (a.text < b.text ? -1 : 1));
    const results = scored.slice(0, limit).map(e => e.text);
    if (this.fuzzyCache.size > 500) this.fuzzyCache.clear();
    this.fuzzyCache.set(cacheKey, results);
    return results.slice();
  }
}

module.exports = new Trie(); // Singleton instance
module.exports.Trie = Trie; // Class, for building a fresh trie (refresh/tests)
