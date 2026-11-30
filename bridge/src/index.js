// murphyinbox-bridge: IMAP and SMTP for mail apps, in front of a MurphyInbox Worker.
//   node src/index.js [--env /path/to/bridge.env]
// See bridge/README.md and bridge/deploy/ for running it on a small VM.
import { pathToFileURL } from 'node:url';
import { loadConfig, loadEnvFile } from './config.js';
import { errorText, log, setLogLevel } from './log.js';
import { WorkerClient } from './api.js';
import { UidStore } from './store.js';
import { AuthService } from './auth.js';
import { MailCache } from './imap/mailcache.js';
import { Fetcher } from './imap/fetcher.js';
import { StatePoller } from './poller.js';
import { TlsManager } from './tls.js';
import { ConnectionLimiter, startImap } from './imap/server.js';
import { startSmtp } from './smtp.js';

export async function startBridge(config) {
  setLogLevel(config.logLevel);
  const api = new WorkerClient({ url: config.workerUrl, token: config.bridgeToken });
  const store = new UidStore(config.dataDir);
  const cache = new MailCache({ api, store });
  const fetcher = new Fetcher({ api, cache, maxBytes: config.cacheMb * 1024 * 1024 });
  const poller = new StatePoller({ api, cache, intervalMs: config.pollSeconds * 1000 });
  const auth = new AuthService(api);
  const tlsManager = config.tlsCert ? new TlsManager(config.tlsCert, config.tlsKey) : { options: {}, onReload() {}, watch() {}, unwatch() {}, reload() {} };
  const limiter = new ConnectionLimiter(config.maxConnectionsPerIp, config.maxConnections);
  const ctx = { config, api, store, cache, fetcher, poller, auth };

  const imap = startImap(ctx, { tlsManager, limiter });
  const smtp = startSmtp(ctx, { tlsManager, limiter });
  await Promise.all([imap.ready, smtp.ready]);
  poller.start();
  tlsManager.watch();

  // Housekeeping, and a line an operator can watch to see the request budget being spent.
  const housekeeping = setInterval(() => {
    cache.sweep(30 * 60_000);
    auth.sweep();
    store.pruneSizes(90 * 86_400_000);
    log.info('stats', { sessions: imap.sessions.size, watched: poller.refs.size, workerRequests: api.requests, listings: cache.listings, polls: poller.polls });
  }, 10 * 60_000);
  housekeeping.unref();

  return {
    ctx,
    imap,
    smtp,
    tlsManager,
    async close() {
      clearInterval(housekeeping);
      poller.stop();
      tlsManager.unwatch();
      await imap.close();
      await Promise.race([smtp.close(), new Promise((r) => setTimeout(r, 5000))]);
      store.close();
    },
  };
}

async function main() {
  const i = process.argv.indexOf('--env');
  if (i !== -1) loadEnvFile(process.argv[i + 1]);
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    log.error('config.invalid', { error: errorText(e) });
    process.exit(2);
  }
  const bridge = await startBridge(config);
  process.on('SIGHUP', () => bridge.tlsManager.reload('SIGHUP'));
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    log.info('stopping', { signal });
    const force = setTimeout(() => process.exit(0), 10_000);
    force.unref();
    await bridge.close().catch((e) => log.error('stop.failed', { error: errorText(e) }));
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', (e) => log.error('unhandled_rejection', { error: errorText(e) }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    log.error('start.failed', { error: errorText(e) });
    process.exit(1);
  });
}
