class TrieNode {
  constructor() {
    this.children = {};
    this.ids = new Set();
    // Cached top-K for this prefix, valid only for one trie version.
    this.topCache = null;
    this.topVersion = -1;
    this.topComplete = false;
  }
}

class Trie {
  constructor() {
    this.root = new TrieNode();
    this.lookup = new Map(); // id -> string
    this.weights = new Map(); // id -> popularity weight
    this.normalized = new Map(); // id -> normalized string (for fuzzy)
    this.byLength = new Map(); // normalized length -> Set of ids (for fuzzy)
    this.version = 0; // bumped on every change, invalidates top-K caches
    this.fuzzyCache = new Map(); // query -> results, cleared on version change
    this.fuzzyCacheVersion = -1;
  }

  normalize(value, preserveSpaces) {
    let result = '';
    for (let i = 0; i < value.length; i++) {
        const charCode = value.charCodeAt(i);
        if ((charCode >= 97 && charCode <= 122) || (charCode >= 48 && charCode <= 57) || (preserveSpaces && charCode === 32)) {
            result += String.fromCharCode(charCode);
        } else if (charCode >= 65 && charCode <= 90) {
            result += String.fromCharCode(charCode + 32);
        }
    }
    return result;
  }

  insert(id, value, weight = 0) {
    if (this.lookup.has(id)) {
      const oldValue = this.lookup.get(id);
      this.remove(id, oldValue);
    }
    this.lookup.set(id, value);
    this.weights.set(id, weight);
    const normalized = this.normalize(value, false);
    this.normalized.set(id, normalized);
    if (!this.byLength.has(normalized.length)) {
      this.byLength.set(normalized.length, new Set());
    }
    this.byLength.get(normalized.length).add(id);
    this._process(id, value, (currentId, partial) => {
        this._insertPartial(currentId, partial);
    });
    this.version += 1;
  }

  setWeight(id, weight) {
    if (this.lookup.has(id) && this.weights.get(id) !== weight) {
      this.weights.set(id, weight);
      this.version += 1;
    }
  }

  incrementWeight(id) {
    if (this.lookup.has(id)) {
      this.weights.set(id, (this.weights.get(id) || 0) + 1);
      this.version += 1;
    }
  }

  getWeight(id) {
    return this.weights.get(id) || 0;
  }

  _insertPartial(id, value) {
    let node = this.root;
    for (let i = 0; i < value.length; i++) {
      const char = value[i];
      if (!node.children[char]) {
        node.children[char] = new TrieNode();
      }
      node = node.children[char];
      node.ids.add(id);
    }
  }

  remove(id, valueOpt) {
    let value = valueOpt;
    if (value === undefined) {
      if (!this.lookup.has(id)) return;
      value = this.lookup.get(id);
    }

    this._process(id, value, (currentId, partial) => {
        this._removePartial(currentId, partial);
    });
    const normalized = this.normalized.get(id);
    if (normalized !== undefined) {
      const bucket = this.byLength.get(normalized.length);
      if (bucket) bucket.delete(id);
      this.normalized.delete(id);
    }
    this.lookup.delete(id);
    this.weights.delete(id);
    this.version += 1;
  }

  _removePartial(id, value) {
     let node = this.root;
     for (let i = 0; i < value.length; i++) {
       const char = value[i];
       if (!node.children[char]) return;
       node = node.children[char];
       node.ids.delete(id);
     }
  }

  _process(id, value, processor) {
    const normalized = this.normalize(value, true);
    const parts = normalized.split(' ');
    let partials = [];

    for (let i = 0; i < parts.length; i++) {
      const partial = parts.slice(i).join('');
      let seen = false;
      for (const p of partials) {
          if (p.startsWith(partial)) {
             seen = true;
             break;
          }
      }
      if (!seen) {
          processor(id, partial);
          partials.push(partial);
      }
    }
  }

  _findNode(value) {
    let node = this.root;
    const buffer = this.normalize(value, false);
    for (let i = 0; i < buffer.length; i++) {
      const char = buffer[i];
      if (!node.children[char]) {
        return null;
      }
      node = node.children[char];
    }
    return node;
  }

  find(value) {
    const node = this._findNode(value);
    return node ? Array.from(node.ids) : [];
  }

  // Ranked top-K for a prefix. The first call for a prefix sorts its
  // matches once and caches the top 50 on the node; later calls are a
  // slice until something changes (insert/remove/weight bump), which
  // bumps the version and lazily invalidates every node's cache.
  findRanked(value, limit = 20) {
    const node = this._findNode(value);
    if (!node) return [];

    if (node.topCache && node.topVersion === this.version &&
        (node.topComplete || node.topCache.length >= limit)) {
      return node.topCache.slice(0, limit);
    }

    const cacheSize = Math.max(limit, 50);
    const scored = [];
    for (const id of node.ids) {
      const text = this.lookup.get(id);
      if (text) {
        scored.push({ text, weight: this.weights.get(id) || 0 });
      }
    }
    scored.sort((a, b) => (b.weight - a.weight) || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    node.topCache = scored.slice(0, cacheSize).map(entry => entry.text);
    node.topVersion = this.version;
    node.topComplete = scored.length <= cacheSize;
    return node.topCache.slice(0, limit);
  }

  findFuzzy(value, limit = 20) {
    const query = this.normalize(value, false);
    if (query.length < 3) return [];
    // Fuzzy is the expensive path; repeated typos (the common case) are
    // served from this cache until the trie changes.
    if (this.fuzzyCacheVersion !== this.version) {
      this.fuzzyCache.clear();
      this.fuzzyCacheVersion = this.version;
    }
    const cacheKey = `${query}:${limit}`;
    const cached = this.fuzzyCache.get(cacheKey);
    if (cached) return cached.slice();
    const matches = [];
    // Edit distance 2 means the length can differ by at most 2, so only
    // scan those length buckets instead of every word. Normalized forms
    // are precomputed on insert, not rebuilt per query.
    for (let len = query.length - 2; len <= query.length + 2; len++) {
      const bucket = this.byLength.get(len);
      if (!bucket) continue;
      for (const id of bucket) {
        const candidate = this.normalized.get(id);
        const distance = editDistance(query, candidate, 2);
        if (distance <= 2) {
          matches.push({ text: this.lookup.get(id), distance, weight: this.weights.get(id) || 0 });
        }
      }
    }
    matches.sort((a, b) => (a.distance - b.distance) || (b.weight - a.weight) || (a.text < b.text ? -1 : 1));
    const results = matches.slice(0, limit).map(entry => entry.text);
    if (this.fuzzyCache.size > 500) this.fuzzyCache.clear();
    this.fuzzyCache.set(cacheKey, results);
    return results.slice();
  }
}

function editDistance(a, b, maxDistance) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = new Array(cols);
  let curr = new Array(cols);
  for (let j = 0; j < cols; j++) prev[j] = j;
  for (let i = 1; i < rows; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    const swap = prev; prev = curr; curr = swap;
  }
  return prev[cols - 1];
}

module.exports = new Trie(); // Singleton instance
module.exports.Trie = Trie; // Class, for building a fresh trie (refresh/tests)
