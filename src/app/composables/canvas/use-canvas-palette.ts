import { computed, watch } from 'vue';
import { createCanvasPalette, type CanvasBackdrop } from '@/domain/editors/lib/canvas-palette';
import { useSettingsStore } from '@/stores/settings.store';

export function useCanvasPalette(draw: () => void, backdrop?: CanvasBackdrop) {
  const settings = useSettingsStore();
  const palette = computed(() => createCanvasPalette(settings.themeColors, settings.canvasEditorFontFamily, backdrop));
  watch(palette, draw, { flush: 'post' });
  return palette;
}
