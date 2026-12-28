import type { CodeInspection } from '@/shared/types';
import { parseJsonInput } from '@/shared/lib/json-input';
import { jsonFileFixture } from '../fixtures/json-file';
import { readGameCsv } from './format';

export function inspectBrowserDraft(format: string, text: string): CodeInspection {
  if (new TextEncoder().encode(text).length > 4 * 1024 * 1024) throw new Error('文件超过 4 MiB，已暂停分析文件结构');
  if (format === 'csv') {
    const table = readGameCsv(text);
    const rows = table.inspect();
    if (typeof rows === 'number')
      return {
        kind: 'problem',
        offset: rows,
        diagnostic: { code: 'parse.csv_unterminated_quote', message: '引号尚未闭合', location: null },
      };
    return { kind: 'csv', header: table.header, rows };
  }
  const source = text.replace(/^\ufeff/, '');
  const result = parseJsonInput(source, 'object');
  if (result.kind === 'error')
    return {
      kind: 'problem',
      offset: 0,
      diagnostic: { code: 'preview.json', message: '预览使用标准 JSON，' + result.message, location: null },
    };
  return { kind: 'json', file: jsonFileFixture(result.value, source) };
}
