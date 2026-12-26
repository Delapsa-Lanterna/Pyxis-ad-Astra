<template>
  <section class="code-comparison code-reading-pane ui-layout-row ui-layout-stack ui-layout-contained" aria-label="只读对照">
    <header class="ui-control-row">
      <span class="ui-content-fill ui-text-truncate ui-text-small" :title="file.path.value">只读 · {{ label }}</span>
      <CodeToolButton label="与主栏交换" path="M2 5h12l-3-3M14 11H2l3 3" @click="emit('exchange')" />
      <CodeToolButton
        :label="vertical ? '改为左右分栏' : '改为上下分栏'"
        :disabled="!wide"
        :title="wide ? undefined : '收起侧栏或加宽窗口后可左右分栏'"
        :path="vertical ? 'M2 2h12v12H2zM8 2v12' : 'M2 2h12v12H2zM2 8h12'"
        @click="emit('flip')"
      />
      <CodeToolButton label="关闭对照栏" path="M3 3l10 10M13 3 3 13" @click="emit('close')" />
    </header>
    <TextEditorSurface
      ref="surface"
      class="ui-content-fill"
      label="对照内容"
      :document="reader.document"
      :extensions="display"
      disabled
      line-numbers
    />
  </section>
</template>
<script setup lang="ts">
import { computed, onUnmounted, useTemplateRef } from 'vue';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';
import { codePosition, restoreCodePosition } from '@/app/composables/code-editor/code-reading-position';
import { codeDisplay } from '@/app/composables/code-editor/use-code-view';
import type { CodeView, CodePosition } from '@/shared/types';
import { createTextReader } from '@/shared/runtime/text-document';
import { createFieldInputs } from '@/shared/runtime/field-inputs';
import TextEditorSurface from '@/shared/ui/TextEditorSurface.vue';
import CodeToolButton from './CodeToolButton.vue';

const props = defineProps<{ file: TextFile; label: string; position: CodePosition; options: CodeView; vertical: boolean; wide: boolean }>();
const emit = defineEmits<{ exchange: []; flip: []; close: [] }>();
const reader = createTextReader(props.file.document, props.file.path, createFieldInputs());
restoreCodePosition(reader.document, props.position);
onUnmounted(reader.release);
const surface = useTemplateRef<InstanceType<typeof TextEditorSurface>>('surface');
const display = computed(() => codeDisplay(props.options, reader.document.lightweight.value));
defineExpose({
  capture() {
    const current = surface.value?.editorView();
    if (current) reader.document.captureScroll(current);
    return codePosition(reader.document);
  },
});
</script>
