import { weaponCanvasPoint } from '@/domain/editors/lib/geometry';
import type { WeaponOperationPreview } from '@/domain/editors/editor-types';
import { centerMarkerStyle, barrelStyle } from '../../editors/canvas-styles';
import type { EditorTarget } from '@/domain/editors/editor-types';
import { findMirrorBarrelIndex, mirrorLateral, MIRROR_EPSILON } from '@/domain/editors/lib/mirror';
import { drawBarrelVisual, drawCrossMarker } from '../../editors/canvas-visuals';
import { renderCanvasBase, renderCanvasCursor, type CanvasScene } from '../../editors/canvas-scene';
import { renderWeaponImages, type WeaponImageScene } from '../../editors/weapon-images';

export interface SpecWeaponEditorScene {
  base: CanvasScene;
  assets: WeaponImageScene;
  mirrorMode: boolean;
  selected: number | null;
  hovered: EditorTarget | null;
  offsets: number[];
  angles: number[];
  preview: WeaponOperationPreview;
}
function toWeaponCanvas(scene: SpecWeaponEditorScene, x: number, y: number) {
  return weaponCanvasPoint({ x, y }, scene.base.center, scene.base.scale);
}
function renderPreview(ctx: CanvasRenderingContext2D, scene: SpecWeaponEditorScene, preview: NonNullable<WeaponOperationPreview>) {
  ctx.save();
  if (preview.kind === 'add') {
    drawBarrelVisual(ctx, {
      angle: 0,
      index: Math.floor(scene.offsets.length / 2),
      point: toWeaponCanvas(scene, preview.coord.x, preview.coord.y),
      style: barrelStyle(scene.base.palette, true, true, false),
    });
    if (scene.mirrorMode && Math.abs(preview.coord.y) > MIRROR_EPSILON) {
      drawBarrelVisual(ctx, {
        angle: 0,
        index: Math.floor(scene.offsets.length / 2) + 1,
        point: toWeaponCanvas(scene, preview.coord.x, mirrorLateral(preview.coord.y)),
        style: barrelStyle(scene.base.palette, true, true, false),
      });
    }
  }
  if (preview.kind === 'angle' && scene.selected !== null) {
    drawBarrelVisual(ctx, {
      angle: preview.angle,
      index: scene.selected,
      point: toWeaponCanvas(scene, scene.offsets[scene.selected * 2] || 0, scene.offsets[scene.selected * 2 + 1] || 0),
      style: barrelStyle(scene.base.palette, true, true, false),
    });
  }
  ctx.restore();
}
export function renderSpecWeaponEditorScene(ctx: CanvasRenderingContext2D, scene: SpecWeaponEditorScene): void {
  renderCanvasBase(ctx, scene.base);
  renderWeaponImages(ctx, scene.assets);
  ctx.globalAlpha = 1;
  drawCrossMarker(ctx, scene.base.center, centerMarkerStyle(scene.base.palette, false, false));
  const target = scene.selected ?? (scene.hovered?.kind === 'barrel' ? scene.hovered.i : null);
  const twin = scene.mirrorMode && target !== null ? findMirrorBarrelIndex(scene.offsets, target) : null;
  for (let i = 0; i < Math.floor(scene.offsets.length / 2); i++) {
    drawBarrelVisual(ctx, {
      angle: scene.angles[i] || 0,
      index: i,
      point: toWeaponCanvas(scene, scene.offsets[i * 2] || 0, scene.offsets[i * 2 + 1] || 0),
      style: barrelStyle(scene.base.palette, scene.selected === i, scene.hovered?.kind === 'barrel' && scene.hovered.i === i, twin === i),
    });
  }
  if (scene.preview) renderPreview(ctx, scene, scene.preview);
  renderCanvasCursor(ctx, scene.base);
}
