import { onMounted, onUnmounted } from 'vue';
import { eventEffectNotPerformed } from 'naive-ui/es/_utils/event';
import { useWindowCloseState } from './use-window-close-state';
import {
  isEditableKeyTarget,
  shortcutCommandFromKeyEvent,
  type ShortcutCommand,
  type ShortcutKeyOptions,
} from '@/shared/lib/keyboard-shortcuts';

export interface WindowShortcutHandlers extends ShortcutKeyOptions {
  priority?: (event: KeyboardEvent) => boolean;
  shortcut?: (event: KeyboardEvent) => boolean;
  commands?: Partial<Record<ShortcutCommand, () => void>>;
  // Plain keys (no Ctrl/Alt/Meta): never fire inside inputs, textareas, selects or
  // contenteditable targets; a hit always prevents the default behavior.
  keys?: Record<string, (event: KeyboardEvent) => void>;
  keyScope?: (event: KeyboardEvent) => boolean;
  cycleRegion?: (reverse: boolean) => void;
}

export function useWindowShortcuts(handlers: WindowShortcutHandlers) {
  const closing = useWindowCloseState();
  const modal = () => document.querySelector('[aria-modal="true"]:not([style*="display: none"])');
  function onKeyDown(event: KeyboardEvent) {
    if (closing?.value) return;
    if (event.defaultPrevented || !eventEffectNotPerformed(event)) return;
    if (!event.isComposing && handlers.priority?.(event)) {
      event.preventDefault();
      return;
    }
    if (handlers.cycleRegion && event.key === 'F6' && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !modal()) {
      event.preventDefault();
      if (!event.repeat) handlers.cycleRegion(event.shiftKey);
      return;
    }
    if (handlers.shortcut && !event.isComposing && !modal() && handlers.shortcut(event)) {
      event.preventDefault();
      return;
    }
    const command = shortcutCommandFromKeyEvent(event, handlers);
    if (command) {
      const commandHandler = handlers.commands?.[command];
      if (!commandHandler) return;
      if (modal()) {
        if (command !== 'close' && command !== 'undo' && command !== 'redo') event.preventDefault();
        return;
      }
      event.preventDefault();
      if (
        event.repeat &&
        ((command === 'close' && handlers.textTarget) || command === 'saveMod' || command === 'locate' || command === 'find')
      )
        return;
      commandHandler();
      return;
    }
    if (event.isComposing || !handlers.keys || event.ctrlKey || event.altKey || event.metaKey) return;
    if (handlers.keyScope && !handlers.keyScope(event)) return;
    if (isEditableKeyTarget(event.target)) return;
    const keyHandler = handlers.keys[event.key.toLowerCase()];
    if (keyHandler && !modal()) {
      event.preventDefault();
      keyHandler(event);
    }
  }

  onMounted(() => window.addEventListener('keydown', onKeyDown, Boolean(handlers.priority)));
  onUnmounted(() => window.removeEventListener('keydown', onKeyDown, Boolean(handlers.priority)));
}
