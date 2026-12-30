import assert from 'node:assert/strict';
import { startTestProcess } from '../shared/test-process.mjs';
import { within } from '../shared/test-deadline.mjs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { join, dirname, basename } from 'node:path';
import { root, executable, writeJson, run } from './runtime.mjs';

/** @param {string} config @param {string} operation @param {Record<string, unknown>} [extra] */
export async function command(config, operation, extra = {}) {
  const path = join(dirname(config), 'requests/' + operation + '-' + randomUUID() + '.json');
  await writeJson(path, { configRoot: config, ...extra });
  const result = await run('host-' + basename(path, '.json'), executable, [operation, path]);
  return JSON.parse(result.stdout);
}

export class Session {
  /** @param {Awaited<ReturnType<typeof startTestProcess>>} owner @param {number} timeout */
  constructor(owner, timeout) {
    this.owner = owner;
    this.timeout = timeout;
    this.sequence = 0;
    /** @type {Map<number,{done:(value:object)=>void,fail:(error:Error)=>void}>} */
    this.pending = new Map();
    /** @type {Error|undefined} */
    this.failure = undefined;
    /** @type {Promise<void>|undefined} */
    this.closing = undefined;
    this.shutdownSent = false;
    this.reader = createInterface({ input: owner.child.stdout });
    this.reader.on('line', (line) => {
      try {
        const response = JSON.parse(line);
        const entry = this.pending.get(response.id);
        if (!entry) throw Error('Unexpected analysis response id ' + response.id);
        this.pending.delete(response.id);
        entry.done(response);
      } catch (error) {
        this.abort(error);
      }
    });
    this.reader.on('error', (error) => this.abort(error));
    this.exit = owner
      .finish()
      .then(
        ({ status, stderr }) => {
          if (status !== 0 || !this.shutdownSent || this.pending.size)
            this.abort(Error('Analysis host exited with ' + status + ': ' + stderr.toString('utf8')));
        },
        (error) => this.abort(error),
      )
      .finally(() => this.reader.close());
  }

  /** @param {unknown} reason */
  abort(reason) {
    if (this.failure) return;
    const error = reason instanceof Error ? reason : Error(String(reason));
    this.failure = error;
    for (const response of this.pending.values()) response.fail(error);
    this.pending.clear();
    this.owner.stop(error);
  }

  /** @param {string} config @param {string} java @param {number} [timeout] */
  static async start(config, java, timeout = 180000) {
    const path = join(dirname(config), 'requests/session-' + randomUUID() + '.json');
    await writeJson(path, { configRoot: config, java });
    const owner = await startTestProcess({ exe: executable, cwd: root, env: process.env }, ['run', path], { interactive: true });
    return new Session(owner, timeout);
  }

  async hello() {
    const sample = await this.request('hello');
    this.pid = sample.value.pid;
    return sample;
  }

  /** @param {string} op @param {Record<string, unknown>} [params] @param {boolean} [error] */
  async request(op, params = {}, error = false) {
    if (this.failure) throw this.failure;
    if (this.shutdownSent) throw Error('Analysis session is closing');
    const id = ++this.sequence;
    this.shutdownSent = op === 'shutdown';
    const started = performance.now();
    /** @type {{error?:object,result?:ReturnType<typeof JSON.parse>}} */
    let reply;
    try {
      reply = await within(
        'analysis request ' + op,
        this.timeout,
        () =>
          new Promise((done, fail) => {
            this.pending.set(id, { done, fail });
            this.owner.child.stdin.write(JSON.stringify({ id, op, ...params }) + '\n');
          }),
      );
    } catch (failure) {
      this.abort(failure);
      throw failure;
    } finally {
      this.pending.delete(id);
    }
    assert.equal(Boolean(reply.error), error, JSON.stringify(reply));
    return { value: reply.result ?? reply.error, milliseconds: performance.now() - started };
  }

  close() {
    return (this.closing ??= this.shutdown());
  }

  async shutdown() {
    try {
      if (!this.pid) await this.hello();
      await this.request('shutdown');
      this.owner.child.stdin.end();
      await within('analysis host exit', Math.min(15000, this.timeout), () => this.exit);
    } catch (error) {
      this.abort(error);
    }
    await this.exit;
    if (this.failure) throw this.failure;
    assert.throws(() => process.kill(this.pid, 0), { code: 'ESRCH' });
  }
}
