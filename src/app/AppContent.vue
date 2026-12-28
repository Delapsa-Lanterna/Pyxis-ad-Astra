<template>
  <MainWindowFrame
    :navigation-visible="workspace.isModView"
    :narrow="modNavigationPanel.state.narrow"
    :navigation-expanded="modNavigationPanel.state.wideExpanded"
    :data-theme="settings.theme"
    ><template #titlebar
      ><TitleBar @search="showSearch" @show-settings="navigation.showSettings" @show-about="navigation.showAbout" /></template
    ><template #tabs><ModTabsBar :refresh-actions="actions" @remove-mod="actions.confirmRemoveMod" /></template
    ><template #navigation><ModNavigation /></template
    ><template #notice>
      <WorkspaceEntitySearch
        v-if="searchOpen"
        :covered="!!relations"
        @inspect="inspect"
        @close="searchOpen = false"
        @locate="locateEntity" />
      <WorkspaceFieldSources
        v-if="fieldSubject"
        :subject="fieldSubject"
        @close="fieldSubject = null"
        @locate="locateRecord"
        @inspect="inspect" />
      <WorkspaceEntityRelations v-if="relations" :subject="relations" :back="searchOpen" @close="relations = null" @locate="locateRecord" />
      <div v-if="actions.openingDirectory.value || actions.refreshingWorkspace.value" class="ui-notice" role="status">
        <div v-if="actions.openingDirectory.value">正在打开目录…</div>
        <div v-if="actions.refreshingWorkspace.value">正在刷新工作区…</div>
      </div>
      <WriteRecoveryNotice :active-root="workspace.activeModRoot" />
      <ProjectSyncNotice /></template
    ><OverviewPage
      v-if="workspace.currentView === 'overview'"
      :opening-directory="actions.openingDirectory.value"
      :refreshing-workspace="actions.refreshingWorkspace.value"
      @import-mod="actions.openDirectory"
      @refresh-workspace="actions.refreshWorkspace"
      @close-workspace="actions.confirmCloseWorkspace"
      @load-mod="actions.loadOverviewMod"
    /><SettingsPage v-else-if="workspace.currentView === 'settings'" :change-source="actions.switchCoreSource"
      ><template #java-analysis
        ><JavaAnalysisCard
          :session-id="workspace.activeSessionId"
          :game-root="workspace.gameOverview?.starsectorRoot ?? null" /></template></SettingsPage
    ><AboutPage v-else-if="workspace.currentView === 'about'" /><FileBrowser
      :target="workspace.activeManifest"
      v-else-if="workspace.currentView === 'file-browser' && workspace.activeManifest"
    /><CsvEditorPage
      v-else-if="workspace.currentView === 'table' && csvHost.target.value"
      :key="JSON.stringify(csvHost.target.value)"
      :target="csvHost.target.value"
      :host="csvHost"
      @inspect="inspect"
      @explain="fieldSubject = $event"
      v-model:detail-pane-expanded="detailPaneExpanded"
    /><WorkspaceModOverview v-else-if="workspace.currentView === 'mod-overview' && workspace.activeManifest" /><WorkspaceFileHistory
      v-else-if="workspace.currentView === 'file-history' && workspace.activeManifest"
    />
    <section
      v-else-if="workspace.currentView !== 'json-editor' || !workspace.activeManifest"
      class="empty-state ui-content-scroll ui-text-normal ui-layout-grid"
    >
      <n-spin size="large" />
      <h1 class="page-title">正在加载 Mod</h1>
      <p class="ui-text-muted ui-text-reset ui-text-wrap">{{ loadingModLabel }}</p>
    </section>
    <JsonEditorPage
      v-if="jsonHost.pageTarget.value"
      :key="JSON.stringify(jsonHost.pageTarget.value)"
      :target="jsonHost.pageTarget.value"
      :host="jsonHost"
      @inspect="inspect"
      ><template #csv="{ deleteFile }">
        <CsvEditorPage
          v-if="csvHost.target.value"
          :key="JSON.stringify(csvHost.target.value)"
          :target="csvHost.target.value"
          :host="csvHost"
          @inspect="inspect"
          v-model:detail-pane-expanded="detailPaneExpanded"
        >
          <template #file-actions><n-button type="error" secondary @click="deleteFile">删除文件</n-button></template>
        </CsvEditorPage>
      </template></JsonEditorPage
    ></MainWindowFrame
  >
</template>

<script setup lang="ts">
import { useJsonEditorStore } from '@/stores/json-editor.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { selectCsvAssociatedSpecs } from '@/app/composables/csv-editor/csv-associated-spec-selection';
import { useWorkspaceCsvEditorHost } from '@/app/composables/use-workspace-csv-editor-host';
import { useContextMenuScope } from '@/app/composables/use-context-menu';
import { computed, defineAsyncComponent, onMounted, onUnmounted, provide, ref, shallowRef, watch } from 'vue';
import { createModNavigationPanel, modNavigationPanelKey } from '@/app/composables/use-mod-navigation-panel';
import MainWindowFrame from '@/app/components/MainWindowFrame.vue';
import TitleBar from '@/app/TitleBar.vue';
import ProjectSyncNotice from '@/app/components/ProjectSyncNotice.vue';
import WriteRecoveryNotice from '@/app/components/WriteRecoveryNotice.vue';
import ModNavigation from '@/app/components/ModNavigation.vue';
import ModTabsBar from '@/app/components/ModTabsBar.vue';
import { useSettingsStore } from '@/stores/settings.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import type { WorkspaceSearchMatch } from '@/domain/workspace/entity-locations';
import { useCsvHistoryLimit } from '@/app/composables/use-app-lifecycle-assembly';
import { useWorkspaceNavigationActions } from '@/app/composables/use-workspace-navigation-actions';
import { useWorkspaceShellActions } from '@/app/composables/use-workspace-shell-actions';
import { useWorkspaceShellLifecycle } from '@/app/composables/use-workspace-shell-lifecycle';
import { useWorkspaceJsonEditorHost } from '@/app/composables/use-workspace-json-editor-host';
import { useMainWindowShortcuts } from '@/app/composables/use-main-window-shortcuts';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useWindowCloseParticipant } from '@/app/composables/use-window-close-state';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useDraftSessionsStore } from '@/stores/draft-sessions.store';
import { useProjectStore } from '@/stores/project.store';
import { debugLog } from '@/shared/runtime/app-log-queue';
import { setRuntimeErrorContext } from '@/app/runtime-error-monitor';

import type { CsvFieldSubject, RelationSubject } from '@/shared/types';
import type { RecordLocation } from '@/domain/workspace/entity-relations';

const WorkspaceFieldSources = defineAsyncComponent(() => import('@/app/components/workspace/WorkspaceFieldSources.vue'));
const WorkspaceEntityRelations = defineAsyncComponent(() => import('@/app/components/workspace/WorkspaceEntityRelations.vue'));
const WorkspaceEntitySearch = defineAsyncComponent(() => import('@/app/components/workspace/WorkspaceEntitySearch.vue'));
const OverviewPage = defineAsyncComponent(() => import('@/app/components/OverviewPage.vue'));
const SettingsPage = defineAsyncComponent(() => import('@/app/components/SettingsPage.vue'));
const JavaAnalysisCard = defineAsyncComponent(() => import('@/app/components/java-analysis/JavaAnalysisCard.vue'));
const AboutPage = defineAsyncComponent(() => import('@/app/components/AboutPage.vue'));
const CsvEditorPage = defineAsyncComponent(() => import('@/app/components/csv-editor/CsvEditorPage.vue'));
const FileBrowser = defineAsyncComponent(() => import('@/app/components/file-browser/FileBrowser.vue'));
const WorkspaceModOverview = defineAsyncComponent(() => import('@/app/components/workspace/WorkspaceModOverview.vue'));
const WorkspaceFileHistory = defineAsyncComponent(() => import('@/app/components/workspace/WorkspaceFileHistory.vue'));
const JsonEditorPage = defineAsyncComponent(() => import('@/app/components/json-editor/JsonEditorPage.vue'));
const modNavigationPanel = createModNavigationPanel();
const detailPaneExpanded = ref(true);
provide(modNavigationPanelKey, modNavigationPanel);
const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const jsonHost = useWorkspaceJsonEditorHost();
const csvHost = useWorkspaceCsvEditorHost(() => settings.starsectorRoot ?? null);
const navigation = useWorkspaceNavigationActions();
const tables = useCsvEditorStore();
useCsvHistoryLimit(tables);
const currentCsvTab = computed(() => (workspace.activeModRoot ? tables.getCsvModState(workspace.activeModRoot)?.currentTab : null));
const project = useProjectStore();
const draftSessions = useDraftSessionsStore();
const feedback = useAppFeedback();
const actions = useWorkspaceShellActions(feedback);
const flushWorkspace = useWorkspaceShellLifecycle(feedback, (candidates) => selectCsvAssociatedSpecs(feedback, candidates));
const saveCommand = useSaveCommandStore();
const searchOpen = ref(false);
const fieldSubject = shallowRef<CsvFieldSubject | null>(null);
const relations = shallowRef<RelationSubject | null>(null);
function inspect({ sessionId, entry }: RelationSubject) {
  fieldSubject.value = null;
  relations.value = { sessionId, entry };
}
function locateRecord(location: RecordLocation, field?: string, original = false) {
  fieldSubject.value = null;
  searchOpen.value = false;
  relations.value = null;
  navigation.locateRecord(location, field, original);
}
function showSearch() {
  searchOpen.value = true;
}
function locateEntity(match: WorkspaceSearchMatch) {
  searchOpen.value = false;
  navigation.locateEntity(match);
}
useMainWindowShortcuts(feedback, showSearch);
const hasUnsavedMainWindowChanges = computed(() => workspace.loadedModList.some((mod) => draftSessions.hasUnsavedWorkForMod(mod.modRoot)));
const releaseRuntimeErrorContext = setRuntimeErrorContext(() => ({
  page: workspace.currentView,
  jsonPage: workspace.currentView === 'json-editor' ? workspace.jsonPage : null,
  csvTab: workspace.currentView === 'table' ? currentCsvTab.value : null,
  modRoot: workspace.activeModRoot,
  sessionId: workspace.activeSessionId,
  targetId: useJsonEditorStore().active?.target.value?.id ?? null,
  dirty: String(hasUnsavedMainWindowChanges.value),
  saving: String(saveCommand.hasPendingSave()),
}));
useContextMenuScope({
  identity: () => JSON.stringify([workspace.currentView, workspace.jsonPage, workspace.activeModRoot]),
  canRefresh: () => actions.canRefreshOverview.value,
  refresh: () => (workspace.currentView === 'overview' ? actions.refreshWorkspace() : actions.refreshModOverview(workspace.activeModRoot!)),
});
const closeParticipant = useWindowCloseParticipant({
  activeSessionId: () => workspace.activeSessionId,
  activePath: () => {
    const target = csvHost.target.value;
    if (!target) return;
    return project.tableWriteTargets.find((file) => file.sessionId === target.sessionId && file.table === target.table)?.path;
  },
  acceptReleasedSessions: actions.acceptReleasedSessions,
  settle: actions.settleWorkspaceOpenings,
  flush: flushWorkspace,
  dirtyForScope: (scope) =>
    scope.kind === 'sessions'
      ? [...project.manifests.values()].some(
          (manifest) => scope.sessionIds.includes(manifest.sessionId) && draftSessions.hasUnsavedWorkForMod(manifest.modRoot),
        )
      : hasUnsavedMainWindowChanges.value,
  content: '以下文档有未保存修改，关闭后将丢弃这些修改：',
  dirty: hasUnsavedMainWindowChanges,
  title: '放弃未保存修改并关闭？',
});
const activeDocument = computed(() =>
  csvHost.target.value
    ? tables.getTableEditor(csvHost.target.value)
    : workspace.currentView === 'json-editor'
      ? useJsonEditorStore().active
      : null,
);
async function saveActiveDocument() {
  const document = activeDocument.value;
  if (!document) return;
  const context = { paths: workspace.activeModRoot ? [workspace.activeModRoot] : [] };
  try {
    const result = await document.save();
    if (result.status === 'noop') feedback.info('没有需要保存的修改', context);
  } catch (error) {
    feedback.error(error, '保存文档失败', context);
  }
}
const loadingModLabel = computed(() => {
  const activeModRoot = workspace.activeModRoot;
  if (!activeModRoot) return '';
  return workspace.loadedModList.find((mod) => mod.modRoot === activeModRoot)?.displayName || activeModRoot;
});

watch(
  activeDocument,
  (active) => {
    if (active) {
      saveCommand.registerActiveSaveHandler(saveActiveDocument);
    } else {
      saveCommand.unregisterActiveSaveHandler(saveActiveDocument);
    }
  },
  { immediate: true },
);

watch(
  () => [workspace.currentView, workspace.jsonPage, workspace.activeModRoot, currentCsvTab.value],
  (identity, previous) => {
    fieldSubject.value = null;
    debugLog('page.entered', () => ({ identity: JSON.stringify(identity), previous: JSON.stringify(previous ?? []) }));
  },
  { immediate: true },
);

const disconnectCodeLocations = navigation.connectCodeLocations(() => {
  fieldSubject.value = null;
  searchOpen.value = false;
  relations.value = null;
});
onUnmounted(() => {
  disconnectCodeLocations();
  releaseRuntimeErrorContext();
  saveCommand.unregisterActiveSaveHandler(saveActiveDocument);
});

onMounted(() => {
  void closeParticipant.install().catch((error) => feedback.error(error, '登记关闭保护失败'));
});
</script>
