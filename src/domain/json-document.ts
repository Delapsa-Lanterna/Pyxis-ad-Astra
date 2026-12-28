import {
  createEditSessionValue,
  createUndoStackState,
  clearUndoStack,
  setUndoStackLimit,
  pushUndoEntry,
  popUndoEntry,
  pushRedoEntry,
  popRedoEntry,
} from '@/domain/edit-session';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { orderedEntries } from '@/shared/lib/row-data';
import { floatValue, prepareValue } from '@/domain/schema/game-number';
import type { DeepReadonly, JsonValue, RowData } from '@/shared/types';
import type {
  FilePath,
  FileSpan,
  FileText,
  FileValue,
  JsonFileContent,
  JsonFileWrite,
  JsonTarget,
  OutputFormat,
  PreparedFileValue,
  SaveLayout,
  DocumentEdit,
} from '@/shared/types';

type FileScalar = Exclude<FileValue, { kind: 'object' | 'array' }>;
function textValue(value: FileText): string {
  if (typeof value === 'string') return value;
  let text = '';
  for (let index = 0; index < value.length; index += 8192) text += String.fromCharCode(...value.slice(index, index + 8192));
  return text;
}
export function projectJsonValue(value: FileValue): JsonValue {
  return projectValue(value);
}
function projectValue(input: FileValue | DocumentNode): JsonValue {
  const value = 'content' in input ? input.content : input;
  switch (value.kind) {
    case 'null':
      return null;
    case 'bool':
      return value.value;
    case 'integer':
      return Number(value.value);
    case 'float':
      return floatValue(value.value);
    case 'text':
      return textValue(value.value);
    case 'array':
      return value.value.map(projectValue);
    case 'object': {
      const result: RowData = Object.create(null);
      for (const [key, child] of value.value) {
        result[textValue(key)] = projectValue(child);
      }
      return result;
    }
  }
}
type NodeContent = FileScalar | { kind: 'array'; value: DocumentNode[] } | { kind: 'object'; value: [FileText, DocumentNode][] };
export interface DocumentNode {
  /** Only the root holds a pending replacement. It never contributes file fields. */
  readonly replacement?: RowData;
  readonly id: number;
  readonly source: FilePath | null;
  readonly output: OutputFormat;
  readonly content: NodeContent;
}
interface HistoryEntry {
  before: DocumentNode;
  after: DocumentNode;
}
export interface DocumentSaveCapture {
  readonly root: DocumentNode;
  readonly request: JsonFileWrite;
  readonly edits: DocumentEdit[];
}
export interface JsonDocumentOptions {
  value?: FileValue;
  filePath?: FilePath;
  historyLimit?: number;
  companions?: Record<string, JsonFileContent>;
}

function replaceValue(root: FileValue, path: FilePath, value: FileValue): FileValue {
  const [first, ...rest] = path;
  if (first === undefined) return value;
  if (root.kind === 'object')
    return {
      kind: 'object',
      value: root.value.map(([key, child]) => [key, sameText(key, first) ? replaceValue(child, rest, value) : child]),
    };
  if (root.kind === 'array')
    return { kind: 'array', value: root.value.map((child, index) => (index === Number(first) ? replaceValue(child, rest, value) : child)) };
  throw new Error('Document file path traverses a scalar');
}

const sameText = (left: DeepReadonly<FileText>, right: DeepReadonly<FileText>) => stableDeepEqual(left, right);
function originalSpan(file: DeepReadonly<JsonFileContent>, path: DeepReadonly<FilePath>) {
  let id = file.original.root;
  for (const part of path) {
    const kind = file.original.nodes[id]!.kind;
    const next =
      kind.kind === 'object'
        ? kind.value.find((field) => sameText(field.key, part))?.value
        : kind.kind === 'array'
          ? kind.value.elements[Number(part)]
          : undefined;
    if (next === undefined) return null;
    id = next;
  }
  return file.original.nodes[id]!.span;
}

/** Convert many parser spans to raw UTF-16 offsets in one pass. The optional prefix belongs to the plain text editor. */
export function jsonSourcePositions(file: DeepReadonly<JsonFileContent>, prefix = 0) {
  const bytes = new TextEncoder().encode(file.source);
  const units = bytes.length === file.source.length ? null : new Uint32Array(bytes.length + 1);
  if (units) {
    let count = 0;
    for (let i = 0; i < bytes.length; i++) {
      units[i] = count;
      const byte = bytes[i]!;
      if ((byte & 0xc0) !== 0x80) count += byte >= 0xf0 ? 2 : 1;
    }
    units[bytes.length] = count;
  }
  const offset = (at: number) => prefix + (units ? units[at]! : at);
  const range = ({ start, end }: FileSpan) => ({ start: offset(start), end: offset(end) });
  return {
    range,
    field(path: DeepReadonly<FilePath>) {
      const span = originalSpan(file, path);
      return span ? range(span) : undefined;
    },
  };
}

/** Source spans count UTF-8 bytes. Editor line and column positions start at one and count UTF-16 units. */
export function jsonSourceField(file: DeepReadonly<JsonFileContent>, path: DeepReadonly<FilePath>) {
  const span = originalSpan(file, path);
  if (!span) return null;
  const bytes = new TextEncoder().encode(file.source);
  const decoder = new TextDecoder();
  const lines = decoder.decode(bytes.subarray(0, span.start)).split(/\r\n|\r|\n/);
  return { line: lines.length, column: lines.at(-1)!.length + 1, raw: decoder.decode(bytes.subarray(span.start, span.end)) };
}

/** A projected array can grow or shrink without changing any surviving item.
 * Keep its source nodes, including scalars that round to the same JavaScript number.
 * Explicit splices and moves already carry identities for equal entries. */
function retainedItems(nodes: DocumentNode[], before: JsonValue[], after: JsonValue[]): (DocumentNode | undefined)[] {
  if (before.length === after.length) return nodes;
  const shrinking = before.length > after.length;
  const retained = new Array<DocumentNode | undefined>(after.length);
  let i = 0,
    j = 0;
  while (i < before.length && j < after.length) {
    if (stableDeepEqual(before[i], after[j])) retained[j++] = nodes[i++];
    else if (shrinking) i++;
    else j++;
  }
  return (shrinking ? j === after.length : i === before.length) ? retained : nodes;
}

function fieldsByKey(node?: DocumentNode): Map<string, DocumentNode> | undefined {
  // Encoded keys retain the distinction between text and UTF-16 unit arrays.
  return node?.content.kind === 'object' ? new Map(node.content.value.map(([key, child]) => [JSON.stringify(key), child])) : undefined;
}
function children(node: DocumentNode): DocumentNode[] {
  return node.content.kind === 'object'
    ? node.content.value.map(([, value]) => value)
    : node.content.kind === 'array'
      ? node.content.value
      : [];
}
function content(node: DocumentNode): FileValue {
  if (node.content.kind === 'array') return { kind: 'array', value: node.content.value.map(content) };
  if (node.content.kind === 'object') return { kind: 'object', value: node.content.value.map(([key, value]) => [key, content(value)]) };
  return node.content;
}
function target(node: DocumentNode, original: Map<number, DocumentNode>): JsonTarget {
  if (node === original.get(node.id)) return { source: node.source, output: node.output, children: null };
  return {
    source: node.source,
    output: node.output,
    children:
      node.content.kind === 'object'
        ? { kind: 'object', items: node.content.value.map(([key, child]) => [key, target(child, original)]) }
        : node.content.kind === 'array'
          ? { kind: 'array', items: node.content.value.map((child) => target(child, original)) }
          : null,
  };
}
function visit(node: DocumentNode, path: FilePath, change: (node: DocumentNode) => DocumentNode): DocumentNode {
  const [first, ...rest] = path;
  if (first === undefined) return change(node);
  if (node.content.kind === 'object') {
    const index = node.content.value.findIndex(([key]) => sameText(key, first));
    if (index < 0) throw new Error('Document field is absent');
    const fields = [...node.content.value],
      [key, child] = fields[index]!;
    const next = visit(child, rest, change);
    if (next === child) return node;
    fields[index] = [key, next];
    return { ...node, content: { kind: 'object', value: fields } };
  }
  if (node.content.kind === 'array') {
    const index = Number(first),
      before = node.content.value[index]!;
    const next = visit(before, rest, change);
    if (next === before) return node;
    const items = [...node.content.value];
    items[index] = next;
    return { ...node, content: { kind: 'array', value: items } };
  }
  throw new Error('Document path traverses a scalar');
}
function indexNodes(root: DocumentNode): Map<number, DocumentNode> {
  const result = new Map<number, DocumentNode>(),
    pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    result.set(node.id, node);
    for (const child of children(node)) pending.push(child);
  }
  return result;
}
// Carry independent changes in an accepted file into every dirty version of the object.
// Local membership and explicit ordering changes still belong to that version.
function rebaseFields(node: DocumentNode, submitted?: DocumentNode, saved?: DocumentNode): DocumentNode {
  if (node.content.kind !== 'object' || submitted?.content.kind !== 'object' || saved?.content.kind !== 'object') return node;
  const before = submitted.content.value,
    incoming = saved.content.value;
  if (before.length === incoming.length && before.every(([key], i) => sameText(key, incoming[i]![0]))) return node;
  const original = fieldsByKey(submitted)!;
  const present = fieldsByKey(saved)!;
  const local = node.content.value.filter(([key, child]) => {
    const id = JSON.stringify(key);
    return present.has(id) || original.get(id) !== child;
  });
  const current = new Map(local.map((entry) => [JSON.stringify(entry[0]), entry]));
  const next = incoming.filter(([key]) => {
    const id = JSON.stringify(key);
    return !original.has(id) || current.has(id);
  });
  const shared = [...original.keys()].filter((key) => current.has(key) && present.has(key));
  const order = [...current.keys()].filter((key) => original.has(key) && present.has(key));
  const fields = stableDeepEqual(shared, order)
    ? [
        ...next.map((entry) => current.get(JSON.stringify(entry[0])) ?? entry),
        ...local.filter(([key]) => !present.has(JSON.stringify(key))),
      ]
    : [...local, ...next.filter(([key]) => !current.has(JSON.stringify(key)))];
  return { ...node, content: { kind: 'object', value: fields } };
}

function replaceChildren(node: DocumentNode, change: (node: DocumentNode) => DocumentNode): DocumentNode {
  const data = node.content;
  return data.kind === 'array'
    ? { ...node, content: { kind: 'array', value: data.value.map(change) } }
    : data.kind === 'object'
      ? { ...node, content: { kind: 'object', value: data.value.map(([key, child]) => [key, change(child)]) } }
      : node;
}

function documentEdits(
  before: DocumentNode,
  after: DocumentNode,
  originals: Map<number, DocumentNode>,
  path: FilePath = [],
): DocumentEdit[] {
  if (before === after) return [];
  const prepared = (node: DocumentNode) => ({ value: content(node), target: target(node, originals) });
  if (
    before.id !== after.id ||
    before.content.kind !== after.content.kind ||
    (after.content.kind !== 'array' && after.content.kind !== 'object')
  )
    return [{ kind: 'replace', path, value: prepared(after) }];
  const object = after.content.kind === 'object';
  const old =
    before.content.kind === 'object'
      ? before.content.value.map(([key, node]) => ({ key, node }))
      : before.content.kind === 'array'
        ? before.content.value.map((node, index) => ({ key: String(index), node }))
        : [];
  const next =
    after.content.kind === 'object'
      ? after.content.value.map(([key, node]) => ({ key, node }))
      : after.content.value.map((node, index) => ({ key: String(index), node }));
  const previous = new Map(old.map((entry, index) => [entry.node.id, { ...entry, index }]));
  const wanted = new Set(next.map((entry) => entry.node.id));
  const edits: DocumentEdit[] = [];
  for (const entry of next) {
    const origin = previous.get(entry.node.id);
    if (origin && object && !sameText(origin.key, entry.key))
      edits.push({ kind: 'objectSplice', path, index: origin.index, delete: 1, insert: [[entry.key, prepared(entry.node)]] });
    else if (origin) for (const edit of documentEdits(origin.node, entry.node, originals, [...path, origin.key])) edits.push(edit);
  }
  const current = [...old];
  for (let index = current.length - 1; index >= 0; index--) {
    if (!wanted.has(current[index]!.node.id)) {
      edits.push(
        object ? { kind: 'objectSplice', path, index, delete: 1, insert: [] } : { kind: 'arraySplice', path, index, delete: 1, insert: [] },
      );
      current.splice(index, 1);
    }
  }
  next.forEach((entry, index) => {
    if (!previous.has(entry.node.id)) {
      edits.push(
        object
          ? { kind: 'objectSplice', path, index, delete: 0, insert: [[entry.key, prepared(entry.node)]] }
          : { kind: 'arraySplice', path, index, delete: 0, insert: [prepared(entry.node)] },
      );
      current.splice(index, 0, entry);
    }
  });
  const positions = new Map(current.map((entry, index) => [entry.node.id, index]));
  const order = next.map((entry) => positions.get(entry.node.id)!);
  if (order.some((index, position) => index !== position)) edits.push({ kind: 'reorder', path, order });
  return edits;
}

/** Exact file content and persistent edit nodes share one document lifetime. */
export function createJsonDocument(initial: JsonFileContent | null, options: JsonDocumentOptions = {}) {
  let sequence = 0,
    source = initial;
  const filePath = options.filePath ?? [];
  let companions = options.companions ?? {};
  const bytes = new WeakMap<JsonFileContent, Uint8Array>();
  function withSources(projection: FileValue, main: JsonFileContent) {
    let value = replaceValue(projection, filePath, main.content);
    for (const [key, companion] of Object.entries(companions)) value = replaceValue(value, [key], companion.content);
    return value;
  }
  const decoder = new TextDecoder();
  function build(value: FileValue, path: FilePath | null, previous?: DocumentNode, output: OutputFormat = 'value'): DocumentNode {
    const id = previous?.id ?? ++sequence;
    const previousFields = fieldsByKey(previous);
    const data: NodeContent =
      value.kind === 'object'
        ? {
            kind: 'object',
            value: value.value.map(([key, item]) => [key, build(item, path && [...path, key], previousFields?.get(JSON.stringify(key)))]),
          }
        : value.kind === 'array'
          ? {
              kind: 'array',
              value: value.value.map((item, index) =>
                build(
                  item,
                  path && [...path, String(index)],
                  previous?.content.kind === 'array' ? previous.content.value[index] : undefined,
                ),
              ),
            }
          : value;
    const companionKey = path?.[0];
    const original =
      typeof companionKey === 'string' && Object.hasOwn(companions, companionKey)
        ? path!.slice(1)
        : path && filePath.every((part, index) => path[index] !== undefined && sameText(part, path[index]!))
          ? path.slice(filePath.length)
          : null;
    return { id, source: original, output, content: data };
  }
  const initialValue = initial ? withSources(options.value ?? initial.content, initial) : options.value!;
  const state = createEditSessionValue(build(initialValue, initial ? [] : null), { clone: (value) => value, equals: (a, b) => a === b });
  const history = createUndoStackState<HistoryEntry>(options.historyLimit ?? 100);
  let batching = false;
  let actionStart: DocumentNode | null = null;
  let baselineNodes = indexNodes(state.baseline);
  function normalize(node: DocumentNode): DocumentNode {
    const baseline = baselineNodes.get(node.id);
    if (node === baseline) return node;
    const next = replaceChildren(node, normalize);
    if (baseline && next.replacement === baseline.replacement && stableDeepEqual(next.content, baseline.content)) return baseline;
    return next;
  }
  function commit(next: DocumentNode) {
    if (next === state.draft) return;
    if (!batching) next = normalize(next);
    if (next === state.draft) return;
    const before = state.draft;
    state.setDraft(next);
    if (!batching && !actionStart) pushUndoEntry(history, { before, after: next });
  }
  function endAction() {
    const before = actionStart;
    actionStart = null;
    if (!before || before === state.draft) return;
    if (stableDeepEqual(before, state.draft)) state.setDraft(before);
    else pushUndoEntry(history, { before, after: state.draft });
  }
  function change(path: FilePath, apply: (node: DocumentNode) => DocumentNode) {
    commit(visit(state.draft, path, (node) => normalize(apply(node))));
  }
  function requireNode(path: FilePath): DocumentNode {
    const node = findNode(path);
    if (!node) throw new Error('Document path is absent');
    return node;
  }
  function findNode(path: FilePath): DocumentNode | undefined {
    let node: DocumentNode | undefined = state.draft;
    for (const part of path) {
      if (node?.content.kind === 'object') node = node.content.value.find(([key]) => sameText(key, part))?.[1];
      else if (node?.content.kind === 'array') node = node.content.value[Number(part)];
      else return undefined;
    }
    return node;
  }
  function buildPrepared(prepared: PreparedFileValue, previous?: DocumentNode): DocumentNode {
    const { value, target: format } = prepared;
    const previousFields = fieldsByKey(previous);
    const childFormat = (key: FileText): JsonTarget => ({
      source: format.source ? [...format.source, key] : null,
      output: 'value',
      children: null,
    });
    const data: NodeContent =
      value.kind === 'object'
        ? {
            kind: 'object',
            value: value.value.map(([key, value], index) => {
              const target = format.children?.kind === 'object' ? format.children.items[index]![1] : childFormat(key);
              const old = previousFields?.get(JSON.stringify(key));
              return [key, buildPrepared({ value, target }, old)];
            }),
          }
        : value.kind === 'array'
          ? {
              kind: 'array',
              value: value.value.map((value, index) => {
                const target = format.children?.kind === 'array' ? format.children.items[index]! : childFormat(String(index));
                const old = previous?.content.kind === 'array' ? previous.content.value[index] : undefined;
                return buildPrepared({ value, target }, old);
              }),
            }
          : value;
    return {
      id: previous?.id ?? ++sequence,
      source: format.source,
      output: format.output,
      content: data,
      ...(previous?.replacement ? { replacement: previous.replacement } : {}),
    };
  }
  function merge(
    node: DocumentNode,
    value: JsonValue,
    path: string[],
    prepare: (value: JsonValue, path: string[]) => PreparedFileValue,
  ): DocumentNode {
    const projected = projectValue(node);
    if (stableDeepEqual(projected, value)) return node;
    if (node.content.kind === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const prior = new Map(node.content.value.map(([key, child]) => [textValue(key), { key, child }]));
      return {
        ...node,
        content: {
          kind: 'object',
          value: orderedEntries(value, [...prior.keys()]).map(([key, item]) => {
            const old = prior.get(key),
              targetPath = [...path, key];
            return [old?.key ?? key, old ? merge(old.child, item, targetPath, prepare) : buildPrepared(prepare(item, targetPath))];
          }),
        },
      };
    }
    if (node.content.kind === 'array' && Array.isArray(value)) {
      const prior = retainedItems(node.content.value, projected as JsonValue[], value);
      return {
        ...node,
        content: {
          kind: 'array',
          value: value.map((item, index) => {
            const targetPath = [...path, String(index)];
            return prior[index] ? merge(prior[index], item, targetPath, prepare) : buildPrepared(prepare(item, targetPath));
          }),
        },
      };
    }
    return buildPrepared(prepare(value, path), node);
  }
  function raw(path: FilePath, displayed?: number): string | null {
    const node = findNode(path);
    const key = path[0];
    const file = typeof key === 'string' && Object.hasOwn(companions, key) ? companions[key] : source;
    // A canvas gesture can update the displayed number before its document commit.
    if (!node?.source || !file || baselineNodes.get(node.id) !== node) return null;
    if (displayed !== undefined && projectValue(node) !== displayed) return null;
    const span = originalSpan(file, node.source)!;
    const sourceBytes = bytes.get(file) ?? new TextEncoder().encode(file.source);
    bytes.set(file, sourceBytes);
    return decoder.decode(sourceBytes.subarray(span.start, span.end));
  }
  return {
    state,
    history,
    // Keep the live draft visible while grouping a field, command or gesture into one exact history entry.
    beginAction() {
      actionStart ??= state.draft;
    },
    endAction,
    resetDraft() {
      actionStart = null;
      state.resetDraft();
      clearUndoStack(history);
    },
    setHistoryLimit(limit: number) {
      setUndoStackLimit(history, limit);
    },
    get root() {
      return state.draft;
    },
    get dirty() {
      return state.dirty;
    },
    get projection() {
      return projectValue(state.draft);
    },
    node: requireNode,
    find: findNode,
    prepared(path: FilePath): PreparedFileValue {
      const node = requireNode(path);
      return { value: content(node), target: target(node, baselineNodes) };
    },
    raw,
    update(
      value: JsonValue,
      prepare: (value: JsonValue, path: string[]) => PreparedFileValue,
      intent: RowData | null = state.draft.replacement ?? null,
    ) {
      const replacement = intent ?? undefined;
      const next = merge(state.draft, value, [], prepare);
      commit(next.replacement === replacement ? next : { ...next, replacement });
    },
    apply(edit: DocumentEdit) {
      switch (edit.kind) {
        case 'replace':
          this.replace(edit.path, edit.value);
          break;
        case 'arraySplice':
          this.spliceArray(edit.path, edit.index, edit.delete, edit.insert);
          break;
        case 'objectSplice':
          this.spliceObject(edit.path, edit.index, edit.delete, edit.insert);
          break;
        case 'reorder':
          this.reorder(edit.path, edit.order);
          break;
      }
    },
    applyAll(edits: DocumentEdit[]) {
      const before = state.draft;
      batching = true;
      try {
        for (const edit of edits) this.apply(edit);
      } catch (error) {
        state.setDraft(before);
        throw error;
      } finally {
        batching = false;
      }
      state.setDraft(normalize(state.draft));
      if (!actionStart && before !== state.draft) pushUndoEntry(history, { before, after: state.draft });
    },
    replace(path: FilePath, prepared: PreparedFileValue) {
      change(path, (node) => buildPrepared(prepared, node));
    },
    spliceArray(path: FilePath, index: number, remove: number, insert: PreparedFileValue[]) {
      change(path, (node) => {
        if (node.content.kind !== 'array') throw new Error('Array editing requires an array');
        const items = [...node.content.value];
        const tail = items.splice(index);
        tail.splice(0, remove);
        const updated = items.concat(
          insert.map((item) => buildPrepared(item)),
          tail,
        );
        return { ...node, content: { kind: 'array', value: updated } };
      });
    },
    spliceObject(path: FilePath, index: number, remove: number, insert: [FileText, PreparedFileValue][]) {
      change(path, (node) => {
        if (node.content.kind !== 'object') throw new Error('Object editing requires an object');
        const fields = [...node.content.value];
        const previous = remove === 1 && insert.length === 1 ? node.content.value[index]?.[1] : undefined;
        const tail = fields.splice(index);
        tail.splice(0, remove);
        const updated = fields.concat(
          insert.map(([key, item]): [FileText, DocumentNode] => [key, buildPrepared(item, previous)]),
          tail,
        );
        return { ...node, content: { kind: 'object', value: updated } };
      });
    },
    reorder(path: FilePath, order: number[]) {
      change(path, (node) => {
        if (node.content.kind === 'array') {
          const items = node.content.value;
          return { ...node, content: { kind: 'array', value: order.map((i) => items[i]!) } };
        }
        if (node.content.kind === 'object') {
          const fields = node.content.value;
          return { ...node, content: { kind: 'object', value: order.map((i) => fields[i]!) } };
        }
        throw new Error('Reordering requires a collection');
      });
    },
    undo() {
      endAction();
      const edit = popUndoEntry(history);
      if (edit) {
        state.setDraft(edit.before);
        pushRedoEntry(history, edit);
      }
    },
    redo() {
      endAction();
      const edit = popRedoEntry(history);
      if (edit) {
        state.setDraft(edit.after);
        pushUndoEntry(history, edit, { clearRedo: false });
      }
    },
    capture(layout: SaveLayout): DocumentSaveCapture {
      let baseline = state.baseline,
        draft = state.draft;
      if (filePath.length) {
        visit(state.baseline, filePath, (node) => {
          baseline = node;
          return node;
        });
        visit(state.draft, filePath, (node) => {
          draft = node;
          return node;
        });
      }
      const request = { content: content(draft), target: target(draft, baselineNodes), layout };
      return {
        root: state.draft,
        request,
        edits: state.draft.replacement
          ? [{ kind: 'replace', path: [], value: { value: request.content, target: request.target } }]
          : documentEdits(baseline, draft, baselineNodes),
      };
    },
    accept(
      capture: Pick<DocumentSaveCapture, 'root'>,
      actual: JsonFileContent,
      projection?: FileValue,
      files: Record<string, JsonFileContent> = {},
      materialize?: (value: RowData) => RowData,
    ) {
      companions = files;
      const accepted = withSources(projection ?? content(capture.root), actual);
      const saved = build(accepted, [], capture.root),
        savedNodes = indexNodes(saved),
        captured = indexNodes(capture.root);
      // History shares immutable nodes; rebase each version once across all entries.
      const rebased = new Map<DocumentNode, DocumentNode>();
      function rebase(node: DocumentNode): DocumentNode {
        const existing = rebased.get(node);
        if (existing) return existing;
        const baseline = savedNodes.get(node.id);
        if (baseline && node === captured.get(node.id)) return baseline;
        let current = rebaseFields(node, captured.get(node.id), baseline);
        if (capture.root.replacement && node.id === capture.root.id) {
          // A saved replacement no longer inherits. Earlier sparse history must keep its displayed values.
          if (!node.replacement && materialize)
            current = visit(node, filePath, (file) => merge(file, materialize(projectValue(file) as RowData), [], prepareValue));
          if (current.replacement) current = { ...current, replacement: undefined };
        }
        const rebound = replaceChildren(current, rebase);
        const result =
          baseline && rebound.replacement === baseline.replacement && stableDeepEqual(rebound.content, baseline.content)
            ? baseline
            : { ...rebound, source: baseline?.source ?? null };
        rebased.set(node, result);
        return result;
      }
      const draft = rebase(state.draft);
      if (actionStart) actionStart = rebase(actionStart);
      for (const edit of [...history.undoStack, ...history.redoStack]) {
        edit.before = rebase(edit.before);
        edit.after = rebase(edit.after);
      }
      source = actual;
      baselineNodes = savedNodes;
      state.commitSaved(saved, draft);
    },
    reload(actual: JsonFileContent, projection?: FileValue, files: Record<string, JsonFileContent> = {}) {
      companions = files;
      source = actual;
      actionStart = null;
      state.loadBaseline(build(withSources(projection ?? actual.content, actual), []));
      baselineNodes = indexNodes(state.baseline);
      clearUndoStack(history);
    },
  };
}
export type JsonDocument = ReturnType<typeof createJsonDocument>;
