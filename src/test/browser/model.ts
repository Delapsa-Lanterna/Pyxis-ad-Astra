import type {
  AppSettings,
  CsvRowRecord,
  JointEditKind,
  JointHull,
  JointEditRoot,
  JointEditRecord,
  JointEditSnapshot,
  JointValue,
  JointVariantCatalogKind,
  JointVariantEntry,
  JointVariantCatalogRead,
  ManagedWindowContext,
  PerformanceMonitorStatus,
  RowData,
  ResourceRef,
  CsvSave,
  SaveJointEditPayload,
  MiscConfigFile,
  ErrorDiagnostic,
  WriteContentTarget,
} from '@/shared/types';
import { createSettingsFixture } from '../fixtures/settings';
import { applyGameCsvPatches, savedGameCsv } from './csv';
import { sessionUpdateFixture, savedWriteFixture } from '../fixtures/write-result';
import { shipJointFixture } from '../fixtures/joint-edit/ship-joint-edit';
import { weaponJointFixture } from '../fixtures/joint-edit/weapon-joint-edit';
import { skinJointFixture } from '../fixtures/joint-edit/skin-joint-edit';
import { wingJointFixture } from '../fixtures/joint-edit/wing-joint-edit';
import { variantJointFixture } from '../fixtures/joint-edit/variant-joint-edit';
import { retargetJointFixture, fixtureLocation, fixtureSpecTarget } from '../fixtures/joint-edit/joint-record';
import { jointObject, jointRecordData } from '@/domain/joint-edit';
import { entityContentIdField } from '@/domain/project/entity-definitions';
import { variantEditableRecords } from '@/domain/immersive/source-records';
import { variantWeaponAssignments } from '@/domain/immersive/variant/variant-actions';
import { isRowData } from '@/shared/lib/row-data';
import { resourceImage } from '../fixtures/resources';
import { variantModuleSlots } from '@/shared/lib/starsector/variant-modules';
import type { OriginalFontResult, FontId } from '@/shared/types';
import type { ScenarioOptions } from './contracts';
import { csvSample } from '../../../scripts/shared/performance-samples.mjs';

export type BrowserScenario = ScenarioOptions['scene'];
export const sampleRoot = 'M:/browser-sample';
const builders = {
  skin: skinJointFixture,
  ship: shipJointFixture,
  weapon: weaponJointFixture,
  wing: wingJointFixture,
  variant: variantJointFixture,
};
export const sampleImage =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="48"><path fill="#8db5ce" d="M16 1 28 38 23 45H9L4 38Z"/><path fill="#edf6fc" d="M16 8 19 34H13Z"/></svg>',
  );

// The joint graph loads referenced weapons even when a skin removed their mount.
export function browserVariantWeapons(data: Readonly<RowData>, slots: JointHull['slots'], builtIn: JointHull['builtInWeapons']) {
  const assignments = variantWeaponAssignments(Array.isArray(data.weaponGroups) ? data.weaponGroups : []);
  const ids = new Set(Object.values(builtIn));
  for (const { id } of assignments.values()) if (id) ids.add(id);
  const weapons = new Map(Object.entries(builtIn));
  for (const slot of slots) {
    if (!isRowData(slot) || typeof slot.id !== 'string' || weapons.has(slot.id)) continue;
    const assigned = assignments.get(slot.id);
    if (assigned) weapons.set(slot.id, assigned.id);
  }
  return { weapons: Object.fromEntries(weapons), ids: [...ids] };
}

export function createBrowserModel(
  scene: BrowserScenario,
  count = scene === 'csv' ? 50 : 30,
  sessionId = 'browser-sample',
  resourceSize = 0,
  modRoot = sampleRoot,
) {
  const { header, rows: sampleRows } = csvSample(scene === 'csv' ? count : 0);
  const rows: CsvRowRecord[] =
    scene === 'csv'
      ? sampleRows.map((data, i) => ({
          rowKey: 'ships:row:' + i,
          isComment: false,
          data,
        }))
      : [];
  const manifest = sessionUpdateFixture(sessionId, modRoot).content.manifest;
  manifest.modInfo = { name: '浏览器样本' };
  manifest.tableSummaries.ships = { path: 'data/hulls/ship_data.csv', header, available: scene === 'csv', totalRows: rows.length };
  const graphs = new Map<string, JointEditSnapshot>();
  const miscFiles: MiscConfigFile[] = [];
  const catalogs = new Map<JointVariantCatalogKind, JointVariantEntry[]>();
  let settings = createSettingsFixture(),
    revision = 1,
    windowRevision = 0,
    saveCount = 0,
    nextRow = count,
    reads = 0;
  let context: ManagedWindowContext;
  const failures = new Map<string, string | ErrorDiagnostic>();
  const monitor: PerformanceMonitorStatus = {
    enabled: false,
    records: 0,
    overwritten: 0,
    startedAt: 0,
    path: '',
    traceAvailable: true,
    traceState: 'idle',
    traceSeconds: 15,
    traceStartedAt: 0,
    traceError: '',
  };

  function graph(kind: JointEditKind, id?: string): JointEditSnapshot {
    const key = kind + ':' + (id ?? 'default');
    if (!graphs.has(key)) {
      const data = builders[kind]();
      data.root = { ...data.root, sessionId, modRoot };
      if (id) {
        const record = data.records.find((r) => r.key === data.bindings[kind === 'wing' ? 'csv' : 'spec'])!;
        const previousId = data.root.id;
        (record.value as { state: 'present'; value: RowData }).value[kind === 'wing' ? 'id' : entityContentIdField(kind)] = id;
        for (const related of data.records)
          if (related.target.kind === 'csv' && related.target.identity.id === previousId)
            (related.value as { state: 'present'; value: RowData }).value.id = id;
        data.root.id = id;
      }
      for (const record of data.records) {
        if (record.target.kind === 'spec') {
          const data = (record.value as { state: 'present'; value: RowData }).value;
          if (record.target.target.kind === 'ship') {
            data.spriteName = 'graphics/sample-hull.svg';
            data.width ??= 200;
            data.height ??= 360;
            data.center ??= [100, 180];
          }
          for (const field of Object.keys(data).filter((key) => key.endsWith('Sprite') || key === 'spriteName'))
            record.resourceRefs[field === 'spriteName' ? 'sprite' : field] = {
              source: 'mod',
              ownerKind: record.target.target.kind as 'ship' | 'weapon',
              ownerId: record.target.target.id,
              key: field,
              relPath: field === 'spriteName' ? 'graphics/sample-hull.svg' : 'graphics/sample.svg',
            };
        }
      }
      if (data.hull) data.hull.sprite = data.records.find((r) => r.key === data.hull!.hullKey)?.resourceRefs.sprite ?? null;
      if (kind === 'variant' && !id) {
        data.hull!.slots.push(
          ...['MODULE', 'EMPTY_MODULE'].map((id, index) => ({
            id,
            type: 'STATION_MODULE',
            size: 'LARGE',
            angle: 0,
            locations: [index * 100, -110],
          })),
        );
        const variant = data.records.find((record) => record.key === data.bindings.variant)!;
        variant.value = { state: 'present', value: { ...jointObject(variant.value), modules: { MODULE: 'module_0' } } };
      }
      graphs.set(key, retargetJointFixture(data));
    }
    return graphs.get(key)!;
  }
  function catalog(kind: JointVariantCatalogKind) {
    const preview = kind === 'wings' && !catalogs.has(kind) ? graph('wing') : null;
    const previewHull = preview?.hull;
    if (!catalogs.has(kind))
      catalogs.set(
        kind,
        Array.from({ length: count }, (_, i): JointVariantEntry => {
          const id =
            kind === 'variants'
              ? 'module_' + i
              : kind === 'weapons'
                ? i === 0
                  ? 'chaingun'
                  : 'weapon_' + i
                : kind === 'wings'
                  ? i === 0
                    ? 'sarissa_wing'
                    : 'wing_' + i
                  : i === 0
                    ? 'rangefinder'
                    : 'hullmod_' + i;
          const resource = {
            source: 'mod' as const,
            ownerKind: (kind === 'weapons' ? 'weapon' : kind === 'wings' || kind === 'variants' ? 'ship' : 'hullmods') as
              'weapon' | 'ship' | 'hullmods',
            ownerId: id,
            key: 'sprite',
            relPath: resourceSize ? `graphics/${resourceSize}/${id}.svg` : 'graphics/sample.svg',
          };
          const location = fixtureLocation(modRoot, kind + '.csv');
          const hull = previewHull;
          return {
            id,
            label: `${kind} ${i + 1}`,
            source: kind === 'variants' ? { ...location, source: i % 2 ? 'core' : 'mod' } : location,
            moduleHull: kind === 'variants' ? { id: 'aurora', name: 'Module hull ' + i, hints: ['MODULE'] } : null,
            sourceVersion: { path: location.path, fingerprint: '1' },
            resourceRefs: { turretSprite: resource, sprite: resource, icon: resource },
            data: {
              id,
              name: `${kind} ${i + 1}`,
              OPs: '10',
              'op cost': '12',
              range: '600',
              role: 'FIGHTER',
              num: '3',
              formation: 'CLAW',
              variant: resourceSize && kind === 'wings' ? id + '_fighter' : 'sarissa_Fighter',
              cost_cruiser: '10',
              uiTags: 'Weapons',
              'tech/manufacturer': 'Low Tech',
            },
            spec: {
              id,
              specClass: 'projectile',
              type: 'BALLISTIC',
              size: 'MEDIUM',
              turretSprite: resource.relPath,
              turretOffsets: [0, 0],
              turretAngleOffsets: [0],
            },
            specSource: location,
            specVersion: { path: location.path, fingerprint: '1' },
            projectile: null,
            primaryRole: 'Support',
            preview: hull
              ? {
                  hull: { ...hull, sprite: resource },
                  spec: jointObject(preview!.records.find((record) => record.key === hull.hullKey)!.value),
                  specs: [],
                }
              : null,
          };
        }),
      );
    return catalogs.get(kind)!;
  }
  function project(root: JointEditRoot, values: Record<string, JointValue> | null = null, replacePaths: readonly string[] = []) {
    const snapshot = structuredClone(graph(root.kind, root.id));
    function applyDraft(record: JointEditRecord) {
      if (values?.[record.key]) record.value = structuredClone(values[record.key]!);
      if (record.target.kind === 'spec' && record.composition && replacePaths.includes(record.target.target.write.relPath))
        record.composition.replace = true;
    }
    for (const record of snapshot.records) applyDraft(record);
    const record = (key: string) => snapshot.records.find((r) => r.key === key)!;
    const data = (key: string) => {
      const item = record(key);
      return jointRecordData(item, item.value);
    };
    const reference = (key: string, id: string) => {
      const item = record(key),
        value = { ...data(key) };
      if ((item.target.kind === 'spec' ? item.target.target.id : item.target.kind === 'csv' ? item.target.identity.id : null) === id)
        return;
      value[item.target.kind === 'spec' ? entityContentIdField(item.target.target.kind) : 'id'] = id;
      item.value = { state: 'present', value };
      if (item.target.kind === 'spec') {
        item.target.target = fixtureSpecTarget(item.target.target.kind, value, modRoot);
        item.source = item.target.target.write;
        item.sourceVersion = { path: item.source.path, fingerprint: 'fixture-v1' };
        item.baseVersions = [item.sourceVersion];
      } else if (item.target.kind === 'csv') item.target.identity.id = id;
    };
    if (root.kind === 'weapon' && data(snapshot.bindings.spec!).specClass !== 'beam')
      reference(snapshot.bindings.projectile!, String(data(snapshot.bindings.spec!).projectileSpecId));
    if (root.kind === 'ship' || root.kind === 'wing') {
      const id = String(data(snapshot.bindings[root.kind === 'wing' ? 'hullCsv' : 'csv']!)['system id']);
      for (const key of [snapshot.bindings.system!, 'system-csv', 'system-description']) reference(key, id);
    }
    if (root.kind === 'wing') reference(snapshot.bindings.variant!, String(data(snapshot.bindings.csv!).variant));
    if (root.kind === 'wing' || root.kind === 'variant') {
      const id = String(data(snapshot.bindings.variant!).hullId);
      reference(snapshot.hull!.hullKey, id);
      reference(snapshot.hull!.fields.name![0]!.recordKey, id);
    }
    if (root.kind === 'variant') {
      // The same physical record can enter through a wing, several modules and the parent loadout.
      const rowId = (table: string, id: string, type?: string) => JSON.stringify([table, id, type]);
      const identity = ({ target }: JointEditRecord) =>
        target.kind === 'csv'
          ? rowId(target.table, target.identity.id!, target.identity.type)
          : target.kind === 'spec'
            ? JSON.stringify([target.target.kind, target.target.id])
            : target.write.path;
      const records = new Map(snapshot.records.map((item) => [identity(item), item.key]));
      const attach = (source: JointEditSnapshot, prefix: string) => {
        const keys = new Map<string, string>();
        for (const item of source.records) {
          const id = identity(item);
          let key = records.get(id);
          if (!key) {
            const added = structuredClone(item);
            key = prefix + item.key;
            added.key = key;
            if (added.target.kind === 'csv') added.target.rowKey = prefix + added.target.rowKey;
            applyDraft(added);
            snapshot.records.push(added);
            records.set(id, key);
          }
          keys.set(item.key, key);
        }
        if (!source.hull) return undefined;
        const variantKey = keys.get(source.hull.variantKey)!;
        if (!snapshot.variants[variantKey]) {
          const hull = structuredClone(source.hull);
          hull.variantKey = variantKey;
          hull.hullKey = keys.get(hull.hullKey)!;
          hull.skinKeys = hull.skinKeys.map((key) => keys.get(key)!);
          for (const fields of Object.values(hull.fields)) for (const input of fields) input.recordKey = keys.get(input.recordKey)!;
          for (const [name, key] of Object.entries(hull.displayBindings)) hull.displayBindings[name] = keys.get(key)!;
          snapshot.variants[variantKey] = hull;
        }
        return variantKey;
      };
      const parent = snapshot.variants[snapshot.bindings.variant!]!;
      snapshot.hull = parent;
      parent.modules = variantModuleSlots(data(parent.variantKey).modules).map(([slotId, id]) => ({
        slotId,
        variantKey: records.get(JSON.stringify(['variant', id])) ?? attach(graph('variant', id), 'module:' + id + ':')!,
      }));
      for (const key of variantEditableRecords(snapshot)) {
        const hull = snapshot.variants[key]!;
        const variant = data(key);
        const equipment = browserVariantWeapons(variant, hull.slots, hull.builtInWeapons);
        hull.weapons = equipment.weapons;
        for (const [kind, ids] of [
          ['weapons', equipment.ids],
          ['wings', variant.wings],
          ['hullmods', [...(variant.hullMods as string[]), ...(variant.permaMods as string[]), ...(variant.sMods as string[])]],
        ] as const) {
          for (const id of ids as string[]) {
            if (!id || records.has(rowId(kind, id))) continue;
            const prefix = `${kind}:${id}:`;
            if (kind === 'hullmods') {
              const entry = catalog(kind).find((entry) => entry.id === id)!;
              const source = structuredClone(graph('variant').records.find((r) => r.key === 'mod')!);
              source.key = prefix + source.key;
              source.target = { kind: 'csv', table: kind, rowKey: id, identity: { id }, write: entry.source };
              source.value = { state: 'present', value: entry.data };
              records.set(identity(source), source.key);
              snapshot.records.push(source);
            } else attach(graph(kind === 'weapons' ? 'weapon' : 'wing', id), prefix);
          }
        }
      }
    }
    return snapshot;
  }
  function receipt<T>(value: T, target: WriteContentTarget = { kind: 'json', origin: { kind: 'modInfo' } }) {
    saveCount++;
    const result = {
      ...savedWriteFixture(),
      content: value === null ? null : { target, value },
    };
    const update = sessionUpdateFixture(sessionId, modRoot);
    update.content.manifest = structuredClone(manifest);
    result.sessionUpdates = [update];
    return result;
  }
  function saveCsv(payload: CsvSave) {
    const applied = applyGameCsvPatches(rows, payload, () => payload.table + ':row:' + nextRow++);
    rows.length = 0;
    for (const row of applied.rows) rows.push(row);
    manifest.tableSummaries.ships.totalRows = rows.length;
    const previousVersion = { path: manifest.tableSummaries.ships.path, fingerprint: String(saveCount) };
    const version = { path: previousVersion.path, fingerprint: String(saveCount + 1) };
    const result = receipt(savedGameCsv(payload, rows, applied.saved, previousVersion, version), { kind: 'csv', table: payload.table });
    result.keyMap = applied.keyMap;
    result.baseVersions = [version];
    result.invalidation.queryScopes = [{ kind: 'csv-table-window', table: 'ships', source: null, entity: null, resource: null }];
    result.sessionUpdates[0]!.content.invalidation = result.invalidation;
    return result;
  }
  function saveJoint(payload: SaveJointEditPayload) {
    const snapshot = project(payload.snapshot.root, payload.values, payload.jsonWrite.replacePaths);
    for (const record of snapshot.records) {
      record.sourceVersion!.fingerprint = String(saveCount + 1);
      record.baseVersions = [{ ...record.sourceVersion! }];
    }
    snapshot.baseVersions = [...new Map(snapshot.records.flatMap((r) => r.baseVersions).map((v) => [v.path, v])).values()];
    graphs.set(snapshot.root.kind + ':' + snapshot.root.id, structuredClone(snapshot));
    if (graphs.get(snapshot.root.kind + ':default')?.root.id === snapshot.root.id)
      graphs.set(snapshot.root.kind + ':default', structuredClone(snapshot));
    const result = receipt(snapshot, { kind: 'joint', root: snapshot.root });
    result.baseVersions = snapshot.baseVersions;
    return result;
  }
  return {
    scene,
    fieldHullId: undefined as string | undefined,
    count,
    sessionId,
    rows,
    rowResources: new Map<string, ResourceRef>(),
    header,
    manifest,
    monitor,
    failures,
    resourceDelay: 0,
    miscFiles,
    graph,
    catalog,
    catalogSources: (): Pick<JointVariantCatalogRead, 'coreRoot' | 'referenceMods'> => ({ coreRoot: null, referenceMods: [] }),
    project,
    receipt,
    saveCsv,
    saveJoint,
    windowContext(kind: JointEditKind): ManagedWindowContext {
      const snapshot = this.graph(kind);
      const row = snapshot.records.find((record) => record.key === snapshot.bindings.csv);
      graphs.set(kind + ':' + snapshot.root.id, snapshot);
      // Retargeting a saved editor advances the page revision even when the next scene owns a new model.
      context = {
        label: 'browser-' + kind,
        revision: ++windowRevision,
        requestId: 1,
        receiverGeneration: 1,
        title: String(manifest.modInfo!.name),
        kind: 'immersive-editor',
        identity: { type: 'immersive', ...snapshot.root },
        input: { kind: 'immersive-editor', rowKey: kind === 'wing' && row?.target.kind === 'csv' ? row.target.rowKey : null },
      };
      return context;
    },
    logEntries: 0,
    resourceSize,
    resourceDataUrl: (path: string) =>
      path.endsWith('sample-hull.svg')
        ? 'data:image/svg+xml,' +
          encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="360"><path fill="#40657b" stroke="#8db5ce" stroke-width="3" d="M100 8 140 92 170 150 170 270 135 340H65L30 270V150L60 92Z"/><path fill="#a7c7db" d="M100 30 115 130 115 290H85V130Z"/></svg>',
          )
        : resourceSize
          ? resourceImage(resourceSize, path)
          : sampleImage,
    fontResult: (fontId: FontId): OriginalFontResult => fallbackFontResult(fontId),
    rebase(settingsVersion: number, windowVersion: number) {
      revision = settingsVersion + 1;
      windowRevision = windowVersion;
    },
    get context() {
      return context;
    },
    set context(next: ManagedWindowContext) {
      context = next;
      windowRevision = next.revision;
    },
    get settings() {
      return structuredClone(settings);
    },
    saveSettings(value: AppSettings) {
      settings = structuredClone(value);
      revision++;
      return { revision, value: structuredClone(settings), performanceMonitorActive: monitor.enabled };
    },
    settingsSnapshot: () => ({ revision, value: structuredClone(settings), performanceMonitorActive: monitor.enabled }),
    get reads() {
      return reads;
    },
    readRows() {
      reads++;
    },
    get saveCount() {
      return saveCount;
    },
  };
}
function fallbackFontResult(fontId: FontId): OriginalFontResult {
  return {
    status: 'available',
    root: 'M:/game',
    fontId,
    path: 'sample.fnt',
    definition: 'common lineHeight=16 base=14 scaleW=512 scaleH=16 pages=1 packed=0\npage id=0 file="sample.png"\n',
    pages: [{ id: 0, path: 'sample.png', dataUrl: sampleImage }],
  };
}
export type BrowserModel = ReturnType<typeof createBrowserModel>;
