import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { installWorkspaceTiming, summarizeWorkspaceTiming } from './workspace-timing.mjs';
import { pickerSaveReady, summarizePickerSave } from './cases/picker-performance.mjs';
import { assertSourceNames } from './cases/source-performance.mjs';

async function csvAudit() {
  const source = await readFile(new URL('../../src/test/desktop/csv-audit.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  }).outputText;
  const { installCsvAudit } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
  return installCsvAudit;
}

test('source batches accept only actual writes in order and finish with the last value', () => {
  const written = ['first', 'second', 'last'];
  assertSourceNames(written, ['last'], 1);
  assertSourceNames(written, ['first', 'last'], 2);
  assertSourceNames(written, written, 3);
  for (const accepted of [[null, 'last'], ['other', 'last'], ['second', 'first', 'last'], ['first', 'first', 'last'], ['second'], []])
    assert.throws(() => assertSourceNames(written, accepted, accepted.length), assert.AssertionError);
  assert.throws(() => assertSourceNames(written, ['last'], 2), assert.AssertionError);
});

test('CSV switches require a different starting table', async () => {
  const install = await csvAudit();
  const previous = new Map(['window', 'document'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    Object.defineProperty(globalThis, 'document', { value: { querySelector: () => ({ textContent: '舰船' }) }, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: { fetch }, configurable: true });
    await assert.rejects(install().measure('舰船', 'switch', 1), /CSV switch starts on the requested table: 舰船/);
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('CSV readiness observes real IPC requests with a frozen Tauri invoke', async () => {
  const installCsvAudit = await csvAudit();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const response = new Response('{}');
  const invoke = Object.freeze({
    invoke() {
      throw Error('Unexpected invoke replacement');
    },
  });
  const host = {
    fetch: (/** @type {string} */ url) => {
      assert.equal(url, 'http://ipc.localhost/query_csv_source_options');
      return Promise.resolve(response);
    },
    __TAURI_INTERNALS__: invoke,
  };
  Object.defineProperty(globalThis, 'window', { value: host, configurable: true });
  try {
    const audit = installCsvAudit();
    const result = Reflect.get(host, 'fetch')('http://ipc.localhost/query_csv_source_options');
    assert.equal(audit.calls.length, 1);
    assert.equal(audit.calls[0].command, 'query_csv_source_options');
    assert.equal(audit.calls[0].end, null);
    assert.equal(await result, response);
    assert.equal(typeof audit.calls[0].end, 'number');
    assert.equal(host.__TAURI_INTERNALS__, invoke);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('request identities correlate timings and concurrent backend intervals count once', () => {
  const phase = { name: 'workspace', start: 100, action: 110, ready: 200, painted: 230, observed: 250 };
  const call = (/** @type {string} */ request) => ({ command: 'open_project_session', request, start: 120, response: 180, audited: 185 });
  const native = (/** @type {string} */ request, /** @type {number} */ start, /** @type {number} */ duration, cat = 'backend') => ({
    name: 'open_project_session',
    cat,
    ts: start * 1000,
    dur: duration * 1000,
    args: { request },
  });
  const result = summarizeWorkspaceTiming(
    [phase],
    [call('a'), call('b'), call('missing')],
    [native('b', 140, 30), native('a', 125, 30), native('a', 130, 20, 'stage'), native('later', 300, 10, 'stage')],
  );
  assert.deepEqual(
    result.commands.map((call) => call.backendMs),
    [30, 30, null],
  );
  assert.deepEqual(
    result.commands.map((call) => call.deliveryMs),
    [30, 30, null],
  );
  assert.equal(result.commands[0]?.auditBodyMs, 5);
  assert.equal(result.stages.length, 1);
  assert.deepEqual(result.metrics, {
    'workspace.actionDelay': 10,
    'workspace.actionToPaint': 120,
    'workspace.responseToState': 20,
    'workspace.paintFrames': 30,
    'workspace.driverObservation': 20,
    'workspace.backendBusy': 45,
  });
});

test('picker waits for visible acceptance and reports a rejected preparation or save immediately', () => {
  const original = new Map(['document', '__immersiveCalls'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const calls = [{ command: 'save_project', failure: '' }];
  let visible = false;
  const status = { textContent: '保存中', checkVisibility: () => visible };
  try {
    Object.defineProperty(globalThis, '__immersiveCalls', { value: calls, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: { querySelector: () => status }, configurable: true });
    assert.equal(pickerSaveReady(), false);
    status.textContent = '已保存';
    assert.equal(pickerSaveReady(), false);
    visible = true;
    assert.equal(pickerSaveReady(), true);
    status.textContent = '未保存';
    for (const command of ['prepare_joint_edit', 'save_project']) {
      calls.push({ command, failure: 'blocked' });
      assert.throws(pickerSaveReady, { message: command + ' failed: blocked' });
      calls.pop();
    }
  } finally {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('picker saves separate page acceptance from late driver reads and check each action independently', () => {
  const states = ['未保存', '保存中', '已保存'];
  const install = { states, action: 100, ready: 360, observed: 855 };
  const clear = { states, action: 1000, ready: 1190, observed: 1200 };
  const calls = [
    { command: 'prepare_joint_edit', start: 110, duration: 75 },
    { command: 'save_project', start: 250, duration: 80 },
    { command: 'prepare_joint_edit', start: 1020, duration: 40 },
    { command: 'save_project', start: 1070, duration: 90 },
  ];
  assert.deepEqual(summarizePickerSave(install, calls), {
    beforeWrite: 150,
    prepare: 75,
    write: 80,
    accept: 30,
    ready: 260,
    driverObservation: 495,
  });
  assert.deepEqual(summarizePickerSave(clear, calls), {
    beforeWrite: 70,
    prepare: 40,
    write: 90,
    accept: 30,
    ready: 190,
    driverObservation: 10,
  });
  const bothOnInstall = calls.map((call) => (call.start === 1070 ? { ...call, start: 255 } : call));
  assert.throws(() => summarizePickerSave(install, bothOnInstall), assert.AssertionError);
  assert.throws(() => summarizePickerSave(clear, bothOnInstall), assert.AssertionError);
  assert.throws(() => summarizePickerSave({ ...install, states: ['未保存', '保存中', '未保存', '已保存'] }, calls), assert.AssertionError);
  assert.throws(() => summarizePickerSave({ ...install, ready: 310 }, calls), assert.AssertionError);
});

test('page readiness precedes driver observation and releases frame and click observers', () => {
  const original = new Map(
    ['window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame'].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  /** @type {Map<number,()=>void>} */
  const frames = new Map();
  /** @type {Set<()=>void>} */
  const listeners = new Set();
  let clock = 0,
    sequence = 0,
    ready = false;
  try {
    for (const [key, value] of Object.entries({
      window: {},
      document: {
        addEventListener: (/** @type {string} */ _name, /** @type {()=>void} */ listener) => listeners.add(listener),
        removeEventListener: (/** @type {string} */ _name, /** @type {()=>void} */ listener) => listeners.delete(listener),
      },
      performance: { timeOrigin: 1000, now: () => clock },
      requestAnimationFrame: (/** @type {()=>void} */ callback) => {
        frames.set(++sequence, callback);
        return sequence;
      },
      cancelAnimationFrame: (/** @type {number} */ id) => frames.delete(id),
    }))
      Object.defineProperty(globalThis, key, { value, configurable: true });
    installWorkspaceTiming();
    const timing = Reflect.get(globalThis.window, '__openingTiming');
    timing.begin('directory', () => ready);
    clock = 10;
    for (const listener of listeners) listener();
    ready = true;
    for (clock = 20; clock <= 40; clock += 10) {
      const batch = [...frames.values()];
      frames.clear();
      for (const frame of batch) frame();
    }
    clock = 100;
    assert.deepEqual(timing.finish('directory'), {
      name: 'directory',
      start: 1000,
      action: 1010,
      ready: 1020,
      painted: 1040,
      observed: 1100,
    });
    timing.begin('pending', () => false);
    timing.stop();
    assert.equal(frames.size, 0);
    assert.equal(listeners.size, 0);
  } finally {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
