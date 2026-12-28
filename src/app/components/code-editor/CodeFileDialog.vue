<template>
  <n-modal
    v-if="editing"
    :show="true"
    preset="dialog"
    :title="editing.title"
    :show-icon="false"
    class="app-dialog"
    content-class="ui-content-column"
    :mask-closable="!applying"
    :closable="!applying"
    :close-on-esc="!applying"
    @update:show="!$event && actions.dismiss()"
    :auto-focus="editing.kind === 'delete'"
  >
    <div class="dialog-body ui-content-column">
      <div v-if="existing" class="ui-text-path ui-text-wrap">{{ editing.source }}</div>
      <template v-if="editing.kind !== 'delete'">
        <label for="code-target" class="ui-text-muted">相对于项目根目录的路径</label>
        <div class="ui-control-row" @keydown.capture="keepInputComposition">
          <n-select
            v-if="editing.kind === 'java'"
            v-model:value="template"
            :options="templates"
            :disabled="applying || !!link"
            class="code-template-kind"
            aria-label="Java 类型"
          />
          <n-input
            ref="path"
            v-model:value="input"
            :input-props="{ id: 'code-target', 'aria-label': '目标相对路径', spellcheck: false }"
            :disabled="applying"
            :placeholder="editing.kind === 'java' ? 'src/example/Beacon' : '文件或目录路径'"
            @keydown.enter.prevent="actions.apply"
          />
        </div>
      </template>
      <div v-if="link" class="ui-text-wrap">
        <div>{{ link.field }} · {{ link.previous || '空' }} → {{ generated?.name ?? '待填写' }}</div>
        <span class="ui-text-muted">创建文件后，编辑器会把类名填回原字段。保存配置后才会写入文件。</span>
      </div>
      <div v-if="message || issue" role="alert" class="ui-notice ui-text-wrap">{{ message || issue }}</div>
      <span v-else-if="reading" role="status">{{ editing.kind === 'java' ? '正在核对类型与源码…' : '正在检查文件…' }}</span>
      <template v-if="preview">
        <div class="ui-content-scroll" role="region" aria-label="文件操作预览" tabindex="0">
          <div v-if="generated" class="ui-text-wrap">
            <div>{{ generated.base }}</div>
            <div class="ui-text-path ui-text-muted">{{ generated.origin }}</div>
            <div v-if="template === 'campaign'">构造时传入 true 会永久注册监听器，传入 false 由调用方安排注册。</div>
            <div v-if="template === 'systemAI'">舰船系统需将 aiType 设为 CUSTOM，并在 aiScript 填写类名。</div>
          </div>
          <div v-if="'target' in preview.request.operation" class="ui-text-path ui-text-wrap">→ {{ preview.request.operation.target }}</div>
          <div role="status">
            {{ preview.files.length }} 个文件 · {{ preview.directories.length }} 个目录 · {{ preview.bytes.toLocaleString() }} 字节
          </div>
          <div v-if="entries.length > 1 || source" class="code-review">
            <pre v-if="source" class="code-review-after ui-text-path">{{ source }}</pre>
            <div v-else v-for="item of entries.slice(0, limit)" :key="item" class="ui-text-path ui-text-wrap">{{ item }}</div>
            <n-button v-if="limit < entries.length" size="small" @click="limit += 50"
              >显示更多 (剩余 {{ entries.length - limit }} 项)</n-button
            >
          </div>
        </div>
        <div v-if="editing.kind === 'delete'" class="ui-text-wrap">将从磁盘删除以上内容。可在文件历史中撤销，关闭项目后历史会清空。</div>
        <div v-if="editing.kind === 'move' || editing.kind === 'copy'" class="ui-text-muted ui-text-wrap">
          这项操作会保留文件内容和包声明。要同时更新 Java 引用，请改用 Java 操作中的 "移动当前类型到包" 或 "重命名符号"。
        </div>
      </template>
      <div class="action-group">
        <n-button size="small" :disabled="applying" @click="actions.dismiss">取消</n-button>
        <n-button v-if="message" size="small" :disabled="reading" @click="actions.refresh">重新预览</n-button>
        <n-button
          v-else
          size="small"
          :disabled="!confirm"
          :loading="applying"
          :type="editing.kind === 'delete' ? 'error' : 'primary'"
          @click="actions.apply"
          >{{ link ? '创建并关联' : labels[editing.kind] }}</n-button
        >
      </div>
    </div>
  </n-modal>
</template>
<script setup lang="ts">
import { computed, ref, watch, useTemplateRef } from 'vue';
import type { InputInst } from 'naive-ui/es/input';
import { keepInputComposition } from '@/shared/runtime/field-inputs';
import { javaTemplates } from '@/app/composables/code-editor/java-templates';
import type { useCodeFileActions } from '@/app/composables/code-editor/use-code-file-actions';
const props = defineProps<{ actions: ReturnType<typeof useCodeFileActions> }>();
const { editing, link, input, template, generated, preview, applying, confirm, reading, message, issue } = props.actions;
const labels = {
  createFile: '新建文件',
  createDirectory: '新建目录',
  java: '新建 Java 类型',
  move: '确认移动',
  copy: '确认复制',
  delete: '确认删除',
};
const path = useTemplateRef<InputInst>('path');
const limit = ref(50);
const templates = [...javaTemplates];
const existing = computed(() => editing.value && ['delete', 'move', 'copy'].includes(editing.value.kind));
const source = computed(() => (preview.value?.request.operation.kind === 'createFile' ? preview.value.request.operation.text : ''));
const entries = computed(() => (preview.value ? [...preview.value.directories.map((dir) => dir + '/'), ...preview.value.files] : []));
watch(preview, () => (limit.value = 50));
watch(
  path,
  () => {
    const element = path.value?.inputElRef;
    if (!element) return;
    element.focus();
    const name = input.value.lastIndexOf('/') + 1;
    const dot = input.value.lastIndexOf('.');
    element.setSelectionRange(name, dot > name ? dot : input.value.length);
  },
  { flush: 'post' },
);
</script>
