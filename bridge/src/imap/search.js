// SEARCH. Flags, dates, sizes and sets are answered from the folder snapshot; text keys (FROM, TO,
// SUBJECT, BODY, TEXT, HEADER) go to the Worker's full-text index in one request each, instead of
// downloading every message to look inside it.
import { ParseError, astring, inRanges, isAtom, parseSequenceSet } from './parser.js';
import { parseSearchDate } from './format.js';

const DAY = 86_400_000;

const FLAG_KEYS = {
  SEEN: ['seen', true],
  UNSEEN: ['seen', false],
  FLAGGED: ['flagged', true],
  UNFLAGGED: ['flagged', false],
  DELETED: ['deleted', true],
  UNDELETED: ['deleted', false],
  DRAFT: ['draft', true],
  UNDRAFT: ['draft', false],
};

// Text keys and the Worker search field each maps to. The index has no Cc/Bcc of their own: Cc is
// in the recipients text, Bcc is approximated by it.
const TEXT_KEYS = { FROM: 'from', TO: 'to', CC: 'to', BCC: 'to', SUBJECT: 'subject', BODY: 'body', TEXT: 'text' };
const HEADER_FIELDS = { 'message-id': 'msgid', from: 'from', to: 'to', cc: 'to', bcc: 'to', subject: 'subject' };

// Parses search keys from tokens (after an optional CHARSET). Returns an AND node.
export function parseSearch(tokens) {
  let i = 0;
  if (isAtom(tokens[0], 'CHARSET')) {
    const charset = astring(tokens[1]).toUpperCase();
    if (charset !== 'UTF-8' && charset !== 'US-ASCII') {
      const e = new ParseError('Only UTF-8 and US-ASCII are supported');
      e.code = 'BADCHARSET (UTF-8 US-ASCII)';
      throw e;
    }
    i = 2;
  }
  const items = [];
  const next = () => {
    if (i >= tokens.length) throw new ParseError('Missing search key');
    return parseKey();
  };
  const arg = () => {
    if (i >= tokens.length) throw new ParseError('Missing search argument');
    return astring(tokens[i++]);
  };
  const date = () => {
    const d = parseSearchDate(arg());
    if (d === null) throw new ParseError('Invalid date');
    return d;
  };
  const number = () => {
    const n = Number(arg());
    if (!Number.isInteger(n) || n < 0) throw new ParseError('Invalid number');
    return n;
  };
  function parseKey() {
    const tok = tokens[i++];
    if (tok.t === 'list') return { op: 'and', items: parseSearch(tok.v).items };
    if (tok.t !== 'atom') throw new ParseError('Invalid search key');
    const key = tok.v.toUpperCase();
    if (/^[\d*:,]+$/.test(key)) return { op: 'seq', set: key };
    if (FLAG_KEYS[key]) return { op: 'flag', flag: FLAG_KEYS[key][0], want: FLAG_KEYS[key][1] };
    if (TEXT_KEYS[key]) return { op: 'text', field: TEXT_KEYS[key], value: arg() };
    switch (key) {
      case 'ALL':
      case 'OLD':
      case 'UNANSWERED':
        return { op: 'all' };
      case 'NEW':
      case 'RECENT':
      case 'ANSWERED':
        return { op: 'none' };
      case 'KEYWORD':
        arg();
        return { op: 'none' };
      case 'UNKEYWORD':
        arg();
        return { op: 'all' };
      case 'UID':
        return { op: 'uid', set: arg() };
      case 'NOT':
        return { op: 'not', a: next() };
      case 'OR':
        return { op: 'or', a: next(), b: next() };
      case 'BEFORE':
      case 'SENTBEFORE':
        return { op: 'date', before: date() };
      case 'SINCE':
      case 'SENTSINCE':
        return { op: 'date', since: date() };
      case 'ON':
      case 'SENTON': {
        const d = date();
        return { op: 'date', since: d, before: d + DAY };
      }
      case 'LARGER':
        return { op: 'size', larger: number() };
      case 'SMALLER':
        return { op: 'size', smaller: number() };
      case 'HEADER': {
        const field = arg().toLowerCase();
        const value = arg();
        if (!value) return { op: 'all' }; // every message has its headers, near enough
        return { op: 'text', field: HEADER_FIELDS[field] ?? 'text', value };
      }
      default:
        throw new ParseError(`Unknown search key ${key.slice(0, 30)}`);
    }
  }
  while (i < tokens.length) items.push(parseKey());
  if (!items.length) throw new ParseError('Missing search key');
  return { op: 'and', items };
}

function collectText(node, out) {
  if (node.op === 'text' && node.value.trim()) out.set(`${node.field}\0${node.value}`, node);
  for (const child of [node.a, node.b, ...(node.items ?? [])]) if (child) collectText(child, out);
}

// msgs: [{ seq, uid, info, deleted }] of the selected folder, in order. serverSearch(field, value)
// resolves to message ids.
export async function runSearch(tree, msgs, serverSearch) {
  const texts = new Map();
  collectText(tree, texts);
  const hits = new Map();
  await Promise.all(
    [...texts.entries()].map(async ([k, node]) => {
      hits.set(k, new Set(await serverSearch(node.field, node.value)));
    }),
  );
  const maxSeq = msgs.length;
  const maxUid = msgs.length ? msgs[msgs.length - 1].uid : 0;
  const ranges = new Map();
  const set = (node, max) => {
    if (!ranges.has(node)) ranges.set(node, parseSequenceSet(node.set, max));
    return ranges.get(node);
  };
  const test = (node, m) => {
    switch (node.op) {
      case 'and':
        return node.items.every((n) => test(n, m));
      case 'or':
        return test(node.a, m) || test(node.b, m);
      case 'not':
        return !test(node.a, m);
      case 'all':
        return true;
      case 'none':
        return false;
      case 'seq':
        return inRanges(m.seq, set(node, maxSeq));
      case 'uid':
        return inRanges(m.uid, set(node, maxUid));
      case 'flag':
        return (node.flag === 'deleted' ? m.deleted : !!m.info[node.flag]) === node.want;
      case 'date': {
        // Dates compare by day, ignoring time and time zone (RFC 3501).
        const day = Math.floor(m.info.entry.date / DAY) * DAY;
        return (node.since === undefined || day >= node.since) && (node.before === undefined || day < node.before);
      }
      case 'size':
        return (node.larger === undefined || m.info.entry.size > node.larger) && (node.smaller === undefined || m.info.entry.size < node.smaller);
      case 'text':
        return !node.value.trim() || hits.get(`${node.field}\0${node.value}`).has(m.info.entry.id);
      default:
        return false;
    }
  };
  return msgs.filter((m) => test(tree, m));
}
