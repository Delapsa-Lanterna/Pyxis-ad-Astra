<template>
  <div class="window-runtime ui-layout-contained" :inert="closing || undefined">
    <n-config-provider abstract :namespace="closing ? 'window-runtime-overlays' : undefined"
      ><ContextMenu :host="menuHost"><slot /></ContextMenu>
      <WriteRecoveryDialog v-if="recovery.selectedRoot" :key="recovery.selectedRoot" :mod-root="recovery.selectedRoot" />
    </n-config-provider>
  </div>
</template>
<script setup lang="ts">
import { useAppLifecycleAssembly, useWindowMenuHost } from '@/app/composables/use-app-lifecycle-assembly';
import ContextMenu from '@/app/components/ContextMenu.vue';
import { useDialog } from 'naive-ui/es/dialog';
import { useMessage } from 'naive-ui/es/message';
import { createWindowFeedback } from '@/app/app-feedback-assembly';
import { provideAppFeedback } from '@/app/composables/use-app-feedback';
import { useEditTargetHandoff } from '@/app/composables/use-edit-target-handoff';
import { defineAsyncComponent, watch } from 'vue';
import { useWriteRecoveryWindow } from '@/app/composables/use-write-recovery';
import { applicationLogError } from '@/shared/runtime/app-log-queue';
import { useSettingsStore } from '@/stores/settings.store';
const props = defineProps<{ whenRootReady: () => Promise<string | null> }>();
const settings = useSettingsStore();
const feedback = createWindowFeedback(
  useMessage(),
  useDialog(),
  () => settings.toastDurations,
  () => settings.showCoreFeedback,
  () => props.whenRootReady(),
  () => !closing.value,
);
provideAppFeedback(feedback);
const closing = useAppLifecycleAssembly(feedback);
const recovery = useWriteRecoveryWindow(feedback, closing);
const WriteRecoveryDialog = defineAsyncComponent(() => import('@/app/components/WriteRecoveryDialog.vue'));
const menuHost = useWindowMenuHost(feedback, closing);
useEditTargetHandoff(feedback);
watch(
  applicationLogError,
  (message) => {
    if (message)
      feedback.warning({
        userMessage: '日志已停止记录。请检查日志目录和磁盘空间，再重启应用。',
        diagnostic: { code: 'log.recording_stopped', message, location: null },
      });
  },
  { immediate: true },
);
</script>
