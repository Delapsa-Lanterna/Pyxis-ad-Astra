import { entityContentIdField } from '@/domain/project/entity-definitions';
import { tableEntityKind, type EntityReferenceKind } from '@/domain/schema/entity-uses';
import { querySourceOptionCatalog, queryTextureDirectory } from '@/services/source-catalog.service';
import { normalizeFsPath, normalizeRelPath, isAbsoluteFsPath, pathHasParentDirComponent } from '@/shared/lib/paths';
import { cell, csvIdentityColumn, CSV_SPEC_KINDS, MODULE_LABELS } from '@/shared/lib/starsector';
import {
  TABLE_KEYS,
  type CodeEditorSources,
  type CodeFileRoot,
  type DeepReadonly,
  type EntityRecordKind,
  type EntityRecordSelection,
  type ResourceRef,
  type SourceOptionGroup,
} from '@/shared/types';
import { collectCodeRecords } from './code-configuration';
import type { CodeRecord } from './code-script-uses';
import { gameRecordFile, type ScanHost } from './use-code-scan';

export type GameTarget = EntityReferenceKind | 'texture';
export interface GameChoice {
  id: string;
  label: string;
  owner: CodeFileRoot;
  record?: CodeRecord;
  summary: string;
  resource: ResourceRef | null;
  covered: string[];
}
export interface GameCatalog {
  sessionId: string;
  complete: boolean;
  problems: string[];
  choices: Map<string, GameChoice>;
  unlisted?: Set<string>;
}

const fileFields: Partial<Record<EntityRecordKind, string[]>> = {
  weapon: ['type', 'size'],
  ship: ['hullSize'],
  skin: ['baseHullId'],
  variant: ['hullId'],
  projectile: ['specClass'],
  system: ['type'],
};
const independent = {
  projectile: ['弹体', 'csv:projectiles.id'],
  variant: ['装配', 'csv:variants.variantId'],
  faction: ['势力', 'csv:factions.id'],
} as const;
function tableFor(target: EntityReferenceKind) {
  return TABLE_KEYS.find((table) => tableEntityKind(table) === target || table === target);
}
export function gameLabel(target: GameTarget) {
  if (target === 'texture') return '贴图';
  if (target === 'skin') return '涂装';
  if (target === 'variant' || target === 'faction' || target === 'projectile') return independent[target][0];
  return MODULE_LABELS[tableFor(target)!];
}
export function gameSource(target: EntityReferenceKind) {
  if (target === 'variant' || target === 'projectile' || target === 'faction') return independent[target][1];
  const table = target === 'skin' ? 'ships' : tableFor(target)!;
  return 'csv:' + table + '.' + csvIdentityColumn(table);
}
export function gameSelection(target: EntityReferenceKind, core: boolean): EntityRecordSelection {
  const table = tableFor(target);
  const kind = table ? CSV_SPEC_KINDS[table] : (target as EntityRecordKind);
  const files: EntityRecordSelection['files'] = {};
  if (kind) files[kind] = fileFields[kind] ?? [];
  if (kind === 'ship') files.skin = fileFields.skin!;
  return { core, files, tables: table ? { [table]: [] } : {} };
}
export function recordIdentity(record: CodeRecord) {
  const target = record.target;
  return target.kind === 'file' ? entityContentIdField(target.entityKind) : target.kind === 'table' ? csvIdentityColumn(target.table) : '';
}

export function textureFolder(value: string) {
  const path = normalizeRelPath(value);
  if (isAbsoluteFsPath(path) || pathHasParentDirComponent(path) || /[:\0]/.test(path)) return null;
  const end = path.lastIndexOf('/');
  return end < 0 ? '.' : path.slice(0, end);
}
export function gameKey(target: GameTarget, value: string) {
  return target === 'texture' ? normalizeFsPath(value) : value;
}
export function catalogKey(target: GameTarget, value: string) {
  if (target !== 'texture') return target;
  const folder = textureFolder(value);
  return folder === null ? null : 'texture:' + normalizeFsPath(folder);
}

function summary(record?: CodeRecord) {
  if (!record || record.target.kind !== 'file') return '';
  const details = fileFields[record.target.entityKind] ?? [];
  return details
    .map((key) => cell(record.data[key]).trim())
    .filter(Boolean)
    .join(' · ');
}

export function projectGameCatalog(
  sources: CodeEditorSources,
  target: GameTarget,
  groups: DeepReadonly<SourceOptionGroup[]>,
  records: CodeRecord[],
  problems: string[],
  shadowedIds?: ReadonlySet<string>,
): GameCatalog {
  const local = sources.fileRoots.find((r) => !r.readOnly)!;
  const core = sources.coreRoot && sources.fileRoots.find((r) => normalizeFsPath(r.modRoot) === normalizeFsPath(sources.coreRoot!));
  const byId = new Map<string, CodeRecord[]>();
  for (const record of records) {
    if (!('id' in record.target)) continue;
    const id = record.target.id;
    const list = byId.get(id);
    if (list) list.push(record);
    else byId.set(id, [record]);
  }
  const choices = new Map<string, GameChoice>();
  const table = target === 'texture' ? undefined : tableFor(target);
  for (const group of groups) {
    const root =
      group.origin === 'mod'
        ? local
        : group.origin === 'core'
          ? core
          : sources.fileRoots.find(
              (r) => r.sessionId === group.reference!.sessionId && normalizeFsPath(r.modRoot) === normalizeFsPath(group.reference!.modRoot),
            );
    if (!root) {
      problems.push('来源已变化，请刷新项目');
      continue;
    }
    for (const option of group.options) {
      const id = option.value;
      const rows = byId.get(id) ?? [];
      const spec = rows.find((item) => item.target.kind === 'file');
      if (target === 'skin' && (spec?.target.kind !== 'file' || spec.target.entityKind !== 'skin')) continue;
      // The saved picker deduplicates before drafts are applied. Resolve changes against the remaining physical records.
      const replaced = shadowedIds?.has(id);
      const preferred = rows.find((item) => item.target.kind === 'table' && (replaced || item.draft || item.source === root));
      const primary = table ? preferred : spec;
      if (replaced && (!primary || (table && CSV_SPEC_KINDS[table] && !spec))) continue;
      const record = spec ?? preferred;
      const owner = primary && (replaced || primary.draft) ? primary.source : root;
      const changed = owner !== root;
      const details = summary(spec) || (changed ? '' : (option.description ?? ''));
      const savedName = option.label.endsWith(' (' + id + ')') ? option.label.slice(0, -id.length - 3) : option.label;
      const label = primary && (changed || primary.draft) ? primary.name || id : savedName;
      const covered = [
        ...new Set(rows.filter((item) => item.source !== owner && item.source !== record?.source).map((item) => item.source.label)),
      ];
      const key = gameKey(target, id);
      if (!choices.has(key))
        choices.set(key, { id, label, record, owner, resource: changed ? null : option.resourceRef, summary: details, covered });
    }
  }
  // Preserve authored IDs even if the field picker omits them or the table has not been saved yet.
  const unlisted = new Set<string>();
  for (const [id, rows] of byId) {
    if (!id || choices.has(id)) continue;
    const draft = rows.find((item) => item.draft);
    if (!draft) {
      unlisted.add(id);
      continue;
    }
    if (target === 'skin' && (draft.target.kind !== 'file' || draft.target.entityKind !== 'skin')) continue;
    choices.set(id, {
      id,
      label: draft.name || id,
      record: draft,
      owner: draft.source,
      resource: null,
      summary: summary(draft),
      covered: [],
    });
  }
  return { sessionId: local.sessionId!, complete: !!core && !problems.length, choices, problems, unlisted };
}
export async function loadGameCatalog(host: ScanHost, sources: CodeEditorSources, target: GameTarget, value: string, signal: AbortSignal) {
  const session = sources.fileRoots.find((r) => !r.readOnly)!.sessionId!;
  if (target === 'texture') {
    const options = await queryTextureDirectory(session, textureFolder(value)!, signal);
    return projectGameCatalog(sources, target, options, [], []);
  }
  const [groups, projection] = await Promise.all([
    querySourceOptionCatalog(session, gameSource(target), signal),
    collectCodeRecords(host, sources, signal, gameRecordFile, (core) => gameSelection(target, core)),
  ]);
  return projectGameCatalog(sources, target, groups, projection.records, projection.problems, projection.shadowedIds);
}
