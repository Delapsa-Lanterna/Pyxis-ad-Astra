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

test('release acceptance uses the actual release, both pinned SDKs and the verified Java package', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const client = workflow.split('\n  external:\n')[1]?.split(/\n {2}[\w-]+:\n/)[0];
  assert.ok(client, 'external job');
  for (const marker of [
    'needs: [release, java-analysis]',
    'java: runtime',
    'JAVA_PROJECT_TEST_JAVA',
    'JAVA_ANALYSIS_TEST_JAVA',
    'path: src-tauri/target/java-analysis',
    'path: src-tauri/target/release',
    'needs.release.outputs.sha256',
    'PYXIS_MCP_SDK_ROOT',
    '@modelcontextprotocol/sdk@1.32.3',
    '@modelcontextprotocol/client@2.6.0',
    'run: node scripts/ci/run.mjs external',
  ])
    assert.ok(client.includes(marker), marker);
  assert.equal(client.split('actions/download-artifact@').length - 1, 2);
  assert.match(workflow, /path: src-tauri\/target\/java-analysis\/jdt-dependencies\.zip/);
  const release = workflow.split('\n  release:\n')[1]?.split(/\n {2}[\w-]+:\n/)[0];
  assert.ok(release, 'release job');
  assert.match(
    release,
    /run: node scripts\/ci\/run\.mjs release --prepared[\s\S]+actions\/upload-artifact@[\da-f]{40}[\s\S]+path: src-tauri\/target\/release\/pyxis-ad-astra\.exe/,
  );
});

test('desktop cooperation uses a separate build and retains the failure report', async () => {
  const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
  const desktop = workflow.split('\n  desktop:\n')[1]?.split(/\n {2}[\w-]+:\n/)[0];
  assert.ok(desktop, 'desktop job');
  assert.match(
    desktop,
    /npm\.cmd run build:desktop -- --ci[\s\S]+npm\.cmd run test:desktop -- --suite external --isolated-desktop --output/,
  );
  assert.match(
    desktop,
    /if: failure\(\)[\s\S]+actions\/upload-artifact@[\da-f]{40}[\s\S]+report\.json[\s\S]+report\.md[\s\S]+report-artifacts\/\*\.log/,
  );
  assert.doesNotMatch(desktop, /path: .*\.exe/);
});
