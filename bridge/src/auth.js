// Sign-in for IMAP and SMTP, checked by the Worker (which also rate-limits by IP and account).
// Mail apps open several connections and reconnect often, so a successful sign-in is remembered
// for a few minutes, keyed by an HMAC of username and password under a per-process secret, and the
// Worker isn't asked again for each connection. Revoking an app password still takes effect at
// once: every later Worker call re-checks the credential.
// Failed attempts slow down further answers to the same IP, and block it for a while after many.
import { createHmac, randomBytes } from 'node:crypto';
import { WorkerError } from './api.js';
import { log } from './log.js';

const CACHE_MS = 5 * 60_000;
// The account password stops working for mail apps when two-factor is turned on; remember it only
// long enough to cover an app opening several connections at once.
const ACCOUNT_PASSWORD_CACHE_MS = 60_000;
const CACHE_MAX = 2000;
const WINDOW_MS = 15 * 60_000;
const BLOCK_AFTER = 15;

export class AuthError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class AuthService {
  constructor(api) {
    this.api = api;
    this.secret = randomBytes(32);
    this.cache = new Map();
    this.failures = new Map(); // ip -> { count, since }
  }

  key(username, password) {
    return createHmac('sha256', this.secret).update(`${username.toLowerCase()}\0${password}`).digest('base64');
  }

  failureCount(ip) {
    const f = this.failures.get(ip);
    if (!f || Date.now() - f.since > WINDOW_MS) return 0;
    return f.count;
  }

  // How long to wait before answering a failed attempt: 1 s, 2 s, 4 s... up to 15 s.
  delayFor(ip) {
    const n = this.failureCount(ip);
    return n ? Math.min(1000 * 2 ** (n - 1), 15_000) : 0;
  }

  recordFailure(ip) {
    const f = this.failures.get(ip);
    if (!f || Date.now() - f.since > WINDOW_MS) this.failures.set(ip, { count: 1, since: Date.now() });
    else f.count++;
  }

  // Resolves to the Worker's login result ({ user, credential, mailboxes }); rejects with AuthError.
  async login(username, password, ip, protocol) {
    if (this.failureCount(ip) >= BLOCK_AFTER) throw new AuthError('rate_limited', 'Too many failed sign-ins. Try again in a few minutes.');
    const key = this.key(username, password);
    const hit = this.cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.result;
    let result;
    try {
      result = await this.api.login(username, password, ip, protocol);
    } catch (e) {
      if (e instanceof WorkerError) {
        if (e.code === 'invalid_login' || e.code === 'app_password_required' || e.code === 'disabled') this.recordFailure(ip);
        log.warn(`${protocol}.login_failed`, { user: username, ip, code: e.code });
        if (e.code === 'rate_limited') throw new AuthError('rate_limited', 'Too many failed sign-ins. Try again in a few minutes.');
        if (e.temporary) throw new AuthError('unavailable', 'MurphyInbox is not reachable right now. Try again shortly.');
        throw new AuthError(e.code, e.message);
      }
      throw e;
    }
    this.failures.delete(ip);
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { result, expires: Date.now() + (result.credential ? CACHE_MS : ACCOUNT_PASSWORD_CACHE_MS) });
    log.info(`${protocol}.login`, { user: username, ip, userId: result.user.id });
    return result;
  }

  // Called when the Worker says a session ended, so the next sign-in is checked again.
  forget(userId) {
    for (const [k, v] of this.cache) if (v.result.user.id === userId) this.cache.delete(k);
  }

  sweep() {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
    for (const [ip, f] of this.failures) if (now - f.since > WINDOW_MS) this.failures.delete(ip);
  }
}
