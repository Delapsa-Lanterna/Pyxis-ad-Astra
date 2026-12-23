import type { JsonComposition } from '@/shared/types';
import type { JsonValue, RowData } from '@/shared/types';
import { AppError } from '@/shared/lib/errors';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { captureJsonEdits } from '@/shared/lib/json-edits';
import { deepClone } from '@/shared/lib/starsector';
import { isRowData } from '@/shared/lib/row-data';

// Local-only marker: the object replaces its base layers and keeps the sparse draft it replaced for undo.
export const REPLACE_BASE_KEY = '__replaceBase';
const REPLACE_NOTICE = '已修改继承列表中的已有项，当前文件改为整体取代基础内容；保存时会将路径写入 mod_info.json 的 replace，可撤销。';
const REPLACE_UNSUPPORTED = 'settings.json 不支持整体取代，无法修改继承列表中的已有项。';

function withoutReplaceBase(value: RowData): RowData {
  const rest = { ...value };
  delete rest[REPLACE_BASE_KEY];
  return rest;
}

export function replacesBase(local: JsonValue | undefined): boolean {
  if (!isRowData(local)) return false;
  return (
    Object.hasOwn(local, REPLACE_BASE_KEY) ||
    Object.values(local).some((value) => isRowData(value) && Object.hasOwn(value, REPLACE_BASE_KEY))
  );
}

export function composeJson(local: RowData, composition?: JsonComposition): RowData {
  if (Object.hasOwn(local, REPLACE_BASE_KEY)) return withoutReplaceBase(local);
  if (!composition || composition.replace) return local;
  const override = composition.layers.findLast((layer) => layer.replace);
  if (override) return deepClone(override.data);
  const values = [...composition.layers.map((layer) => layer.data), local];
  const result = deepClone(values[0]!);
  for (const source of values.slice(1)) mergeJson(result, source, composition.excluded);
  return result;
}

// Never stringify supplemental scalars to mimic LoadingUtils. The editor must preserve the written
// JSON types for validation, value controls and lossless saves, including false, zero and null.
function mergeJson(target: RowData, source: RowData, excluded: string[]) {
  for (const [key, value] of Object.entries(source)) {
    if (excluded.includes(key)) continue;
    if (Array.isArray(value)) {
      const current = target[key] === undefined ? [] : target[key];
      if (!Array.isArray(current)) throw new AppError(`合并字段 ${key} 需要数组`, { code: 'json.merge_type' });
      // Only the leading instruction in a supplemental source is consumed by LoadingUtils.
      if (arrayReplaces(key, current.length, value)) current.length = 0;
      for (let i = arrayStart(value); i < value.length; i++) current.push(deepClone(value[i]!));
      target[key] = current;
    } else if (isRowData(value)) {
      const current = target[key] === undefined ? {} : target[key];
      if (!isRowData(current)) throw new AppError(`合并字段 ${key} 需要对象`, { code: 'json.merge_type' });
      if (Object.hasOwn(value, REPLACE_BASE_KEY)) target[key] = withoutReplaceBase(deepClone(value));
      else {
        target[key] = current;
        mergeJson(current, value, excluded);
      }
    } else target[key] = value;
  }
}

function arrayStart(value: readonly JsonValue[]) {
  return value[0] === 'core_clearArray' ? 1 : 0;
}
function arrayReplaces(key: string, currentLength: number, value: readonly JsonValue[]) {
  const name = key.toLowerCase();
  return arrayStart(value) === 1 || (currentLength === 4 && /color|button/.test(name)) || name.startsWith('music_');
}

export function compositionValue(value: RowData, path: readonly string[]): JsonValue | undefined {
  let current: JsonValue | undefined = value;
  for (const key of path) current = current !== null && typeof current === 'object' ? (current as RowData)[key] : undefined;
  return current;
}

export function compositionPath(path: string): string[] {
  return [...path.matchAll(/(?:^|\.)([^.[\]]+)|\[("(?:[^"\\]|\\.)*"|\d+)\]/g)]
    .map((match) => match[1] ?? (match[2]!.startsWith('"') ? (JSON.parse(match[2]!) as string) : match[2]!))
    .filter((key) => key !== '__extra');
}

export function setCompositionValue(local: RowData, path: readonly string[], value: JsonValue | undefined): RowData {
  if (!path.length) return value as RowData;
  const result = deepClone(local);
  let parent = result;
  for (const key of path.slice(0, -1)) parent = (parent[key] ??= {}) as RowData;
  if (value === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = value;
  return result;
}

export function compositionOrigin(local: RowData, composition: JsonComposition, path: string[]): string | null {
  if (replacesBase(local)) return null;
  const arrayIndex = path.findIndex((key, index) => {
    if (!/^\d+$/.test(key)) return false;
    const parent = path.slice(0, index);
    return (
      Array.isArray(compositionValue(local, parent)) ||
      composition.layers.some((layer) => Array.isArray(compositionValue(layer.data, parent)))
    );
  });
  if (arrayIndex >= 0 && !composition.replace) {
    const parent = path.slice(0, arrayIndex),
      index = Number(path[arrayIndex]);
    const inputs = [
      ...composition.layers.map((layer) => ({
        data: layer.data,
        label: layer.source.source === 'core' ? '原版' : layer.source.root.split(/[/\\]/).at(-1)!,
      })),
      { data: local, label: null },
    ];
    let length = 0,
      label: string | null = null;
    for (const [layer, input] of inputs.entries()) {
      const value = compositionValue(input.data, parent);
      if (!Array.isArray(value)) continue;
      if (arrayReplaces(parent.at(-1)!, length, value)) {
        length = 0;
        label = null;
      }
      const count = value.length - (layer ? arrayStart(value) : 0);
      if (index >= length && index < length + count) label = input.label;
      length += count;
    }
    return label;
  }
  if (composition.replace || compositionValue(local, path) !== undefined) return null;
  const source = composition.layers.findLast((layer) => compositionValue(layer.data, path) !== undefined);
  return source ? (source.source.source === 'core' ? '原版' : source.source.root.split(/[/\\]/).at(-1)!) : null;
}

export function hasRestorableCompositionValue(local: RowData, composition: JsonComposition, path: string[]): boolean {
  if (compositionValue(local, path) === undefined) return false;
  const restored = composeJson(setCompositionValue(local, path, undefined), composition);
  return compositionValue(restored, path) !== undefined;
}

/**
 * Converts an edit of the composed value into the local draft. Arrays can only extend inherited items;
 * any other change of inherited array items switches the file object at `root` to whole-file replacement.
 */
export function editComposedJson(
  local: RowData,
  before: RowData,
  after: RowData,
  composition: JsonComposition | undefined,
  root: readonly string[] = [],
  normalize: (value: RowData) => RowData = (value) => value,
  replaceInheritedPaths: readonly (readonly string[])[] = [],
): ComposedJsonEdit {
  if (!composition) return { value: after, notice: null, rejected: false };
  const own = compositionValue(local, root);
  if (isRowData(own) && Object.hasOwn(own, REPLACE_BASE_KEY)) {
    // Returning to the content that was replaced restores the sparse draft, so undo leaves replacement mode.
    const restored = setCompositionValue(local, root, own[REPLACE_BASE_KEY] as RowData);
    if (stableDeepEqual(normalize(composeJson(restored, composition)), after)) return { value: restored, notice: null, rejected: false };
    const replaced = { ...(compositionValue(after, root) as RowData), [REPLACE_BASE_KEY]: own[REPLACE_BASE_KEY]! };
    return { value: setCompositionValue(local, root, replaced), notice: null, rejected: false };
  }
  let result = local;
  for (const edit of captureJsonEdits(before, after)) {
    if (!edit.path.length) return { value: after, notice: null, rejected: false };
    let value = edit.kind === 'set' ? edit.value : undefined;
    if (replaceInheritedPaths.some((path) => path.length < edit.path.length && path.every((part, index) => edit.path[index] === part))) {
      if (composition.excluded.length) return { value: local, notice: REPLACE_UNSUPPORTED, rejected: true };
      const target = replaceInheritedPaths.find(
        (path) =>
          path.length < edit.path.length &&
          path.every((part, index) => edit.path[index] === part) &&
          compositionValue(local, path) === undefined &&
          compositionValue(composeJson(local, composition), path) !== undefined,
      );
      if (!target) continue;
      const localTarget = isRowData(compositionValue(local, target)) ? deepClone(compositionValue(local, target) as RowData) : {};
      const key = edit.path[target.length];
      if (value === undefined) delete localTarget[key!];
      else localTarget[key!] = value;
      const replacedRoot = setCompositionValue(
        compositionValue(after, root) as RowData,
        edit.path.slice(root.length, target.length),
        localTarget,
      );
      const replaced = { ...replacedRoot, [REPLACE_BASE_KEY]: isRowData(own) ? own : {} };
      return { value: setCompositionValue(local, root, replaced), notice: REPLACE_NOTICE, rejected: false };
    }
    if (Array.isArray(value)) {
      const original = compositionValue(local, edit.path);
      if (!composition.replace && composition.layers.length && Array.isArray(original) && arrayStart(original)) {
        // Preserve the existing source instruction even when the displayed list becomes empty.
        result = setCompositionValue(result, edit.path, [original[0]!, ...value]);
        continue;
      }
      const inherited = compositionValue(composeJson(setCompositionValue(local, edit.path, undefined), composition), edit.path);
      if (Array.isArray(inherited) && inherited.length && !arrayReplaces(edit.path.at(-1)!, inherited.length, value)) {
        if (!stableDeepEqual(value.slice(0, inherited.length), inherited)) {
          if (composition.excluded.length) return { value: local, notice: REPLACE_UNSUPPORTED, rejected: true };
          const replaced = { ...(compositionValue(after, root) as RowData), [REPLACE_BASE_KEY]: isRowData(own) ? own : {} };
          return { value: setCompositionValue(local, root, replaced), notice: REPLACE_NOTICE, rejected: false };
        }
        value = value.length > inherited.length ? value.slice(inherited.length) : undefined;
      }
    }
    result = setCompositionValue(result, edit.path, value);
  }
  return { value: result, notice: null, rejected: false };
}

export interface ComposedJsonEdit {
  value: RowData;
  notice: string | null;
  rejected: boolean;
}

/** Removes the local replacement marker and reports whether the save must add the file to `replace`. */
export function takeReplaceBase(value: RowData, root: readonly string[] = []): { value: RowData; replace: boolean } {
  const own = compositionValue(value, root);
  if (!isRowData(own) || !Object.hasOwn(own, REPLACE_BASE_KEY)) return { value, replace: false };
  return { value: setCompositionValue(value, root, withoutReplaceBase(own)), replace: true };
}
