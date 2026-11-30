// Mail client autoconfiguration, so adding an address in Thunderbird or Outlook fills in the IMAP
// and SMTP servers by itself:
//   Thunderbird  https://autoconfig.<domain>/mail/config-v1.1.xml and
//                https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml
//   Outlook      https://autodiscover.<domain>/autodiscover/autodiscover.xml (POX, POST or GET)
// These are served on the app's host; for other mail domains, point autoconfig.<domain> and
// autodiscover.<domain> at the app (CNAME, proxied, plus a Worker custom domain or route), which
// bridge/deploy/dns-records.mjs prints. The servers are always the bridge's hosts, whatever host
// the request came in on, because the bridge's certificate only covers those.
import type { Env } from '../env';
import { ensureMigrated } from '../db/migrate';
import { loadSettings } from '../db/settings';
import { all } from '../db/db';
import { APP_NAME, IMAP_PORT, mailAppHost, mailServerHosts, SMTP_PORT_STARTTLS, SMTP_PORT_TLS } from '../../shared/constants';

const AUTOCONFIG_PATHS = new Set(['/mail/config-v1.1.xml', '/.well-known/autoconfig/mail/config-v1.1.xml']);
const AUTODISCOVER_PATH = '/autodiscover/autodiscover.xml';

function xml(text: string): string {
  return text.replace(/[<>&'"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[ch]!);
}

function xmlResponse(body: string): Response {
  return new Response(body, { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' } });
}

export function isDiscoveryPath(pathname: string): boolean {
  const p = pathname.toLowerCase();
  return AUTOCONFIG_PATHS.has(p) || p === AUTODISCOVER_PATH;
}

async function servers(env: Env, req: Request) {
  await ensureMigrated(env.DB);
  const settings = await loadSettings(env.DB);
  const appHost = mailAppHost(settings.appUrl, req.url);
  return mailServerHosts(appHost, env.MAIL_SERVER_HOST);
}

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

export async function discovery(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const hosts = await servers(env, req);
  if (url.pathname.toLowerCase() === AUTODISCOVER_PATH) {
    const text = req.method === 'POST' ? (await req.text()).slice(0, 10_000) : '';
    const found = /<EMailAddress>\s*([^<\s]+)\s*<\/EMailAddress>/i.exec(text)?.[1] ?? url.searchParams.get('email') ?? '';
    const email = EMAIL.test(found) ? found : '';
    const login = email ? `<LoginName>${xml(email)}</LoginName>` : '';
    return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>
      <Protocol>
        <Type>IMAP</Type>
        <Server>${xml(hosts.imap)}</Server>
        <Port>${IMAP_PORT}</Port>
        ${login}
        <DomainRequired>off</DomainRequired>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
      <Protocol>
        <Type>SMTP</Type>
        <Server>${xml(hosts.smtp)}</Server>
        <Port>${SMTP_PORT_TLS}</Port>
        ${login}
        <DomainRequired>off</DomainRequired>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
        <UsePOPAuth>on</UsePOPAuth>
        <SMTPLast>off</SMTPLast>
      </Protocol>
    </Account>
  </Response>
</Autodiscover>
`);
  }
  const domains = await all<{ name: string }>(env.DB, "SELECT name FROM domains WHERE status != 'disabled' ORDER BY name");
  const main = domains[0]?.name ?? hosts.imap.replace(/^imap\./, '');
  const server = (type: 'imap' | 'smtp', host: string, port: number, socket: 'SSL' | 'STARTTLS') => `
    <${type === 'imap' ? 'incomingServer' : 'outgoingServer'} type="${type}">
      <hostname>${xml(host)}</hostname>
      <port>${port}</port>
      <socketType>${socket}</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </${type === 'imap' ? 'incomingServer' : 'outgoingServer'}>`;
  return xmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${xml(main)}">
${domains.map((d) => `    <domain>${xml(d.name)}</domain>`).join('\n')}
    <displayName>${APP_NAME}</displayName>
    <displayShortName>${APP_NAME}</displayShortName>${server('imap', hosts.imap, IMAP_PORT, 'SSL')}${server('smtp', hosts.smtp, SMTP_PORT_TLS, 'SSL')}${server('smtp', hosts.smtp, SMTP_PORT_STARTTLS, 'STARTTLS')}
  </emailProvider>
</clientConfig>
`);
}
