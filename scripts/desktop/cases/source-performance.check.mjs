import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPinia, defineStore } from 'pinia';
import * as source from './source-performance.mjs';

test('source measurements match decoded refreshes by session and acceptance by request', () => {
  const sync = defineStore('measurement', {
    state: () => ({ waiting: false }),
    actions: {
      /** @param {object} entry */
      receive(entry) {
        return entry;
      },
      /** @param {string} id */
      complete(id) {
        return id;
      },
      /** @param {string} root @param {boolean} value */
      setWaiting(root, value) {
        if (root === 'D:/fixture') this.waiting = value;
      },
      /** @param {string} root */
      isWaiting(root) {
        return this.waiting && root === 'D:/fixture';
      },
    },
  })(createPinia());
  const audit = {
    events: /** @type {import('./source-performance.mjs').SourceEvent[]} */ ([]),
    marker: 'ship-',
    acceptedNames: /** @type {(string|null)[]} */ ([]),
  };
  let currentName = 'stale';
  const stop = source.observeSourceChanges(sync, { modRoot: 'D:/fixture', sessionId: 'active' }, audit, () => currentName);
  /** @param {string} id @param {string} reason @param {string[]} sessions */
  const deliver = (id, reason, sessions) =>
    sync.receive({ id, event: { reason, result: { sessionUpdates: sessions.map((sessionId) => ({ sessionId })) } } });
  sync.setWaiting('D:/other', false);
  deliver('other', 'refresh', ['other']);
  deliver('manual', 'save', ['active']);
  sync.complete('other');
  sync.complete('manual');
  assert.equal(audit.events.length, 0);
  assert.deepEqual(audit.acceptedNames, []);
  sync.setWaiting('D:/fixture', true);
  deliver('first', 'refresh', ['second', 'active']);
  sync.setWaiting('D:/fixture', false);
  assert.deepEqual(audit.acceptedNames, []);
  currentName = 'ship-A';
  sync.complete('first');
  sync.complete('first');
  assert.deepEqual(audit.acceptedNames, ['ship-A']);
  assert.deepEqual(
    audit.events.map((event) => event.kind),
    ['waiting', 'saved', 'waiting'],
  );
  assert.equal(audit.events[1]?.sessionUpdates, 2);
  assert.equal(audit.events[1]?.accepted, true);
  deliver('delayed', 'refresh', ['active']);
  audit.events = [];
  sync.complete('delayed');
  stop();
  deliver('closed', 'refresh', ['active']);
  assert.equal(audit.events.length, 0);
  assert.deepEqual(audit.acceptedNames, ['ship-A']);
});

test('every source measurement release runs even if an earlier release fails', async () => {
  const released = /** @type {number[]} */ ([]);
  const failures = [Error('observation'), Error('sampler'), Error('session')];
  await assert.rejects(
    source.releaseSourceChecks(
      [
        async () => {
          released.push(1);
          throw failures[1];
        },
        async () => {
          released.push(2);
          throw failures[2];
        },
        async () => {
          released.push(3);
        },
      ],
      failures[0],
    ),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, failures);
      return true;
    },
  );
  assert.deepEqual(released, [1, 2, 3]);
});
