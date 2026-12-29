import { javaTool, run } from './runtime.mjs';

const java = javaTool('java');
const env = { ...process.env, JAVA_ANALYSIS_TEST_JAVA: java, JAVA_PROJECT_TEST_JAVA: java };
const cargo = ['test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '-p'];

// Cargo exits successfully when a renamed or removed test no longer matches an exact filter.
/** @param {string} name @param {string[]} args @param {string[]} required */
async function check(name, args, required) {
  const { stdout } = await run(name, 'cargo', [...cargo, ...args, '--color', 'never', '--format', 'pretty'], env);
  process.stdout.write(stdout);
  const lines = stdout.split(/\r?\n/);
  for (const test of required) if (!lines.includes('test ' + test + ' ... ok')) throw Error('Missing test result for ' + test);
}

await check(
  'live-runtime',
  ['pyxis-java-analysis', '--test', 'runtime', '--', '--include-ignored'],
  ['live_requests_measure_same_instance_queue_and_independent_instances', 'live_runtime_releases_instances_workspaces_and_preserves_logs'],
);

// Project and application fixtures own process-wide configuration.
for (const test of [
  'services::java_analysis::tests::live_adapter_routes_configuration_diagnostics_and_shutdown',
  'services::project::write::config_entity::mission_java_tests::live_mission_java_rename_compiles_in_the_new_package_with_the_original_encoding',
  'services::java_analysis::headless::tests::live_headless_queries_use_jdt_bindings_utf16_and_fresh_source_versions',
  'services::java_project::headless::tests::live_headless_build_uses_the_selected_jdk_and_preserves_the_last_successful_jar',
  'services::java_project::headless::tests::a_failure_after_publication_keeps_the_recorded_build_and_its_jar_together',
  'services::java_project::tests::live_manual_jar_contains_only_classes_at_target_17_and_preserves_errors',
  'services::java_project::tests::live_build_reads_each_dependency_twice_and_reuses_its_description',
]) {
  await check(test.slice(test.lastIndexOf('::') + 2), ['pyxis-ad-astra', '--lib', test, '--', '--exact', '--ignored'], [test]);
}
