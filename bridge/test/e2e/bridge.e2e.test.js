// The bridge against the real Worker, with real clients: imapflow for IMAP, nodemailer for SMTP,
// and Python's imaplib when Python is installed.
//   cd bridge && npm run test:e2e        (E2E_VERBOSE=1 shows the Worker's and bridge's logs)
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { MOCK, PASSWORD, PORTS, Web, deliver, mail, setupInstance, startTestBridge, startWorld, totp } from './harness.js';

let world;
let bridge;
let admin;
let domainId;
const clients = [];

function imap(user, pass, opts = {}) {
  const client = new ImapFlow({
    host: '127.0.0.1',
    port: PORTS.imap,
    secure: true,
    tls: { rejectUnauthorized: false },
    auth: { user, pass },
    logger: false,
    ...opts,
  });
  clients.push(client);
  return client;
}

async function eventually(fn, ms = 15_000) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (Date.now() > until) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

before(async () => {
  world = await startWorld();
  ({ admin, domainId } = await setupInstance());
  bridge = await startTestBridge(join(tmpdir(), `murphyinbox-bridge-e2e-${process.pid}`));
});

after(async () => {
  for (const c of clients) await c.logout().catch(() => c.close());
  await bridge?.close();
  await world?.stop();
});

test('signs in with the account password and lists folders with special-use flags', async () => {
  const client = imap('admin@example.com', PASSWORD);
  await client.connect();
  const folders = await client.list();
  assert.deepEqual(
    folders.map((f) => [f.path, f.specialUse ?? null]),
    [
      ['INBOX', '\\Inbox'],
      ['Sent', '\\Sent'],
      ['Drafts', '\\Drafts'],
      ['Archive', '\\Archive'],
      ['Spam', '\\Junk'],
      ['Trash', '\\Trash'],
    ],
  );
  await assert.rejects(imap('admin@example.com', 'wrong password').connect(), (e) => e.authenticationFailed === true);
  await client.logout();
});

test('requires an app password once two-factor is on', async () => {
  const bob = await admin.post('/api/admin/users', { name: 'Bob Builder', role: 'member', newMailbox: { localPart: 'bob', domainId } });
  const web = new Web();
  await web.get('/api/auth/session');
  await web.post('/api/auth/login', { email: 'bob@example.com', password: bob.password });
  await web.post('/api/account/password', { next: 'bobs new password 1' });
  // The account password works while two-factor is off.
  const before2fa = imap('bob@example.com', 'bobs new password 1');
  await before2fa.connect();
  assert.equal((await before2fa.status('INBOX', { messages: true })).messages, 0);

  // Turning two-factor on ends sessions signed in with the account password...
  const { secret } = await web.post('/api/account/2fa/setup');
  await web.post('/api/account/2fa/enable', { code: totp(secret) });
  await eventually(() => assert.rejects(before2fa.status('INBOX', { messages: true })));
  // ...and new sign-ins with it are refused with a pointer to app passwords.
  const refused = imap('bob@example.com', 'bobs new password 1');
  await assert.rejects(refused.connect(), (e) => e.authenticationFailed === true && /app password/i.test(e.responseText ?? e.message));

  const { password } = await web.post('/api/account/app-passwords', { name: 'Test laptop' });
  const withApp = imap('bob@example.com', password);
  await withApp.connect();
  const status = await withApp.status('INBOX', { messages: true });
  assert.equal(status.messages, 0);
  await withApp.logout();
});

test('reads, flags, moves and deletes in sync with the web app, and IDLE hears new mail', async () => {
  const raw = mail({ subject: 'Quarterly plan', id: 'plan-1@acme.test', body: 'Here is the plan.\r\nSee you Monday.' });
  await deliver(raw, 'maya@acme.test', 'admin@example.com');

  const client = imap('admin@example.com', PASSWORD);
  await client.connect();
  let lock = await client.getMailboxLock('INBOX');
  try {
    assert.equal(client.mailbox.exists, 1);
    const msg = await client.fetchOne('*', { uid: true, envelope: true, bodyStructure: true, source: true, flags: true, size: true });
    assert.equal(msg.envelope.subject, 'Quarterly plan');
    assert.deepEqual(msg.envelope.from, [{ name: 'Maya Chen', address: 'maya@acme.test' }]);
    assert.equal(msg.envelope.messageId, '<plan-1@acme.test>');
    assert.equal(msg.bodyStructure.type, 'text/plain');
    assert.equal(msg.source.toString(), raw);
    assert.equal(msg.size, Buffer.byteLength(raw));
    assert.equal(msg.flags.has('\\Seen'), false);
    const part = await client.fetchOne('*', { bodyParts: ['1'] });
    assert.equal(part.bodyParts.get('1').toString(), 'Here is the plan.\r\nSee you Monday.\r\n');

    // \Seen reaches the web app.
    await client.messageFlagsAdd({ uid: msg.uid }, ['\\Seen'], { uid: true });
    const inbox = await admin.get('/api/threads?mailbox=all&view=inbox');
    assert.equal(inbox.threads[0].unreadCount, 0);

    // ...and a change in the web app reaches the client.
    await admin.post('/api/threads/actions', { threadIds: [inbox.threads[0].id], action: 'star' });
    await eventually(async () => {
      await client.noop();
      const again = await client.fetchOne('*', { flags: true });
      assert.equal(again.flags.has('\\Flagged'), true);
    });
  } finally {
    lock.release();
  }

  // IDLE: a second connection sits in INBOX and hears the new message.
  const watcher = imap('admin@example.com', PASSWORD);
  await watcher.connect();
  await watcher.mailboxOpen('INBOX');
  const heard = new Promise((resolve) => watcher.on('exists', (data) => resolve(data)));
  await new Promise((r) => setTimeout(r, 500));
  await deliver(mail({ subject: 'Breaking news', id: 'news-1@acme.test' }), 'maya@acme.test', 'admin@example.com');
  const exists = await Promise.race([heard, new Promise((_, reject) => setTimeout(() => reject(new Error('no EXISTS within 15 s')), 15_000))]);
  assert.equal(exists.count, 2);
  await watcher.logout();

  // MOVE to Archive moves the conversation in the web app.
  lock = await client.getMailboxLock('INBOX');
  try {
    const { uid } = await client.fetchOne('1', { uid: true });
    const moved = await client.messageMove({ uid }, 'Archive', { uid: true });
    assert.ok(moved.uidMap?.size === 1);
    assert.equal(client.mailbox.exists, 1);
  } finally {
    lock.release();
  }
  const archived = await admin.get('/api/threads?mailbox=all&view=archive');
  assert.deepEqual(archived.threads.map((t) => t.subject), ['Quarterly plan']);

  // Delete: to Trash, then EXPUNGE in Trash deletes for good.
  lock = await client.getMailboxLock('Archive');
  try {
    await client.messageMove('1:*', 'Trash');
  } finally {
    lock.release();
  }
  lock = await client.getMailboxLock('Trash');
  try {
    assert.equal(client.mailbox.exists, 1);
    await client.messageDelete('1:*');
    assert.equal(client.mailbox.exists, 0);
  } finally {
    lock.release();
  }
  assert.equal((await admin.get('/api/threads?mailbox=all&view=trash')).threads.length, 0);
  assert.equal((await admin.get('/api/search?q=quarterly')).threads.length, 0);
  await client.logout();
});

test('SEARCH, APPEND to Drafts and multipart structure', async () => {
  const boundary = 'e2e-mixed';
  const raw = [
    'From: Maya Chen <maya@acme.test>',
    'To: admin@example.com',
    'Subject: Contract attached',
    `Date: ${new Date().toUTCString()}`,
    'Message-ID: <contract-1@acme.test>',
    'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=acme.test; dmarc=pass header.from=acme.test; spf=pass smtp.mailfrom=maya@acme.test',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Please sign the contract.',
    `--${boundary}`,
    'Content-Type: application/pdf; name="contract.pdf"',
    'Content-Disposition: attachment; filename="contract.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4 e2e').toString('base64'),
    `--${boundary}--`,
    '',
  ].join('\r\n');
  await deliver(raw, 'maya@acme.test', 'admin@example.com');
  const client = imap('admin@example.com', PASSWORD);
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const found = await client.search({ subject: 'contract' }, { uid: true });
    assert.equal(found.length, 1);
    const msg = await client.fetchOne(String(found[0]), { bodyStructure: true, source: true }, { uid: true });
    assert.equal(msg.bodyStructure.type, 'multipart/mixed');
    assert.deepEqual(
      msg.bodyStructure.childNodes.map((c) => [c.part, c.type, c.dispositionParameters?.filename ?? null]),
      [
        ['1', 'text/plain', null],
        ['2', 'application/pdf', 'contract.pdf'],
      ],
    );
    assert.equal(msg.source.toString(), raw);
    const pdf = await client.download(String(found[0]), '2', { uid: true });
    const chunks = [];
    for await (const c of pdf.content) chunks.push(c);
    assert.equal(Buffer.concat(chunks).toString(), '%PDF-1.4 e2e');
    assert.deepEqual(await client.search({ seen: false, from: 'maya', body: 'sign' }, { uid: true }), found);
    assert.equal((await client.search({ from: 'maya' }, { uid: true })).length, 2);
  } finally {
    lock.release();
  }

  const appended = await client.append('Drafts', 'From: admin@example.com\r\nTo: carol@dest.test\r\nSubject: Draft from a mail app\r\n\r\nNot finished yet\r\n', ['\\Draft']);
  assert.ok(appended.uid > 0);
  const drafts = await admin.get('/api/threads?mailbox=all&view=drafts');
  assert.ok(drafts.threads.some((t) => t.subject === 'Draft from a mail app'));
  await client.logout();
});

test('sends through SMTP on 587 with STARTTLS, with Bcc, and the message lands in Sent', async () => {
  const transport = nodemailer.createTransport({
    host: '127.0.0.1',
    port: PORTS.smtpStartTls,
    secure: false,
    requireTLS: true,
    tls: { rejectUnauthorized: false },
    auth: { user: 'admin@example.com', pass: PASSWORD },
  });
  const info = await transport.sendMail({
    from: 'Admin Person <admin@example.com>',
    to: 'Ann <ann@dest.test>',
    bcc: 'boss@dest.test',
    subject: 'Sent from a mail app',
    text: 'Hello from SMTP.',
    attachments: [{ filename: 'notes.txt', content: 'some notes' }],
  });
  assert.match(info.response, /^250 /);
  const state = await (await fetch(`${MOCK}/__mock/state`)).json();
  const out = state.resend.emails.at(-1);
  assert.equal(out.subject, 'Sent from a mail app');
  assert.deepEqual(out.bcc, ['boss@dest.test']);
  assert.deepEqual(out.attachments.map((a) => a.filename), ['notes.txt']);

  // Unauthenticated relay and a forged From are refused.
  const anonymous = nodemailer.createTransport({ host: '127.0.0.1', port: PORTS.smtpStartTls, secure: false, requireTLS: true, tls: { rejectUnauthorized: false } });
  await assert.rejects(anonymous.sendMail({ from: 'admin@example.com', to: 'x@dest.test', subject: 'x', text: 'x' }), /530|auth/i);
  const forged = nodemailer.createTransport({ host: '127.0.0.1', port: PORTS.smtpTls, secure: true, tls: { rejectUnauthorized: false }, auth: { user: 'admin@example.com', pass: PASSWORD } });
  await assert.rejects(forged.sendMail({ from: 'ceo@other.test', to: 'x@dest.test', subject: 'x', text: 'x' }), /553/);

  const client = imap('admin@example.com', PASSWORD);
  await client.connect();
  const lock = await client.getMailboxLock('Sent');
  try {
    const msg = await client.fetchOne('*', { envelope: true, source: true });
    assert.equal(msg.envelope.subject, 'Sent from a mail app');
    // The stored copy is what the provider was given, so it has no Bcc header to leak.
    assert.equal(msg.envelope.messageId, info.messageId);
    assert.doesNotMatch(msg.source.toString(), /boss@dest\.test/);
    // Clients save their own copy to Sent after sending; it isn't filed twice.
    await client.append('Sent', `Message-ID: ${info.messageId}\r\nFrom: admin@example.com\r\nSubject: Sent from a mail app\r\n\r\nHello from SMTP.\r\n`, ['\\Seen']);
    assert.equal((await client.status('Sent', { messages: true })).messages, 1);
  } finally {
    lock.release();
  }
  await client.logout();
});

const hasPython = spawnSync('python', ['--version']).status === 0;

test("Python's imaplib can use it too", { skip: !hasPython && 'Python is not installed' }, async () => {
  const script = `
import imaplib
m = imaplib.IMAP4('127.0.0.1', ${PORTS.imapPlain})
print(m.login('admin@example.com', ${JSON.stringify(PASSWORD)})[0])
print(m.list()[1][0].decode())
typ, data = m.select('INBOX')
print(typ, data[0].decode())
typ, data = m.search(None, 'ALL')
print('search', data[0].decode())
typ, data = m.fetch(data[0].split()[-1], '(FLAGS RFC822.SIZE BODY.PEEK[HEADER.FIELDS (SUBJECT)])')
print(data[0][0].decode().split(' (')[0], data[0][1].decode().strip())
print(m.logout()[0])
`;
  // Asynchronously: the bridge runs in this process and must keep answering.
  const { stdout: out } = await promisify(execFile)('python', ['-I', '-c', script], { encoding: 'utf8', timeout: 30_000 });
  const lines = out.trim().split(/\r?\n/);
  assert.equal(lines[0], 'OK');
  assert.match(lines[1], /\(\\HasNoChildren\) "\/" INBOX/);
  assert.match(lines[2], /^OK \d+$/);
  assert.match(lines[3], /^search [\d ]+$/);
  assert.match(lines[4], /^\d+ Subject: /);
  assert.equal(lines[5], 'BYE');
  console.log(out);
});
