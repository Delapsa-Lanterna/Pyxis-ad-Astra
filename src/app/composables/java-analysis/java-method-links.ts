import { Facet, StateField, type EditorState } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { displayOffset, type TextContent } from '@/shared/runtime/text-document';
import type { JavaInspection } from '@/shared/types';

interface Method {
  signature: string;
  offset: number;
  references: number;
}

interface Links {
  rows: DecorationSet;
  open: (offset: number) => void;
}
const source = Facet.define<Links>();

class MethodRow extends WidgetType {
  constructor(
    readonly indent: string,
    readonly methods: Method[],
  ) {
    super();
  }
  override eq(other: MethodRow) {
    return (
      this.indent === other.indent &&
      this.methods.length === other.methods.length &&
      this.methods.every((item, i) => {
        const next = other.methods[i]!;
        return item.offset === next.offset && item.signature === next.signature && item.references === next.references;
      })
    );
  }
  override toDOM(view: EditorView) {
    const row = view.dom.ownerDocument.createElement('div');
    row.className = 'code-method-links';
    row.dataset.indent = this.indent;
    for (const method of this.methods) {
      const button = row.ownerDocument.createElement('button');
      button.type = 'button';
      button.tabIndex = -1;
      button.className = 'ui-button ui-control-button ui-text-muted';
      const label = method.references + ' 处引用';
      const short = method.signature.slice(method.signature.lastIndexOf('.', method.signature.indexOf('(')) + 1);
      button.dataset.label = (this.methods.length > 1 ? short + ' · ' : '') + label;
      button.title = method.signature + ' · ' + label;
      button.setAttribute('aria-label', button.title);
      button.disabled = !view.state.facet(source).length;
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        if (!view.composing && row.isConnected) view.state.facet(source)[0]?.open(method.offset);
      });
      row.append(button);
    }
    return row;
  }
  at(from: number) {
    return Decoration.widget({ widget: this, block: true, side: -1 }).range(from);
  }
}

// Block hints affect layout, so a state field maps them through edits. Only mounted controls need an explicit state update.
const interactivity = EditorView.updateListener.of(({ view, startState, state }) => {
  if (startState.facet(source).length === state.facet(source).length) return;
  for (const button of view.contentDOM.querySelectorAll<HTMLButtonElement>('.code-method-links button'))
    button.disabled = !state.facet(source).length;
});
function initial(state: EditorState) {
  return state.facet(source)[0]?.rows ?? Decoration.none;
}
const rows = StateField.define<DecorationSet>({
  create: initial,
  update(previous, transaction) {
    const next = transaction.state.facet(source)[0],
      before = transaction.startState.facet(source)[0];
    if (next && next !== before) return next.rows;
    return previous.map(transaction.changes);
  },
  provide: (field) => [EditorView.decorations.from(field), interactivity],
});

export function javaMethodLinks(outline: JavaInspection['outline'], content: TextContent | undefined, open: Links['open']) {
  if (!content) return rows;
  const lines = new Map<number, MethodRow>();
  for (const entry of outline) {
    if (entry.kind !== 'MethodDeclaration' || entry.references == null) continue;
    const offset = displayOffset(content, entry.range.start);
    const line = content.text.lineAt(offset);
    let row = lines.get(line.from);
    if (!row) {
      row = new MethodRow(/^[ \t]*/.exec(line.text)![0], []);
      lines.set(line.from, row);
    }
    row.methods.push({ signature: entry.detail || entry.name, offset, references: entry.references });
  }
  const markers = Decoration.set(
    Array.from(lines, ([from, row]) => row.at(from)),
    true,
  );
  return [rows, source.of({ rows: markers, open })];
}
