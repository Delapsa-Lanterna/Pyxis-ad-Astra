export type ShortcutCommand = 'undo' | 'redo' | 'save' | 'saveMod' | 'locate' | 'find' | 'close';

export interface ShortcutKeyOptions {
  // Text surfaces keep undo/redo working inside editable targets; other surfaces
  // exempt input focus by default.
  undoRedoInEditable?: boolean;
  textTarget?: () => HTMLElement | undefined;
}

export function shortcutCommandFromKeyEvent(event: KeyboardEvent, options: ShortcutKeyOptions = {}): ShortcutCommand | null {
  if (!event.isComposing && event.key === 'Escape') return 'close';
  if (event.altKey || (!event.ctrlKey && !event.metaKey)) return null;
  const key = event.key.toLowerCase();
  // Only a document that owns a composition finalizer can defer its save until the IME commits.
  if (event.isComposing) return key === 's' && !event.shiftKey && event.target === options.textTarget?.() ? 'save' : null;
  if (key === 'p' && !event.shiftKey) return 'locate';
  if (key === 'f' && !event.shiftKey) return 'find';
  if (key === 's') return event.shiftKey ? 'saveMod' : 'save';
  // Only the active text surface owns document history. Auxiliary inputs keep their native undo stacks.
  if (options.textTarget ? event.target !== options.textTarget() : isEditableKeyTarget(event.target) && !options.undoRedoInEditable)
    return null;
  if (key === 'z' && !event.shiftKey) return 'undo';
  if (key === 'y' && !event.shiftKey) return 'redo';
  if (key === 'z' && event.shiftKey) return 'redo';
  return null;
}

export function isEditableKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}
