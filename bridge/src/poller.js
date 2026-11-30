// One state poll for every mailbox that has a signed-in IMAP client, whoever it belongs to:
// GET /api/bridge/state?mailboxes=... every POLL_SECONDS. That single request (about 3,500 a day
// at 25 s) is what keeps IDLE clients up to date; folders are listed again only for mailboxes
// whose counter moved. Nothing is polled while no client is connected.
// The same request re-checks every open session (user, credential, mailbox), so sessions the
// Worker no longer accepts are ended even when the bridge could answer them from its caches.
import { log, errorText } from './log.js';

export class StatePoller {
  constructor({ api, cache, intervalMs }) {
    this.api = api;
    this.cache = cache;
    this.intervalMs = intervalMs;
    this.refs = new Map(); // mailboxId -> connected sessions
    this.sessions = new Map(); // "user:credential:mailbox" -> connected sessions
    this.timer = null;
    this.failures = 0;
    this.polls = 0;
    this.stopped = false;
  }

  watch(mailboxId, sessionKey) {
    const n = this.refs.get(mailboxId) ?? 0;
    this.refs.set(mailboxId, n + 1);
    this.sessions.set(sessionKey, (this.sessions.get(sessionKey) ?? 0) + 1);
    // A mailbox seen for the first time is polled soon (batched with others signing in now).
    if (!n && !this.cache.known.has(mailboxId)) this.schedule(200);
  }

  unwatch(mailboxId, sessionKey) {
    const n = (this.refs.get(mailboxId) ?? 1) - 1;
    if (n > 0) this.refs.set(mailboxId, n);
    else this.refs.delete(mailboxId);
    const m = (this.sessions.get(sessionKey) ?? 1) - 1;
    if (m > 0) this.sessions.set(sessionKey, m);
    else this.sessions.delete(sessionKey);
  }

  start() {
    this.schedule(this.intervalMs);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  schedule(ms) {
    if (this.stopped) return;
    const due = Date.now() + ms;
    if (this.timer && this.due <= due) return;
    clearTimeout(this.timer);
    this.due = due;
    this.timer = setTimeout(() => this.tick(), ms);
    this.timer.unref?.();
  }

  async tick() {
    this.timer = null;
    const ids = [...this.refs.keys()];
    if (ids.length) {
      try {
        // 200 of each per request keeps the URL well under Cloudflare's 16 KB limit; one request
        // covers everything on a small server.
        const sessions = [...this.sessions.keys()];
        for (let i = 0; i < Math.max(ids.length, sessions.length); i += 200) {
          const { states, ended } = await this.api.states(ids.slice(i, i + 200), sessions.slice(i, i + 200));
          this.cache.setStates(states);
          for (const key of ended ?? []) this.cache.emit('ended', key);
        }
        this.polls++;
        this.failures = 0;
      } catch (e) {
        this.failures++;
        log.warn('poll.failed', { error: errorText(e), failures: this.failures });
      }
    }
    // Back off while the Worker is unreachable, up to 5 minutes.
    this.schedule(this.failures ? Math.min(this.intervalMs * 2 ** this.failures, 300_000) : this.intervalMs);
  }
}
