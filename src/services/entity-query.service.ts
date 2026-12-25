import { matchesEntityQueryScope } from '@/domain/project/query-scopes';
import type {
  EntityData,
  EntityLocationEntry,
  EntityRecord,
  EntityRecordSelection,
  EntityTargetSnapshot,
  EntityIdentityIntent,
  QueryEntityPayload,
  QueryEntityListPayload,
  EntityIdentityIntentPayload,
  EntityKind,
  EntityEditTarget,
  DeepReadonly,
} from '@/shared/types';
import type { ProjectInvalidation } from '@/shared/types';

import { invokeCommand } from '@/shared/runtime/command.runtime';
import { CachedSessionQuery, readLiveSessionQuery, type SessionQueryDefinition } from '@/services/query-cache.service';

const readEntity = new CachedSessionQuery<Omit<QueryEntityPayload, 'sessionId'>, EntityData | null>({
  queryKind: 'entity-detail',
  load: ({ sessionId, parameters }) =>
    invokeCommand<EntityData | null>('query_entity', { payload: { sessionId, ...parameters } satisfies QueryEntityPayload }),
  invalidates: (parameters, invalidation) =>
    invalidation.queryScopes.some((scope) => matchesEntityQueryScope(scope, 'entity-detail', parameters.kind, parameters.id)),
});

const readEntityList = new CachedSessionQuery<Omit<QueryEntityListPayload, 'sessionId'>, EntityData[]>({
  queryKind: 'entity-list',
  load: ({ sessionId, parameters }) =>
    invokeCommand<EntityData[]>('query_entity_list', { payload: { sessionId, ...parameters } satisfies QueryEntityListPayload }),
  invalidates: (parameters, invalidation) =>
    invalidation.queryScopes.some((scope) => matchesEntityQueryScope(scope, 'entity-list', parameters.kind, null)),
});

const locations = new CachedSessionQuery<Record<string, never>, EntityLocationEntry[]>({
  queryKind: 'entity-list',
  load: ({ sessionId }) => invokeCommand('query_entity_locations', { payload: { sessionId } }),
  invalidates: (_, changes) =>
    changes.entities.length > 0 ||
    changes.tables.length > 0 ||
    changes.queryScopes.some((scope) => scope.kind === 'entity-list' || scope.kind === 'csv-table-window'),
});

export function queryEntityLocations(sessionId: string, signal?: AbortSignal) {
  return locations.read(sessionId, {}, signal);
}

const records = new CachedSessionQuery<EntityRecordSelection, EntityRecord[]>({
  queryKind: 'entity-list',
  load: ({ sessionId, parameters }) => invokeCommand('query_entity_records', { payload: { sessionId, ...parameters } }),
  invalidates: ({ tables, files, core, id }, changes) => {
    const matches = (entry: ProjectInvalidation['entities'][number]) =>
      Object.hasOwn(files, entry.kind) && (!id || !entry.id || entry.id === id);
    return (
      changes.tables.some((table) => Object.hasOwn(tables, table)) ||
      changes.entities.some(matches) ||
      (core && changes.resources.some(({ source }) => source === 'core')) ||
      changes.queryScopes.some((scope) =>
        scope.kind === 'csv-table-window'
          ? !scope.table || Object.hasOwn(tables, scope.table)
          : (scope.kind === 'entity-list' || scope.kind === 'entity-detail') && (!scope.entity || matches(scope.entity)),
      )
    );
  },
});

export function queryEntityRecords(sessionId: string, selection: EntityRecordSelection, signal?: AbortSignal) {
  return records.read(sessionId, selection, signal);
}

const readEditTarget = {
  queryKind: 'entity-edit-target',
  load: ({ sessionId, parameters }) =>
    invokeCommand<EntityTargetSnapshot>('query_entity_edit_target', { payload: { sessionId, ...parameters } satisfies QueryEntityPayload }),
  invalidates: (parameters, invalidation) =>
    invalidation.queryScopes.some((scope) => matchesEntityQueryScope(scope, 'entity-detail', parameters.kind, parameters.id)),
} satisfies SessionQueryDefinition<Omit<QueryEntityPayload, 'sessionId'>, EntityTargetSnapshot>;

const readIdentityIntent = {
  queryKind: 'entity-identity-intent',
  load: ({ sessionId, parameters }) =>
    invokeCommand<EntityIdentityIntent>('query_entity_identity_intent', {
      payload: { sessionId, ...parameters } satisfies EntityIdentityIntentPayload,
    }),
  invalidates: (parameters, invalidation) =>
    invalidation.queryScopes.some(
      (scope) =>
        matchesEntityQueryScope(scope, 'entity-detail', parameters.source.kind, parameters.source.id) ||
        matchesEntityQueryScope(scope, 'entity-detail', parameters.source.kind, parameters.nextId),
    ),
} satisfies SessionQueryDefinition<Omit<EntityIdentityIntentPayload, 'sessionId'>, EntityIdentityIntent>;

export function querySessionEntity(
  sessionId: string,
  kind: EntityKind,
  id: string,
  signal?: AbortSignal,
): Promise<DeepReadonly<EntityData | null>> {
  const parameters = { kind, id };
  return readEntity.read(sessionId, parameters, signal);
}

export function querySessionEntityList(sessionId: string, kind: EntityKind, signal?: AbortSignal): Promise<DeepReadonly<EntityData[]>> {
  return readEntityList.read(sessionId, { kind }, signal);
}

export function querySessionEntityEditTarget(
  sessionId: string,
  kind: EntityKind,
  id: string,
  signal?: AbortSignal,
): Promise<DeepReadonly<EntityTargetSnapshot>> {
  return readLiveSessionQuery(readEditTarget, sessionId, { kind, id }, signal);
}

export function querySessionEntityIdentityIntent(
  sessionId: string,
  source: EntityEditTarget,
  nextId: string,
  signal?: AbortSignal,
): Promise<DeepReadonly<EntityIdentityIntent>> {
  const parameters = { source, nextId };
  return readLiveSessionQuery(readIdentityIntent, sessionId, parameters, signal);
}

export function hasEntityInvalidation(
  invalidation: ProjectInvalidation,
  queryKind: 'entity-detail' | 'entity-list',
  kind: EntityKind,
  id: string | null = null,
): boolean {
  return invalidation.session || invalidation.queryScopes.some((scope) => matchesEntityQueryScope(scope, queryKind, kind, id));
}
