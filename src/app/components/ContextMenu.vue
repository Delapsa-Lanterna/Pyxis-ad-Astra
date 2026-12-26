<template>
  <slot />
  <n-dropdown
    v-if="menu"
    class="window-context-menu ui-control-border"
    size="small"
    :theme-overrides="menuTheme"
    trigger="manual"
    :show="true"
    :style="{ '--context-y': menu.y + 'px' }"
    :x="menu.x"
    :y="menu.y"
    :options="options"
    :keyboard="false"
    :value="activeKey"
    :render-option="({ node }) => h('div', { onMousedown: preventBlur }, [node])"
    placement="bottom-start"
    @select="select"
    @clickoutside="close"
  />
</template>
<script setup lang="ts">
import { computed, h, watch } from 'vue';
import { useThemeVars } from 'naive-ui/es/composables';
import { NDropdown } from 'naive-ui/es/dropdown';
import { useWindowContextMenu, type ContextMenuHost } from '@/app/composables/use-context-menu';
const props = defineProps<{ host: ContextMenuHost }>();
const { menu, options, close, select, activeKey, preventBlur } = useWindowContextMenu(props.host);
watch(
  activeKey,
  (key) => {
    if (!key) return;
    const menuEl = document.querySelector<HTMLElement>('.window-context-menu');
    if (menuEl && menuEl.scrollHeight > menuEl.clientHeight)
      menuEl.querySelector<HTMLElement>('.n-dropdown-option-body--active')?.scrollIntoView({ block: 'nearest' });
  },
  { flush: 'post' },
);
const theme = useThemeVars();
const menuTheme = computed(() => ({
  fontSizeSmall: '12px',
  optionHeightSmall: '30px',
  borderRadius: '5px',
  optionColorActive: theme.value.hoverColor,
  optionTextColorActive: theme.value.textColor2,
  peers: { Popover: { boxShadow: 'none' } },
}));
</script>
