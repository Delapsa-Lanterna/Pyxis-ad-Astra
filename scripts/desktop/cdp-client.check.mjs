import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectDesktopCdp } from './cdp-client.mjs';
import { within } from '../shared/test-deadline.mjs';

class Channel extends EventTarget {
  stopped = false;
  /** @type {number[]} */
  ids = [];
  /** @param {string} text */
  send(text) {
    const { id } = JSON.parse(text);
    this.ids.push(id);
  }
  close() {
    this.stopped = true;
    this.dispatchEvent(new Event('close'));
  }
  /** @param {unknown} message */
  reply(message) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

/** @param {import('node:test').TestContext} t */
async function open(t) {
  const socket = new Channel();
  t.mock.method(globalThis, 'fetch', async () => Response.json([{ url: 'http://tauri.localhost', webSocketDebuggerUrl: 'ws://mock' }]));
  t.mock.property(
    globalThis,
    'WebSocket',
    new Proxy(WebSocket, {
      construct() {
        queueMicrotask(() => socket.dispatchEvent(new Event('open')));
        return socket;
      },
    }),
  );
  const client = await connectDesktopCdp('http://test.invalid', 90);
  return { socket, client };
}

test('desktop CDP identifies an unanswered method and releases every remaining request', async (t) => {
  const { client, socket } = await open(t);
  try {
    await assert.rejects(
      within('outer watchdog', 900, () => client.send('Runtime.evaluate')),
      /Runtime\.evaluate/,
    );
    const work = client.send('DOM.enable');
    socket.close();
    await assert.rejects(work, /closed/);
    await assert.rejects(
      within('watchdog', 900, () => client.send('Runtime.disable')),
      /closed/,
    );
  } finally {
    await within('CDP release', 500, () => client.close());
  }
  assert.equal(socket.stopped, true);
});

test('late CDP responses cannot satisfy a newer request', async (t) => {
  const { client, socket } = await open(t);
  try {
    const first = client.send('Runtime.enable'),
      second = client.send('DOM.enable');
    socket.reply({ id: socket.ids[1], result: 'second' });
    socket.reply({ id: socket.ids[0], result: 'first' });
    assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
    const failed = client.send('broken');
    socket.reply({ id: socket.ids[2], error: { message: 'fixture' } });
    await assert.rejects(failed, /fixture/);
  } finally {
    await client.close();
  }
});
