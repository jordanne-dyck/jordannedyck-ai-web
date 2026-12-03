// Unit tests for reading the backend's /chat stream (lib/answer-engine.ts): npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineEvents, fetchEngine, isStaleSocket } from '../lib/answer-engine.ts';

// A body that arrives in the given pieces, split wherever the network splits it.
const body = (...pieces) =>
  new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(new TextEncoder().encode(p));
      controller.close();
    },
  });

const read = async (stream) => {
  const events = [];
  for await (const e of engineEvents(stream)) events.push(e);
  return events;
};

test('one event per line, in order', async () => {
  const events = await read(body('{"type":"meta","fixed":null}\n{"type":"text","delta":"Hi"}\n{"type":"done"}\n'));
  assert.deepEqual(events.map((e) => e.type), ['meta', 'text', 'done']);
  assert.equal(events[1].delta, 'Hi');
});

test('a line split across chunks, and a multi-byte character split across chunks', async () => {
  const bytes = new TextEncoder().encode('{"type":"text","delta":"café — ok"}\n');
  const cut = bytes.indexOf(0xc3) + 1;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut));
      controller.close();
    },
  });
  const events = await read(stream);
  assert.deepEqual(events, [{ type: 'text', delta: 'café — ok' }]);
});

test('a last line without a newline still counts; blank lines are skipped', async () => {
  const events = await read(body('{"type":"meta"}\n\n', '{"type":"error","reason":"timeout","message":"The answer timed out."}'));
  assert.deepEqual(events.map((e) => e.type), ['meta', 'error']);
});

test('a delta carrying newlines stays one event', async () => {
  const events = await read(body(JSON.stringify({ type: 'text', delta: 'a\n\n{{timeline}}\n\nb' }) + '\n'));
  assert.equal(events.length, 1);
  assert.equal(events[0].delta, 'a\n\n{{timeline}}\n\nb');
});

// fetchEngine: one retry on a stale keep-alive socket (a restarted backend pod).
const staleSocket = () => Object.assign(new TypeError('fetch failed'), {
  cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
});
const fakeFetch = (...outcomes) => {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const next = outcomes.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { impl, calls };
};
const init = () => ({ method: 'POST', body: '{"messages":[]}', signal: new AbortController().signal });

test('a stale socket is retried once and the second answer is returned', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const ok = new Response('ok');
  const { impl, calls } = fakeFetch(staleSocket(), ok);
  const res = await fetchEngine('http://b/chat', init(), impl);
  assert.equal(res, ok);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, '{"messages":[]}');
});

test('two stale sockets in a row: the second error is thrown, no third try', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const second = staleSocket();
  const { impl, calls } = fakeFetch(staleSocket(), second);
  await assert.rejects(fetchEngine('http://b/chat', init(), impl), (e) => e === second);
  assert.equal(calls.length, 2);
});

test('a timeout, a refused connection or another error is not retried', async () => {
  const timeout = new DOMException('timed out', 'TimeoutError');
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  for (const error of [timeout, refused, new Error('boom')]) {
    const { impl, calls } = fakeFetch(error);
    await assert.rejects(fetchEngine('http://b/chat', init(), impl), (e) => e === error);
    assert.equal(calls.length, 1);
  }
});

test('a stale socket after the signal has aborted is not retried', async () => {
  const controller = new AbortController();
  controller.abort();
  const { impl, calls } = fakeFetch(staleSocket());
  await assert.rejects(fetchEngine('http://b/chat', { body: '{}', signal: controller.signal }, impl));
  assert.equal(calls.length, 1);
});

test('isStaleSocket matches the undici socket and reset codes only', () => {
  assert.equal(isStaleSocket(staleSocket()), true);
  assert.equal(isStaleSocket(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })), true);
  assert.equal(isStaleSocket(Object.assign(new Error('x'), { cause: { code: 'UND_ERR_SOCKET' } })), false);
  assert.equal(isStaleSocket(new TypeError('fetch failed')), false);
});
