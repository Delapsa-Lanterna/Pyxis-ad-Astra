import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { useWindowShortcuts } from './use-window-shortcuts';
import { h, ref } from 'vue';
import { NModal } from 'naive-ui/es/modal';
import { NSelect } from 'naive-ui/es/select';
import { provideWindowCloseState } from './use-window-close-state';

const wrappers: VueWrapper[] = [];

function mountDispatch(handlers: Parameters<typeof useWindowShortcuts>[0]) {
  wrappers.push(
    mount({
      setup() {
        useWindowShortcuts(handlers);
        return () => null;
      },
    }),
  );
}

function press(key: string, options: KeyboardEventInit = {}, target?: Element) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  (target ?? window).dispatchEvent(event);
  return event;
}

afterEach(() => {
  while (wrappers.length) wrappers.pop()?.unmount();
  document.body.innerHTML = '';
});

describe('useWindowShortcuts plain keys', () => {
  it('moves between regions inside an input and respects IME, modifiers, repeats and dialogs', () => {
    const cycleRegion = vi.fn();
    mountDispatch({ cycleRegion });
    const input = document.createElement('input');
    document.body.append(input);
    expect(press('F6', {}, input).defaultPrevented).toBe(true);
    expect(press('F6', { shiftKey: true }, input).defaultPrevented).toBe(true);
    expect(press('F6', { repeat: true }, input).defaultPrevented).toBe(true);
    for (const option of ['isComposing', 'ctrlKey', 'metaKey', 'altKey']) {
      expect(press('F6', { [option]: true }, input).defaultPrevented).toBe(false);
    }
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    expect(press('F6', {}, input).defaultPrevented).toBe(false);
    expect(cycleRegion.mock.calls).toEqual([[false], [true]]);
  });
  it('dispatches plain key handlers and prevents the default behavior', () => {
    const alpha = vi.fn();
    mountDispatch({ keys: { a: alpha } });
    const event = press('a');
    expect(alpha).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves keys outside the active surface available to their focused controls', () => {
    const handler = vi.fn();
    mountDispatch({ keys: { enter: handler }, keyScope: (event) => (event.target as HTMLElement).className === 'surface' });
    const outside = document.createElement('button'),
      inside = document.createElement('div');
    inside.className = 'surface';
    document.body.append(outside, inside);
    expect(press('Enter', {}, outside).defaultPrevented).toBe(false);
    expect(handler).not.toHaveBeenCalled();
    expect(press('Enter', {}, inside).defaultPrevented).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });
  it('matches keys case-insensitively', () => {
    const handler = vi.fn();
    mountDispatch({ keys: { t: handler } });
    press('T');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('ignores plain keys inside editable targets', () => {
    const handler = vi.fn();
    mountDispatch({ keys: { a: handler } });
    const input = document.createElement('input');
    document.body.appendChild(input);
    press('a', {}, input);
    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores plain keys with modifiers held', () => {
    const handler = vi.fn();
    mountDispatch({ keys: { a: handler } });
    press('a', { ctrlKey: true });
    press('a', { altKey: true });
    press('a', { metaKey: true });
    expect(handler).not.toHaveBeenCalled();
  });

  it('does nothing when no handler matches', () => {
    const handler = vi.fn();
    mountDispatch({ keys: { a: handler } });
    const event = press('x');
    expect(handler).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('useWindowShortcuts commands', () => {
  it('dispatches Mod save separately and ignores held-key repeats', () => {
    const save = vi.fn(),
      saveMod = vi.fn();
    mountDispatch({ commands: { save, saveMod } });
    press('s', { ctrlKey: true, shiftKey: true });
    press('s', { ctrlKey: true, shiftKey: true, repeat: true });
    press('s', { ctrlKey: true });
    expect(saveMod).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
  });
  it('pauses business shortcuts during a window close and restores them afterwards', () => {
    const save = vi.fn(),
      saveMod = vi.fn();
    const Child = {
      setup() {
        useWindowShortcuts({ commands: { save, saveMod } });
        return () => null;
      },
    };
    let closeState!: ReturnType<typeof provideWindowCloseState>;
    wrappers.push(
      mount({
        setup() {
          closeState = provideWindowCloseState({ requestClose: vi.fn(), createParticipant: vi.fn() });
          return () => h(Child);
        },
      }),
    );
    press('s', { ctrlKey: true });
    expect(save).toHaveBeenCalledOnce();
    closeState.value = true;
    press('s', { ctrlKey: true });
    press('s', { ctrlKey: true, shiftKey: true });
    expect(saveMod).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
    closeState.value = false;
    press('s', { ctrlKey: true });
    expect(save).toHaveBeenCalledTimes(2);
  });
  it('keeps modal commands and IME keystrokes from reaching a background editor', () => {
    const run = vi.fn(),
      priority = vi.fn(() => false);
    mountDispatch({
      commands: { save: run, saveMod: run, undo: run, redo: run, locate: run, find: run },
      keys: { t: run },
      priority,
      undoRedoInEditable: true,
    });
    const dialog = document.createElement('div'),
      input = document.createElement('input');
    dialog.setAttribute('aria-modal', 'true');
    dialog.append(input);
    document.body.append(dialog);
    for (const key of ['s', 'p', 'f']) expect(press(key, { ctrlKey: true }, input).defaultPrevented).toBe(true);
    for (const key of ['z', 'y']) expect(press(key, { ctrlKey: true }, input).defaultPrevented).toBe(false);
    press('s', { ctrlKey: true, shiftKey: true }, input);
    press('t', {}, dialog);
    expect(run).not.toHaveBeenCalled();
    dialog.style.display = 'none';
    priority.mockClear();
    press('s', { ctrlKey: true, isComposing: true });
    press('t', { isComposing: true });
    expect(priority).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    for (const key of ['p', 'f']) {
      expect(press(key, { ctrlKey: true }).defaultPrevented).toBe(true);
      expect(press(key, { ctrlKey: true, repeat: true }).defaultPrevented).toBe(true);
    }
    press('t');
    expect(run).toHaveBeenCalledTimes(3);
  });
  it('queues a composing document save only on its own surface while other keys stay with the IME', () => {
    const save = vi.fn(),
      other = vi.fn(),
      priority = vi.fn(() => true);
    const content = document.createElement('div'),
      search = document.createElement('input');
    content.contentEditable = 'true';
    document.body.append(content, search);
    mountDispatch({
      commands: { save, saveMod: other, undo: other, redo: other, close: other, find: other, locate: other },
      textTarget: () => content,
      priority,
      keys: { a: other },
    });
    const composing = { ctrlKey: true, isComposing: true };
    expect(press('s', composing, content).defaultPrevented).toBe(true);
    expect(press('S', { isComposing: true, metaKey: true }, content).defaultPrevented).toBe(true);
    expect(press('s', composing, search).defaultPrevented).toBe(false);
    for (const key of ['Escape', 'z', 'y', 'f', 'p']) expect(press(key, composing, content).defaultPrevented).toBe(false);
    expect(press('s', { ...composing, altKey: true }, content).defaultPrevented).toBe(false);
    expect(press('s', { ...composing, shiftKey: true }, content).defaultPrevented).toBe(false);
    expect(press('a', { isComposing: true }, content).defaultPrevented).toBe(false);
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    press('s', composing, content);
    expect(save).toHaveBeenCalledTimes(2);
    expect(priority).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
  });
  it('leaves native history with the focused control and tracks the active text surface', () => {
    const undo = vi.fn(),
      redo = vi.fn();
    const editor = document.createElement('div'),
      other = document.createElement('div'),
      input = document.createElement('input');
    editor.setAttribute('contenteditable', 'true');
    other.setAttribute('contenteditable', 'true');
    document.body.append(editor, other, input);
    let current: HTMLElement | undefined = editor;
    mountDispatch({ commands: { undo, redo }, textTarget: () => current });
    for (const target of [input, other, document.body]) {
      for (const key of ['z', 'y']) expect(press(key, { ctrlKey: true }, target).defaultPrevented).toBe(false);
      expect(press('z', { metaKey: true, shiftKey: true }, target).defaultPrevented).toBe(false);
    }
    expect(press('z', { ctrlKey: true }, editor).defaultPrevented).toBe(true);
    current = other;
    expect(press('y', { ctrlKey: true }, editor).defaultPrevented).toBe(false);
    expect(press('y', { ctrlKey: true }, other).defaultPrevented).toBe(true);
    expect(press('z', { ctrlKey: true, shiftKey: true }, other).defaultPrevented).toBe(true);
    current = undefined;
    expect(press('z', { ctrlKey: true }, other).defaultPrevented).toBe(false);
    expect(undo).toHaveBeenCalledOnce();
    expect(redo).toHaveBeenCalledTimes(2);
  });
  it('routes editor keys after the target, modal and IME and consumes a held escape once', () => {
    const shortcut = vi.fn(() => true),
      close = vi.fn();
    mountDispatch({ shortcut, commands: { close }, textTarget: () => undefined });
    const input = document.createElement('input');
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    modal.append(input);
    document.body.append(modal);
    press('w', { ctrlKey: true }, input);
    modal.removeAttribute('aria-modal');
    press('w', { ctrlKey: true, isComposing: true }, input);
    input.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    press('w', { ctrlKey: true }, input);
    expect(shortcut).not.toHaveBeenCalled();
    expect(press('w', { ctrlKey: true }, input).defaultPrevented).toBe(true);
    expect(shortcut).toHaveBeenCalledOnce();
    shortcut.mockReturnValue(false);
    press('Escape');
    press('Escape', { repeat: true });
    expect(close).toHaveBeenCalledOnce();
  });
  it('routes escape to the close command', () => {
    const close = vi.fn();
    mountDispatch({ commands: { close } });
    const event = press('Escape');
    expect(close).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves Escape to the input method during composition', () => {
    const close = vi.fn();
    mountDispatch({ commands: { close } });
    const input = document.createElement('input');
    document.body.append(input);
    expect(press('Escape', { isComposing: true }, input).defaultPrevented).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(press('Escape', {}, input).defaultPrevented).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([false, true])('lets a real dialog with autofocus=%s handle Escape before the window', async (autoFocus) => {
    const close = vi.fn();
    const show = ref(true);
    wrappers.push(
      mount(
        {
          setup() {
            useWindowShortcuts({ commands: { close } });
            return () =>
              h(NModal, {
                show: show.value,
                preset: 'dialog',
                autoFocus,
                title: 'Escape fixture',
                'onUpdate:show': (value: boolean) => {
                  show.value = value;
                },
              });
          },
        },
        { attachTo: document.body },
      ),
    );
    await flushPromises();
    const modal = document.querySelector<HTMLElement>('.n-dialog')!;
    modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(show.value).toBe(false);
    expect(close).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(modal.style.display).toBe('none'));
    press('Escape');
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes a real select menu before allowing Escape to close the window', async () => {
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
    onTestFinished(() => {
      if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollTo', previous);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    });
    const close = vi.fn();
    const show = ref(true);
    const wrapper = mount(
      {
        setup() {
          useWindowShortcuts({ commands: { close } });
          return () =>
            h(NSelect, {
              virtualScroll: false,
              show: show.value,
              options: [{ label: 'First', value: 'first' }],
              'onUpdate:show': (value: boolean) => {
                show.value = value;
              },
            });
        },
      },
      { attachTo: document.body },
    );
    wrappers.push(wrapper);
    await flushPromises();
    const selection = wrapper.get('.n-base-selection');
    await selection.trigger('keydown', { key: 'Escape', code: 'Escape' });
    await flushPromises();
    expect(show.value).toBe(false);
    expect(close).not.toHaveBeenCalled();
    await selection.trigger('keydown', { key: 'Escape', code: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
  });

  it('routes ctrl+s to save even inside editable targets', () => {
    const save = vi.fn();
    mountDispatch({ commands: { save } });
    const input = document.createElement('input');
    document.body.appendChild(input);
    press('s', { ctrlKey: true }, input);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps undo inside editable targets only with undoRedoInEditable', () => {
    const undo = vi.fn();
    mountDispatch({ commands: { undo }, undoRedoInEditable: true });
    const input = document.createElement('input');
    document.body.appendChild(input);
    press('z', { ctrlKey: true }, input);
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('skips undo inside editable targets by default and dispatches it outside', () => {
    const undo = vi.fn();
    mountDispatch({ commands: { undo } });
    const input = document.createElement('input');
    document.body.appendChild(input);
    press('z', { ctrlKey: true }, input);
    expect(undo).not.toHaveBeenCalled();
    press('z', { ctrlKey: true });
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('leaves the event alone for commands without a registered handler', () => {
    mountDispatch({});
    const event = press('Escape');
    expect(event.defaultPrevented).toBe(false);
  });
});
