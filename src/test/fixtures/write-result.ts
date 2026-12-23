import {
  TABLE_KEYS,
  type CsvTableKey,
  type TableSummary,
  type RowData,
  type WriteResult,
  type WriteContentTarget,
  type CommittedSessionUpdate,
  type ProjectManifest,
} from '@/shared/types';

export function sessionUpdateFixture(sessionId: string, modRoot: string): CommittedSessionUpdate {
  const tableSummaries = Object.fromEntries(
    TABLE_KEYS.map((key): [CsvTableKey, TableSummary] => [key, { path: key + '.csv', header: [], available: false, totalRows: 0 }]),
  ) as ProjectManifest['tableSummaries'];
  const tableEntitySummaries = Object.fromEntries(TABLE_KEYS.map((key) => [key, 0])) as ProjectManifest['tableEntitySummaries'];
  return {
    sessionId,
    modRoot,

    content: {
      manifest: {
        sessionId,
        modRoot,
        baseVersions: [],
        starsectorRoot: null,
        coreAvailable: false,
        associatedSpecTables: [],
        modInfo: null,
        warnings: [],
        tableSummaries,
        tableEntitySummaries,
        entitySummaries: { ships: 0, weapons: 0, projectiles: 0, variants: 0, skins: 0, systems: 0, skills: 0, factions: 0, missions: 0 },
      },
      invalidation: { paths: [], tables: [], entities: [], resources: [], queryScopes: [], session: false },
    },
  };
}

export function savedWriteFixture<T = RowData>(
  value: T | null = null,
  target: WriteContentTarget = { kind: 'json', origin: { kind: 'modInfo' } },
): WriteResult<T> {
  return {
    sessionUpdates: [],
    baseVersions: [],

    history: { revision: 1, undoStack: [], redoStack: [] },
    changes: [],
    invalidation: { paths: [], tables: [], entities: [], resources: [], queryScopes: [], session: false },
    identityChanges: [],
    keyMap: [],
    content: value === null ? null : { target, value },
  };
}

export function savedTextFixture(path: string, text: string) {
  const receipt = savedWriteFixture();
  receipt.changes = [
    {
      kind: 'file',
      beforePath: path,
      afterPath: path,
      beforeExists: true,
      afterExists: true,
      afterText: text,
      beforeBinary: false,
      afterBinary: false,
      beforeFiles: [],
      afterFiles: [],
    },
  ];
  return receipt;
}
