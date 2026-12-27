import assert from 'node:assert/strict';
import { basename, isAbsolute, relative, toNamespacedPath } from 'node:path';

/** @typedef {{modRoot:string,modId:string}} Project */

/** @param {Project} actual @param {Project} expected */
function verifyProject(actual, expected) {
  assert.equal(actual.modId, expected.modId);
  assert.ok(isAbsolute(actual.modRoot));
  assert.equal(relative(toNamespacedPath(expected.modRoot), toNamespacedPath(actual.modRoot)), '');
}

/** @param {import('./process.mjs').Run} run @param {Project} project @param {string} version */
export async function startup(run, project, version) {
  const cli = await run(['cli', '--help']);
  for (const name of ['project inspect', 'schema describe', 'entity search', 'entity get', 'change plan', 'validate']) {
    assert.ok(
      cli.split('\n').some((line) => line.startsWith('  ' + name + ' ')),
      cli,
    );
  }
  const catalog = JSON.parse(await run(['cli', '--help', '--json']));
  assert.equal(catalog.version, version);
  assert.equal(catalog.access, 'propose');
  assert.ok(catalog.tools.some((/** @type {{name:string}} */ tool) => tool.name === 'change_plan'));
  assert.ok(!catalog.tools.some((/** @type {{name:string}} */ tool) => tool.name === 'change_apply'));
  const tool = JSON.parse(await run(['cli', 'entity', 'get', '--help', '--json']));
  assert.equal(tool.name, 'entity_get');
  assert.equal(tool.command, 'entity get');
  assert.deepEqual(tool.inputSchema.required.slice().sort(), ['fields', 'ids', 'kind']);
  assert.ok(tool.inputSchema.properties.kind.enum.includes('weapon'));
  assert.ok(tool.inputSchema.properties.kind.enum.includes('variant'));
  assert.deepEqual(
    tool,
    catalog.tools.find((/** @type {{name:string}} */ item) => item.name === tool.name),
  );
  const limited = JSON.parse(await run(['cli', '--help', '--access', 'read', '--json']));
  assert.ok(limited.tools.every((/** @type {{access:string}} */ item) => item.access === 'read'));
  const desktop = JSON.parse(await run(['cli', '--help', '--context', 'desktop', '--access', 'apply', '--json']));
  assert.ok(!desktop.tools.some((/** @type {{name:string}} */ item) => item.name.startsWith('java_')));
  assert.ok(desktop.tools.some((/** @type {{name:string}} */ item) => item.name === 'change_apply'));
  const mcp = await run(['mcp', '--help']);
  assert.match(mcp, /--project\b/);
  assert.match(mcp, /--access\b/);
  const reported = await run(['cli', '--version']);
  assert.ok(reported.trim().split(/\s+/).includes(version), reported);
  for (const command of ['cli', 'mcp']) {
    assert.deepEqual(JSON.parse(await run([command, '--version', '--json'])), { name: 'pyxis-ad-astra', version });
  }
  await run(['cli', 'invalid-command', '--json'], { expectedError: 'external.arguments', expectedExit: 2 });
  await run(['cli', 'change', 'apply', '--json'], { expectedError: 'external.arguments', expectedExit: 2 });
  const sampleArgs = ['--project', project.modRoot, '--stdin', '--json'];
  const deletion = { operation: 'file_delete', path: 'absent.txt', version: 'a'.repeat(64), confirm: true };
  await run(['cli', 'change', 'apply', '--access', 'apply', ...sampleArgs], {
    input: { planId: 'b'.repeat(64), operations: [deletion] },
    expectedError: 'external.denied',
    expectedExit: 3,
  });
  await run(['cli', 'project', 'inspect', ...sampleArgs], {
    rawInput: Buffer.from('{'),
    expectedError: 'external.arguments',
    expectedExit: 2,
  });
  await run(['cli', 'project', 'inspect', '--project', '.'], { expectedError: 'project.descriptor_missing', expectedExit: 1 });
  verifyProject(JSON.parse(await run(['cli', 'project', 'inspect', '--project', basename(project.modRoot)])), project);
  const inspection = await run(['cli', 'project', 'inspect', '--project', project.modRoot, '--json']);
  verifyProject(JSON.parse(inspection), project);
  await run(['cli', 'project', 'inspect', '--project', project.modRoot, '--context', 'desktop'], { expectedError: 'bridge.not_open' });
  await run(['cli', 'project', 'inspect', '--project', project.modRoot, '--context', 'desktop', '--reference', project.modRoot], {
    expectedError: 'external.arguments',
  });
  await run(['mcp', 'stdio', '--project', project.modRoot], {
    async mcp({ names, request, call }) {
      assert.ok(names.includes('project_inspect'));
      assert.ok(!names.includes('change_apply'), 'Default access must exclude change_apply');
      const missing = await request('unknown', 'tools/call', { name: 'unregistered_tool', arguments: {} });
      assert.equal(missing.error.code, -32602);
      assert.ok(missing.error.message.trim());
      verifyProject(await call('project_inspect', {}), project);
    },
  });
}
