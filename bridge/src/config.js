// Configuration comes from environment variables: systemd's EnvironmentFile in production
// (deploy/murphyinbox-bridge.service), `--env <file>` for local runs and tests.
import { readFileSync } from 'node:fs';

// KEY=value lines; # comments; optional surrounding quotes. Variables already set win, so the
// real environment can override the file.
export function loadEnvFile(path, env = process.env) {
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    let value = m[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (env[m[1]] === undefined) env[m[1]] = value;
  }
}

function int(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, got "${raw}"`);
  return n;
}

export function loadConfig(env = process.env) {
  const config = {
    workerUrl: (env.WORKER_URL ?? '').replace(/\/+$/, ''),
    bridgeToken: env.BRIDGE_TOKEN ?? '',
    serverName: env.SERVER_NAME || 'localhost',
    tlsCert: env.TLS_CERT ?? '',
    tlsKey: env.TLS_KEY ?? '',
    // 0 turns a listener off. The plaintext IMAP port only ever binds to 127.0.0.1.
    imapPort: int(env, 'IMAP_PORT', 993),
    imapPlainPort: int(env, 'IMAP_PLAIN_PORT', 0),
    smtpTlsPort: int(env, 'SMTP_TLS_PORT', 465),
    smtpStartTlsPort: int(env, 'SMTP_STARTTLS_PORT', 587),
    bindHost: env.BIND_HOST || '0.0.0.0',
    dataDir: env.DATA_DIR || './data',
    logLevel: env.LOG_LEVEL || 'info',
    pollSeconds: Math.max(int(env, 'POLL_SECONDS', 25), 5),
    cacheMb: int(env, 'CACHE_MB', 64),
    maxConnectionsPerIp: int(env, 'MAX_CONNECTIONS_PER_IP', 20),
    maxConnections: int(env, 'MAX_CONNECTIONS', 500),
    // Matches the Worker's limit for submissions and imports (MAX_SUBMISSION_BYTES).
    maxMessageBytes: int(env, 'MAX_MESSAGE_BYTES', 25 * 1024 * 1024),
  };
  if (!/^https?:\/\//.test(config.workerUrl)) throw new Error('WORKER_URL must be the address of the MurphyInbox Worker, e.g. https://mail.example.com');
  if (config.bridgeToken.length < 16) throw new Error('BRIDGE_TOKEN must be set (at least 16 characters) and match the Worker secret of the same name');
  const tlsNeeded = config.imapPort || config.smtpTlsPort || config.smtpStartTlsPort;
  if (tlsNeeded && (!config.tlsCert || !config.tlsKey)) throw new Error('TLS_CERT and TLS_KEY must point at the certificate and key (PEM)');
  return config;
}
