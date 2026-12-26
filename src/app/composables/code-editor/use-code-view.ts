import { computed, reactive } from 'vue';
import { EditorView, keymap, highlightTrailingWhitespace, highlightWhitespace, type Command } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { indentUnit } from '@codemirror/language';
import {
  codeAttributes,
  codeGuides,
  commentCommands,
  editCommands,
  foldingCommands,
  indentCommands,
  indentDocument,
  indentSelected,
  joinLines,
  selectionCommands,
} from './code-text-commands';
import type { CodeChoice } from './quick-open';
import type { CodeView } from '@/shared/types';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';

export function codeDisplay(options: CodeView, lightweight: boolean) {
  return [
    EditorView.editorAttributes.of(codeAttributes({ '--code-text-size': options.size + 'px' })),
    options.indent ? Prec.high(indentUnit.of(options.indent === -1 ? '\t' : ' '.repeat(options.indent))) : [],
    options.wrap ? EditorView.lineWrapping : [],
    options.space && !lightweight ? [highlightWhitespace(), highlightTrailingWhitespace()] : [],
    options.guides && !lightweight ? codeGuides : [],
  ];
}
export function useCodeView(file: () => TextFile | null, editor: () => EditorView | undefined) {
  const options = reactive({ wrap: false, space: false, guides: true, size: 12, indent: 0 });
  function zoom(step: number) {
    options.size = step === 0 ? 12 : Math.max(9, Math.min(36, options.size + step));
  }
  const format = computed(() => {
    const current = file();
    return (
      !!current &&
      !current.readOnly &&
      !current.document.lightweight.value &&
      ['java', 'groovy', 'kotlin', 'json', 'xml'].includes(current.document.syntax.value)
    );
  });
  function toggle(key: 'wrap' | 'space' | 'guides') {
    options[key] = !options[key];
  }
  const extensions = computed(() => {
    const lightweight = file()?.document.lightweight.value;
    return [
      ...codeDisplay(options, !!lightweight),
      keymap.of([
        { key: 'Mod-j', run: joinLines },
        ...(format.value
          ? [
              { key: 'Mod-Alt-\\', run: indentSelected },
              { key: 'Alt-Shift-f', run: indentDocument },
            ]
          : []),
      ]),
    ];
  });
  function shortcut(event: KeyboardEvent) {
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === 'z') {
      if (!event.repeat) toggle('wrap');
      return true;
    }
    if (event.altKey || !(event.ctrlKey || event.metaKey) || !['=', '+', '-', '0'].includes(event.key)) return false;
    zoom(event.key === '0' ? 0 : event.key === '-' ? -1 : 1);
    return true;
  }
  function execute(command: Command) {
    const view = editor();
    if (!view || view.composing) return;
    view.focus();
    command(view);
  }
  const commands = computed<CodeChoice[]>(() => {
    const active = file();
    if (!active) return [];
    const mode = active.document.syntax.value;
    const enabled = !active.document.lightweight.value;
    const available = [...selectionCommands];
    if (enabled && mode !== 'plain' && mode !== 'csv') for (const command of foldingCommands) available.push(command);
    if (!active.readOnly) {
      for (const command of editCommands) available.push(command);
      if (enabled && mode !== 'plain' && mode !== 'log') {
        available.push(commentCommands[0]!);
        if (['java', 'xml', 'groovy', 'kotlin'].includes(mode)) available.push(commentCommands[1]!);
      }
      if (format.value) for (const command of indentCommands) available.push(command);
    }
    return [
      { name: options.wrap ? '关闭自动换行' : '开启自动换行', detail: '显示', hint: 'Alt+Z', run: () => toggle('wrap') },
      { name: options.space ? '隐藏空白字符' : '显示空白字符', detail: '显示', run: () => toggle('space') },
      { name: options.guides ? '隐藏缩进参考线' : '显示缩进参考线', detail: '显示', run: () => toggle('guides') },
      { name: '放大字号', detail: '显示', hint: 'Ctrl++', run: () => zoom(1) },
      { name: '缩小字号', detail: '显示', hint: 'Ctrl+-', run: () => zoom(-1) },
      { name: '重置字号', detail: '显示', hint: 'Ctrl+0', run: () => zoom(0) },
      ...available.map(([name, hint, command]) => ({ name, hint, detail: '编辑', keywords: hint, run: () => execute(command) })),
    ];
  });
  return {
    options,
    indent: (value: number) => {
      options.indent = value;
    },
    commands,
    zoom,
    toggle,
    extensions,
    shortcut,
  };
}
