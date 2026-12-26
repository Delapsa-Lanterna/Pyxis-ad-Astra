<template>
  <aside class="detail-pane ui-layout-grid ui-content-scroll ui-content-surface-muted">
    <div class="panel-section-title ui-text-muted">详情栏</div>
    <template v-if="view.selectedRow">
      <section class="panel-card detail-card record-card ui-layout-grid ui-layout-shrink ui-control-border ui-content-surface">
        <div class="detail-thumbnail ui-control-center ui-layout-clip ui-layout-stretch ui-control-border">
          <n-image
            v-if="previewState.src"
            :src="previewState.src"
            :alt="previewState.alt"
            class="ui-layout-stretch"
            width="100%"
            height="100%"
            :img-props="{ class: 'ui-image detail-thumbnail-image' }"
          />
          <div v-else class="thumbnail-placeholder ui-layout-row ui-layout-center ui-layout-stack">
            <svg class="thumbnail-placeholder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <path d="M21 15l-5-5L5 21" />
            </svg>
            <strong class="thumbnail-placeholder-value ui-emphasis ui-text-soft ui-text-small">{{ previewState.title }}</strong>
            <span class="thumbnail-placeholder-label ui-text-wrap">{{ previewState.detail }}</span>
          </div>
        </div>
        <div class="detail-id ui-text-wrap">{{ selectedDisplayId }}</div>
        <div class="detail-name ui-text-soft ui-text-small">{{ displayName }}</div>
      </section>
      <section class="panel-card detail-card ui-layout-grid ui-layout-shrink ui-control-border ui-content-surface">
        <div class="panel-section-title">操作</div>
        <div class="detail-actions ui-layout-grid">
          <n-button
            v-for="action in detailActions"
            :key="detailActionKey(action)"
            :title="detailActionHint(action)"
            :aria-description="detailActionHint(action)"
            :disabled="'disabled' in action && action.disabled"
            block
            secondary
            @click="$emit('detail-action', action)"
          >
            {{ detailActionLabel(action) }}
          </n-button>
          <n-button block secondary v-if="canExplain" @pointerdown.left.prevent @click="$emit('explain')">数值与来源</n-button>
          <n-button block secondary v-if="canExplain" @pointerdown.left.prevent @click="$emit('open-code')">在代码编辑器中打开</n-button>
        </div>
        <div v-if="isCommentRow" class="muted ui-text-muted">注释行只允许编辑 CSV 内容。</div>
        <div v-else-if="!hasActions" class="muted ui-text-muted">当前模块没有专用编辑器。</div>
      </section>
      <section
        v-if="summaryItems.length"
        class="panel-card detail-card ui-layout-grid ui-layout-shrink ui-control-border ui-content-surface"
      >
        <div class="panel-section-title">字段速览</div>
        <div class="schema-preview-list ui-layout-grid">
          <div v-for="item in summaryItems" :key="item.key" class="schema-preview-row ui-layout-grid">
            <span class="schema-preview-label ui-text-muted" :title="[item.key, item.description].filter(Boolean).join('\n')">{{
              item.label
            }}</span>
            <div class="schema-preview-value ui-control-row">
              <template v-if="item.kind === 'tags' || item.kind === 'multi'">
                <span
                  v-for="tag in item.values"
                  :key="tag"
                  class="schema-preview-tag ui-text-soft ui-text-wrap ui-control-border"
                  :title="previewTagTitle(item, tag)"
                >
                  {{ tag }}
                </span>
                <span v-if="item.values.length === 0" class="schema-preview-empty ui-text-muted ui-text-small">-</span>
              </template>
              <template v-else-if="item.kind === 'color'">
                <span class="schema-preview-swatch ui-control-border" :style="{ background: item.value }"></span>
                <span class="schema-preview-value-value ui-text-small ui-layout-shrink ui-text-wrap" :title="previewValueTitle(item)">{{
                  item.value || '-'
                }}</span>
              </template>
              <template v-else>
                <img
                  v-if="showReferenceDecorations && item.sprite"
                  class="schema-preview-sprite ui-image ui-control-border"
                  :src="item.sprite"
                  :alt="item.display"
                />
                <span class="schema-preview-value-value ui-text-small ui-layout-shrink ui-text-wrap" :title="previewValueTitle(item)">{{
                  item.display || '-'
                }}</span>
                <small class="schema-preview-value-meta ui-text-muted" v-if="showReferenceDecorations && item.meta">{{ item.meta }}</small>
              </template>
            </div>
          </div>
        </div>
      </section>
    </template>
    <div v-else class="panel-empty detail-empty ui-text-muted ui-layout-grid ui-content-surface">
      <strong class="detail-empty-value ui-emphasis ui-text-soft">未选择记录</strong>
      <span class="detail-empty-label ui-text-small">点击一行在详情栏查看记录与操作，双击单元格编辑 CSV。</span>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue';
import { useCsvRowPreview } from '@/app/composables/csv-editor/use-csv-row-preview';
import type { CsvEditorModel } from '@/app/composables/csv-editor/use-csv-editor-model';
import { useSettingsStore } from '@/stores/settings.store';
import { useFieldOptionMedia } from '@/app/composables/field-editor/use-field-option-media';
import { cell, MODULE_LABELS, rowDisplayId } from '@/shared/lib/starsector';
import {
  detailActionHint,
  detailActionKey,
  detailActionLabel,
  detailActionsForRow,
  type TableDetailAction,
} from '@/domain/csv-editor/table-detail-actions';
import { isCsvCommentRow } from '@/domain/csv-editor/csv-comment-row';
import {
  csvBooleanDisplayValue,
  csvColumnControlLabel,
  csvColumnSchemasForTable,
  isCsvReferenceControl,
} from '@/domain/csv-editor/csv-column-schema';
import { csvListValues, isCsvListControl } from '@/domain/schema/csv-value-validation';
import type { CsvColumnSchema } from '@/domain/schema/schema.types';
import { sourceValue, type CsvSourceIndex } from '@/domain/field-editor/csv-source-options';
import type { SelectOption } from '@/domain/field-editor/field-options';
import type { CsvRowPreviewTarget, RowData, CsvTableKey } from '@/shared/types';

const props = defineProps<{
  canExplain?: boolean;
  queryRowPreview: (target: CsvRowPreviewTarget, signal?: AbortSignal) => Promise<string>;
  sourceIndex: CsvSourceIndex;
  model: CsvEditorModel;
  starsectorRoot: string | null;
}>();

defineEmits<{
  explain: [];
  'open-code': [];
  'detail-action': [request: TableDetailAction];
}>();

const view = props.model.view;
const { dataUrl, replaceCollection } = useFieldOptionMedia();
const settings = useSettingsStore();
const showReferenceDecorations = computed(() => settings.editMode === 'smart');

const displayName = computed(() => {
  if (!view.selectedRow) return '';
  if ((view.currentTab === 'wings' || view.currentTab === 'simOpponents') && !isCommentRow.value) {
    const variant = cell(view.selectedRow.variant ?? view.selectedRow['variant id']);
    return findSourceOption('csv:variants.variantId', variant).option?.label || variant || '未指定装配';
  }
  return cell(view.selectedRow.name) || cell(view.selectedRow.designation) || '未命名记录';
});

const selectedDisplayId = computed(() => (view.selectedRow ? rowDisplayId(view.selectedRow) : ''));
const isCommentRow = computed(() => isCsvCommentRow(view.selectedRowRecord));
const hasActions = computed(() => detailActions.value.length > 0);
const schemaColumns = computed(() => csvColumnSchemasForTable(view.currentTab));
const summaryColumns = computed(() => {
  const columns = new Set(view.visibleColumns);
  return schemaColumns.value.filter((column) => column.summary && columns.has(column.key));
});
const previewSrc = useCsvRowPreview({
  target: () =>
    props.model.target.value?.sessionId && view.selectedRowKey && view.selectedRow && !isCommentRow.value
      ? { sessionId: props.model.target.value?.sessionId, table: view.currentTab, rowKey: view.selectedRowKey }
      : null,
  query: (target, signal) => props.queryRowPreview(target, signal),
});
const summaryItems = computed<SchemaPreviewItem[]>(() => {
  const row = view.selectedRow;
  if (!row) return [];
  return summaryColumns.value.map((schema) => schemaPreviewItem(schema, row));
});
const detailActions = computed<TableDetailAction[]>(() => {
  const row = view.selectedRowRecord;
  const target = props.model.target.value;
  return target
    ? detailActionsForRow({ ...target, starsectorRoot: props.starsectorRoot, header: view.currentHeader }, view.currentTab, row)
    : [];
});

interface SchemaPreviewItem {
  description?: string;
  display: string;
  key: string;
  kind: CsvColumnSchema['control'];
  label: string;
  meta: string;
  sprite: string;
  source: string | undefined;
  value: string;
  values: string[];
}

interface CsvRowPreview {
  alt: string;
  detail: string;
  src: string;
  title: string;
}

const previewState = computed<CsvRowPreview>(() => {
  const row = view.selectedRow;
  if (!row) return noPreview(view.currentTab);
  if (isCommentRow.value) return commentPreview();
  if (previewSrc.value) {
    return {
      alt: selectedDisplayId.value || MODULE_LABELS[view.currentTab],
      detail: '',
      src: previewSrc.value,
      title: '',
    };
  }
  return noPreview(view.currentTab);
});

const summaryResources = computed(() => {
  const row = view.selectedRow;
  return row && showReferenceDecorations.value
    ? summaryColumns.value.flatMap((schema) => {
        const resource = isCsvReferenceControl(schema.control)
          ? findSourceOption(schema.source, cell(row[schema.key])).option?.resourceRef
          : null;
        return resource ? [resource] : [];
      })
    : [];
});
watch(
  () => [props.model.target.value?.sessionId, summaryResources.value] as const,
  ([sessionId, resources]) => {
    void replaceCollection(sessionId, 'summary', resources);
  },
  { immediate: true },
);

function noPreview(tab: CsvTableKey): CsvRowPreview {
  return {
    alt: MODULE_LABELS[tab],
    detail: `${MODULE_LABELS[tab]}当前没有可用缩略图。`,
    src: '',
    title: '无预览',
  };
}

function commentPreview(): CsvRowPreview {
  return {
    alt: '注释行',
    detail: '该行不参与引用、预览或专用编辑器。',
    src: '',
    title: '注释行',
  };
}

function schemaPreviewItem(schema: CsvColumnSchema, row: RowData): SchemaPreviewItem {
  const value = cell(row[schema.key]);
  const base: SchemaPreviewItem = {
    description: schema.description,
    display: value,
    key: schema.key,
    kind: schema.control,
    label: schema.label ?? schema.key,
    meta: csvColumnControlLabel(schema.control),
    sprite: '',
    source: schema.source,
    value,
    values: [],
  };

  if (isCsvReferenceControl(schema.control)) {
    const match = findSourceOption(schema.source, value);
    if (match.option) {
      base.display = match.option.label;
      base.meta = match.group ? `${csvColumnControlLabel(schema.control)} · ${match.group}` : csvColumnControlLabel(schema.control);
      const sid = props.model.target.value?.sessionId ?? undefined;
      if (match.option.resourceRef && sid) {
        base.sprite = dataUrl(sid, match.option.resourceRef) ?? '';
      }
    }
    return base;
  }

  if (isCsvListControl(schema.control)) {
    base.values = csvListValues(value);
    return base;
  }

  if (schema.control === 'enum') {
    base.meta = '枚举';
    return base;
  }

  if (schema.control === 'path-image') {
    base.meta = '图片路径';
    return base;
  }

  if (schema.control === 'boolean') {
    base.display = csvBooleanDisplayValue(value);
    return base;
  }

  return base;
}

function findSourceOption(source: string | undefined, value: string): { group: string; option: SelectOption | null } {
  if (!value) return { group: '', option: null };
  if (!source) return { group: '', option: null };
  return sourceValue(props.sourceIndex, source, value) ?? { group: '', option: null };
}

function previewTagTitle(item: SchemaPreviewItem, value: string): string | undefined {
  const match = findSourceOption(item.source, value);
  if (!match.option) return value || undefined;
  return [match.option.value, match.option.label !== match.option.value ? match.option.label : '', match.option.description ?? '']
    .filter(Boolean)
    .join('\n');
}

function previewValueTitle(item: SchemaPreviewItem): string | undefined {
  return item.value || undefined;
}
</script>
