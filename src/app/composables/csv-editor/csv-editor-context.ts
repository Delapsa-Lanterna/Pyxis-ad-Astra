import type { Ref } from 'vue';
import type { AppFeedback, CsvRowRecord, CsvTableTarget, ProjectManifest, WorkspaceEntityLocation } from '@/shared/types';
import type { TableDetailAction } from '@/domain/csv-editor/table-detail-actions';
import type { CsvGridColumn, CsvRenderColumn } from '@/domain/csv-editor/csv-grid-model';
import type { CsvSourceIndex } from '@/domain/field-editor/csv-source-options';

export interface CsvGridRowContext {
  columns: CsvRenderColumn[];
  sourceIndex: CsvSourceIndex;
  selectedRowKey: string | null;
  selectedRows: ReadonlySet<string>;
  selectedColumn?: string | null;
  rangeForRow?: (index: number) => string;
  isDirty: (rowKey: string, column: string) => boolean;
  reorderDisabledReason?: string;
}

export interface CsvGridRowEvents {
  'start-row-drag': [key: string, event: PointerEvent];
  'activate-cell': [row: CsvRowRecord, column: CsvGridColumn, event: MouseEvent];
  'select-row': [key: string];
}

export interface CsvEditorHost {
  target: Readonly<Ref<CsvTableTarget | null>>;
  manifest: Readonly<Ref<ProjectManifest | null>>;
  starsectorRoot: Readonly<Ref<string | null>>;
  columnWidths: Readonly<Ref<Record<string, number>>>;
  entityLocation: Readonly<Ref<Readonly<WorkspaceEntityLocation> | null>>;
  dispatchHistoryCommand: (direction: 'undo' | 'redo', feedback: AppFeedback) => Promise<void>;
  setColumnWidth: (target: CsvTableTarget, column: string, width: number) => void;
  completeEntityLocation: (location: Readonly<WorkspaceEntityLocation>) => void;
  cancelEntityLocation: (location: Readonly<WorkspaceEntityLocation>) => void;
  locateWingReference: (
    origin: Extract<TableDetailAction, { type: 'wing-navigation' }>,
    location: { kind: 'ship' | 'skin' | 'variant'; id: string; rowKey?: string },
  ) => void;
}
