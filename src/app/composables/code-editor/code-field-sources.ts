import { compositionPath } from '@/domain/json-composition';
import { schemaDocumentIssues } from '@/domain/schema/schema-validation';
import { isRowData } from '@/shared/lib/row-data';
import { cell } from '@/shared/lib/starsector';
import type { FieldSchema } from '@/domain/schema/schema.types';
import type { FileSpan } from '@/shared/types';
import type { queryHullSlotLayout } from '@/services/hull-reference.service';
import type { JsonFields, JsonPoint } from './code-json-fields';

export interface FieldIssue {
  range: FileSpan;
  message: string;
  severity: 'info' | 'warning' | 'error';
}
type Option = { value: string; label: string };
export type SlotLayout = Record<'all' | 'weapons' | 'modules' | 'builtIn', Option[]>;
export function slotOptions(field?: FieldSchema, layout?: SlotLayout) {
  switch (field?.source) {
    case 'hull:weaponSlots':
      return layout?.weapons;
    case 'hull:moduleSlots':
      return layout?.modules;
    case 'hull:builtInWeaponSlots':
      return layout?.builtIn;
    case 'hull:allSlots':
      return layout?.all;
    default:
      return undefined;
  }
}

export async function readCodeSlots(fields: JsonFields, session: string, signal: AbortSignal, load: typeof queryHullSlotLayout) {
  const { data, schema } = fields;
  if (schema?.kind === 'ship') {
    if (!Array.isArray(data.weaponSlots)) return;
    const all = data.weaponSlots.filter(isRowData).flatMap((slot) => {
      const id = cell(slot.id);
      return id ? [{ value: id, label: [id, slot.type, slot.size, slot.mount].filter(Boolean).join(' · ') }] : [];
    });
    return { all, weapons: [], modules: [], builtIn: [] };
  }
  if (schema?.kind !== 'variant' && schema?.kind !== 'skin') return;
  const id = cell(schema.kind === 'variant' ? data.hullId : data.baseHullId).trim();
  return id ? load(session, id, signal) : undefined;
}

export function codeSlotIssues(entries: JsonPoint[], layout?: SlotLayout) {
  const byId = (options?: Option[]) => new Set(options?.map((item) => item.value));
  const slots = byId(layout?.all),
    weapons = byId(layout?.weapons),
    modules = byId(layout?.modules),
    builtIn = byId(layout?.builtIn);
  const messages: FieldIssue[] = [];
  const previous = new Map<string, JsonPoint>();
  for (const point of entries) {
    const { range } = point;
    const id = String(point.value);
    const kind = point.field?.source;
    if (kind === 'hull:weaponSlots') {
      const last = previous.get(id);
      if (last) messages.push({ range: last.range, message: '武器槽重复指定 · ' + id + '，以最后一组为准', severity: 'warning' });
      previous.set(id, point);
    }
    if (!layout) continue;
    let problem: string | undefined;
    if (kind === 'hull:builtInWeaponSlots') {
      if (!builtIn.has(id)) problem = '找不到内置武器';
    } else if (!slots.has(id)) problem = '找不到船体槽位';
    else if (kind === 'hull:moduleSlots' && !modules.has(id)) problem = '此处无法安装模块';
    else if (kind === 'hull:weaponSlots' && !weapons.has(id) && !builtIn.has(id)) problem = '此处无法安装武器';
    if (problem) messages.push({ range, message: problem + ' · ' + id, severity: 'warning' });
  }
  return messages;
}

// A file can override just part of a configuration. Report only issues with a location in this file.
export function codeSchemaIssues(fields: JsonFields) {
  const { data, schema, positions } = fields;
  if (!schema) return [];
  const wrapped = schema.wrapper ? { [schema.wrapper]: data } : data;
  const issues: FieldIssue[] = [];
  for (const issue of schemaDocumentIssues(schema.schema, wrapped, true)) {
    const path = compositionPath(issue.path);
    if (schema.wrapper && path.shift() !== schema.wrapper) continue;
    const range = positions.field(path);
    if (range) issues.push({ range, message: issue.message, severity: 'warning' });
  }
  return issues;
}
