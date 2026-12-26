import { acceptCompletion, autocompletion, type CompletionContext } from '@codemirror/autocomplete';
import { Prec } from '@codemirror/state';
import { EditorView, hoverTooltip, keymap, type TooltipView } from '@codemirror/view';
import { completionInfoPosition, displayOffset, sourceOffset } from '@/shared/runtime/text-document';
import { fieldTarget } from './code-field-target';
import { fieldOptions, fieldHelp, optionSource } from './code-field-completion';
import { fieldGameTarget } from './code-field-schema';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import type { useGameAssistance } from './use-game-assistance';
import type { useCodeLanguage, FieldDocument } from './use-code-language';
import type { CsvPoint } from './code-csv-fields';
import type { JsonPoint } from './code-json-fields';

export function fieldLink(point?: JsonPoint | CsvPoint) {
  if (!point || !point.field || typeof point.value !== 'string' || !point.value.trim()) return;
  if (point.role === 'key' && !point.parent?.keySchema) return;
  if (point.role === 'header' || (point.role === 'cell' && point.shadowed)) return;
  const value = point.value.trim();
  if (point.field.script) return { target: 'java' as const, value };
  const target = fieldGameTarget(point.field);
  return target ? ({ target, value } as const) : undefined;
}

export function codeFieldExtensions(
  language: ReturnType<typeof useCodeLanguage>,
  game: ReturnType<typeof useGameAssistance>,
  analysis: Pick<ReturnType<typeof useJavaEditor>, 'openType'>,
  fail: (e: unknown) => void,
) {
  const live = (doc: FieldDocument) => language.snapshot.value === doc;
  async function complete(context: CompletionContext) {
    const { state, pos, explicit } = context;
    if (state.readOnly || context.view?.composing || !state.selection.main.empty) return null;
    if (!explicit && (!pos || !/[\p{L}\p{N}_./'"$=:,[{-]/u.test(state.sliceDoc(pos - 1, pos)))) return null;
    try {
      const doc = await language.read();
      if (!doc || doc.readOnly || doc.content.text !== state.doc || context.aborted) return null;
      const current = () => live(doc);
      const next = await fieldTarget(doc, pos);
      if (!next || !current() || context.aborted) return null;
      const { field, prefix, from, to } = next;
      const target = fieldGameTarget(field);
      if (target) return await game.complete(context, { target, value: prefix }, from, to, next, current);
      const source = optionSource(field);
      const layout = field?.source?.startsWith('hull:') ? await language.slots(doc, next.recovered) : undefined;
      const values = source ? await language.options(doc, source) : undefined;
      if (!current() || context.aborted) return null;
      return fieldOptions(context, next, doc.format === 'csv', current, layout, values);
    } catch (error) {
      if (!context.aborted) fail(error);
      return null;
    }
  }
  function get(doc: FieldDocument, position: number) {
    return doc.fields?.locate(sourceOffset(doc.content, position));
  }
  async function open(view: EditorView, position: number) {
    const doc = await language.read();
    if (!doc || view.state.doc !== doc.content.text || !live(doc)) return;
    const link = fieldLink(get(doc, position));
    if (!link) return;
    const current = () => live(doc) && view.state.doc === doc.content.text;
    if (link.target === 'java') return analysis.openType(link.value, current);
    return game.open({ target: link.target, value: link.value }, current);
  }
  return [
    Prec.high(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
    autocompletion({
      positionInfo: (_view, list, option, info, space) => completionInfoPosition(list, option, info, space),
      activateOnTypingDelay: 120,
      activateOnCompletion: (item) => item.type === 'folder',
      override: [complete],
    }),
    keymap.of([
      {
        key: 'F12',
        run(view) {
          if (view.composing) return false;
          void open(view, view.state.selection.main.head).catch(fail);
          return true;
        },
      },
    ]),
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (event.button !== 0 || !(event.ctrlKey || event.metaKey) || view.composing) return false;
        const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (position === null) return false;
        const doc = language.snapshot.value;
        if (!doc || !fieldLink(get(doc, position))) return false;
        void open(view, position).catch(fail);
        return true;
      },
    }),
    hoverTooltip(async (view, pos) => {
      const doc = language.snapshot.value;
      if (!doc || doc.content.text !== view.state.doc || view.composing) return null;
      const point = get(doc, pos);
      if (!point || point.role === 'array' || point.role === 'object' || !point.path) return null;
      const link = fieldLink(point);
      const note = point.role === 'cell' && point.shadowed ? '本行后面的同名列生效' : point.field ? fieldHelp(point.field) : '';
      const description = [point.path, note].filter(Boolean).join('\n');
      const preview = link && link.target !== 'java' ? await game.preview({ target: link.target, value: link.value }) : null;
      if (!live(doc)) return null;
      return {
        pos: displayOffset(doc.content, point.range.start),
        end: displayOffset(doc.content, point.range.end),
        above: true,
        create() {
          const tip: TooltipView | undefined = preview?.();
          const dom = document.createElement('div');
          dom.className = 'code-signature code-symbol-help';
          dom.textContent = description;
          if (tip) dom.append(tip.dom);
          if (link) {
            const group = document.createElement('div');
            group.className = 'action-group';
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'ui-button ui-control-button code-doc-link';
            button.textContent = (link.target === 'java' ? '打开 Java 类' : link.target === 'texture' ? '定位文件' : '打开配置') + ' (F12)';
            button.addEventListener('mousedown', (e) => e.preventDefault());
            button.addEventListener('click', () => {
              if (live(doc)) void open(view, pos).catch(fail);
            });
            group.append(button);
            dom.append(group);
          }
          return { dom, destroy: tip?.destroy };
        },
      };
    }),
  ];
}
