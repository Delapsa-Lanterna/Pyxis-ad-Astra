import { Decoration, EditorView, hoverTooltip, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { javaContextAt } from './java-completion';
import { StateEffect } from '@codemirror/state';
import { displayOffset } from '@/shared/runtime/text-document';
import type { JavaEditorFile } from './java-editor-files';
import type { JavaGameArgument, JavaInspection, JavaQueryPurpose, JavaNavigation } from '@/shared/types';

export interface JavaGameLinks {
  complete: (context: CompletionContext, argument: JavaGameArgument, from: number, to: number) => Promise<CompletionResult | null>;
  preview: (argument: JavaGameArgument) => Promise<(() => { dom: HTMLElement; destroy?: () => void }) | null>;
  open: (argument: JavaGameArgument, current: () => boolean) => Promise<void>;
}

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
  game,
  fail,
}: {
  inspect: (purpose: JavaQueryPurpose, position?: number) => Promise<JavaInspection | null>;
  active: () => JavaEditorFile | null;
  navigate: (purpose: JavaNavigation, position?: number) => Promise<void>;
  signature: (result: JavaInspection) => string;
  game?: JavaGameLinks;
  fail: (error: unknown) => void;
}) {
  function stringAt(view: EditorView, position: number) {
    return !!game && javaContextAt(view.state.doc, position).mode === '"';
  }
  return [
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (event.button !== 0 || !(event.ctrlKey || event.metaKey) || view.composing) return false;
        const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (position === null || (!view.state.wordAt(position) && !stringAt(view, position))) return false;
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
      const string = stringAt(view, position);
      if (!word && !string) return null;
      const anchor = string ? position : word!.from;
      const file = active();
      const content = file?.document.content.value;
      if (!file || !content || content.text !== view.state.doc) return null;
      const result = await inspect('hover', anchor);
      if (!result) return null;
      const argument = result.gameArguments?.[0];
      if (!argument && (!result.binding || !word)) return null;
      const preview = argument ? await game?.preview(argument) : null;
      if ((argument && !preview) || active() !== file || file.document.content.value !== content || view.state.doc !== content.text)
        return null;
      return {
        pos: argument ? displayOffset(content, argument.range.start) : word!.from,
        end: argument ? displayOffset(content, argument.range.end) : word!.to,
        above: true,
        create() {
          const tip = preview?.();
          const dom = tip?.dom ?? window.document.createElement('div');
          dom.classList.add('code-signature', 'code-symbol-help');
          if (!tip) dom.textContent = signature(result);
          const links = document.createElement('div');
          links.className = 'action-group';
          for (const item of javaNavigation.slice(0, 3)) {
            if (argument && item.purpose === 'peek') continue;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'ui-button ui-control-button code-doc-link';
            button.textContent =
              (argument && item.purpose === 'declaration' ? (argument.target === 'texture' ? '定位文件' : '打开配置') : item.label) +
              (item.purpose === 'references' && result.referenceCount != null ? ' (' + result.referenceCount + ')' : '');
            button.addEventListener('mousedown', (event) => event.preventDefault());
            button.addEventListener('click', () => {
              if (active() === file && file.document.content.value === content) void navigate(item.purpose, anchor).catch(fail);
            });
            links.append(button);
          }
          dom.append(links);
          return { dom, destroy: tip?.destroy };
        },
      };
    }),
  ];
}
