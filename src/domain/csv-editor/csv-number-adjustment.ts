import { parseCsvValue, prepareCsvValue } from '@/domain/schema/csv-value-validation';
import { readGameNumber } from '@/domain/schema/game-number';
import type { CsvColumnSchema } from '@/domain/schema/schema.types';

export interface CsvNumberAdjustment {
  factor: string;
  offset: string;
  multiple: string;
  minimum: string;
  maximum: string;
}
export interface CsvNumberRow {
  id: string;
  cells: string[];
}

export function adjustCsvNumbers(rows: CsvNumberRow[], columns: CsvColumnSchema[], input: CsvNumberAdjustment) {
  const factor = readGameNumber(input.factor);
  const offset = readGameNumber(input.offset);
  const multiple = input.multiple ? readGameNumber(input.multiple) : 0;
  const minimum = input.minimum ? readGameNumber(input.minimum) : -Infinity;
  const maximum = input.maximum ? readGameNumber(input.maximum) : Infinity;
  if (factor === null) return { error: '倍数应填写数字。' };
  if (offset === null) return { error: '增减值应填写数字。' };
  if (multiple === null || (input.multiple && multiple <= 0)) return { error: '取整间隔应为正数。' };
  if (minimum === null) return { error: '下限应填写数字，也可以留空。' };
  if (maximum === null) return { error: '上限应填写数字，也可以留空。' };
  if (minimum > maximum) return { error: '下限不能大于上限。' };

  let count = 0,
    sum = 0,
    min = Infinity,
    max = -Infinity,
    changed = 0;
  const examples: string[] = [];
  const values: string[][] = [];
  for (const row of rows) {
    const next = [...row.cells];
    for (const [index, raw] of row.cells.entries()) {
      if (!raw) continue;
      const column = columns[index]!;
      const parsed = parseCsvValue(column, raw);
      const label = row.id + ' / ' + (column.label ?? column.key);
      if (parsed.kind !== 'value' || typeof parsed.value !== 'number')
        return { error: label + ' 的原值 ' + JSON.stringify(raw) + ' 不是可用的数值。' };
      const value = parsed.value;
      count++;
      sum += value;
      min = Math.min(min, value);
      max = Math.max(max, value);
      let adjusted = value * factor + offset;
      if (multiple) adjusted = Math.round(Number((adjusted / multiple).toPrecision(15))) * multiple;
      adjusted = Math.max(minimum, Math.min(maximum, adjusted));
      // Preserve the original spelling on no-ops, including exponent and hexadecimal literals.
      if (adjusted === value) continue;
      const output = String(Number(adjusted.toPrecision(15)));
      if (Number(output) === value) continue;
      const checked = parseCsvValue(column, output);
      if (checked.kind === 'error') return { error: label + ' 调整后的数值为 ' + output + '。' + checked.message + '。' };
      next[index] = prepareCsvValue(column, output);
      changed++;
      if (examples.length < 5) examples.push(label + '　' + raw + ' → ' + next[index]);
    }
    values.push(next);
  }
  return count ? { count, sum, min, max, changed, examples, values } : { error: '选区内没有已填写的数值。' };
}
