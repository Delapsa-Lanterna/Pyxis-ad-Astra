import type { CsvFieldSubject, CsvTableKey, EntityRecordSelection } from '@/shared/types';
import { cell } from '@/shared/lib/starsector';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { csvValueError } from '@/domain/schema/csv-value-validation';
import { readCsvGameValue, weaponFieldNeedsSpec } from '@/domain/schema/csv-game-values';
import { recordDirectory, recordKey, type RecordLocation, type RecordProject } from './entity-relations';
import { tableEntityKind, type PhysicalRecord } from '@/domain/schema/entity-uses';

function legacyColumn(table: CsvTableKey, field: string) {
  if (table === 'ships' && field === 'cr %/day') return 'repair %/day';
  if (table === 'weapons' && field === 'ammo/sec') return 'reload/sec';
  if (table === 'weapons' && field === 'emp') return 'flux';
  return undefined;
}
function specField(table: CsvTableKey, field: string) {
  if (table === 'ships' && field === 'cr %/day') return { kind: 'ship' as const, key: 'hullSize' as const };
  if (table === 'weapons' && weaponFieldNeedsSpec(field)) return { kind: 'weapon' as const, key: 'specClass' as const };
  return undefined;
}

export function fieldSelection({ entry: { table, id } }: CsvFieldSubject, field: string): EntityRecordSelection {
  const fields = new Set([field]);
  if (table === 'descriptions') fields.add('type');
  const legacy = legacyColumn(table, field);
  if (legacy) fields.add(legacy);
  const spec = specField(table, field);
  return { core: false, id, tables: { [table]: [...fields] }, files: spec ? { [spec.kind]: [spec.key] } : {} };
}

export function csvFieldSources(projects: readonly RecordProject[], subject: CsvFieldSubject, field: string, previous?: PhysicalRecord) {
  const { table, id } = subject.entry;
  const owner = projects.find((p) => !p.openCore && p.sessionId === subject.sessionId);
  if (!owner) return;
  const byRoot = new Map(projects.map((p) => [p.modRoot, p]));
  const sources = owner.lookup.flatMap((root) => {
    const project = byRoot.get(root);
    if (!project) return [];
    const index = recordDirectory(project);
    return [{ project, index, visible: project === owner ? index.local : index.accepted }];
  });
  const local = sources[0];
  const selectedKey = recordKey(subject.entry);
  const current = local?.index.entries.get(selectedKey);
  if (!current || current.record.id !== id || current.record.kind !== 'table') return;
  const match = (item: RecordLocation) =>
    item.record.kind === 'table' &&
    item.record.table === table &&
    (table !== 'descriptions' || item.record.data.type === current.record.data.type);
  const category = tableEntityKind(table);
  const spec = specField(table, field);
  const specs =
    spec &&
    sources
      .map(({ visible }) =>
        visible
          .get(spec.kind)
          ?.get(id)
          ?.filter((item) => item.record.kind === 'file' && item.record.entityKind === spec.kind),
      )
      .find((group) => group?.length);
  const context =
    spec && specs?.length === 1 ? { location: specs[0]!, key: spec.key, value: cell(specs[0]!.record.data[spec.key]) } : undefined;
  const definition = getCsvColumnSchemas(table).find((item) => item.key === field);
  const legacy = legacyColumn(table, field);
  const projectValue = (location: RecordLocation) => {
    const data = location.record.data;
    const column = legacy && !Object.hasOwn(data, field) && Object.hasOwn(data, legacy) ? legacy : field;
    const present = Object.hasOwn(data, column);
    const raw = present ? cell(data[column]) : '';
    const reading =
      definition?.control === 'number'
        ? readCsvGameValue(table, field, raw, context ? { [context.key]: context.value } : undefined)
        : undefined;
    const error = definition ? csvValueError(definition, raw) : null;
    return { location, column, raw, present, reading, error };
  };

  const groups = sources.map(({ project, visible }) => {
    const rows = (visible.get(category)?.get(id) ?? []).filter(match);
    return { project, rows: rows.map(projectValue) };
  });
  const active = groups[0]!.rows.find((row) => row.location === current);
  if (!active) return;
  const saved = owner.records.find((row) => recordKey(row) === selectedKey) ?? previous;
  const baseline = current.draft && saved ? projectValue({ project: owner, record: saved, draft: false, originalId: saved.id }) : undefined;
  const lower = groups.slice(1).find((group) => group.rows.length);
  const ambiguous = groups[0]!.rows.length > 1;
  // CSV lookup selects a row, including its blank and missing cells. It never fills an individual field from another project.
  const inherited = lower?.rows.length === 1 ? lower.rows[0] : undefined;
  const canRemove = !!inherited && !ambiguous && (!baseline || (match(baseline.location) && baseline.location.record.id === id));
  return { current: active, baseline, groups, context, ambiguous, inherited, lowerConflict: !!lower && !inherited, canRemove };
}

export type FieldSourceResult = NonNullable<ReturnType<typeof csvFieldSources>>;
export type FieldSourceValue = FieldSourceResult['current'];
