import type { JointEditSnapshot, JointValue, ResourceRef, JointHull, DeepReadonly, RowData, FieldProblem } from '@/shared/types';
import type { ImmersiveField, ImmersiveStat } from '../fields';
import { jointObject } from '@/domain/joint-edit';
import { hullDataIndex, hullFieldInputs, hullFieldValue, hullNumberSource, hullNumberNote } from '../hull-fields';
import { immersiveSourceRecords } from '../source-records';
import { readCsvGameValue } from '@/domain/schema/csv-game-values';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { schemaStringValue } from '@/domain/schema/schema-values';
import { csvFieldSchema, parseCsvValue } from '@/domain/schema/csv-value-validation';
import { getSchema } from '@/domain/schema/config-schema-registry';
import { designTypeColor } from '../design-type';
import type { TextRun } from '@/domain/fonts/font.types';
export interface ImmersiveShipPanelInput {
  hull: JointHull;
  name: string;
  capacity: number;
  dissipation: number;
  shieldFlux: number;
  opUsed: number;
  opTotal: number;
  weapons: DeepReadonly<Array<{ id: string; name: string; builtin: boolean }>>;
  wings: DeepReadonly<Array<{ id: string; name: string; index: number; builtin: boolean }>>;
  mods: DeepReadonly<Array<{ name: string; category: 'builtin' | 'normal' | 'permanent' | 's'; strengthened: boolean }>>;
  diagnostics: readonly FieldProblem[];
}

export interface ShipImmersivePanel {
  kind: 'ship';
  heading: ImmersiveStat[];
  description: ImmersiveStat;
  logistics: ImmersiveStat[][];
  combat: ImmersiveStat[];
  system: ImmersiveStat;
  systemDescription: string;
  mounts: string;
  mountRuns: TextRun[];
  armaments: string;
  armamentRuns: TextRun[];
  hullmods: string;
  sprite: ResourceRef | null;
  hullSize: string;
  allStats: ImmersiveStat[];
  equipment: Array<{ label: string; text: string; runs?: TextRun[] }>;
  notes: string[];
}

const HULL_SIZE_LABELS: Record<string, string> = {
  FIGHTER: '战机',
  FRIGATE: '护卫舰',
  DESTROYER: '驱逐舰',
  CRUISER: '巡洋舰',
  CAPITAL_SHIP: '主力舰',
};
const SIZE_LABELS: Record<string, string> = { SMALL: '小型', MEDIUM: '中型', LARGE: '大型' };
const MOUNT_LABELS: Record<string, string> = {
  BALLISTIC: '实弹',
  ENERGY: '能量',
  MISSILE: '导弹',
  HYBRID: '混合',
  COMPOSITE: '复合',
  SYNERGY: '协同',
  UNIVERSAL: '通用',
};
const format = (value: number) =>
  Number.isFinite(value) ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, useGrouping: false }).format(value) : '无有效值';

export function projectShipPanel(
  snapshot: JointEditSnapshot,
  values: Record<string, JointValue>,
  preview: JointEditSnapshot | null = snapshot,
  variant?: ImmersiveShipPanelInput,
): ShipImmersivePanel {
  const graph = preview ?? snapshot;
  const find = (key: string | undefined) => graph.records.find((record) => record.key === key);
  const effectiveHull = variant?.hull ?? graph.hull;
  const sources = effectiveHull
    ? {
        spec: find(effectiveHull.hullKey)!,
        csv: find(effectiveHull.displayBindings.csv)!,
        description: find(effectiveHull.displayBindings.description),
      }
    : immersiveSourceRecords(snapshot);
  const indexed = hullDataIndex(graph.records, values);
  const data = (key: string | undefined) => (key ? indexed.get(key)! : {});
  const csv = data(sources.csv.key);
  const spec = data(sources.spec.key);
  const desc = data(sources.description?.key);
  const value = (key: string) => {
    const binding = effectiveHull?.fields[key];
    return binding ? hullFieldValue(binding, indexed) : csv[key];
  };
  const columns = getCsvColumnSchemas('ships');
  function csvField(key: string, label?: string): ImmersiveField {
    const column = columns.find((column) => column.key === key) ?? { key, control: 'number' as const, valueType: 'float' as const };
    return {
      id: 'csv/' + key,
      recordKey: sources.csv.key,
      column,
      schema: { ...csvFieldSchema(column), label: label ?? column.label ?? key },
    };
  }
  function csvFields(key: string, label?: string): ImmersiveField[] {
    const base = csvField(key, label),
      inputs = effectiveHull?.fields[key];
    return inputs ? hullFieldInputs(inputs, key, base.schema.label!) : [base];
  }
  function numberSource(key: string) {
    const inputs = effectiveHull?.fields[key] ?? [{ recordKey: sources.csv.key, path: key }];
    return hullNumberSource(inputs, indexed, key === 'repair %/day' ? 'cr %/day' : key, sources.csv.key, schemaStringValue(spec.hullSize));
  }
  function numeric(key: string, label: string, fallback: number, unit = '', tone: ImmersiveStat['tone'] = 'highlight'): ImmersiveStat {
    const raw = schemaStringValue(value(key));
    const source = numberSource(key);
    const amount = number(key, fallback, source);
    const fields = csvFields(key, label);
    return {
      id: key,
      label,
      display: Number.isFinite(amount) ? format(amount) + unit : '无有效值',
      fields,
      tone,
      formula: hullNumberNote(source, find(source?.input.recordKey)),
      diagnostic: raw.trim()
        ? Number.isFinite(amount)
          ? undefined
          : `${key} 不是有效数字`
        : `${key} 缺失，显示原版默认值 ${source?.reading?.value ?? fallback}`,
    };
  }
  function number(key: string, fallback: number, source = numberSource(key)): number {
    if (variant && key === 'max flux') return variant.capacity;
    if (variant && key === 'flux dissipation') return variant.dissipation;
    const loaded = source?.reading;
    if (loaded?.status === 'loaded' || (loaded?.status === 'default' && !source?.raw.trim())) return loaded.value!;
    // An unfinished field stays visible as an input error. Its source note also explains the game's fallback.
    return sourceNumber(key, value(key), fallback);
  }
  function sourceNumber(key: string, content: unknown, fallback: number): number {
    const raw = schemaStringValue(content);
    if (!raw.trim()) return fallback;
    const parsed = parseCsvValue(columns.find((column) => column.key === key) ?? { key, control: 'number', valueType: 'float' }, raw);
    return parsed.kind === 'value' && typeof parsed.value === 'number' ? parsed.value : NaN;
  }
  const heading: ImmersiveStat[] = [
    {
      id: 'name',
      label: '舰船名称',
      display: variant?.name || schemaStringValue(value('name')) || '未命名舰船',
      fields: csvFields('name'),
    },
    {
      id: 'designation',
      label: '定位',
      display: schemaStringValue(value('designation')) || '未提供定位',
      fields: csvFields('designation'),
    },
    {
      id: 'tech/manufacturer',
      label: '设计类型',
      display: schemaStringValue(value('tech/manufacturer')) || 'Common',
      fields: csvFields('tech/manufacturer'),
    },
  ];
  const description: ImmersiveStat = {
    id: 'description',
    label: '舰船描述',
    display: schemaStringValue(desc.text1) || '描述未提供',
    tone: 'normal',
    fields: sources.description
      ? [1, 2, 3, 4, 5].map((index) => ({
          id: 'description/text' + index,
          recordKey: sources.description!.key,
          schema: { key: 'text' + index, label: index === 1 ? '主描述 text1' : `描述段落 text${index}`, type: 'text' },
        }))
      : [],
  };
  let prefix = '';
  for (const [index, key] of (effectiveHull?.skinKeys ?? []).entries()) {
    const skin = data(key);
    if (skin.descriptionPrefix !== undefined) prefix = schemaStringValue(skin.descriptionPrefix);
    description.fields.push(
      {
        id: 'skin/' + index + '/descriptionId',
        recordKey: key,
        inheritOnEmpty: true,
        handoff: true,
        schema: { key: 'descriptionId', type: 'enum', source: 'csv:descriptions.id', label: '皮肤描述 ID (留空时使用皮肤 ID)' },
      },
      {
        id: 'skin/' + index + '/descriptionPrefix',
        recordKey: key,
        inheritOnEmpty: true,
        schema: { key: 'descriptionPrefix', type: 'text', label: '皮肤描述前缀 (留空继承)' },
      },
    );
  }
  if (prefix) description.display = prefix + '\n\n' + description.display;
  const recovery = numeric('supplies/rec', '战备恢复成本 (补给)', 0);
  const peak = numeric('peak CR sec', '峰值时间', 9999999, ' 秒');
  if (number('CR loss/sec', 0) <= 0) peak.display = '无限';
  for (const field of csvFields('CR loss/sec', '每秒战备值衰减')) peak.fields.push(field);
  peak.formula += '\n原版在每秒战备值衰减小于等于零时显示无限峰值时间。';
  const crew: ImmersiveStat = {
    id: 'crew',
    label: '船员配额',
    display: `${format(number('min crew', 1))} / ${format(number('max crew', 1))}`,
    fields: [...csvFields('min crew'), ...csvFields('max crew')],
    tone: 'crew',
  };
  const hull: ImmersiveStat = {
    id: 'hullSize',
    label: '船体级别',
    display: HULL_SIZE_LABELS[schemaStringValue(spec.hullSize)] ?? (schemaStringValue(spec.hullSize) || '未提供'),
    fields: [
      {
        id: 'spec/hullSize',
        recordKey: sources.spec.key,
        schema: getSchema('spec-ship')!
          .sections!.flatMap((section) => section.fields)
          .find((field) => field.key === 'hullSize')!,
      },
    ],
  };
  const hullOrdinal =
    { DEFAULT: 0, FIGHTER: 1, FRIGATE: 2, DESTROYER: 3, CRUISER: 4, CAPITAL_SHIP: 5 }[schemaStringValue(spec.hullSize)] ?? 2;
  const sensorKey =
    { DESTROYER: 'baseSensorDestroyer', CRUISER: 'baseSensorCruiser', CAPITAL_SHIP: 'baseSensorCapital' }[
      schemaStringValue(spec.hullSize)
    ] ?? 'baseSensorFrigate';
  const referenceSettings = (preview ?? snapshot).referenceSettings;
  const sensorValue = referenceSettings.values[sensorKey];
  const sensor = (id: string, label: string): ImmersiveStat => ({
    id,
    label,
    display: typeof sensorValue === 'number' ? format(sensorValue) : '未找到设置',
    fields: hull.fields,
    formula: `${sensorKey} · ${referenceSettings.versions.map((version) => version.path).join(' → ')}`,
    diagnostic: typeof sensorValue === 'number' ? undefined : '找不到该舰级的传感器设置 ' + sensorKey,
  });

  const settingArrayNumber = (key: string, fallback: number) => {
    const values = referenceSettings.values[key];
    return Array.isArray(values) ? Math.trunc(Number(values[hullOrdinal - 2] ?? fallback)) : fallback;
  };
  const defaultParts = () =>
    Math.max(
      1,
      Math.round(number('base value', 100) / Number(referenceSettings.values.defaultDModRepairPartsBaseValueDivisor)),
      settingArrayNumber('minDModRepairCostInParts', 1),
    );
  const fixedParts = readCsvGameValue('ships', 'parts/dmod', schemaStringValue(csv['parts/dmod']));
  let partsExplicit = fixedParts.status !== 'conditional';
  let parts = fixedParts.value ?? NaN;
  let salaryMult = sourceNumber('salMult', csv.salMult, 1);
  let monthlySupplies = sourceNumber('supplies/mo', csv['supplies/mo'], 0);
  const automaticSalary = () => Math.round(settingArrayNumber('shipSalaryBySize', 100) * monthlySupplies * salaryMult);
  const fixedSalary = readCsvGameValue('ships', 'salary', schemaStringValue(csv.salary));
  let salary = fixedSalary.status === 'conditional' ? automaticSalary() : (fixedSalary.value ?? NaN);
  // Skin salaries remain inherited until maintenance or the multiplier is overridden.
  for (const key of effectiveHull?.skinKeys ?? []) {
    const skin = data(key);
    if (skin['parts/dmod'] !== undefined) {
      parts = sourceNumber('parts/dmod', skin['parts/dmod'], NaN);
      if (!partsExplicit) parts = Math.max(1, parts);
      partsExplicit = true;
    }
    if (skin.suppliesPerMonth !== undefined) monthlySupplies = sourceNumber('supplies/mo', skin.suppliesPerMonth, NaN);
    if (skin.salMult !== undefined) salaryMult = sourceNumber('salMult', skin.salMult, NaN);
    if (schemaStringValue(skin.salary).trim()) salary = sourceNumber('salary', skin.salary, NaN);
    else if (skin.suppliesPerMonth !== undefined || skin.salMult !== undefined) salary = automaticSalary();
  }
  if (!partsExplicit) parts = defaultParts();
  const economicStat = (key: string, label: string, amount: number, formula: string): ImmersiveStat => {
    const stat = numeric(key, label, amount);
    stat.display = format(amount);
    stat.formula = [stat.formula, formula].filter(Boolean).join('\n');
    stat.diagnostic = Number.isFinite(amount) ? undefined : '请检查填写的数值和游戏设置';
    return stat;
  };
  const logistics = [
    [
      numeric('CR to deploy', '作战后消耗的战备值 (CR)', 25, '%', 'normal'),
      numeric(
        Object.hasOwn(csv, 'cr %/day') || !Object.hasOwn(csv, 'repair %/day') ? 'cr %/day' : 'repair %/day',
        '战备恢复速率 (每天)',
        30 - hullOrdinal * 5,
        '%',
        'normal',
      ),
      recovery,
      { ...recovery, id: 'deployment-points', label: '部署点数', formula: '部署点数取自 supplies/rec，不计船体插件的效果。' },
      peak,
      crew,
      hull,
      numeric('ordnance points', '装配点数', 0),
      numeric('fleet pts', '舰队点数', 0),
      numeric('base value', '基础价值', 0),
      numeric('fighter bays', '战机甲板数量', 0),
    ],
    [
      numeric('supplies/mo', '维护消耗 (补给/月)', 0),
      economicStat(
        'parts/dmod',
        '单项损伤修复零件',
        parts,
        '已填写修复费用时，使用船体或皮肤中指定的值。否则用基础价值除以 defaultDModRepairPartsBaseValueDivisor，四舍五入后取该结果与舰级最低费用中的较大值。',
      ),
      economicStat(
        'salary',
        '基础船员月薪 (星币)',
        salary,
        '月薪 = 舰级工资系数 × 每月维护补给 × 工资倍率，结果四舍五入。直接填写月薪时使用填写的值。皮肤只改维护消耗或倍率时，按公式重新计算。',
      ),
      economicStat('salMult', '船员工资倍率', salaryMult, '工资倍率默认为 1。多层皮肤都填写了倍率时，使用最后一层填写的值。'),
      numeric('cargo', '载货量', 0),
      numeric('max crew', '最大载员', 1, '', 'crew'),
      numeric('min crew', '必要船员', 1, '', 'crew'),
      numeric('fuel', '燃料容量', 0, '', 'fuel'),
      numeric('max burn', '最大宇宙航速', 4),
      numeric('fuel/ly', '燃料消耗 (光年)', 0),
      sensor('sensor-profile', '传感器截面'),
      sensor('sensor-strength', '探测范围'),
    ],
  ];
  const shieldType = schemaStringValue(value('shield type')) || 'NONE';
  const defense: ImmersiveStat = {
    id: 'shield type',
    label: '防御方式',
    display: { NONE: '无', FRONT: '前盾', OMNI: '全盾', PHASE: '相位线圈' }[shieldType] ?? shieldType,
    fields: [...csvFields('shield type'), ...csvFields('defense id')],
  };
  const defenseStats: ImmersiveStat[] =
    shieldType === 'PHASE'
      ? [
          {
            id: 'phase cost',
            label: '相位线圈激活',
            display: format(number('phase cost', 0) * number('max flux', 10)),
            fields: [...csvFields('phase cost'), ...csvFields('max flux')],
            formula: '相位线圈激活 = phase cost × max flux',
          },
          {
            id: 'phase upkeep',
            label: '相位线圈维持 (幅能/秒)',
            display: format(number('phase upkeep', 0) * number('max flux', 10)),
            fields: [...csvFields('phase upkeep'), ...csvFields('max flux')],
            formula: '相位线圈维持 (幅能/秒) = phase upkeep × max flux',
          },
        ]
      : shieldType === 'NONE'
        ? []
        : [
            numeric('shield arc', '护盾角度', 30, '°'),
            {
              id: 'shield upkeep',
              label: '护盾维持 (幅能/秒)',
              display: format(variant ? variant.shieldFlux : number('shield upkeep', 0) * number('flux dissipation', 1)),
              fields: [...csvFields('shield upkeep'), ...csvFields('flux dissipation')],
              formula: '护盾维持 (幅能/秒) = shield upkeep × flux dissipation',
            },
            numeric('shield efficiency', '护盾效率 (幅能/伤害)', 1),
          ];
  const armor = numeric('armor rating', '装甲值', 0);
  const combat = [
    numeric('hitpoints', '船体结构值', 1),
    armor,
    defense,
    ...defenseStats,
    numeric('max flux', '幅能容量', 10),
    numeric('flux dissipation', '幅能耗散', 1),
    numeric('max speed', '最高航速', 10),
  ];
  const references = preview?.records ?? [];
  const systemRecord = references.find((record) => record.key === (variant?.hull.displayBindings.system ?? preview?.bindings.system));
  const systemId = systemRecord?.target.kind === 'spec' ? systemRecord.target.target.id : schemaStringValue(value('system id'));
  const systemCsv = references.find(
    (record) => record.target.kind === 'csv' && record.target.table === 'shipSystems' && record.target.identity.id === systemId,
  );
  const systemDescriptionId = schemaStringValue(data(systemRecord?.key).descriptionId) || systemId;
  const systemDesc = references.find(
    (record) =>
      record.target.kind === 'csv' &&
      record.target.table === 'descriptions' &&
      record.target.identity.id === systemDescriptionId &&
      record.target.identity.type === 'SHIP_SYSTEM',
  );
  const system: ImmersiveStat = {
    id: 'system',
    label: '战术系统',
    display: schemaStringValue(jointObject(systemCsv?.value).name) || systemId || '无',
    fields: csvFields('system id'),
    diagnostic: systemId && !systemCsv?.source ? `找不到战术系统 ${systemId}` : undefined,
  };
  const systemText = jointObject(systemDesc?.value);
  const mountCounts = new Map<string, number>();
  const slots = effectiveHull?.slots ?? (Array.isArray(spec.weaponSlots) ? spec.weaponSlots : []);
  for (const slot of slots) {
    const data = jointObject({ state: 'present', value: slot });
    const type = schemaStringValue(data.type);
    if (!MOUNT_LABELS[type]) continue;
    const key = `${SIZE_LABELS[schemaStringValue(data.size)] ?? schemaStringValue(data.size)}${MOUNT_LABELS[type]}`;
    mountCounts.set(key, (mountCounts.get(key) ?? 0) + 1);
  }
  const weapons = effectiveHull?.builtInWeapons ?? spec.builtInWeapons;
  const weaponCounts = new Map<string, number>();
  if (weapons && typeof weapons === 'object' && !Array.isArray(weapons))
    for (const id of Object.values(weapons)) {
      const value = schemaStringValue(id);
      weaponCounts.set(value, (weaponCounts.get(value) ?? 0) + 1);
    }
  const weaponNames = new Map(
    references.flatMap((record) =>
      record.target.kind === 'csv' && record.target.table === 'weapons'
        ? ([[record.target.identity.id, schemaStringValue(jointObject(record.value).name)]] as Array<[string, string]>)
        : [],
    ),
  );
  const mods = effectiveHull?.builtInMods ?? (Array.isArray(spec.builtInMods) ? spec.builtInMods : []);
  const hullmods = mods.map((value) => {
    const id = schemaStringValue(value);
    const record = references.find(
      (record) => record.target.kind === 'csv' && record.target.table === 'hullmods' && record.target.identity.id === id,
    );
    const data = jointObject(record?.value);
    return schemaStringValue(data.name) || id;
  });
  const allStats = [...heading, description, ...logistics.flat(), ...combat, system];
  for (const entry of heading.slice(0, 2)) entry.font = 'ship-title';
  heading[2]!.inline = true;
  heading[2]!.displayRuns = [{ text: heading[2]!.display, color: designTypeColor(preview ?? snapshot, heading[2]!.display) }];
  peak.gapBefore = true;
  hull.gapBefore = true;
  const panel: ShipImmersivePanel = {
    kind: 'ship',
    heading,
    description,
    logistics,
    combat,
    system,
    systemDescription: schemaStringValue(systemText.text3) || schemaStringValue(systemText.text1) || '系统说明未提供',
    mounts: [...mountCounts].map(([name, count]) => `${count}× ${name}`).join('，') || '无',
    mountRuns: [...mountCounts].flatMap(([name, count], index) => [
      ...(index ? [{ text: '，', color: '#dcdcdc' }] : []),
      { text: `${count}× `, color: '#ffd200' },
      { text: name, color: '#dcdcdc' },
    ]),
    armaments: [...weaponCounts].map(([id, count]) => `${count}× ${weaponNames.get(id) || id}`).join('，') || '无',
    armamentRuns: [...weaponCounts].flatMap(([id, count], index) => [
      ...(index ? [{ text: '，', color: '#dcdcdc' }] : []),
      { text: `${count}× `, color: '#ffd200' },
      { text: weaponNames.get(id) || id, color: '#dcdcdc' },
    ]),
    hullmods: hullmods.join('，') || '无',
    sprite: effectiveHull ? effectiveHull.sprite : (sources.spec.resourceRefs.sprite ?? null),
    hullSize: schemaStringValue(spec.hullSize),
    allStats,
    equipment: [],
    notes: variant ? ['数值按基础配置计算，不计船体插件的效果。', ...variant.diagnostics.map((issue) => issue.message)] : [],
  };
  panel.equipment = [
    { label: '安装槽位', text: panel.mounts, runs: panel.mountRuns },
    { label: '军备详情', text: panel.armaments, runs: panel.armamentRuns },
    { label: '船体插件', text: panel.hullmods },
  ];
  if (variant) {
    const op = logistics[0]!.find((stat) => stat.id === 'ordnance points')!;
    op.label = '已用/总装配点数';
    op.display = `${format(variant.opUsed)} / ${format(variant.opTotal)}`;
    for (const stat of combat) {
      if (stat.id === 'max flux') stat.formula += '\n船体基础幅能容量 + 幅能寄存器 × fluxPerCapacitor';
      if (stat.id === 'flux dissipation') stat.formula += '\n船体基础幅能耗散 + 耗散通道 × dissipationPerVent';
    }
    const weaponCounts = new Map<string, number>();
    for (const weapon of variant.weapons.filter((weapon) => weapon.id)) {
      const name = weapon.name + (weapon.builtin ? ' (内置)' : '');
      weaponCounts.set(name, (weaponCounts.get(name) ?? 0) + 1);
    }
    panel.equipment = [
      panel.equipment[0]!,
      { label: '军备详情', text: [...weaponCounts].map(([name, count]) => `${count}× ${name}`).join('，') || '无' },
      {
        label: '战机联队',
        text:
          variant.wings
            .filter((wing) => wing.id)
            .map((wing) => `${wing.name} (战机甲板 ${wing.index + 1}${wing.builtin ? '，内置' : ''})`)
            .join('，') || '无',
      },
      {
        label: '船体插件',
        text:
          variant.mods
            .map(
              (mod) =>
                `${mod.name} (${{ builtin: '内置', normal: '普通', permanent: '永久', s: 'S 插件' }[mod.category]}${mod.strengthened ? '，内置 S 强化' : ''})`,
            )
            .join('，') || '无',
      },
    ];
  }
  return panel;
}

export function shipPreviewInputs(snapshot: JointEditSnapshot, values: Record<string, JointValue>): RowData {
  const csv = jointObject(values[immersiveSourceRecords(snapshot).csv.key]);
  const references = snapshot.records
    .filter((record) => record.target.kind === 'spec')
    .map((record) => {
      const data = jointObject(values[record.key] ?? record.value);
      return {
        record: record.key,
        hullId: data.hullId ?? null,
        baseHullId: data.baseHullId ?? null,
        skinHullId: data.skinHullId ?? null,
        descriptionId: data.descriptionId ?? null,
        builtInWeapons: data.builtInWeapons ?? null,
        builtInMods: data.builtInMods ?? null,
        builtInWings: data.builtInWings ?? null,
        weaponSlotChanges: data.weaponSlotChanges ?? null,
        removeWeaponSlots: data.removeWeaponSlots ?? null,
      };
    });
  return { systemId: csv['system id'] ?? null, shieldType: csv['shield type'] ?? null, defenseId: csv['defense id'] ?? null, references };
}
