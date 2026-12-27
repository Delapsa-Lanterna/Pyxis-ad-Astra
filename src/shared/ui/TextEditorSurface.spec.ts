import { acceptCompletion, completionStatus, selectedCompletion, startCompletion } from '@codemirror/autocomplete';
import { afterEach, expect, it, vi, onTestFinished } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { shallowRef } from 'vue';
import { runScopeHandlers, ViewPlugin } from '@codemirror/view';
import { EditorSelection } from '@codemirror/state';
import { createTextDocument, readTextContent, textCompletions, writeTextContent } from '@/shared/runtime/text-document';
import { createFieldInputs } from '@/shared/runtime/field-inputs';
import TextEditorSurface from './TextEditorSurface.vue';

enableAutoUnmount(afterEach);
it('preserves live plugins when the current document receives new extensions', async () => {
  const document = createTextDocument(
    shallowRef(readTextContent('class Sample {}')),
    shallowRef(null),
    shallowRef(100),
    createFieldInputs(),
  );
  let created = 0,
    destroyed = 0;
  const plugin = ViewPlugin.define(() => {
    created++;
    return {
      destroy: () => {
        destroyed++;
      },
    };
  });
  const wrapper = mount(TextEditorSurface, { props: { document, extensions: [plugin] } });
  try {
    expect(created).toBe(1);
    document.locate(1, 8);
    await wrapper.setProps({ extensions: [plugin] });
    expect(created).toBe(1);
    expect(destroyed).toBe(0);
    expect(document.state.value.selection.main.head).toBe(7);
    wrapper.unmount();
    expect(destroyed).toBe(1);
  } finally {
    wrapper.unmount();
    document.dispose();
  }
});

function completionTimers() {
  // JSDOM lacks Range.getClientRects. Advance only completion timers here and verify layout in the browser.
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  onTestFinished(() => frames.mockRestore());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}
function sampleDocument(text: string) {
  return createTextDocument(shallowRef(readTextContent(text)), shallowRef(null), shallowRef(100), createFieldInputs());
}
it.each(['switch', 'close', 'unmount', 'change source'] as const)(
  'retires delayed completion before %s and retains the text history',
  async (mode) => {
    completionTimers();
    const first = sampleDocument('class First {}'),
      second = sampleDocument('log');
    const read = vi.fn(() => null);
    const wrapper = mount(TextEditorSurface, { props: { document: first, extensions: textCompletions(75, read) } });
    try {
      const start = wrapper.vm.editorView()!;
      start.dispatch({ changes: { from: 0, insert: 'A' }, selection: { anchor: 1 }, userEvent: 'input.type' });
      expect(completionStatus(first.state.value)).toBe('pending');
      if (mode === 'close') first.dispose();
      if (mode === 'unmount') wrapper.unmount();
      else await wrapper.setProps({ document: mode === 'change source' ? first : second, extensions: [], label: '预览内容' });
      await vi.advanceTimersByTimeAsync(200);
      expect(read).not.toHaveBeenCalled();
      expect(completionStatus(first.state.value)).toBe(null);
      if (mode !== 'unmount') {
        const view = wrapper.vm.editorView()!;
        expect(view.contentDOM.getAttribute('aria-label')).toBe('预览内容');
        expect(view.state.doc.toString()).toBe(mode === 'change source' ? 'Aclass First {}' : 'log');
        expect(wrapper.findAll('.cm-editor')).toHaveLength(1);
      }
      if (mode !== 'close') {
        expect(first.state.value.selection.main.head).toBe(1);
        expect(first.undo()).toBe(true);
        expect(first.state.value.doc.toString()).toBe('class First {}');
      }
    } finally {
      wrapper.unmount();
      first.dispose();
      second.dispose();
    }
  },
);
it.each(['Tab', 'Enter'])('accepts %s immediately after explicit completion and guards subsequent automatic suggestions', async (key) => {
  completionTimers();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  onTestFinished(() => clock.mockRestore());
  const document = sampleDocument('');
  const extensions = textCompletions(75, ({ pos, explicit }) => ({
    from: explicit ? pos : pos - 1,
    options: [{ label: 'lightmg' }, { label: 'lightac' }],
  }));
  const wrapper = mount(TextEditorSurface, { props: { document, extensions } });
  try {
    const view = wrapper.vm.editorView()!;
    const press = (key: string) => runScopeHandlers(view, new KeyboardEvent('keydown', { key }), 'editor');
    expect(startCompletion(view)).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    const first = selectedCompletion(view.state)!;
    expect(press('ArrowDown')).toBe(true);
    const selected = selectedCompletion(view.state)!;
    expect(selected.label).not.toBe(first.label);
    expect(press(key)).toBe(true);
    expect(view.state.doc.toString()).toBe(selected.label);
    const start = view.state.doc.length;
    view.dispatch({ changes: { from: start, insert: 'l' }, selection: { anchor: start + 1 }, userEvent: 'input.type' });
    await vi.advanceTimersByTimeAsync(75);
    expect(completionStatus(view.state)).toBe('active');
    expect(acceptCompletion(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(selected.label + 'l');
    clock.mockReturnValue(1100);
    const automatic = selectedCompletion(view.state)!;
    expect(acceptCompletion(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(selected.label + automatic.label);
  } finally {
    wrapper.unmount();
    document.dispose();
  }
});
it('keeps the live request through display changes, aborts it on handoff and rejects a late view callback', async () => {
  completionTimers();
  const first = sampleDocument('source'),
    second = sampleDocument('log');
  let reply!: (value: null) => void;
  const abort = vi.fn();
  const extensions = textCompletions(75, (context) => {
    context.addEventListener('abort', abort);
    return new Promise<null>((resolve) => {
      reply = resolve;
    });
  });
  const wrapper = mount(TextEditorSurface, { props: { document: first, extensions } });
  try {
    const old = wrapper.vm.editorView()!;
    expect(startCompletion(old)).toBe(true);
    await vi.advanceTimersByTimeAsync(80);
    await wrapper.setProps({ lineNumbers: true });
    expect(wrapper.vm.editorView()).toBe(old);
    expect(abort).not.toHaveBeenCalled();
    await wrapper.setProps({ document: second, extensions: [] });
    expect(abort).toHaveBeenCalledOnce();
    reply(null);
    old.dispatch({ changes: { from: 0, insert: 'late' } });
    await vi.advanceTimersByTimeAsync(250);
    expect(first.state.value.doc.toString()).toBe('source');
    expect(second.state.value.doc.toString()).toBe('log');
    expect(completionStatus(second.state.value)).toBe(null);
  } finally {
    wrapper.unmount();
    first.dispose();
    second.dispose();
  }
});

it('applies direct multiline input as one edit at each selection and retains the file separators', () => {
  const original = 'x\r\ny\r\nz';
  const document = sampleDocument(original);
  const wrapper = mount(TextEditorSurface, { props: { document } });
  try {
    const view = wrapper.vm.editorView()!;
    view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(4, 5)]) });
    const text = '星🪐\n  tail\t ';
    const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text });
    Object.defineProperty(event, 'getTargetRanges', { value: () => [] });
    view.contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const part = text.replace('\n', '\r\n');
    const expected = part + '\r\ny\r\n' + part;
    expect(writeTextContent(document.content.value)).toBe(expected);
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([text.length, text.length * 2 + 3]);
    expect(document.undo()).toBe(true);
    expect(writeTextContent(document.content.value)).toBe(original);
    expect(document.redo()).toBe(true);
    expect(writeTextContent(document.content.value)).toBe(expected);
  } finally {
    wrapper.unmount();
    document.dispose();
  }
});

it('handles input on long lines in editor history while keeping pairing and native input boundaries', () => {
  completionTimers();
  const line = 'a'.repeat(20001);
  const document = sampleDocument(line + '\r\nshort');
  const wrapper = mount(TextEditorSurface, { props: { document } });
  try {
    const view = wrapper.vm.editorView()!;
    function type(data: string, options: InputEventInit = {}, target?: Range) {
      const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data, ...options });
      Object.defineProperty(event, 'getTargetRanges', { value: () => (target ? [target] : []) });
      view.contentDOM.dispatchEvent(event);
      return event.defaultPrevented;
    }
    document.locate(1, line.length + 1);
    expect(type('中', { isComposing: true })).toBe(false);
    expect(type('x', { cancelable: false })).toBe(false);
    const range = view.dom.ownerDocument.createRange();
    range.selectNodeContents(view.contentDOM);
    expect(type('x', {}, range)).toBe(false);
    expect(type('(')).toBe(true);
    expect(writeTextContent(document.content.value)).toBe(line + '()\r\nshort');
    expect(view.state.selection.main.head).toBe(line.length + 1);
    document.separateHistory();
    expect(type('星🪐')).toBe(true);
    expect(writeTextContent(document.content.value)).toBe(line + '(星🪐)\r\nshort');
    expect(document.undo()).toBe(true);
    expect(writeTextContent(document.content.value)).toBe(line + '()\r\nshort');
    expect(document.undo()).toBe(true);
    expect(writeTextContent(document.content.value)).toBe(line + '\r\nshort');
    expect(document.redo()).toBe(true);
    expect(document.redo()).toBe(true);
    expect(writeTextContent(document.content.value)).toBe(line + '(星🪐)\r\nshort');
    document.locate(2, 3);
    expect(type('x')).toBe(false);
  } finally {
    wrapper.unmount();
    document.dispose();
  }
});

it('leaves native composition, ordinary keys and explicit browser replacements in control', async () => {
  const document = sampleDocument('Test');
  const wrapper = mount(TextEditorSurface, { props: { document } });
  try {
    const view = wrapper.vm.editorView()!;
    function direct(options: InputEventInit = {}, target?: Range) {
      const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'a\nb', ...options });
      Object.defineProperty(event, 'getTargetRanges', { value: () => (target ? [target] : []) });
      view.contentDOM.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(view.state.doc.toString()).toBe('Test');
    }
    direct({ data: 'a' });
    direct({ inputType: 'insertFromPaste' });
    direct({ isComposing: true });
    direct({ cancelable: false });
    const range = view.dom.ownerDocument.createRange();
    range.selectNodeContents(view.contentDOM);
    direct({}, range);
    document.startComposition();
    direct();
    document.finishComposition();
    await wrapper.setProps({ disabled: true });
    direct();
    expect(document.canUndo.value).toBe(false);
  } finally {
    wrapper.unmount();
    document.dispose();
  }
});

it.each(['forward', 'backward'] as const)('uses the pending %s browser range before its selectionchange arrives', (direction) => {
  completionTimers();
  const file = sampleDocument('first line\r\nsecond');
  const wrapper = mount(TextEditorSurface, { attachTo: document.body, props: { document: file } });
  try {
    const view = wrapper.vm.editorView()!;
    const native = window.getSelection()!;
    const from = view.domAtPos(2),
      to = view.domAtPos(13);
    const [anchor, head] = direction === 'forward' ? ([from, to] as const) : ([to, from] as const);
    native.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
    expect(view.state.selection.main.empty).toBe(true);
    const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'x\ny' });
    Object.defineProperty(event, 'getTargetRanges', { value: () => [] });
    view.contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(writeTextContent(file.content.value)).toBe('fix\r\nycond');
    expect(file.undo()).toBe(true);
    expect(writeTextContent(file.content.value)).toBe('first line\r\nsecond');
    expect(view.state.selection.main.anchor).toBe(direction === 'forward' ? 2 : 13);
    expect(view.state.selection.main.head).toBe(direction === 'forward' ? 13 : 2);
  } finally {
    wrapper.unmount();
    file.dispose();
  }
});
