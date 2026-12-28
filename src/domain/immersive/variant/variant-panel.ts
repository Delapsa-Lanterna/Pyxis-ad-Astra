import { immersiveNumber, equipmentOpCost, equipmentOpIssue } from '../fields';
import { variantRecordRoles } from '../source-records';
import { immersiveCatalogScene } from '../hull-scene';
import type {
  JointEditSnapshot,
  JointEditRecord,
  JointValue,
  JointHull,
  ResourceRef,
  RowData,
  ReadonlyVariantEntry,
  FieldProblem,
} from '@/shared/types';
import { jointObject } from '@/domain/joint-edit';
import { variantOrder } from '@/domain/joint-variant';
import { hullDataIndex, hullFieldValue, hullNumberSource, hullNumberNote } from '../hull-fields';
import { isRowData, orderedEntries } from '@/shared/lib/row-data';
import { sortVariantSlots } from '@/shared/lib/starsector/variant-modules';
import { schemaStringValue } from '@/domain/schema/schema-values';
import { gameInt32, readGameDouble, readGameInt32, floatValue } from '@/domain/schema/game-number';
import { weaponStatistics } from '../weapon/weapon-statistics';
import {
  addEquipmentOp,
  signedOp,
  remainingOp,
  hullmodCostIssue,
  variantHullmodCost,
  variantWeaponGroups,
  variantWeaponAssignments,
  variantWeaponSlots,
  weaponEquipIncompatibility,
  type HullmodCategory,
} from './variant-actions';
import { getSchema } from '@/domain/schema/config-schema-registry';
import type { ImmersiveField, ImmersiveStat } from '../fields';
import {
  mountedWeaponImages,
  weaponImageLayers,
  weaponLoadedMissile,
  type MountedWeaponImages,
} from '@/shared/lib/starsector/weapon-images';
import { VARIANT_COLORS } from '../appearance';

export interface VariantWeapon extends MountedWeaponImages {
  slot: RowData;
  type: string;
  id: string;
  name: string;
  builtin: boolean;
  flux: number;
  peakFlux: number;
  cost: number | undefined;
  diagnostic: string;
}
export interface VariantWing {
  index: number;
  id: string;
  name: string;
  count: number;
  cost: number;
  builtin: boolean;
  resource: ResourceRef | null;
}
export interface VariantHullmod {
  id: string;
  name: string;
  design: string;
  cost: number;
  category: HullmodCategory | 'builtin';
  strengthened: boolean;
  icon: ResourceRef | null;
}
export interface VariantPanelEntry {
  key: string;
  role: string;
  id: string;
  name: string;
  source: string;
  editable: boolean;
  hull: JointHull;
  spec: Readonly<RowData>;
  weapons: VariantWeapon[];
  bayCount: number;
  wings: VariantWing[];
  mods: VariantHullmod[];
  stats: ImmersiveStat[];
  fields: ImmersiveStat[];
  allStats: ImmersiveStat[];
  opUsed: number;
  opTotal: number;
  opSource: string;
  capacity: number;
  dissipation: number;
  shieldFlux: number;
  vents: number;
  capacitors: number;
  fluxLimit: number;
  diagnostics: FieldProblem[];
  modules: Array<{ slot: RowData; variant: VariantPanelEntry }>;
}
export interface VariantPanel {
  kind: 'variant';
  heading: ImmersiveStat[];
  allStats: ImmersiveStat[];
  variants: VariantPanelEntry[];
  resources: ResourceRef[];
}

function emptyBay(index: number): VariantWing {
  return { index, id: '', name: '空置战机甲板', count: 1, cost: 0, builtin: false, resource: null };
}
export function variantWingAt(variant: VariantPanelEntry, index: number): VariantWing {
  return variant.wings[index] ?? emptyBay(index);
}
export function variantCandidateResources(entry: ReadonlyVariantEntry, kind: 'weapons' | 'wings'): ResourceRef[] {
  if (kind === 'wings') {
    const scene = immersiveCatalogScene(entry);
    return scene
      ? [
          ...(scene.hull.sprite ? [scene.hull.sprite] : []),
          ...scene.weapons.flatMap((weapon) => [
            ...weapon.layers.map((layer) => layer.resource),
            ...(weapon.loadedMissile ? [weapon.loadedMissile.resource] : []),
          ]),
        ]
      : [];
  }
  const spec = isRowData(entry.spec) ? entry.spec : {},
    projectile = entry.projectile && isRowData(entry.projectile.data) ? entry.projectile.data : {};
  const missile = weaponLoadedMissile(spec, projectile, entry.projectile?.resourceRefs ?? {}, 'turret');
  return [...weaponImageLayers(spec, entry.resourceRefs, 'turret').map((layer) => layer.resource), ...(missile ? [missile.resource] : [])];
}

const variantNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, useGrouping: false });
export const formatVariantNumber = (value: number) => (Number.isFinite(value) ? variantNumber.format(value) : '未知');
export function variantOpSegments(used: number, total: number): { within: number; overflow: number } {
  // The refit bar starts at zero even when a negative cost reduces the signed total below it.
  if (!Number.isFinite(used) || !Number.isFinite(total) || used <= 0) return { within: 0, overflow: 0 };
  if (total <= 0) return { within: 0, overflow: 1 };
  return used > total ? { within: total / used, overflow: (used - total) / used } : { within: used / total, overflow: 0 };
}

// Ship multiplies the allocation by a float setting, then MutableStat applies the flat bonus to the hull value.
function adjustedFlux(base: number, count: number, increment: number) {
  const bonus = Math.fround(Math.fround(count) * Math.fround(increment));
  return Math.fround(Math.fround(base) + bonus);
}

// JSONObject.getInt narrows stored Long values by their low bits, but saturates doubles and numeric strings.
function fluxAllocation(
  record: JointEditRecord,
  hull: JointHull,
  variant: Readonly<RowData>,
  key: 'fluxVents' | 'fluxCapacitors',
): { count: number; sourceInteger?: string } {
  const value = variant[key] ?? 0;
  if (typeof value !== 'number') return { count: readGameInt32(schemaStringValue(value)) ?? NaN };
  if (value >= -2147483648 && value <= 2147483647) return { count: gameInt32(value) };
  const content = record.document?.content;
  const local = content?.kind === 'object' ? content.value.find(([name]) => name === key)?.[1] : undefined;
  const field = hull.fluxNumbers?.[key] ?? local;
  if (field?.kind === 'integer' && Number(field.value) === value)
    return { count: Number(BigInt.asIntN(32, BigInt(field.value))), sourceInteger: field.value };
  if (field?.kind === 'float' && floatValue(field.value) === value) return { count: gameInt32(value) };
  return { count: Number.isSafeInteger(value) ? signedOp(value) : gameInt32(value) };
}

export function projectVariantPanel(
  snapshot: JointEditSnapshot,
  values: Record<string, JointValue>,
  preview: JointEditSnapshot | null = snapshot,
): VariantPanel {
  const graph = preview ?? snapshot;
  const roles = variantRecordRoles(graph);
  const data = hullDataIndex(graph.records, values);
  const records = new Map<string, JointEditRecord>(),
    specs = new Map<string, JointEditRecord>(),
    rows = new Map<string, JointEditRecord>();
  for (const record of graph.records) {
    records.set(record.key, record);
    const target = record.target;
    if (target.kind === 'spec') specs.set(target.target.kind + ':' + target.target.id, record);
    if (target.kind === 'csv') rows.set(target.table + ':' + target.identity.id, record);
  }
  const csv = (table: string, id: string) => rows.get(table + ':' + id);
  const specRecord = (kind: string, id: string) => specs.get(kind + ':' + id);
  const content = (record: JointEditRecord | undefined) => (record ? data.get(record.key)! : {});
  const rootKey = graph.bindings.variant ?? graph.bindings.spec;
  const variants = Object.values(graph.variants)
    .filter((hull) => roles.has(hull.variantKey))
    .sort((a, b) => Number(b.variantKey === rootKey) - Number(a.variantKey === rootKey))
    .map((hull): VariantPanelEntry => {
      const key = hull.variantKey,
        role = roles.get(key)!,
        variant = data.get(key)!,
        spec = hull.skinKeys.length ? hull.spec : data.get(hull.hullKey)!;
      const record = records.get(key)!;
      const fieldValue = (name: string) => {
        const binding = hull.fields[name];
        return hullFieldValue(binding, data);
      };
      const base = (name: string, fallback = 0) => {
        const source = hullNumberSource(hull.fields[name], data, name, hull.displayBindings.csv);
        const input = source && records.get(source.input.recordKey);
        const csv = source?.reading;
        const raw = source?.raw ?? '';
        const value =
          csv?.value ?? (name === 'ordnance points' ? readGameInt32(raw) : null) ?? immersiveNumber({ [name]: raw }, name, fallback);
        return { value, note: hullNumberNote(source, input) };
      };
      const hullSize = schemaStringValue(spec.hullSize);
      const declared = getSchema('variant')!.sections!.flatMap((section) => section.fields);
      const field = (name: string, label: string, sourceInteger?: string): ImmersiveField => ({
        id: role + '/' + name,
        recordKey: key,
        sourceInteger,
        schema: { ...declared.find((field) => field.key === name)!, label },
      });
      const vf = (name: string, label: string, sourceInteger?: string): ImmersiveStat => ({
        id: role + '/' + name,
        label,
        display: sourceInteger ?? schemaStringValue(variant[name]),
        fields: [field(name, label, sourceInteger)],
      });
      const name = vf('displayName', '装配名称');
      name.font = 'ship-title';
      name.display = [schemaStringValue(fieldValue('name')), schemaStringValue(variant.displayName)].filter(Boolean).join(' · ');
      const hullField = vf('hullId', '船体或皮肤');
      hullField.fields[0]!.schema.source = 'hull:ids';
      hullField.fields[0]!.schema.required = true;
      hullField.fields[0]!.handoff = true;
      const { count: vents, sourceInteger: ventSource } = fluxAllocation(record, hull, variant, 'fluxVents');
      const { count: capacitors, sourceInteger: capacitorSource } = fluxAllocation(record, hull, variant, 'fluxCapacitors');
      const fields = [name, hullField, vf('fluxCapacitors', '幅能寄存器', capacitorSource), vf('fluxVents', '耗散通道', ventSource)];
      fields[2]!.font = 'ship-title';
      fields[3]!.font = 'ship-title';
      const problem = (code: string, path: string, message: string): FieldProblem => ({
        severity: 'warning',
        code: `variant.${code}`,
        path,
        message,
      });
      const diagnostics: FieldProblem[] = [];
      let invalidEquipment = false;
      const invalid = (path: string) => {
        invalidEquipment = true;
        diagnostics.push(problem('invalid_data', path, '装配字段格式有误，无法确定装备费用。'));
      };
      const list = (name: string) => {
        const items = variant[name];
        if (Array.isArray(items)) return items;
        if (items !== undefined) invalid(name);
        return [];
      };
      const slots = variantWeaponSlots(hull);
      for (const [slot, id] of Object.entries(hull.builtInWeapons)) {
        if (slots.has(slot)) continue;
        const path = `builtInWeapons[${JSON.stringify(slot)}]`;
        diagnostics.push(problem('weapon_slot_missing', path, `船体缺少内置武器 ${id} 使用的槽位 ${slot}。`));
        if (specRecord('weapon', id)?.value.state !== 'present' || csv('weapons', id)?.value.state !== 'present')
          diagnostics.push(problem('weapon_compatibility', path, `找不到武器 ${id} 的表格记录或规格文件`));
      }
      const weapons = [...slots.values()].map((slot): VariantWeapon => {
        const slotId = schemaStringValue(slot.id);
        const builtin = Object.hasOwn(hull.builtInWeapons, slotId);
        const id = (builtin ? hull.builtInWeapons[slotId] : hull.weapons[slotId]) ?? '';
        const item = specRecord('weapon', id),
          weapon = content(item),
          row = csv('weapons', id),
          weaponCsv = content(row);
        const projectile = specRecord('projectile', schemaStringValue(weapon.projectileSpecId));
        const statistics = weaponStatistics(weaponCsv, weapon, content(projectile));
        const cost = builtin || !id ? 0 : row?.value.state === 'present' ? equipmentOpCost('weapons', weaponCsv) : undefined;
        const diagnostic = id
          ? !item || item.value.state === 'missing' || row?.value.state !== 'present'
            ? `找不到武器 ${id} 的表格记录或规格文件`
            : builtin
              ? ''
              : weaponEquipIncompatibility(slot, weaponCsv, weapon)
          : '';
        const invalidOp = id && !builtin && cost !== undefined ? equipmentOpIssue('weapons', weaponCsv, cost) : '';
        const path = `weaponSlots[${JSON.stringify(slotId)}]`;
        if (diagnostic) diagnostics.push(problem('weapon_compatibility', path, `${slotId}：${diagnostic}`));
        if (invalidOp) diagnostics.push(problem('weapon_op_invalid', path, `${slotId}：${invalidOp} · ${id}`));
        return {
          ...mountedWeaponImages(weapon, item?.resourceRefs ?? {}, content(projectile), projectile?.resourceRefs ?? {}, slot, hull.hints),
          slot,
          type: schemaStringValue(weapon.type),
          id,
          name: schemaStringValue(weaponCsv.name) || id,
          builtin,
          flux: id ? statistics.sustainedFlux : 0,
          peakFlux: id ? statistics.fluxPerSecond : 0,
          cost,
          diagnostic: [diagnostic, invalidOp].filter(Boolean).join('\n'),
        };
      });
      const fitted = list('wings').map((entry, index) => {
        if (typeof entry === 'string') return entry;
        invalid(`wings[${index}]`);
        return '';
      });
      // A hull may declare INT_MAX bays. Only stored positions have equipment, costs or references to project.
      const storedBays = Math.max(hull.builtInWings.length, fitted.length);
      const bayCount = Math.max(gameInt32(base('fighter bays').value), storedBays);
      const wings = Array.from({ length: storedBays }, (_, index): VariantWing => {
        const builtin = Boolean(hull.builtInWings[index]),
          id = hull.builtInWings[index] || schemaStringValue(fitted[index]);
        if (!id) return emptyBay(index);
        const row = csv('wings', id),
          wing = content(row),
          wingVariant = specRecord('variant', schemaStringValue(wing.variant));
        const fighterHull = graph.variants[wingVariant?.key ?? ''];
        const nameSource = fighterHull?.fields.name;
        const fighterName = schemaStringValue(hullFieldValue(nameSource, data));
        const cost = builtin ? 0 : row?.value.state === 'present' ? equipmentOpCost('wings', wing) : NaN;
        if (!builtin && row?.value.state === 'present') {
          const issue = equipmentOpIssue('wings', wing, cost);
          if (issue) diagnostics.push(problem('wing_op_invalid', `wings[${index}]`, issue + ' · ' + id));
        }
        return {
          index,
          id,
          name: [fighterName, schemaStringValue(content(wingVariant).displayName)].filter(Boolean).join(' ') || id,
          count: immersiveNumber(wing, 'num', 1, 'wings'),
          cost,
          builtin,
          resource: fighterHull?.sprite ?? null,
        };
      });
      const modPaths = new Map<string, string[]>();
      const strings = (name: string) =>
        list(name).filter((id, index): id is string => {
          const path = `${name}[${index}]`;
          if (typeof id !== 'string') {
            invalid(path);
            return false;
          }
          const paths = modPaths.get(id) ?? [];
          paths.push(path);
          modPaths.set(id, paths);
          return true;
        });
      const normal = strings('hullMods'),
        permanent = strings('permaMods'),
        sMods = strings('sMods'),
        strengthened = strings('sModdedBuiltIns');
      const ids = [...new Set([...hull.builtInMods, ...normal, ...permanent, ...sMods])];
      const modProblem = (code: string, id: string, message: string) => {
        const paths = modPaths.get(id) ?? [];
        if (hull.builtInMods.includes(id)) {
          for (const key of [hull.hullKey, ...hull.skinKeys]) {
            const builtIns = data.get(key)?.builtInMods;
            if (Array.isArray(builtIns))
              builtIns.forEach((mod, index) => {
                if (mod === id) paths.push(`builtInMods[${index}]`);
              });
          }
        }
        for (const path of paths) diagnostics.push(problem(code, path, message));
      };
      const mods = ids.map((id): VariantHullmod => {
        const row = csv('hullmods', id),
          mod = content(row);
        const category = hull.builtInMods.includes(id)
          ? 'builtin'
          : sMods.includes(id)
            ? 's'
            : permanent.includes(id)
              ? 'permanent'
              : 'normal';
        const cost = category !== 'normal' ? 0 : row?.value.state === 'present' ? variantHullmodCost(mod, hullSize) : NaN;
        if (category === 'normal' && row?.value.state === 'present') {
          const issue = hullmodCostIssue(mod, hullSize, cost);
          if (issue) modProblem('hullmod_op_invalid', id, issue + ' · ' + id);
        }
        return {
          id,
          name: schemaStringValue(mod.name) || id,
          design: schemaStringValue(mod['tech/manufacturer']),
          category,
          strengthened: strengthened.includes(id),
          cost,
          icon: row?.resourceRefs.icon ?? null,
        };
      });
      const settings = graph.referenceSettings.values;
      const capacityBase = base('max flux'),
        dissipationBase = base('flux dissipation');
      const finite = (value: number, path: string) => {
        if (Number.isFinite(value)) return value;
        diagnostics.push(problem('flux_overflow', path, `按 ${path} 计算的幅能超出原版单精度数值范围。`));
        return NaN;
      };
      const flux = (base: number, count: number, path: string, defaultStep: number) => {
        const raw = settings[path];
        const step = raw === undefined ? defaultStep : readGameDouble(schemaStringValue(raw));
        if (step === null || !Number.isFinite(count) || !Number.isFinite(base)) {
          diagnostics.push(
            problem(
              'flux_source',
              path,
              step === null ? `无法计算幅能，请检查 ${path} 的值。` : '无法计算幅能，请检查船体的基础数值和分配数量。',
            ),
          );
          return NaN;
        }
        return finite(adjustedFlux(base, count, step), path);
      };
      const capacity = flux(capacityBase.value, capacitors, 'fluxPerCapacitor', 200);
      const dissipation = flux(dissipationBase.value, vents, 'dissipationPerVent', 10);
      const stat = (id: string, label: string, value: number, formula: string): ImmersiveStat => ({
        id: role + '/' + id,
        label,
        display: formatVariantNumber(value),
        fields: [],
        formula,
        font: 'op',
        displayRuns: [
          {
            text: formatVariantNumber(value),
            color: ['speed', 'capacity', 'dissipation', 'efficiency'].includes(id) ? VARIANT_COLORS.positive : VARIANT_COLORS.value,
          },
        ],
      });
      const baseStat = (id: string, label: string, column: string, fallback = 0) => {
        const { value, note } = base(column, fallback);
        return stat(id, label, value, note);
      };
      const stats = [
        baseStat('speed', '最高航速', 'max speed'),
        baseStat('armor', '船体装甲', 'armor rating'),
        baseStat('hull', '船体结构', 'hitpoints'),
        stat('capacity', '幅能容量', capacity, capacityBase.note + '\n船体基础幅能容量 + 幅能寄存器 × fluxPerCapacitor'),
        stat('dissipation', '幅能耗散', dissipation, dissipationBase.note + '\n船体基础幅能耗散 + 耗散通道 × dissipationPerVent'),
      ];
      const shield = schemaStringValue(fieldValue('shield type'));
      let shieldFlux = 0;
      if (shield === 'FRONT' || shield === 'OMNI') {
        const upkeep = base('shield upkeep');
        shieldFlux = finite(Math.fround(Math.fround(upkeep.value) * Math.fround(dissipationBase.value)), 'shield upkeep');
        stats.push(
          baseStat('arc', '护盾角度', 'shield arc'),
          stat(
            'upkeep',
            '护盾维持 幅能/秒',
            shieldFlux,
            upkeep.note + '\n' + dissipationBase.note + '\nshield upkeep × 船体基础 flux dissipation',
          ),
          baseStat('efficiency', '护盾 幅能/伤害', 'shield efficiency', 1),
        );
      }
      const firingWeapons = weapons.filter((weapon) => weapon.id && weapon.type !== 'DECORATIVE');
      stats.push(
        stat(
          'weapon-flux',
          '武器 幅能/秒',
          Math.trunc(firingWeapons.reduce((sum, weapon) => sum + weapon.flux, 0)),
          firingWeapons
            .map((weapon) => `${weapon.name}：持续 ${formatVariantNumber(weapon.flux)}，峰值 ${formatVariantNumber(weapon.peakFlux)}`)
            .join('\n'),
        ),
      );
      const groups = list('weaponGroups');
      const order = variantOrder(record, 'weaponGroups', groups);
      const assignments = variantWeaponAssignments(groups, order);
      const mounts = new Map(weapons.map((weapon) => [schemaStringValue(weapon.slot.id), weapon]));
      // Float addition follows the game's weapon map, including keys with free built-ins.
      const costs = new Map<string, number | undefined>();
      for (const slot of Object.keys(hull.builtInWeapons)) costs.set(slot, 0);
      for (const slot of assignments.keys()) costs.set(slot, 0);
      for (const [slot, weapon] of mounts) if (weapon.id) costs.set(slot, weapon.cost);
      for (const [index, group] of groups.entries()) {
        if (!isRowData(group) || !isRowData(group.weapons)) {
          invalid(`weaponGroups[${index}].weapons`);
          continue;
        }
        for (const [slot, weapon] of orderedEntries(group.weapons, order[index])) {
          const path = `weaponGroups[${index}].weapons[${JSON.stringify(slot)}]`;
          if (typeof weapon !== 'string') {
            invalid(path);
            continue;
          }
          if (!weapon) {
            diagnostics.push(problem('weapon_id_empty', path, `槽位 ${slot} 的武器 ID 为空，原版无法载入装配。`));
            costs.set(slot, undefined);
            continue;
          }
          const current = assignments.get(slot)!;
          if (Object.hasOwn(hull.builtInWeapons, slot)) {
            const builtin = hull.builtInWeapons[slot]!;
            if (weapon !== builtin)
              diagnostics.push({
                severity: 'error',
                code: 'variant.builtin_weapon_conflict',
                path,
                message: `槽位 ${slot} 已内置武器 ${builtin}，装配不能安装 ${weapon}。`,
              });
          } else if (current.group !== index) {
            diagnostics.push(
              problem(
                'weapon_slot_duplicate',
                path,
                `多个武器组都指定了槽位 ${slot} 的武器。原版使用最后指定的第 ${current.group + 1} 组。`,
              ),
            );
          } else if (!mounts.has(slot)) {
            const row = csv('weapons', weapon);
            const cost = row?.value.state === 'present' ? equipmentOpCost('weapons', content(row)) : undefined;
            costs.set(slot, cost);
            const reason = cost === undefined ? `武器表中找不到 ${weapon}` : `原版仍计入武器 ${weapon} 的 ${cost} 点`;
            diagnostics.push(problem('weapon_slot_missing', path, `船体缺少槽位 ${slot}。${reason}。`));
            const issue = cost === undefined ? '' : equipmentOpIssue('weapons', content(row), cost);
            if (issue) diagnostics.push(problem('weapon_op_invalid', path, `${slot}：${issue} · ${weapon}`));
          } else if (mounts.get(slot)?.slot.type === 'SYSTEM') {
            diagnostics.push(problem('system_slot_equipped', path, `装配在 SYSTEM 槽位 ${slot} 安装了武器 ${weapon}。`));
          }
        }
      }
      let equipment = 0;
      for (const [, cost] of sortVariantSlots([...costs])) equipment = addEquipmentOp(equipment, cost);
      for (const wing of wings) if (wing.id && !wing.builtin) equipment = addEquipmentOp(equipment, wing.cost);
      const sum = equipment + mods.reduce((sum, mod) => sum + mod.cost, 0) + vents + capacitors;
      const opUsed = invalidEquipment ? NaN : signedOp(sum);
      const { value: opTotal, note: opSource } = base('ordnance points'),
        fluxLimit = ({ FIGHTER: 5, FRIGATE: 10, DESTROYER: 20, CRUISER: 30, CAPITAL_SHIP: 50 } as Record<string, number>)[hullSize] ?? 100;
      for (const recordKey of new Set([
        hull.hullKey,
        ...Object.values(hull.fields).flatMap((inputs) => inputs.map((field) => field.recordKey)),
      ])) {
        const source = records.get(recordKey)!;
        if (source.value.state === 'missing')
          diagnostics.push(
            problem(
              'hull_missing',
              'hullId',
              '找不到装配使用的船体或皮肤数据：' +
                (source.target.kind === 'spec' ? source.target.target.write.path : source.target.write.path),
            ),
          );
      }
      for (const wing of wings)
        if (wing.id && csv('wings', wing.id)?.value.state !== 'present')
          diagnostics.push(
            problem(
              'wing_missing',
              `${wing.builtin ? 'builtInWings' : 'wings'}[${wing.index}]`,
              '战机甲板 ' + (wing.index + 1) + '：战机联队表中找不到 ' + wing.id,
            ),
          );
      for (const mod of mods)
        if (csv('hullmods', mod.id)?.value.state !== 'present') modProblem('hullmod_missing', mod.id, '船体插件表中找不到 ' + mod.id);
      const remaining = remainingOp(opTotal, opUsed);
      if (Number.isFinite(remaining) && (opUsed !== sum || remaining !== opTotal - opUsed))
        diagnostics.push(problem('op_overflow', 'variantId', `装配点数超出 32 位整数范围，原版显示已用 ${opUsed}，剩余 ${remaining}`));
      if (remaining < 0) diagnostics.push(problem('op_budget', 'variantId', `装配点数超预算：${opUsed}/${opTotal}`));
      for (const [path, count] of [
        ['fluxVents', vents],
        ['fluxCapacitors', capacitors],
      ] as const) {
        const name = path === 'fluxVents' ? '耗散通道' : '幅能寄存器';
        if (!Number.isFinite(count)) diagnostics.push(problem('flux_invalid', path, `无法读取${name}数量，请检查 ${path} 的值。`));
        else if (count > fluxLimit) diagnostics.push(problem('flux_limit', path, `${name}数量超过该舰级的上限 ${fluxLimit}`));
      }
      if (!Number.isFinite(opUsed)) diagnostics.push(problem('op_source', 'variantId', '无法计算装配点数，请检查船体和各项装备的点数'));
      return {
        key,
        role,
        id: schemaStringValue(variant.variantId),
        name: [schemaStringValue(fieldValue('name')), schemaStringValue(variant.displayName)].filter(Boolean).join(' · '),
        source: record.source?.path ?? (record.target.kind === 'spec' ? record.target.target.write.path : record.target.write.path),
        editable: !record.source || record.source.source === 'mod',
        hull,
        spec,
        weapons,
        bayCount,
        wings,
        mods,
        stats,
        fields,
        allStats: [...stats, ...fields],
        opUsed,
        opTotal,
        opSource,
        capacity,
        dissipation,
        shieldFlux,
        vents,
        capacitors,
        fluxLimit,
        diagnostics,
        modules: [],
      };
    });
  const byKey = new Map(variants.map((variant) => [variant.key, variant]));
  for (const variant of variants) {
    const modules = data.get(variant.key)!.modules;
    const order = variantOrder(records.get(variant.key), 'modules', modules);
    const positions = new Map<string, number>();
    if (Array.isArray(modules))
      modules.forEach((item, index) => {
        if (!isRowData(item)) return;
        const [selected, ...ignored] = sortVariantSlots(orderedEntries(item, order[index]));
        if (!selected) return;
        positions.set(selected[0], index);
        for (const [slot] of ignored)
          variant.diagnostics.push({
            severity: 'warning',
            code: 'variant.module_ignored',
            path: `modules[${index}][${JSON.stringify(slot)}]`,
            message: `同一项里写了多个模块。原版只使用槽位 ${selected[0]}，忽略槽位 ${slot}。`,
          });
      });
    for (const module of variant.hull.modules) {
      const index = positions.get(module.slotId);
      const child = byKey.get(module.variantKey),
        slot = variant.weapons.find((item) => item.slot.id === module.slotId)?.slot;
      if (child && slot) variant.modules.push({ slot, variant: child });
      else
        variant.diagnostics.push({
          severity: 'warning',
          code: 'variant.module_missing',
          path: `modules${index === undefined ? '' : '[' + index + ']'}[${JSON.stringify(module.slotId)}]`,
          message: `找不到模块槽位 ${module.slotId} 或它使用的装配`,
        });
    }
  }
  return {
    kind: 'variant',
    heading: variants[0]?.fields.slice(0, 1) ?? [],
    allStats: variants.flatMap((variant) => variant.allStats),
    variants,
    resources: variants.flatMap((variant) => [
      ...(variant.hull.sprite ? [variant.hull.sprite] : []),
      ...variant.weapons.flatMap((weapon) => weapon.layers.map((layer) => layer.resource)),
      ...variant.wings.flatMap((wing) => (wing.resource ? [wing.resource] : [])),
      ...variant.mods.flatMap((mod) => (mod.icon ? [mod.icon] : [])),
    ]),
  };
}

export function variantPreviewInputs(_snapshot: JointEditSnapshot, values: Record<string, JointValue>): RowData[] {
  return Object.entries(values).map(([key, value]) => {
    const data = jointObject(value);
    const weapons = variantWeaponGroups(data)
      .flatMap((group) => Object.entries(isRowData(group.weapons) ? group.weapons : {}))
      .sort(([left], [right]) => left.localeCompare(right));
    const mods = [
      ...new Set(
        ['hullMods', 'permaMods', 'sMods']
          .flatMap((field) => (Array.isArray(data[field]) ? data[field] : []))
          .filter((id): id is string => typeof id === 'string'),
      ),
    ].sort();
    return {
      record: key,
      variantId: data.variantId ?? null,
      hullId: data.hullId ?? null,
      modules: data.modules ?? null,
      weapons,
      wings: data.wings ?? null,
      hullmods: mods,
    };
  });
}
