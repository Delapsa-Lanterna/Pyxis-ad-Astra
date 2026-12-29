import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

for (const [analysis, buildAndDeploy, pass] of /** @type {const} */ ([
  ['missing-jdk', 'missing-jdk', false],
  ['missing-archive', 'passed', false],
  ['passed', 'passed', true],
]))
  test('Java release acceptance reports ' + analysis + ' after releasing the workspace', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-test-module-mocks',
        '--input-type=module',
        '-e',
        `import { mock } from 'node:test';
    import * as installed from './scripts/external/process.mjs';
    mock.module('./scripts/external/process.mjs', { exports: { ...installed, assertExternalExecutable: async () => {} } });
    mock.module('./scripts/external/java.mjs', { exports: { java: async () => (${JSON.stringify({ access: 'passed', analysis, buildAndDeploy })}) } });
    process.argv = [process.execPath, '--suite', 'java', '--exe', process.execPath];
    await import('./scripts/external/run.mjs');`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.ok(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.resourcesReleased, true);
    assert.equal(report.pass, pass, result.stdout);
    assert.equal(result.status, pass ? 0 : 1, result.stderr);
    assert.equal(report.acceptance.javaAnalysis, pass ? 'executed' : 'restricted');
    assert.equal(report.acceptance.javaBuildAndDeploy, buildAndDeploy === 'passed' ? 'executed' : 'restricted');
    assert.equal(report.acceptance.clients, 'skipped');
  });

test('release CI consumes the pinned JDK and dependencies and requires both client generations and isolated desktop cooperation', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const check = workflow.slice(workflow.indexOf('\n  check:'));
  for (const marker of [
    'actions/setup-java@',
    'versions.buildJdk',
    'JAVA_PROJECT_TEST_JAVA',
    'JAVA_ANALYSIS_TEST_JAVA',
    'actions/download-artifact@',
    'src-tauri/target/java-analysis',
    'PYXIS_MCP_SDK_ROOT',
    '@modelcontextprotocol/sdk@',
    '@modelcontextprotocol/client@',
    'npm run ci:base',
    'npm run build:desktop',
    'npm run test:desktop -- --suite external --isolated-desktop',
  ])
    assert.ok(check.includes(marker), marker);
  const { scripts } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.match(scripts['ci:base'], /npm run tauri -- build --no-bundle && npm run test:external && git diff --check$/);
  assert.match(workflow, /actions\/upload-artifact@[\da-f]{40}/);
  assert.match(workflow, /path: src-tauri\/target\/java-analysis\/jdt-dependencies\.zip/);
  assert.match(check, /needs: java-analysis/);
});
