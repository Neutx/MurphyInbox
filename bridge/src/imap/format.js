// Serializing IMAP response data. Strings go out quoted when they are plain printable ASCII and as
// literals otherwise (8-bit header bytes, line breaks), so nothing needs escaping beyond " and \.
// Text is latin1 throughout: one character per byte.
import { Atom } from '../mime.js';

export { Atom };

export function atom(v) {
  return new Atom(v);
}

export class Literal {
  constructor(buf) {
    this.buf = buf;
  }
}

export function literal(buf) {
  return new Literal(buf);
}

// Appends the serialized form of v to chunks (strings and Buffers).
export function serialize(v, chunks) {
  if (v === null || v === undefined) chunks.push('NIL');
  else if (v instanceof Atom) chunks.push(v.v);
  else if (v instanceof Literal) chunks.push(`{${v.buf.length}}\r\n`, v.buf);
  else if (typeof v === 'number') chunks.push(String(v));
  else if (Buffer.isBuffer(v)) chunks.push(`{${v.length}}\r\n`, v);
  else if (Array.isArray(v)) {
    if (!v.length) {
      chunks.push('NIL');
      return chunks;
    }
    chunks.push('(');
    v.forEach((item, i) => {
      if (i) chunks.push(' ');
      serialize(item, chunks);
    });
    chunks.push(')');
  } else {
    const s = String(v);
    if (/^[\x20-\x7e]*$/.test(s) && s.length < 1000) chunks.push(`"${s.replace(/(["\\])/g, '\\$1')}"`);
    else {
      const buf = Buffer.from(s, 'latin1');
      chunks.push(`{${buf.length}}\r\n`, buf);
    }
  }
  return chunks;
}

// A parenthesized list that must stay a list even when empty, e.g. FLAGS ().
export function list(items) {
  return atom(`(${items.join(' ')})`);
}

export function toBuffer(chunks) {
  return Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c, 'latin1') : c)));
}

// "17-Jul-1996 02:44:25 +0000"
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function internalDate(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

// SEARCH dates: "1-Feb-1994" -> start of that UTC day in ms, or null.
export function parseSearchDate(s) {
  const m = /^"?(\d{1,2})-([A-Za-z]{3})-(\d{4})"?$/.exec(s);
  if (!m) return null;
  const month = MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  if (month === -1) return null;
  return Date.UTC(Number(m[3]), month, Number(m[1]));
}
