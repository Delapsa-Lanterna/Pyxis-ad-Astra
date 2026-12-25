import type {
  JointEditSnapshot,
  JointVariantCatalogRead,
  JointVariantCatalogResult,
  JointEditPrepared,
  JointEditQuery,
  JointEditRoot,
  JointEditDraft,
  SaveJointEditPayload,
  JointEditWriteResult,
  DeepReadonly,
  JointSourceCreate,
  JointVariantCatalogKind,
  ResourceSource,
  ProjectInvalidation,
  DocumentEdit,
} from '@/shared/types';
import { jointCatalogAffected, jointWingVariant, takeJointReplaceBase } from '@/domain/joint-edit';
import { invokeCommand, invokeSaveCommand, type SaveCommandRequest } from '@/shared/runtime/command.runtime';
import { readLiveSessionQuery, type SessionQueryDefinition, CachedSessionQuery } from '@/services/query-cache.service';

export function hasJointEditInvalidation(invalidation: ProjectInvalidation) {
  return invalidation.session || invalidation.paths.length > 0;
}

const readJointEdit = {
  queryKind: 'joint-edit',
  load: ({ parameters }) => invokeCommand<JointEditSnapshot>('query_joint_edit', { payload: parameters }),
  invalidates: (_parameters, invalidation) => hasJointEditInvalidation(invalidation),
} satisfies SessionQueryDefinition<JointEditQuery, JointEditSnapshot>;

const readJointCandidate = new CachedSessionQuery<JointEditQuery, JointEditSnapshot>({
  queryKind: 'joint-edit-candidate',
  load: ({ parameters }) => invokeCommand<JointEditSnapshot>('query_joint_edit', { payload: parameters }),
  invalidates: (_parameters, invalidation) => hasJointEditInvalidation(invalidation),
});

const readJointCatalog = new CachedSessionQuery<JointEditQuery, JointVariantCatalogRead>({
  queryKind: 'joint-edit-catalog',
  load: async ({ parameters }) => {
    const { catalog, ...sources } = await invokeCommand<JointVariantCatalogResult>('query_joint_edit', { payload: parameters });
    const { kind, wingPreviews } = catalog;
    // Share the effective preview across wings without sharing their formation, count or source.
    const entries = catalog.entries.map((entry) => {
      const id = kind === 'wings' ? jointWingVariant(entry.data) : null;
      const preview = id !== null && Object.hasOwn(wingPreviews, id) ? wingPreviews[id]! : null;
      return { ...entry, preview };
    });
    return { ...sources, catalog: { kind, entries } };
  },
  invalidates: (parameters, invalidation, ready) => jointCatalogAffected(invalidation, parameters.catalog!, ready?.catalog.entries),
});

const readJointPreparation = {
  queryKind: 'joint-edit-prepare',
  load: ({ parameters }) => invokeCommand<JointEditPrepared>('prepare_joint_edit', { payload: parameters }),
  invalidates: (_parameters, invalidation) => hasJointEditInvalidation(invalidation),
} satisfies SessionQueryDefinition<JointEditDraft, JointEditPrepared>;

export function queryJointEdit(
  root: JointEditRoot,
  signal?: AbortSignal,
  newSources: readonly JointSourceCreate[] = [],
): Promise<DeepReadonly<JointEditSnapshot>> {
  return readLiveSessionQuery(
    readJointEdit,
    root.sessionId,
    { root, rowKey: null, values: null, newSources: [...newSources], catalog: null },
    signal,
  );
}
export function queryJointCandidate(root: JointEditRoot, signal?: AbortSignal): Promise<DeepReadonly<JointEditSnapshot>> {
  const parameters = { root: { ...root }, rowKey: null, values: null, newSources: [], catalog: null };
  return readJointCandidate.read(root.sessionId, parameters, signal);
}
export function queryJointEditRow(
  root: Omit<JointEditRoot, 'id'>,
  rowKey: string,
  signal?: AbortSignal,
  newSources: readonly JointSourceCreate[] = [],
): Promise<DeepReadonly<JointEditSnapshot>> {
  return readLiveSessionQuery(
    readJointEdit,
    root.sessionId,
    { root: { ...root, id: '' }, rowKey, values: null, newSources: [...newSources], catalog: null },
    signal,
  );
}
export function queryJointEditPreview(draft: JointEditDraft, signal?: AbortSignal): Promise<DeepReadonly<JointEditSnapshot>> {
  return readJointCandidate.read(
    draft.baseline.root.sessionId,
    {
      root: draft.baseline.root,
      rowKey: null,
      ...takeJointReplaceBase(draft.baseline, draft.values),
      newSources: draft.baseline.newSources,
      catalog: null,
    },
    signal,
  );
}
export function queryJointVariantCatalog(
  root: JointEditRoot,
  catalog: JointVariantCatalogKind,
  signal?: AbortSignal,
  catalogSource?: ResourceSource,
): Promise<DeepReadonly<JointVariantCatalogRead>> {
  const parameters = {
    root: { ...root },
    rowKey: null,
    values: null,
    newSources: [],
    catalog,
    ...(catalogSource ? { catalogSource } : {}),
  };
  return readJointCatalog.read(root.sessionId, parameters, signal);
}
export function prepareJointEdit(draft: JointEditDraft, signal?: AbortSignal): Promise<DeepReadonly<JointEditPrepared>> {
  const parameters = { baseline: draft.baseline, ...takeJointReplaceBase(draft.baseline, draft.values) };
  return readLiveSessionQuery(readJointPreparation, draft.baseline.root.sessionId, parameters, signal);
}
export function saveJointEdit(
  payload: SaveJointEditPayload,
  edits: DocumentEdit[],
  request?: SaveCommandRequest,
): Promise<JointEditWriteResult> {
  return invokeSaveCommand('save_joint_edit', { payload }, edits, request);
}
