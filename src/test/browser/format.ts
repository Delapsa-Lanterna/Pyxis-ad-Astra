import type { CsvRow, CsvRowRecord } from '@/shared/types';
import { cell } from '@/shared/lib/starsector';

interface RowLayout {
  start: number;
  values: string[];
  raw: string[];
  ending: string;
  isComment: boolean;
}

// The game splits the header separately. Doubled quotes in a record denote one literal quote even outside quoted text.
export function readGameCsv(text: string, previous?: readonly CsvRowRecord[]) {
  const end = text.indexOf('\n');
  const first = end < 0 ? text : text.slice(0, end);
  const fields = first
    .replace(/^\uFEFF/, '')
    .replaceAll('\r', '')
    .split(',');
  if (fields.length > 1) while (fields.at(-1) === '') fields.pop();
  const header = fields.map((field) => {
    let a = 0,
      b = field.length;
    while (a < b && field.charCodeAt(a) <= 32) a++;
    while (b > a && field.charCodeAt(b - 1) <= 32) b--;
    return field.slice(a, b).replace(/^"|"$/g, '').replaceAll('""', '"');
  });
  const rows: CsvRow[] = [];
  const layouts = new Map<CsvRow | string, RowLayout>();
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let quoteStart = 0;
  let start = end < 0 ? text.length : end + 1,
    column = start,
    value = '',
    quoted = false;
  let values: string[] = [],
    raw: string[] = [];
  for (let i = start; i <= text.length && start < text.length; i++) {
    const char = text[i];
    if (char === '\r') continue;
    if (char === '"') {
      let next = i + 1;
      while (text[next] === '\r') next++;
      if (text[next] === '"') {
        value += '"';
        i = next;
      } else {
        quoted = !quoted;
        if (quoted) quoteStart = i;
      }
    } else if (char === undefined || (!quoted && (char === ',' || char === '\n'))) {
      let stop = i;
      if (char !== ',') while (stop > start && text[stop - 1] === '\r') stop--;
      if (char === undefined && start === stop) break;
      if (start !== stop || char === ',') {
        values.push(value);
        raw.push(text.slice(column, stop));
      }
      value = '';
      column = i + 1;
      if (char === ',') continue;
      // Only a physical leading hash starts a comment. A quoted leading hash remains business data.
      const isComment = raw[0]?.replace(/^\r+/, '').startsWith('#') ?? false;
      const data = Object.fromEntries(header.slice(0, values.length).map((key, index) => [key, values[index]!]));
      const row = { data, isComment };
      layouts.set(previous?.[rows.length]?.rowKey ?? row, { start, values, raw, isComment, ending: text.slice(stop, i + 1) });
      rows.push(row);
      values = [];
      raw = [];
      start = column;
    } else value += char;
  }
  const table = { header: [...header], rows, render, locate, inspect };
  function inspect() {
    if (quoted) return quoteStart;
    return rows.map((row, index) => {
      const { start, values, raw, isComment } = layouts.get(previous?.[index]?.rowKey ?? row)!;
      let at = start;
      const ends = raw.map((cell) => {
        const end = at + cell.length;
        at = end + 1;
        return end;
      });
      return { start, ends, values, comment: isComment };
    });
  }
  function locate(index: number, field: string) {
    const layout = layouts.get(previous?.[index]?.rowKey ?? rows[index]!);
    if (!layout?.raw.length) return undefined;
    const column = header.lastIndexOf(field, layout.raw.length - 1);
    if (column < 0) return undefined;
    const start = layout.raw.slice(0, column).reduce((at, raw) => at + raw.length + 1, layout.start);
    const lines = text.slice(0, start).split(/\r\n|\r|\n/);
    return { line: lines.length, column: lines.at(-1)!.length + 1, raw: layout.raw[column]! };
  }
  function render(next: readonly (CsvRow | CsvRowRecord)[] = table.rows): string {
    const changed = table.header.length !== header.length;
    // A later field can extend a short row across a duplicate column. Resolve the final width from right to left.
    const positions = (keys: string[]) => new Map(keys.map((key, i) => [key, i]));
    const source = positions(header);
    const fields = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]);
    const comments = fields(source);
    const targets = changed ? fields(positions(table.header)) : comments;
    const lines = [changed ? renderHeader(table.header) + eol : text.slice(0, end < 0 ? text.length : end + 1)];
    for (const row of next) {
      if (!lines.at(-1)!.endsWith('\n')) lines.push(eol);
      const before = layouts.get('rowKey' in row ? row.rowKey : row);
      const fixed = row.isComment && before?.isComment;
      const cells = before ? [...before.raw] : Array<string>(table.header.length).fill('');
      // Existing duplicate columns expose the last value. Comments keep their physical columns as the header grows.
      if (changed && before?.values.length && !fixed) {
        const prior = [...cells];
        cells.length = 0;
        let old = 0;
        for (const key of table.header) cells.push(key === header[old] ? (prior[old++] ?? '') : '');
        for (let i = header.length; i < prior.length; i++) cells.push(prior[i]!);
      }
      const columns = fixed ? header : table.header;
      for (const [key, last] of fixed ? comments : targets) {
        const value = row.data[key];
        if (value === undefined) continue;
        const contents = cell(value);
        const present = last < cells.length ? last : cells.length ? columns.lastIndexOf(key, cells.length - 1) : -1;
        const i = present < 0 ? last : present;
        const origin = changed && !fixed ? source.get(key) : i;
        if (before && origin !== undefined && before.isComment === row.isComment && before.values[origin] === contents) continue;
        cells[i] = renderCell(contents, i === 0, row.isComment);
      }
      lines.push(cells.join(',') + (before?.ending ?? eol));
    }
    return lines.join('');
  }
  return table;
}

function renderCell(value: string, first: boolean, comment: boolean) {
  if (value.includes('\r')) throw Error('CSV 单元格无法保留回车字符');
  const prefix = first && comment ? '#' : '';
  const content = prefix ? value.replace(/^#/, '') : value;
  const escaped = content.replaceAll('"', '""');
  return (
    prefix +
    (!/^"+$/.test(content) && (/[",\n]/.test(content) || (first && !comment && content.startsWith('#'))) ? '"' + escaped + '"' : escaped)
  );
}

export function createGameCsv(header: string[]) {
  return readGameCsv(renderHeader(header) + '\n');
}

function renderHeader(header: string[]) {
  return header.map((key) => '"' + key.replaceAll('"', '""') + '"').join(',');
}
