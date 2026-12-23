export type ShortcutCommand = 'undo' | 'redo' | 'save' | 'saveMod' | 'locate' | 'find' | 'close';

export interface ShortcutKeyOptions {
  // Text surfaces keep undo/redo working inside editable targets; other surfaces
  // exempt input focus by default.
  undoRedoInEditable?: boolean;
}

export function shortcutCommandFromKeyEvent(event: KeyboardEvent, options: ShortcutKeyOptions = {}): ShortcutCommand | null {
  if (event.isComposing) return null;
  if (event.key === 'Escape') return 'close';
  if (event.altKey) return null;
  if (!event.ctrlKey && !event.metaKey) return null;

  const key = event.key.toLowerCase();
  if (key === 'p' && !event.shiftKey) return 'locate';
  if (key === 'f' && !event.shiftKey) return 'find';
  if (key === 's') return event.shiftKey ? 'saveMod' : 'save';
  if (isEditableKeyTarget(event.target) && !options.undoRedoInEditable) return null;
  if (key === 'z' && !event.shiftKey) return 'undo';
  if (key === 'y' && !event.shiftKey) return 'redo';
  if (key === 'z' && event.shiftKey) return 'redo';
  return null;
}

export function isEditableKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}
