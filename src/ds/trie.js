class TrieNode {
  constructor() {
    this.children = {};
    // Ids of terms ending exactly at this node. Ids used to be stored at
    // every node on the path, which cost hundreds of MB at 100k terms;
    // terminal-only storage plus the cached top-K below keeps prefix
    // search fast without that memory.
    this.end = null;
    this.topCache = null; // cached ranked top-K for this prefix
    this.topComplete = false;
  }
}

class Trie {
  constructor() {
    this.root = new TrieNode();
    this.lookup = new Map(); // id -> string
    this.weights = new Map(); // id -> popularity weight
    this.fuzzyCache = new Map(); // query -> results, cleared on any change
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

  // The searchable forms of a value: the full string with spaces removed,
  // plus each later word on its own, so "athletic" finds
  // "grey athletic shorts". Shorter forms already covered by a longer
  // one are skipped.
  _partials(value) {
    const parts = this.normalize(value, true).split(' ');
    const partials = [];
    for (let i = 0; i < parts.length; i++) {
      const partial = parts.slice(i).join('');
      if (!partials.some(p => p.startsWith(partial))) partials.push(partial);
    }
    return partials;
  }

  // Clear cached top-K only on the paths this value touches, instead of
  // invalidating every node's cache on every change.
  _invalidate(value) {
    for (const partial of this._partials(value)) {
      let node = this.root;
      for (const ch of partial) {
        node = node.children[ch];
        if (!node) break;
        node.topCache = null;
      }
    }
    this.fuzzyCache.clear();
  }

  insert(id, value, weight = 0) {
    if (this.lookup.has(id)) this.remove(id);
    this.lookup.set(id, value);
    this.weights.set(id, weight);
    for (const partial of this._partials(value)) {
      let node = this.root;
      for (const ch of partial) {
        if (!node.children[ch]) node.children[ch] = new TrieNode();
        node = node.children[ch];
      }
      if (!node.end) node.end = [];
      node.end.push(id);
    }
    this._invalidate(value);
  }

  setWeight(id, weight) {
    if (this.lookup.has(id) && this.weights.get(id) !== weight) {
      this.weights.set(id, weight);
      this._invalidate(this.lookup.get(id));
    }
  }

  incrementWeight(id) {
    if (this.lookup.has(id)) {
      this.weights.set(id, (this.weights.get(id) || 0) + 1);
      this._invalidate(this.lookup.get(id));
    }
  }

  getWeight(id) {
    return this.weights.get(id) || 0;
  }

  remove(id) {
    const value = this.lookup.get(id);
    if (value === undefined) return;
    for (const partial of this._partials(value)) {
      this._removePartial(this.root, partial, 0, id);
    }
    this.lookup.delete(id);
    this.weights.delete(id);
    this._invalidate(value);
  }

  // Remove the id at the end of this path, then prune nodes that no
  // longer lead to any term, so the trie does not only grow.
  _removePartial(node, partial, depth, id) {
    if (depth === partial.length) {
      if (node.end) {
        const ix = node.end.indexOf(id);
        if (ix >= 0) node.end.splice(ix, 1);
        if (node.end.length === 0) node.end = null;
      }
      return;
    }
    const child = node.children[partial[depth]];
    if (!child) return;
    this._removePartial(child, partial, depth + 1, id);
    if (!child.end && Object.keys(child.children).length === 0) {
      delete node.children[partial[depth]];
    }
  }

  _findNode(value) {
    let node = this.root;
    const buffer = this.normalize(value, false);
    for (const ch of buffer) {
      node = node.children[ch];
      if (!node) return null;
    }
    return node;
  }

  _collectIds(node) {
    const ids = new Set();
    const stack = [node];
    while (stack.length) {
      const current = stack.pop();
      if (current.end) for (const id of current.end) ids.add(id);
      for (const ch in current.children) stack.push(current.children[ch]);
    }
    return ids;
  }

  find(value) {
    const node = this._findNode(value);
    return node ? Array.from(this._collectIds(node)) : [];
  }

  // Ranked top-K for a prefix. The first call for a prefix collects its
  // matches once and caches the top 50 on the node; later calls are a
  // slice until a change touches this prefix's path.
  findRanked(value, limit = 20) {
    const node = this._findNode(value);
    if (!node) return [];

    if (node.topCache && (node.topComplete || node.topCache.length >= limit)) {
      return node.topCache.slice(0, limit);
    }

    // Bounded selection: keep only the best cacheSize matches instead of
    // sorting every match under the prefix (hundreds of thousands for a
    // one-letter prefix at 1M terms).
    const cacheSize = Math.max(limit, 50);
    const top = [];
    let matchCount = 0;
    for (const id of this._collectIds(node)) {
      const text = this.lookup.get(id);
      if (!text) continue;
      matchCount += 1;
      const weight = this.weights.get(id) || 0;
      const last = top[top.length - 1];
      if (top.length >= cacheSize &&
          (weight < last.weight || (weight === last.weight && text >= last.text))) {
        continue;
      }
      let i = top.length;
      while (i > 0 && (top[i - 1].weight < weight ||
             (top[i - 1].weight === weight && top[i - 1].text > text))) i -= 1;
      top.splice(i, 0, { text, weight });
      if (top.length > cacheSize) top.pop();
    }
    node.topCache = top.map(entry => entry.text);
    node.topComplete = matchCount <= cacheSize;
    return node.topCache.slice(0, limit);
  }

  // Typo-tolerant search as a Levenshtein automaton walked over the
  // trie: each node carries one DP row, and a branch is pruned as soon
  // as every cell in its row exceeds the max distance. That visits only
  // plausible branches instead of scanning every word. Repeated typos
  // are served from a small cache.
  findFuzzy(value, limit = 20) {
    const query = this.normalize(value, false);
    if (query.length < 3) return [];

    const cacheKey = `${query}:${limit}`;
    const cached = this.fuzzyCache.get(cacheKey);
    if (cached) return cached.slice();

    const maxDist = 2;
    const matches = new Map(); // id -> best distance
    const initialRow = Array.from({ length: query.length + 1 }, (_, i) => i);

    const visit = (node, ch, prevRow) => {
      const row = [prevRow[0] + 1];
      let rowMin = row[0];
      for (let i = 1; i <= query.length; i++) {
        const cost = query[i - 1] === ch ? 0 : 1;
        row[i] = Math.min(prevRow[i] + 1, row[i - 1] + 1, prevRow[i - 1] + cost);
        if (row[i] < rowMin) rowMin = row[i];
      }
      if (node.end && row[query.length] <= maxDist) {
        for (const id of node.end) {
          if (!matches.has(id) || matches.get(id) > row[query.length]) {
            matches.set(id, row[query.length]);
          }
        }
      }
      if (rowMin > maxDist) return;
      for (const k in node.children) visit(node.children[k], k, row);
    };
    for (const k in this.root.children) visit(this.root.children[k], k, initialRow);

    const scored = [...matches.entries()]
      .map(([id, distance]) => ({ text: this.lookup.get(id), distance, weight: this.weights.get(id) || 0 }))
      .filter(entry => entry.text);
    scored.sort((a, b) => (a.distance - b.distance) || (b.weight - a.weight) || (a.text < b.text ? -1 : 1));
    const results = scored.slice(0, limit).map(entry => entry.text);
    if (this.fuzzyCache.size > 500) this.fuzzyCache.clear();
    this.fuzzyCache.set(cacheKey, results);
    return results.slice();
  }
}

module.exports = new Trie(); // Singleton instance
module.exports.Trie = Trie; // Class, for building a fresh trie (refresh/tests)
