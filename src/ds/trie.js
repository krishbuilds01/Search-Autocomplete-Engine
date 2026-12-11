// Compact autocomplete index.
//
// The first version was an object-per-node trie: at 1M terms that cost
// ~1 GB of heap. This version keeps the same API but stores terms in a
// sorted array of searchable forms (full string + each later word, so
// "athletic" finds "grey athletic shorts"). Prefix search is a binary
// search for the matching range plus a bounded top-K selection, and
// the top 50 for a prefix are cached until the next change. Fuzzy
// search scans only same-length-bucket candidates with a banded
// edit-distance that bails out as soon as distance 2 is impossible.
class Trie {
  constructor() {
    this.lookup = new Map(); // id -> string
    this.weights = new Map(); // id -> popularity weight
    this.keys = []; // sorted searchable forms
    this.ids = []; // parallel to keys
    this.dirty = false;
    this.prefixCache = new Map(); // prefix -> { top, complete }
    this.fuzzyCache = new Map(); // query -> results
    this.byLength = null; // length -> [entry indexes], for fuzzy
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
    this.byLength = null;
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

  _rebuild() {
    if (!this.dirty) return;
    const entries = [];
    for (const [id, value] of this.lookup) {
      for (const partial of this._partials(value)) entries.push([partial, id]);
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
    this.keys = entries.map(e => e[0]);
    this.ids = entries.map(e => e[1]);
    this.dirty = false;
    // Vocabulary for fuzzy search (unique words, best term per word),
    // built here so the first typo query does not pay for it.

    const vocab = new Map(); // word -> id with highest weight
    for (const [id, value] of this.lookup) {
      for (const word of this.normalize(value, true).split(' ')) {
        if (!word) continue;
        const current = vocab.get(word);
        if (current === undefined ||
            (this.weights.get(id) || 0) > (this.weights.get(current) || 0)) {
          vocab.set(word, id);
        }
      }
    }
    this.vocabWords = [...vocab.keys()];
    this.vocabIds = [...vocab.values()];
    this.byLength = new Map();
    for (let i = 0; i < this.vocabWords.length; i++) {
      const len = this.vocabWords[i].length;
      if (!this.byLength.has(len)) this.byLength.set(len, []);
      this.byLength.get(len).push(i);
    }

  }

  // [start, end) indexes of keys starting with prefix, via binary search.
  _range(prefix) {
    this._rebuild();
    const keys = this.keys;
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] < prefix) lo = mid + 1; else hi = mid;
    }
    const start = lo;
    hi = keys.length;
    const upper = prefix + '\uffff';
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] < upper) lo = mid + 1; else hi = mid;
    }
    return [start, lo];
  }

  find(value) {
    const [start, end] = this._range(this.normalize(value, false));
    const found = new Set();
    for (let i = start; i < end; i++) found.add(this.ids[i]);
    return [...found];
  }

  findRanked(value, limit = 20) {
    const prefix = this.normalize(value, false);
    if (!prefix) return [];
    const cached = this.prefixCache.get(prefix);
    if (cached && (cached.complete || cached.top.length >= limit)) {
      return cached.top.slice(0, limit);
    }
    const [start, end] = this._range(prefix);
    const cacheSize = Math.max(limit, 50);
    const top = [];
    const seen = new Set();
    let matchCount = 0;
    for (let i = start; i < end; i++) {
      const id = this.ids[i];
      if (seen.has(id)) continue;
      seen.add(id);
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
    const result = { top: top.map(e => e.text), complete: matchCount <= cacheSize };
    if (this.prefixCache.size > 5000) this.prefixCache.clear();
    this.prefixCache.set(prefix, result);
    return result.top.slice(0, limit);
  }

  // Banded edit distance with early exit: returns >maxDist as soon as
  // a whole DP row exceeds it.
  _distance(a, b, maxDist) {
    if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      let rowMin = i;
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
        if (row[j] < rowMin) rowMin = row[j];
      }
      if (rowMin > maxDist) return maxDist + 1;
      prev = row;
    }
    return prev[b.length];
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
    for (let len = query.length - maxDist; len <= query.length + maxDist; len++) {
      for (const i of this.byLength.get(len) || []) {
        const d = this._distance(query, this.vocabWords[i], maxDist);
        if (d <= maxDist) {
          const id = this.vocabIds[i];
          if (!best.has(id) || best.get(id) > d) best.set(id, d);
        }
      }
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
