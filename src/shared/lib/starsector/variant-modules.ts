import { isRowData } from '@/shared/lib/row-data';
import type { JsonValue, RowData } from '@/shared/types';

export function variantModuleEntries(value: JsonValue | undefined): Array<[string, string]> {
  const slots = new Map<string, string>();
  // HullVariantSpec keeps the first insertion position and the last ID for repeated slots.
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isRowData(item)) continue;
    for (const [slot, id] of Object.entries(item)) {
      if (typeof id === 'string') slots.set(slot, id);
      if (Array.isArray(value)) break;
    }
  }
  return [...slots];
}

/** Order displayed by the game. File operations keep the original entry order. */
export function variantModuleSlots(value: JsonValue | undefined): Array<[string, string]> {
  const entries = variantModuleEntries(value);
  return isRowData(value) ? sortVariantSlots(entries) : entries;
}

/** Sorts a fresh list of slot entries in place, in the game's HashMap iteration order. */
export function sortVariantSlots<T>(entries: Array<[string, T]>): Array<[string, T]> {
  // Java hashes UTF-16 units. A stable sort retains insertion order inside a bucket.
  let capacity = 16;
  while (entries.length > capacity * 0.75) capacity *= 2;
  function bucket(slot: string) {
    let hash = 0;
    for (let i = 0; i < slot.length; i++) hash = (Math.imul(hash, 31) + slot.charCodeAt(i)) | 0;
    return (hash ^ (hash >>> 16)) & (capacity - 1);
  }
  return entries.sort(([left], [right]) => bucket(left) - bucket(right));
}

export function setVariantModule(data: Readonly<RowData>, slotId: string, id: string): RowData {
  const modules = data.modules;
  if (Array.isArray(modules)) {
    const matches = (entry: JsonValue) => isRowData(entry) && Object.hasOwn(entry, slotId);
    if (!id) return { ...data, modules: modules.filter((entry) => !matches(entry)) };
    const index = modules.findLastIndex(matches);
    if (index < 0) return { ...data, modules: [...modules, { [slotId]: id }] };
    return { ...data, modules: modules.with(index, { ...(modules[index] as RowData), [slotId]: id }) };
  }
  const slots = isRowData(modules) ? { ...modules } : {};
  if (id) return { ...data, modules: { ...slots, [slotId]: id } };
  delete slots[slotId];
  return { ...data, modules: slots };
}

export function renameVariantModules(data: Readonly<RowData>, previous: string, next: string): RowData {
  const rename = (entry: JsonValue) =>
    isRowData(entry) ? Object.fromEntries(Object.entries(entry).map(([slot, id]) => [slot, id === previous ? next : id])) : entry;
  // File identity changes also update references hidden by later entries.
  return data.modules === undefined
    ? data
    : { ...data, modules: Array.isArray(data.modules) ? data.modules.map(rename) : rename(data.modules) };
}
