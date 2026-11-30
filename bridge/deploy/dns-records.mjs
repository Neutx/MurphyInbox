#!/usr/bin/env node
// DNS records for murphyinbox-bridge, created in Cloudflare through the API.
//
// Usage:
//   node bridge/deploy/dns-records.mjs --ip 203.0.113.10 --main murphylabs.org \
//     [--domain otherdomain.com ...] [--app-host mail.murphylabs.org] [--apply] [--force]
//
//   --ip        public IPv4 of the bridge VM
//   --main      zone that hosts imap.<main> and smtp.<main>
//   --domain    extra mail domains (repeatable); each gets SRV + autoconfig records
//   --app-host  where autoconfig.<domain> points (default mail.<main>, the Worker)
//   --apply     create the missing records (default is a dry run that only prints a table)
//   --force     overwrite same-type records whose content differs (default: report them)
//
// Env: CF_API_TOKEN, an API token with Zone:DNS Edit (and Zone:Read) on the zones involved.
// Without a token the script only prints the planned records. Node >= 22, no dependencies.

import { parseArgs } from 'node:util';
import { isIPv4 } from 'node:net';

const API = 'https://api.cloudflare.com/client/v4';

const USAGE = `Usage: node bridge/deploy/dns-records.mjs --ip <ipv4> --main <zone> [--domain <d> ...]
       [--app-host <host>] [--apply] [--force]
Env: CF_API_TOKEN (Zone:DNS Edit). Default is a dry run.`;

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      ip: { type: 'string' },
      main: { type: 'string' },
      domain: { type: 'string', multiple: true, default: [] },
      'app-host': { type: 'string' },
      apply: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }));
} catch (err) {
  console.error(`${err.message}\n\n${USAGE}`);
  process.exit(2);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const host = (s) => String(s ?? '').trim().toLowerCase().replace(/\.$/, '');
const ip = String(args.ip ?? '').trim();
const main = host(args.main);
if (!isIPv4(ip) || !main) {
  console.error(`--ip <ipv4> and --main <zone> are required.\n\n${USAGE}`);
  process.exit(2);
}
const appHost = host(args['app-host'] ?? `mail.${main}`);
const mailDomains = [...new Set([main, ...args.domain.map(host)])].filter(Boolean);
const token = process.env.CF_API_TOKEN;
if (args.apply && !token) {
  console.error('--apply needs CF_API_TOKEN (an API token with Zone:DNS Edit).');
  process.exit(2);
}

// ---- The records we want -------------------------------------------------------------
// imap/smtp must be "DNS only": Cloudflare's proxy only carries HTTP(S), so a proxied
// record would send IMAP/SMTP clients to Cloudflare's edge, which drops the connection.
// SRV records (RFC 6186, with RFC 8314's implicit-TLS _submissions) let clients that do
// DNS-based discovery find the servers for every mail domain. autoconfig.<d> is proxied
// so Thunderbird's autoconfig request reaches the Worker over HTTPS.
const wanted = [
  { zone: main, type: 'A', name: `imap.${main}`, content: ip, proxied: false },
  { zone: main, type: 'A', name: `smtp.${main}`, content: ip, proxied: false },
];
for (const d of mailDomains) {
  const srv = (service, port, target) => ({
    zone: d, type: 'SRV', name: `${service}._tcp.${d}`,
    data: { priority: 0, weight: 1, port, target },
  });
  wanted.push(
    srv('_imaps', 993, `imap.${main}`),
    srv('_submissions', 465, `smtp.${main}`),
    srv('_submission', 587, `smtp.${main}`),
    { zone: d, type: 'CNAME', name: `autoconfig.${d}`, content: appHost, proxied: true },
  );
}

const display = (r) =>
  r.type === 'SRV' ? `${r.data.priority} ${r.data.weight} ${r.data.port} ${r.data.target}` : r.content;

// The body Cloudflare expects. ttl 1 means "automatic".
const body = (r) =>
  r.type === 'SRV'
    ? { type: 'SRV', name: r.name, ttl: 1, data: r.data }
    : { type: r.type, name: r.name, content: r.content, ttl: 1, proxied: r.proxied };

// ---- Cloudflare API ------------------------------------------------------------------
async function cf(method, path, payload) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.success) {
    const why = (json.errors ?? []).map((e) => `${e.code}: ${e.message}`).join('; ') || res.statusText;
    throw new Error(`${method} ${path} -> HTTP ${res.status} ${why}`);
  }
  return json.result;
}

// A mail domain may be a subdomain of a zone, so walk up the labels until a zone matches.
const zoneCache = new Map();
async function zoneId(name) {
  if (!zoneCache.has(name)) {
    zoneCache.set(name, (async () => {
      const labels = name.split('.');
      for (let i = 0; i < labels.length - 1; i++) {
        const candidate = labels.slice(i).join('.');
        const zones = await cf('GET', `/zones?name=${encodeURIComponent(candidate)}`);
        if (zones.length) return zones[0].id;
      }
      throw new Error(`no Cloudflare zone found for ${name} (does the token have access?)`);
    })());
  }
  return zoneCache.get(name);
}

const sameTarget = (a, b) => host(a) === host(b);

// Does an existing Cloudflare record already say what we want?
function matches(existing, want) {
  if (existing.type !== want.type) return false;
  if (want.type === 'SRV') {
    const d = existing.data ?? {};
    return Number(existing.priority ?? d.priority) === want.data.priority
      && Number(d.weight) === want.data.weight
      && Number(d.port) === want.data.port
      && sameTarget(d.target, want.data.target);
  }
  return sameTarget(existing.content, want.content) && Boolean(existing.proxied) === want.proxied;
}

async function reconcile(want) {
  const zid = await zoneId(want.zone);
  const existing = await cf('GET', `/zones/${zid}/dns_records?name=${encodeURIComponent(want.name)}&per_page=100`);
  if (existing.some((e) => matches(e, want))) return 'exists';

  // A CNAME cannot share its name with any other record, and an A record cannot sit next to
  // a CNAME. Those need a human decision, so they are never overwritten, even with --force.
  const blocking = existing.filter((e) =>
    want.type === 'CNAME' ? e.type !== 'CNAME' : e.type === 'CNAME');
  if (blocking.length) {
    return `CONFLICT: ${blocking.map((e) => `${e.type} ${e.content}`).join(', ')} (fix by hand)`;
  }
  // SRV names may legitimately hold several records (other servers), so for SRV we only add;
  // for A/CNAME a same-type record with other content is a conflict.
  const sameType = want.type === 'SRV' ? [] : existing.filter((e) => e.type === want.type);
  if (sameType.length) {
    const old = sameType.map((e) => `${e.content}${e.proxied ? ' (proxied)' : ' (DNS only)'}`).join(', ');
    if (!args.force) return `CONFLICT: has ${old} (use --force to overwrite)`;
    if (!args.apply) return `would update (was ${old})`;
    await cf('PUT', `/zones/${zid}/dns_records/${sameType[0].id}`, body(want));
    return `updated (was ${old})`;
  }
  if (!args.apply) return 'would create';
  await cf('POST', `/zones/${zid}/dns_records`, body(want));
  return 'created';
}

// ---- Run -----------------------------------------------------------------------------
const rows = [];
let failed = false;
for (const want of wanted) {
  let status = 'planned (no CF_API_TOKEN, not checked)';
  if (token) {
    try {
      status = await reconcile(want);
    } catch (err) {
      status = `ERROR: ${err.message}`;
    }
  }
  if (/^(CONFLICT|ERROR)/.test(status)) failed = true;
  const proxy = want.type === 'SRV' ? '-' : want.proxied ? 'proxied' : 'DNS only';
  rows.push([want.type, want.name, display(want), proxy, status]);
}

const header = ['TYPE', 'NAME', 'CONTENT', 'PROXY', 'STATUS'];
const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
const line = (cols) => cols.map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
console.log(args.apply ? 'Applying DNS records:\n' : 'Dry run (add --apply to create):\n');
console.log(line(header));
console.log(line(widths.map((w) => '-'.repeat(w))));
for (const r of rows) console.log(line(r));

// Worker routes and autodiscover are suggestions only: they belong to the Worker's config.
console.log(`
Notes:
- imap.${main} and smtp.${main} must stay "DNS only"; the bridge's certificate covers them.
- autoconfig.<domain> only works if the Worker handles that hostname. Add a route per domain
  to wrangler.jsonc, e.g.
${mailDomains.map((d) => `    { "pattern": "autoconfig.${d}/*", "zone_name": "${d}" },`).join('\n')}
  (a Workers Custom Domain also works, but it creates its own DNS record, so do not create the
  CNAME above for it). The Worker must also run for /mail/config-v1.1.xml, not serve assets.
- Outlook looks for autodiscover.<domain> the same way. Suggested, not created here:
${mailDomains.map((d) => `    CNAME autodiscover.${d} -> ${appHost} (proxied) + route "autodiscover.${d}/*"`).join('\n')}`);

process.exit(failed ? 1 : 0);
