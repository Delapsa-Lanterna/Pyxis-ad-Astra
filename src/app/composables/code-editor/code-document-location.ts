import { MISC_CONFIG_DEFINITIONS } from '@/domain/misc-config';
import { trimmedEntityStringField, entityContentIdField } from '@/domain/project/entity-definitions';
import { queryEntityRecords } from '@/services/entity-query.service';
import { AppError } from '@/shared/lib/errors';
import { normalizeFsPath } from '@/shared/lib/paths';
import { cell } from '@/shared/lib/starsector';
import type { CodeDestination, EntityRecordSelection } from '@/shared/types';
import type { FieldDocument } from './use-code-language';
import type { CsvFields, CsvPoint } from './code-csv-fields';

export function structuredEditorLabel(doc?: FieldDocument) {
  const fields = doc?.fields;
  if (fields?.kind === 'csv') return fields.table ? '在表格编辑器中打开' : undefined;
  const schema = fields?.schema;
  if (!schema || schema.kind === 'skill') return;
  if (schema.kind && schema.kind !== 'variant' && schema.kind !== 'skin' && schema.kind !== 'faction') return '在规格编辑器中打开';
  if (
    schema.kind ||
    schema.mission ||
    schema.schema.id === 'mod-info' ||
    MISC_CONFIG_DEFINITIONS.some((file) => file.schema === schema.schema.id)
  )
    return '在配置编辑器中打开';
  return undefined;
}

interface Location {
  field?: string;
  resolve: () => Promise<CodeDestination>;
}
function read(doc: FieldDocument, selection: Omit<EntityRecordSelection, 'core'>) {
  const session = doc.root.sessionId ?? doc.sources.fileRoots.find((root) => !root.readOnly)!.sessionId!;
  return queryEntityRecords(session, { core: doc.root.sessionId === null, ...selection });
}

function tableLocation(doc: FieldDocument, fields: CsvFields, point?: CsvPoint): Location {
  if (!point?.id || !point.path) throw new AppError('请将光标放在有 ID 的数据行单元格中');
  if (point.shadowed) throw new AppError('同名列覆盖了这一格，请选择该行最后一列同名字段');
  const { id, path: field, value } = point,
    table = fields.table!;
  return {
    field,
    async resolve() {
      // Only the occurrence within the same ID is shared by source rows and the session's stable row keys.
      let index = 0,
        total = 0;
      fields.rows.forEach((_, i) => {
        if (fields.identity(i) !== id) return;
        if (i < point.record) index++;
        total++;
      });
      const rows = await read(doc, { id, tables: { [table]: [field] }, files: {} });
      const row = rows[index];
      if (total !== rows.length || row?.kind !== 'table' || cell(row.data[field]) !== value)
        throw new AppError('表格的行或单元格已变化，请核对原文后重新定位');
      return { kind: 'table', id, table, rowKey: row.rowKey };
    },
  };
}

export function codeDocumentLocation(doc: FieldDocument, offset: number): Location {
  const fields = doc.fields;
  if (!fields || !structuredEditorLabel(doc)) throw new AppError('当前文件没有可用的结构化编辑器');
  if (fields.kind === 'csv') return tableLocation(doc, fields, fields.locate(offset));
  const { schema, data } = fields;
  const { kind, wrapper, mission } = schema!;
  const point = fields.locate(offset);
  const path = point?.path;
  const field = path && point.field ? (wrapper ? wrapper + (path.startsWith('[') ? '' : '.') + path : path) : undefined;
  return {
    field,
    async resolve() {
      if (mission) return { kind: 'mission', id: mission };
      if (!kind) {
        if (schema!.schema.id === 'mod-info') return { kind: 'modInfo' };
        return { kind: 'miscConfig', file: MISC_CONFIG_DEFINITIONS.find((file) => file.schema === schema!.schema.id)!.kind };
      }
      const id = trimmedEntityStringField(data, entityContentIdField(kind));
      const rows = await read(doc, { id: id || undefined, tables: {}, files: { [kind]: [] } });
      const relative = normalizeFsPath(doc.relative);
      const row = rows.find((item) => item.kind === 'file' && normalizeFsPath(item.relPath) === relative);
      if (row?.kind !== 'file') throw new AppError('未找到与此路径和 ID 一致的配置，请检查文件位置及来源');
      return { kind: 'file', entityKind: kind, id: row.id, relPath: row.relPath };
    },
  };
}
