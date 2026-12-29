<template>
  <div
    class="overview-page page-content"
    :class="{ 'overview-page-empty': !workspace.hasWorkspaceContext && !workspace.hasModOpeningFailures }"
  >
    <header v-if="workspace.hasWorkspaceContext || workspace.hasModOpeningFailures" class="overview-header page-header">
      <div class="page-identity">
        <h1 class="page-title">工作区总览</h1>
        <p class="overview-subtitle overview-header-description page-description">
          {{ subtitle }}
        </p>
      </div>
      <n-button v-if="!workspace.gameOverview" size="small" @click="beginCreateMod">创建新 Mod</n-button>
    </header>

    <WorkspaceGameOverview
      v-if="workspace.gameOverview"
      :overview="workspace.gameOverview"
      :refreshing="refreshingWorkspace"
      :opening-failures="workspace.modOpeningFailureList"
      @create-mod="beginCreateMod"
      @refresh-workspace="$emit('refresh-workspace')"
      @close-workspace="$emit('close-workspace')"
      @dismiss-failure="workspace.clearModOpeningFailure"
      @dismiss-warning="workspace.clearGameScanWarning"
      @load-mod="$emit('load-mod', $event)"
    />

    <div v-else class="overview-page-content ui-content-grid">
      <ModOpeningFailureList :failures="workspace.modOpeningFailureList" @dismiss-failure="workspace.clearModOpeningFailure" />

      <section v-if="!workspace.hasWorkspaceContext" class="overview-empty-state empty-state ui-text-muted ui-layout-grid ui-text-normal">
        <h1 class="page-title">选择 Starsector 游戏目录或 Mod 目录</h1>
        <p class="empty-state-description ui-text-muted ui-text-reset">打开游戏目录可以查看其中的所有 Mod。</p>
        <div class="overview-empty-actions action-group">
          <n-button size="large" @click="beginCreateMod">创建新 Mod</n-button>
          <n-button size="large" :loading="openingDirectory" @click="$emit('import-mod')">打开目录</n-button>
        </div>
      </section>

      <LoadedModsPanel v-else />
    </div>

    <n-modal
      v-model:show="createModVisible"
      preset="dialog"
      title="创建新 Mod"
      positive-text="创建并打开"
      negative-text="取消"
      :positive-button-props="{ loading: createModSaving }"
      @positive-click="submitCreateMod"
    >
      <div class="create-mod-dialog ui-layout-grid">
        <p class="create-mod-target ui-text-small ui-text-wrap ui-text-reset ui-text-soft">目标目录：{{ createModDestinationText }}</p>
        <p class="create-mod-hint ui-text-small ui-text-wrap ui-text-reset ui-text-muted">
          将创建 mod_info.json 和一组空文件夹。表格和规格文件可稍后添加。
        </p>
        <FieldRow label="Mod ID"><n-input v-model:value="createModTemplate.id" autofocus placeholder="例如 example_mod" /></FieldRow>
        <FieldRow label="名称"><n-input v-model:value="createModTemplate.name" placeholder="显示名称" /></FieldRow>
        <FieldRow label="版本号"><n-input v-model:value="createModTemplate.version" /></FieldRow>
        <FieldRow label="适用游戏版本"><n-input v-model:value="createModTemplate.gameVersion" /></FieldRow>
      </div>
    </n-modal>
  </div>
</template>

<script setup lang="ts">
import FieldRow from '@/shared/ui/FieldRow.vue';
import { computed } from 'vue';
import WorkspaceGameOverview from '@/app/components/workspace/WorkspaceGameOverview.vue';
import LoadedModsPanel from '@/app/components/LoadedModsPanel.vue';
import ModOpeningFailureList from '@/app/components/ModOpeningFailureList.vue';
import { useWorkspaceModCreation } from '@/app/composables/use-workspace-mod-creation';
import { useWorkspaceStore } from '@/stores/workspace.store';

defineProps<{ openingDirectory?: boolean; refreshingWorkspace?: boolean }>();
defineEmits<{
  'import-mod': [];
  'refresh-workspace': [];
  'close-workspace': [];
  'load-mod': [modRoot: string];
}>();

const workspace = useWorkspaceStore();
const {
  beginCreateMod,
  destinationText: createModDestinationText,
  saving: createModSaving,
  submitCreateMod,
  template: createModTemplate,
  visible: createModVisible,
} = useWorkspaceModCreation();

const subtitle = computed(() => {
  const counts = [];
  if (workspace.gameOverview) counts.push(`游戏目录中发现 ${workspace.gameOverview.mods.length} 个 Mod`);
  else if (workspace.hasLoadedMods) counts.push(`工作区共 ${workspace.loadedModCount} 个项目`);
  if (workspace.hasModOpeningFailures) counts.push(`${workspace.modOpeningFailureList.length} 个 Mod 打开失败`);
  return counts.join(' · ') || '尚未打开工作区';
});
</script>
