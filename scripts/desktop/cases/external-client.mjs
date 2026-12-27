import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { invoke } from '../../external/process.mjs';
import { delay, until } from '../runtime.mjs';
import { commodityText, sampleInfo } from '../sample.mjs';

const target = { kind: 'commodity', id: 'sample_0', field: 'name' };
const read = { kind: target.kind, ids: [target.id], fields: [target.field] };
const path = 'data/campaign/commodities.csv';

/** @param {string} expected @param {string} value */
function proposal(expected, value) {
  return { operations: [{ operation: 'set_field', ...target, expected, value }] };
}

/** @param {object} plan @param {string} expected @param {string} value */
function review(plan, expected, value) {
  const { planId, files, changes } = /** @type {{planId:string,files:{path:string}[],changes:object[]}} */ (plan);
  assert.match(planId, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    files.map((file) => file.path),
    [path],
  );
  assert.deepEqual(changes, [{ operation: 'set_field', ...target, before: expected, after: value, path }]);
  return { planId, files };
}

/** @param {{committed:boolean,verified:boolean,files:object[],planId:string}} result @param {ReturnType<typeof review>} reviewed */
function receipt(result, reviewed) {
  assert.equal(result.committed, true);
  assert.equal(result.verified, true);
  assert.equal(result.planId, reviewed.planId);
  assert.deepEqual(result.files, reviewed.files);
  return { files: result.files };
}

/** @param {import('playwright').Page} page */
function holdWriteReply(page) {
  // Delay just the existing editor's affirmative answer. Native code still receives
  // and validates the complete original payload when this gate opens.
  return page.evaluateHandle(() => {
    const original = globalThis.window.fetch;
    let resume = () => {};
    const wait = new Promise((resolve) => {
      resume = () => resolve(undefined);
    });
    const gate = {
      held: false,
      delivered: false,
      release() {
        globalThis.window.fetch = original;
        resume();
      },
    };
    globalThis.window.fetch = async function (input, init) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'ipc.localhost' && url.pathname === '/reply_close') {
        const answer = JSON.parse(String(init?.body));
        if (!gate.held && answer.phase === 'guardWrite' && answer.accepted && answer.decision?.kind === 'guarded') {
          gate.held = true;
          await wait;
          const response = await original.call(this, input, init);
          gate.delivered = response.headers.get('Tauri-Response') === 'ok';
          return response;
        }
      }
      return original.call(this, input, init);
    };
    return gate;
  });
}

/** @param {import('../../external/process.mjs').Launch} launch @param {import('./registry.mjs').DesktopCase['fixture']} fixture */
export function externalClient(launch, { table, mod, notes, descriptor }) {
  const context = ['--context', 'desktop'];
  const project = ['--project', mod];
  /** @param {string} expected */
  async function disk(expected) {
    assert.equal(await readFile(table, 'utf8'), commodityText([expected, 'Second']));
  }
  /** @param {string[]} args @param {string} expected */
  async function inspect(args, expected) {
    await invoke(launch, args, {
      async mcp({ names, call }) {
        assert.ok(!names.includes('change_apply'));
        assert.equal((await call('entity_get', read)).records[0].fields.name, expected);
      },
    });
  }
  /** @param {string} expected @param {string} value @param {'desktop'|'dirty'|'independent'} mode */
  async function cli(expected, value, mode) {
    const flags = [...project, ...(mode === 'independent' ? [] : context), '--json', '--stdin'];
    const observed = await invoke(launch, ['cli', 'entity', 'get', ...flags], { input: read });
    assert.equal(JSON.parse(observed).records[0].fields.name, expected);
    const input = proposal(expected, value);
    const reviewed = review(JSON.parse(await invoke(launch, ['cli', 'change', 'plan', ...flags], { input })), expected, value);
    await disk(expected);
    const output = await invoke(launch, ['cli', 'change', 'apply', ...flags, '--access', 'apply'], {
      input: { ...input, planId: reviewed.planId },
      ...(mode === 'dirty' ? { invalid: true, expectedError: 'bridge.unsaved' } : {}),
    });
    if (mode === 'dirty') return disk(expected);
    const verify = receipt(JSON.parse(output), reviewed);
    assert.equal(JSON.parse(await invoke(launch, ['cli', 'change', 'verify', ...flags], { input: verify })).verified, true);
    await disk(value);
  }
  /** @param {string} expected @param {string} value */
  async function mcp(expected, value) {
    const changes = proposal(expected, value);
    /** @type {ReturnType<typeof review>[]} */
    const plans = [];
    await invoke(launch, ['mcp', ...project, ...context, '--access', 'propose'], {
      async mcp({ names, call }) {
        assert.ok(!names.includes('change_apply'));
        assert.equal((await call('entity_get', read)).records[0].fields.name, expected);
        plans.push(review(await call('change_plan', changes), expected, value));
      },
    });
    const [reviewed] = plans;
    assert.ok(reviewed);
    await disk(expected);
    await invoke(launch, ['mcp', ...project, ...context, '--access', 'apply'], {
      async mcp({ call }) {
        const input = { planId: reviewed.planId, ...changes };
        const verify = receipt(await call('change_apply', input), reviewed);
        assert.equal((await call('change_verify', verify)).verified, true);
        assert.equal((await call('entity_get', read)).records[0].fields.name, value);
      },
    });
    await disk(value);
  }
  /** @param {import('playwright').Page} page @param {'notifications/cancelled'|'EOF'} mode */
  async function interrupt(page, mode) {
    await invoke(launch, ['mcp', ...project, ...context, '--access', 'apply'], {
      async mcp({ call, send, request, flush, endInput }) {
        // The next successful CLI check submits these same reviewed edits.
        const plan = review(await call('change_plan', proposal('First', 'From CLI')), 'First', 'From CLI');
        const gate = await holdWriteReply(page);
        const id = 'in-flight-write';
        try {
          const start = performance.now();
          send({ id, method: 'tools/call', params: { name: 'change_apply', arguments: { planId: plan.planId } } });
          await until(() => gate.evaluate((g) => g.held), 'desktop editor approval before ' + mode, 3000);
          if (mode === 'EOF') await endInput();
          else {
            send({ method: mode, params: { requestId: id } });
            await flush();
          }
          await gate.evaluate((g) => g.release());
          await until(() => gate.evaluate((g) => g.delivered), 'real editor approval accepted', 1500);
          assert.ok(performance.now() - start < 5000, 'Editor approval must precede the native guard timeout');
        } finally {
          await gate.evaluate((g) => g.release());
          await gate.dispose();
        }
        if (mode !== 'EOF') {
          // MCP replies are ordered. A cancelled write must have no reply of its own.
          assert.deepEqual((await request('after-cancel', 'ping', {})).result, {});
          assert.equal((await call('entity_get', read)).records[0].fields.name, 'First');
        }
      },
    });
    // invoke awaits EOF, a clean exit and the absence of a late change_apply reply.
    await disk('First');
    if (mode === 'EOF') await inspect(['mcp', ...project, ...context], 'First');
  }
  /** @param {boolean} granted @param {boolean} [dirty] */
  async function removeNotes(granted, dirty = false) {
    const version = createHash('sha256').update('Initial text').digest('hex');
    const input = { operations: [{ operation: 'file_delete', path: 'notes.txt', version, confirm: true }] };
    const flags = [...project, ...context, '--access', 'apply'];
    const plan = JSON.parse(await invoke(launch, ['cli', 'change', 'plan', ...flags, '--stdin', '--json'], { input }));
    assert.deepEqual(plan.files, [{ path: 'notes.txt', beforeHash: version, afterHash: null }]);
    if (!granted) {
      await invoke(launch, ['cli', 'change', 'apply', ...flags, '--stdin', '--json'], {
        input: { ...input, planId: plan.planId },
        expectedError: 'external.denied',
      });
      assert.equal(await readFile(notes, 'utf8'), 'Initial text');
    }
    await invoke(launch, ['mcp', ...flags, ...(granted ? ['--allow-delete'] : [])], {
      async mcp({ call, request }) {
        const reviewed = await call('change_plan', input);
        assert.deepEqual(reviewed, plan);
        const submitted = { planId: reviewed.planId };
        if (!granted || dirty) {
          const { result } = await request('declined', 'tools/call', { name: 'change_apply', arguments: submitted });
          assert.equal(result.isError, true);
          assert.equal(result.structuredContent.code, dirty ? 'bridge.unsaved' : 'external.denied');
          return;
        }
        const verify = receipt(await call('change_apply', submitted), reviewed);
        assert.equal((await call('change_verify', verify)).verified, true);
      },
    });
    if (granted && !dirty) await assert.rejects(readFile(notes), { code: 'ENOENT' });
    else assert.equal(await readFile(notes, 'utf8'), 'Initial text');
    await disk('From MCP');
  }
  /** @param {string} root @param {string} expected @param {string} value @param {boolean} dirty */
  async function editNestedNotes(root, expected, value, dirty) {
    const file = 'notes.txt';
    const version = createHash('sha256').update(expected).digest('hex');
    const afterHash = createHash('sha256').update(value).digest('hex');
    const edits = [{ start: 0, end: expected.length, expected, text: value }];
    const operations = [{ operation: 'text_edit', path: file, version, edits }];
    await invoke(launch, ['mcp', '--project', root, ...context, '--access', 'apply'], {
      async mcp({ call, request }) {
        const saved = await call('file_read', { path: file });
        assert.equal(saved.text, expected);
        assert.equal(saved.version, version);
        const reviewed = await call('change_plan', { operations });
        assert.deepEqual(reviewed.files, [{ path: file, beforeHash: version, afterHash }]);
        const input = { planId: reviewed.planId };
        if (dirty) {
          const { result } = await request('dirty-parent', 'tools/call', { name: 'change_apply', arguments: input });
          assert.equal(result.isError, true);
          assert.equal(result.structuredContent.code, 'bridge.unsaved');
        } else {
          const verify = receipt(await call('change_apply', input), reviewed);
          assert.equal((await call('change_verify', verify)).verified, true);
        }
        assert.equal((await call('file_read', { path: file })).text, dirty ? expected : value);
      },
    });
    assert.equal(await readFile(join(root, file), 'utf8'), dirty ? expected : value);
  }
  async function renameShip() {
    await invoke(launch, ['mcp', ...project, ...context, '--access', 'apply', '--allow-delete', '--allow-replace'], {
      async mcp({ call }) {
        const operations = [{ operation: 'rename', kind: 'shipSpec', id: 'base', nextId: 'fresh' }];
        const reviewed = await call('change_plan', { operations });
        assert.equal(reviewed.changes[0].oldPath, 'data/hulls/base.ship');
        assert.equal(reviewed.changes[0].path, 'data/hulls/fresh.ship');
        const verify = receipt(await call('change_apply', { planId: reviewed.planId }), reviewed);
        assert.equal((await call('change_verify', verify)).verified, true);
      },
    });
  }
  /** @param {import('playwright').Page} page @param {string} other */
  async function concurrent(page, other) {
    const flags = [...context, '--access', 'apply'];
    await invoke(launch, ['mcp', ...project, ...flags], {
      timeoutMs: 30000,
      async mcp(first) {
        const modId = async () => (await first.call('project_inspect', {})).modId;
        const descriptorText = JSON.stringify({ ...sampleInfo, id: 'during_guard' });
        assert.equal(await modId(), sampleInfo.id);
        await invoke(launch, ['mcp', '--project', other, ...flags], {
          async mcp(second) {
            const a = await first.call('change_plan', proposal('Unrelated', 'Stale'));
            const b = await second.call('change_plan', proposal('First', 'Second project'));
            const gate = await holdWriteReply(page);
            async function duringApproval() {
              try {
                await until(() => gate.evaluate((g) => g.held), 'first project approval', 3000);
                assert.equal((await second.call('change_apply', { planId: b.planId })).verified, true);
                assert.equal(await readFile(join(other, path), 'utf8'), commodityText(['Second project', 'Second']));
                // Send a single unrelated source change while the reviewed write owns this root.
                await writeFile(descriptor, descriptorText);
                await delay(300);
              } finally {
                await gate.evaluate((g) => g.release());
                await gate.dispose();
              }
            }
            const [{ result }] = await Promise.all([
              first.request('stale', 'tools/call', { name: 'change_apply', arguments: { planId: a.planId } }),
              duringApproval(),
            ]);
            assert.equal(result.isError, true);
            assert.equal(result.structuredContent.code, 'write.version_conflict');
            await disk('Unrelated');
          },
        });
        await until(async () => (await modId()) === 'during_guard', 'source refresh after write guard', 6000);
        assert.equal((await first.call('file_read', { path: 'mod_info.json' })).text, descriptorText);
      },
    });
  }
  return { cli, mcp, inspect, disk, interrupt, removeNotes, editNestedNotes, renameShip, concurrent };
}
