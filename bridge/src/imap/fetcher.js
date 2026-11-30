// Message bytes for FETCH, through a byte-bounded LRU cache, fetched from the Worker in batches
// (many messages per request). When only headers are needed (ENVELOPE, header fields: what mail
// apps ask for when they first sync a folder), the Worker sends just the first 64 KB of each.
import { hasCompleteHeader, structure } from '../mime.js';

const BATCH_COUNT = 50;
// What the Worker serves from D1 per request without running over the free CPU limit; it skips
// what doesn't fit, and those go in the next request.
const BATCH_BYTES = 700 * 1024;
const HEADER_PREFIX = 64 * 1024;

class Lru {
  constructor(maxBytes) {
    this.max = maxBytes;
    this.bytes = 0;
    this.map = new Map();
  }

  get(key) {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key, v) {
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.buf.length;
      this.map.delete(key);
    }
    if (v.buf.length > this.max / 4) return; // one huge message mustn't flush everything else
    this.map.set(key, v);
    this.bytes += v.buf.length;
    for (const [k, item] of this.map) {
      if (this.bytes <= this.max) break;
      this.map.delete(k);
      this.bytes -= item.buf.length;
    }
  }
}

export class Fetcher {
  constructor({ api, cache, maxBytes }) {
    this.api = api;
    this.cache = cache; // MailCache, told the real size of rebuilt messages
    this.lru = new Lru(maxBytes);
  }

  // entries: snapshot entries ({ id, key, size, exact }). Returns Map(key -> { buf, full, parsed() }).
  // Missing messages (deleted meanwhile) are absent from the result.
  async load(session, entries, mode) {
    const out = new Map();
    const need = [];
    for (const e of entries) {
      const hit = this.lru.get(e.key);
      if (hit && (hit.full || mode === 'headers')) out.set(e.key, hit);
      else need.push(e);
    }
    let pending = need;
    let headersOnly = mode === 'headers';
    const tooLong = []; // header blocks bigger than the prefix: fetched whole at the end
    for (let round = 0; round < 10_000; round++) {
      if (!pending.length) {
        if (!headersOnly || !tooLong.length) break;
        pending = tooLong.splice(0);
        headersOnly = false;
      }
      const batch = [];
      let bytes = 0;
      for (const e of pending) {
        const cost = headersOnly ? Math.min(e.size || HEADER_PREFIX, HEADER_PREFIX) : e.size;
        if (batch.length && (batch.length >= BATCH_COUNT || bytes + cost > BATCH_BYTES)) break;
        batch.push(e);
        bytes += cost;
      }
      const res = await this.api.rawBatch(session, batch.map((e) => e.id), headersOnly);
      const byId = new Map(batch.map((e) => [e.id, e]));
      const done = new Set(res.missing);
      for (const item of res.items) {
        const e = byId.get(item.id);
        if (!e) continue;
        done.add(item.id);
        if (item.partial && !hasCompleteHeader(item.bytes)) {
          tooLong.push(e);
          continue;
        }
        const value = this.entry(item.bytes, !item.partial);
        this.lru.set(e.key, value);
        out.set(e.key, value);
        if (!item.partial && !e.exact) this.cache.learnSize(e.key, item.bytes.length);
      }
      const before = pending.length;
      pending = pending.filter((e) => !done.has(e.id));
      // The Worker skips what doesn't fit in one request; if it made no progress at all, give up
      // on this batch rather than loop.
      if (pending.length === before) pending = pending.filter((e) => !batch.includes(e));
    }
    return out;
  }

  entry(buf, full) {
    let parsed = null;
    return {
      buf,
      full,
      parsed() {
        parsed ??= structure(buf);
        return parsed;
      },
    };
  }
}
