// End-to-end harness: the real Worker (Vite dev server with the Cloudflare plugin, a fresh local
// D1, external APIs pointed at test/mock/server.ts), set up like a new install, and the bridge on
// localhost ports. Nothing leaves the machine.
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startBridge } from '../../src/index.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const APP = 'http://localhost:5175';
export const MOCK = 'http://127.0.0.1:8790';
// Must match vite.config.ts (e2eVars).
export const BRIDGE_TOKEN = 'e2e-bridge-token-0123456789abcdef';
const ENCRYPTION_KEY = 'e2e-encryption-key-0123456789abcdef0123456789';
// Throwaway credentials for the local test instance only.
export const PASSWORD = 'correct horse battery staple';
export const PORTS = { imap: 19930, imapPlain: 11430, smtpTls: 14650, smtpStartTls: 15870 };

async function up(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    await res.arrayBuffer();
    return res.ok;
  } catch {
    return false;
  }
}

async function waitFor(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await up(url)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up`);
}

export async function startWorld() {
  const children = [];
  if (!(await up(`${MOCK}/github/repos/x/y/releases/latest`))) {
    children.push(spawn(process.execPath, ['test/mock/server.ts'], { cwd: ROOT, stdio: 'ignore' }));
    await waitFor(`${MOCK}/github/repos/x/y/releases/latest`, 20_000);
  }
  await fetch(`${MOCK}/__mock/reset`);
  const state = join(ROOT, '.wrangler', 'bridge-e2e-state');
  rmSync(state, { recursive: true, force: true });
  const vite = spawn(process.execPath, [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', '5175', '--strictPort'], {
    cwd: ROOT,
    stdio: process.env.E2E_VERBOSE ? 'inherit' : 'ignore',
    // Local .env files are the developer's; the test uses only the e2e variables in vite.config.ts.
    env: { ...process.env, OI_E2E: '1', OI_E2E_STATE: state, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false' },
  });
  children.push(vite);
  await waitFor(`${APP}/api/health`, 120_000);
  return {
    async stop() {
      for (const c of children) c.kill();
    },
  };
}

// A browser-like API client: cookies, Origin, and the CSRF header.
export class Web {
  constructor() {
    this.cookies = new Map();
  }

  async request(method, path, body) {
    const headers = { Origin: APP };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (method !== 'GET' && this.cookies.has('oi_csrf')) headers['X-CSRF-Token'] = this.cookies.get('oi_csrf');
    const res = await fetch(APP + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1);
      if (!v || /Max-Age=0/i.test(c)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
    return text ? JSON.parse(text) : {};
  }

  get = (p) => this.request('GET', p);
  post = (p, b = {}) => this.request('POST', p, b);
  del = (p) => this.request('DELETE', p);
}

// Claims the instance as admin@example.com and finishes the domain steps, like the setup page.
export async function setupInstance() {
  const admin = new Web();
  await admin.get('/api/auth/session');
  for (let i = 0; i < 30; i++) {
    const status = await admin.get('/api/setup/status');
    if (status.checks?.worker?.ok) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const { domainId } = await admin.post('/api/setup/claim', { zoneId: 'zone_example', localPart: 'admin', displayName: 'Admin Person', password: PASSWORD, setupKey: ENCRYPTION_KEY });
  for (let i = 0; i < 5; i++) if ((await admin.post(`/api/admin/domains/${domainId}/setup`)).done) break;
  await admin.post('/api/admin/providers', { type: 'resend', config: { apiKey: 're_test_key_123' } });
  return { admin, domainId };
}

export async function deliver(raw, from, to) {
  const res = await fetch(`${APP}/cdn-cgi/local/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: 'POST', body: raw.replace(/\r?\n/g, '\r\n') });
  const text = await res.text();
  if (!res.ok) throw new Error(`deliver -> ${res.status} ${text}`);
}

let n = 0;
export function mail({ from = 'Maya Chen <maya@acme.test>', to = 'admin@example.com', subject, body = 'Hello there.', id, extra = [] }) {
  n++;
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject ?? `Message ${n}`}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${id ?? `e2e-${n}-${Date.now()}@acme.test`}>`,
    'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=acme.test; dmarc=pass header.from=acme.test; spf=pass smtp.mailfrom=maya@acme.test',
    ...extra,
    '',
    body,
    '',
  ].join('\r\n');
}

// RFC 6238, for turning on two-factor sign-in through the API.
export function totp(secret, time = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secret.replace(/=+$/, '')) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
  const mac = createHmac('sha1', key).update(msg).digest();
  const o = mac[mac.length - 1] & 0xf;
  return String((mac.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// A self-signed certificate for localhost, made per run so no key lives in the repository.
let testCert;
function localhostCert() {
  if (testCert && existsSync(testCert.key)) return testCert;
  const dir = mkdtempSync(join(tmpdir(), 'murphyinbox-bridge-tls-'));
  const cert = join(dir, 'localhost.crt');
  const key = join(dir, 'localhost.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  testCert = { cert, key };
  return testCert;
}

export async function startTestBridge(dataDir) {
  rmSync(dataDir, { recursive: true, force: true });
  const tls = localhostCert();
  return startBridge({
    workerUrl: APP,
    bridgeToken: BRIDGE_TOKEN,
    serverName: 'localhost',
    tlsCert: tls.cert,
    tlsKey: tls.key,
    imapPort: PORTS.imap,
    imapPlainPort: PORTS.imapPlain,
    smtpTlsPort: PORTS.smtpTls,
    smtpStartTlsPort: PORTS.smtpStartTls,
    bindHost: '127.0.0.1',
    dataDir,
    logLevel: process.env.E2E_VERBOSE ? 'debug' : 'error',
    pollSeconds: 1,
    cacheMb: 16,
    maxConnectionsPerIp: 50,
    maxConnections: 100,
    maxMessageBytes: 25 * 1024 * 1024,
  });
}
