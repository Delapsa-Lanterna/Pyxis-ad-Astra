import { expect, it } from 'vitest';
import { APP_THEMES } from '@/shared/types';
import { ACCENT_PRESETS, createThemeColors, editorThemeColors } from './theme';

function contrast(first: string, second: string) {
  function luminance(hex: string) {
    const channel = (start: number) => {
      const value = parseInt(hex.slice(start, start + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.05 + 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  }
  const ratio = luminance(first) / luminance(second);
  return Math.max(ratio, 1 / ratio);
}

const accents = [
  ...ACCENT_PRESETS.map((tone) => tone.hex),
  '#000000',
  '#ffffff',
  '#ff0000',
  '#00ff00',
  '#0000ff',
  '#ffff00',
  '#00ffff',
  '#ff00ff',
];

it.each(APP_THEMES)('keeps source text readable on the page and both selections in %s mode', (theme) => {
  for (const accent of accents) {
    const colors = createThemeColors(accent, theme);
    expect(contrast(colors.panel, colors.editorSelection), accent).toBeGreaterThanOrEqual(1.4);
    for (const background of [colors.panel, colors.editorSelection, colors.surfaceActive]) {
      for (const ink of [colors.text, colors.textSoft, colors.editorAccent, colors.editorValue, colors.success])
        expect(contrast(ink, background), [accent, ink, background].join(' ')).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it.each(APP_THEMES)('keeps active editor controls and supporting text legible in %s mode', (theme) => {
  for (const accent of accents) {
    const colors = editorThemeColors(createThemeColors(accent, theme));
    const { primary, primarySoft, panel, panelMuted, onPrimary, muted, danger, warning } = colors;
    for (const fill of [panel, panelMuted, primarySoft]) {
      for (const ink of [primary, muted, warning, danger])
        expect(contrast(ink, fill), [accent, ink, fill].join(' ')).toBeGreaterThanOrEqual(4.5);
    }
    for (const fill of [primary, colors.primaryHover, colors.primaryPressed])
      expect(contrast(onPrimary, fill), [accent, onPrimary, fill].join(' ')).toBeGreaterThanOrEqual(4.5);
  }
});
