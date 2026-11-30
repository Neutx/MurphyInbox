// IMAP listeners: implicit TLS on 993, and plaintext only on 127.0.0.1 (for tests and local
// checks; never exposed). Connections are limited per IP and in total.
import net from 'node:net';
import tls from 'node:tls';
import { ImapSession } from './session.js';
import { log } from '../log.js';

export class ConnectionLimiter {
  constructor(perIp, total) {
    this.perIp = perIp;
    this.total = total;
    this.byIp = new Map();
    this.count = 0;
  }

  acquire(ip) {
    const n = this.byIp.get(ip) ?? 0;
    if (n >= this.perIp || this.count >= this.total) return false;
    this.byIp.set(ip, n + 1);
    this.count++;
    return true;
  }

  release(ip) {
    const n = (this.byIp.get(ip) ?? 1) - 1;
    if (n > 0) this.byIp.set(ip, n);
    else this.byIp.delete(ip);
    this.count--;
  }
}

function clientIp(socket) {
  return (socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

export function startImap(ctx, { tlsManager, limiter }) {
  const { config } = ctx;
  const sessions = new Set();
  const servers = [];

  const accept = (socket, secure) => {
    const ip = clientIp(socket);
    socket.setKeepAlive(true, 60_000);
    socket.setNoDelay(true);
    if (!limiter.acquire(ip)) {
      socket.end('* BYE Too many connections from your address\r\n');
      log.warn('imap.too_many_connections', { ip });
      return;
    }
    const session = new ImapSession(socket, { ...ctx, secure, ip });
    sessions.add(session);
    socket.once('close', () => {
      sessions.delete(session);
      limiter.release(ip);
    });
    session.start();
  };

  if (config.imapPort) {
    const server = tls.createServer({ ...tlsManager.options, minVersion: 'TLSv1.2' }, (socket) => accept(socket, true));
    // A failed handshake (scanners, wrong protocol) is not worth a log line each.
    server.on('tlsClientError', () => undefined);
    tlsManager.onReload((options) => server.setSecureContext({ ...options, minVersion: 'TLSv1.2' }));
    servers.push(listen(server, config.imapPort, config.bindHost, 'imap'));
  }
  if (config.imapPlainPort) {
    const server = net.createServer((socket) => accept(socket, false));
    servers.push(listen(server, config.imapPlainPort, '127.0.0.1', 'imap-plain'));
  }

  return {
    sessions,
    ready: Promise.all(servers.map((s) => s.ready)),
    servers: servers.map((s) => s.server),
    async close() {
      for (const s of servers) s.server.close();
      for (const session of sessions) session.bye('Server shutting down');
    },
  };
}

function listen(server, port, host, name) {
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      log.info('listening', { service: name, host, port: server.address().port });
      resolve();
    });
  });
  return { server, ready };
}
