import type { JsonComposition } from '@/shared/types';
import type { JsonValue, RowData } from '@/shared/types';
import { AppError } from '@/shared/lib/errors';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { captureJsonEdits } from '@/shared/lib/json-edits';
import { deepClone } from '@/shared/lib/starsector';
import { isRowData } from '@/shared/lib/row-data';

export const REPLACE_NOTICE = '已修改继承内容，当前文件改为整体取代基础内容。保存时会将路径写入 mod_info.json 的 replace，可撤销。';
const REPLACE_UNSUPPORTED = 'settings.json 不支持整体取代，无法修改继承列表中的已有项。';

/** File intent belongs to a draft version, never to an authored JSON field. */
export function compositionForDraft(composition: JsonComposition | undefined, replacement?: RowData) {
  return composition && replacement ? { ...composition, replace: true } : composition;
}

export function composeJson(local: RowData, composition?: JsonComposition): RowData {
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
      const current = target[key] === undefined ? (Object.create(null) as RowData) : target[key];
      if (!isRowData(current)) throw new AppError(`合并字段 ${key} 需要对象`, { code: 'json.merge_type' });
      target[key] = current;
      mergeJson(current, value, excluded);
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
  for (const key of path)
    current = current !== null && typeof current === 'object' && Object.hasOwn(current, key) ? (current as RowData)[key] : undefined;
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
  for (const key of path.slice(0, -1)) parent = (parent[key] ??= Object.create(null) as RowData) as RowData;
  if (value === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = value;
  return result;
}

export function compositionOrigin(local: RowData, composition: JsonComposition, path: string[]): string | null {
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

/** Materializes one file when a requested removal or replacement cannot be encoded by merging. */
export function replaceComposedRoot(
  local: RowData,
  after: RowData,
  composition: JsonComposition,
  root: readonly string[] = [],
): ComposedJsonEdit {
  if (composition.excluded.length) return { value: local, notice: REPLACE_UNSUPPORTED, rejected: true };
  const own = compositionValue(local, root);
  return {
    value: setCompositionValue(local, root, compositionValue(after, root)),
    replacement: isRowData(own) ? own : {},
    notice: REPLACE_NOTICE,
    rejected: false,
  };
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
  options: {
    root?: readonly string[];
    normalize?: (value: RowData) => RowData;
    replaceInheritedPaths?: readonly (readonly string[])[];
    replacement?: RowData;
  } = {},
): ComposedJsonEdit {
  const { root = [], normalize = (value) => value, replaceInheritedPaths = [], replacement } = options;
  if (replacement) {
    // Compare with the current lower layers, even while displaying a whole-file draft.
    const restored = setCompositionValue(local, root, replacement);
    const layers = composition && { ...composition, replace: false };
    if (stableDeepEqual(normalize(composeJson(restored, layers)), after)) return { value: restored, notice: null, rejected: false };
    return { value: after, replacement, notice: null, rejected: false };
  }
  if (!composition) return { value: after, notice: null, rejected: false };
  let result = local;
  const edits = captureJsonEdits(before, after);
  for (const edit of edits) {
    if (!edit.path.length) return { value: after, notice: null, rejected: false };
    let value = edit.kind === 'set' ? edit.value : undefined;
    const target = replaceInheritedPaths.find(
      (path) =>
        path.length < edit.path.length &&
        path.every((part, index) => edit.path[index] === part) &&
        compositionValue(local, path) === undefined &&
        compositionValue(before, path) !== undefined,
    );
    if (target) {
      let entries: RowData = Object.create(null);
      for (const item of edits) {
        if (item.kind === 'set' && target.every((key, i) => item.path[i] === key))
          entries = setCompositionValue(entries, item.path.slice(target.length), item.value);
      }
      return replaceComposedRoot(local, setCompositionValue(after, target, entries), composition, root);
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
        if (!stableDeepEqual(value.slice(0, inherited.length), inherited)) return replaceComposedRoot(local, after, composition, root);
        value = value.length > inherited.length ? value.slice(inherited.length) : undefined;
      }
    }
    result = setCompositionValue(result, edit.path, value);
  }
  return { value: result, notice: null, rejected: false };
}

export interface ComposedJsonEdit {
  value: RowData;
  /** The sparse file to restore on undo, outside the user value and IPC payload. */
  replacement?: RowData;
  notice: string | null;
  rejected: boolean;
}
