import { jsonSourcePositions, projectJsonValue } from '@/domain/json-document';
import { referenceKind } from '@/domain/schema/entity-uses';
import { isRowData } from '@/shared/lib/row-data';
import type { FieldSchema } from '@/domain/schema/schema.types';
import type { JsonFileContent, FileSpan, FileText, JsonValue, RowData } from '@/shared/types';
import type { GameCheck } from './use-game-problems';
import { precedingIndex } from './code-field-position';
import { childSchema, codeSchema } from './code-field-schema';

export interface JsonPoint {
  gap?: { index: number; before: string; after: string };
  role: 'key' | 'value' | 'object' | 'array';
  range: FileSpan;
  path: string;
  field?: FieldSchema;
  value: JsonValue;
  parent?: FieldSchema;
  container?: JsonValue;
}

function keyText(key: FileText) {
  return typeof key === 'string' ? key : (projectJsonValue({ kind: 'text', value: key }) as string);
}
function address(base: string, key: string) {
  return base ? base + '[' + JSON.stringify(key) + ']' : key;
}
// Native spans are byte offsets. Keep the parser's tree and descend only along the cursor path.
export function codeJsonFields(file: JsonFileContent, text: string, relative: string) {
  const data = projectJsonValue(file.content) as RowData;
  const schema = codeSchema(relative, data);
  const positions = jsonSourcePositions(file, text.length - file.source.length);
  const { nodes, root } = file.original;
  const span = (id: number) => positions.range(nodes[id]!.span);
  const start = (id: number) => span(id).start;
  function locate(offset: number) {
    function descend(
      id: number,
      path: string,
      value: JsonValue,
      field?: FieldSchema,
      parent?: FieldSchema,
      container?: JsonValue,
    ): JsonPoint | undefined {
      const range = span(id);
      if (offset < range.start || offset > range.end) return;
      const block = nodes[id]!.kind;
      if (block.kind === 'scalar') return { role: 'value', field, range, path, value, parent, container };
      if (offset === range.end) return;
      let gap: JsonPoint['gap'];
      function insertion(index: number, left?: number, right?: number) {
        const at = offset;
        if (at <= range.start || at < (left ?? 0)) return;
        const before = text.slice(left ?? range.start + 1, at);
        if (/#[^\n\r]*$/.test(before)) return;
        const separated = (part: string) => /[,;]/.test(part.replace(/#[^\n\r]*/g, ''));
        return {
          index,
          before: left !== undefined && !separated(before) ? ', ' : '',
          after: right !== undefined && !separated(text.slice(at, right)) ? ', ' : '',
        };
      }
      if (block.kind === 'object' && isRowData(value)) {
        const entries = block.value;
        const index = precedingIndex(entries.length, offset, (i) => positions.range(entries[i]!.key_span).start);
        const member = entries[index];
        if (member) {
          const key = keyText(member.key);
          const keyRange = positions.range(member.key_span);
          const child = value[key]!;
          const next = childSchema(field, key, child, false);
          const name = address(path, key);
          if (offset <= keyRange.end)
            return {
              role: 'key',
              field: field?.keySchema ?? next,
              range: keyRange,
              path: name,
              value: key,
              parent: field,
              container: value,
            };
          if (offset >= start(member.value)) {
            const result = descend(member.value, name, child, next, field, value);
            if (result) return result;
          }
        }
        const right = entries[index + 1];
        gap = insertion(index + 1, member ? span(member.value).end : undefined, right ? positions.range(right.key_span).start : undefined);
      } else if (block.kind === 'array' && Array.isArray(value)) {
        const elements = block.value.elements;
        const index = precedingIndex(elements.length, offset, (i) => start(elements[i]!));
        if (index >= 0) {
          const child = value[index]!;
          const result = descend(
            elements[index]!,
            path + '[' + index + ']',
            child,
            childSchema(field, String(index), child, true),
            field,
            value,
          );
          if (result) return result;
        }
        gap = insertion(
          index + 1,
          index >= 0 ? span(elements[index]!).end : undefined,
          index + 1 < elements.length ? start(elements[index + 1]!) : undefined,
        );
      }
      return { role: block.kind, field, range, path, value, parent, container, gap };
    }
    return descend(root, '', data, schema?.root);
  }
  function references() {
    const games: GameCheck[] = [],
      slots: JsonPoint[] = [];
    function collect(point: JsonPoint) {
      const { field, range, value } = point;
      if (!field || typeof value !== 'string' || !value.trim()) return;
      if (field.source?.startsWith('hull:')) slots.push(point);
      const target = field.type === 'path-image' ? 'texture' : referenceKind(field.source);
      if (target) games.push({ target, value: value.trim(), range });
    }
    function walk(id: number, path: string, value: JsonValue, field?: FieldSchema) {
      if (!field) return;
      const block = nodes[id]!.kind;
      if (block.kind === 'object' && isRowData(value)) {
        for (const member of block.value) {
          const key = keyText(member.key),
            name = address(path, key);
          if (field.keySchema)
            collect({ role: 'key', range: positions.range(member.key_span), value: key, path: name, field: field.keySchema });
          const child = value[key]!;
          walk(member.value, name, child, childSchema(field, key, child, false));
        }
      } else if (block.kind === 'array' && Array.isArray(value)) {
        block.value.elements.forEach((node, index) =>
          walk(node, path + '[' + index + ']', value[index]!, childSchema(field, String(index), value[index], true)),
        );
      } else if (block.kind === 'scalar') collect({ role: 'value', value, path, field, range: span(id) });
    }
    walk(root, '', data, schema?.root);
    return { games, slots };
  }
  return { kind: 'json' as const, data, schema, locate, references, positions };
}
export type JsonFields = ReturnType<typeof codeJsonFields>;
