// readBodyText decodes the request body as UTF-8 across chunk boundaries
// (pre-release review t4). The router sends the classification prompt as JSON
// over 127.0.0.1; TCP chunks do not respect character boundaries, and a
// per-chunk toString('utf8') turned a character split across two chunks into
// U+FFFD replacement characters — silently corrupting the prompt the
// classifier scores. A streaming TextDecoder keeps split characters intact,
// and a size cap keeps a runaway client from growing the buffer without
// bound (413 on overflow).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readBodyText } from '../dist/server.js';

function fakeReq(chunks) {
  const ee = new EventEmitter();
  ee.destroy = () => {};
  queueMicrotask(() => {
    for (const c of chunks) ee.emit('data', c);
    ee.emit('end');
  });
  return ee;
}

test('keeps a 4-byte character split across chunk boundaries intact', async () => {
  // 'a' + 4-byte emoji + 'b': split after the FIRST byte of the emoji.
  const buf = Buffer.from('a\u{1F60A}b', 'utf8');
  const text = await readBodyText(fakeReq([buf.subarray(0, 2), buf.subarray(2)]));
  assert.equal(text, 'a\u{1F60A}b');
});

test('keeps a 2-byte character split across chunk boundaries intact', async () => {
  // 'u' + two-byte umlaut: split between the two bytes of the umlaut.
  const buf = Buffer.from('u\u00FC', 'utf8');
  const text = await readBodyText(fakeReq([buf.subarray(0, 2), buf.subarray(2)]));
  assert.equal(text, 'u\u00FC');
});

test('rejects a body above the cap with a 413 status payload', async () => {
  const req = fakeReq([Buffer.alloc(1024, 0x61), Buffer.alloc(1024, 0x62)]);
  await assert.rejects(readBodyText(req, 1024), (e) => e.statusCode === 413);
});
