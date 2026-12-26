import type { SpecEditorKind, CsvTableKey } from '@/shared/types';
import { CSV_SPEC_KINDS } from '@/shared/lib/starsector';

export function associatedSpecEditorKinds(table: CsvTableKey): SpecEditorKind[] {
  const kind = associatedSpecKind(table);
  return kind && kind !== 'skill' ? [kind] : [];
}

export function associatedSpecKind(table: CsvTableKey) {
  return CSV_SPEC_KINDS[table] ?? null;
}
