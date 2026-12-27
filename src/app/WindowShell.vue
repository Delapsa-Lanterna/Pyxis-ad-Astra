<template>
  <n-config-provider :locale="zhCN" :theme="naiveTheme" :theme-overrides="themeOverrides">
    <n-message-provider :duration="0" closable container-class="app-toast-container">
      <n-dialog-provider>
        <WindowRuntime :when-root-ready="coreSource.whenRootReady"
          ><WindowTooltip />
          <div v-if="title" class="app-frame app-frame-child ui-content-grid ui-content-contained">
            <TitleBar :title="title" :subtitle="windowModName" /><slot />
          </div>
          <slot v-else
        /></WindowRuntime>
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>

<script setup lang="ts">
import { computed, onScopeDispose } from 'vue';
import WindowTooltip from '@/app/components/WindowTooltip.vue';
import zhCN from 'naive-ui/es/locales/common/zhCN';
import { darkTheme } from 'naive-ui/es/themes';
import { IMMERSIVE_COLORS } from '@/domain/immersive/appearance';
import { editorThemeColors } from '@/domain/settings/theme';
import WindowRuntime from '@/app/WindowRuntime.vue';
import TitleBar from '@/app/TitleBar.vue';
import { managedWindowContext, windowModName } from '@/windows/window-context.window';
import { useCoreAssetsLifecycle } from '@/app/composables/use-core-assets';
import { useSettingsStore } from '@/stores/settings.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { buildThemeOverrides } from '@/app/theme-overrides';
import { useThemeDomEffect } from '@/app/composables/settings/use-theme-dom-effect';
import { useAppSettings } from '@/app/composables/use-app-lifecycle-assembly';
import { useWindowImageRuntimeLifetime } from '@/app/composables/use-window-image-runtime';
import { logIdentity } from '@/shared/lib/log-fields';
import { setRuntimeErrorContext } from '@/app/runtime-error-monitor';
import { useDraftSessionsStore } from '@/stores/draft-sessions.store';
import { useSaveCommandStore } from '@/stores/save-command.store';

const props = withDefaults(
  defineProps<{ mode?: 'main' | 'child'; appearance?: 'application' | 'editor' | 'immersive'; title?: string }>(),
  {
    mode: 'child',
    appearance: 'application',
    title: '',
  },
);

const settings = useSettingsStore();
const workspace = useWorkspaceStore();
const draftSessions = useDraftSessionsStore();
const saveCommands = useSaveCommandStore();
onScopeDispose(
  setRuntimeErrorContext(() => ({
    ...(() => {
      const identity = managedWindowContext.value?.identity;
      const modRoot = identity && 'modRoot' in identity ? identity.modRoot : null;
      return {
        windowDirty: String(modRoot ? draftSessions.hasUnsavedWorkForMod(modRoot) : false),
        windowSaving: String(modRoot ? saveCommands.hasPendingSave(modRoot) : false),
      };
    })(),
    windowMode: props.mode,
    windowTitle: props.title || null,
    windowModName: windowModName.value || null,
    windowKind: managedWindowContext.value?.kind ?? null,
    ...logIdentity(managedWindowContext.value?.identity, 'window'),
    windowLabel: managedWindowContext.value?.label ?? null,
    windowTarget: managedWindowContext.value
      ? managedWindowContext.value.identity.type === 'text-editor' || managedWindowContext.value.identity.type === 'recovery'
        ? managedWindowContext.value.identity.path
        : 'id' in managedWindowContext.value.identity
          ? managedWindowContext.value.identity.id
          : null
      : null,
  })),
);
const coreContext = computed(() => {
  const identity = managedWindowContext.value?.identity;
  return {
    sessionId: identity && 'sessionId' in identity ? identity.sessionId : workspace.activeSessionId,
    starsectorRoot: workspace.gameOverview?.starsectorRoot ?? null,
  };
});
useWindowImageRuntimeLifetime();
const coreSource = useCoreAssetsLifecycle(coreContext, () => settings.savedStarsectorRoot, props.mode);
useAppSettings(props.mode);
const colors = computed(() => {
  if (props.appearance === 'immersive') return IMMERSIVE_COLORS;
  return props.appearance === 'editor' ? editorThemeColors(settings.themeColors) : settings.themeColors;
});
const theme = computed(() => (props.appearance === 'immersive' ? ('dark' as const) : settings.theme));
const naiveTheme = computed(() => (theme.value === 'dark' ? darkTheme : null));
useThemeDomEffect(() => ({ colors: colors.value, theme: theme.value }));
const themeOverrides = computed(() => buildThemeOverrides(colors.value, settings.interfaceFontFamily, props.appearance));
</script>
