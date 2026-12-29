import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
const workflow = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

test('local and hosted CI run Java verification before consuming the archive in the base suite', () => {
  const scripts = manifest.scripts;
  assert.equal(scripts['ci:full'], 'npm run ci:java-analysis && npm run ci:base');
  assert.deepEqual(scripts['ci:java-analysis'].split(' && '), [
    'npm run build:java-analysis -- --verify',
    'npm run check:java-analysis',
    'node scripts/java-analysis/ci.mjs',
  ]);
  const java = workflow.slice(0, workflow.indexOf('\n  check:'));
  assert.match(
    java,
    /actions\/setup-node@[\da-f]{40}[\s\S]+run: node --test scripts\/shared\/test-shell\.check\.mjs\s+- name: Install project npm/,
  );
  assert.match(java, /run: npm run ci:java-analysis[\s\S]+actions\/upload-artifact@/);
  assert.match(workflow, /actions\/download-artifact@[\s\S]+npm run ci:base/);
  assert.ok(!scripts['ci:base'].includes('ci:java-analysis'));
});

// Drive the real entry point with Cargo output for a missing filter, a failure and a complete run.
/** @param {'pass' | 'missing' | 'failed'} scenario */
function invoke(scenario) {
  return spawnSync(
    process.execPath,
    [
      '--experimental-test-module-mocks',
      '--input-type=module',
      '-e',
      `import { mock } from 'node:test';
       import assert from 'node:assert/strict';
       const java = 'C:/JDK 17/bin/java.exe';
       mock.module('./scripts/java-analysis/runtime.mjs', { exports: {
         javaTool: () => java,
         run: async (name, command, args, env) => {
           assert.equal(env.JAVA_PROJECT_TEST_JAVA, java);
           assert.equal(env.JAVA_ANALYSIS_TEST_JAVA, java);
           assert.equal(command, 'cargo');
           assert.equal(args[0], 'test');
           assert.ok(args.includes('--locked'));
           const runtime = args.includes('runtime');
           const filter = args[args.indexOf('--')-1];
           if (runtime) assert.ok(args.includes('--include-ignored'));
           else for (const flag of ['--lib','--exact','--ignored']) assert.ok(args.includes(flag));
           console.log('RUN ' + (runtime ? 'runtime' : filter));
           if (!runtime && '${scenario}' === 'failed') throw Error('compiler stopped');
           if (!runtime && '${scenario}' === 'missing') return { stdout: 'running 0 tests\\ntest result: ok. 0 passed' };
           const names = runtime ? ["live_requests_measure_same_instance_queue_and_independent_instances","live_runtime_releases_instances_workspaces_and_preserves_logs"] : [filter];
           return { stdout: names.map(value => 'test ' + value + ' ... ok').join('\\r\\n') + '\\r\\n' };
         }
       } });
       await import('./scripts/java-analysis/ci.mjs');`,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
}

test('Java checks use separate processes for all application cases with the same selected JDK', () => {
  const result = invoke('pass');
  assert.equal(result.status, 0, result.stderr);
  const calls = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('RUN '));
  assert.deepEqual(
    calls.map((line) => line.split('::').at(-1)),
    [
      'RUN runtime',
      'live_adapter_routes_configuration_diagnostics_and_shutdown',
      'live_mission_java_rename_compiles_in_the_new_package_with_the_original_encoding',
      'live_headless_queries_use_jdt_bindings_utf16_and_fresh_source_versions',
      'live_headless_build_uses_the_selected_jdk_and_preserves_the_last_successful_jar',
      'a_failure_after_publication_keeps_the_recorded_build_and_its_jar_together',
      'live_manual_jar_contains_only_classes_at_target_17_and_preserves_errors',
      'live_build_reads_each_dependency_twice_and_reuses_its_description',
    ],
  );
});

for (const scenario of /** @type {const} */ (['missing', 'failed']))
  test('Java CI stops at the first ' + scenario + ' case', () => {
    const result = invoke(scenario);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, scenario === 'failed' ? /compiler stopped/ : /Missing test result.*live_adapter/);
    assert.equal(result.stdout.match(/^RUN /gm)?.length, 2);
  });
