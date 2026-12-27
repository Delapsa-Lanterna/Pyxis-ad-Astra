import { Decoration, EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { RangeSetBuilder } from '@codemirror/state';
import { stackFrame } from './game-log';

export function gameLogLinks(live: boolean, open: (target: NonNullable<ReturnType<typeof stackFrame>>, current: () => boolean) => void) {
  const link = Decoration.mark({ class: 'code-log-link', attributes: { title: live ? '点击定位源码 · F12' : 'Ctrl+点击定位源码 · F12' } });
  function decorate(view: EditorView) {
    const marks = new RangeSetBuilder<Decoration>();
    const doc = view.state.doc;
    let last = 0;
    for (const { from, to } of view.visibleRanges) {
      for (let i = Math.max(last + 1, doc.lineAt(from).number), end = doc.lineAt(to).number; i <= end; i++) {
        const line = doc.line(i),
          frame = stackFrame(line.text);
        if (frame) marks.add(line.from + frame.from, line.from + frame.to, link);
        last = i;
      }
    }
    return marks.finish();
  }
  const links = ViewPlugin.fromClass(
    class {
      decorations;
      active = true;
      destroy() {
        this.active = false;
      }
      constructor(view: EditorView) {
        this.decorations = decorate(view);
      }
      update(event: ViewUpdate) {
        if (event.docChanged || event.viewportChanged) this.decorations = decorate(event.view);
      }
    },
    { decorations: (value) => value.decorations },
  );
  function navigate(view: EditorView, pos: number, mouse: boolean) {
    const doc = view.state.doc,
      line = doc.lineAt(pos),
      frame = stackFrame(line.text);
    if (!frame || view.composing || (mouse && (pos < line.from + frame.from || pos > line.from + frame.to))) return false;
    const instance = view.plugin(links)!;
    // A live log can grow while a class resolves. Switching or editing a regular file invalidates the pending jump.
    open(frame, () => instance.active && (live || view.state.doc === doc));
    return true;
  }
  function click(event: MouseEvent, view: EditorView) {
    if (
      event.button !== 0 ||
      event.altKey ||
      event.shiftKey ||
      !(event.target instanceof Element && event.target.closest('.code-log-link'))
    )
      return false;
    if (live ? !view.state.selection.main.empty || event.detail > 1 : !(event.ctrlKey || event.metaKey)) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null || !navigate(view, pos, true)) return false;
    event.preventDefault();
    return true;
  }
  return [
    links,
    keymap.of([{ key: 'F12', run: (view) => navigate(view, view.state.selection.main.head, false) }]),
    EditorView.domEventHandlers(live ? { click } : { mousedown: click }),
  ];
}
