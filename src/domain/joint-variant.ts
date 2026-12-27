import type { FieldProblem, FileValue, JointEditRecord, JointValue, JsonValue, RowData } from '@/shared/types';
import { isIndexKey, isRowData, orderedEntries } from '@/shared/lib/row-data';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { compositionPosition } from './json-composition';
import { projectJsonValue, type JsonDocument } from './json-document';
import { jointObject, jointReplacement } from './joint-edit';
import { generatedTarget } from './schema/game-number';

function field(value: FileValue | undefined, key: string) {
  return value?.kind === 'object' ? value.value.find(([name]) => name === key)?.[1] : undefined;
}
function keys(value: FileValue | undefined) {
  return value?.kind === 'object' ? value.value.flatMap(([name]) => (typeof name === 'string' ? [name] : [])) : [];
}

// Local documents already carry typed ordered values. Inherited layers only send fields affected by JS projection.
function original(record: JointEditRecord, path: string[], localOnly = false, local = jointObject(record.value)) {
  const layers = localOnly ? undefined : record.composition;
  const origin = compositionPosition(local, layers, path);
  const index = origin?.source ? layers?.layers.findIndex((item) => item.source === origin.source) : undefined;
  let value = index === undefined ? record.document?.content : record.variantLayers?.[index];
  for (const key of origin?.path ?? path) value = value?.kind === 'array' ? value.value[Number(key)] : field(value, key);
  return value;
}

// Safe-integer limits apply to newly entered numbers. Exact source integers survive the desktop projection.
export function retainedVariantInteger(
  record: JointEditRecord,
  draft: JointValue | undefined,
  checked: Readonly<RowData>,
  problem: FieldProblem,
  layer?: number,
) {
  const key = problem.path;
  if (problem.code !== 'spec.field_invalid' || (key !== 'fluxVents' && key !== 'fluxCapacitors')) return false;
  const number = checked[key];
  if (typeof number !== 'number' || number <= Number.MAX_SAFE_INTEGER || !Number.isInteger(number)) return false;
  const exact =
    layer === undefined
      ? original(record, [key], false, jointReplacement(draft) ?? jointObject(draft))
      : field(record.variantLayers?.[layer], key);
  // Integer sources retain all signed 64 bits in text. The largest double below 2^63 is also in range.
  return (exact?.kind === 'integer' || (exact?.kind === 'float' && number < 2 ** 63)) && projectJsonValue(exact) === number;
}

export function variantOrder(
  record: JointEditRecord | undefined,
  key: 'weaponGroups' | 'modules',
  data: JsonValue | undefined,
  localOnly = false,
): string[][] {
  if (!record) return [];
  const layers = localOnly ? undefined : record.composition?.layers;
  if (Array.isArray(data)) {
    const fields = (item: FileValue | undefined) => (key === 'weaponGroups' ? field(item, 'weapons') : item);
    const identity = (names: string[]) => JSON.stringify(names.toSorted());
    let byKeys: Map<string, FileValue[]> | undefined;
    let length = 0;
    return data.map((item, index) => {
      const slots = key === 'weaponGroups' && isRowData(item) ? item.weapons : item;
      if (!isRowData(slots) || !Object.keys(slots).some(isIndexKey)) return [];
      const names = Object.keys(slots);
      // A replacement can pull entries from lower layers. Each source entry can supply its order only once.
      if (!byKeys) {
        byKeys = new Map();
        const local = field(record.document?.content, key);
        const override = layers?.findLastIndex((layer) => layer.replace) ?? -1;
        const sources = (layers ?? []).map((_, i) => field(record.variantLayers?.[i], key));
        let active = [...sources, local];
        if (record.composition?.replace && local?.kind === 'array') active = [local];
        else if (override >= 0) active = [sources[override]];
        for (const [i, group] of active.entries()) {
          if (group?.kind !== 'array') continue;
          const first = group.value[0];
          const clears = i > 0 && first?.kind === 'text' && first.value === 'core_clearArray';
          if (clears) byKeys.clear();
          length = clears ? group.value.length - 1 : length + group.value.length;
          for (const entry of group.value) {
            const saved = fields(entry);
            if (!saved) continue;
            const id = identity(keys(saved));
            const bucket = byKeys.get(id) ?? [];
            bucket.push(saved);
            byKeys.set(id, bucket);
          }
        }
        for (const entries of byKeys.values()) entries.reverse();
      }
      const matches = byKeys.get(identity(names));
      if (!matches?.length) return keys(fields(original(record, [key, String(index)], localOnly)));
      let chosen = matches.length - 1;
      // Unchanged assignments distinguish repeated slot sets after a removal, even across later edits.
      if (length !== data.length && chosen > 0) {
        let best = 0;
        for (let i = chosen; i >= 0; i--) {
          const saved = projectJsonValue(matches[i]!);
          if (!isRowData(saved)) continue;
          const count = names.filter((slot) => saved[slot] === slots[slot]).length;
          if (count > best) {
            best = count;
            chosen = i;
          }
          if (count === names.length) break;
        }
      }
      return keys(matches.splice(chosen, 1)[0]);
    });
  }
  if (!isRowData(data) || !Object.keys(data).some(isIndexKey)) return [];
  if (record.composition?.replace && field(record.document?.content, key)) return [keys(field(record.document?.content, key))];
  if (!layers || layers.some((item) => item.replace)) return [keys(original(record, [key], localOnly))];
  const inherited = layers.flatMap((layer, index) => {
    const prior = keys(field(record.variantLayers?.[index], key));
    return prior.length ? prior : isRowData(layer.data[key]) ? Object.keys(layer.data[key]) : [];
  });
  return [[...inherited, ...keys(field(record.document?.content, key))]];
}

// A materialized replacement creates nodes that have no physical predecessor in the sparse document.
export function restoreVariantDocument(owner: JsonDocument, record: JointEditRecord, data: Readonly<RowData>, replacement: boolean) {
  if (replacement) {
    for (const key of ['fluxVents', 'fluxCapacitors']) {
      const value = original(record, [key]);
      if (
        (value?.kind === 'integer' || value?.kind === 'float') &&
        projectJsonValue(value) === data[key] &&
        !stableDeepEqual(value, owner.prepared([key]).value)
      ) {
        owner.replace([key], { value, target: generatedTarget(value.kind) });
      }
    }
  }
  for (const key of ['weaponGroups', 'modules'] as const) {
    const values = data[key];
    const order = variantOrder(record, key, values, !replacement);
    for (const [index, item] of (Array.isArray(values) ? values : [values]).entries()) {
      if (!isRowData(item)) continue;
      const slots = key === 'weaponGroups' ? item.weapons : item;
      if (!isRowData(slots) || !order[index]?.length) continue;
      const path: string[] = Array.isArray(values) ? [key, String(index)] : [key];
      if (key === 'weaponGroups') path.push('weapons');
      const current = keys(owner.prepared(path).value);
      const desired = orderedEntries(slots, order[index]).map(([slot]) => slot);
      if (!stableDeepEqual(current, desired)) {
        const positions = new Map(current.map((slot, i) => [slot, i]));
        owner.reorder(
          path,
          desired.map((slot) => positions.get(slot)!),
        );
      }
    }
  }
}
