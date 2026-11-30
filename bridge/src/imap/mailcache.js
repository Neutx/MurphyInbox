// Shared, per (mailbox, folder) snapshots of what's in each folder, with IMAP UIDs attached.
// Every IMAP session on a folder reads the same snapshot, so a folder is listed from the Worker at
// most once per change to its mailbox, however many devices have it open: a snapshot is reused
// until the mailbox's state counter (polled for all mailboxes at once, see poller.js) moves past
// the state it was listed at.
//
// Listing a folder reads about two D1 rows per message in it, so a big folder is listed again at
// most every 50 ms per message (an Inbox of 500: 25 s; an Archive of 20,000: 15 minutes) unless
// this bridge itself just changed it. That keeps one busy 20,000-message folder under ~3M of
// D1's 5M free daily row reads even if it changes all day.
import { EventEmitter } from 'node:events';

const MS_PER_MESSAGE = 50;
const MAX_STALE_MS = 15 * 60_000;

export const FOLDERS = ['INBOX', 'Sent', 'Drafts', 'Archive', 'Spam', 'Trash'];

// Drafts change in place when edited in the web app; IMAP messages never do, so an edited draft
// counts as a new message (and gets a new UID).
function keyOf(row) {
  return row[5] ? `${row[0]}:${row[4]}` : String(row[0]);
}

export class MailCache extends EventEmitter {
  constructor({ api, store }) {
    super();
    this.setMaxListeners(0);
    this.api = api;
    this.store = store;
    this.known = new Map(); // mailboxId -> newest state seen (poll or action responses)
    this.snaps = new Map(); // "mailbox/folder" -> snapshot
    this.uidMaps = new Map(); // "mailbox/folder" -> Map(key -> uid), loaded once from the store
    this.inflight = new Map();
    this.listings = 0;
  }

  // New state counters from the poller or from an action's response.
  setStates(states) {
    for (const [id, state] of Object.entries(states)) {
      const m = Number(id);
      const prev = this.known.get(m);
      if (prev === undefined || state > prev) {
        this.known.set(m, state);
        if (prev !== undefined) this.emit('change', m);
      }
    }
  }

  peek(mailboxId, folder) {
    return this.snaps.get(`${mailboxId}/${folder}`) ?? null;
  }

  // The folder's snapshot, listed again only if the mailbox changed since (and the folder's
  // minimum interval passed). maxAgeMs lets STATUS accept a snapshot a little behind; force is
  // for right after this bridge changed the folder.
  async get(session, mailboxId, folder, { force = false, maxAgeMs = 0 } = {}) {
    const key = `${mailboxId}/${folder}`;
    const snap = this.snaps.get(key);
    if (snap && !force) {
      snap.usedAt = Date.now();
      const known = this.known.get(mailboxId);
      if (known === undefined || known <= snap.state) return snap;
      const minAge = Math.max(maxAgeMs, Math.min(snap.entries.size * MS_PER_MESSAGE, MAX_STALE_MS));
      if (Date.now() - snap.listedAt < minAge) return snap;
    }
    let p = this.inflight.get(key);
    if (p && force) {
      // A listing already running may have started before the change the caller just made.
      const chained = p
        .catch(() => undefined)
        .then(() => this.refresh(session, mailboxId, folder))
        .finally(() => {
          if (this.inflight.get(key) === chained) this.inflight.delete(key);
        });
      this.inflight.set(key, chained);
      return chained;
    }
    if (!p) {
      p = this.refresh(session, mailboxId, folder).finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });
      this.inflight.set(key, p);
    }
    return p;
  }

  // How long until a snapshot behind the mailbox's state may be listed again (0 if up to date).
  retryIn(snap) {
    const known = this.known.get(snap.mailboxId);
    if (known === undefined || known <= snap.state) return 0;
    return Math.max(1, snap.listedAt + Math.min(snap.entries.size * MS_PER_MESSAGE, MAX_STALE_MS) - Date.now());
  }

  async refresh(session, mailboxId, folder) {
    const key = `${mailboxId}/${folder}`;
    const { state, rows } = await this.api.listFolder(session, mailboxId, folder);
    this.listings++;
    const info = this.store.folder(mailboxId, folder);
    let map = this.uidMaps.get(key);
    if (!map) {
      map = this.store.uids(mailboxId, folder);
      this.uidMaps.set(key, map);
    }
    const present = new Map(rows.map((r) => [keyOf(r), r]));
    const removed = [...map.keys()].filter((k) => !present.has(k));
    // New arrivals get UIDs in date order, so a first listing numbers the folder chronologically.
    const added = [...present.entries()]
      .filter(([k]) => !map.has(k))
      .sort((a, b) => a[1][4] - b[1][4] || a[1][0] - b[1][0])
      .map(([k]) => k);
    const uidnext = added.length || removed.length ? this.store.apply(mailboxId, folder, added, removed, map) : info.uidnext;

    const entries = new Map();
    for (const [k, r] of present) {
      const uid = map.get(k);
      const exact = !!r[6];
      entries.set(uid, {
        uid,
        key: k,
        id: r[0],
        seen: !!r[1],
        flagged: !!r[2],
        draft: !!r[5],
        // A rebuilt message's real size is learned from its first fetch.
        size: exact ? r[3] : (this.store.size(k) ?? r[3]),
        exact: exact || this.store.size(k) !== null,
        date: r[4],
      });
    }
    const snap = {
      mailboxId,
      folder,
      state,
      uidvalidity: info.uidvalidity,
      uidnext,
      entries,
      uids: [...entries.keys()].sort((a, b) => a - b),
      listedAt: Date.now(),
      usedAt: Date.now(),
    };
    this.snaps.set(key, snap);
    const prev = this.known.get(mailboxId);
    if (prev === undefined || state > prev) this.known.set(mailboxId, state);
    return snap;
  }

  // Our own \Seen change, applied without listing again when nothing else changed in between
  // (the action bumped the state by exactly one).
  applySeen(mailboxId, folder, changes, newState) {
    const snap = this.peek(mailboxId, folder);
    if (!snap) return;
    for (const [uid, seen] of changes) {
      const e = snap.entries.get(uid);
      if (e) e.seen = seen;
    }
    if (newState === snap.state + 1) snap.state = newState;
  }

  // The real size of a rebuilt message, once fetched.
  learnSize(key, size) {
    this.store.setSize(key, size);
    for (const snap of this.snaps.values()) {
      for (const e of snap.entries.values()) {
        if (e.key === key) {
          e.size = size;
          e.exact = true;
        }
      }
    }
  }

  // Drops snapshots nobody used for a while; UID maps stay (they're small and avoid re-reading).
  sweep(idleMs) {
    const now = Date.now();
    for (const [key, snap] of this.snaps) if (now - snap.usedAt > idleMs) this.snaps.delete(key);
  }
}
