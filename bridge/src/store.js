// The bridge's only persistent state: IMAP UIDs. MurphyInbox message ids are 50-bit time-sortable
// numbers, too large for IMAP's 32-bit UIDs, so each (mailbox, folder) gets its own counter: a
// message gets the next UID when it appears in the folder, and loses it when it leaves (coming
// back later means a new UID, as IMAP requires). UIDVALIDITY is fixed when a folder is first seen
// and only changes if this file is lost, which makes clients resync that folder from scratch.
// Also kept: the real size of messages that are rebuilt on every fetch, so RFC822.SIZE is right.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class UidStore {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'bridge.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS folders (
        mailbox_id INTEGER NOT NULL,
        folder TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        uidnext INTEGER NOT NULL,
        PRIMARY KEY (mailbox_id, folder)
      );
      CREATE TABLE IF NOT EXISTS uids (
        mailbox_id INTEGER NOT NULL,
        folder TEXT NOT NULL,
        key TEXT NOT NULL,          -- message id, plus ':<saved at>' for drafts (an edit is a new message)
        uid INTEGER NOT NULL,
        PRIMARY KEY (mailbox_id, folder, key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sizes (
        key TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        seen_at INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    this.q = {
      folder: this.db.prepare('SELECT uidvalidity, uidnext FROM folders WHERE mailbox_id = ? AND folder = ?'),
      maxValidity: this.db.prepare('SELECT MAX(uidvalidity) AS v FROM folders'),
      addFolder: this.db.prepare('INSERT INTO folders (mailbox_id, folder, uidvalidity, uidnext) VALUES (?, ?, ?, 1)'),
      setNext: this.db.prepare('UPDATE folders SET uidnext = ? WHERE mailbox_id = ? AND folder = ?'),
      uids: this.db.prepare('SELECT key, uid FROM uids WHERE mailbox_id = ? AND folder = ?'),
      addUid: this.db.prepare('INSERT OR REPLACE INTO uids (mailbox_id, folder, key, uid) VALUES (?, ?, ?, ?)'),
      delUid: this.db.prepare('DELETE FROM uids WHERE mailbox_id = ? AND folder = ? AND key = ?'),
      size: this.db.prepare('SELECT size FROM sizes WHERE key = ?'),
      setSize: this.db.prepare('INSERT OR REPLACE INTO sizes (key, size, seen_at) VALUES (?, ?, ?)'),
      pruneSizes: this.db.prepare('DELETE FROM sizes WHERE seen_at < ?'),
    };
  }

  folder(mailboxId, folder) {
    let row = this.q.folder.get(mailboxId, folder);
    if (!row) {
      // Seconds since 1970 fit 32 bits until 2106; strictly increasing so a recreated folder never
      // reuses a UIDVALIDITY a client may remember.
      const last = this.q.maxValidity.get()?.v ?? 0;
      const uidvalidity = Math.max(Math.floor(Date.now() / 1000), last + 1);
      this.q.addFolder.run(mailboxId, folder, uidvalidity);
      row = { uidvalidity, uidnext: 1 };
    }
    return { uidvalidity: Number(row.uidvalidity), uidnext: Number(row.uidnext) };
  }

  uids(mailboxId, folder) {
    const map = new Map();
    for (const r of this.q.uids.all(mailboxId, folder)) map.set(r.key, Number(r.uid));
    return map;
  }

  // Gives each added key the next UID (in the order given) and forgets removed keys, in one
  // transaction. Returns the new uidnext.
  apply(mailboxId, folder, added, removed, map) {
    let { uidnext } = this.folder(mailboxId, folder);
    const assigned = [];
    this.db.exec('BEGIN');
    try {
      for (const key of removed) this.q.delUid.run(mailboxId, folder, key);
      for (const key of added) {
        this.q.addUid.run(mailboxId, folder, key, uidnext);
        assigned.push([key, uidnext]);
        uidnext++;
      }
      this.q.setNext.run(uidnext, mailboxId, folder);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    // Only after the commit: a rolled-back UID must never be handed out from memory.
    for (const key of removed) map.delete(key);
    for (const [key, uid] of assigned) map.set(key, uid);
    return uidnext;
  }

  size(key) {
    const row = this.q.size.get(key);
    return row ? Number(row.size) : null;
  }

  setSize(key, size) {
    this.q.setSize.run(key, size, Date.now());
  }

  pruneSizes(olderThanMs) {
    this.q.pruneSizes.run(Date.now() - olderThanMs);
  }

  close() {
    this.db.close();
  }
}
