import { variantRecordRoles } from '../source-records';
import type { JsonValue, RowData, JointHull, JointEditSnapshot, JointValue } from '@/shared/types';
import { deepClone } from '@/shared/lib/starsector';
import { isRowData, orderedEntries } from '@/shared/lib/row-data';
import type { VariantOrder } from '@/shared/lib/starsector/variant-modules';
import { gameInt32, readGameInt32 } from '@/domain/schema/game-number';
import { schemaStringValue } from '@/domain/schema/schema-values';
import { equipmentOpCost, equipmentOpIssue, immersiveNumber } from '../fields';

export type HullmodCategory = 'normal' | 'permanent' | 's';

// HullVariantSpec uses integer addition for the final cost and subtraction for the balance.
export function signedOp(value: number): number {
  return Number.isFinite(value) ? value | 0 : NaN;
}

// Each non-built-in mount or bay is added as a float, then narrowed back to an int.
export function addEquipmentOp(total: number, cost: number | undefined): number {
  if (cost === undefined || !Number.isFinite(total) || !Number.isFinite(cost)) return NaN;
  return gameInt32(Math.fround(Math.fround(total) + Math.fround(cost)));
}

export function remainingOp(total: number, used: number): number {
  return signedOp(total - used);
}

export function repeatCostProblem(
  table: 'weapons' | 'wings',
  csv: Readonly<RowData>,
  variant: { opTotal: number; opUsed: number },
  existing: number | undefined,
): string {
  const available = addEquipmentOp(remainingOp(variant.opTotal, variant.opUsed), existing);
  if (!Number.isFinite(available)) return '当前装配点数无法计算';
  const cost = equipmentOpCost(table, csv);
  if (cost <= Math.max(0, available)) return '';
  return [equipmentOpIssue(table, csv, cost), '装配点数不足'].filter(Boolean).join('。');
}

const hullmodCostColumns: Readonly<Record<string, string>> = {
  FRIGATE: 'cost_frigate',
  DESTROYER: 'cost_dest',
  CRUISER: 'cost_cruiser',
  CAPITAL_SHIP: 'cost_capital',
};
export function variantHullmodCost(csv: Readonly<RowData>, hullSize: string): number {
  // HullModSpec.getCostFor returns a fixed two points for DEFAULT and FIGHTER.
  if (hullSize === 'DEFAULT' || hullSize === 'FIGHTER') return 2;
  const key = hullmodCostColumns[hullSize];
  return key ? (readGameInt32(schemaStringValue(csv[key])) ?? NaN) : NaN;
}

export function hullmodCostIssue(csv: Readonly<RowData>, hullSize: string, cost: number): string {
  const key = hullmodCostColumns[hullSize];
  if (!Number.isFinite(cost))
    return key ? '无法读取插件的装配点数，原文为 ' + JSON.stringify(schemaStringValue(csv[key])) : '无法确定该舰级安装插件需要的点数';
  if (!key || Number.isFinite(immersiveNumber(csv, key, NaN, 'hullmods'))) return '';
  return '插件装配点数原文 ' + JSON.stringify(schemaStringValue(csv[key])) + ' 需要修正为整数，原版按 ' + cost + ' 点计算';
}

export function isSystemWeapon(csv: Readonly<RowData>, spec: Readonly<RowData>): boolean {
  return (
    schemaStringValue(csv.hints)
      .split(',')
      .some((hint) => hint.trim() === 'SYSTEM') ||
    (Array.isArray(spec.aiHints) && spec.aiHints.includes('SYSTEM'))
  );
}
export function weaponEquipIncompatibility(slot: Readonly<RowData>, csv: Readonly<RowData>, spec: Readonly<RowData>): string {
  const compatibility = weaponSlotCompatibility(slot, spec);
  return slot.type !== 'SYSTEM' && isSystemWeapon(csv, spec)
    ? ['这件武器带有 SYSTEM 标记。', compatibility].filter(Boolean).join('；')
    : compatibility;
}
export function variantBranchKeys(snapshot: JointEditSnapshot, values: Readonly<Record<string, JointValue>>, key: string): string[] {
  return [...variantRecordRoles(snapshot, key, values).keys()];
}
// Use the final definition of each slot for mounting, clearing, and sustained flux.
export function variantWeaponSlots(hull: JointHull) {
  return new Map(hull.slots.filter(isRowData).map((slot) => [schemaStringValue(slot.id), slot]));
}
export function stripVariant(data: Readonly<RowData>, hull: JointHull, editSystemSlots = false): RowData {
  const protectedSlots = new Set(
    editSystemSlots
      ? []
      : [...variantWeaponSlots(hull).values()].filter((slot) => slot.type === 'SYSTEM').map((slot) => schemaStringValue(slot.id)),
  );
  const groups = variantWeaponGroups(data).map((group) => ({
    ...group,
    weapons: Object.fromEntries(
      Object.entries(isRowData(group.weapons) ? group.weapons : {}).filter(
        ([slot, id]) => protectedSlots.has(slot) || (Object.hasOwn(hull.builtInWeapons, slot) && hull.builtInWeapons[slot] === id),
      ),
    ),
  }));
  // Keep the group number of each protected assignment when clearing earlier groups.
  const lastProtectedGroup = groups.findLastIndex((group) => Object.keys(group.weapons).some((slot) => protectedSlots.has(slot)));
  const result: RowData = { ...data };
  if (Array.isArray(data.weaponGroups))
    result.weaponGroups = groups.filter((group, index) => index <= lastProtectedGroup || Object.keys(group.weapons).length);
  for (const field of ['fluxCapacitors', 'fluxVents']) if (Object.hasOwn(data, field)) result[field] = 0;
  if (Array.isArray(data.wings)) result.wings = data.wings.map((id, index) => (hull.builtInWings[index] ? id : ''));
  for (const field of ['hullMods', 'permaMods', 'sMods'])
    if (Array.isArray(data[field])) result[field] = data[field].filter((id) => typeof id === 'string' && hull.builtInMods.includes(id));
  return result;
}
export function variantWeaponGroups(data: Readonly<RowData>): RowData[] {
  return Array.isArray(data.weaponGroups) ? data.weaponGroups.filter(isRowData) : [];
}
// A repeated slot keeps its first position in the game's weapon map and takes its last assignment.
export function variantWeaponAssignments(groups: readonly JsonValue[], order?: VariantOrder) {
  const assignments = new Map<string, { group: number; id: string }>();
  for (const [index, group] of groups.entries()) {
    if (!isRowData(group) || !isRowData(group.weapons)) continue;
    for (const [slot, id] of orderedEntries(group.weapons, order?.[index]))
      if (typeof id === 'string') assignments.set(slot, { group: index, id });
  }
  return assignments;
}
export function equipVariantWeapon(data: Readonly<RowData>, slotId: string, weaponId: string): RowData {
  const groups = deepClone(variantWeaponGroups(data));
  const index = groups.findLastIndex((group) => isRowData(group.weapons) && Object.hasOwn(group.weapons, slotId));
  for (const group of groups) if (isRowData(group.weapons)) delete group.weapons[slotId];
  if (weaponId) {
    if (!groups.length) groups.push({ mode: 'LINKED', autofire: false, weapons: {} });
    const group = groups[index < 0 ? 0 : index]!;
    group.weapons = { ...(isRowData(group.weapons) ? group.weapons : {}), [slotId]: weaponId };
  }
  return { ...data, weaponGroups: groups };
}
export function moveVariantWeapon(data: Readonly<RowData>, slotId: string, destination: number): RowData {
  const groups = deepClone(variantWeaponGroups(data));
  let weapon: JsonValue | undefined;
  for (const group of groups)
    if (isRowData(group.weapons) && Object.hasOwn(group.weapons, slotId)) {
      weapon = group.weapons[slotId];
      delete group.weapons[slotId];
    }
  if (weapon !== undefined)
    groups[destination]!.weapons = { ...(isRowData(groups[destination]!.weapons) ? groups[destination]!.weapons : {}), [slotId]: weapon };
  return { ...data, weaponGroups: groups };
}
export function equipVariantWing(data: Readonly<RowData>, index: number, id: string): RowData {
  const stored = Array.isArray(data.wings) ? data.wings : [];
  if (!id && index >= stored.length) return data;
  const wings = [...stored];
  while (wings.length <= index) wings.push('');
  wings[index] = id;
  return { ...data, wings };
}
export function setVariantHullmod(data: Readonly<RowData>, id: string, category: HullmodCategory | null): RowData {
  const result: RowData = { ...data };
  for (const field of ['hullMods', 'permaMods', 'sMods'])
    result[field] = (Array.isArray(data[field]) ? data[field] : []).filter((item) => item !== id);
  if (category) (result.hullMods as JsonValue[]).push(id);
  if (category === 'permanent' || category === 's') (result.permaMods as JsonValue[]).push(id);
  if (category === 's') (result.sMods as JsonValue[]).push(id);
  return result;
}

export function weaponSlotCompatibility(slot: Readonly<RowData>, weapon: Readonly<RowData>): string {
  const ranks: Record<string, number> = { SMALL: 1, MEDIUM: 2, LARGE: 3 };
  const allowed: Record<string, string[]> = {
    BALLISTIC: ['BALLISTIC', 'HYBRID', 'COMPOSITE', 'UNIVERSAL'],
    ENERGY: ['ENERGY', 'HYBRID', 'SYNERGY', 'UNIVERSAL'],
    MISSILE: ['MISSILE', 'COMPOSITE', 'SYNERGY', 'UNIVERSAL'],
    HYBRID: ['HYBRID', 'BALLISTIC', 'ENERGY', 'UNIVERSAL'],
    COMPOSITE: ['COMPOSITE', 'BALLISTIC', 'MISSILE', 'UNIVERSAL'],
    SYNERGY: ['SYNERGY', 'ENERGY', 'MISSILE', 'UNIVERSAL'],
    UNIVERSAL: ['UNIVERSAL', 'BALLISTIC', 'ENERGY', 'MISSILE', 'HYBRID', 'COMPOSITE', 'SYNERGY'],
  };
  const reasons: string[] = [];
  const mountType = String(weapon.mountTypeOverride || weapon.type),
    sameType = slot.type === mountType,
    systemSlot = slot.type === 'SYSTEM';
  const compatibleType =
    allowed[String(slot.type)]?.includes(mountType) &&
    (sameType || weapon.restrictToSpecifiedMountType !== true) &&
    !(Array.isArray(weapon.aiHints) && weapon.aiHints.includes('SYSTEM'));
  if (!systemSlot && !compatibleType) reasons.push('挂载类型不兼容');
  if ((ranks[String(weapon.size)] ?? Infinity) > (ranks[String(slot.size)] ?? 0)) reasons.push('武器尺寸超过槽位');
  else if (!systemSlot && sameType && (ranks[String(weapon.size)] ?? 0) < (ranks[String(slot.size)] ?? 0) - 1)
    reasons.push('同类型武器只能缩小一级挂载');
  else if (compatibleType && !sameType && ranks[String(weapon.size)] !== ranks[String(slot.size)])
    reasons.push('混合挂载要求武器与槽位尺寸一致');
  return reasons.join('；');
}
