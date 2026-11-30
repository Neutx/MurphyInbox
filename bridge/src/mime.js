// MIME structure for IMAP: every entity's byte offsets in the raw message, so BODY[1.2], HEADER,
// MIME and partial fetches are slices of the original bytes, and BODYSTRUCTURE and ENVELOPE are
// built from the headers as written (encoded words are left for the client to decode, as RFC 3501
// expects). Bodies are never decoded here.
//
// Header values are handled as latin1 strings: one character per byte, so nothing is lost and
// 8-bit header bytes go back out unchanged.

const MAX_DEPTH = 20;
const MAX_PARTS = 1000;

// Where the header block ends: just after the first empty line (CRLF or LF alone).
function headerEnd(buf, start, end) {
  let line = start;
  while (line < end) {
    const nl = buf.indexOf(0x0a, line);
    if (nl === -1 || nl >= end) return end;
    if (nl === line || (nl === line + 1 && buf[line] === 0x0d)) return nl + 1;
    line = nl + 1;
  }
  return end;
}

// Header fields in order, each with its raw text (folding kept) and its unfolded value.
export function parseHeaderFields(text) {
  const fields = [];
  const lines = text.split(/(?<=\n)/);
  for (const line of lines) {
    if (/^\r?\n$/.test(line)) break;
    if ((line[0] === ' ' || line[0] === '\t') && fields.length) {
      fields[fields.length - 1].raw += line;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue; // not a header field; ignored like most servers do
    fields.push({ name: line.slice(0, colon).trim(), raw: line });
  }
  for (const f of fields) {
    f.lname = f.name.toLowerCase();
    f.value = f.raw
      .slice(f.raw.indexOf(':') + 1)
      .replace(/\r?\n(?=[ \t])/g, '')
      .replace(/\r?\n$/, '')
      .trim();
  }
  return fields;
}

class Headers {
  constructor(fields) {
    this.fields = fields;
  }

  get(name) {
    const f = this.fields.find((x) => x.lname === name);
    return f ? f.value : null;
  }

  all(name) {
    return this.fields.filter((x) => x.lname === name).map((x) => x.value);
  }
}

// Splits "a; b=c; d="e;f"" on semicolons outside quotes.
function splitParams(value) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted && ch === '\\' && i + 1 < value.length) {
      cur += ch + value[++i];
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (ch === ';' && !quoted) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

// "text/plain; charset=utf-8" -> { value, params: [[name, value]...] }. RFC 2231 continuations
// (name*0*=, name*1*=) are joined into one name*= (or name=) parameter, which more clients read
// correctly in BODYSTRUCTURE than the split form.
export function parseStructured(value) {
  if (value == null) return null;
  const [head, ...rest] = splitParams(value);
  const params = [];
  const continued = new Map();
  for (const p of rest) {
    const eq = p.indexOf('=');
    if (eq === -1) continue;
    const name = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    if (!name) continue;
    const m = /^(.+?)\*(\d+)(\*?)$/.exec(name);
    if (m) {
      if (!continued.has(m[1])) {
        continued.set(m[1], []);
        params.push([m[1], null]); // placeholder keeps the parameter's position
      }
      continued.get(m[1])[Number(m[2])] = { v, encoded: !!m[3] };
      continue;
    }
    params.push([name, v]);
  }
  for (const [base, pieces] of continued) {
    const list = pieces.filter(Boolean);
    const encoded = list.some((p) => p.encoded);
    // Plain pieces inside an encoded value are percent-encoded so the joined value stays valid.
    const joined = list.map((p, i) => (encoded && !p.encoded && i > 0 ? encodeURIComponent(p.v) : p.v)).join('');
    const at = params.findIndex((p) => p[0] === base && p[1] === null);
    params[at] = [encoded ? `${base}*` : base, joined];
  }
  return { value: head.trim().toLowerCase(), params };
}

function param(structured, name) {
  return structured?.params.find((p) => p[0] === name)?.[1] ?? null;
}

function countLines(buf, start, end) {
  if (end <= start) return 0;
  let n = 0;
  for (let i = buf.indexOf(0x0a, start); i !== -1 && i < end; i = buf.indexOf(0x0a, i + 1)) n++;
  return buf[end - 1] === 0x0a ? n : n + 1;
}

// One MIME entity: header block [start, bodyStart), body [bodyStart, end).
function parseEntity(buf, start, end, defaultType, depth, budget) {
  const bodyStart = headerEnd(buf, start, end);
  const headers = new Headers(parseHeaderFields(buf.latin1Slice(start, bodyStart)));
  let ct = parseStructured(headers.get('content-type'));
  if (!ct || !/^[^/\s]+\/[^/\s]+$/.test(ct.value)) ct = { value: defaultType, params: defaultType === 'text/plain' ? [['charset', 'us-ascii']] : [] };
  const [type, subtype] = ct.value.split('/');
  const node = {
    start,
    bodyStart,
    end,
    headers,
    type,
    subtype,
    params: ct.params,
    encoding: (headers.get('content-transfer-encoding') || '7bit').trim().toLowerCase(),
    children: null,
    message: null,
  };
  budget.parts++;
  if (type === 'multipart' && depth < MAX_DEPTH) {
    const boundary = param(ct, 'boundary');
    const ranges = boundary ? splitMultipart(buf, bodyStart, end, boundary) : [];
    const childType = subtype === 'digest' ? 'message/rfc822' : 'text/plain';
    node.children = [];
    for (const [s, e] of ranges) {
      if (budget.parts >= MAX_PARTS) break;
      node.children.push(parseEntity(buf, s, e, childType, depth + 1, budget));
    }
    // IMAP has no empty multipart: show an empty text part, as other servers do.
    if (!node.children.length) node.children.push(parseEntity(buf, end, end, 'text/plain', depth + 1, budget));
  } else if (type === 'message' && subtype === 'rfc822' && ['7bit', '8bit', 'binary'].includes(node.encoding) && depth < MAX_DEPTH) {
    node.message = parseEntity(buf, bodyStart, end, 'text/plain', depth + 1, budget);
  }
  return node;
}

// Body ranges of each part. The CRLF before a delimiter belongs to the delimiter (RFC 2046).
function splitMultipart(buf, start, end, boundary) {
  const delim = Buffer.from(`--${boundary}`, 'latin1');
  const marks = [];
  let pos = start;
  while (pos < end) {
    const at = buf.indexOf(delim, pos);
    if (at === -1 || at + delim.length > end) break;
    pos = at + delim.length;
    if (at !== start && buf[at - 1] !== 0x0a) continue; // must start a line
    const after = at + delim.length;
    const close = buf[after] === 0x2d && buf[after + 1] === 0x2d;
    const c = buf[after];
    if (!close && after < end && c !== 0x0d && c !== 0x0a && c !== 0x20 && c !== 0x09) continue; // a longer boundary
    const nl = buf.indexOf(0x0a, after);
    const next = nl === -1 || nl >= end ? end : nl + 1;
    let prevEnd = at;
    if (at > start) prevEnd = at - 1 > start && buf[at - 2] === 0x0d ? at - 2 : at - 1;
    marks.push({ prevEnd, next, close });
    if (close) break;
  }
  const ranges = [];
  for (let i = 0; i < marks.length; i++) {
    if (marks[i].close) break;
    const s = marks[i].next;
    const e = i + 1 < marks.length ? marks[i + 1].prevEnd : end;
    ranges.push([s, Math.max(s, e)]);
  }
  return ranges;
}

export function parseMessage(buf) {
  return parseEntity(buf, 0, buf.length, 'text/plain', 0, { parts: 0 });
}

// IMAP output -------------------------------------------------------------------------------------
// Values become nested arrays of tokens that format.js serializes: strings are IMAP strings (quoted
// or literal), null is NIL, numbers are numbers, arrays are parenthesized lists.

export class Atom {
  constructor(v) {
    this.v = v;
  }
}

function nstring(v) {
  return v == null || v === '' ? null : v;
}

function paramList(params) {
  const list = params.filter((p) => p[1] !== null).flatMap(([k, v]) => [k, v]);
  return list.length ? list : null;
}

function disposition(node) {
  const d = parseStructured(node.headers.get('content-disposition'));
  if (!d || !d.value) return null;
  return [d.value, paramList(d.params)];
}

function language(node) {
  const v = node.headers.get('content-language');
  if (!v) return null;
  const langs = v.split(',').map((s) => s.trim()).filter(Boolean);
  return langs.length === 1 ? langs[0] : langs.length ? langs : null;
}

// BODYSTRUCTURE (extensible) or BODY (basic) for an entity.
export function bodyStructure(node, extensible = true) {
  if (node.children) {
    const out = [...node.children.map((c) => bodyStructure(c, extensible)), node.subtype];
    if (extensible) out.push(paramList(node.params), disposition(node), language(node), nstring(node.headers.get('content-location')));
    return out;
  }
  const size = node.end - node.bodyStart;
  const isMessage = node.type === 'message' && node.subtype === 'rfc822' && node.message;
  // A message/rfc822 part we can't look into (encoded) is described as a plain attachment.
  const [type, subtype] = node.type === 'message' && node.subtype === 'rfc822' && !node.message ? ['application', 'octet-stream'] : [node.type, node.subtype];
  const out = [
    type,
    subtype,
    paramList(node.params),
    nstring(node.headers.get('content-id')),
    nstring(node.headers.get('content-description')),
    node.encoding,
    size,
  ];
  if (isMessage) out.push(envelope(node.message.headers), bodyStructure(node.message, extensible), countLines(BUFFERS.get(node), node.bodyStart, node.end));
  else if (type === 'text') out.push(countLines(BUFFERS.get(node), node.bodyStart, node.end));
  if (extensible) out.push(nstring(node.headers.get('content-md5')), disposition(node), language(node), nstring(node.headers.get('content-location')));
  return out;
}

// Line counts need the bytes; the tree keeps a reference per entity without copying.
const BUFFERS = new WeakMap();
export function attachBuffer(node, buf) {
  BUFFERS.set(node, buf);
  if (node.children) for (const c of node.children) attachBuffer(c, buf);
  if (node.message) attachBuffer(node.message, buf);
  return node;
}

export function structure(buf) {
  return attachBuffer(parseMessage(buf), buf);
}

// Addresses -------------------------------------------------------------------------------------

// Splits an address list on commas outside quotes, comments and angle brackets, keeping groups.
function tokenizeList(input) {
  const items = [];
  let cur = '';
  let quoted = false;
  let comment = 0;
  let angle = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\' && (quoted || comment) && i + 1 < input.length) {
      cur += ch + input[++i];
      continue;
    }
    if (!comment && ch === '"') quoted = !quoted;
    else if (!quoted && ch === '(') comment++;
    else if (!quoted && ch === ')' && comment) comment--;
    else if (!quoted && !comment && ch === '<') angle = true;
    else if (!quoted && !comment && ch === '>') angle = false;
    if (!quoted && !comment && !angle && (ch === ',' || ch === ';' || ch === ':')) {
      items.push({ text: cur, sep: ch });
      cur = '';
      continue;
    }
    cur += ch;
  }
  items.push({ text: cur, sep: '' });
  return items;
}

function unquote(s) {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/\\(.)/g, '$1');
  return t;
}

function mailbox(text) {
  const t = text.trim();
  if (!t) return null;
  const angle = /<([^<>]*)>/.exec(t);
  let addr;
  let name;
  if (angle) {
    addr = angle[1].trim();
    name = unquote((t.slice(0, angle.index) + t.slice(angle.index + angle[0].length)).replace(/\([^)]*\)/g, ''));
  } else {
    const comment = /\(([^)]*)\)/.exec(t);
    addr = t.replace(/\([^)]*\)/g, '').trim();
    name = comment ? comment[1].trim() : '';
  }
  addr = addr.replace(/^.*:/, ''); // source route "@a,@b:user@host"
  const at = addr.lastIndexOf('@');
  const local = at === -1 ? addr : addr.slice(0, at);
  const host = at === -1 ? '' : addr.slice(at + 1);
  if (!local && !host) return null;
  return [nstring(name), null, unquote(local), host];
}

// ENVELOPE address list: [[name, adl, mailbox, host]...], with RFC 3501 group markers.
export function addressList(value) {
  if (!value) return null;
  const out = [];
  let inGroup = false;
  for (const { text, sep } of tokenizeList(value)) {
    if (sep === ':' && !inGroup) {
      out.push([null, null, unquote(text) || null, null]);
      inGroup = true;
      continue;
    }
    const m = mailbox(text);
    if (m) out.push(m);
    if (sep === ';' && inGroup) {
      out.push([null, null, null, null]);
      inGroup = false;
    }
  }
  if (inGroup) out.push([null, null, null, null]);
  return out.length ? out : null;
}

export function envelope(headers) {
  const from = addressList(headers.get('from'));
  return [
    nstring(headers.get('date')),
    nstring(headers.get('subject')),
    from,
    addressList(headers.get('sender')) ?? from,
    addressList(headers.get('reply-to')) ?? from,
    addressList(headers.get('to')),
    addressList(headers.get('cc')),
    addressList(headers.get('bcc')),
    nstring(headers.get('in-reply-to')),
    nstring(headers.get('message-id')),
  ];
}

// Sections ----------------------------------------------------------------------------------------

// The entity a part path names: "1.2" etc. A non-multipart message's only part is 1; a
// message/rfc822 part's own parts are numbered inside the embedded message.
export function resolvePart(root, path) {
  let node = root;
  let atMessage = true;
  for (const n of path) {
    if (!atMessage && node.message) {
      node = node.message;
      atMessage = true;
    }
    if (node.children) node = node.children[n - 1];
    else if (n === 1 && atMessage) {
      // the single body part of a message is the message itself
    } else return null;
    if (!node) return null;
    atMessage = false;
  }
  return node;
}

function headerSubset(entity, buf, fields, not) {
  const all = entity.headers.fields;
  const names = new Set(fields.map((f) => f.toLowerCase()));
  const chosen = all.filter((f) => names.has(f.lname) !== not);
  const text = chosen.map((f) => (f.raw.endsWith('\n') ? f.raw.replace(/\r?\n$/, '\r\n') : f.raw + '\r\n')).join('');
  return Buffer.concat([Buffer.from(text, 'latin1'), Buffer.from('\r\n')]);
}

// The bytes of a section ({ path, kind, fields }), or null when it doesn't exist. kind is '',
// 'HEADER', 'HEADER.FIELDS', 'HEADER.FIELDS.NOT', 'TEXT' or 'MIME'.
export function sectionBytes(root, buf, { path, kind, fields }) {
  if (!path.length) {
    if (kind === '') return buf.subarray(root.start, root.end);
    return messageSection(root, buf, kind, fields);
  }
  const node = resolvePart(root, path);
  if (!node) return null;
  if (kind === '') return buf.subarray(node.bodyStart, node.end);
  if (kind === 'MIME') {
    // A message's own part 1 has no MIME header of its own beyond the message header.
    return buf.subarray(node.start, node.bodyStart);
  }
  if (!node.message) return null;
  return messageSection(node.message, buf, kind, fields);
}

function messageSection(msg, buf, kind, fields) {
  switch (kind) {
    case 'HEADER':
      return buf.subarray(msg.start, msg.bodyStart);
    case 'HEADER.FIELDS':
      return headerSubset(msg, buf, fields, false);
    case 'HEADER.FIELDS.NOT':
      return headerSubset(msg, buf, fields, true);
    case 'TEXT':
      return buf.subarray(msg.bodyStart, msg.end);
    default:
      return null;
  }
}

// Whether the header block of a (possibly truncated) message is complete.
export function hasCompleteHeader(buf) {
  for (let line = 0; line < buf.length; ) {
    const nl = buf.indexOf(0x0a, line);
    if (nl === -1) return false;
    if (nl === line || (nl === line + 1 && buf[line] === 0x0d)) return true;
    line = nl + 1;
  }
  return false;
}

// Encoded words (RFC 2047) for SEARCH, which compares decoded text.
export function decodeWords(value) {
  if (!value) return '';
  let text = value;
  if (/[\x80-\xff]/.test(text)) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'latin1'));
    } catch {
      // not UTF-8: keep latin1
    }
  }
  return text.replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=(\s+(?==\?))?/g, (_, charset, enc, data) => {
    try {
      const bytes =
        enc.toUpperCase() === 'B'
          ? Buffer.from(data, 'base64')
          : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      return new TextDecoder(charset.split('*')[0].toLowerCase()).decode(bytes);
    } catch {
      return data;
    }
  });
}
