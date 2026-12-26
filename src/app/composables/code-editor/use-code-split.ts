import { ref, shallowRef, watch } from 'vue';
import type { EditorView } from '@codemirror/view';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';
import type { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import type { CodeLayout, CodePosition } from '@/shared/types';
import { codePosition, restoreCodePosition } from './code-reading-position';

interface Comparison {
  file: TextFile;
  key: symbol;
  position: CodePosition;
}

export function useCodeSplit(
  host: Pick<ReturnType<typeof useTextFiles>, 'active' | 'documents' | 'keep'>,
  view: {
    editor: () => EditorView | undefined;
    comparison: () => CodePosition | undefined;
    restore: () => void;
    focus: () => void;
    vertical: () => boolean;
  },
) {
  const reading = shallowRef<Comparison | null>(null);
  const vertical = ref(false),
    ratio = ref(0.5);
  function show(file: TextFile, position: CodePosition) {
    host.keep(file);
    reading.value = { file, position, key: Symbol() };
  }
  function start(file: TextFile, stacked = view.vertical()) {
    vertical.value = stacked;
    if (reading.value?.file === file) return;
    const editor = view.editor();
    if (file === host.active.value && editor) file.document.captureScroll(editor);
    show(file, codePosition(file.document));
  }
  function close() {
    reading.value = null;
    view.focus();
  }
  function toggle() {
    if (reading.value) close();
    else if (host.active.value) start(host.active.value);
  }
  async function exchange() {
    const current = host.active.value,
      other = reading.value;
    if (!current || !other) return;
    await current.document.waitForInput();
    if (other !== reading.value || current !== host.active.value || !host.documents.includes(other.file)) return;
    const main = view.editor(),
      position = view.comparison();
    if (!main || !position) return;
    current.document.captureScroll(main);
    show(current, codePosition(current.document));
    restoreCodePosition(other.file.document, position);
    if (current === other.file) view.restore();
    else host.active.value = other.file;
    view.focus();
  }
  watch(
    () => reading.value && !host.documents.includes(reading.value.file),
    (removed) => {
      if (removed) reading.value = null;
    },
  );
  function restore(split: CodeLayout['split'], files: (TextFile | undefined)[]) {
    const file = split && files[split.tab];
    if (!split || !file) return;
    vertical.value = split.vertical;
    ratio.value = split.ratio;
    show(file, split.position);
  }
  function capture(indexes: ReadonlyMap<TextFile, number>): CodeLayout['split'] {
    const item = reading.value;
    if (!item) return null;
    const tab = indexes.get(item.file);
    return tab === undefined
      ? null
      : {
          tab,
          vertical: vertical.value,
          ratio: ratio.value,
          position: view.comparison() ?? item.position,
        };
  }
  return { reading, vertical, ratio, start, close, toggle, exchange, restore, capture };
}
