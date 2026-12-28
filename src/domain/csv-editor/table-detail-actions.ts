import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import type { CsvColumnSchema } from '@/domain/schema/schema.types';
import { cell, rowSpecId } from '@/shared/lib/starsector';
import type { SpecEditorKind, EntityKind, CsvRowRecord, CsvTableKey } from '@/shared/types';
import { isCsvCommentRow } from '@/domain/csv-editor/csv-comment-row';
import { associatedSpecEditorKinds, associatedSpecKind } from '@/domain/csv-editor/associated-specs';
import { specEditorWindowLabel } from '@/domain/spec-editor/spec-editor-definitions';

export function rowScript(row: CsvRowRecord | null | undefined, column?: CsvColumnSchema | null) {
  return row && column?.script && !isCsvCommentRow(row) ? cell(row.data[column.key]).trim() : '';
}
export type TableDetailAction =
  | {
      type: 'script';
      mode: 'open' | 'create';
      sessionId: string;
      modRoot: string;
      rowKey: string;
      table: CsvTableKey;
      column: CsvColumnSchema;
      javaType: string;
    }
  | {
      type: 'wing-navigation';
      destination: 'hull' | 'variant';
      modRoot: string;
      sessionId: string;
      id: string;
      rowKey: string;
      disabled: boolean;
    }
  | { type: 'weapon-fire-preview'; modRoot: string; sessionId: string; id: string }
  | { type: 'immersive-editor'; kind: 'ship' | 'weapon' | 'wing'; modRoot: string; sessionId: string; id: string; rowKey: string }
  | { type: 'text-editor'; modRoot: string; kind: EntityKind; id: string; sessionId: string; title: string }
  | {
      type: 'editor-window';
      kind: SpecEditorKind;
      modRoot: string;
      sessionId: string;
      starsectorRoot: string | null;
      id: string;
    };

export interface TableDetailActionContext {
  modRoot: string;
  sessionId: string;
  starsectorRoot: string | null;
  header?: readonly string[];
}

export function detailActionsForRow(
  context: TableDetailActionContext,
  table: CsvTableKey,
  row: CsvRowRecord | null | undefined,
): TableDetailAction[] {
  if (!row) return [];
  if (isCsvCommentRow(row)) return [];
  const id = rowSpecId(row.data, table);
  if (!id) return [];
  if (table === 'wings')
    return [
      { type: 'immersive-editor', kind: 'wing', modRoot: context.modRoot, sessionId: context.sessionId, id, rowKey: row.rowKey },
      ...(['hull', 'variant'] as const).map((destination): TableDetailAction => ({
        type: 'wing-navigation',
        destination,
        modRoot: context.modRoot,
        sessionId: context.sessionId,
        id,
        rowKey: row.rowKey,
        disabled: !String(row.data.variant ?? '').trim(),
      })),
    ];
  const scripts: TableDetailAction[] = [];
  for (const column of getCsvColumnSchemas(table)) {
    const javaType = rowScript(row, column);
    const create =
      table === 'hullmods' &&
      column.key === 'script' &&
      column.script &&
      (context.header?.includes(column.key) ?? Object.hasOwn(row.data, column.key));
    if (!javaType && !create) continue;
    const target = { sessionId: context.sessionId, modRoot: context.modRoot, table, rowKey: row.rowKey, column, javaType };
    if (javaType) scripts.push({ type: 'script', mode: 'open', ...target });
    if (create) scripts.push({ type: 'script', mode: 'create', ...target });
  }
  if (scripts.length) return scripts;
  const specKind = associatedSpecKind(table);
  const editorActions: TableDetailAction[] = associatedSpecEditorKinds(table).map((kind) => ({
    type: 'editor-window' as const,
    kind,
    modRoot: context.modRoot,
    sessionId: context.sessionId,
    starsectorRoot: context.starsectorRoot,
    id,
  }));
  if (table === 'weapons') editorActions.push({ type: 'weapon-fire-preview', modRoot: context.modRoot, sessionId: context.sessionId, id });
  const immersive: TableDetailAction[] =
    table === 'ships' || table === 'weapons'
      ? [
          {
            type: 'immersive-editor',
            kind: table === 'ships' ? 'ship' : 'weapon',
            modRoot: context.modRoot,
            sessionId: context.sessionId,
            id,
            rowKey: row.rowKey,
          },
        ]
      : [];
  return specKind ? [...editorActions, ...immersive, specTextEditorAction(context, specKind, id)] : [...editorActions, ...immersive];
}

export function detailActionLabel(action: TableDetailAction): string {
  if (action.type === 'script' && action.mode === 'create') return '新建并关联脚本';
  if (action.type === 'script') return action.column.key === 'ai' ? '打开 AI 脚本' : '打开 Java 脚本';
  if (action.type === 'wing-navigation') return action.destination === 'hull' ? '跳转到船体' : '跳转到装配';
  if (action.type === 'weapon-fire-preview') return '开火预览';
  if (action.type === 'text-editor') return '文本编辑器';
  if (action.type === 'immersive-editor') return '沉浸式编辑器';
  return specEditorWindowLabel(action.kind);
}

export function detailActionHint(action: TableDetailAction): string {
  if (action.type === 'script' && action.mode === 'create') return '预览船体插件类，确认后把类名填入当前行的 script 列';
  if (action.type === 'script') return '定位 Java 类 ' + action.javaType;
  if (action.type === 'wing-navigation') {
    if (action.disabled) return '请先为战机联队指定装配';
    return action.destination === 'hull' ? '定位这套装配使用的船体或皮肤' : '定位战机联队使用的装配';
  }
  if (action.type === 'text-editor') return '查看或编辑原始规格文件';
  if (action.type === 'weapon-fire-preview') return '用已保存的武器与弹体参数查看射击节奏、散布和弹道';
  if (action.type === 'immersive-editor')
    return {
      ship: '编辑舰船战斗属性、后勤参数和关联配置',
      weapon: '编辑武器参数、规格和描述',
      wing: '编辑联队参数和关联战机配置',
    }[action.kind];
  return {
    ship: '编辑武器槽、引擎、护盾和碰撞边界',
    weapon: '编辑武器贴图、射击点和规格参数',
    projectile: '编辑弹体规格和飞行参数',
    system: '编辑战术系统规格和效果参数',
  }[action.kind];
}

export function detailActionKey(action: TableDetailAction): string {
  if (action.type === 'script')
    return JSON.stringify([action.type, action.mode, action.sessionId, action.table, action.rowKey, action.column.key]);
  if (action.type === 'wing-navigation')
    return JSON.stringify([action.type, action.destination, action.modRoot, action.sessionId, action.rowKey]);
  if (action.type === 'weapon-fire-preview') return JSON.stringify([action.type, action.modRoot, action.sessionId, action.id]);
  return JSON.stringify([action.type, action.kind, action.modRoot, action.sessionId, action.id]);
}

function specTextEditorAction(context: TableDetailActionContext, kind: EntityKind, id: string): TableDetailAction {
  return {
    type: 'text-editor',
    modRoot: context.modRoot,
    kind,
    id,
    sessionId: context.sessionId,
    title: '文本编辑器',
  };
}
