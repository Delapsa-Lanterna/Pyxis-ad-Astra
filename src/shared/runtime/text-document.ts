import { computed, shallowRef, watch, type Ref } from 'vue';
import { Compartment, EditorSelection, EditorState, StateEffect, StateField, Text, Transaction, type Extension } from '@codemirror/state';
import { history, invertedEffects, isolateHistory, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import type { EditContext } from '@/shared/types';
import type { FieldInputs } from './field-inputs';
import { textSyntax } from './text-syntax';
import { textLanguageFeatures, textSearchFeatures } from './text-features';

import {
  displayOffset,
  sourceOffset,
  hasLongTextLine,
  separators,
  codeFor,
  readTextContent,
  sameTextContent,
  type TextContent,
} from './text-content';
export { textCompletions, textCompletionSource, textHover } from './text-features';
export {
  readTextContent,
  longLineLimit,
  writeTextContent,
  sameTextContent,
  sourceOffset,
  displayOffset,
  sourceSlice,
  type TextContent,
} from './text-content';
// CodeMirror inverts text edits. Store only separators in undo effects to avoid retaining a full document per newline.
const restoreEndings = StateEffect.define<Omit<TextContent, 'text'>>();
function lineEndingEffect({ endings, newline, uniform }: TextContent) {
  return restoreEndings.of({ endings, newline, uniform });
}
// A link belongs to one isolated native undo event, including a move with no text edits.
const historyLink = StateEffect.define<object>();
export function newlineLabel(value: TextContent) {
  if (!value.uniform) {
    const first = value.endings.sliceString(0, 1);
    for (const chunk of value.endings) if (chunk !== first.repeat(chunk.length)) return '混合换行';
  }
  return value.newline === '\r\n' ? 'CRLF' : value.newline === '\r' ? 'CR' : 'LF';
}
// The newline map follows the same immutable transaction and undo event as the displayed text.
const contentField = StateField.define<TextContent>({
  create: (state) => ({ ...readTextContent(''), text: state.doc }),
  update(value, transaction) {
    for (let i = transaction.effects.length - 1; i >= 0; i--) {
      const effect = transaction.effects[i]!;
      if (effect.is(restoreEndings)) return { ...effect.value, text: transaction.newDoc };
    }
    if (!transaction.docChanged) return value;
    let endings = value.endings,
      offset = 0;
    transaction.changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
      const first = transaction.startState.doc.lineAt(from).number - 1,
        last = transaction.startState.doc.lineAt(to).number - 1;
      const count = inserted.lines - 1;
      if (first !== last || count) {
        endings = endings.replace(first + offset, last + offset, Text.of([codeFor(value.newline).repeat(count)]));
        offset += count - (last - first);
      }
    });
    return { ...value, text: transaction.newDoc, endings, newline: separators[endings.sliceString(0, 1)] ?? '\n' };
  },
});
// Reviewed source edits carry exact UTF-16 offsets and separators. Keep them in one undo event.
export function textSourceTransaction(state: EditorState, edits: readonly { from: number; to: number; text: string }[], link?: object) {
  const original = state.field(contentField);
  let endings = original.endings,
    shift = 0,
    last = 0,
    uniform = original.uniform;
  const changes = edits.map((edit) => {
    const from = displayOffset(original, edit.from),
      to = displayOffset(original, edit.to);
    if (edit.from < last || edit.to < edit.from || sourceOffset(original, from) !== edit.from || sourceOffset(original, to) !== edit.to)
      throw new RangeError('修改范围与原始文本不匹配');
    last = edit.to;
    const first = state.doc.lineAt(from).number - 1,
      end = state.doc.lineAt(to).number - 1;
    if (first === end && !/[\r\n]/.test(edit.text)) return { from, to, insert: edit.text };
    const inserted = readTextContent(edit.text);
    endings = endings.replace(first + shift, end + shift, inserted.endings);
    shift += inserted.endings.length - (end - first);
    if (inserted.endings.length && (!inserted.uniform || inserted.newline !== original.newline)) uniform = false;
    return { from, to, insert: inserted.text };
  });
  const effects: StateEffect<unknown>[] = [];
  if (endings !== original.endings)
    effects.push(restoreEndings.of({ endings, uniform, newline: separators[endings.sliceString(0, 1)] ?? '\n' }));
  if (link) effects.push(historyLink.of(link));
  return state.update({
    changes,
    effects,
    annotations: [isolateHistory.of('full'), Transaction.userEvent.of('input.refactor')],
  });
}

export function createTextDocument(
  value: Ref<TextContent>,
  context: Readonly<Ref<EditContext | null>>,
  limit: Readonly<Ref<number>>,
  inputs: FieldInputs,
  changed?: () => void,
  path?: Readonly<Ref<string | null>>,
) {
  const capacity = new Compartment(),
    surface = new Compartment(),
    language = new Compartment();
  // CodeMirror retains extra groups beyond minDepth. Count the groups it actually forms,
  // including IME composition, and expose only the steps inside the configured limit.
  const retained = StateField.define<{ undo: number; redo: number }>({
    create: () => ({ undo: 0, redo: 0 }),
    update(previous, transaction) {
      const nativeUndo = undoDepth(transaction.state),
        nativeRedo = redoDepth(transaction.state);
      let { undo, redo } = previous;
      if (transaction.isUserEvent('undo')) {
        undo--;
        redo++;
      } else if (transaction.isUserEvent('redo')) {
        undo++;
        redo--;
      } else if (transaction.annotation(Transaction.addToHistory) !== false && nativeUndo !== undoDepth(transaction.startState)) {
        undo++;
      }
      return { undo: Math.max(0, Math.min(undo, nativeUndo, limit.value)), redo: Math.max(0, Math.min(redo, nativeRedo, limit.value)) };
    },
  });
  let extensions: Extension = [];
  let languageAttached = false;
  const createState = () =>
    EditorState.create({
      doc: value.value.text,
      extensions: [
        contentField.init(() => value.value),
        retained,
        textSearchFeatures,
        language.of(languageAttached ? textLanguageFeatures(path?.value, value.value.text) : []),
        EditorState.transactionExtender.of((transaction) => {
          if (!languageAttached || !transaction.docChanged || textSyntax(path?.value) === 'plain') return null;
          let replaced = false;
          transaction.changes.iterChangedRanges((from, to) => {
            replaced ||= from === 0 && to === transaction.startState.doc.length;
          });
          return replaced || hasLongTextLine(transaction.startState.doc) !== hasLongTextLine(transaction.newDoc)
            ? { effects: language.reconfigure(textLanguageFeatures(path?.value, transaction.newDoc)) }
            : null;
        }),
        surface.of(extensions),
        capacity.of(history({ minDepth: limit.value, newGroupDelay: 500 })),
        invertedEffects.of((transaction) => {
          const before = transaction.startState.field(contentField),
            after = transaction.state.field(contentField);
          const effects: StateEffect<unknown>[] = transaction.effects.filter((effect) => effect.is(historyLink));
          if (before.endings !== after.endings || before.newline !== after.newline) effects.push(lineEndingEffect(before));
          return effects;
        }),
      ],
    });
  const state = shallowRef(createState());
  let transaction: Transaction | null = null;
  type Scroll = { topLine?: number; top: number; left: number; applied?: number; effect?: ReturnType<EditorView['scrollSnapshot']> };
  let scroll: Scroll | undefined;
  let pendingInput: Promise<void> | undefined, releaseInput: (() => void) | undefined, stopInput: (() => void) | undefined;
  function finishComposition() {
    stopInput?.();
    stopInput = undefined;
    releaseInput?.();
    pendingInput = undefined;
    releaseInput = undefined;
  }
  function dispatch(next: Transaction) {
    transaction = next;
    if (next.docChanged && scroll?.applied !== undefined) scroll = undefined;
    state.value = next.state;
    const content = next.state.field(contentField);
    // Replacing text with itself can produce a new CodeMirror Text. Only content or line ending changes update the draft.
    // Use Text.eq across snapshots so incremental edits and editor actions still apply after an equal replacement.
    if (!sameTextContent(value.value, content)) {
      value.value = content;
      changed?.();
    }
  }
  function prepareHistory(backwards: boolean) {
    if (!state.value.field(retained, false)?.[backwards ? 'undo' : 'redo']) return;
    let next: Transaction | undefined;
    (backwards ? undo : redo)({
      state: state.value,
      dispatch: (tr) => {
        next = tr;
      },
    });
    if (!next) return;
    return { transaction: next, link: next.effects.find((effect) => effect.is(historyLink))?.value };
  }
  function replay(backwards: boolean) {
    const step = prepareHistory(backwards);
    if (!step || step.link) return false;
    dispatch(step.transaction);
    return true;
  }
  const stopValue = watch(
    value,
    (next) => {
      if (!sameTextContent(next, state.value.field(contentField)))
        dispatch(
          state.value.update({
            changes: state.value.doc.eq(next.text) ? undefined : { from: 0, to: state.value.doc.length, insert: next.text },
            effects: lineEndingEffect(next),
            annotations: Transaction.addToHistory.of(false),
          }),
        );
    },
    { flush: 'sync' },
  );
  const stopContext = watch(
    context,
    (next) => {
      if (!next || (next.handoff !== 'save' && next.handoff !== 'identity')) {
        transaction = null;
        scroll = undefined;
        state.value = createState();
      }
    },
    { flush: 'sync' },
  );
  const stopLimit = watch(
    limit,
    (minDepth) => dispatch(state.value.update({ effects: capacity.reconfigure(history({ minDepth, newGroupDelay: 500 })) })),
    { flush: 'sync' },
  );
  const stopLanguage =
    path &&
    watch(
      () => textSyntax(path.value),
      () => {
        if (languageAttached)
          dispatch(state.value.update({ effects: language.reconfigure(textLanguageFeatures(path.value, state.value.doc)) }));
      },
      { flush: 'sync' },
    );
  return {
    state,
    content: computed(() => value.value),
    syntax: computed(() => textSyntax(path?.value)),
    lightweight: computed(() => textSyntax(path?.value) !== 'plain' && hasLongTextLine(state.value.doc)),
    dispatch,
    startComposition() {
      if (pendingInput) return;
      pendingInput = new Promise((resolve) => {
        releaseInput = resolve;
      });
      stopInput = inputs.registerFinalizer(() => pendingInput);
    },
    finishComposition,
    get composing() {
      return !!pendingInput;
    },
    async waitForInput() {
      await pendingInput;
    },
    dispatchTransactions(transactions: readonly Transaction[]) {
      dispatch(transactions[transactions.length - 1]!);
    },
    get transaction() {
      return transaction;
    },
    get scroll() {
      return scroll;
    },
    set scroll(value: Scroll | undefined) {
      scroll = value;
    },
    captureScroll(view: EditorView) {
      // A hidden view has no measurable height. Preserve the pending position until the first layout.
      if ((scroll && !scroll.effect && scroll.applied === undefined) || !view.scrollDOM.clientHeight) return;
      const top = view.scrollDOM.scrollTop;
      const left = Math.max(0, Math.round(view.scrollDOM.scrollLeft));
      // A shorter split can clamp the scroll offset. Retain the source position across swaps until the user scrolls.
      if (scroll?.applied === top) {
        scroll = { ...scroll, left, effect: view.scrollSnapshot() };
        return;
      }
      let block = view.lineBlockAtHeight(top);
      // Cached blocks include both edges. At a shared boundary the next line starts at the top of the viewport.
      if (top === block.bottom && block.to < view.state.doc.length) block = view.lineBlockAt(block.to + 1);
      scroll = {
        topLine: view.state.doc.lineAt(block.from).number,
        top: Math.max(0, Math.round(top - block.top)),
        left,
        effect: view.scrollSnapshot(),
      };
    },
    canUndo: computed(() => (state.value.field(retained, false)?.undo ?? 0) > 0),
    canRedo: computed(() => (state.value.field(retained, false)?.redo ?? 0) > 0),
    prepareHistory,
    undo: () => replay(true),
    redo: () => replay(false),
    separateHistory() {
      dispatch(state.value.update({ annotations: isolateHistory.of('full') }));
    },
    configureSurface(next: Extension) {
      extensions = next;
      const effects = [surface.reconfigure(next)];
      if (!languageAttached) {
        languageAttached = true;
        effects.push(language.reconfigure(textLanguageFeatures(path?.value, state.value.doc)));
      }
      dispatch(state.value.update({ effects }));
    },
    replaceSource(source: string) {
      const next = readTextContent(source);
      if (!sameTextContent(next, value.value))
        dispatch(
          state.value.update({
            changes: { from: 0, to: state.value.doc.length, insert: next.text },
            effects: lineEndingEffect(next),
            annotations: [Transaction.userEvent.of('input'), isolateHistory.of('full')],
          }),
        );
    },
    locate(line: number, column = 1) {
      const found = state.value.doc.line(Math.min(Math.max(1, line), state.value.doc.lines));
      scroll = undefined;
      dispatch(
        state.value.update({
          selection: EditorSelection.cursor(Math.min(found.to, found.from + Math.max(0, column - 1))),
          scrollIntoView: true,
        }),
      );
    },
    captureContent() {
      const captured = value.value;
      return () => sameTextContent(captured, value.value);
    },
    dispose() {
      finishComposition();
      stopValue();
      stopContext();
      stopLimit();
      stopLanguage?.();
      scroll = undefined;
      transaction = null;
      state.value = EditorState.create();
    },
  };
}
export type TextDocument = ReturnType<typeof createTextDocument>;

// Mirror content edits only. The reader owns its selection, search and folds while the source owns undo history.
export function createTextReader(source: TextDocument, path: Readonly<Ref<string>>, inputs: FieldInputs) {
  const value = shallowRef(source.content.value);
  const document = createTextDocument(value, shallowRef(null), shallowRef(0), inputs, undefined, path);
  const stop = watch(
    source.content,
    (next, previous) => {
      const transaction = source.transaction;
      if (transaction?.docChanged && transaction.startState.doc.eq(previous.text) && transaction.newDoc === next.text) {
        document.dispatch(
          document.state.value.update({
            changes: transaction.changes,
            effects: lineEndingEffect(next),
            annotations: Transaction.addToHistory.of(false),
          }),
        );
      } else value.value = next;
    },
    { flush: 'sync' },
  );
  return {
    document,
    release() {
      stop();
      document.dispose();
    },
  };
}
