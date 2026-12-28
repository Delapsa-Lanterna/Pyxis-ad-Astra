import type { JointHull, JointValue, RowData, JsonValue, JointEditRecord } from '@/shared/types';
import type { ImmersiveField } from './fields';
import { getSchema } from '@/domain/schema/config-schema-registry';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { csvFieldSchema } from '@/domain/schema/csv-value-validation';
import { readCsvGameValue } from '@/domain/schema/csv-game-values';
import { schemaStringValue } from '@/domain/schema/schema-values';
import { jointObject } from '@/domain/joint-edit';
import { compositionPosition } from '@/domain/json-composition';
type Inputs = JointHull['fields'][string];
export function hullFieldValue(inputs: Inputs | undefined, data: ReadonlyMap<string, Readonly<RowData>>): JsonValue | undefined {
  let value: JsonValue | undefined;
  for (const input of inputs ?? []) {
    const source = data.get(input.recordKey)!,
      next = source[input.path];
    if (next === undefined || (input.path === 'fpMod' && source.fleetPoints !== undefined)) continue;
    value =
      input.path === 'fpMod'
        ? Number(value ?? 0) + Number(next)
        : input.path === 'baseValueMult'
          ? Math.trunc(Number(value ?? 0) * Number(next))
          : next;
  }
  return value;
}
export function hullNumberSource(
  inputs: Inputs | undefined,
  data: ReadonlyMap<string, Readonly<RowData>>,
  key: string,
  csvKey: string | undefined,
  hullSize?: string,
) {
  const input = inputs?.findLast((field) => data.get(field.recordKey)![field.path] !== undefined) ?? inputs?.[0];
  if (!input) return;
  const raw = schemaStringValue(data.get(input.recordKey)![input.path]);
  // Skin values belong to JSON. Their conversion and any multipliers are independent of the base CSV reader.
  const reading = input.recordKey === csvKey ? readCsvGameValue('ships', key, raw, { hullSize }) : undefined;
  return { input, raw, reading };
}

export function hullNumberNote(source: ReturnType<typeof hullNumberSource>, record: JointEditRecord | undefined) {
  if (!source || !record) return '';
  const { raw, input, reading } = source;
  const inherited = record.composition && compositionPosition(jointObject(record.value), record.composition, [input.path])?.source;
  const path =
    inherited?.path ?? record.source?.path ?? (record.target.kind === 'spec' ? record.target.target.write.path : record.target.write.path);
  const value = reading?.value;
  return [
    path,
    input.path + ' · 原文 ' + JSON.stringify(raw),
    value != null ? '原版读取 ' + value + (reading?.status === 'default' ? ' (默认值)' : '') : '',
    reading?.rule,
  ]
    .filter(Boolean)
    .join('\n');
}
export function hullFieldInputs(inputs: Inputs, key: string, label: string): ImmersiveField[] {
  const columns = getCsvColumnSchemas('ships');
  const skins = getSchema('skin')!.sections!.flatMap((section) => section.fields);
  return inputs.map((input, index) => {
    const base = columns.find((field) => field.key === key)!;
    const skin = index ? skins.find((field) => field.key === input.path)! : null;
    return {
      id: index ? 'skin/' + index + '/' + input.path : 'csv/' + key,
      recordKey: input.recordKey,
      inheritOnEmpty: Boolean(index),
      column: skin ? undefined : base,
      schema: skin
        ? { ...skin, required: false, label: skin.label + ' · 皮肤值 (留空继承)' }
        : {
            ...csvFieldSchema(base),
            key: input.path,
            label: inputs.length > 1 ? label + ' · 基础值' : label,
          },
    };
  });
}
export function hullDataIndex(records: readonly JointEditRecord[], values: Record<string, JointValue>) {
  return new Map(records.map((record) => [record.key, jointObject(values[record.key] ?? record.value)]));
}
