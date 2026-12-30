import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { commandClock } from './test-command-clock.mjs';
import { runTestProcess } from './test-process.mjs';

test('a command clock waits for the actual handshake and keeps advancing through the cleanup deadline', async (t) => {
  await commandClock(t, /ready\n/);
  const calls = /** @type {string[]} */ ([]);
  const finished = new Promise((done) => {
    setTimeout(() => {
      calls.push('deadline');
      setTimeout(() => {
        calls.push('cleanup');
        done(true);
      }, 70);
    }, 50);
  });
  const child = `
    setTimeout(()=>{
       process.stdin.once('data',()=>process.stderr.write('ready\\n'));
       process.stdout.write('waiting\\n');
    },175);
  `;
  const result = await runTestProcess({ exe: process.execPath, cwd: process.cwd(), env: process.env }, ['-e', child], {
    async interact(tool) {
      const [message] = await once(tool.stdout, 'data');
      assert.equal(String(message), 'waiting\n');
      assert.deepEqual(calls, []);
      tool.stdin.end('release');
    },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr.toString(), 'ready\n');
  assert.equal(await Promise.race([finished, delay(2000, false, { ref: false })]), true);
  assert.deepEqual(calls, ['deadline', 'cleanup']);
});
