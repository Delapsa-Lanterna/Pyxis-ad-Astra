import { compositionPath } from '@/domain/json-composition';
import { jsonSourcePositions, projectJsonValue } from '@/domain/json-document';
import { entityContentIdField } from '@/domain/project/entity-definitions';
import { inspectCodeDocument } from '@/services/code-editor.service';
import { queryEntityRecords } from '@/services/entity-query.service';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import { createFsPathNormalizer, joinRootRelativePath, relativePathFromRoot } from '@/shared/lib/paths';
import { cell, csvIdentityColumn, isCsvBusinessRow } from '@/shared/lib/starsector';
import { isReadInvalidated } from '@/shared/runtime/read-request';
import { writeTextContent } from '@/shared/runtime/text-content';
import type { CodeEditorSources, CodeFileRoot, CodeInspection, CsvTableKey, EntityRecordSelection, RowData } from '@/shared/types';
import { type CodeRecord, scriptSelection, indexScriptUses, manifestPath, settingsPath } from './code-script-uses';
import type { ScanHost } from './use-code-scan';

type Table = Extract<CodeInspection, { kind: 'csv' }>;
export function csvCellRange(row: Table['rows'][number], column: number) {
  if (column < 0 || column >= row.ends.length) return;
  return { start: column ? row.ends[column - 1]! + 1 : row.start, end: row.ends[column]! };
}
export function codeTableRow(header: string[], row: Table['rows'][number], index: number) {
  return {
    isComment: row.comment,
    rowKey: 'draft:' + index,
    data: Object.fromEntries(header.slice(0, row.values.length).map((key, i) => [key, row.values[i]!])),
  };
}
function draftTable(source: CodeFileRoot, file: string, relative: string, table: CsvTableKey, parsed: Table) {
  const records: CodeRecord[] = [];
  const { header } = parsed;
  const key = csvIdentityColumn(table);
  parsed.rows.forEach((row, index) => {
    const item = codeTableRow(header, row, index);
    const id = cell(item.data[key]).trim();
    if (!id || !isCsvBusinessRow(item, table)) return;
    records.push({
      source,
      relative,
      name: cell(item.data.name),
      data: item.data,
      target: { kind: 'table', id, table, rowKey: item.rowKey },
      draft: { file, range: (field) => csvCellRange(row, header.lastIndexOf(field, row.ends.length - 1)) },
    });
  });
  return records;
}

function checked<T extends CodeInspection>(result: T) {
  if (result.kind === 'problem') throw new AppError(result.diagnostic.message, { cause: result.diagnostic });
  return result as Exclude<T, { kind: 'problem' }>;
}

export async function collectScriptUses(
  host: ScanHost,
  sources: CodeEditorSources,
  signal: AbortSignal,
  include: (path: string) => boolean,
) {
  const { records, problems } = await collectCodeRecords(host, sources, signal, include, scriptSelection, true);
  const result = indexScriptUses(sources, records);
  return { byName: result.byName, problems: [...problems, ...result.problems] };
}

export async function collectCodeRecords(
  host: ScanHost,
  sources: CodeEditorSources,
  signal: AbortSignal,
  include: (path: string) => boolean,
  select: (core: boolean) => EntityRecordSelection,
  includeSettings = false,
) {
  const records: CodeRecord[] = [],
    problems: string[] = [];
  const shadowedIds = new Set<string>();
  const normalize = createFsPathNormalizer();
  const owner = sources.fileRoots.find((root) => !root.readOnly)!;
  const tables = new Map(sources.tables);
  const drafts = new Map<string, { file: string; text: string }>();
  for (const doc of host.documents)
    if (!doc.readOnly && doc.dirty.value && include(doc.path.value)) {
      const file = doc.path.value;
      drafts.set(normalize(relativePathFromRoot(owner.modRoot, file)), { file, text: writeTextContent(doc.document.content.value) });
    }

  const read = async (source: CodeFileRoot) => {
    signal.throwIfAborted();
    const selection = select(source.sessionId === null);
    const local: CodeRecord[] = [];
    const issue = (relative: string, error: unknown) => {
      signal.throwIfAborted();
      if (isReadInvalidated(error)) throw error;
      problems.push([source.label, relative, errorDiagnosticOf(error).message].filter(Boolean).join(' · '));
    };
    try {
      const rows = await queryEntityRecords(source.sessionId ?? owner.sessionId!, selection, signal);
      signal.throwIfAborted();
      for (const row of rows) {
        const target: CodeRecord['target'] =
          row.kind === 'file'
            ? { kind: row.kind, entityKind: row.entityKind, id: row.id, relPath: row.relPath }
            : { kind: row.kind, table: row.table, id: row.id, rowKey: row.rowKey };
        local.push({
          source,
          target,
          data: row.data as RowData,
          name: row.name,
          relative: row.kind === 'file' ? row.relPath : tables.get(row.table)!,
        });
      }
    } catch (error) {
      issue('', error);
    }

    if (includeSettings)
      for (const [kind, relative] of [
        ['modInfo', manifestPath],
        ['settings', settingsPath],
      ] as const) {
        const draft = source.readOnly ? undefined : drafts.get(normalize(relative));
        try {
          const text = draft?.text ?? (await host.project.catalog.readSource(source, joinRootRelativePath(source.modRoot, relative), true));
          signal.throwIfAborted();
          if (text === null) continue;
          const parsed = checked(await inspectCodeDocument('json', text));
          signal.throwIfAborted();
          const record: CodeRecord = {
            source,
            target: kind === 'settings' ? { kind: 'miscConfig', file: kind } : { kind },
            name: kind === 'settings' ? '游戏设置' : 'Mod 信息',
            relative,
            data: projectJsonValue(parsed.file.content) as RowData,
          };
          if (draft) record.draft = jsonDraft(draft.file, text, parsed);
          local.push(record);
        } catch (error) {
          issue(relative, error);
        }
      }
    if (source.readOnly || !drafts.size) return local;
    const shadowed = new Set<string>(),
      edits: CodeRecord[] = [];
    for (const [relative, { file, text }] of drafts) {
      const table = sources.tables.find(([, path]) => normalize(path) === relative);
      const saved = local.find((record) => record.target.kind === 'file' && normalize(record.relative) === relative);
      if (!saved && (!table || !selection.tables[table[0]])) continue;
      try {
        const parsed = checked(await inspectCodeDocument(table ? 'csv' : 'json', text));
        signal.throwIfAborted();
        if (parsed.kind === 'csv' && table) {
          for (const edit of draftTable(source, file, table[1], table[0], parsed)) edits.push(edit);
        } else if (parsed.kind === 'json' && saved?.target.kind === 'file') {
          const data = projectJsonValue(parsed.file.content) as RowData;
          const id = cell(data[entityContentIdField(saved.target.entityKind)]).trim();
          const name = cell(data.displayName ?? data.hullName ?? data.name).trim() || (id && id !== saved.target.id ? id : saved.name);
          edits.push({
            ...saved,
            name,
            target: { ...saved.target, id: id || saved.target.id },
            data,
            draft: jsonDraft(file, text, parsed),
          });
        }
        shadowed.add(relative);
      } catch (error) {
        issue(file, error);
      }
    }
    for (const record of local) {
      if (!shadowed.has(normalize(record.relative))) edits.push(record);
      else if ('id' in record.target) shadowedIds.add(record.target.id);
    }
    return edits;
  };
  for (const source of sources.fileRoots) {
    const selected = await read(source);
    for (const record of selected) records.push(record);
  }
  signal.throwIfAborted();
  return { records, problems, shadowedIds };
}

function jsonDraft(file: string, text: string, parsed: Extract<CodeInspection, { kind: 'json' }>) {
  const positions = jsonSourcePositions(parsed.file, text.length - parsed.file.source.length);
  return { file, range: (field: string) => positions.field(compositionPath(field.replace(/^file\./, ''))) };
}
