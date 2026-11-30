// IMAP command parsing. The connection collects a command as text pieces with literals between
// them ({n} or {n+} at the end of a line, then n bytes); this module turns that into tokens.
// Atoms may carry bracketed parts with spaces and parentheses, e.g. BODY.PEEK[HEADER.FIELDS (A B)]<0.512>,
// which FETCH parses further.

export class ParseError extends Error {}

// pieces: [text0, literal0, text1, literal1, ..., textN] where each text is a latin1 string.
export function tokenize(pieces) {
  const root = [];
  const stack = [root];
  const top = () => stack[stack.length - 1];
  for (let i = 0; i < pieces.length; i += 2) {
    const s = pieces[i];
    let p = 0;
    while (p < s.length) {
      const ch = s[p];
      if (ch === ' ') {
        p++;
      } else if (ch === '(') {
        const l = { t: 'list', v: [] };
        top().push(l);
        stack.push(l.v);
        p++;
      } else if (ch === ')') {
        if (stack.length === 1) throw new ParseError('Unexpected )');
        stack.pop();
        p++;
      } else if (ch === '"') {
        let out = '';
        p++;
        for (;;) {
          if (p >= s.length) throw new ParseError('Unterminated quoted string');
          const c = s[p];
          if (c === '\\' && p + 1 < s.length) {
            out += s[p + 1];
            p += 2;
          } else if (c === '"') {
            p++;
            break;
          } else {
            out += c;
            p++;
          }
        }
        top().push({ t: 'string', v: out });
      } else {
        const start = p;
        let depth = 0;
        while (p < s.length) {
          const c = s[p];
          if (c === '[') depth++;
          else if (c === ']') depth = Math.max(0, depth - 1);
          else if (depth === 0 && (c === ' ' || c === '(' || c === ')')) break;
          p++;
        }
        if (depth) throw new ParseError('Unterminated [');
        top().push({ t: 'atom', v: s.slice(start, p) });
      }
    }
    if (i + 1 < pieces.length) top().push({ t: 'string', v: pieces[i + 1].toString('latin1'), buf: pieces[i + 1] });
  }
  if (stack.length !== 1) throw new ParseError('Unterminated (');
  return root;
}

// Token helpers ---------------------------------------------------------------------------------

export function isAtom(tok, value) {
  return tok?.t === 'atom' && (value === undefined || tok.v.toUpperCase() === value);
}

// An astring (atom or string) as text; strings arrive as latin1, so UTF-8 is decoded here.
export function astring(tok) {
  if (!tok || (tok.t !== 'atom' && tok.t !== 'string')) throw new ParseError('Expected a string');
  return tok.t === 'string' ? Buffer.from(tok.v, 'latin1').toString('utf8') : tok.v;
}

// Sequence sets: "1:3,7,9:*" -> list of [lo, hi] ranges with * resolved to max.
export function parseSequenceSet(text, max) {
  if (!/^(\d+|\*)(:(\d+|\*))?(,(\d+|\*)(:(\d+|\*))?)*$/.test(text)) throw new ParseError('Invalid sequence set');
  const val = (x) => (x === '*' ? max : Number(x));
  return text.split(',').map((part) => {
    const [a, b] = part.split(':');
    const lo = val(a);
    const hi = b === undefined ? lo : val(b);
    return lo <= hi ? [lo, hi] : [hi, lo];
  });
}

export function inRanges(n, ranges) {
  for (const [lo, hi] of ranges) if (n >= lo && n <= hi) return true;
  return false;
}

// FETCH attribute: BODY[1.2.HEADER.FIELDS (A B)]<0.100> and friends.
export function parseSection(attr) {
  const m = /^(BODY|BODY\.PEEK|BINARY|BINARY\.PEEK)\[([^\]]*)\](?:<(\d+)(?:\.(\d+))?>)?$/i.exec(attr);
  if (!m) return null;
  const spec = m[2].trim();
  const sm = /^((?:\d+\.)*\d+)?\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME)?\s*(?:\((.*)\))?$/i.exec(spec);
  if (!sm) throw new ParseError(`Invalid section ${spec}`);
  const path = sm[1] ? sm[1].split('.').map(Number) : [];
  if (path.some((n) => !Number.isInteger(n) || n < 1)) throw new ParseError('Invalid part number');
  const kind = (sm[2] ?? '').toUpperCase();
  if (kind === 'MIME' && !path.length) throw new ParseError('MIME needs a part number');
  if (kind.startsWith('HEADER.FIELDS') && sm[3] === undefined) throw new ParseError('HEADER.FIELDS needs a list of fields');
  const fields = sm[3] !== undefined ? sm[3].split(/\s+/).filter(Boolean).map((f) => f.replace(/^"|"$/g, '')) : [];
  return {
    peek: /PEEK/i.test(m[1]),
    binary: /^BINARY/i.test(m[1]),
    path,
    kind,
    fields,
    spec,
    partial: m[3] !== undefined ? { start: Number(m[3]), length: m[4] !== undefined ? Number(m[4]) : null } : null,
  };
}
