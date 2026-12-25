import { jsonFileFixture, jsonWriteFixture } from '@/test/fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
import type { WriteResult, VariantFile, SkinFile } from '@/shared/types';
import type * as JsonEntityServiceModule from '@/services/json-entity.service';
import type * as JsonFileServiceModule from '@/services/json-file.service';
import type * as MiscConfigServiceModule from '@/services/misc-config.service';
import { savedWriteFixture } from '@/test/fixtures/write-result';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import { createPinia, setActivePinia } from 'pinia';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';

const mocks = vi.hoisted(() => ({
  writeModInfo: vi.fn<typeof JsonEntityServiceModule.saveModInfo>(),
  writeMiscConfig: vi.fn<typeof MiscConfigServiceModule.saveMiscConfig>(),
  writeIndexedConfigEntity: vi.fn<typeof JsonEntityServiceModule.saveIndexedConfigEntity>(),
  writeCreateIndexedConfigEntity: vi.fn<typeof JsonEntityServiceModule.createIndexedConfigEntity>(),
  writeDeleteIndexedConfigEntity: vi.fn<typeof JsonEntityServiceModule.deleteIndexedConfigEntity>(),
  writeVariantEntity: vi.fn<typeof JsonFileServiceModule.saveVariantEntity>(),
  writeCreateVariantEntity: vi.fn<typeof JsonFileServiceModule.createVariantEntity>(),
  writeDeleteVariantEntity: vi.fn<typeof JsonFileServiceModule.deleteVariantEntity>(),
  writeSkinEntity: vi.fn<typeof JsonFileServiceModule.saveSkinEntity>(),
  writeCreateSkinEntity: vi.fn<typeof JsonFileServiceModule.createSkinEntity>(),
  writeDeleteSkinEntity: vi.fn<typeof JsonFileServiceModule.deleteSkinEntity>(),
}));

vi.mock('@/services/window.service', () => ({
  reserveNativeWindowTargets: vi.fn(async (_identities: unknown, id = 'standalone') => id),
  releaseNativeWindowTargets: vi.fn(async () => {}),
}));

vi.mock('@/services/json-entity.service', async () => ({
  ...(await vi.importActual('@/services/json-entity.service')),
  captureConfigIdentityIntent: async (_session: string, kind: EntityKind, sourceId: string, nextId: string) => {
    const source = entityTargetFixture(kind, sourceId, sourceId === 'created' ? 'create' : 'existing');
    const next = entityTargetFixture(kind, nextId);
    return {
      snapshot: { target: source, baseVersions: [] },
      intent: { source, nextId, nextWrite: next.write, destinationVersion: { path: next.write.path, fingerprint: null } },
    };
  },
  saveModInfo: mocks.writeModInfo,
  saveIndexedConfigEntity: mocks.writeIndexedConfigEntity,
  createIndexedConfigEntity: mocks.writeCreateIndexedConfigEntity,
  deleteIndexedConfigEntity: mocks.writeDeleteIndexedConfigEntity,
}));
vi.mock('@/services/json-file.service', () => ({
  saveVariantEntity: mocks.writeVariantEntity,
  createVariantEntity: mocks.writeCreateVariantEntity,
  deleteVariantEntity: mocks.writeDeleteVariantEntity,
  saveSkinEntity: mocks.writeSkinEntity,
  createSkinEntity: mocks.writeCreateSkinEntity,
  deleteSkinEntity: mocks.writeDeleteSkinEntity,
}));

vi.mock('@/services/misc-config.service', async () => ({
  ...(await vi.importActual('@/services/misc-config.service')),
  saveMiscConfig: mocks.writeMiscConfig,
}));
vi.mock('@/services/json-recovery.service', async () => ({
  ...(await vi.importActual('@/services/json-recovery.service')),
  prepareJsonSourceRecovery: async (request: JsonRecoveryRequest) => ({
    request,
    documents: {},
    baseVersions: [],
    missingPaths: [],
    currentSources: {},
    composition: null,
    resourceRefs: {},
  }),
}));

import {
  createIndexedEntityAction,
  createJsonFileAction,
  saveIndexedEntityAction,
  saveJsonFileAction,
} from '@/orchestrators/json-save.orchestrator';
import { releaseNativeWindowTargets, reserveNativeWindowTargets } from '@/services/window.service';
import { withFileTargets } from '@/orchestrators/window-identity.orchestrator';
import { createJsonDocument, deleteJsonDocument } from '@/app/composables/json-editor/json-document-capabilities';
import { createDefaultVariant } from '@/domain/entity-write/spec-construction';
import type { AppFeedback, RowData, EntityKind, JsonRecoveryRequest } from '@/shared/types';
import {
  JSON_DOCUMENT_DEFINITIONS,
  jsonDocumentValue,
  jsonDocumentIssues,
  type JsonDocumentDefinition,
} from '@/domain/json-editor/json-document-definitions';
import { MISC_CONFIG_DEFINITIONS } from '@/domain/misc-config';
import { getSchema } from '@/domain/schema/config-schema-registry';
import { requireRowData } from '@/shared/lib/row-data';

const MOD_ROOT = 'M:\\test-mod';
const SESSION_ID = 'sess-1';

function writeResult<T extends object = never>(refreshedEntity: T | null = null): WriteResult<T> {
  const kind = refreshedEntity && Reflect.get(refreshedEntity, 'variantId') ? 'variant' : 'skin';
  const id = String(refreshedEntity && (Reflect.get(refreshedEntity, 'variantId') ?? Reflect.get(refreshedEntity, 'skinHullId') ?? ''));
  const target = entityTargetFixture(kind, id);
  return {
    ...savedWriteFixture(),
    changes: [
      {
        beforePath: `${MOD_ROOT}\\x.csv`,
        afterPath: `${MOD_ROOT}\\x.csv`,
        kind: 'file',
        beforeExists: true,
        beforeBinary: false,
        beforeFiles: [],
        afterExists: true,
        afterText: '',
        afterBinary: false,
        afterFiles: [],
      },
    ],
    identityChanges: id ? [{ before: target, after: target }] : [],
    content: refreshedEntity === null ? null : { target: { kind: 'json', origin: { kind: 'modInfo' } }, value: refreshedEntity },
  };
}

const variantFile: VariantFile = {
  document: jsonFileFixture({}),
  variantId: 'variant_new',
  hullId: 'npc_dave',
  path: 'data/variants/variant_new.variant',
  relPath: 'variants/variant_new.variant',
  data: {},
  weaponGroupCount: 0,
  hullModCount: 0,
  permaModCount: 0,
  wingCount: 0,
};
const skinFile: SkinFile = {
  document: jsonFileFixture({}),
  skinHullId: 'skin_new',
  baseHullId: 'npc_dave',
  path: 'data/hulls/skin_new.skin',
  relPath: 'skins/skin_new.skin',
  data: {},
  builtInModCount: 0,
  builtInWeaponCount: 0,
  builtInWingCount: 0,
  weaponSlotChangeCount: 0,
  engineSlotChangeCount: 0,
};
function indexedEntity(entityId: string) {
  return { entityId, indexPath: `${entityId}.csv`, indexHeader: ['id'], indexRows: [], entityData: null, document: null };
}

beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  vi.clearAllMocks();
  for (const mock of Object.values(mocks)) mock.mockResolvedValue(writeResult());
});

describe('registered JSON document creation', () => {
  it.each(
    Object.values(JSON_DOCUMENT_DEFINITIONS).flatMap<{ definition: JsonDocumentDefinition; id: string; schema: string }>((definition) =>
      definition.kind === 'mod-info'
        ? []
        : definition.kind === 'misc-config'
          ? MISC_CONFIG_DEFINITIONS.map((file) => ({ definition, id: file.kind, schema: file.schema }))
          : [{ definition, id: 'sample_entity', schema: definition.kind }],
    ),
  )('creates valid $schema content through the registered creation flow', async ({ definition, id, schema }) => {
    await createJsonDocument(
      definition,
      { sessionId: SESSION_ID, modRoot: MOD_ROOT, kind: definition.kind, id, entity: null },
      id,
      'sample_hull',
    );
    const payloads = [
      ...mocks.writeCreateIndexedConfigEntity.mock.calls.map(([input]) => input),
      ...mocks.writeCreateVariantEntity.mock.calls.map(([input]) => input),
      ...mocks.writeCreateSkinEntity.mock.calls.map(([input]) => input),
      ...mocks.writeMiscConfig.mock.calls.map(([input]) => input),
    ];
    expect(payloads).toHaveLength(1);
    const payload = payloads[0]!;
    const content = requireRowData(projectJsonValue(payload.document.content), 'Invalid created document');
    const data =
      'indexRow' in payload && payload.kind === 'mission' ? { list: payload.indexRow, descriptor: content, text: payload.text } : content;
    expect(jsonDocumentIssues(definition, getSchema(schema)!, jsonDocumentValue(definition.kind, data))).toEqual([]);
  });
});

describe('JSON save orchestrator', () => {
  it.each(['saved', 'failed', 'standalone', 'denied'] as const)('scopes the new file through a %s create', async (step) => {
    const request = step === 'standalone' ? undefined : { id: 'list' };
    const error = new Error('interrupted');
    if (step === 'failed') mocks.writeCreateVariantEntity.mockRejectedValueOnce(error);
    if (step === 'denied') vi.mocked(reserveNativeWindowTargets).mockRejectedValueOnce(error);
    const creating = createJsonFileAction('variant', SESSION_ID, MOD_ROOT, 'hull', 'created', request);
    if (step === 'failed' || step === 'denied') await expect(creating).rejects.toBe(error);
    else await creating;
    expect(reserveNativeWindowTargets).toHaveBeenCalledExactlyOnceWith(
      [{ type: 'text-editor', sessionId: SESSION_ID, modRoot: MOD_ROOT, path: entityTargetFixture('variant', 'created').write.path }],
      request?.id,
    );
    expect(vi.mocked(releaseNativeWindowTargets).mock.calls).toEqual(
      step === 'failed' ? [['list']] : step === 'standalone' ? [['standalone']] : [],
    );
    expect(mocks.writeCreateVariantEntity).toHaveBeenCalledTimes(Number(step !== 'denied'));
  });
  it('releases each batch once after nested file actions fail', async () => {
    const file = { sessionId: SESSION_ID, modRoot: MOD_ROOT, path: MOD_ROOT + '/notes.txt' };
    vi.mocked(reserveNativeWindowTargets).mockResolvedValueOnce('outer').mockResolvedValueOnce('inner');
    const error = new Error('write failure');
    await expect(
      withFileTargets([file], () =>
        withFileTargets([file], async () => {
          throw error;
        }),
      ),
    ).rejects.toBe(error);
    expect(vi.mocked(releaseNativeWindowTargets).mock.calls).toEqual([['inner'], ['outer']]);
  });

  it.each(['variant', 'skin'] as const)('preserves %s loaded credentials for same-ID and case-only writes', async (kind) => {
    const source = entityTargetFixture(kind, 'Demo');
    const baseVersions = [{ path: source.write.path, fingerprint: 'loaded-spec' }];
    const save = saveJsonFileAction;
    const write = kind === 'variant' ? mocks.writeVariantEntity : mocks.writeSkinEntity;
    const field = kind === 'variant' ? 'variantId' : 'skinHullId';
    for (const nextId of ['Demo', 'demo']) {
      if (kind === 'variant')
        mocks.writeVariantEntity.mockResolvedValue(writeResult({ ...variantFile, variantId: nextId, data: { variantId: nextId } }));
      else mocks.writeSkinEntity.mockResolvedValue(writeResult({ ...skinFile, skinHullId: nextId, data: { skinHullId: nextId } }));
      await save(
        kind,
        {
          sessionId: SESSION_ID,
          modRoot: MOD_ROOT,
          nextId,
          previousId: 'Demo',
          relPath: source.write.relPath,
          baseVersions,
          document: jsonWriteFixture({ [field]: nextId }),
          jsonWrite: {},
        },
        [],
      );
      expect(write.mock.lastCall?.[0].baseVersions).toEqual(baseVersions);
    }
  });
  it('save indexed entity returns the refreshed entity id and records a save label', async () => {
    mocks.writeIndexedConfigEntity.mockResolvedValue(writeResult(indexedEntity('npc_dave')));

    const entityId = await saveIndexedEntityAction(
      {
        baseVersions: [],
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        kind: 'faction',
        previousId: 'npc_dave',
        nextId: 'npc_dave',
        indexRow: {},
        document: jsonWriteFixture({}),
        jsonWrite: {},
      },
      [],
    );

    expect(reserveNativeWindowTargets).not.toHaveBeenCalled();
    expect(releaseNativeWindowTargets).not.toHaveBeenCalled();
    expect(entityId?.content?.value).toMatchObject({ entityId: 'npc_dave' });
    expect(entityId).toEqual(writeResult(indexedEntity('npc_dave')));
  });

  it('create indexed entity delegates to the create write and records a create label', async () => {
    mocks.writeCreateIndexedConfigEntity.mockResolvedValue(writeResult(indexedEntity('mission_new')));

    const entityId = await createIndexedEntityAction({
      baseVersions: [],
      sessionId: SESSION_ID,
      modRoot: MOD_ROOT,
      kind: 'mission',
      previousId: null,
      nextId: 'mission_new',
      indexRow: {},
      document: jsonWriteFixture({}),
      text: '',
      jsonWrite: {},
    });

    expect(entityId.content!.value.entityId).toBe('mission_new');
    expect(mocks.writeCreateIndexedConfigEntity).toHaveBeenCalledTimes(1);
    expect(mocks.writeIndexedConfigEntity).not.toHaveBeenCalled();
    expect(entityId).toEqual(writeResult(indexedEntity('mission_new')));
  });

  it('delete indexed entity forwards the delete target flag', async () => {
    mocks.writeDeleteIndexedConfigEntity.mockResolvedValue(writeResult(indexedEntity('npc_old')));

    await deleteJsonDocument({ sessionId: SESSION_ID, modRoot: MOD_ROOT, kind: 'faction', id: 'npc_old', entity: null }, [], true);

    expect(mocks.writeDeleteIndexedConfigEntity).toHaveBeenCalledWith(
      {
        baseVersions: [],
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        kind: 'faction',
        id: 'npc_old',
        deleteTarget: true,
      },
      undefined,
    );
  });

  it('variant create seeds the default variant payload', async () => {
    mocks.writeCreateVariantEntity.mockResolvedValue(
      writeResult({
        ...variantFile,
        variantId: 'variant_new',
        path: 'data/variants/variant_new.variant',
        relPath: 'variants/variant_new.variant',
      }),
    );

    const variant = await createJsonFileAction('variant', SESSION_ID, MOD_ROOT, 'npc_dave', 'variant_new');

    expect(variant.content!.value).toMatchObject({ variantId: 'variant_new' });
    const payload = mocks.writeCreateVariantEntity.mock.calls[0]![0];
    expect(payload.nextId).toBe('variant_new');
    expect(projectJsonValue(payload.document.content)).toEqual(createDefaultVariant('npc_dave', 'variant_new'));
  });

  it('variant save forwards the previous id for renames', async () => {
    mocks.writeVariantEntity.mockResolvedValue(
      writeResult({
        ...variantFile,
        variantId: 'variant_b',
        path: 'data/variants/variant_b.variant',
        relPath: 'variants/variant_b.variant',
      }),
    );

    await saveJsonFileAction(
      'variant',
      {
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        nextId: 'variant_b',
        previousId: 'variant_a',
        relPath: 'data/variants/variant_a.variant',
        baseVersions: [],
        document: jsonWriteFixture({ variantId: 'variant_b' }),
        jsonWrite: {},
      },
      [],
    );

    expect(mocks.writeVariantEntity).toHaveBeenCalledWith(
      expect.objectContaining({
        baseVersions: [{ path: 'M:/mod/data/variants/variant_b.variant', fingerprint: null }],
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        previousId: 'variant_a',
        nextId: 'variant_b',
      }),
      [],
      undefined,
    );
  });

  it('variant delete forwards the relative path', async () => {
    mocks.writeDeleteVariantEntity.mockResolvedValue(writeResult());

    const target = entityTargetFixture('variant', 'old');
    target.write.relPath = 'variants/old.variant';
    await deleteJsonDocument({ sessionId: SESSION_ID, modRoot: MOD_ROOT, kind: 'variant', id: 'old', entity: target }, [], true);

    expect(mocks.writeDeleteVariantEntity).toHaveBeenCalledWith(
      {
        baseVersions: [],
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        relPath: 'variants/old.variant',
        entityId: 'old',
      },
      undefined,
    );
  });

  it('skin create seeds the default skin payload', async () => {
    mocks.writeCreateSkinEntity.mockResolvedValue(
      writeResult({ ...skinFile, skinHullId: 'skin_new', path: 'data/hulls/skin_new.skin', relPath: 'skins/skin_new.skin' }),
    );

    const skin = await createJsonFileAction('skin', SESSION_ID, MOD_ROOT, 'npc_dave', 'skin_new');

    expect(skin.content!.value).toMatchObject({ skinHullId: 'skin_new' });
    expect(mocks.writeCreateSkinEntity).toHaveBeenCalledTimes(1);
  });

  it('skin save forwards the previous id', async () => {
    mocks.writeSkinEntity.mockResolvedValue(
      writeResult({ ...skinFile, skinHullId: 'skin_b', path: 'data/hulls/skin_b.skin', relPath: 'skins/skin_b.skin' }),
    );

    await saveJsonFileAction(
      'skin',
      {
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        nextId: 'skin_b',
        previousId: 'skin_a',
        relPath: 'data/hulls/skins/skin_a.skin',
        baseVersions: [],
        document: jsonWriteFixture({ skinHullId: 'skin_b' }),
        jsonWrite: {},
      },
      [],
    );

    expect(mocks.writeSkinEntity).toHaveBeenCalledWith(
      expect.objectContaining({
        baseVersions: [{ path: 'M:/mod/data/hulls/skins/skin_b.skin', fingerprint: null }],
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        previousId: 'skin_a',
        nextId: 'skin_b',
      }),
      [],
      undefined,
    );
  });

  it('skin delete forwards the relative path', async () => {
    mocks.writeDeleteSkinEntity.mockResolvedValue(writeResult());

    const target = entityTargetFixture('skin', 'old');
    target.write.relPath = 'skins/old.skin';
    await deleteJsonDocument({ sessionId: SESSION_ID, modRoot: MOD_ROOT, kind: 'skin', id: 'old', entity: target }, [], true);

    expect(mocks.writeDeleteSkinEntity).toHaveBeenCalledWith(
      {
        baseVersions: [],
        sessionId: SESSION_ID,
        modRoot: MOD_ROOT,
        relPath: 'skins/old.skin',
        entityId: 'old',
      },
      undefined,
    );
  });
});

describe('JSON local identity presence', () => {
  it.each([
    [false, false],
    [true, true],
    [false, true],
    [true, false],
  ])('saves local presence %s -> %s', async (beforeId, afterId) => {
    const choose = vi.fn<AppFeedback['choose']>(async () => 'save');
    const feedback = { choose } as Pick<AppFeedback, 'choose'> as AppFeedback;
    const before: RowData = beforeId ? { skinHullId: 'sample' } : {};
    const after: RowData = afterId ? { skinHullId: 'sample' } : {};
    const target = entityTargetFixture('skin', 'sample');
    mocks.writeSkinEntity.mockResolvedValue(writeResult({ ...skinFile, skinHullId: 'sample', data: after }));
    const save = () =>
      saveJsonFileAction(
        'skin',
        {
          sessionId: SESSION_ID,
          modRoot: MOD_ROOT,
          nextId: 'sample',
          previousId: 'sample',
          relPath: target.write.relPath,
          baseVersions: [],
          document: jsonWriteFixture(after),
          jsonWrite: {},
        },
        [],
        feedback,
        { original: before, data: after },
      );
    expect(await save()).not.toBeNull();
    expect(choose).toHaveBeenCalledTimes(Number(beforeId !== afterId));
    expect(projectJsonValue(mocks.writeSkinEntity.mock.lastCall![0].document.content)).toEqual(after);
    if (beforeId !== afterId) {
      choose.mockResolvedValueOnce('cancel');
      const count = mocks.writeSkinEntity.mock.calls.length;
      expect(await save()).toBeNull();
      expect(mocks.writeSkinEntity).toHaveBeenCalledTimes(count);
    }
  });
});
