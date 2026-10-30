import test from 'node:test';
import assert from 'node:assert/strict';
import { bodyJSON } from '../src/index.mjs';

const request = (stream, signal) => new Request('https://admin.test/api/config', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' },
  body: stream, signal, duplex: 'half',
});

test('stalled upload has an absolute deadline even if cancel never resolves', async () => {
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; return new Promise(() => {}); } });
  await assert.rejects(bodyJSON(request(stream), 25), { code: 'body_timeout', status: 408 });
  assert.equal(cancelled, true);
});

test('client disconnect interrupts body read immediately', async () => {
  const controller = new AbortController();
  const result = bodyJSON(request(new ReadableStream(), controller.signal));
  controller.abort();
  await assert.rejects(result, { code: 'body_aborted', status: 408 });
});

test('already aborted uploads fail closed', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(bodyJSON(request(new ReadableStream(), controller.signal)), { code: 'body_aborted', status: 408 });
});

test('bounded reader preserves byte limit and accepts complete JSON', async () => {
  assert.deepEqual(await bodyJSON(request(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode('{"ok":true}')); c.close();
  } }))), { ok: true });
  await assert.rejects(bodyJSON(request(new ReadableStream({ start(c) {
    c.enqueue(new Uint8Array(300001));
  } }))), { code: 'size', status: 413 });
});
