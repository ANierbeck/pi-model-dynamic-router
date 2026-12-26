// CodeQL js/stack-trace-exposure (alert #1). A classifier failure answered with
// its internal text, which can name local model paths. Only the errors the
// sidecar raises on purpose keep a message (the 413 limit, malformed JSON and a
// non-string prompt); any other failure gets a fixed string and its detail on
// stderr. The tests drive the request handler itself, so a reverted catch fails.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { classifyFailure, classifyRequest } from '../dist/server.js';

function fakeReq(body) {
  const ee = new EventEmitter();
  ee.destroy = () => {};
  queueMicrotask(() => {
    ee.emit('data', typeof body === 'string' ? Buffer.from(body) : body);
    ee.emit('end');
  });
  return ee;
}

function collect() {
  const sent = [];
  return { sent, send: (code, body) => sent.push({ code, body }) };
}

const failing = {
  classify: async () => {
    throw new Error('model directory /srv/laya/model is incomplete');
  },
};
const unused = {
  classify: async () => {
    throw new Error('the classifier must not run for this request');
  },
};

test('an internal classifier failure answers with a fixed message, not its text', async () => {
  const c = collect();
  await classifyRequest(failing, fakeReq('{"prompt":"hi"}'), c.send);
  assert.deepEqual(c.sent, [{ code: 500, body: '{"error":"internal error"}' }]);
});

test('the classifier detail goes to stderr, not to the client', async () => {
  const lines = [];
  const spy = mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  try {
    const c = collect();
    await classifyRequest(failing, fakeReq('{"prompt":"hi"}'), c.send);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /model directory \/srv\/laya\/model is incomplete/);
    assert.equal(c.sent[0].body.includes('/srv/laya'), false);
  } finally {
    spy.mock.restore();
  }
});

test('an internal SyntaxError from the classifier is still an internal failure', async () => {
  const c = collect();
  const syntax = {
    classify: async () => {
      JSON.parse('{');
    },
  };
  await classifyRequest(syntax, fakeReq('{"prompt":"hi"}'), c.send);
  assert.deepEqual(c.sent, [{ code: 500, body: '{"error":"internal error"}' }]);
});

test('malformed JSON is a client error and never reaches the classifier', async () => {
  const c = collect();
  await classifyRequest(unused, fakeReq('{'), c.send);
  assert.deepEqual(c.sent, [{ code: 400, body: '{"error":"request body is not valid JSON"}' }]);
});

test('a prompt that is not a string is a client error', async () => {
  const c = collect();
  await classifyRequest(unused, fakeReq('{"prompt":3}'), c.send);
  assert.deepEqual(c.sent, [{ code: 400, body: '{"error":"prompt must be a string"}' }]);
});

test('a body over the size limit answers 413 with its own message', async () => {
  const c = collect();
  await classifyRequest(unused, fakeReq(Buffer.alloc(16 * 1024 * 1024, 'a')), c.send);
  assert.equal(c.sent[0].code, 413);
  assert.match(c.sent[0].body, /request body exceeds/);
});

test('a classified prompt answers 200 with the result', async () => {
  const ok = { classify: async (prompt) => ({ category: 'simple', echo: prompt }) };
  const c = collect();
  await classifyRequest(ok, fakeReq('{"prompt":"hi"}'), c.send);
  assert.deepEqual(c.sent, [{ code: 200, body: '{"category":"simple","echo":"hi"}' }]);
});

test('classifyFailure maps a plain error to the fixed 500 body', () => {
  assert.deepEqual(classifyFailure(new Error('/secret/path')), {
    status: 500,
    body: '{"error":"internal error"}',
  });
});
