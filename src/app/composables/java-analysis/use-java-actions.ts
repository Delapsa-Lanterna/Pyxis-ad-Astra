import { computed, shallowRef, watch } from 'vue';
import { acceptCompletion, autocompletion } from '@codemirror/autocomplete';
import { Prec } from '@codemirror/state';
import { completionInfoPosition, displayOffset, sourceOffset } from '@/shared/runtime/text-document';
import { javaCodeAt, javaContextAt, javaOptions, parameterHint } from './java-completion';
import { EditorView, keymap, showTooltip } from '@codemirror/view';
import type { JavaEditorFiles } from './java-editor-files';
import type { TextFileEdits } from '@/shared/types';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useJavaEdits } from './use-java-edits';
import type { JavaAssistance } from '@/shared/types';

export function useJavaActions(
  host: JavaEditorFiles,
  analysis: ReturnType<typeof useJavaEditor>,
  applyEdits: (plan: TextFileEdits, validate: () => Promise<unknown>) => Promise<void>,
) {
  const feedback = useAppFeedback();
  const signature = shallowRef<JavaAssistance | null>(null),
    signaturePosition = shallowRef(0);
  const edits = useJavaEdits(host, analysis, applyEdits, () => {
    signature.value = null;
  });
  async function parameters(view?: EditorView) {
    const document = host.active.value;
    if (!document) return;
    const content = document.document.content.value,
      path = document.path.value;
    const position = view?.state.selection.main.head ?? document.document.state.value.selection.main.head;
    const result = await analysis.assist('signature', position);
    if (
      host.active.value !== document ||
      content !== document.document.content.value ||
      path !== document.path.value ||
      position !== document.document.state.value.selection.main.head
    )
      return;
    signaturePosition.value = position;
    signature.value = result;
  }
  watch(
    host.active,
    () => {
      signature.value = null;
    },
    { flush: 'sync' },
  );
  const commands = [
    keymap.of(
      edits.keys.map(({ key, purpose }) => ({
        key,
        run(view: EditorView) {
          if (view.composing || !edits.commands.value.some((item) => item.purpose === purpose)) return false;
          void edits.prepare(purpose).catch((error) => feedback.error(error, 'Java 修改预览失败'));
          return true;
        },
      })),
    ),
    Prec.high(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
    autocompletion({
      positionInfo: (_view, list, option, info, space) => completionInfoPosition(list, option, info, space),
      activateOnTypingDelay: 75,
      activateOnCompletion: (item) => item.type === 'folder',
      override: [
        async (context) => {
          const document = host.active.value;
          if (!document || !analysis.canEdit.value || !analysis.isReady() || document.document.lightweight.value) return null;
          const content = document.document.content.value;
          const live = () =>
            !context.aborted &&
            host.active.value === document &&
            document.document.content.value === content &&
            context.state.doc === content.text;
          const location = javaContextAt(context.state.doc, context.pos);
          if (location.mode === '"' && analysis.game && live()) {
            const offset = sourceOffset(content, context.pos);
            const result = analysis.current.value ?? (await analysis.inspect('game', context.pos, live));
            const argument = result?.gameArguments?.find(({ range }) => range.start <= offset && offset <= range.end);
            if (!argument || !live()) return null;
            const from = displayOffset(content, argument.range.start);
            if (from !== location.quote + 1) return null;
            const completion = await analysis.game.complete(context, argument, from, displayOffset(content, argument.range.end));
            return live() ? completion : null;
          }
          if (!javaCodeAt(context, location)) return null;
          const result = await analysis.assist('complete', context.pos, null, {}, 0, () => !context.aborted);
          if (!result || context.aborted) return null;
          return javaOptions(context, document.document.content.value, result.candidates);
        },
      ],
    }),
    keymap.of([
      {
        key: 'Mod-Shift-Space',
        run(view) {
          void parameters(view).catch((error) => feedback.error(error, '参数提示失败'));
          return true;
        },
      },
    ]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged || update.selectionSet) signature.value = null;
      if (
        !update.view.composing &&
        analysis.isReady() &&
        update.transactions.some((transaction) => transaction.docChanged && transaction.isUserEvent('input.type')) &&
        ['(', ','].includes(update.state.sliceDoc(update.state.selection.main.head - 1, update.state.selection.main.head))
      )
        void Promise.resolve()
          .then(() => parameters(update.view))
          .catch((error) => feedback.error(error, '参数提示失败'));
    }),
  ];
  const extensions = computed(() =>
    signature.value?.candidates.length
      ? [
          commands,
          showTooltip.of({
            pos: signaturePosition.value,
            above: false,
            create() {
              return { dom: parameterHint(signature.value!) };
            },
          }),
        ]
      : commands,
  );
  return {
    ...edits,
    extensions,
    parameters,
    dismissSignature() {
      if (!signature.value?.candidates.length) return false;
      signature.value = null;
      return true;
    },
  };
}
