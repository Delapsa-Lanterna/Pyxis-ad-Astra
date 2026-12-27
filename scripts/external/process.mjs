import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';

/** @typedef {{exe:string,cwd:string,env:NodeJS.ProcessEnv}} Launch */
/** @typedef {import('node:child_process').ChildProcessWithoutNullStreams} Child */

/** @typedef {{input?:object,rawInput?:Buffer,invalid?:boolean,expectedExit?:number,expectedError?:string,timeoutMs?:number,mcp?:(session:Awaited<ReturnType<typeof initializeMcp>>)=>Promise<void>}} Options */
/** @typedef {(args:string[],options?:Options)=>Promise<string>} Run */

/** @param {string} exe */
export async function assertExternalExecutable(exe) {
  // A GUI-only build resolves the real Windows known folders even with a redirected APPDATA.
  if (!(await readFile(exe)).includes('pyxis-ad-astra.exe cli')) {
    throw Error('Missing CLI help marker "pyxis-ad-astra.exe cli". Refusing to launch a GUI-only executable: ' + exe);
  }
}

/** @param {string} cwd */
export async function privateEnvironment(cwd) {
  const directories = ['home', 'roaming', 'local', 'temp'].map((name) => join(cwd, name));
  const [home, roaming, local, temp] = directories;
  for (const directory of directories) await mkdir(directory);
  const env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    HOME: home,
    USERPROFILE: home,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: temp,
    TMP: temp,
    WEBVIEW2_USER_DATA_FOLDER: join(cwd, 'webview'),
  };
  return { env, directories };
}

/** @param {Launch} launch @param {string[]} args @param {Options} [options] */
export async function invoke(
  { exe, cwd, env },
  args,
  { input, rawInput, invalid, expectedExit, expectedError, timeoutMs = 15000, mcp } = {},
) {
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: 'pipe' });
  const closed = new Promise((done) => child.once('close', done));
  const command = [exe, ...args].join(' ');
  /** @type {unknown[]} */
  const failures = [];
  /** @param {unknown} error */
  function stop(error) {
    failures.push(error);
    if (failures.length > 1) return;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      // A host may be waiting for a nested CLI that still owns the workspace and the pipes.
      if (process.platform === 'win32') {
        const script = join(import.meta.dirname, 'stop.ps1');
        const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, String(child.pid)], {
          windowsHide: true,
          timeout: 15000,
        });
        if (result.status !== 0) {
          failures.push(result.error ?? Error('Could not stop process tree ' + child.pid + ': ' + result.stderr));
          child.kill('SIGKILL');
        }
      } else child.kill('SIGKILL');
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stderr.on('error', stop);
  const timeout = setTimeout(() => stop(Error('Timed out after ' + timeoutMs + ' ms: ' + command)), timeoutMs);
  /** @type {Buffer[]} */
  const diagnostics = [];
  child.stderr.on('data', (part) => diagnostics.push(part));
  let stdout = '';
  try {
    if (mcp) {
      const session = await initializeMcp(child);
      await mcp(session);
      await session.close();
    } else {
      child.stdin.end(rawInput ?? (input ? JSON.stringify(input) + '\n' : undefined));
      stdout = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await buffer(child.stdout));
    }
  } catch (error) {
    stop(error);
  }
  const code = await closed;
  clearTimeout(timeout);
  const stderr = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(diagnostics));
  const message = command + ' exited with ' + code + '\n' + stderr;
  if (failures.length) throw new AggregateError(failures, [message, ...failures.map(String)].join('\n'));
  if (expectedExit !== undefined) assert.equal(code, expectedExit, message);
  if (invalid || expectedError !== undefined) {
    assert.ok(typeof code === 'number' && code !== 0, message);
    assert.equal(stdout, '', message);
    assert.ok(stderr.trim(), 'Missing diagnostic for ' + command);
    if (expectedError !== undefined) assert.equal(JSON.parse(stderr).code, expectedError, message);
    return stderr;
  }
  assert.equal(code, 0, message);
  assert.equal(stderr, '', message);
  return stdout;
}

/** @param {import('node:stream').Readable} stream */
async function* messages(stream) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending = '';
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      yield JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
    }
  }
  assert.equal(pending + decoder.decode(), '', 'Unexpected trailing MCP output');
}

/** @param {Child} child */
async function initializeMcp(child) {
  const responses = messages(child.stdout);
  /** @param {...object} frames */
  function send(...frames) {
    child.stdin.write(frames.map((message) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join(''));
  }
  /** @param {number|string} id @param {string} method @param {object} params */
  async function request(id, method, params) {
    send({ id, method, params });
    const response = await responses.next();
    assert.ok(!response.done, 'Unexpected EOF during ' + method);
    assert.equal(response.value.jsonrpc, '2.0');
    assert.equal(response.value.id, id);
    assert.notEqual('result' in response.value, 'error' in response.value);
    return response.value;
  }
  const protocolVersion = '2025-11-25';
  const init = await request(1, 'initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'pyxis-external-tests', version: '1' },
  });
  assert.equal(init.result.protocolVersion, protocolVersion);
  assert.ok(init.result.capabilities.tools);
  send({ method: 'notifications/initialized' });
  const list = await request(2, 'tools/list', {});
  const names = list.result.tools.map((/** @type {{name:string}} */ tool) => tool.name);
  let id = 2;
  /** @param {string} name @param {object} input */
  async function call(name, input) {
    const { result, error } = await request(++id, 'tools/call', { name, arguments: input });
    assert.ok(result && result.isError !== true, JSON.stringify(error ?? result));
    assert.ok(Array.isArray(result.content) && result.content.length > 0);
    return result.structuredContent;
  }
  function flush() {
    return new Promise((resolve, reject) => {
      child.stdin.write('', (error) => (error ? reject(error) : resolve(undefined)));
    });
  }
  async function endInput() {
    if (child.stdin.writableEnded) return;
    await new Promise((resolve) => {
      child.stdin.end(() => resolve(undefined));
    });
  }
  async function close() {
    await endInput();
    assert.ok((await responses.next()).done, 'Unexpected MCP message after EOF');
  }
  return { names, request, call, send, close, flush, endInput };
}
