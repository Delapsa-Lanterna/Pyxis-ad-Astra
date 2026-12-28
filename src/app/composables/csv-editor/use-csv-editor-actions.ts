import { computed, onScopeDispose, watch } from 'vue';

import type { AppFeedback, CsvTableTarget } from '@/shared/types';

import { openEntityImmersiveEditor } from '@/orchestrators/immersive-editor.orchestrator';
import { openSpecEditorWindow } from '@/windows/spec-editor.window';
import { openWeaponFirePreviewWindow } from '@/windows/weapon-fire-preview.window';

import { openCodePosition } from '@/app/composables/code-editor/open-code-position';
import { useProjectStore } from '@/stores/project.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useScriptCreation, useScriptLink } from '@/app/composables/field-editor/use-script-link';
import { cell, csvIdentityColumn, isCsvBusinessRow } from '@/shared/lib/starsector';
import { rowScript, type TableDetailAction } from '@/domain/csv-editor/table-detail-actions';
import { openTextEditorWindow, type TextEditorRequest } from '@/windows/text-editor.window';

import { queryEntityRecords, querySessionEntityEditTarget } from '@/services/entity-query.service';
import { resolveWingReference } from '@/orchestrators/joint-edit.orchestrator';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { AppError } from '@/shared/lib/errors';

import type { CsvEditorModel } from './use-csv-editor-model';
import type { CsvEditorHost } from './csv-editor-context';

export function useCsvEditorActions(model: CsvEditorModel, host: CsvEditorHost, feedback: AppFeedback) {
  const tables = useCsvEditorStore();
  const view = model.view;
  const key = computed(() => JSON.stringify(model.target.value));
  let disposed = false;
  let contextRevision = 0;
  onScopeDispose(() => {
    disposed = true;
  });
  const active = () => !disposed && Boolean(model.state.value) && key.value === JSON.stringify(host.target.value);
  const matches = (target: CsvTableTarget) => active() && key.value === JSON.stringify(target);
  const reads = useQueryReadOwner();
  watch(
    () => [key.value, view.selectedRowKey],
    () => {
      contextRevision++;
      reads.revoke();
    },
    { flush: 'sync' },
  );
  async function save() {
    const context = { paths: model.state.value!.documents[view.currentTab].baseVersions.map((version) => version.path) };
    try {
      const result = await model.document.value!.save();
      if (result.status === 'noop') feedback.info('没有需要保存的修改', context);
      return result;
    } catch (error) {
      feedback.error(error, '保存 CSV 失败', context);
    }
    return undefined;
  }

  const undoCurrentTableEdit = () => replay('undo');
  const redoCurrentTableEdit = () => replay('redo');
  async function replay(direction: 'undo' | 'redo') {
    try {
      const result = await model.document.value?.[direction]();
      if (result === false) feedback.error(direction === 'undo' ? '撤销 CSV 编辑失败' : '重做 CSV 编辑失败');
    } catch (error) {
      feedback.error(error, direction === 'undo' ? '撤销 CSV 编辑失败' : '重做 CSV 编辑失败');
    }
  }

  async function addNewRow() {
    const target = model.target.value!,
      state = model.state.value;
    try {
      if ((await tables.getTableInputs(target.modRoot, target.table).commit()) === false || !matches(target) || model.state.value !== state)
        return;
      tables.addNewRow(target);
    } catch (error) {
      if (active()) feedback.error(error, '新建 CSV 行失败');
    }
  }
  async function deleteSelectedRow() {
    const target = model.target.value!,
      state = model.state.value,
      rowKey = view.selectedRowKey;
    if (!rowKey) return;
    try {
      const editing = view.editing;
      if (editing?.rowKey === rowKey) {
        tables.getTableInputs(target.modRoot, target.table).cancel();
        tables.setActiveCell(null, target.modRoot);
      } else if ((await tables.getTableInputs(target.modRoot, target.table).commit()) === false) return;
      if (!matches(target) || model.state.value !== state || view.selectedRowKey !== rowKey) return;
      tables.deleteSelectedRow(target);
    } catch (error) {
      if (active()) feedback.error(error, '删除 CSV 行失败');
    }
  }
  async function navigateToWingReference(action: Extract<TableDetailAction, { type: 'wing-navigation' }>) {
    const commands = useSaveCommandStore(),
      sequence = commands.beginTransition(),
      revision = contextRevision;
    const current = () =>
      contextRevision === revision &&
      commands.isTransitionCurrent(sequence) &&
      active() &&
      model.target.value?.sessionId === action.sessionId &&
      model.target.value.modRoot === action.modRoot &&
      view.currentTab === 'wings' &&
      view.selectedRowKey === action.rowKey;
    try {
      const waiting = commands.waitForSaves();
      if ((waiting && !(await waiting)) || !current()) return;
      const inputs = tables.getTableInputs(action.modRoot, 'wings'),
        admitted = inputs.captureContext();
      if ((await inputs.commit()) === false || !current() || !admitted()) return;
      const id = String(view.selectedRow!.variant ?? '').trim();
      await reads.consume(
        'wing-navigation',
        { action, id },
        (signal) =>
          resolveWingReference({ sessionId: action.sessionId, modRoot: action.modRoot, kind: 'variant', id }, action.destination, signal),
        {
          ready: (target) => {
            if (!current() || !admitted() || inputs.dirty.value || String(view.selectedRow!.variant ?? '').trim() !== id) return;
            const { kind } = target;
            const label = { ship: '船体', skin: '舰船皮肤', variant: '装配' }[kind];
            if (target.source === 'core') {
              feedback.info(label + '「' + target.id + '」来自原版。', {
                paths: [action.modRoot, ...(target.sourcePath ? [target.sourcePath] : [])],
              });
              return;
            }
            if (!target.source)
              throw new AppError('当前 Mod 没有' + label + '记录「' + target.id + '」', { action: 'navigate-wing-reference' });
            host.locateWingReference(action, { kind, id: target.id, ...(target.rowKey ? { rowKey: target.rowKey } : {}) });
          },
          error: (error) => {
            if (current()) feedback.error(error, '无法跳转到联队使用的装配或船体');
          },
        },
      );
    } catch (error) {
      if (current()) feedback.error(error, '无法跳转到联队使用的装配或船体');
    }
  }
  let codeRequest = 0;
  async function openCode(column: string) {
    const target = model.target.value,
      row = view.selectedRowRecord;
    if (!target || !row || view.currentTableLocked || !matches(target) || !isCsvBusinessRow(row, target.table)) return;
    const { table, sessionId } = target;
    const { path } = useProjectStore().tableWriteTargets.find((item) => item.sessionId === sessionId && item.table === table)!;
    const revision = contextRevision,
      request = ++codeRequest,
      initialKey = row.rowKey;
    // Saving a new row rekeys the same record and its selection in one step.
    const current = () =>
      request === codeRequest &&
      matches(target) &&
      contextRevision === revision + Number(row.rowKey !== initialKey) &&
      view.selectedRowKey === row.rowKey &&
      !view.currentTableLocked &&
      !tables.hasTableDirtyChanges(target);
    try {
      await openCodePosition(target, path, current, async () => {
        const rowKey = row.rowKey,
          id = cell(row.data[csvIdentityColumn(table)]).trim();
        if (!id || !isCsvBusinessRow(row, table)) throw new AppError('请选择有 ID 的数据行');
        const rows = await queryEntityRecords(sessionId, {
          core: false,
          id,
          tables: { [table]: [column] },
          files: {},
          locate: { rowKey, column },
        });
        if (!current()) return;
        const match = rows.find((item) => item.kind === 'table' && item.rowKey === rowKey);
        if (match?.kind !== 'table' || cell(match.data[column]) !== cell(row.data[column]))
          throw new AppError('表格的行或单元格已变化，请核对后重新定位');
        if (!match.cell) throw new AppError('保存的文件里没有这一格的原文');
        return match.cell;
      });
    } catch (error) {
      if (request === codeRequest && matches(target)) feedback.error(error, '打开 CSV 原文失败', { paths: [path] });
    }
  }
  const scriptLink = useScriptLink(feedback);
  const scripts = useScriptCreation(feedback);
  async function navigateScript(action: Extract<TableDetailAction, { type: 'script' }>) {
    const revision = contextRevision;
    const current = () =>
      revision === contextRevision &&
      active() &&
      view.currentTab === action.table &&
      view.selectedRowKey === action.rowKey &&
      model.target.value?.sessionId === action.sessionId &&
      model.target.value.modRoot === action.modRoot;
    try {
      if (!current()) return;
      const inputs = tables.getTableInputs(action.modRoot, action.table);
      if ((await inputs.commit()) === false || !current()) return;
      if (action.mode === 'open') {
        const name = rowScript(view.selectedRowRecord, action.column);
        if (name) scriptLink(action, name);
        return;
      }
      const column = action.column.key;
      const available = () =>
        !view.currentTableLocked &&
        view.currentHeader.includes(column) &&
        !!view.selectedRowRecord &&
        isCsvBusinessRow(view.selectedRowRecord, action.table);
      if (!available()) return;
      const id = cell(view.selectedRow!.id),
        previous = cell(view.selectedRow![column]);
      await scripts.create(action, { template: 'hullmod', field: '船体插件 ' + id + ' · ' + column, previous }, (name) => {
        if (
          !current() ||
          !available() ||
          inputs.dirty.value ||
          cell(view.selectedRow!.id) !== id ||
          cell(view.selectedRow![column]) !== previous
        )
          return false;
        tables.updateCellValue({ ...model.target.value!, rowKey: action.rowKey, column }, name);
        return true;
      });
    } catch (error) {
      if (active()) feedback.error(error, '打开 Java 类失败');
    }
  }
  function handleDetailAction(action: TableDetailAction) {
    if (action.type === 'script') return void navigateScript(action);
    if (action.type === 'wing-navigation') {
      void navigateToWingReference(action);
    } else if (action.type === 'immersive-editor') {
      void openEntityImmersiveEditor({
        root: { sessionId: action.sessionId, modRoot: action.modRoot, kind: action.kind, id: action.id },
        rowKey: action.rowKey,
      }).catch((error) => feedback.error(error, '打开沉浸式编辑器失败'));
    } else if (action.type === 'weapon-fire-preview') {
      void openWeaponFirePreviewWindow({
        sessionId: action.sessionId,
        modRoot: action.modRoot,
        id: action.id,
        source: { kind: 'saved' },
      }).catch((error) => feedback.error(error, '打开开火预览失败'));
    } else if (action.type === 'text-editor') {
      void querySessionEntityEditTarget(action.sessionId, action.kind, action.id)
        .then((info) =>
          openRequestedTextEditor({
            modRoot: action.modRoot,
            sessionId: action.sessionId,
            title: action.title,
            path: info.target.write.path,
          }),
        )
        .catch((error) => feedback.error(error, '查找规格文件失败'));
    } else {
      openRequestedEditorWindow(action);
    }
  }

  function openRequestedTextEditor(request: TextEditorRequest) {
    openTextEditorWindow({ ...request }).catch((error) => feedback.error(error, '打开文本编辑器失败'));
  }

  function openRequestedEditorWindow(action: Extract<TableDetailAction, { type: 'editor-window' }>) {
    openSpecEditorWindow({
      kind: action.kind,
      modRoot: action.modRoot,
      id: action.id,
      sessionId: action.sessionId,

      starsectorRoot: action.starsectorRoot,
    }).catch((error) => feedback.error(error, '打开编辑器窗口失败'));
  }

  return {
    addNewRow,
    deleteSelectedRow,
    handleDetailAction,
    openCode,
    redoCurrentTableEdit,
    save,
    undoCurrentTableEdit,
  };
}
