// HTTPS client for the Worker's /api/bridge routes (src/worker/routes/bridge.ts). Every call costs
// one Worker request out of the free plan's 100,000 a day, so callers batch and cache; this
// module only adds timeouts and one retry for reads.
import { log } from './log.js';

export class WorkerError extends Error {
  constructor(status, code, message, retryAfter = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }

  // The Worker ended this sign-in (user disabled, app password revoked, two-factor turned on).
  get sessionEnded() {
    return this.status === 401 && this.code === 'session_ended';
  }

  // Worth trying again later: network trouble, Worker errors and rate limits.
  get temporary() {
    return this.status === 0 || this.status >= 500 || this.status === 429;
  }
}

export class WorkerClient {
  constructor({ url, token, timeoutMs = 30_000 }) {
    this.base = `${url}/api/bridge`;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.requests = 0; // for the stats line in the log
  }

  async request(method, path, { session, json, body, query, timeoutMs, retry = method === 'GET', bytes = false } = {}) {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      for (const item of Array.isArray(v) ? v : [v]) if (item !== undefined && item !== null) url.searchParams.append(k, String(item));
    }
    const headers = { Authorization: `Bearer ${this.token}` };
    if (session) {
      headers['X-Bridge-User'] = String(session.userId);
      headers['X-Bridge-Credential'] = String(session.credential);
      if (session.passwordVersion) headers['X-Bridge-Password-Version'] = session.passwordVersion;
      if (session.passwordVersion) headers['X-Bridge-Password-Version'] = session.passwordVersion;
    }
    let payload = body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(json);
    } else if (body) headers['Content-Type'] = 'message/rfc822';

    for (let attempt = 0; ; attempt++) {
      this.requests++;
      let res;
      try {
        res = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs) });
      } catch (e) {
        if (retry && attempt === 0) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        throw new WorkerError(0, 'network', `Could not reach MurphyInbox: ${e instanceof Error ? e.message : e}`);
      }
      if (res.ok) return bytes ? new Uint8Array(await res.arrayBuffer()) : res.json();
      if (retry && attempt === 0 && res.status >= 500) {
        await res.arrayBuffer().catch(() => undefined);
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      const text = await res.text().catch(() => '');
      let err = {};
      try {
        err = JSON.parse(text).error ?? {};
      } catch {
        // not JSON
      }
      const retryAfter = Number(res.headers.get('retry-after')) || null;
      if (res.status >= 500) log.warn('worker.error', { method, path: path.replace(/\d{6,}/g, ':id'), status: res.status, code: err.code });
      throw new WorkerError(res.status, err.code ?? 'error', err.message ?? `MurphyInbox answered ${res.status}`, retryAfter);
    }
  }

  login(username, password, clientIp, protocol) {
    return this.request('POST', '/login', { json: { username, password, clientIp, protocol } });
  }

  // State counters of these mailboxes, and which of these sessions ("user:credential:mailbox")
  // the Worker no longer accepts.
  states(mailboxIds, sessions = []) {
    return this.request('GET', '/state', { query: { mailboxes: mailboxIds.join(','), sessions: sessions.length ? sessions.join(',') : undefined } });
  }

  listFolder(session, mailboxId, folder) {
    return this.request('GET', `/mailboxes/${mailboxId}/folders/${folder}`, { session, timeoutMs: 60_000 });
  }

  async search(session, mailboxId, field, q) {
    const { ids } = await this.request('GET', `/mailboxes/${mailboxId}/search`, { session, query: { field, q } });
    return ids;
  }

  // Raw messages, several per request. Returns { items: [{ id, bytes, size, partial }], missing, skipped }.
  async rawBatch(session, ids, headersOnly) {
    const buf = await this.request('POST', '/messages/raw', { session, json: { ids, headersOnly }, retry: true, bytes: true, timeoutMs: 120_000 });
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const len = view.getUint32(0);
    const index = JSON.parse(Buffer.from(buf.subarray(4, 4 + len)).toString('utf8'));
    let offset = 4 + len;
    const items = index.items.map((i) => {
      const bytes = Buffer.from(buf.buffer, buf.byteOffset + offset, i.length);
      offset += i.length;
      return { id: i.id, bytes, size: i.size, partial: i.partial };
    });
    return { items, missing: index.missing ?? [], skipped: index.skipped ?? [] };
  }

  flags(session, ids, change) {
    return this.request('POST', '/messages/flags', { session, json: { ids, ...change } });
  }

  // from: the folder the client sees them in; the Worker skips messages that already left it.
  move(session, ids, folder, from) {
    return this.request('POST', '/messages/move', { session, json: { ids, folder, from } });
  }

  deleteMessages(session, ids) {
    return this.request('POST', '/messages/delete', { session, json: { ids } });
  }

  send(session, mailboxId, from, to, raw) {
    return this.request('POST', '/send', { session, query: { mailbox: mailboxId, from, to }, body: raw, timeoutMs: 120_000 });
  }

  append(session, mailboxId, folder, raw, seen) {
    return this.request('POST', '/append', { session, query: { mailbox: mailboxId, folder, seen: seen ? 1 : 0 }, body: raw, timeoutMs: 120_000 });
  }
}
