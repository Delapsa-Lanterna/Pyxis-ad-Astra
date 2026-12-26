import { Decoration, EditorView, hoverTooltip, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { StateEffect } from '@codemirror/state';
import { displayOffset } from '@/shared/runtime/text-document';
import type { JavaEditorFile } from './java-editor-files';
import type { JavaInspection, JavaQueryPurpose, JavaNavigation } from '@/shared/types';

export const javaNavigation: { purpose: JavaNavigation; label: string; key: string }[] = [
  { purpose: 'declaration', label: '跳转声明', key: 'F12' },
  { purpose: 'peek', label: '预览声明', key: 'Alt-F12' },
  { purpose: 'references', label: '查找引用', key: 'Shift-F12' },
  { purpose: 'implementations', label: '查找实现', key: 'Mod-F12' },
  { purpose: 'supertypes', label: '父类型与被覆写方法', key: '' },
  { purpose: 'subtypes', label: '子类型与覆写方法', key: '' },
  { purpose: 'callers', label: '查找调用方', key: 'Mod-Alt-h' },
  { purpose: 'callees', label: '查看内部调用', key: '' },
];

export function symbolOccurrences(
  active: () => JavaEditorFile | null,
  inspect: (purpose: JavaQueryPurpose, position?: number) => Promise<JavaInspection | null>,
) {
  return ViewPlugin.define(
    (view) => {
      let timer: ReturnType<typeof setTimeout> | undefined,
        epoch = 0;
      const mark = StateEffect.define<DecorationSet>();
      return {
        decorations: Decoration.none,
        update(update: ViewUpdate) {
          for (const transaction of update.transactions)
            for (const effect of transaction.effects) if (effect.is(mark)) this.decorations = effect.value;
          if (!update.selectionSet && !update.docChanged) return;
          clearTimeout(timer);
          const token = ++epoch;
          this.decorations = Decoration.none;
          if (update.docChanged || view.composing || !view.hasFocus || !update.state.selection.main.empty) return;
          const cursor = update.state.selection.main.head;
          const word = update.state.wordAt(cursor);
          if (!word) return;
          const file = active();
          if (!file || file.document.lightweight.value) return;
          const content = file.document.content.value;
          timer = setTimeout(async () => {
            if (token !== epoch || file !== active() || content !== file.document.content.value) return;
            const result = await inspect('occurrences', word.from);
            if (!result || token !== epoch || file !== active() || content !== file.document.content.value) return;
            const highlights = result.locations
              .filter((where) => where.file === result.file && where.range.end > where.range.start)
              .map(({ role, range }) => {
                const kind = role === 'write' || role === 'update' ? 'write' : role === 'declaration' ? 'declaration' : 'read';
                return Decoration.mark({ class: 'code-occurrence code-occurrence-' + kind }).range(
                  displayOffset(content, range.start),
                  displayOffset(content, range.end),
                );
              });
            if (highlights.length) view.dispatch({ effects: mark.of(Decoration.set(highlights, true)) });
          }, 140);
        },
        destroy() {
          ++epoch;
          clearTimeout(timer);
        },
      };
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

export function javaEditorExtensions({
  active,
  inspect,
  navigate,
  signature,
  fail,
}: {
  inspect: (purpose: JavaQueryPurpose, position?: number) => Promise<JavaInspection | null>;
  active: () => JavaEditorFile | null;
  navigate: (purpose: JavaNavigation, position?: number) => Promise<void>;
  signature: (result: JavaInspection) => string;
  fail: (error: unknown) => void;
}) {
  return [
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (event.button !== 0 || !(event.ctrlKey || event.metaKey) || view.composing) return false;
        const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (position === null || !view.state.wordAt(position)) return false;
        void navigate('declaration', position).catch(fail);
        return true;
      },
    }),
    keymap.of(
      javaNavigation
        .filter((item) => item.key)
        .map(({ purpose, key }) => ({
          key,
          run(view) {
            if (view.composing) return false;
            void navigate(purpose).catch(fail);
            return true;
          },
        })),
    ),
    symbolOccurrences(active, inspect),
    hoverTooltip(async (view, position) => {
      const word = view.state.wordAt(position);
      if (!word) return null;
      const result = await inspect('hover', word.from);
      return result?.binding
        ? {
            pos: word.from,
            end: word.to,
            above: true,
            create() {
              const dom = window.document.createElement('div');
              dom.className = 'code-signature code-symbol-help';
              dom.textContent = signature(result);
              const links = document.createElement('div');
              links.className = 'action-group';
              for (const item of javaNavigation.slice(0, 3)) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'ui-button ui-control-button code-doc-link';
                button.textContent =
                  item.label + (item.purpose === 'references' && result.referenceCount != null ? ' (' + result.referenceCount + ')' : '');
                button.addEventListener('mousedown', (event) => event.preventDefault());
                button.addEventListener('click', () => {
                  void navigate(item.purpose, word.from).catch(fail);
                });
                links.append(button);
              }
              dom.append(links);
              return { dom };
            },
          }
        : null;
    }),
  ];
}

export function javaDiagnosticMarks(document: JavaEditorFile, result: JavaInspection) {
  return EditorView.decorations.of(
    Decoration.set(
      result.diagnostics
        .map((diagnostic) => {
          const from = displayOffset(document.document.content.value, diagnostic.start),
            to = displayOffset(document.document.content.value, diagnostic.end);
          return to > from
            ? Decoration.mark({ class: `code-diagnostic-${diagnostic.severity}`, attributes: { title: diagnostic.message } }).range(
                from,
                to,
              )
            : null;
        })
        .filter((range) => range !== null)
        .sort((a, b) => a.from - b.from),
    ),
  );
}
