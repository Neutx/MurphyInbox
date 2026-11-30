// MIME structure, BODYSTRUCTURE, ENVELOPE and sections, checked against hand-written messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressList, bodyStructure, envelope, hasCompleteHeader, sectionBytes, structure } from '../../src/mime.js';
import { serialize, toBuffer } from '../../src/imap/format.js';

const crlf = (s) => Buffer.from(s.replace(/\r?\n/g, '\r\n'), 'latin1');
const imap = (v) => toBuffer(serialize(v, [])).toString('latin1');

const nested = crlf(`From: "Ann Example" <ann@example.com>
To: bob@example.org, "Last, First" <first@example.org>
Subject: =?UTF-8?B?SMOpbGxv?=
Date: Mon, 2 Nov 2026 10:00:00 +0000
Message-ID: <outer@example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="outer"

preamble
--outer
Content-Type: multipart/alternative; boundary="alt"

--alt
Content-Type: text/plain; charset=utf-8

Hello
there
--alt
Content-Type: multipart/related; boundary="rel"

--rel
Content-Type: text/html; charset=utf-8

<p>Hello <img src="cid:logo"></p>
--rel
Content-Type: image/png; name="logo.png"
Content-ID: <logo>
Content-Transfer-Encoding: base64
Content-Disposition: inline; filename="logo.png"

iVBORw0KGgo=
--rel--
--alt--
--outer
Content-Type: application/pdf; name="=?UTF-8?B?w6l0w6kucGRm?="
Content-Disposition: attachment; filename*0*=UTF-8''%C3%A9t; filename*1*=%C3%A9.pdf
Content-Transfer-Encoding: base64

JVBERi0xLjQ=
--outer
Content-Type: message/rfc822

From: carol@example.net
Subject: Inner
Message-ID: <inner@example.net>
Content-Type: text/plain

Inner body
--outer--
epilogue
`);

test('BODYSTRUCTURE of mixed, alternative, related, encoded filenames and a nested message', () => {
  const root = structure(nested);
  const bs = imap(bodyStructure(root));
  assert.match(bs, /^\(\(\("text" "plain" \("charset" "utf-8"\) NIL NIL "7bit" 12 2 NIL NIL NIL NIL\)/);
  assert.match(bs, /\("text" "html" \("charset" "utf-8"\) NIL NIL "7bit" 33 1 NIL NIL NIL NIL\)/);
  assert.match(bs, /\("image" "png" \("name" "logo.png"\) "<logo>" NIL "base64" 12 NIL \("inline" \("filename" "logo.png"\)\) NIL NIL\) "related"/);
  assert.match(bs, /"alternative" \("boundary" "alt"\) NIL NIL NIL\)/);
  // RFC 2047 name kept as written; RFC 2231 continuations joined into one filename*.
  assert.match(bs, /\("application" "pdf" \("name" "=\?UTF-8\?B\?w6l0w6kucGRm\?="\) NIL NIL "base64" 12 NIL \("attachment" \("filename\*" "UTF-8''%C3%A9t%C3%A9.pdf"\)\) NIL NIL\)/);
  assert.match(bs, /\("message" "rfc822" NIL NIL NIL "7bit" 112 \(NIL "Inner"/);
  assert.match(bs, /"<inner@example\.net>"\) \("text" "plain" NIL NIL NIL "7bit" 10 1 NIL NIL NIL NIL\) 6 NIL NIL NIL NIL\)/);
  assert.match(bs, /\(NIL "Inner" \(\(NIL NIL "carol" "example.net"\)\)/);
  assert.match(bs, /"mixed" \("boundary" "outer"\) NIL NIL NIL\)$/);
  // BODY (basic) has no extension data.
  assert.doesNotMatch(imap(bodyStructure(root, false)), /"boundary"/);
});

test('sections are exact byte ranges', () => {
  const root = structure(nested);
  const text = (spec) => sectionBytes(root, nested, spec)?.toString('latin1');
  assert.equal(text({ path: [1, 1], kind: '' }), 'Hello\r\nthere');
  assert.equal(text({ path: [1, 2, 1], kind: '' }), '<p>Hello <img src="cid:logo"></p>');
  assert.equal(text({ path: [1, 2, 2], kind: '' }), 'iVBORw0KGgo=');
  assert.match(text({ path: [1, 2, 2], kind: 'MIME' }), /^Content-Type: image\/png; name="logo.png"\r\n[\s\S]*\r\n\r\n$/);
  assert.equal(text({ path: [3], kind: 'HEADER' }), 'From: carol@example.net\r\nSubject: Inner\r\nMessage-ID: <inner@example.net>\r\nContent-Type: text/plain\r\n\r\n');
  assert.equal(text({ path: [3], kind: 'TEXT' }), 'Inner body');
  assert.equal(text({ path: [3, 1], kind: '' }), 'Inner body');
  assert.equal(text({ path: [], kind: 'HEADER.FIELDS', fields: ['subject', 'FROM'] }), 'From: "Ann Example" <ann@example.com>\r\nSubject: =?UTF-8?B?SMOpbGxv?=\r\n\r\n');
  assert.doesNotMatch(text({ path: [], kind: 'HEADER.FIELDS.NOT', fields: ['Subject'] }), /Subject/);
  assert.equal(text({ path: [], kind: 'TEXT' }).startsWith('preamble\r\n--outer\r\n'), true);
  assert.equal(text({ path: [9], kind: '' }), undefined);
  assert.equal(text({ path: [1, 1, 1], kind: '' }), undefined);
  assert.equal(sectionBytes(root, nested, { path: [], kind: '' }).length, nested.length);
});

test('a single-part message is its own part 1', () => {
  const msg = crlf('Subject: Hi\n\nJust text\n');
  const root = structure(msg);
  assert.equal(imap(bodyStructure(root)), '("text" "plain" ("charset" "us-ascii") NIL NIL "7bit" 11 1 NIL NIL NIL NIL)');
  assert.equal(sectionBytes(root, msg, { path: [1], kind: '' }).toString(), 'Just text\r\n');
  assert.equal(sectionBytes(root, msg, { path: [2], kind: '' }), null);
});

test('ENVELOPE keeps header text as written and defaults sender and reply-to to from', () => {
  const env = imap(envelope(structure(nested).headers));
  assert.equal(
    env,
    '("Mon, 2 Nov 2026 10:00:00 +0000" "=?UTF-8?B?SMOpbGxv?=" (("Ann Example" NIL "ann" "example.com")) (("Ann Example" NIL "ann" "example.com")) (("Ann Example" NIL "ann" "example.com")) ((NIL NIL "bob" "example.org") ("Last, First" NIL "first" "example.org")) NIL NIL NIL "<outer@example.com>")',
  );
  assert.deepEqual(addressList('undisclosed-recipients:;'), [[null, null, 'undisclosed-recipients', null], [null, null, null, null]]);
  assert.deepEqual(addressList('a@x.test (Ann)'), [['Ann', null, 'a', 'x.test']]);
  // 8-bit header bytes go out as a literal, unchanged.
  const utf8 = Buffer.from('From: Zoë <z@x.test>\r\n\r\n', 'utf8');
  assert.match(imap(envelope(structure(utf8).headers)), /\(\(\{4\}\r\nZo\xc3\xab NIL "z" "x.test"\)\)/);
});

test('header completeness of a truncated prefix', () => {
  assert.equal(hasCompleteHeader(crlf('A: b\n\nbody')), true);
  assert.equal(hasCompleteHeader(crlf('A: b\nC: d\n')), false);
});

test('empty and broken multiparts still give a valid structure', () => {
  const noParts = crlf('Content-Type: multipart/mixed; boundary="x"\n\nnothing here\n');
  assert.match(imap(bodyStructure(structure(noParts))), /^\(\("text" "plain" \("charset" "us-ascii"\) NIL NIL "7bit" 0 0 NIL NIL NIL NIL\) "mixed"/);
  const encodedMessage = crlf('Content-Type: message/rfc822\nContent-Transfer-Encoding: base64\n\nRnJvbTogYUBiCgpoaQ==\n');
  assert.match(imap(bodyStructure(structure(encodedMessage))), /^\("application" "octet-stream"/);
});
