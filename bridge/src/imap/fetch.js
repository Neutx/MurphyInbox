// FETCH: which items were asked for, what each needs (nothing, the header block, or the whole
// message), and the response data for one message.
import { bodyStructure, envelope, sectionBytes } from '../mime.js';
import { ParseError, parseSection } from './parser.js';
import { atom, internalDate, list, literal } from './format.js';

const MACROS = {
  ALL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE'],
  FAST: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE'],
  FULL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE', 'BODY'],
};

const SIMPLE = new Set(['UID', 'FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE', 'BODYSTRUCTURE', 'BODY', 'RFC822', 'RFC822.HEADER', 'RFC822.TEXT']);

// tokens: the FETCH arguments after the sequence set.
export function parseFetchItems(tokens) {
  let names;
  if (tokens.length === 1 && tokens[0].t === 'list') names = tokens[0].v;
  else if (tokens.length === 1 && tokens[0].t === 'atom' && MACROS[tokens[0].v.toUpperCase()]) names = MACROS[tokens[0].v.toUpperCase()].map((v) => ({ t: 'atom', v }));
  else names = tokens;
  if (!names.length) throw new ParseError('Nothing to fetch');
  const items = [];
  for (const tok of names) {
    if (tok.t !== 'atom') throw new ParseError('Invalid fetch item');
    const upper = tok.v.toUpperCase();
    if (SIMPLE.has(upper)) {
      items.push({ name: upper });
      continue;
    }
    const section = parseSection(tok.v);
    if (!section || section.binary) throw new ParseError(`Unknown fetch item ${tok.v.slice(0, 40)}`);
    items.push({ name: 'SECTION', section });
  }
  let needs = 'none';
  let setsSeen = false;
  let wantsSize = false;
  for (const item of items) {
    const need = needOf(item);
    if (need === 'full' || (need === 'headers' && needs === 'none')) needs = need;
    if (item.name === 'RFC822' || item.name === 'RFC822.TEXT' || (item.name === 'SECTION' && !item.section.peek)) setsSeen = true;
    if (item.name === 'RFC822.SIZE') wantsSize = true;
  }
  return { items, needs, setsSeen, wantsSize };
}

function needOf(item) {
  switch (item.name) {
    case 'ENVELOPE':
    case 'RFC822.HEADER':
      return 'headers';
    case 'BODYSTRUCTURE':
    case 'BODY':
    case 'RFC822':
    case 'RFC822.TEXT':
      return 'full';
    case 'SECTION':
      return !item.section.path.length && item.section.kind.startsWith('HEADER') ? 'headers' : 'full';
    default:
      return 'none';
  }
}

export function flagList(info, deleted) {
  const flags = [];
  if (info.seen) flags.push('\\Seen');
  if (info.flagged) flags.push('\\Flagged');
  if (info.draft) flags.push('\\Draft');
  if (deleted) flags.push('\\Deleted');
  return flags;
}

function slice(bytes, partial) {
  if (!partial) return bytes;
  if (partial.start >= bytes.length) return Buffer.alloc(0);
  return bytes.subarray(partial.start, partial.length === null ? bytes.length : partial.start + partial.length);
}

// One message's FETCH data as [name, value, name, value...]. content is the Fetcher entry, or
// null when the message is gone (then only the items that need no content are answered).
export function fetchData(items, msg, content) {
  const out = [];
  const { info, deleted } = msg;
  for (const item of items) {
    switch (item.name) {
      case 'UID':
        out.push(atom('UID'), info.uid);
        break;
      case 'FLAGS':
        out.push(atom('FLAGS'), list(flagList(info, deleted)));
        break;
      case 'INTERNALDATE':
        out.push(atom('INTERNALDATE'), internalDate(info.entry.date));
        break;
      case 'RFC822.SIZE':
        out.push(atom('RFC822.SIZE'), content?.full ? content.buf.length : info.entry.size);
        break;
      case 'ENVELOPE':
        if (content) out.push(atom('ENVELOPE'), envelope(content.parsed().headers));
        break;
      case 'BODYSTRUCTURE':
      case 'BODY':
        if (content) out.push(atom(item.name), bodyStructure(content.parsed(), item.name === 'BODYSTRUCTURE'));
        break;
      case 'RFC822':
        if (content) out.push(atom('RFC822'), literal(content.buf));
        break;
      case 'RFC822.HEADER':
        if (content) out.push(atom('RFC822.HEADER'), literal(sectionBytes(content.parsed(), content.buf, { path: [], kind: 'HEADER', fields: [] })));
        break;
      case 'RFC822.TEXT':
        if (content) out.push(atom('RFC822.TEXT'), literal(sectionBytes(content.parsed(), content.buf, { path: [], kind: 'TEXT', fields: [] })));
        break;
      case 'SECTION': {
        if (!content) break;
        const s = item.section;
        const name = `BODY[${s.spec}]${s.partial ? `<${s.partial.start}>` : ''}`;
        const bytes = sectionBytes(content.parsed(), content.buf, s);
        out.push(atom(name), bytes ? literal(slice(bytes, s.partial)) : null);
        break;
      }
    }
  }
  return out;
}
