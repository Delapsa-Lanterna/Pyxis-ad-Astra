import assert from 'node:assert/strict';
import test from 'node:test';
import { checkTextGuidelines, isTextGuidelineFile } from './text-guidelines.mjs';

test('reads TypeScript literals, nested template branches and Vue bindings at their original offsets', () => {
  const source = [
    "// '忽略ID'",
    "const hint = '装备ID';",
    "const label = `分组 ${ok ? '武器ID' : '联队 ID'}`;",
    'const matches = /[\'"]不要匹配ID/;',
  ].join('\n');
  const template = [
    '<template>',
    '  <!-- 仅注释ID -->',
    "  <p :title=\"ok ? '目标ID' : other\">{{ name ?? '显示ID' }}</p>",
    '</template>',
  ].join('\n');
  const files = [
    { rel: 'file.ts', text: source },
    { rel: 'panel.vue', text: '<script setup lang="ts">\n' + source + '\n</script>\n' + template },
  ];
  const expected = [
    ['file.ts', 2, '备ID'],
    ['file.ts', 3, '器ID'],
    ['panel.vue', 3, '备ID'],
    ['panel.vue', 4, '器ID'],
    ['panel.vue', 9, '标ID'],
    ['panel.vue', 9, '示ID'],
  ];
  assert.deepEqual(
    checkTextGuidelines(files).map((failure) => failure.split(': ')[0]),
    expected.map(([file, line, at]) => {
      const text = files.find((entry) => entry.rel === file)?.text ?? '';
      const column = (text.split('\n')[Number(line) - 1] ?? '').indexOf(String(at)) + 1;
      return `${file}:${line}:${column} text.cjk-latin-space`;
    }),
  );
});

test('catches consecutive copies of a complete sentence without rejecting different instructions or dynamic values', () => {
  const files = [
    { rel: 'a.vue', text: '<p>点击保存。点击保存。</p>' },
    { rel: 'b.ts', text: "const message = '请先检查文件。请先检查文件。';" },
    { rel: 'c.rs', text: 'fn message() { show("保存失败。保存失败。"); }' },
    { rel: 'd.json', text: '{"label":"查看详情。查看详情。"}' },
    { rel: 'ok.ts', text: 'const names = `文件 ${a}。文件 ${b}。`; const hint = "重新打开文件。重新打开项目。";' },
  ];
  assert.deepEqual(
    checkTextGuidelines(files).map((item) => item.split(': ')[0]),
    files.slice(0, 4).map(({ rel, text }) => `${rel}:1:${text.indexOf('。') + 2} text.repeated-sentence`),
  );
});

test('separates a line-break character set from the same punctuation used in a caption', () => {
  const text = "const closing = new Set(Array.from('）！'));\nconst caption = '标题）';";
  const failures = checkTextGuidelines([{ rel: 'layout.ts', text }]);
  assert.equal(failures.length, 1);
  assert.match(failures[0] ?? '', /^layout.ts:2:20 text.punctuation:/);
});

test('accepts spaced CJK and English text', () => {
  assert.deepEqual(checkTextGuidelines([{ rel: 'text.md', text: '这是 Text "内部文字"' }]), []);
});

test('accepts punctuation directly after a closing quote', () => {
  assert.deepEqual(checkTextGuidelines([{ rel: 'text.md', text: '这是 Text "内部文字"。' }]), []);
});

test('rejects Chinese punctuation', () => {
  const failures = checkTextGuidelines([{ rel: 'text.md', text: '这是“文字”' }]);
  assert.ok(failures.some((failure) => failure.includes('text.punctuation')));
});

test('rejects missing CJK and English spacing', () => {
  const failures = checkTextGuidelines([{ rel: 'text.md', text: '这是Text' }]);
  assert.ok(failures.some((failure) => failure.includes('text.cjk-latin-space')));
});

test('rejects missing external quote spacing', () => {
  const failures = checkTextGuidelines([{ rel: 'text.md', text: '这是"文字"' }]);
  assert.ok(failures.some((failure) => failure.includes('text.outer-space')));
});

test('accepts function-call notation in visible placeholders', () => {
  assert.deepEqual(checkTextGuidelines([{ rel: 'ColorPicker.vue', text: '<input placeholder="rgba(...)" />' }]), []);
});

test('ignores escaped line breaks in source strings', () => {
  assert.deepEqual(
    checkTextGuidelines([{ rel: 'editor.ts', text: 'const message = `槽位：${slotId}\\n装配 ID：${id}\\n来源：${source}`;' }]),
    [],
  );
});

test('preserves visible spacing around masked source syntax', () => {
  assert.deepEqual(
    checkTextGuidelines([
      { rel: 'README.md', text: '执行 `npm run build` (先检查)\n' },
      { rel: 'SpecProblems.vue', text: '<strong>{{ value }} ({{ count }})</strong>' },
    ]),
    [],
  );
});

test('does not scan test or script sources', () => {
  assert.equal(isTextGuidelineFile('src/app/example.spec.ts', '.ts'), false);
  assert.equal(isTextGuidelineFile('scripts/check-text-guidelines.mjs', '.mjs'), false);
  assert.equal(isTextGuidelineFile('src-tauri/src/test_support.rs', '.rs'), false);
});

test('excludes every test file family, helper directory and generated test report', () => {
  for (const rel of [
    'src/editor.spec.ts',
    'src/editor.test.vue',
    'src/__tests__/example.ts',
    'src/test/fixtures/example.ts',
    'src-tauri/src/editor_tests.rs',
    'src-tauri/src/editor_test.rs',
    'src-tauri/src/tests.rs',
    'src-tauri/src/test_support/example.rs',
    'src-tauri/testdata/example.json',
    '.vitest/json/output.json',
  ]) {
    assert.equal(isTextGuidelineFile(rel, rel.slice(rel.lastIndexOf('.'))), false, rel);
    assert.deepEqual(checkTextGuidelines([{ rel, text: 'const text = "测试Text“内容”";' }]), [], rel);
  }
});

test('excludes inline Rust tests and preserves production literal positions', () => {
  const text = [
    'pub fn before() { let _ = "生产Text"; }',
    '#[cfg(test)] mod tests { fn helper() { let _ = r#"测试Text“内容”{}"#; } }',
    '#[test] fn direct() { let _ = "测试Text“内容”"; }',
    '#[tokio::test] async fn asynchronous() { let _ = "测试Text“内容”"; }',
    'pub fn after() { let _ = "生产Text"; }',
  ].join('\n');
  const failures = checkTextGuidelines([{ rel: 'src/example.rs', text }]);
  assert.equal(failures.length, 2);
  assert.match(/** @type {string} */ (failures[0]), /^src\/example.rs:1:29 text.cjk-latin-space:/);
  assert.match(/** @type {string} */ (failures[1]), /^src\/example.rs:5:28 text.cjk-latin-space:/);
});

test('keeps Rust test-looking syntax inside production strings visible', () => {
  const text = 'pub fn visible() { let _ = r#"#[cfg(test)] mod tests { “文字” }"#; }';
  const failures = checkTextGuidelines([{ rel: 'src/example.rs', text }]);
  assert.equal(failures.filter((failure) => failure.includes('text.punctuation')).length, 2);
});
