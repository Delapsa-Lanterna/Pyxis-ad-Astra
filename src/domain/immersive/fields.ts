import type {
  DeepReadonly,
  JointEditRecord,
  JointEditSnapshot,
  JointEditKind,
  JointValue,
  JsonValue,
  ResourceRef,
  RowData,
  CsvTableKey,
} from '@/shared/types';
import type { CsvColumnSchema, FieldSchema, SchemaFieldUpdate } from '@/domain/schema/schema.types';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { parseCsvValue } from '@/domain/schema/csv-value-validation';
import { loadedEquipmentOp, readGameDouble, readGameInt32 } from '@/domain/schema/game-number';
import { applySchemaFieldUpdate, getNestedValue, schemaStringValue } from '@/domain/schema/schema-values';
import { entityContentIdField } from '@/domain/project/entity-definitions';
import { jointObject, jointReplacement, jointEditValue } from '@/domain/joint-edit';
import { variantOrder } from '@/domain/joint-variant';
import type { TextRun } from '@/domain/fonts/font.types';
import type { ImmersiveFontRole } from './font-roles';
import { parseInputNumber } from '@/shared/lib/input-number';
import { createDefaultVariant, createDefaultSkin } from '@/domain/entity-write/spec-construction';
import { setVariantModule, variantModuleEntries } from '@/shared/lib/starsector/variant-modules';
import { composeJson, compositionForDraft, editComposedJson, replaceComposedRoot } from '@/domain/json-composition';
import { AppError } from '@/shared/lib/errors';

export interface ImmersivePanel {
  kind: JointEditKind;
  allStats: ImmersiveStat[];
}
export interface ImmersiveEditorDefinition<TPanel extends ImmersivePanel = ImmersivePanel> {
  label: string;
  editableRecords: (snapshot: JointEditSnapshot) => string[];
  project: (snapshot: JointEditSnapshot, values: Record<string, JointValue>, preview: JointEditSnapshot | null) => TPanel;
  previewInputs: (snapshot: JointEditSnapshot, values: Record<string, JointValue>) => JsonValue;
  displayResources: (panel: TPanel) => ResourceRef[];
  retainPreviewContent: boolean;
  updateField?: typeof updateImmersiveField;
}

export interface ImmersiveField {
  id: string;
  recordKey: string;
  schema: FieldSchema;
  column?: CsvColumnSchema;
  optionLabels?: Record<string, string>;
  inheritOnEmpty?: boolean;
  handoff?: boolean;
  moduleSlot?: string;
  moduleOrder?: string[][];
  sourceInteger?: string;
}
export interface ImmersiveFieldChange {
  field: ImmersiveField;
  update: SchemaFieldUpdate;
}
export interface ImmersiveStat {
  id: string;
  label: string;
  display: string;
  fields: ImmersiveField[];
  formula?: string;
  tone?: 'normal' | 'highlight' | 'crew' | 'fuel';
  displayRuns?: TextRun[];
  font?: ImmersiveFontRole;
  inline?: boolean;
  gapBefore?: boolean;
  diagnostic?: string;
}

export function immersiveFieldValue(values: DeepReadonly<Record<string, JointValue>>, field: ImmersiveField): unknown {
  if (field.moduleSlot)
    return (
      variantModuleEntries(jointObject(values[field.recordKey]).modules, field.moduleOrder).find(
        ([slot]) => slot === field.moduleSlot,
      )?.[1] ?? ''
    );
  return getNestedValue(jointObject(values[field.recordKey]), field.schema.key);
}

export function updateImmersiveField(
  values: Record<string, JointValue>,
  record: JointEditRecord,
  field: ImmersiveField,
  update: SchemaFieldUpdate,
): Record<string, JointValue> {
  let data = jointObject(values[record.key]);
  if (values[record.key]?.state === 'missing') {
    data =
      record.target.kind === 'csv'
        ? { ...record.target.identity }
        : record.target.kind === 'spec'
          ? record.target.target.kind === 'variant'
            ? createDefaultVariant('', record.target.target.id)
            : record.target.target.kind === 'skin'
              ? createDefaultSkin('', record.target.target.id)
              : { [entityContentIdField(record.target.target.kind)]: record.target.target.id }
          : {};
  }
  const converted: SchemaFieldUpdate =
    record.target.kind === 'csv' ? { kind: 'set', value: update.kind === 'set' ? schemaStringValue(update.value) : '' } : update;
  const replacement = jointReplacement(values[record.key]);
  const before = composeJson(data, compositionForDraft(record.composition, replacement));
  const slot = field.moduleSlot;
  const id = slot && update.kind === 'set' ? schemaStringValue(update.value) : '';
  const after = slot
    ? setVariantModule(before, slot, id, variantOrder(record, 'modules', before.modules))
    : applySchemaFieldUpdate(before, field.schema.key, converted);
  let edit = editComposedJson(data, before, after, record.composition, { replacement });
  // Removing a local object key can uncover an inherited module. Uninstall must leave the slot empty.
  if (
    slot &&
    !id &&
    !edit.replacement &&
    record.composition?.layers.length &&
    !record.composition.replace &&
    !Array.isArray(before.modules)
  ) {
    const remaining = composeJson(edit.value, record.composition).modules;
    if (variantModuleEntries(remaining).some(([key]) => key === slot)) edit = replaceComposedRoot(data, after, record.composition);
  }
  if (edit.rejected) throw new AppError(edit.notice!, { action: 'update-immersive-field', code: 'json.replace_unsupported' });
  return { ...values, [record.key]: jointEditValue(edit) };
}

export function immersiveNumber(csv: Readonly<RowData>, key: string, fallback: number, table?: CsvTableKey): number {
  const raw = schemaStringValue(csv[key]);
  if (!raw.trim()) return fallback;
  const column = table && getCsvColumnSchemas(table).find((column) => column.key === key);
  if (column) {
    const parsed = parseCsvValue(column, raw);
    return parsed.kind === 'value' && typeof parsed.value === 'number' ? parsed.value : NaN;
  }
  const value = parseInputNumber(raw.replace(/[fFdD]$/, ''), false);
  return typeof value === 'number' ? value : NaN;
}

// The two spreadsheets feed different types into the same float cost and rounding step.
export function equipmentOpCost(table: 'weapons' | 'wings', csv: Readonly<RowData>): number {
  const raw = table === 'weapons' ? readGameInt32(schemaStringValue(csv.OPs)) : readGameDouble(schemaStringValue(csv['op cost']));
  return loadedEquipmentOp(raw ?? 0);
}

export function equipmentOpIssue(table: 'weapons' | 'wings', csv: Readonly<RowData>, cost: number): string {
  const key = table === 'weapons' ? 'OPs' : 'op cost';
  const raw = schemaStringValue(csv[key]);
  const parsed = immersiveNumber(csv, key, 0, table);
  if (Number.isFinite(parsed) && parsed >= 0) return '';
  const label = table === 'weapons' ? '武器装配点数 (OPs)' : '战机联队装配点数 (op cost)';
  return `${label} ${parsed < 0 ? '为负数' : '数值无效'}，原文 ${JSON.stringify(raw)}，原版按 ${cost} 点计算`;
}
