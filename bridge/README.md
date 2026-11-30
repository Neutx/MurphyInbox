# murphyinbox-bridge

IMAP and SMTP for MurphyInbox, so the Gmail app, Outlook, Apple Mail, Thunderbird and any other
mail app can read and send your mail. Cloudflare Workers can't accept raw TCP connections, so
this small Node service runs on a VM (an Oracle Cloud Always Free instance is plenty) and talks to
your Worker over HTTPS. It stores no mail: D1 stays the only copy, and everything you do in a mail
app shows up in the web app and the other way round.

```
mail app ──IMAP 993 / SMTP 465, 587──▶ bridge (VM) ──HTTPS /api/bridge/*──▶ Worker ──▶ D1
```

## Deploy

1. **DNS.** Point `imap.<domain>` and `smtp.<domain>` at the VM's public IP with A records set to
   *DNS only* (Cloudflare's proxy can't carry IMAP or SMTP). `node bridge/deploy/dns-records.mjs
   --ip <vm-ip> --main <domain>` prints these, the RFC 6186 SRV records and the autoconfig CNAMEs
   for every mail domain; add `--apply` with `CF_API_TOKEN` set to create them.
2. **VM.** On Ubuntu 24.04, from a checkout of this repository:
   `sudo bash bridge/deploy/install.sh --domain <domain> --email <you@domain>`.
   It installs Node 24, creates the `murphybridge` service user, adds a swap file on small VMs,
   opens 80/465/587/993 in the host firewall (Oracle's images reject everything but SSH), gets a
   Let's Encrypt certificate for both hosts with `certbot --standalone`, and starts the
   `murphyinbox-bridge` systemd service. It is safe to run again to upgrade.
   Also open the same ports in the instance's VCN security list or NSG in the Oracle Cloud console.
3. **Worker.** Give the Worker the same token the installer wrote to
   `/etc/murphyinbox-bridge/bridge.env`: `npx wrangler secret put BRIDGE_TOKEN`, then redeploy.
   Without that secret the Worker's bridge API doesn't exist.

Settings live in `/etc/murphyinbox-bridge/bridge.env` (see [bridge.env.example](bridge.env.example)).
Certificates renew through certbot's timer; its deploy hook copies them for the service user and
reloads the bridge (SIGHUP), which also notices changed files by itself.

Check it: `openssl s_client -connect imap.<domain>:993 -quiet`, then `a1 CAPABILITY`. Logs:
`journalctl -u murphyinbox-bridge -f`. Every 10 minutes it logs a `stats` line with its sessions
and the Worker requests it has made.

## How mail maps to IMAP

| IMAP folder | What it shows |
| --- | --- |
| INBOX, Archive | Received messages of conversations in that folder |
| Sent | Messages you sent, from conversations outside Spam and Trash |
| Drafts | Every draft |
| Spam, Trash | Every message of conversations in that folder, sent ones included |

Your replies appear in Sent rather than in INBOX next to the message they answer, as with Gmail's
IMAP; mail apps that show conversations bring them together.

- **Folders belong to conversations.** Moving, archiving or deleting one message moves its whole
  conversation, and a star (`\Flagged`) shows on every message of the conversation. Read state
  (`\Seen`) is per message.
- **Deleting.** Mail apps mark messages `\Deleted` and then expunge them. In Trash and Spam that
  deletes them for good; in Drafts it discards the draft; anywhere else it moves them to Trash.
  `\Deleted` marks are kept per connection until then.
- **COPY moves.** A message can't be in two folders, so copying one moves its conversation.
  Messages can't be put into Sent or Drafts; INBOX and Archive accept new messages (APPEND
  imports them), Drafts stores drafts, and the copy mail apps save to Sent after sending is
  recognized and not filed twice.
- **Fixed folders.** Creating, renaming and deleting folders isn't supported; use labels in the
  web app.
- **Drafts edited in the web app** reappear in mail apps as a new message (IMAP messages never
  change), and are rebuilt from their parts, as are messages too large to keep whole in text-only
  storage.

### One account per address

Sign in with a mailbox's address to see that mailbox. Other mailboxes you belong to (shared
inboxes, other domains) are added as separate accounts in the mail app, with the same password.
They are not shown as extra folders inside one account, because mail apps take the account's
address as the sender of every reply: a reply to a message in a shared inbox would go out from
your own address. Separate accounts also get their own Sent and Drafts, and phones notify for
each one's INBOX. Over SMTP you can still send from any address you're allowed to send from; the
From address picks the mailbox.

### UIDs

MurphyInbox message ids are too large for IMAP UIDs, so the bridge numbers each folder itself
and keeps that in `DATA_DIR/bridge.sqlite`: a message gets the next UID when it appears in a
folder and loses it when it leaves. UIDVALIDITY is set when a folder is first seen and only
changes if that file is lost, which makes mail apps download the folder again. Back it up or
don't, it's small and rebuildable.

## Staying inside the free tier

Workers allow 100,000 requests a day and D1 5 million row reads. The bridge spends them like this:

- **One state poll** for every mailbox with a connected app, every 25 seconds while any app is
  connected: about 3,500 requests a day, whatever the number of apps. IDLE clients hear new mail
  through it within ~25 seconds.
- **Folder listings** only when a mailbox's state counter moved, shared by every app on that
  folder, and for big folders at most every 50 ms per message (an Inbox of 500 messages: 25 s;
  20,000 messages: 15 minutes). A listing reads about two D1 rows per message in the folder.
- **Messages** are fetched many per request (headers only when that's all an app asked for) and
  kept in a 64 MB cache.
- **Sign-ins** are remembered for 5 minutes, so reconnecting apps don't each ask the Worker.

For 5 mailboxes with 3 apps keeping IDLE open and ~40 changes per mailbox a day, expect roughly
5,000–6,000 Worker requests a day. A first sync of a large mailbox costs about one request per
20–50 messages, once.

## Development

```sh
cd bridge
npm install
npm test              # unit tests: MIME structure, IMAP parsing, SEARCH
npm run test:e2e      # the Worker (Vite dev server) and the bridge on localhost, with imapflow,
                      # nodemailer and Python's imaplib as clients
```

Run it against a local Worker with an env file (`node src/index.js --env bridge.env`). With
`IMAP_PLAIN_PORT=1143` it also listens without TLS on 127.0.0.1, for poking at it with
`python -c "import imaplib; ..."` or `telnet`.
