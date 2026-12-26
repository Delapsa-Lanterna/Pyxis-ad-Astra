import { describe, it, expect, afterEach } from 'vitest';
import { EditorState, EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { textLanguageFeatures } from '@/shared/runtime/text-features';
import { indentDocument, indentSelected, joinLines, codeGuides } from './code-text-commands';
let view: EditorView;
function editor(text: string, readOnly = false) {
  const doc = EditorState.create({ doc: text }).doc;
  view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        textLanguageFeatures('Example.java', doc),
        EditorState.allowMultipleSelections.of(true),
        history(),
        EditorState.readOnly.of(readOnly),
        codeGuides,
      ],
    }),
  });
  return view;
}
afterEach(() => view.destroy());
describe('code text commands', () => {
  it('joins disjoint lines in one undo without eating surrounding whitespace', () => {
    const source = 'a\n  b\nc \n d\ne';
    const view = editor(source);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(6)]) });
    joinLines(view);
    expect(view.state.doc.toString()).toBe('a b\nc d\ne');
    undo(view);
    expect(view.state.doc.toString()).toBe(source);
  });
  it('formats nested lines but preserves the BOM and native undo boundary', () => {
    const source = '\uFEFFclass File {\nvoid run() {\nrun();\n}\n}';
    const view = editor(source);
    indentDocument(view);
    expect(view.state.doc.toString()).toBe('\uFEFFclass File {\n    void run() {\n        run();\n    }\n}');
    expect(view.dom.querySelectorAll('.code-indent-guide').length).toBeGreaterThan(0);
    undo(view);
    expect(view.state.doc.toString()).toBe(source);
  });
  it('honors the real indentation width and selection after a BOM', () => {
    const source = '\uFEFFclass Sample {\n  void f() {\nx();\n}\n}';
    const view = editor(source);
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.line(3).to } });
    indentSelected(view);
    expect(view.state.doc.toString()).toBe('\uFEFFclass Sample {\n  void f() {\n    x();\n}\n}');
    undo(view);
    expect(view.state.doc.toString()).toBe(source);
  });
  it('protects a read-only source', () => {
    const source = 'class File {\nvoid run() {}\n}';
    const view = editor(source, true);
    expect(indentDocument(view)).toBe(false);
    expect(joinLines(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(source);
  });
});
