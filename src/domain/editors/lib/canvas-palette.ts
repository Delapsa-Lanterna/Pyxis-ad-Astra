import type { ThemeColorTokens } from '@/domain/settings/theme';

export type CanvasBackdrop = 'panel' | 'additive';

export interface CanvasPalette {
  background: string;
  fontFamily: string;
  grid: string;
  highlight: string;
  marker: string;
  outline: string;
}

export function createCanvasPalette(colors: ThemeColorTokens, fontFamily: string, backdrop: CanvasBackdrop = 'panel'): CanvasPalette {
  return {
    // Additive sprites lose their color channels against a near-white surface.
    background: backdrop === 'additive' ? colors.canvasBackground : colors.panelMuted,
    fontFamily,
    grid: backdrop === 'additive' ? colors.faint + '40' : colors.border,
    highlight: colors.primary,
    marker: '#ffffff',
    outline: '#000000',
  };
}
