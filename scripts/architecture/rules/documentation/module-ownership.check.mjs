import { test } from 'node:test';
import {
  moduleDependencyFixtures,
  moduleDocumentText,
  messages,
  moduleDocumentFixtures,
  moduleIndexText,
} from '../../testing/fixtures.mjs';
import assert from 'node:assert/strict';
import { moduleOwnershipRule } from './module-ownership.mjs';

test('module documents reject stylesheet references and style constraints', () => {
  for (const text of ['CSS 规则必须统一。', '共享样式位于 `src/styles/sample.css`。']) {
    const doc = moduleDocumentText.replace('样例模块提供样例能力。', text);
    assert.ok(messages(moduleOwnershipRule.check(moduleDocumentFixtures(doc))).some((failure) => failure.includes('must not contain CSS')));
  }
});

test('ownership inference retains the corresponding production owner independently of document grammar', () => {
  const map = moduleIndexText + '- [另一模块](modules/other.md)：其它职责。\n';
  const other = moduleDocumentText
    .replace('# 样例模块', '# 另一模块')
    .replace('### 拥有\n\n', '### 拥有\n\n- `src/domain/sample.spec.ts`：行为验证。\n\n### 消费\n\n');
  const failures = messages(
    moduleOwnershipRule.check(
      moduleDocumentFixtures(moduleDocumentText, map, {
        '.zcode/modules/other.md': other,
        'src/domain/sample.spec.ts': '',
      }),
    ),
  );
  assert.ok(failures.some((failure) => failure.includes('test ownership conflicts')));
  assert.equal(failures.length, 1);
});

test('owned directory descendants have one owner while consumption may be shared', () => {
  const second = moduleDocumentText.replace('# 样例模块', '# 另一模块').replace('### 拥有', '### 消费');
  const map = moduleIndexText + '- [另一模块](modules/other.md)：其它职责。\n';
  const extras = { '.zcode/modules/other.md': second, 'src/empty/child.ts': '' };
  assert.deepEqual(messages(moduleOwnershipRule.check(moduleDocumentFixtures(moduleDocumentText, map, extras))), []);
  for (const owned of [
    second.replace('### 消费', '### 拥有'),
    second.replace('### 消费', '### 拥有').replace('`src/empty/`', '`src/empty/child.ts`'),
  ])
    assert.ok(
      messages(
        moduleOwnershipRule.check(moduleDocumentFixtures(moduleDocumentText, map, { ...extras, '.zcode/modules/other.md': owned })),
      ).some((failure) => failure.includes('ownership of src/empty')),
    );
  const empty = second.replace('### 消费', '### 拥有');
  assert.ok(
    messages(moduleOwnershipRule.check(moduleDocumentFixtures(moduleDocumentText, map, { '.zcode/modules/other.md': empty }))).some(
      (failure) => failure.includes('ownership of src/empty'),
    ),
  );
});

test('production inventory requires ownership and colocated tests inherit their implementation', () => {
  const context = moduleDocumentFixtures(undefined, undefined, {
    'src/domain/unassigned.ts': 'export const value = 1;',
    'src/domain/sample.spec.ts': '',
  });
  assert.equal(context.moduleMap.owners.get('src/domain/sample.spec.ts'), '.zcode/modules/sample.md');
  const diagnostics = moduleOwnershipRule.check(context);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.file, 'src/domain/unassigned.ts');
  assert.equal(diagnostics[0]?.expected, 'module ownership or public registration');
});

test('schema files and folders belong exclusively to the schema module', () => {
  const map = moduleIndexText + '- [字段定义与校验](modules/schema.md)：字段资产。\n' + '- [另一模块](modules/other.md)：其它职责。\n';
  const schema = '# 字段定义与校验\n\n## 参考\n\n### 拥有\n\n- `schemas/`：字段资产。\n';
  const other = '# 另一模块\n\n## 参考\n\n### 拥有\n\n- `schemas/custom/`：错误归属。\n';
  const context = moduleDocumentFixtures(moduleDocumentText, map, {
    '.zcode/modules/schema.md': schema,
    '.zcode/modules/other.md': other,
    'schemas/custom/file.json': '{}',
  });
  const diagnostics = moduleOwnershipRule.check(context);
  assert.ok(diagnostics.some((diagnostic) => diagnostic.message.includes('schema paths must be owned by the schema module')));
  assert.ok(diagnostics.some((diagnostic) => diagnostic.target === 'schemas/custom/file.json'));
  assert.equal(diagnostics.find((diagnostic) => diagnostic.target === 'schemas/custom/file.json')?.expected, '.zcode/modules/schema.md');
});

test('schema files require an explicit schema module owner', () => {
  const context = moduleDocumentFixtures(moduleDocumentText, moduleIndexText, { 'schemas/unowned.json': '{}' });
  const diagnostics = moduleOwnershipRule.check(context);
  assert.ok(diagnostics.some((diagnostic) => diagnostic.message.includes('schema paths must be owned by the schema module')));
  assert.ok(diagnostics.some((diagnostic) => diagnostic.target === 'schemas/unowned.json'));
});

for (const [implementation, declaration, testFile] of /** @type {const} */ ([
  ['external/mod.rs', '#[path = "runtime_tests.rs"] mod tests;', 'external/runtime_tests.rs'],
  [
    'io/project_ownership.rs',
    '#[path = "project_bridge/project_bridge_tests.rs"] mod bridge;',
    'io/project_bridge/project_bridge_tests.rs',
  ],
  [
    'services/project/query/joint_edit.rs',
    '#[path = "joint_edit/source_id_tests.rs"] mod tests;',
    'services/project/query/joint_edit/source_id_tests.rs',
  ],
  [
    'services/project/query/variant_evaluation.rs',
    '#[path = "variant_evaluation/evaluation_tests.rs"] mod tests;',
    'services/project/query/variant_evaluation/evaluation_tests.rs',
  ],
  ['services/windows.rs', 'mod external_write_tests;', 'services/windows/external_write_tests.rs'],
]))
  test('registered Rust tests inherit the declaring implementation: ' + testFile, () => {
    const root = 'src-tauri/src/';
    const context = moduleDependencyFixtures(
      { [root + implementation]: '#[cfg(test)]\n' + declaration, [root + testFile]: '' },
      { fixture: [root + implementation, 'tsconfig.json'] },
    );
    assert.equal(context.moduleMap.owners.get(root + testFile), '.zcode/modules/fixture.md', testFile);
    assert.deepEqual(moduleOwnershipRule.check(context), []);
  });

test('orphan tests retain their paths even when a comment resembles a registration', () => {
  const owner = 'src-tauri/src/external/mod.rs';
  const orphans = ['src-tauri/src/external/ghost_tests.rs', 'src/services/missing.spec.ts', 'src/features/missing.test.ts'];
  const context = moduleDependencyFixtures(
    { [owner]: '// #[path = "ghost_tests.rs"] mod tests;', ...Object.fromEntries(orphans.map((file) => [file, ''])) },
    { sample: [owner, 'tsconfig.json'] },
  );
  const failures = moduleOwnershipRule.check(context);
  assert.deepEqual(
    failures.map(({ file }) => file),
    orphans,
  );
  for (const failure of failures) {
    assert.equal(failure.ruleId, 'module-ownership');
    assert.equal(failure.target, failure.file);
    assert.equal(failure.line, 1);
    assert.equal(failure.column, 1);
    assert.equal(failure.expected, 'test implementation or owned test directory');
  }
});
