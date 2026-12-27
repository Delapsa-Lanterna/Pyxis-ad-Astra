import { test } from 'node:test';
import { cratePaths, rustServiceExports, rustServicePaths } from './rust-crate-paths.mjs';
import assert from 'node:assert/strict';
import { architectureFixtures } from '../testing/fixtures.mjs';

test('grouped self imports preserve module origins while method and declaration names stay local', () => {
  const context = architectureFixtures({
    'src-tauri/src/external/cli.rs':
      'use std::fs::{self, File}; use super::execute; impl Client { fn execute(&self){} } ' +
      'fn run(){client.execute(); fs::write(path, bytes); execute();}',
    'src-tauri/src/external/mcp.rs': 'use std::fs::{self as disk, File}; fn run(){disk::rename(a,b);}',
  });
  const cli = context.rust[0]?.rust.calls;
  assert.deepEqual(
    cli?.filter((call) => call.name === 'execute').map((call) => call.target),
    ['execute', 'execute', 'external::execute'],
  );
  assert.equal(cli?.find((call) => call.name === 'write')?.target, 'std::fs::write');
  assert.equal(context.rust[1]?.rust.calls.find((call) => call.name === 'rename')?.target, 'std::fs::rename');
});

test('Rust dependency extraction deduplicates identical resolved references', () => {
  const paths = cratePaths(
    'use crate::models::WriteResult; fn run() { let value: crate::models::WriteResult; }',
    'src-tauri/src/services/sample.rs',
  );
  assert.equal(paths.filter((parts) => parts.join('::') === 'models::WriteResult').length, 1);
});

test('function bindings take effect after initialization and remain local to the declaring block', () => {
  const file = architectureFixtures({
    'src-tauri/src/external/cli.rs':
      'use super::execute; fn run(){execute(); {let execute = other; execute();} ' +
      'let dispatch = execute; dispatch(); let dispatch = || {}; dispatch(); execute();}',
  }).rust[0];
  assert.deepEqual(
    file?.rust.calls.filter((call) => call.name !== 'run').map((call) => call.target),
    ['external::execute', 'execute', 'external::execute', 'dispatch', 'external::execute'],
  );
});

test('function parameters and typed bindings shadow only after the outer initializer has finished', () => {
  const file = architectureFixtures({
    'src-tauri/src/external/mcp.rs':
      'use super::execute; fn invoke(execute: fn()) {execute();} ' +
      'fn run(){let dispatch: fn() = execute; dispatch(); let execute = || { let x=1; execute(x) }; execute();} ' +
      'fn local(){let execute: fn()=other; execute();} fn after(){execute();}',
  }).rust[0];
  assert.deepEqual(
    file?.rust.calls.filter((call) => ['execute', 'dispatch'].includes(call.name)).map((call) => call.target),
    ['execute', 'external::execute', 'external::execute', 'execute', 'execute', 'external::execute'],
  );
});

test('service exports retain actual definitions through grouped imports and local aliases', () => {
  const files = architectureFixtures({
    'src-tauri/src/services/mod.rs':
      'pub(crate) use project::query::entities::{query_entity, query_entity_list}; #[cfg(test)] pub use tests::fixture;',
  });
  const exports = rustServiceExports(files.files);
  assert.equal(exports.size, 2);
  for (const source of [
    'crate::services::query_entity();',
    'use crate::services::{query_entity as read}; read();',
    'use crate::services as backend; backend::query_entity();',
    'use crate::{services as backend}; backend::query_entity();',
  ]) {
    const paths = rustServicePaths(source, 'src-tauri/src/commands/example.rs', exports);
    assert.ok(paths.some((edge) => edge.exported && edge.target.join('::') === 'services::project::query::entities::query_entity'));
  }
  const reference = rustServicePaths('crate::services::project::close_project_session();', '', exports)[0];
  assert.ok(reference);
  assert.deepEqual(reference.target, ['services', 'project', 'close_project_session']);
});
