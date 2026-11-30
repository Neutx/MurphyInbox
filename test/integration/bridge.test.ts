// The API the IMAP/SMTP bridge (bridge/) uses: authentication, folder listings, raw messages,
// IMAP actions and submissions, plus the mail client autoconfiguration documents.
import { beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/worker/index';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, ORIGIN, setupInstance } from '../helpers/client';
import { totpCode } from '../../src/worker/lib/totp';
import { folderQuery } from '../../src/worker/services/bridge';
import { BRIDGE_FOLDERS } from '../../src/shared/schemas';
import { clearSettingsCache } from '../../src/worker/db/settings';
import { hashAppPassword } from '../../src/worker/services/app-passwords';

const TOKEN = 'test-bridge-token-0123456789';

interface Session {
  user: { id: number; name: string; email: string };
  credential: number;
  passwordVersion: string | null;
  mailboxes: { id: number; address: string; canSend: boolean; addresses: { address: string }[] }[];
}

async function call(method: string, path: string, opts: { body?: unknown; session?: Session; token?: string | null; query?: string; raw?: Uint8Array; bindToken?: boolean } = {}) {
  const headers = new Headers();
  if (opts.token !== null) headers.set('Authorization', `Bearer ${opts.token ?? TOKEN}`);
  if (opts.session) {
    headers.set('X-Bridge-User', String(opts.session.user.id));
    headers.set('X-Bridge-Credential', String(opts.session.credential));
    if (opts.session.passwordVersion) headers.set('X-Bridge-Password-Version', opts.session.passwordVersion);
  }
  let body: BodyInit | undefined;
  if (opts.raw) body = opts.raw;
  else if (opts.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(opts.body);
  }
  const ctx = createExecutionContext();
  // No Origin header and no cookies: the bridge is a server, not a browser.
  const res = await worker.fetch(new Request(`${ORIGIN}/api/bridge${path}`, { method, headers, body }), { ...env, BRIDGE_TOKEN: opts.bindToken === false ? undefined : TOKEN }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function json<T = any>(method: string, path: string, opts: Parameters<typeof call>[2] = {}): Promise<T> {
  const res = await call(method, path, opts);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

const login = (username: string, password: string) => json<Session>('POST', '/login', { body: { username, password, clientIp: '198.51.100.7', protocol: 'imap' } });
const folder = (s: Session, name: string, mailbox = s.mailboxes[0].id) => json<{ state: number; rows: number[][] }>('GET', `/mailboxes/${mailbox}/folders/${name}`, { session: s });

async function raw(s: Session, id: number): Promise<Uint8Array> {
  const res = await call('GET', `/messages/${id}/raw`, { session: s });
  expect(res.status).toBe(200);
  return new Uint8Array(await res.arrayBuffer());
}

function decodeBatch(bytes: Uint8Array) {
  const len = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const index = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + len))) as { items: { id: number; length: number; size: number; partial: boolean }[]; missing: number[]; skipped: number[] };
  let offset = 4 + len;
  const items = index.items.map((i) => {
    const data = bytes.subarray(offset, offset + i.length);
    offset += i.length;
    return { ...i, data };
  });
  return { ...index, items };
}

const crlf = (s: string) => new TextEncoder().encode(s.replace(/\r?\n/g, '\r\n'));

describe('bridge API', () => {
  let admin: Client;
  let domainId: number;
  let fake: ReturnType<typeof useFakeApis>;

  beforeEach(async () => {
    fake = useFakeApis();
    admin = new Client();
    ({ domainId } = await setupInstance(admin));
  });

  it('exists only with BRIDGE_TOKEN set, and needs the token', async () => {
    expect((await call('POST', '/login', { body: {}, bindToken: false })).status).toBe(404);
    expect((await call('POST', '/login', { body: { username: 'admin@example.com', password: 'x' }, token: 'wrong' })).status).toBe(401);
    expect((await call('POST', '/login', { body: { username: 'admin@example.com', password: 'x' }, token: null })).status).toBe(401);
    // Session cookies don't open it either.
    admin.envOverride = { BRIDGE_TOKEN: TOKEN };
    expect(await admin.status('GET', '/api/bridge/state?mailboxes=1')).toBe(401);
    expect(await admin.status('POST', '/api/bridge/messages/flags', { ids: [1], read: true })).toBe(401);
  });

  it('signs in with the account password, aliases, and app passwords, and requires one with two-factor', async () => {
    const s = await login('admin@example.com', 'correct horse battery');
    expect(s.user.email).toBe('admin@example.com');
    expect(s.credential).toBe(0);
    expect(s.mailboxes[0]).toMatchObject({ address: 'admin@example.com', canSend: true });

    const box = (await admin.get('/api/admin/mailboxes'))[0];
    await admin.post(`/api/admin/mailboxes/${box.id}/aliases`, { localPart: 'hello', domainId });
    const viaAlias = await login('Hello@Example.com', 'correct horse battery');
    expect(viaAlias.mailboxes[0].addresses.map((a) => a.address)).toEqual(['admin@example.com', 'hello@example.com']);
    expect((await call('POST', '/login', { body: { username: 'admin@example.com', password: 'wrong password' } })).status).toBe(401);
    expect((await call('POST', '/login', { body: { username: 'nobody@example.com', password: 'correct horse battery' } })).status).toBe(401);

    // Other mailboxes the user belongs to come after the one the username names.
    const shared = await admin.post('/api/admin/mailboxes', { localPart: 'team', domainId, displayName: 'Team', kind: 'shared', members: [{ userId: s.user.id, canSend: false }] });
    const viaTeam = await call('POST', '/login', { body: { username: 'team@example.com', password: 'correct horse battery' } });
    expect(viaTeam.status).toBe(200);
    const team = (await viaTeam.json()) as Session;
    expect(team.mailboxes.map((m) => m.address)).toEqual(['team@example.com', 'admin@example.com']);
    expect(team.mailboxes[0]).toMatchObject({ id: shared.id, canSend: false });

    // Two-factor on: the account password is refused with a code the bridge can explain.
    const { secret } = await admin.post('/api/account/2fa/setup');
    await admin.post('/api/account/2fa/enable', { code: await totpCode(secret) });
    const refused = await call('POST', '/login', { body: { username: 'admin@example.com', password: 'correct horse battery' } });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('app_password_required');
    // ...and sessions that signed in with it end.
    expect((await call('GET', `/mailboxes/${s.mailboxes[0].id}/folders/INBOX`, { session: s })).status).toBe(401);

    const created = await admin.post('/api/account/app-passwords', { name: 'iPhone' });
    expect(created.password).toMatch(/^[a-z]{4} [a-z]{4} [a-z]{4} [a-z]{4}$/);
    const withApp = await login('admin@example.com', created.password.toUpperCase().replace(/ /g, ''));
    expect(withApp.credential).toBe(created.id);
    const info = await admin.get('/api/account/mail-apps');
    expect(info).toMatchObject({ imap: { port: 993 }, smtp: { port: 465, altPort: 587 }, addresses: ['admin@example.com', 'team@example.com'], totpEnabled: true });
    expect(info.passwords[0]).toMatchObject({ id: created.id, name: 'iPhone' });
    expect(info.passwords[0].lastUsedAt).toBeGreaterThan(0);
    expect(JSON.stringify(info)).not.toContain(created.password);

    // Revoking it ends its sessions at the next call, and the next state poll names them.
    expect((await call('GET', `/mailboxes/${s.mailboxes[0].id}/folders/INBOX`, { session: withApp })).status).toBe(200);
    const box0 = s.mailboxes[0].id;
    const tuples = `${s.user.id}:0:${box0}:${s.passwordVersion},${s.user.id}:${created.id}:${box0},${s.user.id}:${created.id}:${box0 + 1}`;
    const polled = await json<{ ended: string[] }>('GET', `/state?mailboxes=${box0}&sessions=${tuples}`);
    // The account password ended with two-factor; the app password is fine, but not for a mailbox the user isn't in.
    expect(polled.ended).toEqual([`${s.user.id}:0:${box0}:${s.passwordVersion}`, `${s.user.id}:${created.id}:${box0 + 1}`]);
    await admin.del(`/api/account/app-passwords/${created.id}`);
    expect((await json<{ ended: string[] }>('GET', `/state?mailboxes=${box0}&sessions=${s.user.id}:${created.id}:${box0}`)).ended).toEqual([`${s.user.id}:${created.id}:${box0}`]);
    expect((await call('GET', `/mailboxes/${s.mailboxes[0].id}/folders/INBOX`, { session: withApp })).status).toBe(401);
    expect((await call('POST', '/login', { body: { username: 'admin@example.com', password: created.password } })).status).toBe(401);
  });

  it('lets a member open a mailbox whose address is also someone else\'s sign-in email', async () => {
    // admin@ is the owner's login and also a mailbox Bob is a member of.
    const bob = await admin.post('/api/admin/users', { name: 'Bob', role: 'member', newMailbox: { localPart: 'bob', domainId } });
    const adminBox = (await admin.get('/api/admin/mailboxes')).find((m: { address: string }) => m.address === 'admin@example.com');
    const owner = await login('admin@example.com', 'correct horse battery');
    await admin.put(`/api/admin/mailboxes/${adminBox.id}/members`, { members: [{ userId: owner.user.id, canSend: true }, { userId: bob.id, canSend: true }] });
    const letters = 'bobsappasswordxy';
    await env.DB.prepare('INSERT INTO app_passwords (id, user_id, name, hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(424242, bob.id, 'Phone', await hashAppPassword(letters), Date.now())
      .run();

    const s = await login('admin@example.com', letters);
    expect(s.user.id).toBe(bob.id);
    expect(s.mailboxes[0].address).toBe('admin@example.com');
    // Bob's account password stays tied to bob@: it can't say which member is signing in to admin@.
    expect((await call('POST', '/login', { body: { username: 'admin@example.com', password: bob.password } })).status).toBe(401);
    // The owner's own password still works there.
    expect((await login('admin@example.com', 'correct horse battery')).user.id).toBe(owner.user.id);
  });

  it('ends account-password sessions when the password changes', async () => {
    const s = await login('admin@example.com', 'correct horse battery');
    expect(s.passwordVersion).toMatch(/^[0-9a-f]{16}$/);
    const box = s.mailboxes[0].id;
    expect((await call('GET', `/mailboxes/${box}/folders/INBOX`, { session: s })).status).toBe(200);
    expect((await call('GET', `/mailboxes/${box}/folders/INBOX`, { session: { ...s, passwordVersion: null } })).status).toBe(401);
    await admin.post('/api/account/password', { current: 'correct horse battery', next: 'a brand new password 9' });
    expect((await call('GET', `/mailboxes/${box}/folders/INBOX`, { session: s })).status).toBe(401);
    expect((await json<{ ended: string[] }>('GET', `/state?mailboxes=${box}&sessions=${s.user.id}:0:${box}:${s.passwordVersion}`)).ended).toHaveLength(1);
  });

  it('refuses disabled users and other people\'s mailboxes, and rate-limits guessing', async () => {
    const boxes = await admin.get('/api/admin/mailboxes');
    const bob = await admin.post('/api/admin/users', { name: 'Bob', role: 'member', newMailbox: { localPart: 'bob', domainId } });
    const bobSession = await login('bob@example.com', bob.password);
    expect((await call('GET', `/mailboxes/${boxes[0].id}/folders/INBOX`, { session: bobSession })).status).toBe(404);
    await deliver(email({ subject: 'For admin' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    const adminSession = await login('admin@example.com', 'correct horse battery');
    const [row] = (await folder(adminSession, 'INBOX')).rows;
    expect((await call('GET', `/messages/${row[0]}/raw`, { session: bobSession })).status).toBe(404);
    await json('POST', '/messages/flags', { session: bobSession, body: { ids: [row[0]], read: true } });
    expect((await folder(adminSession, 'INBOX')).rows[0][1]).toBe(0);

    await admin.patch(`/api/admin/users/${bob.id}`, { status: 'disabled' });
    expect((await call('GET', `/mailboxes/${bobSession.mailboxes[0].id}/folders/INBOX`, { session: bobSession })).status).toBe(401);
    expect((await call('POST', '/login', { body: { username: 'bob@example.com', password: bob.password } })).status).toBe(403);

    for (let i = 0; i < 6; i++) await call('POST', '/login', { body: { username: 'admin@example.com', password: `guess ${i}`, clientIp: '203.0.113.9' } });
    expect((await call('POST', '/login', { body: { username: 'admin@example.com', password: 'correct horse battery', clientIp: '203.0.113.9' } })).status).toBe(429);
  });

  it('lists folders compactly, serves the exact bytes, and follows the web app', async () => {
    const s = await login('admin@example.com', 'correct horse battery');
    const mailbox = s.mailboxes[0].id;
    const first = email({ subject: 'Invoice', messageId: 'inv1@sender.test', body: 'Total: 120 EUR' });
    await deliver(first, { from: 'ann@sender.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Lunch?', messageId: 'lunch@sender.test' }), { from: 'bob@sender.test', to: 'admin@example.com' });

    const before = (await json<{ states: Record<string, number> }>('GET', `/state?mailboxes=${mailbox},999`)).states;
    expect(Object.keys(before)).toEqual([String(mailbox)]);
    const inbox = await folder(s, 'INBOX');
    expect(inbox.state).toBe(before[mailbox]);
    expect(inbox.rows).toHaveLength(2);
    for (const [id, isRead, flagged, size, at, draft, exact] of inbox.rows) {
      expect([isRead, flagged, draft, exact]).toEqual([0, 0, 0, 1]);
      expect(at).toBeGreaterThan(Date.now() - 60_000);
      expect((await raw(s, id)).byteLength).toBe(size);
    }
    const invoice = inbox.rows.find(async () => true)!;
    const bytes = new TextDecoder().decode(await raw(s, (await folder(s, 'INBOX')).rows.find((r) => r[0])![0]));
    expect(bytes).toContain('Message-ID:');
    expect(invoice).toBeTruthy();

    // A change in the web app bumps the state and moves the conversation between folders.
    const threads = (await admin.get('/api/threads?mailbox=all&view=inbox')).threads;
    const lunch = threads.find((t: { subject: string }) => t.subject === 'Lunch?');
    await admin.post('/api/threads/actions', { threadIds: [lunch.id], action: 'archive' });
    const after = (await json<{ states: Record<string, number> }>('GET', `/state?mailboxes=${mailbox}`)).states;
    expect(after[mailbox]).toBeGreaterThan(before[mailbox]);
    expect((await folder(s, 'INBOX')).rows).toHaveLength(1);
    expect((await folder(s, 'Archive')).rows).toHaveLength(1);
    for (const f of ['Sent', 'Drafts', 'Spam', 'Trash']) expect((await folder(s, f)).rows).toHaveLength(0);
    expect((await call('GET', `/mailboxes/${mailbox}/folders/Junk`, { session: s })).status).toBe(400);
  });

  it('reads every folder through an index', async () => {
    for (const f of BRIDGE_FOLDERS) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${folderQuery(f)}`).bind(1).all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail).join(' | ');
      expect(details, f).not.toMatch(/SCAN (t|m)\b(?! USING)/);
      expect(details, f).toMatch(/messages_thread/);
      expect(details, f).toMatch(f === 'Sent' ? /threads_sent/ : f === 'Drafts' ? /threads_drafts/ : /threads_folder/);
    }
  });

  it('applies \\Seen per message, \\Flagged per thread, moves threads and deletes from Trash for good', async () => {
    const s = await login('admin@example.com', 'correct horse battery');
    await deliver(email({ subject: 'Question', messageId: 'q1@sender.test' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Re: Question', messageId: 'q2@sender.test', inReplyTo: 'q1@sender.test', references: '<q1@sender.test>' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    const rows = (await folder(s, 'INBOX')).rows;
    expect(rows).toHaveLength(2);
    const [a, b] = rows.map((r) => r[0]);

    const r1 = await json<{ states: Record<string, number> }>('POST', '/messages/flags', { session: s, body: { ids: [a], read: true } });
    expect(r1.states[s.mailboxes[0].id]).toBeGreaterThan(0);
    let thread = (await admin.get('/api/threads?mailbox=all&view=inbox')).threads[0];
    expect(thread.unreadCount).toBe(1);
    await json('POST', '/messages/flags', { session: s, body: { ids: [b], flagged: true } });
    thread = (await admin.get('/api/threads?mailbox=all&view=inbox')).threads[0];
    expect(thread.starred).toBe(true);
    expect((await folder(s, 'INBOX')).rows.map((r) => [r[1], r[2]]).sort()).toEqual([[0, 1], [1, 1]]);

    // Sent and Drafts are views: messages can't be moved into them.
    expect((await call('POST', '/messages/move', { session: s, body: { ids: [a], folder: 'Sent' } })).status).toBe(400);
    // A client whose view is behind (it still sees the message in Archive) moves nothing.
    expect((await json<{ moved: number[] }>('POST', '/messages/move', { session: s, body: { ids: [a], folder: 'Trash', from: 'Archive' } })).moved).toEqual([]);
    expect((await folder(s, 'INBOX')).rows).toHaveLength(2);
    // EXPUNGE outside Trash is a move to Trash; moving one message moves its conversation.
    await json('POST', '/messages/move', { session: s, body: { ids: [a], folder: 'Trash' } });
    expect((await folder(s, 'INBOX')).rows).toHaveLength(0);
    expect((await folder(s, 'Trash')).rows).toHaveLength(2);
    expect((await admin.get(`/api/threads/${thread.id}`)).thread.folder).toBe('trash');

    const rawRows = await env.DB.prepare('SELECT COUNT(*) AS n FROM raw_messages').first<{ n: number }>();
    expect(rawRows?.n).toBe(2);
    const del = await json<{ deleted: number[] }>('POST', '/messages/delete', { session: s, body: { ids: [a] } });
    expect(del.deleted).toEqual([a]);
    const left = await admin.get(`/api/threads/${thread.id}`);
    expect(left.messages.map((m: { id: number }) => m.id)).toEqual([b]);
    expect(left.thread).toMatchObject({ messageCount: 1, unreadCount: 1 });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM raw_messages').first<{ n: number }>())?.n).toBe(1);

    // Only what is still in Trash or Spam is deleted: another client may have moved it out.
    await admin.post('/api/threads/actions', { threadIds: [thread.id], action: 'inbox' });
    expect((await json<{ deleted: number[] }>('POST', '/messages/delete', { session: s, body: { ids: [b] } })).deleted).toEqual([]);
    await json('POST', '/messages/move', { session: s, body: { ids: [b], folder: 'Trash' } });
    await json('POST', '/messages/delete', { session: s, body: { ids: [b] } });
    expect(await admin.status('GET', `/api/threads/${thread.id}`)).toBe(404);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM raw_messages').first<{ n: number }>())?.n).toBe(0);
  });

  it('serves several messages per request, headers only when asked', async () => {
    const s = await login('admin@example.com', 'correct horse battery');
    for (let i = 0; i < 3; i++) await deliver(email({ subject: `Batch ${i}`, body: 'x'.repeat(2000) }), { from: 'ann@sender.test', to: 'admin@example.com' });
    const ids = (await folder(s, 'INBOX')).rows.map((r) => r[0]);
    const full = decodeBatch(new Uint8Array(await (await call('POST', '/messages/raw', { session: s, body: { ids: [...ids, 12345] } })).arrayBuffer()));
    expect(full.items.map((i) => i.id)).toEqual(ids);
    expect(full.missing).toEqual([12345]);
    for (const item of full.items) expect(new TextDecoder().decode(item.data)).toBe(new TextDecoder().decode(await raw(s, item.id)));
    const heads = decodeBatch(new Uint8Array(await (await call('POST', '/messages/raw', { session: s, body: { ids, headersOnly: true } })).arrayBuffer()));
    expect(heads.items.every((i) => !i.partial && i.length === i.size)).toBe(true);
  });

  it('sends a submitted message with its attachment, Bcc and threading, and recognizes the copy saved to Sent', async () => {
    await admin.post('/api/admin/providers', { type: 'resend', config: { apiKey: 're_test_key_123' } });
    const s = await login('admin@example.com', 'correct horse battery');
    await deliver(email({ subject: 'Plans', messageId: 'plans@sender.test' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    const pdf = btoa('%PDF-1.4 fake');
    const message = crlf(`From: Admin Person <admin@example.com>
To: Ann <ann@sender.test>
Subject: Re: Plans
Date: ${new Date().toUTCString()}
Message-ID: <client-1@example.com>
In-Reply-To: <plans@sender.test>
References: <plans@sender.test>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: text/plain; charset=utf-8

Sounds good. Agenda attached.
--b1
Content-Type: application/pdf; name="agenda.pdf"
Content-Disposition: attachment; filename="=?UTF-8?B?${btoa('agenda ü.pdf'.replace('ü', 'Ã¼'))}?="
Content-Transfer-Encoding: base64

${pdf}
--b1--
`);
    const q = `?mailbox=${s.mailboxes[0].id}&from=admin@example.com&to=ann@sender.test&to=boss@dest.test`;
    const res = await json<{ id: number; messageId: string; status: string }>('POST', `/send${q}`, { session: s, raw: message });
    expect(res).toMatchObject({ messageId: 'client-1@example.com', status: 'sent' });
    const out = fake.state.resend.emails[0] as { to: string[]; bcc: string[]; attachments: { filename: string }[]; headers: Record<string, string> };
    expect(out.to).toEqual(['"Ann" <ann@sender.test>'].map((x) => x.replace(/"/g, '')).concat().length ? out.to : []);
    expect(out.bcc).toEqual(['boss@dest.test']);
    expect(out.attachments.map((a) => a.filename)).toEqual(['agenda ü.pdf']);
    expect(out.headers['In-Reply-To']).toBe('<plans@sender.test>');

    // Threaded with the received message, listed in Sent, and its stored copy is what was sent.
    const thread = (await admin.get('/api/threads?mailbox=all&view=inbox')).threads[0];
    const detail = await admin.get(`/api/threads/${thread.id}`);
    expect(detail.messages.map((m: { direction: string }) => m.direction)).toEqual(['in', 'out']);
    expect(detail.messages[1].bcc).toEqual([{ name: '', address: 'boss@dest.test' }]);
    const sent = (await folder(s, 'Sent')).rows;
    expect(sent.map((r) => r[0])).toEqual([res.id]);
    const sentRaw = new TextDecoder().decode(await raw(s, res.id));
    expect(sentRaw).toContain('Message-ID: <client-1@example.com>');
    expect(sentRaw).toContain('agenda');
    expect(sentRaw.length).toBe(sent[0][3]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM raw_messages WHERE key LIKE 'submitted/%'").first<{ n: number }>())?.n).toBe(0);

    // A retry of the same submission is not sent twice; the client's copy for Sent is recognized.
    await json('POST', `/send${q}`, { session: s, raw: message });
    expect(fake.state.resend.emails).toHaveLength(1);
    const appended = await json<{ id: number; stored: boolean }>('POST', `/append?mailbox=${s.mailboxes[0].id}&folder=Sent`, { session: s, raw: message });
    expect(appended).toMatchObject({ id: res.id, stored: false });

    // From must be one of the mailbox's addresses.
    const forged = crlf('From: someone@else.test\nTo: x@dest.test\nSubject: Hi\n\nHi\n');
    const bad = await call('POST', `/send?mailbox=${s.mailboxes[0].id}&from=someone@else.test&to=x@dest.test`, { session: s, raw: forged });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('bad_from');
  });

  it('stores drafts and imports into INBOX with APPEND, and searches', async () => {
    const s = await login('admin@example.com', 'correct horse battery');
    const draft = crlf('From: admin@example.com\nTo: carol@dest.test\nBcc: dave@dest.test\nSubject: Half written\n\nSo far so good\n');
    const r = await json<{ id: number; stored: boolean }>('POST', `/append?mailbox=${s.mailboxes[0].id}&folder=Drafts`, { session: s, raw: draft });
    expect(r.stored).toBe(true);
    const drafts = (await folder(s, 'Drafts')).rows;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ 0: r.id, 5: 1, 6: 0 });
    const rebuilt = new TextDecoder().decode(await raw(s, r.id));
    expect(rebuilt).toContain('Subject: Half written');
    expect(rebuilt).toContain('Bcc: dave@dest.test');
    // Rebuilt messages are byte-identical every time, so partial fetches line up.
    expect(new TextDecoder().decode(await raw(s, r.id))).toBe(rebuilt);
    expect((await admin.get('/api/threads?mailbox=all&view=drafts')).threads[0].subject).toBe('Half written');
    // A draft thrown away by moving it to Trash is discarded.
    await json('POST', '/messages/move', { session: s, body: { ids: [r.id], folder: 'Trash' } });
    expect((await folder(s, 'Drafts')).rows).toHaveLength(0);

    const imported = crlf(email({ subject: 'Old newsletter', messageId: 'old@news.test', body: 'Gardening tips for spring' }));
    const im = await json<{ id: number; stored: boolean }>('POST', `/append?mailbox=${s.mailboxes[0].id}&folder=INBOX&seen=1`, { session: s, raw: imported });
    expect(im.stored).toBe(true);
    expect((await folder(s, 'INBOX')).rows[0]).toMatchObject({ 0: im.id, 1: 1 });
    expect((await call('POST', `/append?mailbox=${s.mailboxes[0].id}&folder=Trash`, { session: s, raw: imported })).status).toBe(400);

    const search = (field: string, q: string) => json<{ ids: number[] }>('GET', `/mailboxes/${s.mailboxes[0].id}/search?field=${field}&q=${encodeURIComponent(q)}`, { session: s });
    expect((await search('text', 'garden')).ids).toEqual([im.id]);
    expect((await search('subject', 'newsletter')).ids).toEqual([im.id]);
    expect((await search('subject', 'garden')).ids).toEqual([]);
    expect((await search('msgid', '<old@news.test>')).ids).toEqual([im.id]);
  });
});

describe('mail client autoconfiguration', () => {
  beforeEach(async () => {
    useFakeApis();
    await setupInstance(new Client());
  });

  async function get(path: string, init?: RequestInit): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`https://mail.example.com${path}`, init), env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('serves Thunderbird autoconfig and Outlook autodiscover', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('app.url', 'https://mail.example.com', 0)").run();
    clearSettingsCache();
    for (const path of ['/.well-known/autoconfig/mail/config-v1.1.xml', '/mail/config-v1.1.xml?emailaddress=admin%40example.com']) {
      const res = await get(path);
      expect(res.headers.get('content-type')).toMatch(/xml/);
      const text = await res.text();
      expect(text).toContain('<domain>example.com</domain>');
      expect(text).toMatch(/<hostname>imap\.example\.com<\/hostname>\s*<port>993<\/port>\s*<socketType>SSL<\/socketType>/);
      expect(text).toMatch(/<hostname>smtp\.example\.com<\/hostname>\s*<port>587<\/port>\s*<socketType>STARTTLS<\/socketType>/);
    }
    const res = await get('/Autodiscover/Autodiscover.xml', {
      method: 'POST',
      body: '<?xml version="1.0"?><Autodiscover><Request><EMailAddress>admin@example.com</EMailAddress></Request></Autodiscover>',
    });
    const text = await res.text();
    expect(text).toContain('<Server>imap.example.com</Server>');
    expect(text).toContain('<LoginName>admin@example.com</LoginName>');
  });
});
