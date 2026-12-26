import { expect, it, onTestFinished, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { history, undo, redo } from '@codemirror/commands';
import { CompletionContext, nextSnippetField, prevSnippetField } from '@codemirror/autocomplete';
import { java } from '@codemirror/lang-java';
import { readTextContent } from '@/shared/runtime/text-document';
import { javaContextAt, javaCodeAt, javaOptions, parameterHint } from './java-completion';
import type { JavaAssistance } from '@/shared/types';
const method = {
  kind: 'method',
  label: 'run',
  text: 'run()',
  detail: 'void (int, String)',
  from: 0,
  to: 2,
  relevance: 63,
  owner: 'Orbit',
  names: ['count', 'name'],
  parameters: ['int', 'String'],
};
function setup(source: string, items: JavaAssistance['candidates']) {
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  const content = readTextContent(source);
  const state = EditorState.create({
    doc: content.text,
    extensions: [history(), java(), EditorState.allowMultipleSelections.of(true)],
    selection: { anchor: content.text.length },
  });
  const view = new EditorView({ state });
  onTestFinished(() => {
    view.destroy();
    frame.mockRestore();
  });
  const context = new CompletionContext(state, state.doc.length, true, view);
  const result = javaOptions(context, content, items);
  const selected = () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to);
  function apply() {
    const option = result!.options[0]!;
    if (typeof option.apply !== 'function') throw new Error('Expected a custom insertion');
    option.apply(view, option, result!.from, result!.to!);
  }
  return { context, view, apply, selected, result };
}
it('applies an import and a type as one history entry after a CRLF and an astral character', () => {
  const src = '// 星🪐\r\nclass Entry { ShipAP';
  const { view, apply, result } = setup(src, [
    {
      label: 'ShipAPI',
      kind: 'interface',
      text: 'ShipAPI',
      from: src.indexOf('ShipAP'),
      to: src.length,
      relevance: 49,
      detail: 'com.fs.starfarer.api.combat.ShipAPI',
      imports: [{ from: src.indexOf('class'), to: src.indexOf('class'), text: 'import com.fs.starfarer.api.combat.ShipAPI;\r\n\r\n' }],
    },
  ]);
  const before = view.state.doc;
  expect(result!.options[0]!.detail).toContain('自动导入');
  apply();
  expect(view.state.doc.toString()).toBe('// 星🪐\nimport com.fs.starfarer.api.combat.ShipAPI;\n\nclass Entry { ShipAPI');
  expect(view.state.selection.main.head).toBe(view.state.doc.length);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.eq(before)).toBe(true);
  expect(undo(view)).toBe(false);
  expect(redo(view)).toBe(true);
  expect(view.state.doc.toString()).toContain('import com.fs');
});
it('steps through parameters in either direction and ends after the call', () => {
  const { view, apply, selected } = setup('ru', [method]);
  apply();
  expect(view.state.doc.toString()).toBe('run(count, name)');
  expect(selected()).toBe('count');
  nextSnippetField(view);
  expect(selected()).toBe('name');
  prevSnippetField(view);
  expect(selected()).toBe('count');
  nextSnippetField(view);
  nextSnippetField(view);
  expect(view.state.selection.main.head).toBe(view.state.doc.length);
  const tip = parameterHint({ argument: 1, candidates: [method] });
  expect(tip.querySelector('strong')!.textContent).toBe('String name');
  expect(tip.textContent).toContain('Orbit.run');
});
it('excludes comments, string contents and member snippets and links loop index placeholders', () => {
  for (const text of ['// fori', 'String s="abc', '/* fori']) expect(javaCodeAt(setup(text, []).context)).toBe(false);
  expect(setup('thing.for', []).result).toBeNull();
  const { view, apply } = setup('fori', []);
  apply();
  expect(view.state.selection.ranges).toHaveLength(3);
  view.dispatch(view.state.replaceSelection('idx'));
  expect(view.state.doc.toString()).toContain('int idx = 0; idx < count; idx++');
});

it('tracks unfinished multiline comments and text blocks across edits without confusing quoted markers', () => {
  const src = 'class Entry {\n' + 'String marker="/*";\n'.repeat(300) + '/* open\n' + 'fori\n'.repeat(60);
  const doc = readTextContent(src).text;
  expect(javaContextAt(doc, doc.length).mode).toBe('/*');
  const changed = doc.replace(src.indexOf('/* open'), src.indexOf('/* open') + 2, readTextContent('//').text);
  expect(javaContextAt(changed, changed.length).mode).toBe('');
  for (const [line, mode] of [
    ['"""\nhello\n', '"""'],
    ['/* abc\n*/yes', ''],
    ['"//" + call', ''],
    ['String k="a\\"b', '"'],
    ['x//foo', '//'],
  ] as const)
    expect(javaContextAt(readTextContent(line).text, line.length).mode).toBe(mode);
});
