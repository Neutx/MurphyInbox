// One IMAP4rev1 connection (RFC 3501, plus LITERAL+, SASL-IR, ID, ENABLE, IDLE, NAMESPACE, UIDPLUS,
// MOVE, SPECIAL-USE, UNSELECT, CHILDREN).
//
// Account model: the address you sign in with is one account. Its folders are INBOX, Sent, Drafts,
// Archive, Spam and Trash; other mailboxes you're a member of are added in the mail app as their
// own accounts with the same password (see bridge/README.md for why).
//
// Each selected folder keeps the session's own view (UIDs in sequence order and the flags last
// told to the client) and compares it with the shared snapshot at the points where RFC 3501 allows
// untagged EXPUNGE: NOOP, CHECK, IDLE, and UID commands. \Deleted marks live only in the session.
// EXPUNGE in Trash or Spam deletes for good, in Drafts discards drafts, anywhere else moves to
// Trash (like Gmail), and messages move with their whole conversation.
import { WorkerError } from '../api.js';
import { AuthError } from '../auth.js';
import { errorText, log } from '../log.js';
import { FOLDERS } from './mailcache.js';
import { ParseError, astring, isAtom, parseSequenceSet, inRanges, tokenize } from './parser.js';
import { fetchData, flagList, parseFetchItems } from './fetch.js';
import { parseSearch, runSearch } from './search.js';
import { serialize, toBuffer } from './format.js';

const MAX_LINE = 64 * 1024;
const MAX_LITERAL = 64 * 1024;
const MAX_COMMAND = 256 * 1024;
const AUTOLOGOUT_MS = 31 * 60_000;
const IDLE_MAX_MS = 60 * 60_000;
const KEEPALIVE_MS = 2 * 60_000;
const STATUS_MAX_AGE_MS = 2 * 60_000;
const CHUNK = 50;

const SPECIAL_USE = { Sent: '\\Sent', Drafts: '\\Drafts', Archive: '\\Archive', Spam: '\\Junk', Trash: '\\Trash' };

export const CAPABILITIES = 'IMAP4rev1 LITERAL+ SASL-IR ID ENABLE IDLE NAMESPACE UIDPLUS MOVE SPECIAL-USE UNSELECT CHILDREN AUTH=PLAIN';

class CommandError extends Error {
  constructor(kind, text, code) {
    super(text);
    this.kind = kind; // 'NO' or 'BAD'
    this.code = code;
  }
}
const no = (text, code) => new CommandError('NO', text, code);
const bad = (text) => new CommandError('BAD', text);

function folderName(name) {
  if (name.toUpperCase() === 'INBOX') return 'INBOX';
  return FOLDERS.find((f) => f.toLowerCase() === name.toLowerCase()) ?? null;
}

// LIST patterns: * matches anything, % anything but the hierarchy delimiter.
function matches(pattern, name) {
  const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/%/g, '[^/]*')}$`, 'i');
  return re.test(name);
}

function uidSet(uids) {
  return uids.join(',');
}

export class ImapSession {
  constructor(socket, ctx) {
    this.socket = socket;
    this.ctx = ctx; // { config, auth, cache, fetcher, poller, api, secure, ip }
    this.state = 'nonauth';
    this.buf = Buffer.alloc(0);
    this.pieces = [];
    this.commandBytes = 0;
    this.literal = null;
    this.discarding = false;
    this.busy = false;
    this.lineWaiter = null;
    this.closed = false;
    this.sel = null;
    this.deleted = new Map(); // folder -> Set(uid): \Deleted marks, per session
    this.syncing = Promise.resolve();
    this.onChange = (mailboxId) => {
      if (!this.idling || !this.sel || mailboxId !== this.mailbox?.id) return;
      this.queueSync().catch((e) => {
        if (e instanceof WorkerError && e.sessionEnded) this.bye('Your sign-in has ended. Sign in again with a current password.');
      });
    };
    this.onEnded = (key) => {
      if (key !== this.sessionKey) return;
      this.ctx.auth.forget(this.login.user.id);
      this.bye('Your sign-in has ended. Sign in again with a current password.');
    };
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
    this.touch();
  }

  start() {
    this.write(`* OK [CAPABILITY ${CAPABILITIES}] ${this.ctx.config.serverName} MurphyInbox IMAP ready\r\n`);
  }

  touch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.bye('Autologout; idle for too long'), this.idling ? IDLE_MAX_MS : AUTOLOGOUT_MS);
    this.timer.unref?.();
  }

  write(data) {
    if (this.closed || this.socket.destroyed) return true;
    return this.socket.write(typeof data === 'string' ? Buffer.from(data, 'latin1') : data);
  }

  // Waits for the socket to drain, so a large FETCH doesn't pile up in memory.
  async writeChunks(chunks) {
    if (!this.write(toBuffer(chunks))) await new Promise((r) => this.socket.once('drain', r));
  }

  bye(text) {
    this.write(`* BYE ${text}\r\n`);
    this.socket.end();
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.keepalive);
    clearTimeout(this.retryTimer);
    this.ctx.cache.off('change', this.onChange);
    this.ctx.cache.off('ended', this.onEnded);
    if (this.mailbox) this.ctx.poller.unwatch(this.mailbox.id, this.sessionKey);
    this.lineWaiter?.(null);
    this.socket.destroy();
  }

  // Input ---------------------------------------------------------------------------------------

  onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.buf.length > this.ctx.config.maxMessageBytes + MAX_LINE * 2) {
      this.bye('Too much data');
      return;
    }
    this.pump();
  }

  readLine() {
    return new Promise((resolve) => {
      this.lineWaiter = resolve;
      this.pump();
    });
  }

  pump() {
    while (!this.closed && (!this.busy || this.lineWaiter)) {
      if (this.literal) {
        if (!this.buf.length) return;
        const take = Math.min(this.literal.remaining, this.buf.length);
        if (!this.literal.discard) this.literal.chunks.push(this.buf.subarray(0, take));
        this.buf = this.buf.subarray(take);
        this.literal.remaining -= take;
        if (this.literal.remaining === 0) {
          if (!this.literal.discard) this.pieces.push(Buffer.concat(this.literal.chunks));
          this.literal = null;
        }
        continue;
      }
      const nl = this.buf.indexOf(0x0a);
      if (nl === -1) {
        if (this.buf.length > MAX_LINE) this.bye('Line too long');
        return;
      }
      const line = this.buf.latin1Slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.subarray(nl + 1);
      this.touch();
      if (this.lineWaiter) {
        const w = this.lineWaiter;
        this.lineWaiter = null;
        w(line);
        continue;
      }
      this.commandBytes += line.length;
      const lit = /\{(\d+)(\+)?\}$/.exec(line);
      if (lit) {
        const size = Number(lit[1]);
        this.pieces.push(line.slice(0, lit.index));
        // Only signed-in sessions may send a message-sized literal (APPEND); anything else, and a
        // whole command, stays small, so nobody can fill memory by chaining literals.
        const isAppend = this.state !== 'nonauth' && /^\S+\s+APPEND\s/i.test(this.pieces[0]);
        const limit = isAppend ? this.ctx.config.maxMessageBytes : MAX_LITERAL;
        this.commandBytes += size;
        if (this.commandBytes > (isAppend ? this.ctx.config.maxMessageBytes + MAX_LINE : MAX_COMMAND)) {
          this.bye('Command too large');
          return;
        }
        if (size > limit) {
          const tag = this.pieces[0].split(' ')[0] || '*';
          this.pieces = [];
          this.write(`${tag} ${isAppend ? 'NO [TOOBIG] Messages can be at most 25 MB' : 'BAD Literal too large'}\r\n`);
          if (lit[2]) {
            // Non-synchronizing: the bytes are coming anyway, and so is the rest of the command.
            this.literal = { remaining: size, discard: true };
            this.discarding = true;
          }
          continue;
        }
        this.literal = { remaining: size, chunks: [] };
        if (!lit[2]) this.write('+ Ready for literal data\r\n');
        continue;
      }
      this.pieces.push(line);
      const pieces = this.pieces;
      this.pieces = [];
      this.commandBytes = 0;
      if (this.discarding) {
        this.discarding = false;
        continue;
      }
      if (!line && pieces.length === 1) continue; // stray empty line
      this.busy = true;
      this.run(pieces).finally(() => {
        this.busy = false;
        this.touch();
        this.pump();
      });
    }
  }

  // Dispatch ------------------------------------------------------------------------------------

  async run(pieces) {
    let tag = '*';
    try {
      const tokens = tokenize(pieces);
      if (tokens[0]?.t !== 'atom' || !/^[\x21-\x7e]+$/.test(tokens[0].v) || /[(){%*"\\+]/.test(tokens[0].v)) throw bad('Invalid tag');
      tag = tokens[0].v;
      if (tokens[1]?.t !== 'atom') throw bad('Missing command');
      let name = tokens[1].v.toUpperCase();
      let args = tokens.slice(2);
      let uid = false;
      if (name === 'UID') {
        if (args[0]?.t !== 'atom') throw bad('Missing UID command');
        uid = true;
        name = args[0].v.toUpperCase();
        args = args.slice(1);
        if (!['FETCH', 'STORE', 'SEARCH', 'COPY', 'MOVE', 'EXPUNGE'].includes(name)) throw bad(`UID ${name} is not a UID command`);
      }
      await this.dispatch(tag, name, args, uid);
    } catch (e) {
      this.fail(tag, e);
    }
  }

  fail(tag, e) {
    if (e instanceof CommandError) {
      this.write(`${tag} ${e.kind} ${e.code ? `[${e.code}] ` : ''}${e.message}\r\n`);
    } else if (e instanceof ParseError) {
      this.write(`${tag} ${e.code ? `NO [${e.code}]` : 'BAD'} ${e.message}\r\n`);
    } else if (e instanceof WorkerError) {
      if (e.sessionEnded) {
        this.ctx.auth.forget(this.login?.user.id);
        this.bye('Your sign-in has ended. Sign in again with a current password.');
        return;
      }
      if (e.temporary) this.write(`${tag} NO [UNAVAILABLE] MurphyInbox is not reachable right now. Try again shortly.\r\n`);
      else this.write(`${tag} NO ${e.code === 'too_large' ? '[TOOBIG] ' : e.code?.startsWith('cannot') ? '[CANNOT] ' : ''}${e.message.replace(/[\r\n]+/g, ' ')}\r\n`);
    } else {
      log.error('imap.command_failed', { error: errorText(e), user: this.login?.user.id });
      this.write(`${tag} NO [SERVERBUG] Something went wrong\r\n`);
    }
  }

  async dispatch(tag, name, args, uid) {
    const any = { CAPABILITY: this.capability, NOOP: this.noop, LOGOUT: this.logout, ID: this.id };
    const nonauth = { LOGIN: this.loginCmd, AUTHENTICATE: this.authenticate };
    const auth = {
      SELECT: this.select,
      EXAMINE: this.select,
      LIST: this.list,
      LSUB: this.list,
      STATUS: this.status,
      NAMESPACE: this.namespace,
      ENABLE: this.enable,
      IDLE: this.idle,
      APPEND: this.append,
      SUBSCRIBE: this.ok,
      UNSUBSCRIBE: this.ok,
      CREATE: this.fixedFolders,
      DELETE: this.fixedFolders,
      RENAME: this.fixedFolders,
    };
    const selected = {
      FETCH: this.fetch,
      STORE: this.store,
      SEARCH: this.search,
      COPY: this.copy,
      MOVE: this.copy,
      EXPUNGE: this.expunge,
      CLOSE: this.closeCmd,
      UNSELECT: this.unselect,
      CHECK: this.noop,
    };
    let handler = any[name];
    if (!handler && nonauth[name]) {
      if (this.state !== 'nonauth') throw bad('Already signed in');
      handler = nonauth[name];
    }
    if (!handler && auth[name]) {
      if (this.state === 'nonauth') throw bad('Sign in first');
      handler = auth[name];
    }
    if (!handler && selected[name]) {
      if (this.state !== 'selected') throw bad('Select a folder first');
      handler = selected[name];
    }
    if (!handler) throw bad(`Unknown command ${name.slice(0, 30)}`);
    await handler.call(this, tag, args, { name, uid });
  }

  ok(tag, _args, { name }) {
    this.write(`${tag} OK ${name} completed\r\n`);
  }

  // Any state -------------------------------------------------------------------------------------

  capability(tag) {
    this.write(`* CAPABILITY ${CAPABILITIES}\r\n${tag} OK CAPABILITY completed\r\n`);
  }

  async noop(tag, _args, { name }) {
    await this.queueSync();
    this.write(`${tag} OK ${name} completed\r\n`);
  }

  logout(tag) {
    this.write(`* BYE MurphyInbox signing off\r\n${tag} OK LOGOUT completed\r\n`);
    this.socket.end();
    this.close();
  }

  id(tag, args) {
    const fields = args[0]?.t === 'list' ? args[0].v : [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (/^name$/i.test(fields[i].v)) this.clientName = String(fields[i + 1].v ?? '').slice(0, 60);
    }
    this.write(`* ID ("name" "MurphyInbox" "vendor" "Murphy Labs")\r\n${tag} OK ID completed\r\n`);
  }

  // Authentication --------------------------------------------------------------------------------

  async signIn(tag, username, password) {
    const { auth } = this.ctx;
    try {
      this.login = await auth.login(username, password, this.ctx.ip, 'imap');
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      await new Promise((r) => setTimeout(r, auth.delayFor(this.ctx.ip)));
      if (e.code === 'app_password_required') {
        this.write(`* NO [ALERT] ${e.message}\r\n${tag} NO [AUTHENTICATIONFAILED] ${e.message}\r\n`);
      } else if (e.code === 'rate_limited' || e.code === 'unavailable') {
        this.write(`${tag} NO [UNAVAILABLE] ${e.message}\r\n`);
      } else if (e.code === 'disabled' || e.code === 'no_mailbox') {
        this.write(`${tag} NO [AUTHENTICATIONFAILED] ${e.message}\r\n`);
      } else {
        this.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid username or password\r\n`);
      }
      return;
    }
    // The IMAP account shows the mailbox the username names (the Worker lists it first).
    this.mailbox = this.login.mailboxes[0];
    this.api = { userId: this.login.user.id, credential: this.login.credential, passwordVersion: this.login.passwordVersion };
    this.username = username;
    this.state = 'auth';
    this.sessionKey = `${this.api.userId}:${this.api.credential}:${this.mailbox.id}${this.api.credential ? '' : `:${this.api.passwordVersion}`}`;
    this.ctx.poller.watch(this.mailbox.id, this.sessionKey);
    this.ctx.cache.on('change', this.onChange);
    this.ctx.cache.on('ended', this.onEnded);
    this.write(`${tag} OK [CAPABILITY ${CAPABILITIES}] Signed in to ${this.mailbox.address}\r\n`);
  }

  async loginCmd(tag, args) {
    if (args.length !== 2) throw bad('LOGIN needs a username and a password');
    await this.signIn(tag, astring(args[0]), astring(args[1]));
  }

  async authenticate(tag, args) {
    const mech = astring(args[0] ?? { t: 'atom', v: '' }).toUpperCase();
    if (mech !== 'PLAIN') throw no('Only AUTH=PLAIN is supported', 'CANNOT');
    let response = args[1] ? astring(args[1]) : null;
    if (response === null) {
      this.write('+ \r\n');
      response = await this.readLine();
      if (response === null) return;
    }
    if (response === '*') throw bad('Authentication cancelled');
    const parts = Buffer.from(response === '=' ? '' : response, 'base64').toString('utf8').split('\0');
    if (parts.length !== 3) throw bad('Invalid AUTHENTICATE PLAIN response');
    const [authz, user, pass] = parts;
    if (authz && authz.toLowerCase() !== user.toLowerCase()) throw no('Signing in as another user is not supported', 'AUTHORIZATIONFAILED');
    await this.signIn(tag, user, pass);
  }

  // Folders ---------------------------------------------------------------------------------------

  fixedFolders() {
    throw no('MurphyInbox has a fixed set of folders: INBOX, Sent, Drafts, Archive, Spam and Trash. Use labels in the web app instead.', 'CANNOT');
  }

  namespace(tag) {
    this.write(`* NAMESPACE (("" "/")) NIL NIL\r\n${tag} OK NAMESPACE completed\r\n`);
  }

  enable(tag) {
    // Nothing to enable: CONDSTORE, QRESYNC and UTF8=ACCEPT aren't offered.
    this.write(`* ENABLED\r\n${tag} OK ENABLE completed\r\n`);
  }

  list(tag, args, { name }) {
    let i = 0;
    let specialOnly = false;
    let subscribedAttr = false;
    if (args[0]?.t === 'list') {
      // LIST-EXTENDED selection options, accepted from clients that send them anyway.
      const opts = args[0].v.map((t) => String(t.v).toUpperCase());
      specialOnly = opts.includes('SPECIAL-USE');
      subscribedAttr = opts.includes('SUBSCRIBED');
      i = 1;
    }
    const reference = astring(args[i] ?? null);
    const patternTok = args[i + 1];
    if (!patternTok) throw bad('LIST needs a reference and a pattern');
    const patterns = patternTok.t === 'list' ? patternTok.v.map(astring) : [astring(patternTok)];
    const rest = args.slice(i + 2);
    if (isAtom(rest[0], 'RETURN') && rest[1]?.t === 'list' && rest[1].v.some((t) => String(t.v).toUpperCase() === 'SUBSCRIBED')) subscribedAttr = true;
    const out = [];
    if (patterns.length === 1 && patterns[0] === '') {
      out.push(`* ${name} (\\Noselect) "/" ""\r\n`);
    } else {
      for (const folder of FOLDERS) {
        if (!patterns.some((p) => matches(reference + p, folder))) continue;
        const special = SPECIAL_USE[folder];
        if (specialOnly && !special) continue;
        const attrs = ['\\HasNoChildren'];
        if (special) attrs.push(special);
        if (subscribedAttr || name === 'LSUB') attrs.push('\\Subscribed');
        out.push(`* ${name} (${(name === 'LSUB' ? attrs.filter((a) => a !== '\\Subscribed') : attrs).join(' ')}) "/" ${folder}\r\n`);
      }
    }
    this.write(`${out.join('')}${tag} OK ${name} completed\r\n`);
  }

  async status(tag, args) {
    const folder = folderName(astring(args[0]));
    if (!folder) throw no('No such folder', 'NONEXISTENT');
    if (args[1]?.t !== 'list') throw bad('STATUS needs a list of items');
    const snap = await this.ctx.cache.get(this.api, this.mailbox.id, folder, { maxAgeMs: STATUS_MAX_AGE_MS });
    const items = [];
    for (const t of args[1].v) {
      const item = String(t.v).toUpperCase();
      if (item === 'MESSAGES') items.push(`MESSAGES ${snap.entries.size}`);
      else if (item === 'RECENT') items.push('RECENT 0');
      else if (item === 'UIDNEXT') items.push(`UIDNEXT ${snap.uidnext}`);
      else if (item === 'UIDVALIDITY') items.push(`UIDVALIDITY ${snap.uidvalidity}`);
      else if (item === 'UNSEEN') items.push(`UNSEEN ${[...snap.entries.values()].filter((e) => !e.seen).length}`);
      else throw bad(`Unknown status item ${item.slice(0, 20)}`);
    }
    const quoted = [];
    serialize(folder, quoted);
    this.write(`* STATUS ${quoted.join('')} (${items.join(' ')})\r\n${tag} OK STATUS completed\r\n`);
  }

  async select(tag, args, { name }) {
    const folder = folderName(astring(args[0] ?? null));
    this.sel = null;
    this.state = 'auth';
    if (!folder) throw no('No such folder', 'NONEXISTENT');
    const snap = await this.ctx.cache.get(this.api, this.mailbox.id, folder);
    const readOnly = name === 'EXAMINE';
    this.sel = { folder, readOnly, uidvalidity: snap.uidvalidity, uids: [...snap.uids], infos: new Map() };
    for (const uid of snap.uids) this.sel.infos.set(uid, this.infoFrom(snap.entries.get(uid)));
    if (!this.deleted.has(folder)) this.deleted.set(folder, new Set());
    const marks = this.deleted.get(folder);
    for (const uid of marks) if (!snap.entries.has(uid)) marks.delete(uid);
    this.state = 'selected';
    const firstUnseen = this.sel.uids.findIndex((u) => !this.sel.infos.get(u).seen);
    this.write(
      [
        '* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n',
        `* OK [PERMANENTFLAGS (${readOnly ? '' : '\\Seen \\Flagged \\Deleted'})] Flags you can change\r\n`,
        `* ${this.sel.uids.length} EXISTS\r\n`,
        '* 0 RECENT\r\n',
        firstUnseen >= 0 ? `* OK [UNSEEN ${firstUnseen + 1}] First unseen\r\n` : '',
        `* OK [UIDVALIDITY ${snap.uidvalidity}] UIDs valid\r\n`,
        `* OK [UIDNEXT ${snap.uidnext}] Predicted next UID\r\n`,
        `${tag} OK [${readOnly ? 'READ-ONLY' : 'READ-WRITE'}] ${name} completed\r\n`,
      ].join(''),
    );
  }

  infoFrom(entry) {
    return { uid: entry.uid, entry, seen: entry.seen, flagged: entry.flagged, draft: entry.draft };
  }

  unselect(tag) {
    this.sel = null;
    this.state = 'auth';
    this.write(`${tag} OK UNSELECT completed\r\n`);
  }

  async closeCmd(tag) {
    if (!this.sel.readOnly) await this.expungeMarked(null, { silent: true });
    this.sel = null;
    this.state = 'auth';
    this.write(`${tag} OK CLOSE completed\r\n`);
  }

  // Sync ------------------------------------------------------------------------------------------

  queueSync(opts) {
    const run = this.syncing.then(() => this.sync(opts));
    this.syncing = run.catch(() => undefined);
    return run;
  }

  // Brings the client's view up to date: EXPUNGE for what left, EXISTS for what arrived, FETCH
  // FLAGS for what changed.
  async sync({ force = false } = {}) {
    if (!this.sel || this.closed) return;
    const snap = await this.ctx.cache.get(this.api, this.mailbox.id, this.sel.folder, { force });
    if (!this.sel || snap.folder !== this.sel.folder) return;
    // A big folder isn't listed on every change (see mailcache.js); an IDLE client still hears
    // about it once the folder may be listed again.
    const retry = this.ctx.cache.retryIn(snap);
    if (retry && this.idling && !this.retryTimer) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (this.idling) this.queueSync().catch(() => undefined);
      }, retry);
      this.retryTimer.unref?.();
    }
    const { uids, infos } = this.sel;
    const marks = this.deleted.get(this.sel.folder);
    const out = [];
    for (let i = uids.length - 1; i >= 0; i--) {
      const uid = uids[i];
      if (snap.entries.has(uid)) continue;
      out.push(`* ${i + 1} EXPUNGE\r\n`);
      uids.splice(i, 1);
      infos.delete(uid);
      marks.delete(uid);
    }
    const last = uids.length ? uids[uids.length - 1] : 0;
    const known = uids.length;
    for (const uid of snap.uids) {
      if (uid <= last) continue;
      uids.push(uid);
      infos.set(uid, this.infoFrom(snap.entries.get(uid)));
    }
    for (let i = 0; i < known; i++) {
      const info = infos.get(uids[i]);
      const e = snap.entries.get(uids[i]);
      info.entry = e;
      if (info.seen !== e.seen || info.flagged !== e.flagged || info.draft !== e.draft) {
        info.seen = e.seen;
        info.flagged = e.flagged;
        info.draft = e.draft;
        out.push(`* ${i + 1} FETCH (UID ${info.uid} FLAGS (${flagList(info, marks.has(info.uid)).join(' ')}))\r\n`);
      }
    }
    if (uids.length > known) out.push(`* ${uids.length} EXISTS\r\n`);
    if (out.length) this.write(out.join(''));
  }

  // Messages of the selected folder named by a sequence or UID set, in sequence order.
  resolve(setText, uid) {
    const { uids, infos } = this.sel;
    const marks = this.deleted.get(this.sel.folder);
    const max = uid ? (uids.length ? uids[uids.length - 1] : 0) : uids.length;
    const ranges = parseSequenceSet(setText, max);
    const out = [];
    for (let i = 0; i < uids.length; i++) {
      if (inRanges(uid ? uids[i] : i + 1, ranges)) out.push({ seq: i + 1, uid: uids[i], info: infos.get(uids[i]), deleted: marks.has(uids[i]) });
    }
    // Numbers past the end are ignored rather than refused: clients send 1:* to empty folders.
    return out;
  }

  // FETCH -----------------------------------------------------------------------------------------

  async fetch(tag, args, { uid }) {
    if (args.length < 2) throw bad('FETCH needs a set and items');
    const spec = parseFetchItems(args.slice(1));
    if (uid && !spec.items.some((i) => i.name === 'UID')) spec.items.unshift({ name: 'UID' });
    if (uid) await this.queueSync();
    const msgs = this.resolve(args[0].v, uid);
    const markSeen = spec.setsSeen && !this.sel.readOnly;
    if (markSeen && !spec.items.some((i) => i.name === 'FLAGS')) spec.items.push({ name: 'FLAGS' });
    let gone = 0;
    for (let i = 0; i < msgs.length; i += CHUNK) {
      const chunk = msgs.slice(i, i + CHUNK);
      if (markSeen) await this.markSeen(chunk.filter((m) => !m.info.seen));
      const needFull = chunk.filter((m) => spec.needs === 'full' || (spec.wantsSize && !m.info.entry.exact));
      const needHead = spec.needs === 'headers' ? chunk.filter((m) => !needFull.includes(m)) : [];
      const loaded = new Map();
      if (needFull.length) for (const [k, v] of await this.ctx.fetcher.load(this.api, needFull.map((m) => m.info.entry), 'full')) loaded.set(k, v);
      if (needHead.length) for (const [k, v] of await this.ctx.fetcher.load(this.api, needHead.map((m) => m.info.entry), 'headers')) loaded.set(k, v);
      const chunks = [];
      for (const m of chunk) {
        const content = loaded.get(m.info.entry.key) ?? null;
        if (spec.needs !== 'none' && !content) gone++;
        chunks.push(`* ${m.seq} FETCH `);
        serialize(fetchData(spec.items, m, content), chunks);
        chunks.push('\r\n');
      }
      await this.writeChunks(chunks);
    }
    if (uid) await this.queueSync();
    if (gone) this.write(`${tag} NO [EXPUNGEISSUED] Some of the requested messages no longer exist\r\n`);
    else this.write(`${tag} OK ${uid ? 'UID ' : ''}FETCH completed\r\n`);
  }

  async markSeen(msgs) {
    if (!msgs.length) return;
    const res = await this.ctx.api.flags(this.api, msgs.map((m) => m.info.entry.id), { read: true });
    for (const m of msgs) m.info.seen = true;
    this.ctx.cache.applySeen(this.mailbox.id, this.sel.folder, msgs.map((m) => [m.uid, true]), res.states?.[this.mailbox.id]);
    this.ctx.cache.setStates(res.states ?? {});
  }

  // STORE -----------------------------------------------------------------------------------------

  async store(tag, args, { uid }) {
    if (this.sel.readOnly) throw no('The folder is read-only', 'READ-ONLY');
    if (args.length < 3) throw bad('STORE needs a set, an item and flags');
    const item = String(args[1].v).toUpperCase();
    const m = /^([+-]?)FLAGS(\.SILENT)?$/.exec(item);
    if (!m) throw bad('Unknown STORE item');
    const flagToks = args[2].t === 'list' ? args[2].v : args.slice(2);
    const flags = new Set(flagToks.map((t) => String(t.v).toLowerCase()));
    if (uid) await this.queueSync();
    const msgs = this.resolve(args[0].v, uid);
    const marks = this.deleted.get(this.sel.folder);
    const want = (has, flag) => (m[1] === '+' ? has || flags.has(flag) : m[1] === '-' ? has && !flags.has(flag) : flags.has(flag));
    const seenOn = [];
    const seenOff = [];
    const flagOn = [];
    const flagOff = [];
    for (const msg of msgs) {
      const seen = want(msg.info.seen, '\\seen');
      const flagged = want(msg.info.flagged, '\\flagged');
      const deleted = want(marks.has(msg.uid), '\\deleted');
      if (seen !== msg.info.seen) (seen ? seenOn : seenOff).push(msg);
      if (flagged !== msg.info.flagged) (flagged ? flagOn : flagOff).push(msg);
      if (deleted) marks.add(msg.uid);
      else marks.delete(msg.uid);
      msg.deleted = deleted;
    }
    const call = async (list, change) => {
      for (let i = 0; i < list.length; i += 1000) {
        const part = list.slice(i, i + 1000);
        const res = await this.ctx.api.flags(this.api, part.map((x) => x.info.entry.id), change);
        if ('read' in change) this.ctx.cache.applySeen(this.mailbox.id, this.sel.folder, part.map((x) => [x.uid, change.read]), flagOn.length || flagOff.length ? undefined : res.states?.[this.mailbox.id]);
        this.ctx.cache.setStates(res.states ?? {});
      }
      for (const x of list) {
        if ('read' in change) x.info.seen = change.read;
        else x.info.flagged = change.flagged;
      }
    };
    await call(seenOn, { read: true });
    await call(seenOff, { read: false });
    await call(flagOn, { flagged: true });
    await call(flagOff, { flagged: false });
    if (!m[2]) {
      const out = msgs.map((x) => `* ${x.seq} FETCH (${uid ? `UID ${x.uid} ` : ''}FLAGS (${flagList(x.info, marks.has(x.uid)).join(' ')}))\r\n`);
      this.write(out.join(''));
    }
    if (uid) await this.queueSync();
    this.write(`${tag} OK ${uid ? 'UID ' : ''}STORE completed\r\n`);
  }

  // SEARCH ----------------------------------------------------------------------------------------

  async search(tag, args, { uid }) {
    let tokens = args;
    if (isAtom(tokens[0], 'RETURN')) tokens = tokens.slice(2); // ESEARCH isn't offered; plain SEARCH answer
    const tree = parseSearch(tokens);
    if (uid) await this.queueSync();
    const { uids, infos } = this.sel;
    const marks = this.deleted.get(this.sel.folder);
    const msgs = uids.map((u, i) => ({ seq: i + 1, uid: u, info: infos.get(u), deleted: marks.has(u) }));
    const found = await runSearch(tree, msgs, (field, value) => this.ctx.api.search(this.api, this.mailbox.id, field, value));
    this.write(`* SEARCH${found.map((m) => ` ${uid ? m.uid : m.seq}`).join('')}\r\n${tag} OK ${uid ? 'UID ' : ''}SEARCH completed\r\n`);
  }

  // COPY and MOVE -----------------------------------------------------------------------------------

  // Both move: a message is in exactly one folder in MurphyInbox (its conversation's), so COPY
  // can't leave the original behind.
  async copy(tag, args, { name, uid }) {
    if (args.length < 2) throw bad(`${name} needs a set and a folder`);
    const target = folderName(astring(args[1]));
    if (!target) throw no('No such folder', 'TRYCREATE');
    if (uid) await this.queueSync();
    const msgs = this.resolve(args[0].v, uid);
    const verb = `${uid ? 'UID ' : ''}${name}`;
    if (!msgs.length || target === this.sel.folder) {
      this.write(`${tag} OK ${verb} completed\r\n`);
      return;
    }
    if (target === 'Sent' || target === 'Drafts') throw no(`Messages can't be put in ${target}; it shows what you sent and saved`, 'CANNOT');
    // COPY moves too (see above), so neither works on a folder opened read-only.
    if (this.sel.readOnly) throw no('The folder is read-only', 'READ-ONLY');
    const ids = msgs.map((m) => m.info.entry.id);
    for (let i = 0; i < ids.length; i += 1000) {
      const res = await this.ctx.api.move(this.api, ids.slice(i, i + 1000), target, this.sel.folder);
      this.ctx.cache.setStates(res.states ?? {});
    }
    // COPYUID (UIDPLUS): where the messages are now.
    const dest = await this.ctx.cache.get(this.api, this.mailbox.id, target, { force: true });
    const byId = new Map([...dest.entries.values()].map((e) => [e.id, e.uid]));
    const pairs = msgs.filter((m) => byId.has(m.info.entry.id)).map((m) => [m.uid, byId.get(m.info.entry.id)]);
    const code = pairs.length ? `[COPYUID ${dest.uidvalidity} ${uidSet(pairs.map((p) => p[0]))} ${uidSet(pairs.map((p) => p[1]))}] ` : '';
    if (name === 'MOVE') {
      if (code) this.write(`* OK ${code}Moved\r\n`);
      await this.queueSync({ force: true });
      this.write(`${tag} OK ${verb} completed\r\n`);
    } else {
      // The source folder changed too; list it now so a following STORE \Deleted + EXPUNGE (how
      // COPY-based clients move) can't act on a message that already left.
      await this.ctx.cache.get(this.api, this.mailbox.id, this.sel.folder, { force: true });
      this.write(`${tag} OK ${code}${verb} completed\r\n`);
    }
  }

  // EXPUNGE -----------------------------------------------------------------------------------------

  async expunge(tag, args, { uid }) {
    if (this.sel.readOnly) throw no('The folder is read-only', 'READ-ONLY');
    if (uid && !args[0]) throw bad('UID EXPUNGE needs a UID set');
    await this.expungeMarked(uid ? args[0].v : null, { silent: false });
    this.write(`${tag} OK ${uid ? 'UID ' : ''}EXPUNGE completed\r\n`);
  }

  async expungeMarked(uidSetText, { silent }) {
    const marks = this.deleted.get(this.sel.folder);
    let targets = this.sel.uids.filter((u) => marks.has(u));
    if (uidSetText) {
      const ranges = parseSequenceSet(uidSetText, this.sel.uids.length ? this.sel.uids[this.sel.uids.length - 1] : 0);
      targets = targets.filter((u) => inRanges(u, ranges));
    }
    if (targets.length) {
      const ids = targets.map((u) => this.sel.infos.get(u).entry.id);
      const folder = this.sel.folder;
      for (let i = 0; i < ids.length; i += 1000) {
        const part = ids.slice(i, i + 1000);
        const res = folder === 'Trash' || folder === 'Spam' || folder === 'Drafts' ? await this.ctx.api.deleteMessages(this.api, part) : await this.ctx.api.move(this.api, part, 'Trash', folder);
        this.ctx.cache.setStates(res.states ?? {});
      }
      for (const u of targets) marks.delete(u);
    }
    if (silent) {
      // CLOSE: no untagged responses; the next SELECT starts from a fresh snapshot.
      if (targets.length) await this.ctx.cache.get(this.api, this.mailbox.id, this.sel.folder, { force: true });
    } else await this.queueSync({ force: targets.length > 0 });
  }

  // APPEND ------------------------------------------------------------------------------------------

  async append(tag, args) {
    const folder = folderName(astring(args[0] ?? null));
    if (!folder) throw no('No such folder', 'TRYCREATE');
    const message = args[args.length - 1];
    if (!message?.buf) throw bad('APPEND needs the message as a literal');
    const flagTok = args.slice(1, -1).find((t) => t.t === 'list');
    const seen = !!flagTok?.v.some((t) => String(t.v).toLowerCase() === '\\seen');
    if (folder === 'Spam' || folder === 'Trash') throw no(`Messages can't be added to ${folder}`, 'CANNOT');
    const res = await this.ctx.api.append(this.api, this.mailbox.id, folder, message.buf, seen);
    this.ctx.cache.setStates(res.states ?? {});
    // APPENDUID (UIDPLUS). For the copy of a message just sent, the Worker names the one already
    // in Sent.
    let code = '';
    if (res.id) {
      const snap = await this.ctx.cache.get(this.api, this.mailbox.id, folder, { force: true });
      const entry = [...snap.entries.values()].find((e) => e.id === res.id);
      if (entry) code = `[APPENDUID ${snap.uidvalidity} ${entry.uid}] `;
    }
    if (this.sel?.folder === folder) await this.queueSync();
    this.write(`${tag} OK ${code}APPEND completed\r\n`);
  }

  // IDLE --------------------------------------------------------------------------------------------

  async idle(tag) {
    this.write('+ idling\r\n');
    this.idling = true;
    this.touch();
    this.keepalive = setInterval(() => this.write('* OK Still here\r\n'), KEEPALIVE_MS);
    this.keepalive.unref?.();
    try {
      await this.queueSync().catch((e) => {
        if (e instanceof WorkerError && e.sessionEnded) throw e;
      });
      const line = await this.readLine();
      if (line === null) return;
      this.idling = false;
      // A sync started by a change during IDLE must finish before the next command runs, or its
      // EXPUNGEs could land in the middle of that command's responses.
      await this.syncing;
      if (line.toUpperCase() !== 'DONE') throw bad('Expected DONE');
      this.write(`${tag} OK IDLE terminated\r\n`);
    } finally {
      this.idling = false;
      clearInterval(this.keepalive);
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
