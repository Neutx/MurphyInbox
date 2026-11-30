// IMAP command parsing, FETCH item planning and SEARCH evaluation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { astring, parseSection, parseSequenceSet, tokenize } from '../../src/imap/parser.js';
import { parseFetchItems } from '../../src/imap/fetch.js';
import { parseSearch, runSearch } from '../../src/imap/search.js';

test('tokenizes atoms, quoted strings, lists, literals and bracketed fetch items', () => {
  const tokens = tokenize(['A1 UID FETCH 1:* (UID BODY.PEEK[HEADER.FIELDS (From To)]<0.512> "q\\"x")']);
  assert.deepEqual(
    tokens.map((t) => t.v),
    ['A1', 'UID', 'FETCH', '1:*', [{ t: 'atom', v: 'UID' }, { t: 'atom', v: 'BODY.PEEK[HEADER.FIELDS (From To)]<0.512>' }, { t: 'string', v: 'q"x' }]],
  );
  const login = tokenize(['A2 LOGIN ', Buffer.from('ann@example.com'), ' ', Buffer.from('pässword', 'utf8'), '']);
  assert.equal(astring(login[2]), 'ann@example.com');
  assert.equal(astring(login[3]), 'pässword');
  assert.throws(() => tokenize(['A3 LIST (']), /Unterminated/);
});

test('sequence sets resolve * and reversed ranges', () => {
  assert.deepEqual(parseSequenceSet('1:3,7,9:*', 12), [[1, 3], [7, 7], [9, 12]]);
  // n:* past the end still includes the last message (RFC 3501), which clients rely on.
  assert.deepEqual(parseSequenceSet('100:*', 50), [[50, 100]]);
  assert.throws(() => parseSequenceSet('1,,2', 5));
});

test('sections and partials', () => {
  assert.deepEqual(parseSection('BODY.PEEK[1.2.MIME]<10.20>'), { peek: true, binary: false, path: [1, 2], kind: 'MIME', fields: [], spec: '1.2.MIME', partial: { start: 10, length: 20 } });
  assert.deepEqual(parseSection('BODY[HEADER.FIELDS.NOT (Received "X-Spam")]').fields, ['Received', 'X-Spam']);
  assert.equal(parseSection('BODY[]').kind, '');
  assert.equal(parseSection('BODY[3.TEXT]').kind, 'TEXT');
  assert.throws(() => parseSection('BODY[MIME]'));
});

test('FETCH items: what they need and whether they set \\Seen', () => {
  const plan = (s) => parseFetchItems(tokenize([`A FETCH 1 ${s}`]).slice(3));
  assert.deepEqual([plan('FAST').needs, plan('FAST').setsSeen], ['none', false]);
  assert.equal(plan('ALL').needs, 'headers');
  assert.equal(plan('(UID BODY.PEEK[HEADER.FIELDS (Subject)])').needs, 'headers');
  assert.equal(plan('(BODYSTRUCTURE)').needs, 'full');
  assert.equal(plan('BODY[]').setsSeen, true);
  assert.equal(plan('BODY.PEEK[]').setsSeen, false);
  assert.equal(plan('RFC822.TEXT').setsSeen, true);
  assert.throws(() => plan('X-GM-LABELS'));
});

test('SEARCH evaluates flags, sets, dates and server-side text', async () => {
  const day = Date.UTC(2026, 10, 2);
  const msgs = [1, 2, 3, 4].map((n) => ({
    seq: n,
    uid: n * 10,
    deleted: n === 4,
    info: { seen: n % 2 === 0, flagged: n === 3, draft: false, entry: { id: 100 + n, date: day + (n - 2) * 86_400_000 + 3_600_000, size: n * 1000 } },
  }));
  const asked = [];
  const server = async (field, value) => {
    asked.push(`${field}:${value}`);
    return field === 'from' && value === 'ann' ? [101, 103] : [];
  };
  const run = async (s) => (await runSearch(parseSearch(tokenize([s])), msgs, server)).map((m) => m.seq);
  assert.deepEqual(await run('UNSEEN'), [1, 3]);
  assert.deepEqual(await run('CHARSET UTF-8 FROM ann NOT FLAGGED'), [1]);
  assert.deepEqual(await run('OR FLAGGED DELETED'), [3, 4]);
  assert.deepEqual(await run('UID 20:30'), [2, 3]);
  assert.deepEqual(await run('2:*'), [2, 3, 4]);
  assert.deepEqual(await run('SINCE 2-Nov-2026'), [2, 3, 4]);
  assert.deepEqual(await run('ON 2-Nov-2026'), [2]);
  assert.deepEqual(await run('BEFORE 2-Nov-2026 UNDELETED'), [1]);
  assert.deepEqual(await run('LARGER 2500 (SMALLER 4000)'), [3]);
  assert.deepEqual(await run('SUBJECT ""'), [1, 2, 3, 4]);
  assert.deepEqual(await run('HEADER Message-ID "<x@y>"'), []);
  assert.ok(asked.includes('msgid:<x@y>'));
  await assert.rejects(() => run('CHARSET KOI8-R ALL'), /UTF-8/);
});
