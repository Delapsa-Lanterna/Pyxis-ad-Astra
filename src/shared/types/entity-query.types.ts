import type { CsvTableKey, EntityEditTarget, EntityKind, FileVersion, ResourceRef } from './project-identity.types';
import type { JsonValue, RowData } from './json.types';
import type { JsonComposition } from './json-composition.types';
import type { JsonFileContent } from './file-content.types';

export interface EntityData {
  kind: EntityKind;
  id: string;
  target: EntityEditTarget;
  baseVersions: FileVersion[];
  document: JsonFileContent | null;
  data: JsonValue;
  composition: JsonComposition | null;
  resourceRefs: Record<string, ResourceRef>;
}
export interface QueryEntityPayload {
  sessionId: string;
  kind: EntityKind;
  id: string;
}
export type EntityLocationTarget =
  { kind: 'table'; table: CsvTableKey; rowKey: string } | { kind: 'skin' | 'variant' | 'faction' | 'mission' } | { kind: 'projectile' };
export type EntityLocationEntry = EntityLocationTarget & { id: string; name: string };

export type EntityRecordKind = Exclude<EntityKind, 'mission'>;
export interface EntityRecordSelection {
  core: boolean;
  locate?: { rowKey: string; column: string };
  id?: string;
  tables: Partial<Record<CsvTableKey, string[]>>;
  files: Partial<Record<EntityRecordKind, string[]>>;
}
export type EntityRecord = { id: string; name: string; data: RowData } & (
  | { kind: 'table'; table: CsvTableKey; rowKey: string; cell?: { line: number; column: number; raw: string } }
  | { kind: 'file'; entityKind: EntityRecordKind; relPath: string }
);

export interface QueryEntityListPayload {
  sessionId: string;
  kind: EntityKind;
}
