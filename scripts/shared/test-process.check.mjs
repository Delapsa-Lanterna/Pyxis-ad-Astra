import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, constants } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { commandClock } from './test-command-clock.mjs';
import { runTestProcess } from './test-process.mjs';
import { TestWorkspace } from './test-workspace.mjs';
import { windowsTestTool } from './windows-test-tool.mjs';

const consoleTool = windowsTestTool('test-console-client', [join(import.meta.dirname, 'test-console-client.cs')]);

const launch = { exe: process.execPath, env: { SystemRoot: process.env.SystemRoot }, cwd: process.cwd() };

test('a failed launch preserves the requested executable and system error', async (t) => {
  const work = await TestWorkspace.create(tmpdir(), 'pyxis-missing-tool');
  t.after(() => work.close());
  const exe = work.path('missing-test-tool.exe');
  await assert.rejects(runTestProcess({ ...launch, exe }, []), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.message.includes(exe));
    assert.equal(error.errors[0].code, 'ENOENT');
    assert.match(error.message, /ENOENT/);
    return true;
  });
});

test('an ordinary command failure returns both original byte streams and its exit code', async () => {
  const input = Buffer.from([255, 0, 10, 13, 0]);
  const child = 'process.stdout.write(require("node:fs").readFileSync(0)); process.stderr.write("tool failed"); process.exitCode=17';
  const result = await runTestProcess(launch, ['-e', child], { input });
  assert.equal(result.status, 17);
  assert.deepEqual(result.stdout, input);
  assert.equal(result.stderr.toString(), 'tool failed');
});

// Exercise the actual command timer before any handshake, independently of tool startup speed.
test('a command that never speaks still has a real deadline', async () => {
  await assert.rejects(runTestProcess(launch, ['-e', 'setTimeout(()=>{},10000)'], { timeoutMs: 150 }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /Timed out after 150 ms/);
    return true;
  });
});

test('a stuck interaction cannot outlive its command deadline, including after a clean child exit', async (t) => {
  await commandClock(t, /peer-ready/, 'exit');
  // A broken protocol handler may never resolve, even after its peer has closed.
  const controller = new AbortController();
  const stalled = new Promise((resolve) => controller.signal.addEventListener('abort', () => resolve(undefined)));
  const guard = setTimeout(() => controller.abort(), 4000);
  try {
    const started = performance.now();
    await assert.rejects(
      runTestProcess(launch, ['-e', 'process.stderr.write("peer-"+"ready");'], {
        timeoutMs: 1000,
        interact: async () => {
          await stalled;
        },
      }),
      (error) => {
        assert.ok(error instanceof AggregateError, String(error));
        assert.match(error.message, /Timed out after 1000 ms/);
        assert.match(error.message, /peer-ready/);
        assert.match(error.message, /exited with 0/);
        return true;
      },
    );
    assert.ok(
      !controller.signal.aborted,
      'the watchdog had to release the stalled interaction after ' + (performance.now() - started) + ' ms',
    );
  } finally {
    clearTimeout(guard);
    controller.abort();
  }
});

test('an exiting parent cannot strand an inheriting tool or its working directory', { skip: process.platform !== 'win32' }, async (t) => {
  const work = await TestWorkspace.create(tmpdir(), 'orphan test [中文]');
  // Node normally closes its own Windows job on exit. A detached descendant still inherits our outer job.
  const parent = `
    const {spawn}=require('node:child_process');
    const copy=spawn(process.execPath,['-e','process.send(process.pid);setTimeout(()=>{},8000)'],{stdio:['inherit','inherit','inherit','ipc'],detached:true,windowsHide:true});
    copy.once('message',pid=>process.stdout.write('orphan='+pid+'\\n',()=>process.exit(0)));
  `;
  // Only the test runner may stop this child. A long-lived unrelated process must survive.
  const peer = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: 'pipe', windowsHide: true });
  const closed = new Promise((resolve) => peer.once('close', resolve));
  let nested = 0;
  t.after(async () => {
    peer.stdin.end();
    await closed;
    // Even if ownership regresses the fixture expires on its own. Never kill by a PID received on stdout.
    if (nested) {
      const end = performance.now() + 11000;
      for (;;) {
        try {
          process.kill(nested, 0);
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') break;
          throw error;
        }
        if (performance.now() > end) throw Error('Orphan not released: ' + nested);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    await work.close();
  });
  await commandClock(t, /orphan=\d+\n/, 'stdout');
  await assert.rejects(runTestProcess({ ...launch, cwd: work.root }, ['-e', parent], { timeoutMs: 2000 }), (error) => {
    assert.ok(error instanceof AggregateError, String(error));
    const id = /orphan=(\d+)/.exec(error.message);
    assert.ok(id, error.message);
    nested = Number(id[1]);
    assert.match(error.message, /A test descendant survived its parent/);
    assert.throws(() => process.kill(nested, 0), { code: 'ESRCH' });
    assert.equal(peer.exitCode, null);
    return true;
  });
  await work.close();
});

test(
  'a timed out protocol still reports the byte streams and terminates its descendants',
  { skip: process.platform !== 'win32' },
  async (t) => {
    await commandClock(t, /child=\d+\n/);
    const code = `
   const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},6000)'],{stdio:'inherit',windowsHide:true});
   process.stderr.write('child='+c.pid+'\\n');
   process.stdout.write('started\\n');
  `;
    let reply = '';
    await assert.rejects(
      runTestProcess(launch, ['-e', code], {
        timeoutMs: 1500,
        async interact(child) {
          for await (const bytes of child.stdout) reply += String(bytes);
        },
      }),
      (error) => {
        assert.ok(error instanceof AggregateError);
        assert.match(error.message, /Timed out after 1500 ms/);
        assert.equal(reply, 'started\n');
        const pid = /child=(\d+)/.exec(error.message);
        assert.ok(pid, error.message);
        assert.throws(() => process.kill(Number(pid[1]), 0), { code: 'ESRCH' });
        return true;
      },
    );
  },
);

test('parallel commands preserve empty arguments, backslashes, quotes and independent byte streams', async () => {
  const args = ['', 'trailing spaces  ', 'a\\b\\"c', '中文 🌠', 'word "two"', 'x\\'];
  const program = 'process.stdout.write(JSON.stringify(process.argv.slice(1))); process.stderr.write(require("node:fs").readFileSync(0))';
  const samples = await Promise.all(
    [0, 1, 2, 3].map((id) => runTestProcess(launch, ['-e', program, ...args, String(id)], { input: Buffer.from([id, 0, 255]) })),
  );
  for (const [index, sample] of samples.entries()) {
    assert.equal(sample.status, 0);
    assert.deepEqual(JSON.parse(sample.stdout.toString()), [...args, String(index)]);
    assert.deepEqual(sample.stderr, Buffer.from([index, 0, 255]));
  }
});

test('protocol failure terminates the owned process and keeps its original error first', async () => {
  const failure = Error('bad handshake');
  let peer = 0;
  await assert.rejects(
    runTestProcess(launch, ['-e', 'console.log(process.pid); setTimeout(()=>{},6000)'], {
      async interact(child) {
        for await (const bytes of child.stdout) {
          peer = Number(bytes.toString().trim());
          throw failure;
        }
      },
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0], failure);
      return true;
    },
  );
  assert.ok(peer > 0);
  assert.throws(() => process.kill(peer, 0), { code: 'ESRCH' });
});

for (const status of [0, 17])
  test(
    'a compiler can own temporary workers without changing compiler status ' + status,
    { skip: process.platform !== 'win32' },
    async () => {
      const work = await TestWorkspace.create(tmpdir(), 'compiler workers');
      await work.run(async () => {
        const source = `
      const child=require('node:child_process').spawn(process.execPath,['-e','process.send(process.pid);setTimeout(()=>{},15000)'],{stdio:['inherit','inherit','inherit','ipc'],detached:true,windowsHide:true});
      child.once('message',pid=>process.stdout.write(String(pid),()=>process.exit(${status})));
    `;
        const result = await runTestProcess({ ...launch, cwd: work.root }, ['-e', source], { compiler: true });
        assert.equal(result.status, status);
        const pid = Number(result.stdout.toString());
        assert.ok(pid > 0);
        assert.ok(result.releasedWorkers?.toLowerCase().includes('node.exe[' + pid + ']'));
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        assert.equal(result.stderr.length, 0);
      });
    },
  );

for (const busy of [false, true])
  test(
    'a hidden Windows console ' + (busy ? 'that stays open fails the command' : 'can finish closing after the CLI exits'),
    { skip: process.platform !== 'win32' },
    async () => {
      const holder = await consoleTool();
      const inner = "console.log(process.pid); process.stdin.once('data',()=>{process.stdin.pause();process.exitCode=17});";
      const outer =
        'const status=require("node:child_process").spawnSync(process.execPath,["-e",' +
        JSON.stringify(inner) +
        '],{stdio:"inherit",windowsHide:true});process.exitCode=status.status??2;';
      /** @type {{peer:import('node:child_process').ChildProcessWithoutNullStreams,closed:Promise<number|null>}[]} */
      const observers = [];
      let diagnostic = '',
        state = '';
      try {
        const work = runTestProcess(launch, ['-e', outer], {
          async interact(child) {
            const [hello] = await once(child.stdout, 'data');
            const pid = Number(hello.toString().trim());
            assert.ok(Number.isSafeInteger(pid) && pid > 0);
            const peer = spawn(holder, [String(pid), busy ? 'hold' : 'release'], { stdio: 'pipe', windowsHide: true });
            const closed = new Promise(/** @param {(code:number|null)=>void} done */ (done) => peer.once('close', done));
            observers.push({ peer, closed });
            peer.stderr.on('data', (chunk) => {
              diagnostic += String(chunk);
            });
            peer.stdout.on('data', (chunk) => {
              state += String(chunk);
            });
            await Promise.race([once(peer.stdout, 'data'), closed]);
            assert.equal(state.trim(), 'attached', diagnostic);
            child.stdin.end('exit\n');
          },
        });
        if (busy) {
          await assert.rejects(work, /A test descendant survived its parent: .*conhost\.exe\[\d+\]/i);
          return;
        }
        const result = await work;
        assert.equal(result.status, 17, result.stderr.toString());
        assert.equal(await observers[0]?.closed, 0, diagnostic);
        assert.deepEqual(state.trim().split(/\r?\n/), ['attached', 'released']);
      } finally {
        for (const { peer, closed } of observers) {
          if (peer.exitCode === null && peer.signalCode === null) peer.kill();
          await closed;
        }
      }
    },
  );

// A worker with a matching basename must still count as a real leftover.
test('a non-system executable named conhost.exe cannot hide a leaked worker', { skip: process.platform !== 'win32' }, async () => {
  const work = await TestWorkspace.create(tmpdir(), 'console worker');
  await work.run(async () => {
    const copy = work.path('conhost.exe');
    await copyFile(await consoleTool(), copy, constants.COPYFILE_EXCL);
    const parent = `
        const worker=require('node:child_process').spawn(process.argv[1],['worker'],{windowsHide:true,detached:true,stdio:['ignore','pipe','inherit']});
        worker.stdout.once('data',()=>process.stdout.write('ready='+worker.pid+'\\n',()=>process.exit(0)));
    `;
    await assert.rejects(runTestProcess({ ...launch, cwd: work.root }, ['-e', parent, copy]), (error) => {
      assert.ok(error instanceof AggregateError, String(error));
      const pid = /ready=(\d+)/.exec(error.message);
      assert.ok(pid, error.message);
      assert.match(error.message, /A test descendant survived its parent/);
      assert.ok(error.message.toLowerCase().includes('conhost.exe[' + pid[1] + ']'), error.message);
      assert.throws(() => process.kill(Number(pid[1]), 0), { code: 'ESRCH' });
      return true;
    });
  });
});
