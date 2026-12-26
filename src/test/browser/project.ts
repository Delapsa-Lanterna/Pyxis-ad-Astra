import { jsonReplacementPaths } from '@/domain/json-composition';
import settingsExclusions from '../../../schemas/settings-exclusions.json';
import { nexerelinFactionPath } from '@/domain/json-editor/json-config-entities';
import { associatedSpecKind } from '@/domain/csv-editor/associated-specs';
import type * as T from '@/shared/types';
import { TABLE_KEYS } from '@/shared/types';
import { browserDisk, restoreDisk, type BrowserFileChange } from './code-files';
import { createBrowserModel } from './model';
import { entityTargetFixture } from '../fixtures/entity-target';
import { MISC_CONFIG_DEFINITIONS } from '@/domain/misc-config';
import { entityContentId, entityContentIdField } from '@/domain/project/entity-definitions';
import { gameAudio, gameFiles, gameImages, gameRoot, coreRoot, gameTablePaths } from './sample-data';
import { createGameCsv, readGameCsv } from './format';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { buildGameJoint } from './joint';
import { gameQuery, gameCatalog, gameCatalogSources, catalogResult, gameCommands } from './queries';
import { installModelQueries } from './runtime/commands';
import { jsonFileFixture } from '../fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { jointObject } from '@/domain/joint-edit';
import { cell, csvIdentityColumn, isCsvBusinessRow } from '@/shared/lib/starsector';

const beamTextures: Record<string, [string, string]> = {
  SMOOTH: ['beamfringeb', 'beamcoreb'],
  MEDIUM: ['beamfringec', 'beamcorec'],
  ROUGH: ['beamfringe', 'beamcore'],
  CHUNKY: ['beam_chunky_fringe', 'beam_chunky_core'],
  ROUGH2: ['beam_rough2_fringe', 'beam_rough2_core'],
  WEAVE: ['beam_weave_fringe', 'beam_weave_core'],
  LASER: ['beam_laser_fringe', 'beam_laser_core'],
};

export interface GameSource {
  manifest: T.ProjectManifest;
  textFiles: Map<string, string>;
  tables: Map<T.CsvTableKey, { header: string[]; rows: T.CsvRowRecord[] }>;
  entities: Map<string, T.EntityData>;
  entityKey(kind: T.EntityKind, id: string): string;
  version(path: string): T.FileVersion;
  resources(kind: T.EntityKind | T.ResourceOwnerKind, id: string, data: T.RowData): Record<string, T.ResourceRef>;
}
export function createWorkspaceProject(root: string, index: number, files = gameFiles) {
  const model = createBrowserModel('csv', 0, 'workspace-' + index, 0, root);
  const manifest = model.manifest;
  const textFiles = new Map([...files].filter(([path]) => path.startsWith(root + '/')));
  const versions = new Map([...textFiles.keys()].map((path) => [path, '1']));
  const tables = new Map<T.CsvTableKey, { header: string[]; rows: T.CsvRowRecord[] }>();
  const rowSequences = new Map<T.CsvTableKey, number>();
  function nextCsvRowKey(table: T.CsvTableKey) {
    const sequence = rowSequences.get(table) ?? 0;
    rowSequences.set(table, sequence + 1);
    return table + ':row:' + sequence;
  }
  const entities = new Map<string, T.EntityData>();
  const entityKey = (kind: T.EntityKind, id: string) => kind + ':' + id;
  let revision = 1;
  let sources: () => GameSource[];
  let layerSources: () => GameSource[] = () => [];
  const history: T.FileHistorySnapshot = { revision: 0, undoStack: [], redoStack: [] };
  const directories = new Set<string>();
  const jars = new Map<string, Pick<T.JavaArtifact, 'bytes' | 'fingerprint'>>();
  const snapshots: { text: Map<string, string>; fileChange?: BrowserFileChange }[] = [];
  const redos: typeof snapshots = [];
  let committed = new Map(textFiles);
  const version = (path: string) => ({
    path,
    fingerprint: jars.get(path)?.fingerprint ?? (textFiles.has(path) ? (versions.get(path) ?? '1') : null),
  });
  function resources(kind: T.EntityKind | T.ResourceOwnerKind, id: string, data: T.RowData) {
    const result: Record<string, T.ResourceRef> = {};
    function image(key: string, value: T.JsonValue | undefined) {
      if (typeof value !== 'string' || !/\.(png|svg|jpg)$/.test(value)) return;
      result[kind === 'hullmods' && key === 'sprite' ? 'icon' : key === 'spriteName' ? 'sprite' : key] = {
        source: root === coreRoot || !gameImages.has(root + '/' + value) ? 'core' : 'mod',
        relPath: value,
        ownerKind: kind === 'projectile' ? 'weapon' : kind === 'system' ? 'shipSystems' : kind === 'skill' ? 'skills' : kind,
        ownerId: id,
        key,
      };
    }
    for (const [key, value] of Object.entries(data)) image(key, value);
    if (kind === 'projectile' || (kind === 'weapon' && data.specClass === 'beam')) {
      image('hitGlow', 'graphics/fx/hit_glow.png');
      if (data.specClass === 'beam' || data.spawnType === 'BEAM' || data.spawnType === 'BALLISTIC_AS_BEAM') {
        const custom = Array.isArray(data.textureType) ? data.textureType : null;
        const pair = typeof data.textureType === 'string' ? beamTextures[data.textureType] : undefined;
        for (const [index, key] of ['fringeTexture', 'coreTexture'].entries()) {
          // The field inspector and renderer address the same explicit textures by different keys.
          const path = custom?.[index] ?? 'graphics/fx/' + (pair ?? beamTextures.SMOOTH!)[index] + '.png';
          image(key, path);
          if (custom) image('textureType[' + index + ']', path);
        }
      } else if (data.spawnType === 'PLASMA') image('plasmaRay', 'graphics/fx/torpedoray32.png');
      else if (data.specClass === 'missile') image('contrailTexture', 'graphics/fx/contrail64b.png');
      else {
        image('projectileTrail', 'graphics/fx/projtrail.png');
        image('projectileBody', 'graphics/fx/projbody.png');
      }
    }
    return result;
  }
  function reindex(submitted?: { table: T.CsvTableKey; rows: T.CsvRowRecord[] }) {
    const linked = new Map<T.CsvTableKey, Map<string, T.CsvRowRecord>>();
    manifest.modRoot = root;
    manifest.starsectorRoot = gameRoot;
    manifest.coreAvailable = true;
    manifest.modInfo =
      root === coreRoot
        ? { id: 'starsector-core', name: '远行星号原版', version: '0.98a-RC8' }
        : textFiles.has(root + '/mod_info.json')
          ? JSON.parse(textFiles.get(root + '/mod_info.json')!)
          : null;
    manifest.baseVersions = [...versions.keys()].map(version);
    for (const table of TABLE_KEYS) {
      const path = root + '/' + gameTablePaths[table],
        text = textFiles.get(path);
      const previous = tables.get(table);
      const accepted = submitted?.table === table ? submitted.rows : null;
      const core = text === undefined ? files.get(coreRoot + '/' + gameTablePaths[table]) : undefined;
      const parsed =
        text !== undefined
          ? readGameCsv(text)
          : { header: core ? readGameCsv(core).header : getCsvColumnSchemas(table).map((column) => column.key), rows: [] };
      const identity = csvIdentityColumn(table);
      const signature = (row: T.CsvRow) => JSON.stringify([row.isComment, row.data[identity], row.data.type]);
      // Refreshes consume duplicate identities in source order. A table save has already arranged the submitted keys.
      const known = new Map<string, string[]>();
      if (!accepted && previous)
        for (let i = previous.rows.length - 1; i >= 0; i--) {
          const row = previous.rows[i]!,
            key = signature(row);
          const keys = known.get(key);
          if (keys) keys.push(row.rowKey);
          else known.set(key, [row.rowKey]);
        }
      const rows = parsed.rows.map((row, i) => ({
        ...row,
        rowKey: accepted ? accepted[i]!.rowKey : (known.get(signature(row))?.pop() ?? nextCsvRowKey(table)),
      }));
      tables.set(table, { header: parsed.header, rows });
      manifest.tableSummaries[table] = {
        path: gameTablePaths[table],
        header: parsed.header,
        totalRows: rows.length,
        available: text !== undefined,
      };
      if (associatedSpecKind(table)) {
        const byId = new Map<string, T.CsvRowRecord>();
        for (const row of rows) {
          const id = cell(row.data.id);
          if (isCsvBusinessRow(row, table) && !byId.has(id)) byId.set(id, row);
        }
        linked.set(table, byId);
      } else manifest.tableEntitySummaries[table] = rows.filter((row) => !row.isComment && cell(row.data[identity]).trim()).length;
    }
    entities.clear();
    const kinds: Record<string, T.EntityKind> = {
      ship: 'ship',
      wpn: 'weapon',
      proj: 'projectile',
      system: 'system',
      skill: 'skill',
      variant: 'variant',
      skin: 'skin',
      faction: 'faction',
    };
    for (const [path, text] of textFiles) {
      const kind = kinds[path.split('.').at(-1)!];
      if (!kind) continue;
      let spec: T.RowData;
      try {
        spec = JSON.parse(text) as T.RowData;
      } catch {
        continue;
      }
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
      const id =
        typeof spec[entityContentIdField(kind)] === 'string'
          ? entityContentId(kind, spec)
          : path
              .split('/')
              .at(-1)!
              .replace(/\.[^.]+$/, '');
      const target = entityTargetFixture(kind, id, 'existing', root);
      target.write.relPath = path.slice(root.length + 1);
      target.write.path = path;
      target.source = { ...target.write, source: root === coreRoot ? 'core' : 'mod' };
      const table =
        kind === 'ship' ? 'ships' : kind === 'weapon' ? 'weapons' : kind === 'system' ? 'shipSystems' : kind === 'skill' ? 'skills' : null;
      const row = table ? linked.get(table)!.get(id) : undefined;
      if (row) target.linkedRecord = { kind: 'csv', table: table!, rowKey: row.rowKey };
      const data = kind === 'weapon' || kind === 'skill' ? { spec, csvRow: row?.data ?? {} } : spec;
      entities.set(entityKey(kind, id), {
        kind,
        id,
        data,
        target,
        document: jsonFileFixture(spec, text),
        composition: null,
        baseVersions: [version(path)],
        resourceRefs: resources(kind, id, spec),
      });
    }
    for (const [path, text] of textFiles)
      if (path.endsWith('/descriptor.json')) {
        const id = path.split('/').at(-2)!,
          directory = path.slice(0, -'descriptor.json'.length);
        const target = entityTargetFixture('mission', id, 'existing', root);
        const descriptor = JSON.parse(text) as T.RowData;
        const list = readGameCsv(textFiles.get(root + '/data/missions/mission_list.csv') ?? 'mission\n').rows.find(
          (row) => !row.isComment && row.data.mission === id,
        )?.data;
        if (!list || id.startsWith('#')) continue;
        entities.set(entityKey('mission', id), {
          kind: 'mission',
          id,
          target,
          data: { descriptor, text: textFiles.get(directory + 'mission_text.txt')!, list },
          document: jsonFileFixture(descriptor, text),
          composition: null,
          baseVersions: [version(path)],
          resourceRefs: resources('mission', id, { icon: 'data/missions/' + id + '/' + descriptor.icon }),
        });
      }
    const names: Record<T.EntityKind, keyof T.ProjectManifest['entitySummaries']> = {
      ship: 'ships',
      weapon: 'weapons',
      projectile: 'projectiles',
      system: 'systems',
      skill: 'skills',
      faction: 'factions',
      variant: 'variants',
      skin: 'skins',
      mission: 'missions',
    };
    for (const key of Object.values(names)) manifest.entitySummaries[key] = 0;
    for (const entity of entities.values()) manifest.entitySummaries[names[entity.kind]]++;
    manifest.associatedSpecTables = [...linked.keys()];
    for (const table of manifest.associatedSpecTables)
      manifest.tableEntitySummaries[table] = manifest.entitySummaries[names[associatedSpecKind(table)!]];
    model.miscFiles.splice(
      0,
      model.miscFiles.length,
      ...MISC_CONFIG_DEFINITIONS.filter(({ path }) => textFiles.has(root + '/' + path)).map(({ kind, path }) => {
        const text = textFiles.get(root + '/' + path)!;
        const data = JSON.parse(text) as T.RowData;
        return {
          kind,
          path: root + '/' + path,
          relPath: path,
          data,
          document: jsonFileFixture(data, text),
          composition: { layers: [], excluded: [], replace: false },
          baseVersions: [version(root + '/' + path)],
        };
      }),
    );
    refreshLayers();
  }
  function readComposition(relPath: string, layers = layerSources()): T.JsonComposition {
    return {
      replace: jsonReplacementPaths(manifest.modInfo).has(relPath),
      excluded: relPath === 'data/config/settings.json' ? settingsExclusions : [],
      layers: layers.flatMap((entry): T.JsonSourceLayer[] => {
        const { modRoot, sessionId } = entry.manifest;
        const path = modRoot + '/' + relPath;
        const text = entry.textFiles.get(path);
        if (text === undefined) return [];
        const source: T.EntityFileLocation = { root: modRoot, relPath, path, source: 'core' };
        if (modRoot !== coreRoot) {
          source.source = 'reference';
          source.reference = { sessionId, modRoot };
        }
        return [
          {
            source,
            version: entry.version(path),
            data: JSON.parse(text) as T.RowData,
            replace: jsonReplacementPaths(entry.manifest.modInfo).has(relPath),
          },
        ];
      }),
    };
  }
  function refreshLayers() {
    const layers = layerSources();
    for (const entity of entities.values()) {
      if (entity.kind === 'mission') continue;
      const content = readComposition(entity.target.write.relPath, layers);
      entity.composition = content.replace || content.layers.length ? content : null;
    }
    for (const file of model.miscFiles) file.composition = readComposition(file.relPath, layers);
  }
  function linkVariantSprites() {
    for (const entity of entities.values()) {
      if (entity.kind !== 'variant' && (entity.kind !== 'skin' || (entity.data as T.RowData).spriteName)) continue;
      const hullId = String((entity.data as T.RowData)[entity.kind === 'skin' ? 'baseHullId' : 'hullId'] ?? '');
      const source = sources().find((candidate) => candidate.entities.has(candidate.entityKey('ship', hullId)));
      const sprite = source?.entities.get(source.entityKey('ship', hullId))?.resourceRefs.sprite;
      if (!sprite || !source) continue;
      const core = source.manifest.modRoot === coreRoot;
      entity.resourceRefs = {
        ...entity.resourceRefs,
        sprite: {
          ...sprite,
          source: core ? 'core' : source === project ? 'mod' : 'reference',
          ownerKind: entity.kind,
          ownerId: entity.id,
          key: 'sprite',
          ...(!core && source !== project ? { reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } } : {}),
        },
      };
    }
  }
  function write<V>(
    value: V,
    target: T.WriteContentTarget | null,
    paths: string[],
    { replay, submitted, fileChange }: { replay?: boolean; submitted?: T.CsvRowRecord[]; fileChange?: BrowserFileChange } = {},
  ) {
    const changed =
      fileChange?.paths ??
      [...new Set([...committed.keys(), ...textFiles.keys()])].filter((path) => committed.get(path) !== textFiles.get(path));
    if (changed.length && !replay) {
      snapshots.push(fileChange ? { text: fileChange.before.text, fileChange } : { text: committed });
      redos.length = 0;
      history.redoStack = [];
      history.undoStack.push({
        id: revision,
        timestamp: Date.now(),
        paths: changed,
        label: fileChange?.label ?? (target?.kind === 'csv' ? target.table : (target?.kind ?? 'text')),
      });
    }
    revision++;
    paths.forEach((path) => versions.set(path, String(revision)));
    reindex(target?.kind === 'csv' && submitted ? { table: target.table, rows: submitted } : undefined);
    linkVariantSprites();
    const result = model.receipt(value, target ?? undefined);
    result.baseVersions = paths.map(version);
    result.invalidation = { ...result.invalidation, session: target !== null, paths, tables: [...TABLE_KEYS] };
    if (fileChange?.rename) result.invalidation.renames = [fileChange.rename];
    result.sessionUpdates[0]!.content.invalidation = result.invalidation;
    if (!fileChange || changed.length) history.revision++;
    result.history = structuredClone(history);
    const previous = fileChange?.before;
    result.changes = changed.map((path) => ({
      kind: previous?.directories.has(path) || directories.has(path) ? 'directory' : 'file',
      beforePath: path,
      afterPath: path,
      beforeExists: previous
        ? previous.jars.has(path) ||
          previous.text.has(path) ||
          previous.directories.has(path) ||
          previous.audio.has(path) ||
          previous.images.has(path)
        : committed.has(path),
      afterExists: jars.has(path) || textFiles.has(path) || directories.has(path) || gameImages.has(path) || gameAudio.has(path),
      afterText: textFiles.get(path) ?? null,
      beforeBinary: Boolean(previous?.jars.has(path) || previous?.images.has(path) || previous?.audio.has(path)),
      afterBinary: jars.has(path) || gameImages.has(path) || gameAudio.has(path),
      beforeFiles: [],
      afterFiles: [],
    }));
    committed = new Map(textFiles);
    return result;
  }
  function saveEntity(target: T.EntityEditTarget, data: T.RowData) {
    textFiles.set(
      target.write.path,
      JSON.stringify(target.kind === 'weapon' || target.kind === 'skill' ? data.spec : data, null, 2) + '\n',
    );
    return write(data, { kind: 'spec', target }, [target.write.path]);
  }
  function undo(direction: 'undo' | 'redo' = 'undo') {
    const from = direction === 'undo' ? snapshots : redos,
      to = direction === 'undo' ? redos : snapshots;
    const previous = from.pop();
    if (!previous) return model.receipt(null);
    const { fileChange } = previous;
    if (fileChange) {
      const before = browserDisk(root, textFiles, directories, jars);
      to.push({ text: before.text, fileChange: { ...fileChange, before } });
    } else to.push({ text: new Map(textFiles) });
    const stack = direction === 'undo' ? history.undoStack : history.redoStack;
    (direction === 'undo' ? history.redoStack : history.undoStack).push(stack.pop()!);
    if (fileChange) {
      const before = to.at(-1)!.fileChange!.before;
      restoreDisk(root, textFiles, directories, jars, fileChange.before);
      const rename = fileChange.rename;
      return write(null, null, fileChange.paths, {
        replay: true,
        fileChange: { ...fileChange, before, rename: direction === 'undo' && rename ? [rename[1], rename[0]] : rename },
      });
    }
    textFiles.clear();
    previous.text.forEach((text, path) => textFiles.set(path, text));
    return write(null, { kind: 'json', origin: { kind: 'modInfo' } }, [...previous.text.keys()], { replay: true });
  }
  const graph = (
    kind: T.JointEditKind,
    id?: string,
    values: Record<string, T.JointValue> | null = null,
    replacePaths?: string[],
  ): T.JointEditSnapshot => {
    const targetId =
      id ??
      (kind === 'wing'
        ? tables.get('wings')!.rows.find((row) => isCsvBusinessRow(row, 'wings'))!.data.id!
        : sources()
            .flatMap((source) => [...source.entities.values()])
            .find((entity) => entity.kind === kind)!.id);
    return buildGameJoint(project, { sessionId: manifest.sessionId, modRoot: root, kind, id: String(targetId) }, values, replacePaths);
  };
  function queryJoint(input: T.JointEditQuery) {
    const { kind, id } = input.root;
    const table = kind === 'ship' ? 'ships' : kind === 'weapon' ? 'weapons' : kind === 'wing' ? 'wings' : null;
    const rowId =
      !id && input.rowKey && table ? tables.get(table)!.rows.find((row) => !row.isComment && row.rowKey === input.rowKey)?.data.id : null;
    return graph(kind, id || String(rowId ?? ''), input.values, input.replacePaths);
  }
  function saveJoint(payload: T.SaveJointEditPayload) {
    const changed = new Set<string>(),
      created = new Map<string, string>();
    for (const record of payload.snapshot.records) {
      const value = payload.values[record.key];
      if (!value || value.state !== 'present') continue;
      const columns = payload.csvColumns[record.key] ?? [];
      if (
        !payload.createOverrides.includes(record.key) &&
        !columns.length &&
        !payload.documents[record.key] &&
        stableDeepEqual(value, record.value)
      )
        continue;
      if (record.target.kind === 'spec') {
        const path = root + '/' + record.target.target.write.relPath;
        textFiles.set(path, JSON.stringify(value.value, null, 2) + '\n');
        changed.add(path);
      } else if (record.target.kind === 'csv') {
        const table = record.target.table,
          path = root + '/' + gameTablePaths[table],
          target = record.target;
        const parsed = textFiles.has(path)
          ? readGameCsv(textFiles.get(path)!)
          : createGameCsv(
              sources()
                .find((source) => source.tables.get(table)!.header.length)!
                .tables.get(table)!.header,
            );
        const current = parsed.rows.find(
          (row) => !row.isComment && Object.entries(target.identity).every(([key, value]) => row.data[key] === value),
        );
        const source = current?.data ?? Object.fromEntries(Object.entries(jointObject(record.value)).map(([key, v]) => [key, cell(v)]));
        const data = jointObject(value);
        for (const column of columns) source[column] = cell(data[column]);
        for (const column of Object.keys(source)) if (!parsed.header.includes(column)) parsed.header.push(column);
        if (!current) {
          parsed.rows.push({ data: source, isComment: false });
          created.set(record.key, target.rowKey);
        }
        textFiles.set(path, parsed.render());
        changed.add(path);
      }
    }
    if (payload.jsonWrite.replacePaths?.length) {
      const path = root + '/mod_info.json';
      const info = JSON.parse(textFiles.get(path)!) as T.RowData;
      info.replace = [...new Set([...(Array.isArray(info.replace) ? info.replace : []), ...payload.jsonWrite.replacePaths])];
      textFiles.set(path, JSON.stringify(info, null, 2) + '\n');
      changed.add(path);
    }
    const result = write(null, { kind: 'joint', root: payload.snapshot.root }, [...changed]);
    const snapshot = graph(payload.snapshot.root.kind, payload.snapshot.root.id);
    for (const { key, target } of snapshot.records) {
      const previousKey = created.get(key);
      if (previousKey && target.kind === 'csv')
        result.keyMap.push({
          previousKey,
          nextKey: target.rowKey,
          rowIndex: tables.get(target.table)!.rows.findIndex((row) => row.rowKey === target.rowKey),
        });
    }
    return {
      ...result,
      content: {
        target: { kind: 'joint' as const, root: payload.snapshot.root },
        value: snapshot,
      },
    };
  }
  function document(command: string, input: T.IndexedConfigSave & T.IndexedConfigDelete & T.JsonFileSave & T.JsonFileDelete) {
    const indexed = command.includes('indexed_config');
    const kind = indexed ? input.kind : command.includes('variant') ? 'variant' : 'skin';
    const deleting = command.startsWith('delete'),
      previous = input.previousId ?? input.entityId ?? input.id ?? input.nextId;
    const id = deleting ? previous : input.nextId;
    const existing = entities.get(entityKey(kind, previous));
    const next = entityTargetFixture(kind, id, 'existing', root);
    const before = existing?.target.write.path;
    const data = deleting
      ? (existing!.data as T.RowData)
      : indexed
        ? kind === 'faction'
          ? (projectJsonValue(input.document.content) as T.RowData)
          : { descriptor: projectJsonValue(input.document.content), text: input.kind === 'mission' ? input.text : '', list: input.indexRow }
        : (projectJsonValue(input.document.content) as T.RowData);
    const touched: string[] = [];
    if (kind === 'mission') {
      const prefix = `${root}/data/missions/`;
      if (previous && previous !== id)
        for (const [path, text] of [...textFiles])
          if (path.startsWith(prefix + previous + '/')) {
            textFiles.delete(path);
            textFiles.set(prefix + id + path.slice((prefix + previous).length), text);
            touched.push(path);
          }
      for (const [name, content] of [
        ['descriptor.json', JSON.stringify(data.descriptor, null, 2)],
        ['mission_text.txt', String(data.text ?? '')],
      ] as const) {
        const path = prefix + id + '/' + name;
        if (deleting) textFiles.delete(path);
        else textFiles.set(path, content);
        touched.push(path);
      }
    } else {
      const path = input.relPath && previous === id ? root + '/' + input.relPath : previous === id && before ? before : next.write.path;
      if (before && (deleting || before !== path)) {
        textFiles.delete(before);
        touched.push(before);
      }
      if (!deleting) textFiles.set(path, JSON.stringify(data, null, 2) + '\n');
      touched.push(path);
      next.write.path = path;
      next.write.relPath = path.slice(root.length + 1);
    }
    let nexerelin: T.JsonFileContent | undefined;
    if (input.kind === 'faction') {
      const source = root + '/' + nexerelinFactionPath(previous);
      const destination = root + '/' + nexerelinFactionPath(id);
      const edit = input.nexerelin;
      const remove = (deleting && input.deleteTarget) || edit?.document === null;
      const prior = textFiles.get(source);
      if (edit || (prior !== undefined && (previous !== id || remove))) {
        const index = root + '/data/config/exerelinFactionConfig/mod_factions.csv';
        const csv = readGameCsv(textFiles.get(index) ?? 'faction\n');
        const row = csv.rows.find((row) => !row.isComment && row.data.faction === previous);
        if (remove || previous !== id) {
          textFiles.delete(source);
          touched.push(source);
        }
        if (remove) csv.rows = csv.rows.filter((entry) => entry !== row);
        else {
          const value = edit?.document ? projectJsonValue(edit.document.content) : (JSON.parse(prior!) as T.JsonValue);
          nexerelin = jsonFileFixture(value);
          textFiles.set(destination, nexerelin.source);
          touched.push(destination);
          if (row) row.data.faction = id;
          else csv.rows.push({ data: { faction: id }, isComment: false });
        }
        const text = csv.render();
        if (text !== textFiles.get(index)) {
          textFiles.set(index, text);
          touched.push(index);
        }
      }
    }
    const indexPath = root + (kind === 'faction' ? '/data/world/factions/factions.csv' : '/data/missions/mission_list.csv');
    const index = indexed ? readGameCsv(textFiles.get(indexPath) ?? (kind === 'faction' ? 'faction\n' : 'mission\n')) : null;
    if (index) {
      const row =
        existing &&
        index.rows.find(
          ({ data, isComment }) =>
            !isComment && (kind === 'faction' ? data.faction === existing.target.write.relPath : data.mission === previous),
        );
      if (deleting) index.rows = index.rows.filter((entry) => entry !== row);
      else {
        const values =
          kind === 'faction'
            ? { faction: next.write.relPath }
            : Object.fromEntries(Object.entries(input.indexRow).map(([key, value]) => [key, cell(value)]));
        if (row) Object.assign(row.data, values);
        else index.rows.push({ data: values, isComment: false });
      }
      textFiles.set(indexPath, index.render());
      touched.push(indexPath);
    }
    const origin: T.JsonDocumentOrigin = { kind: 'entity', target: { kind, id, relPath: next.write.relPath } };
    const value = indexed
      ? {
          entityId: id,
          indexPath,
          indexHeader: index!.header,
          nexerelin,
          indexRows: index!.rows,
          entityData: deleting ? null : kind === 'faction' ? { file: data } : data,
          document: deleting
            ? null
            : jsonFileFixture(
                kind === 'mission' ? data.descriptor! : data,
                textFiles.get(next.write.path + (kind === 'mission' ? '/descriptor.json' : ''))!,
              ),
        }
      : deleting
        ? null
        : {
            id,
            data,
            document: jsonFileFixture(data, textFiles.get(next.write.path)!),
            path: next.write.path,
            relPath: next.write.relPath,
          };
    const result = write(value, { kind: 'json', origin }, touched);
    if (!deleting && (!indexed || (existing && previous !== id)))
      result.identityChanges.push({
        before: existing?.target ?? entityTargetFixture(kind, id, 'create', root),
        after: entities.get(entityKey(kind, id))!.target,
      });
    return result;
  }
  reindex();
  const project = {
    model,
    manifest,
    tables,
    nextCsvRowKey,
    entities,
    textFiles,
    directories,
    jars,
    versions,
    history,
    snapshots,
    redos,
    write,
    saveEntity,
    undo,
    entityKey,
    version,
    resources,
    graph,
    queryJoint,
    saveJoint,
    document,
    sources: () => sources(),
    refreshLayers,
    readComposition,
    setSources(value: () => GameSource[], layers?: () => GameSource[]) {
      sources = value;
      layerSources =
        layers ??
        (() => {
          const others = value().filter((entry) => entry !== project);
          return [
            ...others.filter((entry) => entry.manifest.modRoot === coreRoot),
            ...others.filter((entry) => entry.manifest.modRoot !== coreRoot),
          ];
        });
      refreshLayers();
      linkVariantSprites();
    },
  };
  sources = () => [project];
  linkVariantSprites();
  model.graph = graph;
  model.project = (target, values = null) => graph(target.kind, target.id, values);
  model.saveJoint = saveJoint;
  model.catalog = (kind) => gameCatalog(project, kind);
  installModelQueries(model, (command, payload) => {
    if (gameCommands.has(command)) return gameQuery(project, command, payload);
    if (command === 'query_joint_edit') {
      const input = payload as unknown as T.JointEditQuery;
      return input.catalog
        ? ({
            root: input.root,
            ...gameCatalogSources(project),
            referenceSettings: { values: {}, versions: [], resources: {} },
            catalog: catalogResult(input.catalog, model.catalog(input.catalog), input.catalogSource),
          } satisfies T.JointVariantCatalogResult)
        : queryJoint(input);
    }
    return undefined;
  });
  model.resourceDataUrl = (path) => {
    return (
      sources()
        .map((source) => gameImages.get(source.manifest.modRoot + '/' + path))
        .find(Boolean) ?? ''
    );
  };
  return project;
}
export type WorkspaceProject = ReturnType<typeof createWorkspaceProject>;
