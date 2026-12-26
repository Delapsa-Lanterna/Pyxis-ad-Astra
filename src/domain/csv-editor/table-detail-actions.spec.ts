import { describe, expect, it } from 'vitest';
import type { CsvRowRecord } from '@/shared/types';
import { detailActionHint, detailActionKey, detailActionLabel, detailActionsForRow } from './table-detail-actions';

const context = { modRoot: 'C:/mods/alpha', sessionId: 's1', starsectorRoot: null };

describe('detailActionsForRow', () => {
  it('distinguishes two script columns on the same row and skips comments and blank names', () => {
    const row = { rowKey: 'a', data: { id: 'probe', plugin: 'sample.Use', ai: 'game.AI$Nested' }, isComment: false };
    const actions = detailActionsForRow(context, 'abilities', row);
    expect(actions.map(detailActionLabel)).toEqual(['打开 Java 脚本', '打开 AI 脚本']);
    expect(actions.map(detailActionHint)).toEqual(['定位 Java 类 sample.Use', '定位 Java 类 game.AI$Nested']);
    expect(new Set(actions.map(detailActionKey)).size).toBe(2);
    expect(detailActionsForRow(context, 'abilities', { ...row, isComment: true })).toEqual([]);
    const plugin = { ...row, data: { id: 'h', script: '  ' } };
    const blank = detailActionsForRow(context, 'hullmods', plugin);
    expect(blank.map(detailActionLabel)).toEqual(['新建并关联脚本']);
    expect(blank.some((a) => a.type === 'script' && a.mode === 'open')).toBe(false);
    const full = detailActionsForRow(context, 'hullmods', { ...plugin, data: { id: 'h', script: 'a.Original' } });
    expect(full.map(detailActionLabel)).toEqual(['打开 Java 脚本', '新建并关联脚本']);
    expect(new Set(full.map(detailActionKey)).size).toBe(2);
    expect(detailActionsForRow({ ...context, header: ['id'] }, 'hullmods', { ...row, data: { id: 'h' } })).toEqual([]);
    expect(detailActionsForRow(context, 'hullmods', { ...plugin, isComment: true })).toEqual([]);
  });

  it('returns no actions without a row', () => {
    expect(detailActionsForRow(context, 'ships', null)).toEqual([]);
    expect(detailActionsForRow(context, 'ships', undefined)).toEqual([]);
  });

  it('returns no actions for comment rows', () => {
    expect(
      detailActionsForRow(context, 'ships', { rowKey: 'ships:row:0', data: { name: '#note', id: 'active' }, isComment: true }),
    ).toEqual([]);
  });

  it('returns no actions for rows without a spec id', () => {
    expect(detailActionsForRow(context, 'ships', { rowKey: 'ships:row:0', data: { name: 'orphan' }, isComment: false })).toEqual([]);
  });

  it('returns the ship editor and the spec text editor for ship rows', () => {
    const actions = detailActionsForRow(context, 'ships', { rowKey: 'ships:row:0', data: { id: 'XY', name: '#quoted' }, isComment: false });
    expect(actions).toHaveLength(3);
    expect(actions[0]).toMatchObject({
      type: 'editor-window',
      kind: 'ship',
      id: 'XY',
      modRoot: context.modRoot,
      sessionId: context.sessionId,
    });
    expect(actions[1]).toMatchObject({ type: 'immersive-editor', kind: 'ship', id: 'XY', rowKey: 'ships:row:0' });
    expect(actions[2]).toMatchObject({ type: 'text-editor', kind: 'ship', id: 'XY' });
  });

  it('returns both weapon editors plus the text editor for weapon rows', () => {
    const actions = detailActionsForRow(context, 'weapons', { rowKey: 'weapons:row:0', data: { id: 'railgun' }, isComment: false });
    expect(actions.map((action) => (action.type === 'editor-window' ? action.kind : action.type))).toEqual([
      'weapon',
      'weapon-fire-preview',
      'immersive-editor',
      'text-editor',
    ]);
    expect(actions[2]).toMatchObject({ kind: 'weapon', id: 'railgun', rowKey: 'weapons:row:0' });
  });

  it('returns only the text editor for skills rows without editor windows', () => {
    const actions = detailActionsForRow(context, 'skills', { rowKey: 'skills:row:0', data: { id: 'helmanship' }, isComment: false });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ type: 'text-editor', kind: 'skill', id: 'helmanship' });
  });

  it('opens a wing through its own row and complete window identity', () => {
    const row: CsvRowRecord = { rowKey: 'wings:row:0', data: { id: 'wing1' }, isComment: false };
    expect(detailActionsForRow(context, 'wings', row)[0]).toEqual({
      type: 'immersive-editor',
      kind: 'wing',
      modRoot: context.modRoot,
      sessionId: context.sessionId,
      id: 'wing1',
      rowKey: 'wings:row:0',
    });
    expect(detailActionsForRow(context, 'wings', row).map(detailActionLabel)).toEqual(['沉浸式编辑器', '跳转到船体', '跳转到装配']);
    expect(detailActionsForRow(context, 'wings', row).slice(1)).toEqual([
      expect.objectContaining({ destination: 'hull', disabled: true }),
      expect.objectContaining({ destination: 'variant', disabled: true }),
    ]);
    expect(detailActionsForRow(context, 'industries', row)).toEqual([]);
  });
});

describe('detail action labels and keys', () => {
  const actions = detailActionsForRow(context, 'ships', { rowKey: 'ships:row:0', data: { id: 'XY' }, isComment: false });

  it('labels editor windows with their editor window label', () => {
    expect(detailActionLabel(actions[0]!)).toBe('舰船编辑器');
    expect(detailActionLabel(actions[1]!)).toBe('沉浸式编辑器');
    expect(detailActionLabel(actions[2]!)).toBe('文本编辑器');
  });

  it('distinguishes the purpose of each editor and indicates the required wing reference', () => {
    expect(actions.map(detailActionHint)).toEqual([
      '编辑武器槽、引擎、护盾和碰撞边界',
      '编辑舰船战斗属性、后勤参数和关联配置',
      '查看或编辑原始规格文件',
    ]);
    const row = { rowKey: 'key', data: { id: 'demo' }, isComment: false };
    expect(detailActionsForRow(context, 'weapons', row).map(detailActionHint)[1]).toContain('已保存');
    expect(detailActionsForRow(context, 'wings', row).map(detailActionHint)[1]).toBe('请先为战机联队指定装配');
    expect(detailActionsForRow(context, 'wings', { ...row, data: { id: 'demo', variant: 'demo_v' } }).map(detailActionHint)[1]).toContain(
      '船体或皮肤',
    );
  });

  it('builds distinct stable keys from the action identity', () => {
    expect(detailActionKey(actions[0]!)).not.toBe(detailActionKey(actions[1]!));
    const again = detailActionsForRow(context, 'ships', { rowKey: 'ships:row:0', data: { id: 'XY' }, isComment: false });
    expect(detailActionKey(again[0]!)).toBe(detailActionKey(actions[0]!));
  });
});
