import { csvListValues, isCsvListControl, csvFieldSchema } from '@/domain/schema/csv-value-validation';
import type { CompletionEdit } from './code-game-completion';
import { inspectCodeDocument } from '@/services/code-editor.service';
import { renderGameCsvCell } from '@/shared/lib/starsector';
import { displayOffset, sourceOffset } from '@/shared/runtime/text-content';
import { textStream } from '@/shared/runtime/text-syntax';
import { schemaInitialValue } from '@/domain/schema/schema-values';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import type { FieldSchema } from '@/domain/schema/schema.types';
import { childSchema } from './code-field-schema';
import { codeJsonFields, type JsonFields, type JsonPoint } from './code-json-fields';
import type { CsvPoint } from './code-csv-fields';
import type { FieldDocument } from './use-code-language';

export interface FieldTarget {
  from: number;
  to: number;
  prefix: string;
  field?: FieldSchema;
  fields?: FieldSchema[];
  omit?: Set<string>;
  recovered?: JsonFields;
  encode: (value: string, definition?: FieldSchema) => CompletionEdit;
}

function encodeJson(value: string, quote: string) {
  const token = JSON.stringify(value);
  if (quote !== "'") return token;
  return "'" + token.slice(1, -1).replaceAll("'", "\\'") + "'";
}
function jsonPrefix(raw: string) {
  return raw
    .replace(/^["']/, '')
    .replace(/\\(?:u([\da-fA-F]{4})|(.))/g, (_, hex, escape) => (hex ? String.fromCharCode(parseInt(hex, 16)) : escape));
}
function csvTarget(doc: FieldDocument, point: CsvPoint, position: number): FieldTarget | undefined {
  const { content, fields } = doc;
  if (fields?.kind !== 'csv' || !point.table || point.shadowed) return;
  const from = displayOffset(content, point.range.start),
    to = displayOffset(content, point.range.end);
  const raw = content.text.sliceString(from, to);
  const header = point.role === 'header';
  const quoted = !header && raw.startsWith('"');
  const cursorValue =
    position === to
      ? point.value
      : raw
          .slice(0, position - from)
          .replace(/^"/, '')
          .replaceAll('""', '"');
  const list = !header && point.field && isCsvListControl(point.field.control);
  let left = '',
    right = '',
    prefix = cursorValue;
  let omit = header ? new Set(fields.header.filter((_, i) => i !== point.column)) : undefined;
  if (list) {
    const value = point.value;
    const start = cursorValue.lastIndexOf(',') + 1;
    const end = value.indexOf(',', cursorValue.length);
    const member = value.slice(start, end < 0 ? value.length : end);
    left = value.slice(0, start) + member.slice(0, member.length - member.trimStart().length);
    right = (member.trim() ? member.slice(member.trimEnd().length) : '') + (end < 0 ? '' : value.slice(end));
    prefix = cursorValue.slice(start).trim();
    omit = new Set(csvListValues(left + right));
  }
  return {
    from,
    to,
    field: header ? undefined : point.field,
    fields: header ? getCsvColumnSchemas(point.table).map(csvFieldSchema) : undefined,
    omit,
    prefix,
    encode(value) {
      const insert = header ? value : renderGameCsvCell(left + value + right, point.column === 0, false, quoted);
      const tail = right.replaceAll('"', '""').length;
      return {
        insert,
        anchor: insert.length - tail - Number(!header && insert.startsWith('"') && insert.endsWith('"') && insert.length > 1),
      };
    },
  };
}

interface Location {
  fields: JsonFields;
  point: JsonPoint;
  from: number;
  to: number;
  append: boolean;
}

// Only the parser copy receives the unfinished token. Its offsets never leave this query.
async function recover(doc: FieldDocument, position: number): Promise<Location | undefined> {
  const { content, text, relative } = doc;
  const line = content.text.lineAt(position),
    local = position - line.from;
  const node = textStream('json').parser.parse(line.text).resolveInner(local, -1);
  if (node.name === 'comment') return;
  const token = ['string', 'propertyName', 'bool', 'number'].includes(node.name);
  const from = token ? line.from + node.from : position;
  let to = token ? line.from + node.to : position;
  const quote = content.text.sliceString(from, from + 1);
  if (token && /['"]/.test(quote) && content.text.sliceString(to - 1, to) !== quote) {
    // An unfinished quote can absorb a following comma or closing brace in the lexical view.
    const rest = content.text.sliceString(position, to);
    const separator = rest.search(/[,\]}]/);
    if (separator >= 0) to = position + separator;
  }
  const start = sourceOffset(content, from),
    end = sourceOffset(content, to);
  const before = text.slice(0, start),
    after = text.slice(end);
  const last = before.trimEnd().at(-1);
  const hasValue = /^\s*[:=]/.test(after);
  const key = !hasValue && last !== ':' && last !== '=' && last !== '[';
  for (const append of key ? [true, false] : [false]) {
    const value = '"__field_' + start + '"' + (append ? ':null' : '');
    const source = before + value + after;
    const parsed = await inspectCodeDocument('json', source);
    if (parsed.kind !== 'json') continue;
    const fields = codeJsonFields(parsed.file, source, relative);
    const point = fields.locate(start + 1);
    if (point && (point.role === 'key' || point.role === 'value')) return { fields, point, from, to, append };
  }
  return undefined;
}

function jsonTarget(doc: FieldDocument, location: Location, position: number): FieldTarget | undefined {
  const { fields, point, from, to, append } = location;
  const block = point.role === 'object' || point.role === 'array';
  if (block && !point.gap) return;
  const key = point.role === 'key' || point.role === 'object';
  const parent = block ? point.field : point.parent;
  const names = key && !parent?.keySchema;
  const field = key ? parent?.keySchema : block ? childSchema(parent, String(point.gap!.index), null, true) : point.field;
  const options = names ? parent?.nested?.filter((item) => fields.schema!.visible(item)) : undefined;
  if (!field && !options?.length) return;
  const content = doc.content.text;
  const quote = content.sliceString(from, from + 1);
  const complete = fields === doc.fields;
  const prefix = complete && position === to && !block ? String(point.value) : jsonPrefix(content.sliceString(from, position));
  const omitted = new Set(key ? Object.keys((block ? point.value : point.container) as object) : []);
  if (point.role === 'key') omitted.delete(String(point.value));
  const before = point.gap?.before ?? '',
    after = point.gap?.after ?? '';
  return {
    field,
    fields: options,
    omit: omitted,
    prefix,
    from,
    to,
    recovered: complete ? undefined : fields,
    encode(value, definition) {
      const literal = !key && field?.type === 'boolean' ? value : encodeJson(value, quote);
      const start = before + literal;
      if (key && (append || block)) {
        const child = definition ?? parent?.valueSchema;
        const initial = JSON.stringify(child ? schemaInitialValue(child) : '');
        const name = start + ': ';
        const inside = initial.startsWith('"') || initial === '[]' || initial === '{}';
        return {
          insert: name + initial + after,
          anchor: name.length + Number(inside),
          head: name.length + initial.length - Number(inside),
        };
      }
      return { insert: start + after, anchor: start.length - Number(!key && literal !== value) };
    },
  };
}

export async function fieldTarget(doc: FieldDocument, position: number): Promise<FieldTarget | undefined> {
  const { fields, content } = doc;
  const offset = sourceOffset(content, position);
  if (fields?.kind === 'csv') {
    const point = fields.locate(offset);
    return point ? csvTarget(doc, point, position) : undefined;
  }
  if (!fields) {
    if (doc.format !== 'json') return;
    const temp = await recover(doc, position);
    return temp ? jsonTarget(doc, temp, position) : undefined;
  }
  const point = fields.locate(offset);
  if (!point || !fields.schema) return;
  const from = point.gap ? position : displayOffset(content, point.range.start);
  const to = point.gap ? position : displayOffset(content, point.range.end);
  return jsonTarget(doc, { fields, point, from, to, append: false }, position);
}
