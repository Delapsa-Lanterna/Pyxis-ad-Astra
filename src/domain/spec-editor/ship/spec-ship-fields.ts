import type { RowData } from '@/shared/types';
import { isRowData } from '@/shared/lib/row-data';
import { specSections, specSchema } from '@/domain/spec-editor/spec-schemas';
import { fieldLocations, engineFieldLocations, type SpecFieldLocation } from '@/domain/spec-editor/spec-fields';
import { bayPorts } from './spec-ship-editing';
import { schemaDocumentIssues, schemaFieldIssues, schemaFieldsIssues } from '@/domain/schema/schema-validation';
const schema = specSchema('spec-ship');
export const SHIP_SECTIONS = specSections('spec-ship', {});
export const SHIP_SLOT_FIELDS = schema.definitions!.slot!.nested!;
export const SHIP_ENGINE_FIELDS = schema.definitions!.engine!.nested!;
export const SHIP_CUSTOM_ENGINE_FIELDS = schema.definitions!.customEngine!.nested!;
export const SHIP_BUILTIN_FIELDS = [schema.definitions!.builtInMods!, schema.definitions!.builtInWings!];
export function shipBuiltInWeaponsSchema(slots: readonly RowData[]) {
  return {
    ...schema.definitions!.builtInWeapons!,
    nested: slots
      .filter((slot) => slot.type === 'BUILT_IN' || slot.type === 'DECORATIVE')
      .map((slot) => ({ ...schema.definitions!.builtInWeapon!, key: String(slot.id) })),
  };
}
export function shipFieldLocations(ship: RowData) {
  const results: SpecFieldLocation[] = [
    { section: 'advanced', path: 'coversColor', label: '覆盖颜色' },
    { section: 'builtins', path: 'builtInWeapons', label: '内置武器' },
    ...fieldLocations('builtins', SHIP_BUILTIN_FIELDS),
    ...engineFieldLocations('engines', ship.engineSlots as RowData[], SHIP_ENGINE_FIELDS, SHIP_CUSTOM_ENGINE_FIELDS),
  ];
  (ship.weaponSlots as RowData[]).forEach((slot, index) => {
    const bay = slot.type === 'LAUNCH_BAY',
      prefix = 'weaponSlots[' + index + '].',
      owner = String(slot.id) + ' · ';
    for (const field of fieldLocations(
      bay ? 'launchBays' : 'weapons',
      bay ? SHIP_SLOT_FIELDS.slice(0, 1) : SHIP_SLOT_FIELDS,
      prefix,
      owner,
    ))
      results.push(field);
    if (Array.isArray(slot.locations) && slot.locations.length % 2 && (bay || slot.locations.length > 2))
      results.push({ section: bay ? 'launchBays' : 'weapons', path: prefix + 'locations', label: owner + '补齐 Y 坐标' });
    if (bay)
      bayPorts(slot.locations).forEach((_, port) => {
        for (const [axis, label] of ['X', 'Y'].entries())
          results.push({
            section: 'launchBays',
            path: prefix + 'locations[' + (port * 2 + axis) + ']',
            label: owner + '起降口 ' + (port + 1) + ' ' + label,
          });
      });
  });
  const bounds = ship.bounds as number[];
  for (let index = 0; index < bounds.length - (bounds.length % 2); index++)
    results.push({
      section: 'bounds',
      path: 'bounds[' + index + ']',
      label: '边界顶点 ' + Math.floor(index / 2) + (index % 2 ? ' Y' : ' X'),
    });
  if (bounds.length % 2) results.push({ section: 'bounds', path: 'bounds', label: '边界顶点 · 补齐 Y 坐标' });
  return results;
}

export function shipSpecIssues(ship: RowData, partial = false) {
  const slots = Array.isArray(ship.weaponSlots) ? ship.weaponSlots : [];
  const engines = Array.isArray(ship.engineSlots) ? ship.engineSlots : [];
  const ids = new Map<string, number>();
  slots.forEach((slot, index) => {
    if (isRowData(slot) && typeof slot.id === 'string' && !ids.has(slot.id)) ids.set(slot.id, index);
  });
  const orphaned =
    (Array.isArray(ship.weaponSlots) || !partial) && isRowData(ship.builtInWeapons)
      ? Object.keys(ship.builtInWeapons).filter((id) => !ids.has(id))
      : [];
  return [
    ...schemaFieldIssues(schema.definitions!.bounds!, ship.bounds, 'bounds', partial, ship),
    ...schemaDocumentIssues(schema, ship, partial),
    ...schemaFieldsIssues(SHIP_BUILTIN_FIELDS, ship, '', partial),
    ...['weaponSlots', 'engineSlots'].flatMap((key) => schemaFieldIssues(schema.definitions![key]!, ship[key], key, partial, ship)),
    ...schemaFieldIssues(shipBuiltInWeaponsSchema(slots.filter(isRowData)), ship.builtInWeapons, 'builtInWeapons', partial, ship),
    ...orphaned.map((id) => ({
      severity: 'error' as const,
      code: 'spec.builtin_slot_missing',
      path: `builtInWeapons[${JSON.stringify(id)}]`,
      message: `内置武器找不到槽位 ${id}，请同时修改槽位 ID 和对应的武器记录`,
    })),
    ...slots.flatMap((slot, index) =>
      isRowData(slot)
        ? [
            ...schemaFieldsIssues(SHIP_SLOT_FIELDS, slot, `weaponSlots[${index}].`, partial),
            ...(typeof slot.id === 'string' && ids.get(slot.id) !== index
              ? [
                  {
                    severity: 'error' as const,
                    code: 'spec.slot_id_duplicate',
                    path: `weaponSlots[${index}].id`,
                    message: `武器槽 ${index + 1}：槽位 ID ${String(slot.id)} 已被使用`,
                  },
                ]
              : []),
          ]
        : [],
    ),
    ...engines.flatMap((engine, index) =>
      isRowData(engine)
        ? [
            ...schemaFieldsIssues(SHIP_ENGINE_FIELDS, engine, `engineSlots[${index}].`, partial),
            ...(engine.style === 'CUSTOM' ? schemaFieldsIssues(SHIP_CUSTOM_ENGINE_FIELDS, engine, `engineSlots[${index}].`, partial) : []),
          ]
        : [],
    ),
  ];
}
