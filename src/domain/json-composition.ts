import type { JsonComposition } from '@/shared/types';
import type { JsonValue, RowData } from '@/shared/types';
import { AppError } from '@/shared/lib/errors';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { captureJsonEdits } from '@/shared/lib/json-edits';
import { deepClone } from '@/shared/lib/starsector';
import { isRowData } from '@/shared/lib/row-data';

export const REPLACE_NOTICE =
  '你修改了从其他文件继承的内容。保存后，游戏会使用这份文件替换同一路径的全部内容。文件路径会加入 mod_info.json 的 replace 列表。可撤销本次修改。';
const REPLACE_UNSUPPORTED = 'settings.json 只能在继承的列表后追加内容。';

/** Only paths declared by the owning mod can replace an entire composable document. */
export function jsonReplacementPaths(manifest: RowData | null) {
  const entries = manifest?.replace;
  return new Set(
    Array.isArray(entries)
      ? entries
          .filter((path) => typeof path === 'string')
          .map((path) => path.replaceAll('\\', '/'))
          .filter((path) => path !== 'data/config/settings.json')
      : [],
  );
}

/** File intent belongs to a draft version, never to an authored JSON field. */
export function compositionForDraft(composition: JsonComposition | undefined, replacement?: RowData) {
  return composition && replacement ? { ...composition, replace: true } : composition;
}

type ValueLayer = Pick<JsonComposition['layers'][number], 'data' | 'replace'>;
type Composition<T extends ValueLayer> = Omit<JsonComposition, 'layers'> & { layers: readonly T[] };

export function composeJson<T extends ValueLayer>(local: RowData, composition?: Composition<T>): RowData {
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
      if (!Array.isArray(current)) throw new AppError(`无法合并字段 ${key}，原值应为数组`, { code: 'json.merge_type' });
      // Only the leading instruction in a supplemental source is consumed by LoadingUtils.
      if (arrayReplaces(key, current.length, value)) current.length = 0;
      for (let i = arrayStart(value); i < value.length; i++) current.push(deepClone(value[i]!));
      target[key] = current;
    } else if (isRowData(value)) {
      const current = target[key] === undefined ? (Object.create(null) as RowData) : target[key];
      if (!isRowData(current)) throw new AppError(`无法合并字段 ${key}，原值应为对象`, { code: 'json.merge_type' });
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

type PathInput<T> = { value: JsonValue; layer: T | null };

// Arrays append or replace whole items. Their displayed indices are never paths to overrides of inherited fields.
function arraySource<T extends ValueLayer>(inputs: PathInput<T>[], base: T, path: string[], depth: number) {
  const index = Number(path[depth + 1]);
  let length = 0,
    origin: { source: T; path: string[] } | null = null;
  for (const { value, layer } of inputs) {
    if (!Array.isArray(value)) continue;
    if (layer !== base && arrayReplaces(path[depth]!, length, value)) {
      length = 0;
      origin = null;
    }
    const start = layer === base ? 0 : arrayStart(value);
    const offset = index - length + start;
    if (offset >= start && offset < value.length) {
      const original = [...path.slice(0, depth + 1), String(offset), ...path.slice(depth + 2)];
      origin = layer && compositionValue(layer.data, original) !== undefined ? { source: layer, path: original } : null;
    }
    length += value.length - start;
  }
  return origin ?? { source: null, path };
}

// Follow only the selected path. Rebuilding the whole document for each field also visits unrelated values and drafts.
function compositionField<T extends ValueLayer>(local: RowData, composition: Composition<T>, path: string[]) {
  const base = composition.layers[0];
  const empty = { source: null, restore: false, path };
  if (!base || composition.replace || !path.length) return empty;
  const override = composition.layers.findLast((layer) => layer.replace);
  if (override) return compositionValue(override.data, path) === undefined ? empty : { source: override, restore: false, path };

  let inputs: PathInput<T>[] = composition.layers.map((layer) => ({ value: layer.data, layer }));
  inputs.push({ value: local, layer: null });
  for (const [depth, key] of path.entries()) {
    const next: PathInput<T>[] = [];
    const excluded = composition.excluded.includes(key);
    for (const { value, layer } of inputs) {
      if (excluded && layer !== base) continue;
      if (isRowData(value) && Object.hasOwn(value, key)) next.push({ value: value[key]!, layer });
    }
    const last = next.at(-1);
    if (!last) return empty;
    if (depth === path.length - 1) return { source: last.layer, path, restore: last.layer === null && next.length > 1 };
    if (Array.isArray(last.value)) return { ...arraySource(next, base, path, depth), restore: false };
    if (!isRowData(last.value)) return empty;
    inputs = next;
  }
  return empty;
}

/** Read-only projections retain the author's layer and physical array indices without creating write targets. */
export function projectJsonLayers<T extends ValueLayer>(layers: readonly T[], excluded: string[] = []) {
  const composition = { layers, excluded, replace: false };
  const data = composeJson({}, composition);
  return {
    data,
    origin(path: string[]) {
      const match = compositionField({}, composition, path);
      return match.source ? { layer: match.source, path: match.path } : null;
    },
  };
}

/** Resolve one displayed field into a file path without materializing the merged document. */
export function compositionPosition(local: RowData, composition: JsonComposition | undefined, path: string[]) {
  if (!composition || composition.replace || !composition.layers.length)
    return compositionValue(local, path) === undefined ? null : { source: null, path };
  const layers = [...composition.layers, { data: local, replace: false, source: null }];
  const match = compositionField({}, { ...composition, layers }, path);
  if (!match.source || compositionValue(match.source.data, match.path) === undefined) return null;
  return { source: match.source.source, path: match.path };
}

export function compositionOrigin(local: RowData, composition: JsonComposition, path: string[]): string | null {
  const { source: layer } = compositionField(local, composition, path);
  return layer ? (layer.source.source === 'core' ? '原版' : layer.source.root.split(/[/\\]/).at(-1)!) : null;
}

export function hasRestorableCompositionValue(local: RowData, composition: JsonComposition, path: string[]): boolean {
  return compositionField(local, composition, path).restore;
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
