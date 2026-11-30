// Mail written in a mail app and handed over by the bridge: SMTP submissions (sent through the
// normal pipeline in send.ts) and drafts saved with IMAP APPEND. The submitted MIME is read with
// the same light scanner as inbound mail, its original .eml is kept so attachments stay
// available (they are byte ranges into it, like received mail), and the message is threaded by
// In-Reply-To/References.
import type { Env } from '../env';
import type { AppSettings } from '../db/settings';
import { first } from '../db/db';
import { newId } from '../lib/ids';
import { badRequest, HttpError } from '../lib/errors';
import { scan, type ScanResult } from '../mail/scan';
import { decodeWords } from '../mail/headers';
import { domainOf, normalizeAddress, parseAddressList, type Address } from '../mail/address';
import { buildReferences, newMessageId, normalizeSubject } from '../mail/threading';
import { makeSnippet } from '../mail/html';
import { activeStore } from '../storage';
import { DAY } from '../lib/time';
import { fitBody } from './bodies';
import { findThread, readParsed } from './inbound';
import { cleanList, deliver, fromAddressFor } from './send';
import { bumpState } from './mailboxes';

export interface Submission {
  mailboxId: number;
  userId: number;
  raw: Uint8Array;
  // SMTP envelope recipients. Those not in To or Cc are the Bcc recipients.
  envelopeTo?: string[];
}

export interface SubmitResult {
  id: number;
  threadId: number;
  messageId: string;
  status: string;
  error?: string;
  duplicate?: boolean;
  retryAt?: number | null;
}

function readMessage(raw: Uint8Array): ScanResult {
  try {
    return scan(raw);
  } catch {
    throw badRequest('This message could not be read.', 'unreadable');
  }
}

// An outbound message of this mailbox with this Message-ID from the last day: a client retrying
// a submission, or saving to Sent the copy it just sent (Apple Mail and Thunderbird do).
export async function recentOutbound(db: D1Database, mailboxId: number, messageId: string | null): Promise<{ id: number; thread_id: number; status: string } | null> {
  if (!messageId) return null;
  return first(
    db,
    "SELECT id, thread_id, status FROM messages WHERE mailbox_id = ? AND message_id = ? AND direction = 'out' AND status != 'draft' AND created_at > ? ORDER BY created_at DESC LIMIT 1",
    mailboxId,
    messageId,
    Date.now() - DAY,
  );
}

async function store(env: Env, settings: AppSettings, sub: Submission, mode: 'send' | 'draft'): Promise<SubmitResult> {
  const db = env.DB;
  const s = readMessage(sub.raw);
  const box = await first<{ address: string; display_name: string }>(db, 'SELECT address, display_name FROM mailboxes WHERE id = ?', sub.mailboxId);
  if (!box) throw badRequest('Mailbox not found.');
  const headerFrom = parseAddressList(s.headers.from)[0];
  // A draft may not have a sender yet; a submission must use one of the mailbox's addresses.
  let from: { address: string; displayName: string };
  if (mode === 'send') {
    if (!headerFrom) throw badRequest('The message has no From address.', 'bad_from');
    from = await fromAddressFor(db, sub.mailboxId, headerFrom.address);
  } else {
    from = await fromAddressFor(db, sub.mailboxId, headerFrom?.address ?? box.address).catch(() => ({ address: box.address, displayName: box.display_name }));
  }
  const fromName = headerFrom?.name || from.displayName;
  const p = readParsed(s, from.address);
  const to = cleanList(p.to);
  const cc = cleanList(p.cc);
  let bcc: Address[];
  if (sub.envelopeTo) {
    const visible = new Set([...to, ...cc].map((a) => a.address));
    bcc = cleanList(sub.envelopeTo.map((a) => ({ name: '', address: normalizeAddress(a) })).filter((a) => !visible.has(a.address)));
  } else bcc = cleanList(parseAddressList(s.headers.bcc));
  if (mode === 'send' && !to.length && !cc.length && !bcc.length) throw badRequest('Add at least one recipient.');

  const ownId = p.messageId && p.messageId.length <= 250 ? p.messageId : newMessageId(domainOf(from.address));
  if (mode === 'send') {
    const dup = await recentOutbound(db, sub.mailboxId, ownId);
    if (dup) return { id: dup.id, threadId: dup.thread_id, messageId: ownId, status: dup.status, duplicate: true };
  }

  const subject = p.subject.slice(0, 900);
  const text = p.text;
  const body = fitBody({ subject, fromText: `${fromName} ${from.address}`, toText: [...to, ...cc].map((a) => `${a.name} ${a.address}`).join(', '), text, html: p.html, headers: [] });
  if (body.truncated) throw badRequest('This message is too long to store. Shorten the text or send large content as an attachment.', 'too_long');

  // Keep the original .eml: attachments are byte ranges into it until sending archives a copy.
  const now = Date.now();
  const attachments = s.attachments.map((a) => ({ ...a, id: newId(), filename: a.filename ? decodeWords(a.filename) : '' }));
  const blobs = await activeStore(env, settings);
  let rawKey: string | null = null;
  if (sub.raw.byteLength <= blobs.maxBytes) {
    rawKey = `${mode === 'send' ? 'submitted' : 'drafts'}/${new Date(now).toISOString().slice(0, 7)}/${crypto.randomUUID()}.eml`;
    await blobs.put(rawKey, sub.raw, 'message/rfc822');
  } else if (attachments.length) {
    throw new HttpError(413, 'too_large', 'Messages with attachments over 950 KB need attachment storage. An admin can turn it on in Admin > Integrations > Attachments.');
  }

  const thread = await findThread(db, sub.mailboxId, p);
  const threadId = thread?.id ?? newId();
  const id = newId();
  const refs = buildReferences(p.references, p.inReplyTo, ownId);
  const hasAttachments = attachments.some((a) => !a.inline || !a.contentId);
  const stmts: D1PreparedStatement[] = [];
  if (thread) {
    stmts.push(db.prepare('UPDATE threads SET draft_count = draft_count + 1, updated_at = ? WHERE id = ?').bind(now, threadId));
  } else {
    // A new conversation lives in Archive until someone replies, as in the web app.
    stmts.push(
      db
        .prepare(
          "INSERT INTO threads (id, mailbox_id, folder, subject, subject_norm, snippet, participants, message_count, draft_count, last_message_at, updated_at) VALUES (?, ?, 'archive', ?, ?, ?, ?, 0, 1, ?, ?)",
        )
        .bind(threadId, sub.mailboxId, subject, normalizeSubject(subject), makeSnippet(text), JSON.stringify([{ name: fromName, address: from.address }]), now, now),
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO messages (id, thread_id, mailbox_id, direction, status, message_id, in_reply_to, refs, from_addr, from_name, to_addrs, cc_addrs, bcc_addrs,
           subject, snippet, sent_at, is_read, has_attachments, size, raw_key, raw_store, sent_by, created_at)
         VALUES (?, ?, ?, 'out', 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        threadId,
        sub.mailboxId,
        ownId,
        p.inReplyTo,
        refs.join(' '),
        from.address,
        fromName,
        JSON.stringify(to),
        JSON.stringify(cc),
        JSON.stringify(bcc),
        subject,
        makeSnippet(text),
        now,
        hasAttachments ? 1 : 0,
        sub.raw.byteLength,
        rawKey,
        rawKey ? blobs.kind : null,
        sub.userId,
        now,
      ),
    db.prepare('INSERT INTO message_bodies (message_id, subject, from_text, to_text, text, html) VALUES (?, ?, ?, ?, ?, ?)').bind(id, body.subject, body.fromText, body.toText, body.text, body.html),
  );
  for (const a of attachments) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO attachments (id, message_id, filename, content_type, size, content_id, inline, encoding, byte_offset, byte_length, stored)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(a.id, id, a.filename, a.contentType, a.approxSize, a.contentId, a.inline ? 1 : 0, a.encoding, a.offset, a.length, rawKey ? 1 : 0),
    );
  }
  stmts.push(bumpState(db, sub.mailboxId));
  await db.batch(stmts);

  if (mode === 'draft') return { id, threadId, messageId: ownId, status: 'draft' };
  const result = await deliver(env, settings, id);
  // A retryable failure stays queued (cron retries it), so the mail app can be told it's accepted.
  const retryAt = result.status === 'failed' ? ((await first<{ send_at: number | null }>(db, 'SELECT send_at FROM messages WHERE id = ?', id))?.send_at ?? null) : null;
  return { id, threadId, messageId: ownId, ...result, retryAt };
}

export function submitMessage(env: Env, settings: AppSettings, sub: Submission): Promise<SubmitResult> {
  return store(env, settings, sub, 'send');
}

export function saveDraftFromMime(env: Env, settings: AppSettings, sub: Omit<Submission, 'envelopeTo'>): Promise<SubmitResult> {
  return store(env, settings, sub, 'draft');
}
