import { equipmentOpCost, equipmentOpIssue, immersiveNumber, updateImmersiveField } from '../fields';
import { changeWeaponSpecClass } from '@/domain/entity-write/spec-construction';
import type { JointEditSnapshot, JointValue, ResourceRef, RowData } from '@/shared/types';
import type { ImmersiveField, ImmersiveStat } from '../fields';
import { immersiveSourceRecords } from '../source-records';
import { jointObject } from '@/domain/joint-edit';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { csvFieldSchema } from '@/domain/schema/csv-value-validation';
import { getSchema } from '@/domain/schema/config-schema-registry';
import { schemaStringValue } from '@/domain/schema/schema-values';
import { weaponStatistics, weaponAccuracy, weaponTurnRate, weaponMissileSpeed, weaponMissileTracking } from './weapon-statistics';
import { weaponImageLayers, weaponLoadedMissile } from '@/shared/lib/starsector/weapon-images';
import { designTypeColor } from '../design-type';

export const WEAPON_TYPE_LABELS: Record<string, string> = {
  BALLISTIC: '实弹',
  ENERGY: '能量',
  MISSILE: '导弹',
  HYBRID: '混合',
  COMPOSITE: '复合',
  SYNERGY: '协同',
  UNIVERSAL: '通用',
  SYSTEM: '系统',
  DECORATIVE: '装饰',
};
export const WEAPON_SIZE_LABELS: Record<string, string> = { SMALL: '小型', MEDIUM: '中型', LARGE: '大型' };
const DAMAGE: Record<string, { label: string; armor: number; shield: number }> = {
  KINETIC: { label: '动能', armor: 50, shield: 200 },
  HIGH_EXPLOSIVE: { label: '高爆', armor: 200, shield: 50 },
  ENERGY: { label: '能量', armor: 100, shield: 100 },
  FRAGMENTATION: { label: '破片', armor: 25, shield: 25 },
  OTHER: { label: '其他', armor: 100, shield: 100 },
};
export const weaponDamageLabel = (type: string) => DAMAGE[type]?.label ?? type;
const format = (value: number) =>
  Number.isFinite(value) ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, useGrouping: false }).format(value) : '数值无效';
function customWeaponText(text: string, highlights: string): string {
  if (!highlights) return text;
  const parameters = highlights.split('|').map((value) => value.trim());
  let index = 0;
  return text.replace(/%%|%n|%(?:(\d+)\$)?s/g, (token, position: string | undefined) => {
    if (token === '%%') return '%';
    if (token === '%n') return '\n';
    return parameters[position ? Number(position) - 1 : index++] ?? token;
  });
}
export interface WeaponPanel {
  kind: 'weapon';
  heading: ImmersiveStat[];
  description: ImmersiveStat;
  primary: ImmersiveStat[];
  comparison: Record<string, number>;
  ancillary: ImmersiveStat[];
  primarySettings: ImmersiveStat;
  ancillarySettings: ImmersiveStat;
  branch: ImmersiveStat;
  projectile: ImmersiveStat | null;
  projectileId: string;
  customPrimary: string;
  customPrimaryHL: string;
  customAncillary: string;
  customAncillaryHL: string;
  damageDescription: string;
  damageType: string;
  damageIcon: ResourceRef | null;
  iconLayers: Array<{ resource: ResourceRef; origin: { x: number; y: number } }>;
  mountType: string;
  mountSize: string;
  loadedMissile: { resource: ResourceRef; size: [number, number]; center: [number, number]; offsets: number[]; angles: number[] } | null;
  diagnostic: string;
  allStats: ImmersiveStat[];
}

export function projectWeaponPanel(
  snapshot: JointEditSnapshot,
  values: Record<string, JointValue>,
  preview: JointEditSnapshot | null = snapshot,
): WeaponPanel {
  const sources = immersiveSourceRecords(snapshot),
    csv = jointObject(values[sources.csv.key]),
    spec = jointObject(values[sources.spec.key]),
    description = jointObject(values[sources.description.key]);
  const columns = getCsvColumnSchemas('weapons');
  const cf = (key: string, label = columns.find((column) => column.key === key)?.label ?? key): ImmersiveField => {
    const column = columns.find((column) => column.key === key)!;
    return {
      id: 'csv/' + key,
      recordKey: sources.csv.key,
      column,
      schema: { ...csvFieldSchema(column), label },
    };
  };
  const specFields = getSchema('spec-weapon')!.sections!.flatMap((section) => section.fields);
  const sf = (key: string, label: string): ImmersiveField => ({
    id: 'spec/' + key,
    recordKey: sources.spec.key,
    schema: {
      ...(specFields.find((field) => field.key === key) ??
        getSchema('spec-weapon')!.definitions![key] ??
        getSchema('spec-weapon')!.definitions!.save!.nested!.find((field) => field.key === key))!,
      label,
    },
    optionLabels: {
      ...WEAPON_TYPE_LABELS,
      ...WEAPON_SIZE_LABELS,
      projectile: '弹体 projectile',
      beam: '光束 beam',
      ALTERNATING: '交替',
      ALTERNATING_BURST: '交替连射',
      DUAL: '双发',
      LINKED: '齐射',
      true: '启用',
      false: '关闭',
    },
  });
  const n = (key: string, fallback = 0) => immersiveNumber(csv, key, fallback, 'weapons');
  const association = preview?.records.find((record) => record.key === preview.bindings.projectile);
  const projectile = jointObject(association && (values[association.key] ?? association.value));
  const stats = weaponStatistics(csv, spec, projectile);
  const stat = (id: string, label: string, display: string, fields: ImmersiveField[], formula?: string): ImmersiveStat => ({
    id,
    label,
    display,
    fields,
    formula,
  });
  const num = (key: string, label: string, fallback = 0) => stat(key, label, format(n(key, fallback)), [cf(key, label)]);
  const heading = [
    stat('name', '武器名称', schemaStringValue(csv.name) || '名称未提供', [cf('name')]),
    stat('manufacturer', '设计类型', schemaStringValue(csv['tech/manufacturer']) || 'Common', [cf('tech/manufacturer')]),
  ];
  const desc = stat(
    'description',
    '武器描述',
    schemaStringValue(description.text1) || '描述未提供',
    [1, 2, 3, 4, 5].map((index) => ({
      id: 'description/text' + index,
      recordKey: sources.description.key,
      schema: { key: 'text' + index, label: '描述 text' + index, type: 'text' },
    })),
  );
  const primarySettings = stat('primary-settings', '原始数据显示设置', '编辑', [
    cf('noDPSInTooltip'),
    cf('tags'),
    cf('customPrimary'),
    cf('customPrimaryHL'),
  ]);
  const ancillarySettings = stat('ancillary-settings', '辅助数据显示设置', '编辑', [
    cf('tags'),
    cf('customAncillary'),
    cf('customAncillaryHL'),
  ]);
  const tags = schemaStringValue(csv.tags)
    .split(',')
    .map((tag) => tag.trim());
  const role = stat(
    'role',
    '战术应用',
    schemaStringValue(csv.primaryRoleStr) || schemaStringValue(description.text2) || '未提供',
    [cf('primaryRoleStr'), desc.fields[1]!],
    '优先使用 primaryRoleStr，留空时使用 WEAPON 描述的 text2。',
  );
  const mount = stat(
    'mount',
    '安装类型',
    `${WEAPON_SIZE_LABELS[schemaStringValue(spec.size)] ?? schemaStringValue(spec.size)}，${WEAPON_TYPE_LABELS[schemaStringValue(spec.mountTypeOverride) || schemaStringValue(spec.type)] ?? schemaStringValue(spec.type)}`,
    [sf('size', '尺寸'), sf('type', '武器类型'), sf('mountTypeOverride', '挂载覆盖类型')],
  );
  const cycleFields = [cf('chargeup'), cf('chargedown'), cf('burst size'), cf('burst delay')];
  const shotFields = [cf('damage/shot'), ...cycleFields, sf('barrelMode', '发射模式'), sf('turretOffsets', '炮塔发射点')];
  const beamFields = [cf('damage/second'), ...cycleFields, sf('beamFireOnlyOnFullCharge', '仅满充能开火')];
  const damageFields = stats.beam ? beamFields : shotFields;
  const count = stats.barrels * (spec.interruptibleBurst ? 1 : stats.burst);
  const showCount = count > 1 && stats.ammo > count && count < 1000;
  const submunitions = stats.submunitions;
  const multiplier = submunitions
    ? [count, submunitions.numShots]
        .filter((value) => value > 1)
        .map((value) => ' × ' + format(value))
        .join('')
    : showCount
      ? ' × ' + format(count)
      : '';
  const submunitionSource = submunitions
    ? '请在弹体编辑器中打开 ' +
      schemaStringValue(spec.projectileSpecId) +
      '，修改 behaviorSpec.damage、behaviorSpec.emp 和 behaviorSpec.numShots。'
    : undefined;
  const empSource = submunitions?.emp ?? stats.empSource;
  const cost = equipmentOpCost('weapons', csv);
  const op = stat('OPs', '装配点数', format(cost), [cf('OPs', '装配点数')]);
  op.diagnostic = equipmentOpIssue('weapons', csv, cost);
  const primary = [role, mount, op, num('range', '武器射程', 250)];
  if (!stats.beam || (stats.burstDamage >= 0 && !spec.skipIdleFrameIfZeroBurstDelay) || tags.includes('damage_special'))
    primary.push(
      stat(
        'damage',
        '伤害',
        tags.includes('damage_special')
          ? '特殊'
          : format(stats.beam ? stats.burstDamage : (submunitions?.damage ?? n('damage/shot'))) + (stats.beam ? '' : multiplier),
        submunitions ? [] : damageFields,
        submunitionSource,
      ),
    );
  const noDps = csv.noDPSInTooltip === true || schemaStringValue(csv.noDPSInTooltip).toLowerCase() === 'true';
  if (!noDps)
    primary.push(
      stat(
        'dps',
        '伤害 / 秒',
        format(stats.dps) + (stats.dps !== stats.sustained ? ` (持续 ${format(stats.sustained)})` : ''),
        [...damageFields, cf('ammo'), cf('ammo/sec')],
        stats.beam
          ? '光束伤害按充能、持续、衰减与冷却周期计算；持续光束使用 damage/second。'
          : 'DPS = damage/shot × 发射数量 ÷ (chargeup + chargedown + burst delay × (burst size − 1))。',
      ),
    );
  if (empSource > 0) {
    const burstBeam = stats.beam && stats.burst > 0 && !spec.skipIdleFrameIfZeroBurstDelay;
    primary.push(
      stat(
        'emp',
        stats.beam && !burstBeam ? 'EMP 每秒' : 'EMP 损害',
        format(burstBeam ? (stats.burstDamage * empSource) / n('damage/second') : empSource) + (stats.beam ? '' : multiplier),
        submunitions ? [] : [cf('emp'), ...cycleFields],
        submunitionSource,
      ),
    );
  }
  const fluxFields = [cf('energy/second'), ...(stats.beam ? [] : [cf('energy/shot')]), ...damageFields];
  if (stats.sustainedFlux > 0) {
    if (!noDps)
      primary.push(
        stat(
          'flux-second',
          '幅能 / 秒',
          format(stats.fluxPerSecond) + (stats.dps !== stats.sustained ? ` (持续 ${format(stats.sustainedFlux)})` : ''),
          fluxFields,
          '每秒幅能 = DPS × 幅能／伤害。',
        ),
      );
    if (!stats.beam) primary.push(num('energy/shot', '幅能 / 每发射弹'));
    primary.push(
      stat(
        'flux-damage',
        '幅能 / 伤害',
        format(stats.fluxRatio),
        fluxFields,
        '弹体：充能幅能与整轮射击幅能 ÷ 整轮非 EMP 伤害；光束：使用所属光束周期。',
      ),
    );
  } else primary.push(stat('no-flux', '开火幅能', '不会产生幅能', [cf('energy/shot'), cf('energy/second')]));
  const damageTypeId = Object.hasOwn(DAMAGE, schemaStringValue(csv.type)) ? schemaStringValue(csv.type) : 'OTHER';
  const damageType = DAMAGE[damageTypeId]!;
  const ancillary = [stat('damage-type', '伤害类型', damageType.label, [cf('type')])];
  const overrideStat = (id: string, label: string, computed: string, fields: ImmersiveField[], override: string) =>
    stat(
      id,
      label,
      schemaStringValue(csv[override]) || computed,
      [cf(override), ...fields],
      `填写 ${override} 时显示原文。留空时按原版规则计算等级。`,
    );
  if (projectile.specClass === 'missile') {
    const speed = n('proj speed');
    ancillary.push(
      overrideStat('speed', '飞行速度', weaponMissileSpeed(speed), [cf('proj speed'), cf('launch speed'), cf('flight time')], 'speedStr'),
    );
    ancillary.push(overrideStat('tracking', '追踪能力', weaponMissileTracking(speed, projectile), [cf('proj speed')], 'trackingStr'));
    ancillary.push(num('proj hitpoints', '弹体结构值', 1));
  } else {
    ancillary.push(
      overrideStat(
        'accuracy',
        '精确度',
        stats.beam ? '完美' : weaponAccuracy(n('max spread')),
        [cf('min spread'), cf('max spread'), cf('spread/shot'), cf('spread decay/sec')],
        'accuracyStr',
      ),
    );
    ancillary.push(overrideStat('turn', '转向速度', weaponTurnRate(n('turn rate')), [cf('turn rate')], 'turnRateStr'));
  }
  if (stats.ammo < 2147483647) {
    ancillary.push(
      num(
        'ammo',
        schemaStringValue(spec.type) === 'ENERGY' ? (stats.regen > 0 ? '最大充能量' : '充能') : stats.regen > 0 ? '最大备弹量' : '备弹量',
        2147483647,
      ),
    );
    if (stats.regen > 0) {
      ancillary.push(
        stat(
          'reload-time',
          schemaStringValue(spec.type) === 'ENERGY' ? '秒 / 回充' : '秒 / 重装',
          format(stats.reload / stats.regen) + ' 秒',
          [cf('ammo/sec'), cf('reload size')],
          '装填时间 = reload size ÷ ammo/sec。',
        ),
      );
      ancillary.push(num('reload size', schemaStringValue(spec.type) === 'ENERGY' ? '单次回充量' : '单次装填量', 1));
    }
  }
  if (!stats.beam || stats.burst > 0)
    ancillary.push(
      stat(
        'refire',
        '开火间隔',
        format(stats.refire) + ' 秒',
        cycleFields,
        stats.beam
          ? '光束周期 = chargeup + chargedown + burst size + burst delay。'
          : '弹体使用原版充能、连射与再次射击周期；interruptibleBurst 使用 chargedown。',
      ),
    );
  const branch = stat('branch', '规格分支', schemaStringValue(spec.specClass) || '请选择规格分支', [sf('specClass', '规格分支')]);
  const projectileStat = stats.beam
    ? null
    : stat('projectile', '弹体来源', schemaStringValue(spec.projectileSpecId) || '未填写 ID', [sf('projectileSpecId', '弹体引用')]);
  const hints = Array.isArray(spec.renderHints) ? spec.renderHints : [];
  const layers = weaponImageLayers(
    spec,
    preview?.records.find((record) => record.key === preview.bindings.spec)?.resourceRefs ?? {},
    'turret',
  );
  const standardIds = new Set(['range', 'damage', 'dps', 'emp']);
  const visiblePrimary = tags.includes('no_standard_data') ? primary.filter((stat) => !standardIds.has(stat.id)) : primary;
  const visibleAncillary = tags.includes('no_standard_data') ? [] : ancillary;
  const loadedHint = hints.some((hint) => hint === 'RENDER_LOADED_MISSILES' || hint === 'RENDER_LOADED_MISSILES_UNLESS_HIDDEN');
  const loadedMissile = weaponLoadedMissile(spec, projectile, association?.resourceRefs ?? {}, 'turret');
  heading[0]!.font = 'heading';
  primarySettings.font = 'heading';
  ancillarySettings.font = 'heading';
  branch.font = 'heading';
  heading[1]!.inline = true;
  heading[1]!.displayRuns = [{ text: heading[1]!.display, color: designTypeColor(preview ?? snapshot, heading[1]!.display) }];
  for (const entry of visiblePrimary)
    entry.gapBefore = ['range', 'flux-second', 'no-flux'].includes(entry.id) || (noDps && entry.id === 'energy/shot');
  for (const entry of visibleAncillary) entry.gapBefore = ['speed', 'accuracy', 'ammo', 'refire'].includes(entry.id);
  const customPrimaryHL = schemaStringValue(csv.customPrimaryHL).replaceAll('{x}', '×');
  const customAncillaryHL = schemaStringValue(csv.customAncillaryHL).replaceAll('{x}', '×');
  return {
    kind: 'weapon',
    heading,
    description: desc,
    primary: visiblePrimary,
    comparison: {
      装配点数: cost,
      ...(!tags.includes('no_standard_data')
        ? {
            武器射程: n('range', 250),
            ...(!stats.beam && !tags.includes('damage_special') ? { 单发伤害: stats.damage } : {}),
            ...(!noDps ? { '持续伤害 / 秒': stats.sustained, '持续幅能 / 秒': stats.sustainedFlux } : {}),
          }
        : {}),
    },
    ancillary: visibleAncillary,
    primarySettings,
    ancillarySettings,
    branch,
    projectile: projectileStat,
    projectileId: stats.beam ? '' : schemaStringValue(spec.projectileSpecId),
    customPrimary: customWeaponText(schemaStringValue(csv.customPrimary), customPrimaryHL),
    customPrimaryHL,
    customAncillary: customWeaponText(schemaStringValue(csv.customAncillary), customAncillaryHL),
    customAncillaryHL,
    damageDescription:
      `${damageType.armor}% 对装甲，${damageType.shield}% 对护盾` + (stats.beam || tags.includes('damage_soft_flux') ? '；产生软幅能' : ''),
    damageType: damageTypeId,
    damageIcon: preview?.records.find((record) => record.key === preview.bindings.csv)?.resourceRefs.damageIcon ?? null,
    iconLayers: layers,
    mountType: schemaStringValue(spec.mountTypeOverride) || schemaStringValue(spec.type),
    mountSize: schemaStringValue(spec.size),
    loadedMissile,
    diagnostic:
      stats.diagnostics ||
      (loadedHint && !loadedMissile ? '无法显示已装载的导弹。请检查贴图、尺寸、中心坐标和发射点。' : '') ||
      (!stats.beam && !association?.source ? '找不到弹体数据，以下数值只按现有参数计算。' : ''),
    allStats: [
      ...heading,
      desc,
      ...primary,
      ...ancillary,
      primarySettings,
      ancillarySettings,
      branch,
      ...(projectileStat ? [projectileStat] : []),
    ],
  };
}

export function updateImmersiveWeaponField(...args: Parameters<typeof updateImmersiveField>): Record<string, JointValue> {
  const [, record, field, update] = args;
  const after = updateImmersiveField(...args);
  if (
    record.target.kind === 'spec' &&
    record.target.target.kind === 'weapon' &&
    field.schema.key === 'specClass' &&
    update.kind === 'set' &&
    (update.value === 'projectile' || update.value === 'beam')
  )
    return { ...after, [record.key]: { state: 'present', value: changeWeaponSpecClass(jointObject(after[record.key]), update.value) } };
  return after;
}

export function weaponPreviewInputs(snapshot: JointEditSnapshot, values: Record<string, JointValue>): RowData {
  const records = immersiveSourceRecords(snapshot),
    spec = jointObject(values[records.spec.key]),
    csv = jointObject(values[records.csv.key]);
  return {
    id: spec.id ?? null,
    projectileId: spec.projectileSpecId ?? null,
    specClass: spec.specClass ?? null,
    sprites: Object.fromEntries(Object.entries(spec).filter(([key]) => key.endsWith('Sprite'))),
    damageType: csv.type ?? null,
  };
}
