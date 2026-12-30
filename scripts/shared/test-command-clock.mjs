import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { commandTool } from './windows-test-tool.mjs';

// Hold only the test driver's clock until the actual fixture reports readiness.
// Then follow elapsed time for both the command and any cleanup timers it starts.
/** @param {import('node:test').TestContext} t @param {RegExp} marker @param {'stderr'|'stdout'|'exit'} [phase] */
export async function commandClock(t, marker, phase = 'stderr') {
  if (process.platform === 'win32') await commandTool();
  const processes = channel('child_process');
  const clock = t.mock.timers;
  /** @type {NodeJS.Timeout|undefined} */
  let ticker;
  function begin() {
    let previous = Math.floor(performance.now());
    ticker = setInterval(() => {
      const now = Math.floor(performance.now());
      clock.tick(now - previous);
      previous = now;
    }, 10);
  }
  /** @param {unknown} event */
  function observe(event) {
    const child = /** @type {{process:import('node:child_process').ChildProcess}} */ (event).process;
    child.once('spawn', () => {
      let text = '';
      const stream = phase === 'stdout' ? child.stdout : child.stderr;
      /** @param {Buffer} piece */
      function check(piece) {
        text += piece.toString();
        if (!marker.test(text)) return;
        stream?.off('data', check);
        if (phase === 'exit') child.once('close', begin);
        else begin();
      }
      stream?.on('data', check);
    });
  }
  // The real watchdog is independent of the test clock. Missing output must fail the case.
  let overdue = false;
  const guard = setTimeout(() => {
    overdue = true;
    clock.tick(30000);
  }, 30000);
  clock.enable({ apis: ['setTimeout'] });
  processes.subscribe(observe);
  t.after(() => {
    processes.unsubscribe(observe);
    if (ticker) clearInterval(ticker);
    clock.reset();
    clearTimeout(guard);
    assert.ok(ticker, 'Fixture never reached ' + marker);
    assert.ok(!overdue, 'Fixture exceeded its real deadline at ' + marker);
  });
}
