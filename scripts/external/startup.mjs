import assert from 'node:assert/strict';
import { isAbsolute, relative, toNamespacedPath } from 'node:path';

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
  const mcp = await run(['mcp', '--help']);
  assert.match(mcp, /--project\b/);
  assert.match(mcp, /--access\b/);
  const reported = await run(['cli', '--version']);
  assert.ok(reported.trim().split(/\s+/).includes(version), reported);
  await run(['cli', 'invalid-command'], { invalid: true });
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
