// What the IMAP bridge (bridge/) needs from D1: compact folder listings, raw messages, and the
// IMAP actions mapped onto MurphyInbox's thread model. IMAP sees six folders:
//   INBOX, Archive  received messages of threads in that folder (your replies live in Sent, as
//                   with Gmail's IMAP, so threading clients don't show each reply twice)
//   Spam, Trash     every message of threads in that folder, sent ones included, so moving a
//                   sent message to Trash really takes it out of Sent
//   Sent            sent messages of threads outside Spam and Trash
//   Drafts          every draft
// Folders belong to threads, so moving one message moves its whole conversation.
import type { Env } from '../env';
import type { AppSettings } from '../db/settings';
import { all, first, placeholders } from '../db/db';
import { parseJson } from '../lib/json';
import { badRequest } from '../lib/errors';
import { storeFor } from '../storage';
import { buildMime, formatAddressHeader } from '../mail/mime';
import type { Address } from '../mail/address';
import type { BridgeFolder } from '../../shared/schemas';
import { attachmentBytes } from './send';

// Statuses of a sent message. 'sending' is left out: its stored copy changes when it finishes.
const SENT = "('sent', 'delivered', 'bounced', 'complained')";

// One indexed query per folder (threads_folder, threads_sent or threads_drafts, then
// messages_thread). Received mail carries its arrival time, sent mail its send time.
const LIST_COLUMNS = `m.id, m.is_read, t.starred, m.size, CASE WHEN m.direction = 'in' THEN m.created_at ELSE m.sent_at END AS at,
  m.status = 'draft' AS draft, (m.raw_key IS NOT NULL AND m.status != 'draft') AS exact`;

// The index is named, not left to the planner: without table statistics SQLite may walk every
// thread of the mailbox (threads_recent) instead of the small partial index.
const FOLDER_SQL: Record<BridgeFolder, [index: string, where: string]> = {
  INBOX: ['threads_folder', `t.folder = 'inbox' AND t.snoozed_until IS NULL AND m.direction = 'in'`],
  Archive: ['threads_folder', `t.folder = 'archive' AND m.direction = 'in'`],
  Spam: ['threads_folder', `t.folder = 'spam' AND (m.direction = 'in' OR m.status IN ${SENT})`],
  Trash: ['threads_folder', `t.folder = 'trash' AND (m.direction = 'in' OR m.status IN ${SENT})`],
  Sent: ['threads_sent', `t.last_sent_at IS NOT NULL AND t.folder NOT IN ('spam', 'trash') AND m.direction = 'out' AND m.status IN ${SENT}`],
  Drafts: ['threads_drafts', `t.draft_count > 0 AND m.status = 'draft'`],
};

export function folderQuery(folder: BridgeFolder): string {
  const [index, where] = FOLDER_SQL[folder];
  return `SELECT ${LIST_COLUMNS} FROM threads t INDEXED BY ${index} JOIN messages m ON m.thread_id = t.id WHERE t.mailbox_id = ? AND ${where}`;
}

// [id, isRead, flagged, size, internalDate, isDraft, sizeIsExact]. sizeIsExact is 0 when the
// message is rebuilt from its parts on every fetch (drafts, or mail too large to keep in
// text-only mode); the bridge then learns the real size from the first fetch.
export type FolderRow = [number, 0 | 1, 0 | 1, number, number, 0 | 1, 0 | 1];

export async function listFolder(db: D1Database, mailboxId: number, folder: BridgeFolder): Promise<{ state: number; rows: FolderRow[] }> {
  // State first: a change that lands between the two reads shows up again on the next poll.
  const box = await first<{ state: number }>(db, 'SELECT state FROM mailboxes WHERE id = ?', mailboxId);
  const rows = await all<{ id: number; is_read: number; starred: number; size: number; at: number; draft: number; exact: number }>(db, folderQuery(folder), mailboxId);
  return {
    state: box?.state ?? 0,
    rows: rows.map((r) => [r.id, r.is_read ? 1 : 0, r.starred ? 1 : 0, r.size, r.at, r.draft ? 1 : 0, r.exact ? 1 : 0]),
  };
}

export interface RawRow {
  id: number;
  mailbox_id: number;
  thread_id: number;
  status: string;
  direction: 'in' | 'out';
  raw_key: string | null;
  raw_store: 'd1' | 'r2' | null;
  size: number;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string | null;
  from_addr: string;
  from_name: string;
  to_addrs: string;
  cc_addrs: string;
  bcc_addrs: string;
  reply_to: string | null;
  subject: string;
  sent_at: number;
}

export const RAW_COLUMNS =
  'g.id, g.mailbox_id, g.thread_id, g.status, g.direction, g.raw_key, g.raw_store, g.size, g.message_id, g.in_reply_to, g.refs, g.from_addr, g.from_name, g.to_addrs, g.cc_addrs, g.bcc_addrs, g.reply_to, g.subject, g.sent_at';

// Drafts change when they are edited, so they are always rebuilt; anything else is served as
// the stored .eml when there is one.
export function servesStoredRaw(r: RawRow): boolean {
  return !!r.raw_key && !!r.raw_store && r.status !== 'draft';
}

// A MIME message rebuilt from the stored parts. The boundaries derive from the message id, so a
// rebuild has the same bytes every time and partial fetches line up.
export async function rebuildMessage(env: Env, settings: AppSettings, r: RawRow): Promise<Uint8Array> {
  const body = await first<{ text: string; html: string | null }>(env.DB, 'SELECT text, html FROM message_bodies WHERE message_id = ?', r.id);
  const atts = await all<{ id: number; filename: string; content_type: string; content_id: string | null; inline: number }>(
    env.DB,
    'SELECT id, filename, content_type, content_id, inline FROM attachments WHERE message_id = ? AND stored = 1 ORDER BY id',
    r.id,
  );
  const attachments = [];
  for (const a of atts) {
    // A read that fails is retried later (it throws); only data that is really gone is left out,
    // so a rebuild never gives different bytes for the same message.
    const content = await attachmentBytes(env, settings, a.id);
    if (content) attachments.push({ filename: a.filename || 'attachment', contentType: a.content_type, content, contentId: a.content_id ?? undefined, inline: !!a.inline });
  }
  const bcc = r.direction === 'out' ? parseJson<Address[]>(r.bcc_addrs, []) : [];
  const headers: Record<string, string> = {};
  if (bcc.length) headers.Bcc = formatAddressHeader(bcc);
  if (r.direction === 'in') headers['X-MurphyInbox-Reconstructed'] = 'yes (the original was too large to keep in text-only mode)';
  const raw = buildMime({
    from: { name: r.from_name, address: r.from_addr },
    to: parseJson(r.to_addrs, []),
    cc: parseJson(r.cc_addrs, []),
    replyTo: parseJson<Address | null>(r.reply_to, null),
    subject: r.subject,
    text: body?.text ?? '',
    html: body?.html || null,
    messageId: r.message_id ?? `${r.id}@murphyinbox.invalid`,
    inReplyTo: r.in_reply_to,
    references: (r.refs ?? '').split(' ').filter(Boolean),
    date: new Date(r.sent_at),
    headers,
    attachments,
    boundaryPrefix: `=_oi_${r.id.toString(36)}_`,
  });
  return new TextEncoder().encode(raw);
}

// The header block of most messages fits in this; the bridge asks again for the whole message
// when it doesn't.
export const HEADER_PREFIX_BYTES = 64 * 1024;
// D1 converts about 1 MB of stored .eml per 6 ms of CPU, and the free plan allows 10 ms a request.
const D1_BATCH_BYTES = 768 * 1024;
// R2 reads are subrequests, at most 50 a request on the free plan.
const R2_BATCH_COUNT = 40;
const R2_BATCH_BYTES = 16 * 1024 * 1024;
const REBUILD_BATCH_COUNT = 4;

export interface RawItem {
  id: number;
  bytes: Uint8Array;
  size: number; // full size of the message as served
  partial: boolean; // only the first HEADER_PREFIX_BYTES were sent
}

// Raw messages for one batch, within the free plan's CPU and subrequest limits. Rows that don't
// fit are left out; the caller asks for them again.
export async function rawBatch(env: Env, settings: AppSettings, rows: RawRow[], headersOnly: boolean): Promise<{ items: RawItem[]; missing: number[]; skipped: number[] }> {
  const items: RawItem[] = [];
  const missing: number[] = [];
  const skipped: number[] = [];
  const d1: RawRow[] = [];
  const r2: RawRow[] = [];
  const rebuild: RawRow[] = [];
  let d1Bytes = 0;
  let r2Bytes = 0;
  for (const r of rows) {
    const cost = headersOnly ? Math.min(r.size, HEADER_PREFIX_BYTES) : r.size;
    if (!servesStoredRaw(r)) {
      if (rebuild.length < REBUILD_BATCH_COUNT) rebuild.push(r);
      else skipped.push(r.id);
    } else if (r.raw_store === 'd1') {
      if (d1.length && d1Bytes + cost > D1_BATCH_BYTES) skipped.push(r.id);
      else {
        d1.push(r);
        d1Bytes += cost;
      }
    } else if (r2.length < R2_BATCH_COUNT && (!r2.length || r2Bytes + cost <= R2_BATCH_BYTES)) {
      r2.push(r);
      r2Bytes += cost;
    } else skipped.push(r.id);
  }

  if (d1.length) {
    const sql = headersOnly
      ? `SELECT key, substr(data, 1, ${HEADER_PREFIX_BYTES}) AS data FROM raw_messages WHERE key IN (${placeholders(d1.length)})`
      : `SELECT key, data FROM raw_messages WHERE key IN (${placeholders(d1.length)})`;
    const found = await all<{ key: string; data: string }>(env.DB, sql, ...d1.map((r) => r.raw_key!));
    const byKey = new Map(found.map((f) => [f.key, f.data]));
    for (const r of d1) {
      const data = byKey.get(r.raw_key!);
      if (data === undefined) {
        // The .eml is gone: rebuild from the stored parts instead, within the same cap.
        if (rebuild.length < REBUILD_BATCH_COUNT) rebuild.push(r);
        else skipped.push(r.id);
        continue;
      }
      const bytes = latin1Bytes(data);
      items.push({ id: r.id, bytes, size: headersOnly ? r.size : bytes.byteLength, partial: headersOnly && bytes.byteLength < r.size });
    }
  }
  if (r2.length) {
    const store = await storeFor(env, settings, 'r2');
    await Promise.all(
      r2.map(async (r) => {
        const bytes = store ? await (headersOnly ? store.getRange(r.raw_key!, 0, HEADER_PREFIX_BYTES) : store.get(r.raw_key!)).catch(() => null) : null;
        if (!bytes) {
          if (rebuild.length < REBUILD_BATCH_COUNT) rebuild.push(r);
          else skipped.push(r.id);
        } else items.push({ id: r.id, bytes, size: headersOnly ? r.size : bytes.byteLength, partial: headersOnly && bytes.byteLength < r.size });
      }),
    );
  }
  // Rebuilds read attachments (more subrequests), so only a few run per request, and only when
  // few R2 reads were made.
  for (const r of rebuild) {
    if (r2.length > R2_BATCH_COUNT - 10) {
      skipped.push(r.id);
      continue;
    }
    try {
      const bytes = await rebuildMessage(env, settings, r);
      items.push({ id: r.id, bytes, size: bytes.byteLength, partial: false });
    } catch {
      skipped.push(r.id);
    }
  }
  return { items, missing, skipped };
}

function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

// Batch wire format: a 4-byte big-endian length, a JSON index, then each message's bytes in order.
export function encodeBatch(result: { items: RawItem[]; missing: number[]; skipped: number[] }): Uint8Array {
  const index = JSON.stringify({
    items: result.items.map((i) => ({ id: i.id, length: i.bytes.byteLength, size: i.size, partial: i.partial })),
    missing: result.missing,
    skipped: result.skipped,
  });
  const head = new TextEncoder().encode(index);
  const total = 4 + head.byteLength + result.items.reduce((n, i) => n + i.bytes.byteLength, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, head.byteLength);
  out.set(head, 4);
  let offset = 4 + head.byteLength;
  for (const i of result.items) {
    out.set(i.bytes, offset);
    offset += i.bytes.byteLength;
  }
  return out;
}

export type SearchField = 'text' | 'body' | 'from' | 'to' | 'subject' | 'msgid';
const FTS_COLUMN: Record<Exclude<SearchField, 'msgid'>, string | null> = { text: null, body: 'text', from: 'from_text', to: 'to_text', subject: 'subject' };

// IMAP SEARCH FROM/TO/SUBJECT/BODY/TEXT through the full-text index (word prefixes rather than
// IMAP's substrings, which is what people expect anyway), and HEADER Message-ID exactly.
export async function searchMessages(db: D1Database, mailboxId: number, field: SearchField, query: string): Promise<number[]> {
  if (field === 'msgid') {
    const id = query.trim().replace(/^<|>$/g, '');
    if (!id) return [];
    const rows = await all<{ id: number }>(db, 'SELECT id FROM messages WHERE mailbox_id = ? AND message_id = ? LIMIT 100', mailboxId, id);
    return rows.map((r) => r.id);
  }
  const words = (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 10);
  if (!words.length) return [];
  const column = FTS_COLUMN[field];
  if (column === undefined) throw badRequest('Unknown search field.');
  const expr = words.map((w) => `${column ? `${column} : ` : ''}"${w.replace(/"/g, '""')}"*`).join(' AND ');
  const rows = await all<{ id: number }>(
    db,
    'SELECT m.id FROM messages_fts f JOIN messages m ON m.id = f.rowid WHERE messages_fts MATCH ? AND m.mailbox_id = ? LIMIT 5000',
    expr,
    mailboxId,
  );
  return rows.map((r) => r.id);
}
