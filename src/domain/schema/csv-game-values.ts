import type { CsvTableKey } from '@/shared/types';
import { gameInt32, loadedEquipmentOp, readGameDouble, readGameInt32 } from './game-number';

export interface CsvGameReading {
  value: number | null;
  status: 'loaded' | 'default' | 'invalid' | 'conditional' | 'unused' | 'unknown';
  rule: string;
  op?: number;
}

interface Rule {
  format: 'integer' | 'float' | 'integerFloat';
  fallback?: number;
  note?: string;
}

const integer = (fallback?: number, note?: string): Rule => ({ format: 'integer', fallback, note });
const float = (fallback?: number, note?: string): Rule => ({ format: 'float', fallback, note });
const integerFloat = (fallback: number, note?: string): Rule => ({ format: 'integerFloat', fallback, note });
const cost = integer(undefined, '按对应舰体等级计费。战机和默认舰体固定 2 点，内置和永久安装免收。');
const price = float(undefined, '留空时跳过此项。');
const stack = integer();
const phase = float(0, '倍率按最大幅能换算。');

// The game loaders choose their own defaults and storage types independently of the CSV editor's validation schema.
const rules: Partial<Record<CsvTableKey, Record<string, Rule>>> = {
  ships: {
    'fleet pts': integer(0),
    hitpoints: integerFloat(1),
    'armor rating': integerFloat(0, '装甲最低为 1。'),
    'max flux': integerFloat(10),
    'flux dissipation': integerFloat(1),
    'ordnance points': integer(0),
    'fighter bays': integer(0),
    'max speed': integerFloat(10),
    acceleration: integerFloat(10),
    deceleration: integerFloat(10),
    'max turn rate': float(10),
    'turn acceleration': float(10),
    mass: float(),
    'shield arc': float(30),
    'shield upkeep': float(0, '倍率按幅能耗散换算。'),
    'shield efficiency': float(1),
    'phase cost': phase,
    'phase upkeep': phase,
    'min crew': float(1),
    'max crew': float(1),
    cargo: float(0),
    fuel: float(0),
    'fuel/ly': float(0),
    'max burn': float(4),
    'base value': integerFloat(100),
    'cr %/day': float(undefined, '旧表缺少本列时可读 repair %/day。'),
    'CR to deploy': float(25),
    'peak CR sec': float(9999999),
    'CR loss/sec': float(0),
    'supplies/rec': float(0),
    'supplies/mo': float(0),
    salary: integer(),
    salMult: float(1),
    rarity: float(1),
    breakProb: float(0),
    minPieces: float(2),
    maxPieces: float(2),
  },
  weapons: {
    tier: integer(1),
    rarity: float(1),
    'base value': integerFloat(100, '后续乘以设置中的 shipWeaponBaseValueMult。'),
    range: float(250),
    emp: float(0, '旧表缺少本列时读取 flux。'),
    impact: float(0),
    'turn rate': float(0),
    OPs: integerFloat(0),
    ammo: integer(2147483647),
    'ammo/sec': float(0, '旧表缺少本列时读取 reload/sec。'),
    'reload size': float(1),
    'energy/second': float(0),
    chargeup: float(0),
    chargedown: float(0),
    'burst delay': float(0),
    autofireAccBonus: float(0),
    extraArcForAI: float(0),
  },
  wings: {
    tier: integer(0),
    rarity: float(1),
    'fleet pts': integer(0),
    'op cost': float(0),
    range: float(4000),
    attackRunRange: float(4000),
    attackPositionOffset: float(0),
    num: integer(),
    refit: float(),
    'base value': integerFloat(100, '后续乘以设置中的 fighterLPCBaseValueMult。'),
  },
  hullmods: {
    tier: integer(0),
    rarity: float(1),
    'base value': float(1000),
    cost_frigate: cost,
    cost_dest: cost,
    cost_cruiser: cost,
    cost_capital: cost,
  },
  shipSystems: {
    'flux/second': float(0),
    'f/s (base rate)': float(0),
    'f/s (base cap)': float(0),
    'flux/use': float(0),
    'f/u (base rate)': float(0),
    'f/u (base cap)': float(0),
    'cr/u': float(0),
    'max uses': integer(2147483647),
    regen: float(0),
    'charge up': float(0),
    active: float(0),
    down: float(0),
    cooldown: float(0),
  },
  industries: { 'cost mult': float(0), 'build time': float(0), income: float(0), upkeep: float(0), order: integer(10000) },
  skills: { order: float(), tier: integer(1), reqPoints: integer(0), reqPointsPerExtraSkill: integer(0) },
  abilities: {
    activationDays: float(0),
    activationCooldown: float(0),
    durationDays: float(0),
    deactivationDays: float(0),
    deactivationCooldown: float(0),
    musicSuppression: float(0),
    sortOrder: integer(0),
  },
  commodities: {
    'base price': price,
    'sell price mult': float(1, '空白时跳过此项。'),
    'export value': float(),
    utility: float(1),
    'stack size': stack,
    'cargo space': float(0),
    order: float(),
    economyTier: float(0),
    econUnit: float(500),
    iconWidthMult: float(1),
  },
  specialItems: { rarity: float(1), 'base price': price, 'stack size': stack, 'cargo space': float(0), order: float() },
  submarkets: { order: float() },
  marketConditions: { order: float(20) },
};
const beam: Record<string, Rule> = {
  'burst size': float(0, '对于光束武器，正数表示连射持续时间。'),
  'beam speed': float(1400),
  'damage/second': float(0),
};
const projectile: Record<string, Rule> = {
  'burst size': integer(1, '弹体按发数读取。'),
  'energy/shot': float(0),
  'min spread': float(0),
  'max spread': float(0),
  'spread/shot': float(0),
  'spread decay/sec': float(0),
  'proj speed': float(0, '实际速度还取决于弹体类型和游戏设置。'),
  'damage/shot': float(0),
  'launch speed': float(0, '用于导弹。'),
  'proj hitpoints': float(1),
  'flight time': float(1, '用于导弹。'),
};

const formats = {
  integer: '游戏舍去小数部分，按 32 位整数读取',
  float: '游戏按单精度读取数值，末尾几位可能有舍入误差',
  integerFloat: '游戏先舍去小数部分，再把 32 位整数转为单精度数',
};
const hullSizes = ['DEFAULT', 'FIGHTER', 'FRIGATE', 'DESTROYER', 'CRUISER', 'CAPITAL_SHIP'];

function read(rule: Rule, raw: string): CsvGameReading {
  const parsed = rule.format === 'float' ? readGameDouble(raw) : readGameInt32(raw);
  const value = parsed ?? rule.fallback;
  const fallback = rule.fallback === undefined ? '需要填写' : `无法读取时使用 ${rule.fallback}`;
  return {
    value: value === undefined ? null : rule.format === 'integer' ? value : Math.fround(value),
    status: value === undefined ? 'invalid' : parsed === null ? 'default' : 'loaded',
    rule: `${formats[rule.format]}，${fallback}。${rule.note ?? ''}`,
  };
}
function conditional(rule: string): CsvGameReading {
  return { status: 'conditional', value: null, rule };
}
function unused(rule: string): CsvGameReading {
  return { status: 'unused', value: null, rule };
}

export function weaponFieldNeedsSpec(key: string) {
  return Object.hasOwn(beam, key) || Object.hasOwn(projectile, key);
}

function weaponReading(key: string, raw: string, specClass?: string): CsvGameReading {
  const light = Object.hasOwn(beam, key) ? beam[key] : undefined;
  const round = Object.hasOwn(projectile, key) ? projectile[key] : undefined;
  if (specClass === 'beam') return light ? read(light, raw) : unused('光束武器不使用这一列。');
  if (specClass === 'projectile') return round ? read(round, raw) : unused('弹体武器不使用这一列。');
  const options = [light && `光束读作 ${read(light, raw).value}`, round && `弹体读作 ${read(round, raw).value}`];
  return conditional(`请查看武器规格中的 specClass。${options.filter(Boolean).join('，')}。`);
}

// Integer.parseInt accepts signed decimal digits, including BMP decimal scripts, but no whitespace or fractions.
function parts(raw: string): CsvGameReading {
  const rule = '十进制 32 位整数，最低为 1。';
  const decimal = raw.replace(/\p{Decimal_Number}/gu, (digit) => {
    const code = digit.charCodeAt(0);
    if (code <= 57 || digit.length > 1) return digit;
    let start = code;
    while (/\p{Decimal_Number}/u.test(String.fromCharCode(start - 1))) start--;
    return String((code - start) % 10);
  });
  const value = /^[+-]?\d+$/.test(decimal) ? Number(decimal) : NaN;
  return value === gameInt32(value) ? { value: Math.max(1, value), status: 'loaded', rule } : { value: null, status: 'invalid', rule };
}

export function readCsvGameValue(
  table: CsvTableKey,
  key: string,
  raw: string,
  context?: { specClass?: string; hullSize?: string },
): CsvGameReading {
  if (table === 'weapons' && weaponFieldNeedsSpec(key)) return weaponReading(key, raw, context?.specClass);
  if (table === 'ships' && (key === 'salary' || key === 'parts/dmod')) {
    // Java String.isBlank excludes non-breaking spaces.
    if (
      Array.from(raw).every((char) => {
        const code = char.charCodeAt(0);
        return (
          (code >= 9 && code <= 13) ||
          (code >= 28 && code <= 31) ||
          (/^\p{Z}$/u.test(char) && !['\u00a0', '\u2007', '\u202f'].includes(char))
        );
      })
    )
      return conditional(
        key === 'salary' ? '留空时结合舰体等级、设置、月补给和 salMult 计算。' : '留空时结合基础价值、舰体等级和设置计算。',
      );
    if (key === 'parts/dmod') return parts(raw);
  }
  if ((table === 'commodities' || table === 'specialItems') && key === 'base price' && !raw) return unused('留空时跳过基础价格。');
  if (table === 'commodities') {
    if (key === 'sell price mult' && Array.from(raw).every((char) => char.charCodeAt(0) <= 32)) return unused('空白时跳过售价倍率。');
    if (key === 'export value' && !raw)
      return { value: 0, status: 'default', rule: '留空时取 0。填写后，游戏按单精度读取数值，末尾几位可能有舍入误差。' };
  }
  const group = rules[table];
  const rule = group && Object.hasOwn(group, key) ? group[key] : undefined;
  if (!rule) return { status: 'unknown', value: null, rule: '尚不清楚游戏如何读取这一列。' };
  if (table === 'ships' && key === 'cr %/day') {
    const size = hullSizes.indexOf(context?.hullSize ?? '');
    if (size >= 0) return read(float(30 - size * 5, rule.note), raw);
    const value = readGameDouble(raw);
    if (value === null) return conditional('默认值取决于 hullSize，用 30 减去舰体等级序号的 5 倍。');
    return { value: Math.fround(value), status: 'loaded', rule: '游戏按单精度读取数值，默认值取决于舰体等级。' };
  }
  const result = read(rule, raw);
  if (table === 'ships' && key === 'armor rating') result.value = Math.max(1, result.value!);
  if ((table === 'weapons' && key === 'OPs') || (table === 'wings' && key === 'op cost')) {
    result.op = loadedEquipmentOp(result.value!);
    result.rule += '单件装配点数取最近整数，半点向上，最低为 0。';
  }
  if (rule === cost && result.value !== null) result.op = result.value;
  return result;
}
