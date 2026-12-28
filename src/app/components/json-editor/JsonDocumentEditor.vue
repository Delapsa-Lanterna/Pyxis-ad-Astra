<template>
  <section
    class="editor-content ui-content-column ui-content-contained ui-content-surface-muted"
    :inert="document.handoffLocked.value"
    @focusin="source.track"
    @pointerdown.capture="source.track"
  >
    <div v-if="definition.kind === 'mod-info' && document.sourceMissing.value" class="ui-notice">
      <span>找不到 mod_info.json。未保存的修改仍在这里。</span
      ><n-button size="small" @click="document.recreateSources">补回缺失文件</n-button>
    </div>
    <JsonTargetNotice
      v-else
      :label="definition.label"
      :indexed="hasJsonListEntry(document.record.value.target)"
      :deleted-target="deletedTarget || document.sourceMissing.value"
      :recreate-sources="document.recreateSources"
      :actions-locked="actionsLocked"
      :discard-deleted-target="discardDeletedTarget"
    />
    <EditorHeader
      :title="title"
      :path="document.target.value!.entity?.write.relPath ?? document.paths.value"
      :dirty="document.dirty.value"
      :saving="document.saving.value"
      :external-update-notice="document.externalUpdateNotice.value"
      @load-external="document.loadPendingExternal"
    >
      <template #actions>
        <n-button v-if="definition.file?.immersiveKind" @click="openImmersive">沉浸式编辑器</n-button>
        <n-button v-if="definition.kind === 'skin'" :disabled="!canNavigateBaseHull" @click="navigateToBaseHull">跳转到船体</n-button>
        <n-button
          aria-label="在代码编辑器中打开"
          title="在代码编辑器中打开当前字段的原文"
          :disabled="actionsLocked || document.sourceMissing.value || source.opening.value"
          @pointerdown.left.prevent
          @click="source.open"
          >原文</n-button
        >
        <n-button
          v-if="['variant', 'skin', 'faction'].includes(definition.kind)"
          aria-label="关联与使用位置"
          title="关联与使用位置"
          :disabled="actionsLocked"
          @pointerdown.left.prevent
          @click="inspect"
          >关联</n-button
        ><n-button v-if="definition.kind !== 'mod-info'" secondary type="error" @click="confirmDelete">删除</n-button
        ><n-button :disabled="!document.canUndo.value" @click="replay('undo')">撤销</n-button
        ><n-button :disabled="!document.canRedo.value" @click="replay('redo')">重做</n-button
        ><n-button
          type="primary"
          :disabled="!document.dirty.value || fileWaiting"
          :loading="document.saving.value"
          @click="commands.dispatchSaveCommand"
          >保存</n-button
        ></template
      >
      <template v-if="document.schema.value.sections?.length" #default>
        <div class="action-group">
          <n-input
            v-model:value="fieldSearch"
            class="ui-content-fill"
            size="small"
            clearable
            placeholder="筛选字段名称、键或说明"
            :input-props="{ 'aria-label': '筛选字段' }"
          />
          <n-button
            size="small"
            :type="modifiedOnly ? 'primary' : 'default'"
            :aria-pressed="modifiedOnly"
            @click="modifiedOnly = !modifiedOnly"
            >仅看修改</n-button
          >
        </div>
      </template>
    </EditorHeader>
    <EditorProblems
      :focus-request="document.problems.focusRequest"
      :ignore-warnings="settings.ignoreEditorWarnings"
      :issues="document.problems.issues.value"
      @locate="locateProblem"
    />
    <div class="editor-fields ui-content-scroll">
      <p v-if="schemaRuntimeContext.composition" class="ui-text-muted ui-text-small ui-text-reset">
        {{ schemaRuntimeContext.partial ? '可省略必填字段' : '需要填齐必填字段' }}
      </p>
      <div
        v-show="!filtering && Object.values(previews).some(Boolean)"
        class="panel-card ui-layout-row ui-control-border ui-content-surface"
      >
        <div
          v-for="(src, label) in previews"
          :key="label"
          v-show="src"
          class="json-image-preview ui-text-muted ui-layout-grid ui-layout-shrink"
        >
          <span class="ui-text-soft ui-text-small">{{ label }}</span><n-image
            :src="src"
            :alt="title"
            class="ui-layout-stretch"
            width="100%"
            :img-props="{ class: 'json-image-preview-image ui-image ui-control-border' }"
          />
        </div>
      </div>
      <SchemaFormRenderer
        ref="form"
        :search="fieldSearch"
        :modified-from="modifiedOnly ? document.record.value.value : undefined"
        :schema="document.schema.value"
        v-model="draft"
        :runtime-context="schemaRuntimeContext"
      />
      <EditorCollapse v-if="document.companionSchema" v-show="!filtering || companionMatches" v-model:expanded-names="companionExpanded">
        <EditorCollapseItem name="nexerelin" title="势力争霸" class="schema-section">
          <n-button v-if="draft.nexerelin === undefined" @click="draft = { ...draft, nexerelin: {} }">添加势力争霸配置</n-button>
          <SchemaFormRenderer
            v-else
            ref="companionForm"
            :schema="document.companionSchema"
            v-model="draft"
            :runtime-context="companionContext"
          />
        </EditorCollapseItem>
      </EditorCollapse>
    </div>
  </section>
</template>
<script setup lang="ts">
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { dialogBody, dialogFiles } from '@/shared/ui/dialog-content';
import { computed, h, nextTick, ref, useTemplateRef } from 'vue';
import EditorProblems from '@/shared/ui/EditorProblems.vue';
import { useSettingsStore } from '@/stores/settings.store';
import { useFieldInputActions } from '@/app/composables/use-field-input-actions';
import type { FieldProblem, RelationSubject } from '@/shared/types';
import { nexerelinFactionPath } from '@/domain/json-editor/json-config-entities';
import { miscConfigDefinition } from '@/domain/misc-config';
import { provideFieldInputs } from '@/shared/runtime/field-inputs';
import { useProjectSyncStore } from '@/stores/project-sync.store';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useFormSource } from '@/app/composables/code-editor/use-form-source';
import { useJsonDocumentView } from '@/app/composables/json-editor/use-json-document-view';
import type { JsonDocumentSession } from '@/app/composables/json-editor/use-json-document-session';
import type { JsonEditorHost } from '@/app/composables/json-editor/json-editor-context';
import {
  hasJsonListEntry,
  jsonDocumentContent,
  jsonFormSource,
  type JsonDocumentDefinition,
  type JsonDocumentRecord,
} from '@/domain/json-editor/json-document-definitions';
import EditorCollapse from '@/app/components/editors/common/EditorCollapse.vue';
import EditorCollapseItem from '@/app/components/editors/common/EditorCollapseItem.vue';
import EditorHeader from '@/app/components/editors/common/EditorHeader.vue';
import SchemaFormRenderer from '@/app/components/field-editor/SchemaFormRenderer.vue';
import JsonTargetNotice from './JsonTargetNotice.vue';
import JsonDeleteSourceDialog from './JsonDeleteSourceDialog.vue';
const settings = useSettingsStore();
const props = defineProps<{
  definition: JsonDocumentDefinition;
  locateBaseHull: JsonEditorHost['locateBaseHull'];
  document: JsonDocumentSession;
  actionsLocked: boolean;
  deletedTarget: boolean;
  discardDeletedTarget: () => void | Promise<void>;
  remove: (record: JsonDocumentRecord, deleteSource: boolean) => Promise<boolean>;
}>();
const feedback = useAppFeedback();
const source = useFormSource(
  () => (props.document.active.value ? props.document.targetKey.value : null),
  (field) => ({
    owner: props.document.record.value.target,
    ...jsonFormSource(props.document.record.value, field),
    dirty: props.document.dirty.value || props.document.sourceMissing.value,
  }),
  feedback,
);
const commands = useSaveCommandStore();
const emit = defineEmits<{ inspect: [subject: RelationSubject] }>();
const { commitBefore } = useFieldInputActions(props.document.inputs, feedback);
function inspect() {
  return commitBefore(() => {
    const target = props.document.target.value;
    if (target && (target.kind === 'variant' || target.kind === 'skin' || target.kind === 'faction'))
      emit('inspect', { sessionId: target.sessionId, entry: { kind: target.kind, id: target.id, name: title.value } });
  });
}
const fileWaiting = computed(() => useProjectSyncStore().isWaiting(props.document.target.value?.modRoot));
const { canNavigateBaseHull, navigateToBaseHull, previews, schemaRuntimeContext, openImmersive } = useJsonDocumentView(
  props.document,
  props.definition,
  props.locateBaseHull,
);
const draft = props.document.draftValue;
const fieldSearch = ref('');
const modifiedOnly = ref(false);
const filtering = computed(() => Boolean(fieldSearch.value.trim()) || modifiedOnly.value);
const companionMatches = computed(
  () =>
    '势力争霸 nexerelin'.includes(fieldSearch.value.trim().toLowerCase()) &&
    (!modifiedOnly.value ||
      !stableDeepEqual(draft.value.nexerelin, props.document.record.value.value.nexerelin) ||
      props.document.inputs.pending.value.some((field) => field.path?.startsWith('nexerelin'))),
);
const form = useTemplateRef('form');
const companionForm = useTemplateRef('companionForm');
const companionExpanded = ref<(string | number)[]>(['nexerelin']);
const companionContext = computed(() => ({ ...schemaRuntimeContext.value, composition: undefined, partial: true }));
function locateProblem(issue: FieldProblem) {
  return revealField(issue, issue.location?.field);
}
defineExpose({ locateField: (path: string, accepts: () => boolean) => revealField({ path }, path, accepts) });
async function revealField(
  issue: Pick<FieldProblem, 'path'> & Partial<Pick<FieldProblem, 'code'>>,
  path?: string,
  accepts: () => boolean = () => true,
) {
  const companion = issue.path.startsWith('nexerelin');
  fieldSearch.value = '';
  modifiedOnly.value = false;
  if (companion) {
    companionExpanded.value = ['nexerelin'];
  }
  await nextTick();
  if (!accepts()) return;
  const selectedForm = companion ? companionForm : form;
  const view = selectedForm.value!;
  const target = props.document.targetKey.value,
    admitted = props.document.inputs.captureContext();
  const current = () => accepts() && selectedForm.value === view && admitted() && target === props.document.targetKey.value;
  try {
    if (issue.code === 'field.input_invalid') {
      await nextTick();
      if (current()) await view.locate(issue, view.$el.parentElement, current);
      if (current()) await props.document.inputs.focus(issue.path);
      return;
    }
    if ((await props.document.inputs.commit()) === false) return;
    if (!current()) return;
    const wrapped =
      !companion &&
      !props.document.schema.value.root &&
      ['faction', 'mod-info', 'misc-config'].includes(props.definition.kind) &&
      !path?.startsWith('file.') &&
      !path?.startsWith('file[');
    await view.locate(path ? { ...issue, path: wrapped ? `file.${path}` : path } : issue, view.$el.parentElement, current);
  } catch (error) {
    feedback.error(error, '找不到 JSON 字段的位置');
  }
}
const title = computed(() => {
  if (props.definition.kind === 'misc-config') return miscConfigDefinition(props.document.target.value!.id).label;
  const data = jsonDocumentContent(props.definition.kind, draft.value);
  return String(data.displayName || data.hullName || data.title || data.name || props.document.target.value!.id);
});
provideFieldInputs(props.document.inputs);
async function replay(direction: 'undo' | 'redo') {
  try {
    await props.document[direction]();
  } catch (error) {
    feedback.error(error, direction === 'undo' ? '撤销修改失败' : '重做修改失败');
  }
}
async function confirmDelete() {
  const record = props.document.record.value,
    target = record.target,
    removeSource = ref(false);
  const missing = Boolean(props.definition.file && props.document.sourceMissing.value);
  const indexed = !missing && hasJsonListEntry(target);
  const path = target.entity?.write.path ?? target.modRoot + '/' + miscConfigDefinition(target.id).path;
  const companionPath = record.nexerelin ? target.modRoot + '/' + nexerelinFactionPath(target.id) : undefined;
  const label = props.definition.label,
    item = target.kind === 'misc-config' ? '配置文件' : target.kind === 'skin' ? '皮肤' : label + (target.kind === 'faction' ? '文件' : '');
  const choice = await feedback.choose({
    title: missing ? '放弃这份文档的编辑？' : indexed ? '从列表移除这个' + label + '？' : '删除这个' + item + '？',
    content: () =>
      indexed
        ? h(JsonDeleteSourceDialog, {
            id: target.id,
            label,
            path,
            indexPath:
              target.entity?.linkedRecord?.kind === 'index'
                ? target.modRoot + '/' + target.entity.linkedRecord.path
                : target.modRoot + '/data/missions/mission_list.csv',
            companionPath,
            checked: removeSource.value,
            'onUpdate:checked': (value: boolean) => {
              removeSource.value = value;
            },
          })
        : dialogBody(
            missing ? '找不到原文件。放弃后会清除未保存的修改和撤销记录。' : '删除下列文件，同时清除未保存的修改和撤销记录。',
            dialogFiles(companionPath ? [path, companionPath] : [path]),
            ...(!missing && target.kind === 'faction' ? ['如果本 Mod 的势力争霸列表中有这个势力，也会将它移除。'] : []),
            ...(!missing && props.document.composition.value?.layers.length
              ? [
                  '删除后，游戏将使用以下文件中的内容。',
                  ...props.document.composition.value.layers.map((layer) => dialogFiles([layer.source.path])),
                ]
              : []),
          ),
    choices: [
      {
        get label() {
          if (missing) return '放弃编辑';
          if (!indexed) return '删除' + (target.kind === 'faction' ? '文件' : item);
          if (!removeSource.value) return '仅从列表移除';
          return target.kind === 'mission' ? '移除并删除整个目录' : '移除并删除文件';
        },
        value: 'delete',
        type: 'warning',
      },
    ],
    cancelText: missing ? '继续编辑' : '取消',
  });
  if (choice === 'delete') await props.remove(record, removeSource.value);
}
</script>
