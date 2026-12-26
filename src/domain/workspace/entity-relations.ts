import type { EntityLocationEntry, RelationSubject } from '@/shared/types';
import { entityUses, tableEntityKind, type PhysicalRecord, type EntityReferenceKind, type EntityUse } from '@/domain/schema/entity-uses';

export interface RecordProject {
  sessionId: string;
  modRoot: string;
  name: string;
  /** The game root for a Core source that has no open tab of its own. */
  openCore?: string;
  lookup: readonly string[];
  records: readonly PhysicalRecord[];
  drafts?: ReadonlyMap<string, PhysicalRecord | null>;
}
export interface RecordLocation {
  project: RecordProject;
  record: PhysicalRecord;
  originalId: string;
  draft: boolean;
}
export interface EntityRelation {
  direction: 'pair' | 'reference' | 'usage';
  location: RecordLocation;
  use?: EntityUse;
  author?: RecordLocation;
  missing?: boolean;
  previous?: boolean;
  duplicates?: number;
}
export function recordKey(item: PhysicalRecord | EntityLocationEntry) {
  return item.kind === 'table'
    ? JSON.stringify([item.table, item.rowKey])
    : JSON.stringify([item.kind === 'file' ? item.entityKind : item.kind, item.id]);
}
function category(record: PhysicalRecord): EntityReferenceKind {
  return record.kind === 'table' ? tableEntityKind(record.table) : record.entityKind;
}

type Directory = Map<EntityReferenceKind, Map<string, RecordLocation[]>>;
export function recordDirectory(project: RecordProject) {
  const accepted: Directory = new Map();
  const local: Directory = project.drafts?.size ? new Map() : accepted;
  const entries = new Map<string, RecordLocation>();
  const add = (index: Directory, item: RecordLocation) => {
    const kind = category(item.record);
    let items = index.get(kind);
    if (!items) index.set(kind, (items = new Map()));
    const group = items.get(item.record.id);
    if (group) group.push(item);
    else items.set(item.record.id, [item]);
  };
  for (const record of project.records) {
    const item = { project, record, originalId: record.id, draft: false };
    add(accepted, item);
    entries.set(recordKey(record), item);
  }
  if (project.drafts?.size) {
    for (const [key, record] of project.drafts) {
      if (record) entries.set(key, { project, record, originalId: entries.get(key)?.originalId ?? record.id, draft: true });
      else entries.delete(key);
    }
    for (const item of entries.values()) add(local, item);
  }
  return { project, accepted, local, entries };
}

/** Each author sees its own drafts. Published references always read the other project's accepted files. */
export function entityRelations(projects: readonly RecordProject[], subject: RelationSubject) {
  const index = new Map(projects.map((project) => [project.modRoot, recordDirectory(project)]));
  const receiver = projects.find((project) => !project.openCore && project.sessionId === subject.sessionId);
  const current = receiver && index.get(receiver.modRoot)!.entries.get(recordKey(subject.entry));
  if (!current) return null;
  const links: EntityRelation[] = [];
  const selected = category(current.record);
  const { id } = current.record;
  const renamed = current.originalId !== id;

  function find(owner: RecordProject, kind: EntityReferenceKind, name: string, filter?: (item: RecordLocation) => boolean, saved = false) {
    for (const root of owner.lookup) {
      const catalog = index.get(root);
      if (!catalog) continue;
      const records = owner.modRoot === root && !saved ? catalog.local : catalog.accepted;
      const group = (kind === 'ship' ? records.get('skin')?.get(name) : undefined) ?? records.get(kind)?.get(name);
      if (!group) continue;
      const matches = filter ? group.filter(filter) : group;
      if (matches.length) return matches;
    }
    return [];
  }
  const pair = find(current.project, selected, id, (item) => item.record.kind !== current.record.kind);
  const related = [current, ...pair];
  for (const location of pair) links.push({ direction: 'pair', location });
  for (const author of related) {
    for (const use of entityUses(author.record)) {
      const found = find(
        current.project,
        use.kind,
        use.id,
        use.kind === 'descriptions' ? (item) => item.record.data.type === 'SHIP' : undefined,
      );
      if (!found.length) {
        links.push({ direction: 'reference', location: author, use, author, missing: true });
        continue;
      }
      const rows = found.filter((item) => item.record.kind === 'table');
      const matches = rows.length ? rows : found;
      for (const location of matches) links.push({ direction: 'reference', location, use, author, duplicates: matches.length });
    }
  }

  for (const { project, entries } of index.values()) {
    if (!project.lookup.includes(current.project.modRoot)) continue;
    for (const location of entries.values()) {
      for (const use of entityUses(location.record)) {
        if (use.kind !== selected && !(selected === 'skin' && use.kind === 'ship')) continue;
        const previous = renamed && use.id === current.originalId;
        if (use.id !== id && !previous) continue;
        const matches = find(
          project,
          use.kind,
          use.id,
          use.kind === 'descriptions' ? (item) => item.record.data.type === 'SHIP' : undefined,
          previous,
        );
        if (
          !matches.some(
            (item) =>
              item.project.modRoot === current.project.modRoot &&
              item.record.kind === current.record.kind &&
              recordKey(item.record) === recordKey(previous ? subject.entry : current.record),
          )
        )
          continue;
        links.push({
          direction: 'usage',
          location,
          use,
          previous,
          duplicates: matches.filter((item) => item.record.kind === current.record.kind).length,
        });
      }
    }
  }
  return { current, links };
}
