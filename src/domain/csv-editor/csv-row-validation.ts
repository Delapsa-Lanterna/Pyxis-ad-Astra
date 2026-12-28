import type { CsvDraftRow, CsvTableKey, CsvValidationContext, DeepReadonly, FieldProblem } from '@/shared/types';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { createCsvColumnValidator } from '@/domain/schema/csv-value-validation';
import { readGameNumber } from '@/domain/schema/game-number';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { cell, CSV_SPEC_KINDS, DESCRIPTION_KINDS, isCsvBusinessRow } from '@/shared/lib/starsector';
import { isRowData } from '@/shared/lib/row-data';

interface CheckedRows {
  table: CsvTableKey;
  header: readonly string[];
  context: DeepReadonly<CsvValidationContext> | null;
  deferredSpecs: ReadonlySet<string>;
  rows: readonly CsvDraftRow[];
  byRow: FieldProblem[][];
  issues: FieldProblem[];
}

function unavailable(context: DeepReadonly<CsvValidationContext>, key: string, message: string) {
  const sources = context.excludedSpecs?.[key];
  return sources?.length
    ? `规格 ${JSON.stringify(key.slice(key.indexOf(':') + 1))} 只在 ${sources.join('、')} 中找到。提供规格的 Mod 排在当前 Mod 之后，这份规格在这里无法使用。`
    : message;
}

export function csvRowProblems(
  table: CsvTableKey,
  rows: readonly CsvDraftRow[],
  header: readonly string[],
  context: DeepReadonly<CsvValidationContext> | null,
  deferredSpecs?: ReadonlySet<string>,
): FieldProblem[] {
  return checkCsvRows(table, rows, header, context, deferredSpecs).issues;
}

export function checkCsvRows(
  table: CsvTableKey,
  rows: readonly CsvDraftRow[],
  header: readonly string[],
  context: DeepReadonly<CsvValidationContext> | null,
  deferredSpecs: ReadonlySet<string> = new Set(),
  previous?: CheckedRows,
): CheckedRows {
  const issues: FieldProblem[] = [],
    byRow: FieldProblem[][] = [];
  const result = { table, rows, header: header.slice(), context, deferredSpecs, byRow, issues };
  const definitions = getCsvColumnSchemas(table),
    columns = definitions
      .filter((column) => header.includes(column.key) || column.required)
      .map((column) => ({ column, validate: createCsvColumnValidator(column) })),
    hasName = header.includes('name');
  const add = (severity: FieldProblem['severity'], code: string, path: string, message: string) =>
    issues.push({ severity, code: `csv.${code}`, path, message });
  const business = rows.map((row) => isCsvBusinessRow(row, table));
  if (!business.includes(true)) return result;
  // Self-references depend on all active IDs, even when the referring row did not change.
  const reusable =
    previous &&
    previous.table === table &&
    previous.context === context &&
    stableDeepEqual(previous.header, header) &&
    (!context ||
      !columns.some(({ column }) => column.source === `csv:${table}.id`) ||
      (previous.rows.length === rows.length &&
        rows.every((row, index) => {
          const before = previous.rows[index]!;
          return row === before || (business[index] === isCsvBusinessRow(before, table) && cell(row.data.id) === cell(before.data.id));
        })));
  const noHints: ReadonlySet<string> = new Set();
  let blueprintTags: Set<string> | undefined;
  // Each source membership set is shared by all references in this validation call.
  const referenceValues = new Map<string, Set<string>>();
  function sourceValues(source: string, context: DeepReadonly<CsvValidationContext>) {
    let values = referenceValues.get(source);
    if (!values) {
      values = new Set(
        source === `csv:${table}.id`
          ? rows
              .filter((_, index) => business[index])
              .map((entry) => cell(entry.data.id))
              .concat(context.sources[`external:${source}`]!)
          : context.sources[source]!,
      );
      referenceValues.set(source, values);
    }
    return values;
  }
  for (const column of definitions)
    if ((column.requiredColumn || column.required) && !header.includes(column.key))
      add('error', 'column_missing', column.key, `表头缺少游戏需要的列 ${column.key}。`);
  rows.forEach((row, index) => {
    if (!business[index]) return;
    const data = row.data,
      id = cell(data.id);
    if (reusable && previous.rows[index] === row && previous.deferredSpecs.has(id) === deferredSpecs.has(id)) {
      const retained = previous.byRow[index];
      if (retained) {
        byRow[index] = retained;
        for (const issue of retained) issues.push(issue);
      }
      return;
    }
    const start = issues.length;
    const hints = data.hints
      ? new Set(
          cell(data.hints)
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
        )
      : noHints;
    const text = (key: string) => cell(data[key]),
      num = (key: string) => (text(key).trim() ? (readGameNumber(text(key)) ?? NaN) : 0),
      yes = (key: string) => text(key).toLowerCase() === 'true';
    const problem = (key: string, message: string, severity: FieldProblem['severity'] = 'warning', code = 'relation') =>
      add(severity, code, `${row.rowKey}/${key}`, `第 ${index + 1} 行 / ${key} = ${JSON.stringify(text(key))}：${message}`);
    const hintProblem = (rule: string, message: string) => problem('hints', message, 'warning', `hint.${rule}`);
    const pair = (first: string, second: string, message: string) => {
      if (hints.has(first) && hints.has(second)) hintProblem(`${first}.${second}`, message);
    };
    const reference = (key: string, source: string, severity: FieldProblem['severity']) => {
      if (!context || !text(key)) return;
      if (!sourceValues(source, context).has(text(key)))
        problem(
          key,
          `引用 ${JSON.stringify(text(key))} 在已加载的文件中找不到。`,
          context.complete ? severity : 'warning',
          'reference_missing',
        );
    };
    for (const { column, validate } of columns) {
      const value = text(column.key);
      if (!value && !column.required && column.control !== 'path-image') continue;
      const error = validate(value);
      if (error) {
        problem(column.key, `${error}。`, 'error', 'value_invalid');
        continue;
      }
      if (
        value &&
        column.control === 'number' &&
        ((column.warningMin !== undefined && num(column.key) < column.warningMin) ||
          (column.warningMax !== undefined && num(column.key) > column.warningMax))
      )
        problem(column.key, `当前值 ${value} 超出常用范围，请检查数值和单位。`, 'warning', 'number_range');
      if (column.script && value && context && context.classes[value] !== true)
        problem(
          column.key,
          `脚本类 ${JSON.stringify(value)} 在 Java 源码、class 文件和已声明的 JAR 中都找不到。请检查类名和依赖。`,
          'warning',
          'script_missing',
        );
      if (column.control === 'path-image') {
        if (value && context && context.files[value] !== true)
          problem(
            column.key,
            `图片 ${JSON.stringify(value)} 在已加载的文件中找不到。`,
            context.complete ? 'error' : 'warning',
            'image_missing',
          );
        if (!value) problem(column.key, '未指定图标。请检查游戏中的显示效果。', 'warning', 'image_empty');
      }
      if (column.control === 'reference' && column.source && column.source !== 'csv:variants.variantId' && value)
        reference(
          column.key,
          column.source,
          ['upgrade', 'downgrade', 'faction', 'tech/manufacturer'].includes(column.key) || column.source.startsWith('config:')
            ? 'warning'
            : 'error',
        );
    }
    if (id && id !== id.trim()) problem('id', 'ID 开头或结尾有空白。游戏会把这些空白算进 ID。', 'warning', 'identity_whitespace');
    if (hasName && !text('name') && (table !== 'ships' || !text('designation')))
      problem('name', table === 'ships' ? '名称与定位均为空，请确认显示效果。' : '名称为空，请确认显示效果。', 'warning', 'name_empty');
    const ownKind = CSV_SPEC_KINDS[table];
    const spec = context && ownKind ? context.entities[`${ownKind}:${id}`] : null;
    if (id && context && ownKind && !spec)
      problem(
        'id',
        unavailable(
          context,
          `${ownKind}:${id}`,
          `规格 ${JSON.stringify(id)} 在已加载的文件中找不到。${table === 'skills' ? '保存时请创建或导入关联规格，或检查引用的 Mod。' : '游戏会警告并跳过此行。补上规格后，这一行才能生效。'}`,
        ),
        table === 'skills' && context.complete && !deferredSpecs.has(id) ? 'error' : 'warning',
        'spec_missing',
      );
    if (table === 'ships') {
      for (const [a, b] of [
        ['min crew', 'max crew'],
        ['minPieces', 'maxPieces'],
      ] as const)
        if (text(a) && text(b) && num(a) > num(b)) problem(a, `${a} 大于 ${b}。`, 'warning', 'range_order');
      pair('WEAPONS_FRONT_TO_BACK', 'WEAPONS_BACK_TO_FRONT', '同时设置了两种武器绘制顺序，游戏优先采用 WEAPONS_FRONT_TO_BACK。');
      if (text('shield type') === 'PHASE' && !text('defense id') && text('system id') && text('system id') !== 'phasecloak')
        problem('system id', '相位舰未填写 defense id，游戏会把 system id 改为 phasecloak。', 'warning', 'phase_system');
      if (context && text('codex variant id') && !context.entities[`variant:${text('codex variant id')}`])
        problem(
          'codex variant id',
          unavailable(context, `variant:${text('codex variant id')}`, '找不到要在数据百科中展示的装配。'),
          'warning',
          'codex_variant',
        );
      if (spec) {
        const slots = Array.isArray(spec.weaponSlots) ? spec.weaponSlots.filter(isRowData) : [];
        if (hints.has('PLAY_FIGHTER_OVERLOAD_SOUNDS') && spec.hullSize !== 'FIGHTER')
          hintProblem('PLAY_FIGHTER_OVERLOAD_SOUNDS', '这艘船默认就会播放过载音效。PLAY_FIGHTER_OVERLOAD_SOUNDS 只对战机有用。');
        if (
          hints.has('MISSILE_HARDPOINTS_ROTATE') &&
          !slots.some(
            (slot) =>
              slot.mount === 'HARDPOINT' &&
              ['MISSILE', 'COMPOSITE', 'SYNERGY', 'UNIVERSAL'].includes(cell(slot.type)) &&
              Math.abs(readGameNumber(cell(slot.angle)) ?? NaN) < 90,
          )
        )
          hintProblem('MISSILE_HARDPOINTS_ROTATE', '没有可转动的导弹固定槽。槽位须能安装导弹，且朝向与舰首的夹角小于 90 度。');
        if (hints.has('INDEPENDENT_ROTATION'))
          hintProblem('INDEPENDENT_ROTATION', '只有把这艘船装到另一艘船上作为模块时，独立旋转才会生效。');
        if (hints.has('CARRIER') && num('fighter bays') <= 0 && !slots.some((slot) => slot.type === 'LAUNCH_BAY'))
          hintProblem('CARRIER', '标记为航母，但船体没有自带的甲板或起降口。请检查模块、船体插件或脚本是否提供了甲板。');
      }
    }
    if (table === 'weapons') {
      if (text('min spread') && text('max spread') && num('min spread') > num('max spread'))
        problem('min spread', '最小散布大于最大散布。', 'warning', 'spread_order');
      if (hints.has('PD_ALSO') && !hints.has('PD') && !hints.has('PD_ONLY'))
        hintProblem('PD_ALSO', 'PD_ALSO 需要搭配 PD 或 PD_ONLY。要兼顾对舰和点防御，请搭配 PD。');
      for (const [a, b, message] of [
        ['PD_ONLY', 'PD_ALSO', '即使勾选了 PD_ALSO，PD_ONLY 仍会让武器跳过常规舰船目标。'],
        [
          'RANGE_FROM_TARGETING_OVAL',
          'RANGE_FROM_SHIP_RADIUS',
          'AI 优先按目标轮廓测距。要按舰船半径测距，请取消 RANGE_FROM_TARGETING_OVAL。',
        ],
        ['GROUP_LINKED', 'GROUP_ALTERNATING', '同时指定了默认齐射和交替开火。请保留希望使用的编组方式。'],
        ['IMPORTANT', 'NO_MANUAL_FIRE', '选中 NO_MANUAL_FIRE 后，即使选中 IMPORTANT，自动驾驶通常也不会优先把这组武器交给玩家控制。'],
      ])
        pair(a!, b!, message!);
      const conserve = ['CONSERVE_1', 'CONSERVE_2', 'CONSERVE_3', 'CONSERVE_4', 'CONSERVE_5', 'CONSERVE_ALL'].filter((hint) =>
        hints.has(hint),
      );
      if (conserve.length > 1) hintProblem('CONSERVE_LEVELS', `指定了多种弹药保留量，游戏优先采用 ${conserve[0]}。`);
      if (conserve.length && hints.has('DO_NOT_CONSERVE'))
        hintProblem('DO_NOT_CONSERVE', 'DO_NOT_CONSERVE 会让武器 AI 跳过部分弹药保留判断。');
      if (
        hints.has('SHOW_IN_CODEX') &&
        text('tags')
          .split(',')
          .some((tag) => tag.trim() === 'hide_in_codex')
      )
        hintProblem('SHOW_IN_CODEX', 'hide_in_codex 会隐藏这件武器，即使勾选 SHOW_IN_CODEX 也不会显示在数据百科中。');
      if (spec) {
        const beam = spec.specClass === 'beam',
          missile = spec.type === 'MISSILE';
        if (conserve.length && (beam || !text('ammo') || num('ammo') >= 2147483647))
          hintProblem('CONSERVE_BRANCH', '只有弹药有限的弹体武器才会按这些标记保留弹药。');
        for (const hint of ['DIRECT_AIM', 'MISSILE_SPREAD', 'RESET_BARREL_INDEX_ON_BURST'])
          if (hints.has(hint) && (!missile || (hint === 'RESET_BARREL_INDEX_ON_BURST' && num('burst size') <= 1)))
            hintProblem(hint, !missile ? `${hint} 只对导弹武器生效。` : `${hint} 需要一次连射多枚导弹。请将 burst size 设为大于 1 的值。`);
        const ignored = beam
          ? [
              'damage/shot',
              'energy/shot',
              'min spread',
              'max spread',
              'spread/shot',
              'spread decay/sec',
              'proj speed',
              'launch speed',
              'flight time',
              'proj hitpoints',
            ]
          : ['damage/second', 'beam speed'];
        for (const key of ignored)
          if (num(key) > 0) problem(key, `这件${beam ? '光束' : '弹体'}武器不会用到这一列。`, 'warning', 'branch_field');
        if (!beam && spec.projectileSpecId && context && !context.entities[`projectile:${cell(spec.projectileSpecId)}`])
          problem(
            'id',
            unavailable(
              context,
              `projectile:${cell(spec.projectileSpecId)}`,
              `武器引用的弹体规格 ${JSON.stringify(spec.projectileSpecId)} 未找到。`,
            ),
            context.complete ? 'error' : 'warning',
            'projectile_missing',
          );
      }
    }
    if (table === 'wings' && context && text('variant')) {
      const variant = context.entities[`variant:${text('variant')}`];
      if (!variant)
        problem(
          'variant',
          unavailable(context, `variant:${text('variant')}`, '联队装配未找到。'),
          context.complete ? 'error' : 'warning',
          'variant_missing',
        );
      else {
        const skin = context.entities[`skin:${cell(variant.hullId)}`];
        const hull =
          context.entities[`ship:${cell(variant.hullId)}`] ?? (skin?.hullSize ? skin : context.entities[`ship:${cell(skin?.baseHullId)}`]);
        if (hull && hull.hullSize && hull.hullSize !== 'FIGHTER')
          problem('variant', '这套装配使用的船体不是战机。请检查联队的 variant。', 'warning', 'wing_hull');
      }
    }
    if (table === 'shipSystems') {
      if (yes('noDissipation') && yes('noHardDissipation'))
        problem('noHardDissipation', 'noDissipation 已禁止所有幅能耗散，无需再勾选 noHardDissipation。', 'warning', 'dissipation_flags');
      if (text('max uses') && num('max uses') === 0)
        problem('max uses', '可用次数为 0。请检查脚本是否会增加使用次数。', 'warning', 'uses_zero');
    }
    if (table === 'hullmods') {
      if (yes('hiddenEverywhere') && (yes('unlocked') || num('base value') > 0))
        problem('hiddenEverywhere', '已设为处处隐藏，同时又设置了解锁或售价。请检查是否要让玩家获得这个插件。', 'warning', 'hidden_flags');
      for (const key of ['desc', 'sModDesc']) {
        const error = formatStringError(text(key));
        if (error) problem(key, error, 'error', 'format_invalid');
      }
    }
    if (table === 'industries') {
      for (const key of ['upgrade', 'downgrade'])
        if (id && text(key) === id) problem(key, '升级或降级目标指向自身。', 'warning', 'self_reference');
    }
    if (table === 'skills' && spec && context?.sources[`aptitudeEffect:${cell(spec.governingAptitude)}`]?.includes(id))
      for (const key of ['name', 'description', 'tier', 'reqPoints', 'reqPointsPerExtraSkill'])
        if (['name', 'description'].includes(key) ? text(key) : num(key) > 0)
          problem(key, '这项技能代表整个天赋类别的效果。游戏使用天赋类别里的设置，会忽略这里的值。', 'warning', 'aptitude_override');
    if (table === 'specialItems' && context && text('plugin') === 'com.fs.starfarer.api.campaign.impl.items.GenericSpecialItemPlugin')
      for (const value of text('plugin params')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean))
        if (!sourceValues('csv:industries.id', context).has(value))
          problem(
            'plugin params',
            `通用物品参数中的工业 ${JSON.stringify(value)} 未找到。`,
            'warning',
            'plugin_industry.' + JSON.stringify(value),
          );
    if (table === 'specialItems' && context && text('plugin') === 'com.fs.starfarer.api.campaign.impl.items.MultiBlueprintItemPlugin') {
      blueprintTags ??= new Set(['csv:ships.tags', 'csv:weapons.tags', 'csv:wings.tags'].flatMap((source) => context.sources[source]!));
      for (const tag of text('plugin params')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean))
        if (!blueprintTags.has(tag))
          problem(
            'plugin params',
            `蓝图包标签 ${JSON.stringify(tag)} 在已加载的舰船、武器和联队中都找不到。`,
            'warning',
            'blueprint_tag.' + JSON.stringify(tag),
          );
    }
    if (table === 'simOpponents' && context && text('variant id')) {
      const value = text('variant id');
      if (value.endsWith('_wing')) reference('variant id', 'csv:wings.id', 'error');
      else if (!context.entities[`variant:${value}`])
        problem(
          'variant id',
          unavailable(context, `variant:${value}`, '找不到这套舰船装配。如果要填战机联队，请使用以 _wing 结尾的联队 ID。'),
          context.complete ? 'error' : 'warning',
          'variant_missing',
        );
    }
    if (table === 'descriptions') {
      if ((!id || !text('type')) && ['text1', 'text2', 'text3', 'text4', 'text5'].some((key) => text(key)))
        problem('id', '缺少 id 或 type，游戏会跳过这条描述。请补齐这两列。', 'warning', 'description_identity');
      if (id && text('type') && !['text1', 'text2', 'text3', 'text4', 'text5'].some((key) => text(key)))
        problem('text1', 'text1 到 text5 都为空。这条描述还没有正文。', 'warning', 'description_empty');
      const kinds = DESCRIPTION_KINDS.get(text('type'));
      if (id && kinds && context && !kinds.some((kind) => context.entities[`${kind}:${id}`]))
        problem(
          'id',
          '找不到类型和 ID 都匹配的内容。请检查是否通过 descriptionId 或脚本使用这条描述。',
          'warning',
          'description_reference',
        );
    }
    if (issues.length > start) byRow[index] = issues.slice(start);
  });
  return result;
}

function formatStringError(text: string): string | null {
  let used = 0,
    previous = 0;
  for (let index = 0; index < text.length; index++)
    if (text[index] === '%') {
      const match = /^%(?:(\d+)\$)?([-#+ 0,(<]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/.exec(text.slice(index));
      if (!match) return '无法识别百分号后的格式。要显示一个百分号，请写成 %%。';
      index += match[0].length - 1;
      if (['%', 'n'].includes(match[5]!)) continue;
      const position = match[1] ? Number(match[1]) : match[2]!.includes('<') ? previous : ++used;
      previous = position;
      if (
        position < 1 ||
        position > 10 ||
        !['s', 'S', 'b', 'B', 'h', 'H'].includes(match[5]!) ||
        /[^\-<]/.test(match[2]!) ||
        (match[2]!.includes('-') && !match[3])
      )
        return '游戏只提供 10 个文本参数。请检查占位符的格式和编号，例如 %s 或 %1$s。';
    }
  return null;
}
