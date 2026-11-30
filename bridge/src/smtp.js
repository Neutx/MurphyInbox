// SMTP submission (RFC 6409) with smtp-server: 465 with implicit TLS (RFC 8314) and 587 with
// STARTTLS, which must come before AUTH. Only signed-in users can send, and only from addresses of
// mailboxes they may send from (the Worker checks the From header). The message goes through
// MurphyInbox's own send pipeline: provider fallback, quotas, threading, and a copy in Sent.
import { SMTPServer } from 'smtp-server';
import { AuthError } from './auth.js';
import { WorkerError } from './api.js';
import { addressList, parseHeaderFields } from './mime.js';
import { errorText, log } from './log.js';

const MAX_RECIPIENTS = 100;

function smtpError(message, responseCode) {
  const err = new Error(message);
  err.responseCode = responseCode;
  return err;
}

// The mailbox to send from: the one owning the From header's address, else the signed-in one
// (and the Worker refuses the From address with a clear message).
export function mailboxFor(login, raw) {
  const end = raw.indexOf('\r\n\r\n');
  const head = raw.latin1Slice(0, end === -1 ? Math.min(raw.length, 65536) : end + 2);
  const from = parseHeaderFields(head).find((f) => f.lname === 'from');
  const address = from ? addressList(from.value)?.find((a) => a[3] !== null) : null;
  const email = address ? `${address[2]}@${address[3]}`.toLowerCase() : null;
  const match = email && login.mailboxes.find((m) => m.addresses.some((a) => a.address.toLowerCase() === email));
  return match ?? login.mailboxes[0];
}

export function startSmtp(ctx, { tlsManager, limiter }) {
  const { config, auth, api } = ctx;
  const servers = [];

  const options = (secure) => ({
    secure,
    name: config.serverName,
    banner: 'MurphyInbox submission',
    size: config.maxMessageBytes,
    authMethods: ['PLAIN', 'LOGIN'],
    authOptional: false,
    allowInsecureAuth: false,
    disabledCommands: [],
    disableReverseLookup: true,
    logger: false,
    maxClients: config.maxConnections,
    socketTimeout: 5 * 60_000,
    minVersion: 'TLSv1.2',
    ...tlsManager.options,

    onConnect(session, cb) {
      const ip = session.remoteAddress.replace(/^::ffff:/, '');
      if (!limiter.acquire(ip)) return cb(smtpError('Too many connections from your address', 421));
      session.limiterIp = ip;
      cb();
    },

    onClose(session) {
      if (session.limiterIp) limiter.release(session.limiterIp);
    },

    async onAuth(authData, session, cb) {
      const ip = session.remoteAddress.replace(/^::ffff:/, '');
      try {
        const login = await auth.login(authData.username, authData.password, ip, 'smtp');
        cb(null, { user: login });
      } catch (e) {
        if (!(e instanceof AuthError)) return cb(smtpError('Temporary server error', 454));
        await new Promise((r) => setTimeout(r, auth.delayFor(ip)));
        if (e.code === 'rate_limited' || e.code === 'unavailable') return cb(smtpError(e.message, 454));
        if (e.code === 'app_password_required') return cb(smtpError(e.message, 535));
        cb(smtpError('Invalid username or password', 535));
      }
    },

    onMailFrom(_address, session, cb) {
      if (!session.user) return cb(smtpError('Sign in first', 530));
      cb();
    },

    onRcptTo(_address, session, cb) {
      if (session.envelope.rcptTo.length >= MAX_RECIPIENTS) return cb(smtpError(`At most ${MAX_RECIPIENTS} recipients per message`, 452));
      cb();
    },

    onData(stream, session, cb) {
      const chunks = [];
      let size = 0;
      stream.on('data', (c) => {
        size += c.length;
        if (size <= config.maxMessageBytes) chunks.push(c); // past the limit, just drain
      });
      stream.on('error', (e) => cb(e));
      stream.on('end', async () => {
        if (stream.sizeExceeded) return cb(smtpError('Message too large (25 MB at most)', 552));
        const raw = Buffer.concat(chunks);
        const login = session.user;
        const box = mailboxFor(login, raw);
        const to = session.envelope.rcptTo.map((r) => r.address);
        try {
          const res = await api.send({ userId: login.user.id, credential: login.credential, passwordVersion: login.passwordVersion }, box.id, session.envelope.mailFrom?.address ?? '', to, raw);
          if (res.status === 'failed' && !res.retryAt) {
            log.warn('smtp.send_failed', { userId: login.user.id, error: res.error?.slice(0, 200) });
            return cb(smtpError(`Not sent: ${(res.error ?? 'the sending provider refused it').replace(/[\r\n]+/g, ' ').slice(0, 300)}`, 554));
          }
          log.info('smtp.sent', { userId: login.user.id, mailbox: box.id, recipients: to.length, status: res.status });
          cb(null, res.status === 'failed' ? `Queued; MurphyInbox will retry delivery` : `Sent as <${res.messageId}>`);
        } catch (e) {
          if (e instanceof WorkerError) {
            if (e.sessionEnded) auth.forget(login.user.id);
            if (e.temporary) return cb(smtpError('MurphyInbox is not reachable right now; try again shortly', 451));
            const code = e.code === 'bad_from' || e.status === 403 ? 553 : e.status === 413 ? 552 : e.sessionEnded ? 535 : 554;
            return cb(smtpError(e.message.replace(/[\r\n]+/g, ' '), code));
          }
          log.error('smtp.failed', { error: errorText(e) });
          cb(smtpError('Temporary server error', 451));
        }
      });
    },
  });

  for (const [port, secure, name] of [
    [config.smtpTlsPort, true, 'smtp-tls'],
    [config.smtpStartTlsPort, false, 'smtp-starttls'],
  ]) {
    if (!port) continue;
    const server = new SMTPServer(options(secure));
    server.on('error', (e) => log.warn('smtp.error', { error: errorText(e) }));
    tlsManager.onReload((tlsOptions) => server.updateSecureContext(tlsOptions));
    const ready = new Promise((resolve, reject) => {
      server.server.once('error', reject);
      server.listen(port, config.bindHost, () => {
        log.info('listening', { service: name, host: config.bindHost, port: server.server.address().port });
        resolve();
      });
    });
    servers.push({ server, ready });
  }

  return {
    ready: Promise.all(servers.map((s) => s.ready)),
    servers: servers.map((s) => s.server),
    close: () => Promise.all(servers.map((s) => new Promise((r) => s.server.close(r)))),
  };
}
