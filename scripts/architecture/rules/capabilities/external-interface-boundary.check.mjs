import assert from 'node:assert/strict';
import { test } from 'node:test';
import { architectureFixtures } from '../../testing/fixtures.mjs';
import { commandOwners } from './command-policy.mjs';
import { coverage, sharedTools } from './external-policy.mjs';
import { externalInterfaceBoundaryRule } from './external-interface-boundary.mjs';

const root = 'src-tauri/src/external/';
const shared = 'fn capabilities(){} fn execute(){}';
const adapter = 'use super::{capabilities, execute}; pub fn run(){capabilities(); execute();}';

/** @param {Record<string,string>} files */
function check(files) {
  const sources = Object.fromEntries(Object.entries(files).map(([name, source]) => [root + name + '.rs', source]));
  const context = architectureFixtures({ [root + 'mod.rs']: shared, [root + 'cli.rs']: adapter, [root + 'mcp.rs']: adapter, ...sources });
  return externalInterfaceBoundaryRule.check(context);
}

test('both protocols consume the same capabilities and execution through resolved function aliases', () => {
  assert.deepEqual(
    check({
      cli: 'use super::{capabilities as list, execute as invoke}; pub fn run(){list(); let dispatch=invoke; dispatch();}',
      mcp: 'use super::capabilities; pub fn tools(){capabilities();}',
      'mcp/call': 'use super::super::execute; pub fn call(){execute();}',
      bridge: 'use crate::services::project_save; fn handle(){project_save::save_project();}',
      'cli/io': 'fn render(){ output.write_all(bytes); } #[cfg(test)] fn setup(){ std::fs::write(path, data); }',
      mcp_tests: 'use crate::services::project_save;',
    }),
    [],
  );
});

for (const protocol of ['cli', 'mcp']) {
  test(protocol + ' is required by the shared external entry', () => {
    const other = protocol === 'cli' ? 'mcp' : 'cli';
    const context = architectureFixtures({ [root + 'mod.rs']: shared, [root + other + '.rs']: adapter });
    const diagnostics = externalInterfaceBoundaryRule.check(context);
    assert.equal(diagnostics.length, 1);
    const [item] = diagnostics;
    assert.ok(item);
    assert.equal(item.ruleId, 'external-interface-boundary');
    assert.equal(item.file, root + 'mod.rs');
    assert.equal(item.line, 1);
    assert.equal(item.column, 1);
    assert.equal(item.symbol, protocol);
    assert.equal(item.target, root + protocol + '.rs');
    assert.equal(item.expected, 'protocol adapter');
  });

  test(protocol + ' requires actual calls to both shared functions', () => {
    const diagnostics = check({
      [protocol]:
        'use super::{capabilities, execute};\n  pub fn run(){client.execute(); /* capabilities(); */}\n' +
        '#[cfg(test)] fn sample(){capabilities();execute();}',
    });
    assert.deepEqual(diagnostics.map((item) => item.symbol).sort(), ['capabilities', 'execute']);
    for (const item of diagnostics) {
      assert.equal(item.ruleId, 'external-interface-boundary');
      assert.equal(item.file, root + protocol + '.rs');
      assert.equal(item.line, 2);
      assert.equal(item.column, 3);
      assert.equal(item.target, root + 'mod.rs');
      assert.equal(item.expected, 'external::' + item.symbol);
    }
  });

  test(protocol + ' keeps local or unrelated functions separate from shared protocol operations', () => {
    for (const source of [
      'use other::capabilities; fn execute(){} pub fn run(){capabilities(); execute();}',
      'use super::{capabilities, execute}; fn run(){let capabilities=|| {}; let execute=local; capabilities(); execute();}',
      'use super::{capabilities, execute}; fn run(capabilities: fn(), execute: fn()){capabilities(); execute();}',
    ]) {
      const diagnostics = check({ [protocol]: source });
      assert.deepEqual(diagnostics.map((item) => item.symbol).sort(), ['capabilities', 'execute']);
    }
  });

  test(protocol + ' and nested protocol handlers delegate business actions to shared execution', () => {
    for (const name of [protocol, protocol + '/request']) {
      const diagnostics = check({ [name]: '\n  use crate::services::project_save as save;\n' + adapter });
      assert.equal(diagnostics.length, 1);
      const [item] = diagnostics;
      assert.ok(item);
      assert.equal(item.ruleId, 'external-interface-boundary');
      assert.equal(item.file, root + name + '.rs');
      assert.equal(item.line, 2);
      assert.equal(item.column, 3);
      assert.equal(item.target, 'crate::services::project_save');
      assert.equal(item.symbol, 'project_save');
      assert.equal(item.expected, 'external::execute');
    }
  });
}

test('every shared tool needs an applicability decision and representative tests at known paths', () => {
  const diagnostics = check({
    catalog:
      'fn entries(){\n  read("unregistered", "description", Read, schema);\n  /* read("fake", ..) */\n  read("entity_get", "description", Get, schema);\n}',
    java: 'fn entries(){\n  tool("java_unregistered", "description", Read, schema);\n}',
  });
  for (const [name, file] of [
    ['unregistered', 'catalog'],
    ['java_unregistered', 'java'],
  ]) {
    const diagnostic = diagnostics.find((item) => item.symbol === name);
    assert.ok(diagnostic, name);
    assert.equal(diagnostic.ruleId, 'external-interface-boundary');
    assert.equal(diagnostic.file, root + file + '.rs');
    assert.equal(diagnostic.line, 2);
    assert.equal(diagnostic.column, 3);
    assert.equal(diagnostic.expected, 'desktop, CLI and MCP applicability');
  }
  assert.ok(!diagnostics.some((item) => item.symbol === 'fake'));
  assert.ok(diagnostics.some((item) => item.symbol === 'project_inspect' && item.expected === 'registered shared tool'));
  assert.ok(diagnostics.some((item) => item.target === 'scripts/external/queries.mjs' && item.expected === 'representative test'));
});

test('complete applicability includes literal struct registrations and rejects a newly declared desktop command', () => {
  const declarations = sharedTools.map((name) => 'Capability { name: /* tool */ "' + name + '", access: Read }');
  const tests = coverage.flatMap((row) => [row.desktop, ...(row.external ? [row.external] : [])]);
  const context = architectureFixtures({
    [root + 'mod.rs']: shared,
    [root + 'cli.rs']: adapter,
    [root + 'mcp.rs']: adapter,
    [root + 'catalog.rs']: 'fn entries(){ vec![' + declarations.join(',') + '] }\n#[cfg(test)] fn entries(){ read("fake", schema); }',
    ...Object.fromEntries(tests.map((path) => [path, ''])),
  });
  assert.deepEqual(externalInterfaceBoundaryRule.check(context), []);
  const owner = commandOwners['src/services/file-browser.service.ts'];
  owner.push('query_unregistered');
  try {
    const diagnostics = externalInterfaceBoundaryRule.check(context);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.symbol, 'query_unregistered');
    assert.equal(diagnostics[0]?.expected, 'desktop, CLI and MCP applicability');
  } finally {
    owner.pop();
  }
});

test('a missing registry cannot bypass the capability check in a full source tree', () => {
  const context = architectureFixtures({
    [root + 'mod.rs']: shared,
    [root + 'cli.rs']: adapter,
    [root + 'mcp.rs']: adapter,
    'scripts/architecture/rules/capabilities/external-policy.mjs': "const name = 'project_inspect';",
  });
  const diagnostic = externalInterfaceBoundaryRule.check(context).find((item) => item.symbol === 'project_inspect');
  assert.ok(diagnostic);
  assert.equal(diagnostic.line, 1);
  assert.equal(diagnostic.column, 14);
  assert.equal(diagnostic.expected, 'registered shared tool');
});

test('direct disk writes stay outside every external interface, including private helpers and aliases', () => {
  for (const [name, source, target, column = 3] of /** @type {const} */ ([
    ['mod', 'use std::fs::write as send;\nfn save(){\n  send(path, data);}', 'std::fs::write'],
    ['bridge', 'use std::fs::File;\nfn save(){\n  File::create(path);}', 'std::fs::File::create'],
    ['cli/input', 'use std::fs as files;\nfn save(){\n  files::remove_file(path);}', 'std::fs::remove_file'],
    ['mcp/output', 'use tokio::fs;\nfn save(){\n  fs::rename(old, new);}', 'tokio::fs::rename'],
    [
      'bridge/session',
      'use std::fs::File;\nfn save(){let mut out=File::open(path);\n  out.write_all(data);}',
      'std::fs::File::write_all',
      7,
    ],
    ['bridge/path', 'use std::fs::OpenOptions;\nfn save(){\n  OpenOptions::new().write(true).open(path);}', 'std::fs::OpenOptions::new'],
    ['bridge/dirs', 'use std::fs::DirBuilder;\nfn save(){\n  DirBuilder::new().create(path);}', 'std::fs::DirBuilder::new'],
    ['bridge/link', 'use std::fs::{self, File};\nfn save(){\n  fs::hard_link(a,b);}', 'std::fs::hard_link'],
    ['bridge/symlink', 'use std::os::windows::fs;\nfn save(){\n  fs::symlink_file(a,b);}', 'std::os::windows::fs::symlink_file'],
    ['bridge/generic', 'use std::fs;\nfn save(){\n  fs::write::<_, _>(path,data);}', 'std::fs::write'],
    ['bridge/callback', 'use std::fs;\nfn save(){paths.into_iter().map(\n  fs::remove_file);}', 'std::fs::remove_file'],
  ])) {
    const diagnostics = check({ [name]: source });
    assert.equal(diagnostics.length, 1, name);
    const [item] = diagnostics;
    assert.ok(item);
    assert.equal(item.ruleId, 'external-interface-boundary');
    assert.equal(item.file, root + name + '.rs');
    assert.equal(item.line, 3);
    assert.equal(item.column, column);
    assert.equal(item.target, target);
    assert.equal(item.expected, 'business service');
  }
});
