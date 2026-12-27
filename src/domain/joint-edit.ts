import type {
  EditWriteTarget,
  JointEditSnapshot,
  JointEditPrepared,
  JointConflictChoice,
  JointValue,
  JsonValue,
  DeepReadonly,
  RowData,
  EntityIdentityChange,
  CsvRowKeyMapping,
  JointEditRecord,
  FieldProblem,
  ProjectInvalidation,
  JointVariantCatalogKind,
  ReadonlyJsonValue,
  ReadonlyVariantEntry,
  CsvTableKey,
  EntityKind,
} from '@/shared/types';
import { deepClone, cell } from '@/shared/lib/starsector';
import { AppError } from '@/shared/lib/errors';
import { formatJsonInput } from '@/shared/lib/json-input';
import { entityContentIdField } from '@/domain/project/entity-definitions';
import { isRowData } from '@/shared/lib/row-data';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { renameVariantModules } from '@/shared/lib/starsector/variant-modules';
import { composeJson, compositionForDraft, editComposedJson, type ComposedJsonEdit } from '@/domain/json-composition';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { csvValueError } from '@/domain/schema/csv-value-validation';
import { createFsPathNormalizer, normalizeFsPath, normalizeRelPath, isAbsoluteFsPath, pathBelongsToRoot } from '@/shared/lib/paths';

export function jointWingVariant(data: ReadonlyJsonValue): string | null {
  return isRowData(data) && typeof data.variant === 'string' ? data.variant : null;
}

type WingDependency = Pick<ReadonlyVariantEntry, 'data' | 'specSource'>;

function wingVariantsAffected(entries: readonly WingDependency[], invalidation: ProjectInvalidation): boolean {
  // The preview graph follows the fighter variant itself. Its carrier and other variants can change independently.
  if (invalidation.tables.length || invalidation.renames?.length || invalidation.resources.some((resource) => resource.source !== 'mod'))
    return true;
  const changes = [...invalidation.paths, ...invalidation.resources.map((resource) => resource.relPath)];
  if (changes.some((path) => !/(?:^|\/)data\/variants\/.+\.variant$/i.test(normalizeRelPath(path)))) return true;
  const ids = new Set(invalidation.entities.map((entity) => entity.id));
  const changedPaths = new Set(changes.map(normalizeFsPath));
  const sources = new Set<string>();
  for (const { data, specSource } of entries) {
    if (ids.has(jointWingVariant(data))) return true;
    if (specSource) {
      sources.add(specSource.path);
      sources.add(specSource.relPath);
    }
  }
  for (const path of sources) if (changedPaths.has(normalizeFsPath(path))) return true;
  return false;
}

export function jointCatalogAffected(
  invalidation: ProjectInvalidation,
  kind: JointVariantCatalogKind,
  ready?: readonly WingDependency[],
): boolean {
  if (invalidation.session) return true;
  if (
    kind === 'wings' &&
    ready &&
    invalidation.entities.length &&
    invalidation.entities.every(({ kind, id }) => kind === 'variant' && id)
  ) {
    return wingVariantsAffected(ready, invalidation);
  }
  const tables: Record<JointVariantCatalogKind, CsvTableKey[]> = {
    weapons: ['weapons', 'descriptions'],
    wings: ['wings', 'ships', 'weapons', 'descriptions', 'hullmods', 'shipSystems'],
    hullmods: ['hullmods'],
    variants: ['ships'],
  };
  const entities: Record<JointVariantCatalogKind, EntityKind[]> = {
    weapons: ['weapon', 'projectile'],
    wings: ['ship', 'skin', 'variant', 'weapon', 'projectile', 'system'],
    hullmods: [],
    variants: ['variant', 'ship', 'skin'],
  };
  const roots: Record<JointVariantCatalogKind, string[]> = {
    weapons: ['data/weapons', 'data/shipsystems/wpn', 'data/strings/descriptions.csv'],
    wings: ['data/hulls', 'data/variants', 'data/weapons', 'data/hullmods', 'data/shipsystems', 'data/strings/descriptions.csv'],
    hullmods: ['data/hullmods'],
    variants: ['data/variants', 'data/hulls'],
  };
  return (
    invalidation.tables.some((table) => tables[kind].includes(table)) ||
    invalidation.entities.some((entity) => entities[kind].includes(entity.kind)) ||
    invalidation.paths.some((path) => {
      const changed = `/${normalizeRelPath(path)}`;
      return (
        /(?:^|\/)mod_info\.json$|\/data\/config(?:\/|$)/.test(changed) ||
        roots[kind].some((root) => changed.endsWith(`/${root}`) || changed.includes(`/${root}/`))
      );
    })
  );
}

export function jointSnapshotAffected(snapshot: DeepReadonly<JointEditSnapshot>, invalidation: ProjectInvalidation): boolean {
  if (invalidation.session) return true;
  const paths = [
    ...snapshot.baseVersions.map((version) => version.path),
    ...snapshot.referenceSettings.versions.map((version) => version.path),
    ...snapshot.records.flatMap((record) => [
      record.target.kind === 'spec' ? record.target.target.write.path : record.target.write.path,
      ...(record.source ? [record.source.path] : []),
      ...(record.composition?.layers.map((layer) => layer.source.path) ?? []),
    ]),
  ];
  return (
    invalidation.paths.some((path) => {
      const changed = isAbsoluteFsPath(path) ? path : `${snapshot.root.modRoot}/${path}`;
      return paths.some((source) => pathBelongsToRoot(source, changed) || pathBelongsToRoot(changed, source));
    }) ||
    invalidation.entities.some((entity) =>
      snapshot.records.some(
        (record) =>
          record.target.kind === 'spec' &&
          record.target.target.kind === entity.kind &&
          (entity.id === null || record.target.target.id === entity.id),
      ),
    )
  );
}

export function createJointProblemFilter(
  snapshot: JointEditSnapshot,
  values: Record<string, JointValue>,
  overrides: readonly string[] = [],
) {
  const pathKey = createFsPathNormalizer();
  const writes = new Set<string>();
  for (const record of snapshot.records) {
    if (!Object.hasOwn(values, record.key)) continue;
    if (record.source?.source !== 'mod' && !overrides.includes(record.key) && stableDeepEqual(values[record.key], record.value)) continue;
    const write = record.target.kind === 'spec' ? record.target.target.write : record.target.write;
    writes.add(pathKey(write.path));
  }
  return (issue: FieldProblem) =>
    !issue.location?.path ||
    issue.code === 'field.input_invalid' ||
    issue.code === 'write.version_conflict' ||
    writes.has(pathKey(issue.location.path));
}

export function jointCsvProblems(snapshot: JointEditSnapshot, values: Record<string, JointValue>): FieldProblem[] {
  return snapshot.records.flatMap((record) => {
    const value = values[record.key],
      target = record.target;
    if (target.kind !== 'csv' || value?.state !== 'present') return [];
    const data = jointObject(value);
    return getCsvColumnSchemas(target.table).flatMap((column): FieldProblem[] => {
      const message = csvValueError(column, cell(data[column.key]));
      return message
        ? [
            {
              severity: 'error',
              code: 'csv.value_invalid',
              path: JSON.stringify([record.key, column.key]),
              message: `${target.table} / ${Object.values(target.identity).join(' / ')} / ${column.key}：${message}`,
              location: { rowKey: target.rowKey, field: column.key, path: target.write.path, line: null, column: null },
            },
          ]
        : [];
    });
  });
}

export function jointObject(value: DeepReadonly<JointValue> | undefined): Readonly<RowData> {
  return value?.state === 'present' && isRowData(value.value) ? value.value : {};
}

export function jointReplacement(value: JointValue | undefined) {
  return value?.state === 'present' ? value.replacement : undefined;
}

export function jointEditValue(edit: ComposedJsonEdit): JointValue {
  return { state: 'present', value: edit.value, ...(edit.replacement ? { replacement: edit.replacement } : {}) };
}

export function jointRecordData(record: JointEditRecord, value: JointValue | undefined): RowData {
  return composeJson(jointObject(value) as RowData, compositionForDraft(record.composition, jointReplacement(value)));
}

/** Effective record content: composed records include their same-path base layers. */
export function jointEffectiveObject(snapshot: JointEditSnapshot, values: Readonly<Record<string, JointValue>>, key: string): RowData {
  const record = snapshot.records.find((record) => record.key === key);
  return record ? jointRecordData(record, values[key]) : (jointObject(values[key]) as RowData);
}

/** Applies a transform of the effective record content and keeps only the local difference in the draft. */
export function transformJointRecord(
  snapshot: JointEditSnapshot,
  values: Readonly<Record<string, JointValue>>,
  key: string,
  transform: (data: Readonly<RowData>) => RowData,
): { value: JointValue; notice: string | null } {
  const composition = snapshot.records.find((record) => record.key === key)?.composition;
  const local = jointObject(values[key]) as RowData,
    replacement = jointReplacement(values[key]),
    before = composeJson(local, compositionForDraft(composition, replacement));
  const edit = editComposedJson(local, before, transform(before), composition, { replacement });
  if (edit.rejected) throw new AppError(edit.notice!, { action: 'update-joint-record', code: 'json.replace_unsupported' });
  return { value: jointEditValue(edit), notice: edit.notice };
}

/** Only file values and the explicit replacement paths cross the command boundary. */
export function takeJointReplaceBase(
  snapshot: JointEditSnapshot,
  values: Record<string, JointValue>,
): { values: Record<string, JointValue>; replacePaths: string[] } {
  const result = { ...values },
    replacePaths: string[] = [];
  for (const record of snapshot.records) {
    const value = result[record.key];
    if (record.target.kind !== 'spec' || value?.state !== 'present' || !value.replacement) continue;
    result[record.key] = { state: 'present', value: value.value };
    replacePaths.push(record.target.target.write.relPath);
  }
  return { values: result, replacePaths };
}

export function conflictValueText(value: JointValue): string {
  return value.state === 'missing' ? '字段不存在' : value.value === null ? 'null' : formatJsonInput(value.value, 'json');
}

export function jointWriteTargets(snapshot: JointEditSnapshot, recordKeys?: readonly string[]): EditWriteTarget[] {
  const keys = recordKeys && new Set(recordKeys);
  const records = keys ? snapshot.records.filter((record) => keys.has(record.key)) : snapshot.records;
  const paths = new Set(
    (recordKeys ? records.flatMap((record) => record.baseVersions) : snapshot.baseVersions).map((version) => version.path),
  );
  for (const record of records) paths.add(record.target.kind === 'spec' ? record.target.target.write.path : record.target.write.path);
  return [...paths].map((path) => ({ sessionId: snapshot.root.sessionId, modRoot: snapshot.root.modRoot, path }));
}

export interface JointIdentitySnapshot {
  bindings: Record<string, string>;
  records: Array<Pick<JointEditRecord, 'key' | 'target' | 'value' | 'composition'>>;
}

/** Resolve identities once. Each projection owns its values, including nested dictionaries and arrays. */
export function prepareJointRebase(
  before: JointIdentitySnapshot,
  after: JointEditSnapshot,
  changes: readonly EntityIdentityChange[],
  keyMap: readonly CsvRowKeyMapping[],
) {
  const bindings = new Map(
    Object.entries(before.bindings)
      .reverse()
      .map(([name, key]) => [key, name]),
  );
  const records = new Map(after.records.map((record) => [record.key, record]));
  const rows = new Map(keyMap.map((mapping) => [mapping.previousKey, mapping.nextKey]));
  const targets = new Map<string, JointEditRecord>();
  for (const record of after.records) {
    const target = record.target;
    if (target.kind === 'csv') targets.set(JSON.stringify(['csv', target.table, target.rowKey]), record);
    if (target.kind === 'spec') targets.set(JSON.stringify(['spec', target.target.kind, target.target.id]), record);
  }
  const mappings = new Map<string, { key: string; project: (value: JointValue) => JointValue }>();
  for (const previous of before.records) {
    const { target } = previous;
    const binding = bindings.get(previous.key);
    let next = records.get(binding ? after.bindings[binding]! : previous.key);
    const change =
      target.kind === 'spec'
        ? changes.find((item) => item.before.kind === target.target.kind && item.before.id === target.target.id)
        : undefined;
    if (!binding) {
      if (change) next = targets.get(JSON.stringify(['spec', change.after.kind, change.after.id]));
      if (target.kind === 'csv')
        next = targets.get(JSON.stringify(['csv', target.table, rows.get(target.rowKey) ?? target.rowKey])) ?? next;
    }
    // Rebinding a description leaves its previous row intact. Undo and later input belong to that row.
    if (target.kind === 'csv' && target.table === 'descriptions') next = records.get(previous.key) ?? next;
    // A newly replaced file has no inherited fields. Replay earlier sparse states as their effective content.
    const materialize = previous.composition && !previous.composition.replace && next?.composition?.replace;
    const identityFields =
      target.kind === 'csv' && next?.target.kind === 'csv'
        ? Object.entries(next.target.identity).filter(([field, id]) => target.identity[field] !== id)
        : [];
    const identity = (value: JointValue): JointValue => {
      if (value.state !== 'present' || !isRowData(value.value)) return value;
      let data = materialize && !value.replacement ? composeJson(value.value, previous.composition) : value.value;
      if (change) {
        const field = entityContentIdField(change.after.kind);
        if (data[field] === change.before.id)
          data = { ...data, [field]: next?.target.kind === 'spec' ? next.target.target.id : change.after.id };
      } else if (target.kind === 'csv') {
        for (const [field, id] of identityFields) if (data[field] === target.identity[field]) data = { ...data, [field]: id };
      }
      if (target.kind === 'spec' && target.target.kind === 'variant') {
        for (const rename of changes)
          if (rename.before.kind === 'variant' && rename.before.id !== rename.after.id)
            data = renameVariantModules(data, rename.before.id, rename.after.id);
      }
      if (materialize) return { state: 'present', value: data };
      return data === value.value ? value : { ...value, value: data };
    };
    const base = identity(previous.value);
    mappings.set(previous.key, {
      key: next?.key ?? previous.key,
      project: (value) => (next ? rebaseValue(base, identity(value), next.value) : deepClone(identity(value))),
    });
  }
  return (values: Record<string, JointValue>) => {
    const mapped: Record<string, JointValue> = Object.create(null);
    for (const [key, value] of Object.entries(values)) {
      const mapping = mappings.get(key);
      if (mapping) mapped[mapping.key] = mapping.project(value);
    }
    return mapped;
  };
}

export function rebaseJointDraft(
  values: Record<string, JointValue>,
  before: JointEditSnapshot,
  after: JointEditSnapshot,
  changes: readonly EntityIdentityChange[],
  keyMap: readonly CsvRowKeyMapping[],
  submitted?: Record<string, JointValue>,
  accepted?: Readonly<Record<string, JointValue>>,
): Record<string, JointValue> {
  const origin = submitted
    ? {
        bindings: before.bindings,
        records: before.records.map(({ key, target, value, composition }) => ({
          key,
          target,
          composition,
          value: submitted[key] ?? value,
        })),
      }
    : before;
  const mapped = prepareJointRebase(origin, after, changes, keyMap)(values);
  if (accepted) {
    // Seed only the adapter's editable descriptions. A previous row stays in the draft while it has later edits.
    for (const { key, target, value } of after.records) {
      if (target.kind !== 'csv' || target.table !== 'descriptions') continue;
      if (Object.hasOwn(accepted, key)) mapped[key] ??= deepClone(accepted[key]!);
      else if (stableDeepEqual(mapped[key], value)) delete mapped[key];
    }
  }
  return mapped;
}

function rebaseValue(base: JointValue, local: JointValue, current: JointValue): JointValue {
  if (stableDeepEqual(base, local)) return deepClone(current);
  if (
    base.state === 'present' &&
    local.state === 'present' &&
    current.state === 'present' &&
    isRowData(base.value) &&
    isRowData(local.value) &&
    isRowData(current.value)
  ) {
    const data = deepClone(current.value);
    replayFields(base.value, local.value, data);
    return { ...local, value: data, ...(local.replacement ? { replacement: deepClone(local.replacement) } : {}) };
  }
  return deepClone(local);
}

// The accepted copy already owns its nested dictionaries. Replay only the edits in this history state.
function replayFields(base: RowData, local: RowData, accepted: RowData) {
  for (const key of Object.keys(base)) {
    if (!Object.hasOwn(local, key)) {
      delete accepted[key];
      continue;
    }
    const previous = base[key];
    const next = local[key]!;
    if (stableDeepEqual(previous, next)) continue;
    const current = accepted[key];
    if (isRowData(previous) && isRowData(next) && isRowData(current)) replayFields(previous, next, current);
    else accepted[key] = deepClone(next);
  }
  for (const key of Object.keys(local)) if (!Object.hasOwn(base, key)) accepted[key] = deepClone(local[key]!);
}

export function applyJointConflictChoices(
  prepared: JointEditPrepared,
  choices: JointConflictChoice[],
  draft?: Readonly<Record<string, JointValue>>,
): Record<string, JointValue> {
  const values = deepClone(prepared.values);
  const byField = new Map(choices.map((choice) => [JSON.stringify([choice.recordKey, choice.path]), choice]));
  for (const conflict of prepared.conflicts) {
    const choice = byField.get(JSON.stringify([conflict.recordKey, conflict.path]))!;
    const selected = choice.choice === 'draft' ? conflict.draft : conflict.disk;
    if (conflict.path.length === 0) {
      values[conflict.recordKey] = deepClone(selected);
      continue;
    }
    const record = values[conflict.recordKey]!;
    if (record.state === 'present') {
      let object = record.value as Record<string, JsonValue>;
      for (const key of conflict.path.slice(0, -1)) object = object[key] as Record<string, JsonValue>;
      const key = conflict.path.at(-1)!;
      if (selected.state === 'missing') delete object[key];
      else Object.defineProperty(object, key, { value: deepClone(selected.value), enumerable: true, writable: true, configurable: true });
    }
  }
  if (draft)
    for (const [key, value] of Object.entries(values)) {
      const replacement = jointReplacement(draft[key]);
      if (replacement && value.state === 'present' && byField.get(JSON.stringify([key, []]))?.choice !== 'disk')
        value.replacement = deepClone(replacement);
    }
  return values;
}
