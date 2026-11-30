// API for the IMAP/SMTP bridge (bridge/), a small Node service that mail apps connect to. It
// authenticates with the BRIDGE_TOKEN secret instead of a session cookie (so no CSRF check), and
// these routes don't exist when the secret isn't set. After a login, every call names the user
// and the credential it signed in with; both are checked again on each call, so disabling a user,
// revoking an app password or turning on two-factor ends their mail app sessions.
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { AppBindings } from '../types';
import type { Env } from '../env';
import { body, intParam } from '../lib/validate';
import { BRIDGE_FOLDERS, bridgeFlagsSchema, bridgeIdsSchema, bridgeLoginSchema, bridgeMoveSchema, bridgeRawBatchSchema, type BridgeFolder } from '../../shared/schemas';
import { MAX_SUBMISSION_BYTES } from '../../shared/constants';
import { all, first, placeholders } from '../db/db';
import { safeEqual, sha256Hex } from '../lib/crypto';
import { DUMMY_HASH, verifyPassword } from '../lib/password';
import { badRequest, forbidden, HttpError, notFound } from '../lib/errors';
import { normalizeAddress } from '../mail/address';
import { parseMessageId } from '../mail/threading';
import { scan } from '../mail/scan';
import { accountKey, assertNotLimited, clearFailures, clientIpKey, LOGIN_PER_ACCOUNT, LOGIN_PER_IP, recordFailure } from '../auth/rate-limit';
import { findAppPassword, touchAppPassword } from '../services/app-passwords';
import { encodeBatch, listFolder, RAW_COLUMNS, rawBatch, searchMessages, type RawRow, type SearchField } from '../services/bridge';
import { applyThreadAction, deleteMessages, setMessagesRead, type ThreadAction } from '../services/threads';
import { deleteDraft } from '../services/send';
import { recentOutbound, saveDraftFromMime, submitMessage } from '../services/submit';
import { ingest } from '../services/inbound';
import { getMailbox } from '../services/mailboxes';
import type { UserRow } from '../services/users';
import type { SessionUser } from '../types';

type BridgeBindings = AppBindings & { Variables: { bridgeUser: SessionUser } };
export const bridge = new Hono<BridgeBindings>();

bridge.use('*', async (c, next) => {
  const token = c.env.BRIDGE_TOKEN;
  if (!token) throw notFound('No such API route.');
  const presented = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
  if (!(await safeEqual(presented, token))) throw new HttpError(401, 'bad_bridge_token', 'The bridge token is wrong.');
  return next();
});

// Sign-ins with the account password carry a fingerprint of the stored hash, so changing the
// password ends them (as turning on two-factor does).
export async function passwordVersion(passwordHash: string): Promise<string> {
  return (await sha256Hex(`bridge:${passwordHash}`)).slice(0, 16);
}

// The user a bridge session belongs to, from X-Bridge-User and X-Bridge-Credential (the app
// password id, or 0 for the account password, then with X-Bridge-Password-Version).
const bridgeUser: MiddlewareHandler<BridgeBindings> = async (c, next) => {
  const userId = Number(c.req.header('x-bridge-user'));
  const credential = Number(c.req.header('x-bridge-credential') ?? 0);
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(credential)) throw new HttpError(401, 'session_ended', 'Sign in again.');
  const u = await first<UserRow & { cred_ok: number }>(
    c.env.DB,
    `SELECT u.*, CASE WHEN ? = 0 THEN u.totp_enabled = 0 ELSE EXISTS (SELECT 1 FROM app_passwords WHERE id = ? AND user_id = u.id) END AS cred_ok
       FROM users u WHERE u.id = ?`,
    credential,
    credential,
    userId,
  );
  const passwordOk = credential !== 0 || c.req.header('x-bridge-password-version') === (u ? await passwordVersion(u.password_hash) : '');
  if (!u || u.status !== 'active' || !u.cred_ok || !passwordOk) throw new HttpError(401, 'session_ended', 'Sign in again.');
  c.set('bridgeUser', {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    mustChangePassword: !!u.must_change_password,
    totpEnabled: !!u.totp_enabled,
    preferences: {},
  });
  return next();
};

async function memberOf(db: D1Database, userId: number, mailboxId: number, needSend = false): Promise<void> {
  const row = await first<{ can_send: number }>(db, 'SELECT can_send FROM mailbox_members WHERE user_id = ? AND mailbox_id = ?', userId, mailboxId);
  if (!row) throw notFound('Mailbox not found.');
  if (needSend && !row.can_send) throw forbidden('You can read this mailbox but not send from it.');
}

function folderParam(c: Context): BridgeFolder {
  const f = c.req.param('folder') as BridgeFolder;
  if (!BRIDGE_FOLDERS.includes(f)) throw badRequest('Unknown folder.');
  return f;
}

async function statesOf(db: D1Database, mailboxIds: number[]): Promise<Record<number, number>> {
  if (!mailboxIds.length) return {};
  const rows = await all<{ id: number; state: number }>(db, `SELECT id, state FROM mailboxes WHERE id IN (${placeholders(mailboxIds.length)})`, ...mailboxIds);
  return Object.fromEntries(rows.map((r) => [r.id, r.state]));
}

// Login -----------------------------------------------------------------------------------------

interface LoginMailbox {
  id: number;
  address: string;
  displayName: string;
  kind: string;
  canSend: boolean;
  addresses: { address: string; displayName: string | null; isPrimary: boolean }[];
}

// The username is the sign-in email or any address (primary or alias) of a mailbox the user is a
// member of. App passwords always work; the account password only without two-factor.
bridge.post('/login', async (c) => {
  const db = c.env.DB;
  const { username, password, clientIp, protocol } = await body(c, bridgeLoginSchema);
  const name = normalizeAddress(username);
  const ipKey = clientIpKey('mail', clientIp);
  const userKey = accountKey('mail', name);
  await assertNotLimited(db, ipKey, LOGIN_PER_IP);
  await assertNotLimited(db, userKey, LOGIN_PER_ACCOUNT);

  const byEmail = await first<UserRow>(db, 'SELECT * FROM users WHERE email = ?', name);
  const address = await first<{ mailbox_id: number }>(db, 'SELECT mailbox_id FROM addresses WHERE address = ?', name);
  // An address can be both someone's sign-in email and a mailbox others are members of (admin@ is
  // the owner's login and a mailbox the team shares), so members count as candidates too.
  const members = address
    ? await all<UserRow>(db, 'SELECT u.* FROM users u JOIN mailbox_members mm ON mm.user_id = u.id WHERE mm.mailbox_id = ?', address.mailbox_id)
    : [];
  const candidates: UserRow[] = byEmail ? [byEmail, ...members.filter((m) => m.id !== byEmail.id)] : members;

  const fail = async (): Promise<never> => {
    await recordFailure(db, ipKey, LOGIN_PER_IP);
    await recordFailure(db, userKey, LOGIN_PER_ACCOUNT);
    throw new HttpError(401, 'invalid_login', 'The username or password is not correct.');
  };

  let user: UserRow | undefined;
  let credential = 0;
  const appPassword = await findAppPassword(db, password);
  if (appPassword) {
    user = candidates.find((u) => u.id === appPassword.user_id);
    if (user) credential = appPassword.id;
  }
  if (!user) {
    // The account password belongs to the sign-in email's user. A mailbox address with several
    // members can't say whose password this is, so those members use an app password.
    const only = byEmail ?? (members.length === 1 ? members[0] : undefined);
    const ok = await verifyPassword(password, only?.password_hash ?? DUMMY_HASH);
    if (!only || !ok) return fail();
    if (only.totp_enabled) {
      throw new HttpError(403, 'app_password_required', 'Two-factor sign-in is on for this account. Use an app password from Settings > Account > Mail apps.');
    }
    user = only;
  }
  if (user.status !== 'active') throw new HttpError(403, 'disabled', 'This account is disabled. Ask an admin.');
  await clearFailures(db, userKey);
  if (appPassword && credential) await touchAppPassword(db, appPassword);

  const boxes = await all<{ id: number; address: string; display_name: string; kind: string; can_send: number }>(
    db,
    "SELECT m.id, m.address, m.display_name, m.kind, mm.can_send FROM mailbox_members mm JOIN mailboxes m ON m.id = mm.mailbox_id WHERE mm.user_id = ? ORDER BY m.kind = 'shared', m.address",
    user.id,
  );
  if (!boxes.length) throw new HttpError(403, 'no_mailbox', 'This account has no mailbox yet. Ask an admin to add one.');
  const aliases = await all<{ address: string; mailbox_id: number; is_primary: number; display_name: string | null }>(
    db,
    `SELECT address, mailbox_id, is_primary, display_name FROM addresses WHERE mailbox_id IN (${placeholders(boxes.length)}) ORDER BY is_primary DESC, address`,
    ...boxes.map((b) => b.id),
  );
  // The mailbox the username names comes first: it is the one the IMAP account shows.
  const matched = address?.mailbox_id ?? null;
  boxes.sort((a, b) => Number(b.id === matched) - Number(a.id === matched));
  const mailboxes: LoginMailbox[] = boxes.map((b) => ({
    id: b.id,
    address: b.address,
    displayName: b.display_name,
    kind: b.kind,
    canSend: !!b.can_send,
    addresses: aliases.filter((a) => a.mailbox_id === b.id).map((a) => ({ address: a.address, displayName: a.display_name, isPrimary: !!a.is_primary })),
  }));
  const version = credential ? null : await passwordVersion(user.password_hash);
  return c.json({ user: { id: user.id, name: user.name, email: user.email }, credential, passwordVersion: version, protocol, mailboxes });
});

// Sync ------------------------------------------------------------------------------------------

// One poll for every mailbox with a connected mail app, whoever it belongs to: state counters
// reveal nothing about the mail, and the bridge is trusted with the token. With X-Bridge-User the
// answer is limited to that user's mailboxes.
// ?sessions=user:credential:mailbox[:passwordVersion],... re-checks every open IMAP session in the same request
// (three queries however many there are), so a revoked app password, a disabled user, two-factor
// turned on or a removed membership ends the session within one poll, even while the bridge
// answers it from its caches.
bridge.get('/state', async (c) => {
  const db = c.env.DB;
  const ids = [...new Set((c.req.query('mailboxes') ?? '').split(',').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 500);
  const userId = Number(c.req.header('x-bridge-user') ?? 0);
  const rows = !ids.length
    ? []
    : userId
      ? await all<{ id: number; state: number }>(
          db,
          `SELECT m.id, m.state FROM mailboxes m JOIN mailbox_members mm ON mm.mailbox_id = m.id AND mm.user_id = ? WHERE m.id IN (${placeholders(ids.length)})`,
          userId,
          ...ids,
        )
      : await all<{ id: number; state: number }>(db, `SELECT id, state FROM mailboxes WHERE id IN (${placeholders(ids.length)})`, ...ids);
  const sessions = (c.req.query('sessions') ?? '')
    .split(',')
    .filter((s) => /^\d+:\d+:\d+(:[0-9a-f]{16})?$/.test(s))
    .slice(0, 500)
    .map((s) => s.split(':'));
  return c.json({ states: Object.fromEntries(rows.map((r) => [r.id, r.state])), ended: await endedSessions(db, sessions) });
});

async function endedSessions(db: D1Database, tuples: string[][]): Promise<string[]> {
  if (!tuples.length) return [];
  const sessions = tuples.map(([u, c, m, v]) => [Number(u), Number(c), Number(m), v ?? ''] as const);
  const users = [...new Set(sessions.map((s) => s[0]))];
  const creds = [...new Set(sessions.map((s) => s[1]).filter(Boolean))];
  const [people, members, passwords] = await Promise.all([
    all<{ id: number; status: string; totp_enabled: number; password_hash: string }>(
      db,
      `SELECT id, status, totp_enabled, password_hash FROM users WHERE id IN (${placeholders(users.length)})`,
      ...users,
    ),
    all<{ user_id: number; mailbox_id: number }>(db, `SELECT user_id, mailbox_id FROM mailbox_members WHERE user_id IN (${placeholders(users.length)})`, ...users),
    creds.length ? all<{ id: number; user_id: number }>(db, `SELECT id, user_id FROM app_passwords WHERE id IN (${placeholders(creds.length)})`, ...creds) : Promise.resolve([]),
  ]);
  const person = new Map(people.map((p) => [p.id, p]));
  const versions = new Map(await Promise.all(people.map(async (p) => [p.id, await passwordVersion(p.password_hash)] as const)));
  const member = new Set(members.map((m) => `${m.user_id}:${m.mailbox_id}`));
  const password = new Map(passwords.map((p) => [p.id, p.user_id]));
  return sessions
    .filter(([user, credential, mailbox, version]) => {
      const p = person.get(user);
      const credentialOk = credential ? password.get(credential) === user : p?.totp_enabled === 0 && versions.get(user) === version;
      return !p || p.status !== 'active' || !credentialOk || !member.has(`${user}:${mailbox}`);
    })
    .map((s) => (s[3] ? s.join(':') : s.slice(0, 3).join(':')));
}

bridge.get('/mailboxes/:id/folders/:folder', bridgeUser, async (c) => {
  const mailboxId = intParam(c, 'id');
  await memberOf(c.env.DB, c.get('bridgeUser').id, mailboxId);
  return c.json(await listFolder(c.env.DB, mailboxId, folderParam(c)));
});

bridge.get('/mailboxes/:id/search', bridgeUser, async (c) => {
  const mailboxId = intParam(c, 'id');
  await memberOf(c.env.DB, c.get('bridgeUser').id, mailboxId);
  const field = (c.req.query('field') ?? 'text') as SearchField;
  if (!['text', 'body', 'from', 'to', 'subject', 'msgid'].includes(field)) throw badRequest('Unknown search field.');
  return c.json({ ids: await searchMessages(c.env.DB, mailboxId, field, (c.req.query('q') ?? '').slice(0, 500)) });
});

// Messages --------------------------------------------------------------------------------------

async function rawRows(db: D1Database, userId: number, ids: number[]): Promise<RawRow[]> {
  return all<RawRow>(
    db,
    `SELECT ${RAW_COLUMNS} FROM messages g JOIN mailbox_members mm ON mm.mailbox_id = g.mailbox_id AND mm.user_id = ? WHERE g.id IN (${placeholders(ids.length)})`,
    userId,
    ...ids,
  );
}

// One message as RFC 822 bytes: the stored .eml, or rebuilt from its parts.
bridge.get('/messages/:id/raw', bridgeUser, async (c) => {
  const [row] = await rawRows(c.env.DB, c.get('bridgeUser').id, [intParam(c, 'id')]);
  if (!row) throw notFound('Message not found.');
  const { items } = await rawBatch(c.env, c.get('settings'), [row], false);
  if (!items.length) throw notFound('The message data is no longer available.');
  return new Response(items[0].bytes, { headers: { 'Content-Type': 'message/rfc822', 'Cache-Control': 'private, no-store' } });
});

// Several messages in one request (see encodeBatch for the format); the bridge's main read path.
bridge.post('/messages/raw', bridgeUser, async (c) => {
  const { ids, headersOnly } = await body(c, bridgeRawBatchSchema);
  const rows = await rawRows(c.env.DB, c.get('bridgeUser').id, ids);
  const order = new Map(ids.map((id, i) => [id, i]));
  rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const result = await rawBatch(c.env, c.get('settings'), rows, headersOnly);
  const found = new Set(rows.map((r) => r.id));
  result.missing.push(...ids.filter((id) => !found.has(id)));
  return new Response(encodeBatch(result), { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' } });
});

interface MessageRef {
  id: number;
  threadId: number;
  mailboxId: number;
  status: string;
  folder: string;
}

async function messageRefs(db: D1Database, userId: number, ids: number[]): Promise<MessageRef[]> {
  const rows = await all<{ id: number; thread_id: number; mailbox_id: number; status: string; folder: string }>(
    db,
    `SELECT g.id, g.thread_id, g.mailbox_id, g.status, t.folder FROM messages g JOIN threads t ON t.id = g.thread_id
       JOIN mailbox_members mm ON mm.mailbox_id = g.mailbox_id AND mm.user_id = ? WHERE g.id IN (${placeholders(ids.length)})`,
    userId,
    ...ids,
  );
  return rows.map((r) => ({ id: r.id, threadId: r.thread_id, mailboxId: r.mailbox_id, status: r.status, folder: r.folder }));
}

function threadsOf(refs: MessageRef[]): { id: number; mailboxId: number }[] {
  const seen = new Map<number, number>();
  for (const r of refs) seen.set(r.threadId, r.mailboxId);
  return [...seen].map(([id, mailboxId]) => ({ id, mailboxId }));
}

// Every action answers with the mailboxes' new state counters, so the bridge knows which change
// was its own.
async function actionResult(c: Context<BridgeBindings>, refs: MessageRef[], extra: Record<string, unknown> = {}) {
  return c.json({ ok: true, count: refs.length, states: await statesOf(c.env.DB, [...new Set(refs.map((r) => r.mailboxId))]), ...extra });
}

// \Seen is per message; \Flagged is the thread's star, so it shows on the whole conversation.
bridge.post('/messages/flags', bridgeUser, async (c) => {
  const input = await body(c, bridgeFlagsSchema);
  const refs = await messageRefs(c.env.DB, c.get('bridgeUser').id, input.ids);
  if (input.read !== undefined) await setMessagesRead(c.env.DB, refs, input.read);
  if (input.flagged !== undefined) await applyThreadAction(c.env, c.get('settings'), threadsOf(refs.filter((r) => r.status !== 'draft')), input.flagged ? 'star' : 'unstar', {});
  return actionResult(c, refs);
});

function inFolder(r: MessageRef, folder: BridgeFolder): boolean {
  if (folder === 'Drafts') return r.status === 'draft';
  if (r.status === 'draft') return false;
  if (folder === 'Sent') return r.folder !== 'spam' && r.folder !== 'trash';
  return r.folder === folder.toLowerCase();
}

const MOVE_ACTION: Partial<Record<BridgeFolder, ThreadAction>> = { INBOX: 'inbox', Archive: 'archive', Spam: 'spam', Trash: 'trash' };

// Folders belong to threads: moving a message moves its conversation. A draft moved to Trash is
// discarded (that's what mail apps do to throw a draft away).
bridge.post('/messages/move', bridgeUser, async (c) => {
  const user = c.get('bridgeUser');
  const { ids, folder, from } = await body(c, bridgeMoveSchema);
  const action = MOVE_ACTION[folder];
  if (!action) throw new HttpError(400, 'cannot_move', `Messages can't be moved into ${folder}.`);
  // A client acting on a view that is behind (another device moved the conversation meanwhile)
  // must not drag it back or into Trash.
  const refs = (await messageRefs(c.env.DB, user.id, ids)).filter((r) => !from || inFolder(r, from));
  const drafts = refs.filter((r) => r.status === 'draft');
  const others = refs.filter((r) => r.status !== 'draft');
  if (drafts.length && folder === 'Trash') for (const d of drafts) await deleteDraft(c.env, user, d.id);
  await applyThreadAction(c.env, c.get('settings'), threadsOf(others), action, {});
  return actionResult(c, refs, { moved: others.map((r) => r.id), discarded: folder === 'Trash' ? drafts.map((r) => r.id) : [] });
});

// IMAP EXPUNGE in Trash or Spam. Only messages still in Trash or Spam are deleted (another client
// may have moved one out since), and drafts are discarded.
bridge.post('/messages/delete', bridgeUser, async (c) => {
  const user = c.get('bridgeUser');
  const { ids } = await body(c, bridgeIdsSchema);
  const refs = await messageRefs(c.env.DB, user.id, ids);
  const drafts = refs.filter((r) => r.status === 'draft');
  const purge = refs.filter((r) => r.status !== 'draft' && (r.folder === 'trash' || r.folder === 'spam'));
  for (const d of drafts) await deleteDraft(c.env, user, d.id);
  await deleteMessages(c.env, c.get('settings'), purge);
  return actionResult(c, refs, { deleted: [...purge, ...drafts].map((r) => r.id) });
});

// Writing ---------------------------------------------------------------------------------------

async function rawBody(c: Context<BridgeBindings>): Promise<Uint8Array> {
  if (Number(c.req.header('content-length') ?? 0) > MAX_SUBMISSION_BYTES) throw new HttpError(413, 'too_large', 'Messages can be at most 25 MB.');
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.byteLength) throw badRequest('Empty message.');
  if (bytes.byteLength > MAX_SUBMISSION_BYTES) throw new HttpError(413, 'too_large', 'Messages can be at most 25 MB.');
  return bytes;
}

// SMTP submission: ?mailbox=&from=<envelope sender>&to=<rcpt>&to=<rcpt>, the message as the body.
bridge.post('/send', bridgeUser, async (c) => {
  const user = c.get('bridgeUser');
  const mailboxId = Number(c.req.query('mailbox'));
  if (!Number.isSafeInteger(mailboxId) || mailboxId <= 0) throw badRequest('Missing mailbox.');
  await memberOf(c.env.DB, user.id, mailboxId, true);
  const envelopeTo = c.req.queries('to') ?? [];
  if (!envelopeTo.length || envelopeTo.length > 100) throw badRequest('Send to between 1 and 100 recipients.');
  const raw = await rawBody(c);
  const result = await submitMessage(c.env, c.get('settings'), { mailboxId, userId: user.id, raw, envelopeTo });
  return c.json(result);
});

// IMAP APPEND: ?mailbox=&folder=&seen=1. Drafts are stored, a copy of mail just sent through the
// bridge is recognized (clients save to Sent after sending), and INBOX/Archive import the message.
bridge.post('/append', bridgeUser, async (c) => {
  const env: Env = c.env;
  const user = c.get('bridgeUser');
  const mailboxId = Number(c.req.query('mailbox'));
  const folder = c.req.query('folder') as BridgeFolder;
  if (!Number.isSafeInteger(mailboxId) || mailboxId <= 0) throw badRequest('Missing mailbox.');
  if (!BRIDGE_FOLDERS.includes(folder)) throw badRequest('Unknown folder.');
  await memberOf(env.DB, user.id, mailboxId, folder === 'Drafts');
  const raw = await rawBody(c);
  const settings = c.get('settings');
  if (folder === 'Drafts') {
    const r = await saveDraftFromMime(env, settings, { mailboxId, userId: user.id, raw });
    return c.json({ id: r.id, stored: true, states: await statesOf(env.DB, [mailboxId]) });
  }
  if (folder === 'Sent') {
    let messageId: string | null = null;
    try {
      messageId = parseMessageId(scan(raw).headers['message-id']);
    } catch {
      // unreadable: treated as not ours
    }
    const sent = await recentOutbound(env.DB, mailboxId, messageId);
    // Not sent through MurphyInbox: there is nothing to file it with, and refusing would make some
    // apps show an error for a message that did go out.
    return c.json({ id: sent?.id ?? null, stored: false, states: await statesOf(env.DB, [mailboxId]) });
  }
  if (folder === 'INBOX' || folder === 'Archive') {
    const box = await getMailbox(env.DB, mailboxId);
    const r = await ingest({ env, settings }, raw, {
      rcpt: box.address,
      envelopeFrom: '',
      recipient: { mailboxId, address: box.address, via: 'exact' },
      folderOverride: folder === 'INBOX' ? 'inbox' : 'archive',
      markRead: c.req.query('seen') === '1',
    });
    return c.json({ id: r.messageId ?? null, stored: r.status !== 'duplicate', status: r.status, states: await statesOf(env.DB, [mailboxId]) });
  }
  throw new HttpError(400, 'cannot_append', `Messages can't be added to ${folder}.`);
});
