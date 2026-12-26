<template>
  <div class="text-editor-surface ui-content-contained">
    <div v-if="document.lightweight.value" class="ui-notice" role="status">
      轻量显示：文件含超过 {{ longLineLimit.toLocaleString('zh-CN') }} 个字符的单行，语法高亮、缩进和折叠已暂停。
    </div>
    <div ref="host" class="text-editor-view ui-content-contained" />
  </div>
</template>
<script setup lang="ts">
import { onMounted, onBeforeUnmount, useTemplateRef, watch } from 'vue';
import { EditorState, RangeSet, Transaction, type Extension } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, gutterLineClass, keymap, lineNumbers as numberedGutter } from '@codemirror/view';
import { defaultKeymap } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { longLineLimit, textCompletionSource, type TextDocument } from '@/shared/runtime/text-document';
import { registerTextEditorMenu } from '@/shared/runtime/text-editor-menu';
const props = defineProps<{
  document: TextDocument;
  disabled?: boolean;
  label?: string;
  lineNumbers?: boolean;
  line?: number;
  extensions?: Extension;
  undo?: () => void;
  redo?: () => void;
}>();
const emit = defineEmits<{ position: [value: { line: number; column: number }] }>();
const host = useTemplateRef<HTMLElement>('host');
const errorGutter = new (class extends GutterMarker {
  override elementClass = 'text-editor-error-gutter';
})();
let view: EditorView | undefined, bound: TextDocument | undefined, stop: (() => void) | undefined;
let stopMenu: (() => void) | undefined;
function position() {
  const state = bound!.state.value,
    offset = state.selection.main.head,
    line = state.doc.lineAt(offset);
  emit('position', { line: line.number, column: offset - line.from + 1 });
}
function retire(previous: TextDocument) {
  const editor = view!;
  if (editor.state.facet(textCompletionSource)) {
    // 重交当前选区会同时撤销排队及在途补全。单独关闭候选框不会取消已发出的查询。
    const reset = editor.state.update({ selection: editor.state.selection, annotations: Transaction.addToHistory.of(false) });
    editor.update([reset]);
    if (previous.state.value === reset.startState) previous.dispatch(reset);
  }
  stopMenu?.();
  view = undefined;
  editor.destroy();
}
function sync(previous: TextDocument | undefined) {
  const state = bound!.state.value,
    transaction = bound!.transaction;
  let focus = false;
  if (view) {
    const incremental = previous === bound && transaction?.startState === view.state;
    const source = view.state.facet(textCompletionSource);
    // CodeMirror 的补全插件有延迟的接纳、失焦和输入法回调，回调持有 EditorView。
    // 换文件或卸载补全源时隔离旧视图。诊断、字号等同文档更新继续复用视图。
    if (source && (!incremental || source !== state.facet(textCompletionSource))) {
      focus = view.hasFocus;
      retire(previous!);
    } else {
      if (incremental) view.update([transaction]);
      else view.setState(state);
      return view;
    }
  }
  view = new EditorView({
    parent: host.value!,
    state,
    dispatchTransactions(transactions, editor) {
      if (editor !== view) return;
      editor.update(transactions);
      bound!.dispatchTransactions(transactions);
      position();
    },
  });
  stopMenu = registerTextEditorMenu(view);
  if (focus) view.focus();
  return view;
}
function restoreScroll(current: EditorView, document: TextDocument, resized = false) {
  const saved = document.scroll;
  if (!saved || (!resized && (saved.effect || saved.applied !== undefined))) return;
  current.requestMeasure({
    key: saved,
    read(editor) {
      if (!editor.scrollDOM.clientHeight) return;
      if (saved.topLine === undefined) return saved.top;
      const text = editor.state.doc;
      const line = text.line(Math.max(1, Math.min(saved.topLine, text.lines)));
      const block = editor.lineBlockAt(line.from);
      return block.top + Math.min(saved.top, Math.max(0, Math.ceil(block.height) - 1));
    },
    write(top, editor) {
      if (top === undefined) return;
      // CodeMirror 在 write 回调后还会按旧视口补偿新增高度。等本轮测量完成再提交一次阅读位置。
      queueMicrotask(() => {
        if (view !== current || bound !== document || document.scroll !== saved) return;
        editor.scrollDOM.scrollTop = top;
        editor.scrollDOM.scrollLeft = saved.left;
        document.scroll =
          saved.topLine === undefined
            ? undefined
            : {
                topLine: Math.min(saved.topLine, editor.state.doc.lines),
                top: saved.top,
                left: saved.left,
                applied: editor.scrollDOM.scrollTop,
              };
      });
    },
  });
}
function directInput(state: EditorState, text: string) {
  if (text.length > longLineLimit || /[\r\n]/.test(text)) return true;
  if (state.doc.length <= longLineLimit) return false;
  const { from, to } = state.selection.main;
  return state.doc.lineAt(from).length > longLineLimit || (from !== to && state.doc.lineAt(to).length > longLineLimit);
}
function insertText(editor: EditorView, text: string) {
  const { state } = editor;
  const { from, to } = state.selection.main;
  // 直接输入也要先交给 CodeMirror 的输入处理器，保留括号配对和已有选区行为。
  let change: Transaction | undefined;
  const insert = () => (change ??= state.update({ ...state.replaceSelection(text), userEvent: 'input.type', scrollIntoView: true }));
  if (!state.facet(EditorView.inputHandler).some((handle) => handle(editor, from, to, text, insert))) editor.dispatch(insert());
}
function bind() {
  if (!host.value) return;
  if (view?.composing) {
    void bound!.waitForInput().then(bind);
    return;
  }
  stop?.();
  if (view && bound) bound.captureScroll(view);
  const previous = bound;
  const sameDocument = bound === props.document;
  bound = props.document;
  const line = props.line;
  const marker = (state: EditorState) => (line && line <= state.doc.lines ? state.doc.line(line).from : null);
  const extensions: Extension = [
    props.extensions ?? [],
    EditorView.updateListener.of((update) => {
      if (update.geometryChanged && bound && view === update.view) restoreScroll(view, bound);
    }),
    // Native composition mutations settle before the application's input finalizer captures text.
    EditorView.domEventHandlers({
      beforeinput(event, editor) {
        // 浏览器逐行改写会生成大量临时节点。长行的局部文字节点还会让浏览器撤销栈持有整条旧行。
        // 这两类输入直接交给正文事务，复用编辑器的历史。
        // 指定其他替换范围的输入与输入法组词仍交给原生处理。
        if (
          event.inputType === 'insertText' &&
          event.data &&
          event.cancelable &&
          !event.isComposing &&
          !bound!.composing &&
          !editor.state.readOnly &&
          directInput(editor.state, event.data)
        ) {
          const ranges = event.getTargetRanges();
          const target = ranges[0],
            selection = editor.state.selection.main;
          if (
            target &&
            (ranges.length > 1 ||
              editor.posAtDOM(target.startContainer, target.startOffset) !== selection.from ||
              editor.posAtDOM(target.endContainer, target.endOffset) !== selection.to)
          )
            return false;
          event.preventDefault();
          // 同一事件内先选中再输入时，selectionchange 可能尚未交给 CodeMirror。
          // 原生选区只描述一个范围，多光标仍以编辑器的完整选区为准。
          if (!target && editor.state.selection.ranges.length === 1) {
            const native = editor.dom.ownerDocument.getSelection();
            if (
              native?.anchorNode &&
              native.focusNode &&
              editor.contentDOM.contains(native.anchorNode) &&
              editor.contentDOM.contains(native.focusNode)
            ) {
              const anchor = editor.posAtDOM(native.anchorNode, native.anchorOffset);
              const head = editor.posAtDOM(native.focusNode, native.focusOffset);
              if (anchor !== selection.anchor || head !== selection.head)
                editor.dispatch({ selection: { anchor, head }, userEvent: 'select' });
            }
          }
          insertText(editor, event.data);
          return true;
        }
        if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false;
        event.preventDefault();
        if (!props.disabled) {
          if (event.inputType === 'historyUndo') (props.undo ?? bound!.undo)();
          else (props.redo ?? bound!.redo)();
        }
        return true;
      },
      compositionstart() {
        bound!.startComposition();
      },
      compositionend() {
        const document = bound!;
        setTimeout(() => document.finishComposition(), 0);
      },
    }),
    keymap.of(defaultKeymap),
    EditorState.readOnly.of(Boolean(props.disabled)),
    EditorView.editable.of(!props.disabled),
    EditorView.contentAttributes.of({ 'aria-label': props.label ?? '文件内容', spellcheck: 'false', tabindex: '0' }),
    EditorView.decorations.compute(['doc'], (state) => {
      const from = marker(state);
      return from === null ? Decoration.none : Decoration.set([Decoration.line({ class: 'text-editor-error-line' }).range(from)]);
    }),
    props.lineNumbers
      ? [
          numberedGutter(),
          gutterLineClass.compute(['doc'], (state) => {
            const from = marker(state);
            return from === null ? RangeSet.empty : RangeSet.of(errorGutter.range(from));
          }),
        ]
      : [],
  ];
  bound.configureSurface(extensions);
  const previousView = view;
  const previousHeight = view?.contentHeight;
  const current = sync(previous);
  // 同一份正文也会在异步结果到达时插入或移除块级提示。沿用首行锚点而非旧像素距离。
  if (sameDocument && previousView === current && previousHeight !== current.contentHeight && bound.scroll?.topLine)
    restoreScroll(current, bound, true);
  else if (!sameDocument || previousView !== current) {
    if (bound.scroll?.effect) current.dispatch({ effects: bound.scroll.effect });
    else if (bound.scroll) restoreScroll(current, bound);
    else current.dispatch({ effects: EditorView.scrollIntoView(bound.state.value.selection.main.head, { y: 'start' }) });
  }
  stop = watch(
    bound.state,
    (state) => {
      if (view!.state !== state) sync(bound);
      position();
    },
    { flush: 'sync' },
  );
  position();
}
watch(
  [() => props.document, () => props.label, () => props.disabled, () => props.lineNumbers, () => props.line, () => props.extensions],
  bind,
  {
    flush: 'post',
  },
);
onMounted(bind);
onBeforeUnmount(() => {
  stop?.();
  if (view && bound) {
    bound.captureScroll(view);
    retire(bound);
  }
});
defineExpose({
  editorView: () => view ?? undefined,
  restorePosition: () => {
    if (view && bound) restoreScroll(view, bound);
  },
  search: () => view && openSearchPanel(view),
  focus: () => view?.focus(),
  locate: (line: number, column = 1) => {
    props.document.locate(line, column);
    view?.focus();
  },
});
</script>
