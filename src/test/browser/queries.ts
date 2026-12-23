import type * as T from '@/shared/types';
import type { WorkspaceProject, GameSource } from './project';
import { coreRoot, gameImages, gameTablePaths } from './sample-data';
import { renderGameCsv, readGameCsv } from './format';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { csvIdentityColumn } from '@/shared/lib/starsector';
import { CONFIG_FIELD_SOURCES, isConfigFieldSource, parseCsvFieldSource } from '@/domain/schema/schema-source-definitions';
import { createShipSpec, createSystemSpec, createSkillSpec } from '@/domain/entity-write/spec-construction';
import { createWeaponSpec } from '@/domain/entity-write/spec-construction';
import { miscConfigDefinition } from '@/domain/misc-config';
import { entityTargetFixture } from '../fixtures/entity-target';
import { jointObject, jointWingVariant } from '@/domain/joint-edit';
import { composeJson } from '@/domain/json-composition';
import { isRowData } from '@/shared/lib/row-data';
import { normalizeFsPath } from '@/shared/lib/paths';
import { rendersLoadedMissiles } from '@/shared/lib/starsector/weapon-render-order';
import { WEAPON_SPRITE_FIELDS } from '@/shared/lib/starsector/weapon-sprite-fields';
import { jsonFileFixture } from '../fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
const iconFields: Partial<Record<T.CsvTableKey, string>> = {
  hullmods: 'sprite',
  shipSystems: 'icon',
  industries: 'image',
  skills: 'icon',
  abilities: 'icon',
  commodities: 'icon',
  specialItems: 'icon',
  submarkets: 'icon',
  marketConditions: 'icon',
};
export const gameCommands = new Set([
  'read_json_document',
  'query_csv_table_index',
  'query_csv_validation',
  'query_csv_table_rows',
  'create_csv_table',
  'save_csv_patch',
  'prepare_csv_associated_specs',
  'query_hull_references',
  'query_resource_data_urls',
  'query_csv_row_preview',
  'query_csv_row_resources',
  'query_csv_source_options',
  'query_image_source_options',
  'query_engine_render_assets',
  'save_misc_config',
  'delete_misc_config',
]);

export function presentEntity(receiver: WorkspaceProject, entity: T.EntityData): T.EntityData {
  if (!entity.composition || !isRowData(entity.data)) return entity;
  const composition = entity.composition,
    data = entity.data;
  const local =
    entity.kind === 'mission' && isRowData(data.descriptor)
      ? data.descriptor
      : (entity.kind === 'weapon' || entity.kind === 'skill') && isRowData(data.spec)
        ? data.spec
        : data;
  const effective = composeJson(local, composition);
  const resourceData: T.RowData =
    entity.kind === 'mission' ? { icon: 'data/missions/' + entity.id + '/' + String(effective.icon ?? '') } : effective;
  const references = receiver.resources(entity.kind, entity.id, resourceData);
  for (const [key, resource] of Object.entries(references)) {
    const field =
      key === 'fringeTexture' || key === 'coreTexture' || key.startsWith('textureType[')
        ? 'textureType'
        : key === 'sprite' && ['ship', 'skin'].includes(entity.kind)
          ? 'spriteName'
          : key;
    if (Object.hasOwn(local, field)) continue;
    const layer = composition.layers.findLast((entry) => Object.hasOwn(entry.data, field));
    if (!layer) {
      delete references[key];
      continue;
    }
    const source = receiver.sources().find((entry) => normalizeFsPath(entry.manifest.modRoot) === normalizeFsPath(layer.source.root));
    const inherited = source?.entities.get(source.entityKey(entity.kind, entity.id))?.resourceRefs[key];
    references[key] = {
      ...(inherited ?? resource),
      source: layer.source.source,
      ...(layer.source.reference ? { reference: layer.source.reference } : {}),
    };
  }
  return { ...entity, resourceRefs: references };
}
export function findEntity(receiver: WorkspaceProject, kind: T.EntityKind, id: string) {
  for (const source of receiver.sources()) {
    const entity = source.entities.get(source.entityKey(kind, id));
    if (!entity) continue;
    const result = structuredClone(entity);
    if (source !== receiver) {
      result.target = entityTargetFixture(kind, id, 'create', receiver.manifest.modRoot);
      result.target.source = {
        ...entity.target.write,
        source: source.manifest.modRoot === coreRoot ? 'core' : 'reference',
        ...(source.manifest.modRoot === coreRoot
          ? {}
          : { reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } }),
      };
      result.resourceRefs = Object.fromEntries(
        Object.entries(result.resourceRefs).map(([key, resource]) => [
          key,
          resource.source === 'core'
            ? resource
            : { ...resource, source: 'reference', reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } },
        ]),
      );
    }
    return presentEntity(receiver, result);
  }
  return null;
}

export function gameCatalogSources(project: WorkspaceProject): Pick<T.JointVariantCatalogRead, 'coreRoot' | 'referenceMods'> {
  return {
    coreRoot,
    referenceMods: project
      .sources()
      .filter((source) => source !== project && source.manifest.modRoot !== coreRoot)
      .map(({ manifest }) => ({
        modRoot: manifest.modRoot,
        name: typeof manifest.modInfo?.name === 'string' ? manifest.modInfo.name : null,
      })),
  };
}

export function catalogResult(
  kind: T.JointVariantCatalogKind,
  candidates: T.JointVariantEntry[],
  scope?: T.ResourceSource,
): T.JointVariantCatalogResult['catalog'] {
  const previews = new Map<string, T.JointVariantPreview>();
  const entries = candidates
    .filter((entry) => !scope || (scope === 'mod' ? entry.source.source !== 'core' : entry.source.source === scope))
    .map(({ preview, ...entry }) => {
      if (kind === 'wings' && preview) previews.set(jointWingVariant(entry.data)!, preview);
      return entry;
    });
  return { kind, entries, wingPreviews: Object.fromEntries(previews) };
}

export function gameCatalog(project: WorkspaceProject, kind: T.JointVariantCatalogKind): T.JointVariantEntry[] {
  const used = new Set<string>();
  const fighters = new Map<string, Pick<T.JointVariantEntry, 'label' | 'preview' | 'specVersion' | 'specSource'>>();
  const sources = project.sources();
  const projectiles = new Map<string, T.JointPreviewSpec | null>();
  const weaponRoles = new Map<string, string>();
  if (kind === 'weapons')
    for (const source of sources)
      for (const { data, isComment } of source.tables.get('descriptions')!.rows) {
        const id = String(data.id);
        if (!isComment && data.type === 'WEAPON' && !weaponRoles.has(id)) weaponRoles.set(id, String(data.text2 ?? ''));
      }
  function catalogSpec(kind: 'weapon' | 'projectile', id: string) {
    const entity = findEntity(project, kind, id);
    if (!entity) return null;
    const source = entity.target.source;
    const record = entity.data as T.RowData;
    const data = composeJson(kind === 'weapon' ? (record.spec as T.RowData) : record, entity.composition ?? undefined);
    return { kind, id, source, sourceVersion: entity.baseVersions[0]!, data, resourceRefs: entity.resourceRefs };
  }
  function fighter(id: string) {
    if (fighters.has(id)) return fighters.get(id)!;
    if (!sources.some((source) => source.entities.has(source.entityKey('variant', id)))) return null;
    const { records, hull, bindings } = project.graph('variant', id);
    const variant = records.find((record) => record.key === bindings.variant)!;
    const specs = records.flatMap((record) =>
      record.target.kind === 'spec' && record.value.state === 'present' && record.target.target.kind !== 'variant'
        ? [
            {
              kind: record.target.target.kind,
              id: record.target.target.id,
              data: record.value.value,
              source: record.source,
              sourceVersion: record.sourceVersion,
              resourceRefs: record.resourceRefs,
            },
          ]
        : [],
    );
    const ship = jointObject(records.find((record) => record.key === hull!.displayBindings.csv)?.value);
    const skin = hull!.skinKeys.length ? jointObject(records.find((record) => record.key === hull!.skinKeys[0])?.value) : null;
    const name = skin?.hullName || ship.name || hull!.spec.hullName || hull!.spec.hullId;
    const label = [name, jointObject(variant.value).displayName].filter(Boolean).join(' ');
    const result = {
      label,
      preview: { hull: hull!, spec: hull!.spec, specs },
      specVersion: variant.sourceVersion,
      specSource: variant.source,
    };
    fighters.set(id, result);
    return result;
  }
  return sources.flatMap((source) => {
    const origin =
      source.manifest.modRoot === coreRoot ? ('core' as const) : source === project ? ('mod' as const) : ('reference' as const);
    const reference = { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot };
    const rows =
      kind === 'variants'
        ? [...source.entities.values()]
            .filter((entity) => entity.kind === 'variant')
            .map((entity) => ({ id: entity.id, data: entity.data as T.RowData }))
        : source.tables.get(kind)!.rows.map((row) => ({ id: String(row.data.id), data: row.data }));
    return rows
      .filter(({ id }) => {
        if (used.has(id)) return false;
        used.add(id);
        return true;
      })
      .map(({ id, data }) => {
        const weapon = kind === 'weapons' ? catalogSpec('weapon', id) : null;
        const spec = weapon?.data ?? null;
        const path =
          kind === 'variants' ? source.entities.get(source.entityKey('variant', id))!.target.write.relPath : gameTablePaths[kind];
        const location = {
          source: origin,
          root: source.manifest.modRoot,
          path: source.manifest.modRoot + '/' + path,
          relPath: path,
          ...(origin === 'reference' ? { reference } : {}),
        };
        const wing = kind === 'wings' ? fighter(String(data.variant)) : null;
        const moduleHull = kind === 'variants' ? project.graph('variant', id).hull : null;
        const resourceRefs = weapon?.resourceRefs ?? source.resources(kind === 'hullmods' ? 'hullmods' : 'ship', id, data);
        let projectile: T.JointPreviewSpec | null = null;
        if (spec) {
          const icon = WEAPON_SPRITE_FIELDS.find((field) => resourceRefs[field]);
          if (icon) resourceRefs.icon = { ...resourceRefs[icon]!, key: 'sprite' };
          const projectileId = spec.projectileSpecId;
          if (rendersLoadedMissiles(spec, false) && typeof projectileId === 'string') {
            if (!projectiles.has(projectileId)) projectiles.set(projectileId, catalogSpec('projectile', projectileId));
            projectile = projectiles.get(projectileId)!;
          }
        } else if (origin === 'reference') {
          for (const resource of Object.values(resourceRefs))
            if (resource.source !== 'core') Object.assign(resource, { source: origin, reference });
        }
        return {
          id,
          label: wing?.label ?? String(data.name ?? data.displayName ?? id),
          data,
          spec,
          source: location,
          sourceVersion: source.version(location.path),
          specSource: wing?.specSource ?? weapon?.source ?? null,
          specVersion: wing?.specVersion ?? weapon?.sourceVersion ?? null,
          resourceRefs,
          primaryRole: kind === 'weapons' ? String(data.primaryRoleStr ?? '') || weaponRoles.get(id) || null : null,
          moduleHull: moduleHull ? { id: String(data.hullId), name: String(moduleHull.spec.hullName), hints: moduleHull.hints } : null,
          preview: wing?.preview ?? null,
          projectile,
        };
      });
  });
}

export function gameQuery(project: WorkspaceProject, command: string, payload: Record<string, unknown>): unknown {
  if (command === 'read_json_document') {
    const path = project.manifest.modRoot + '/' + String(payload.relPath),
      text = project.textFiles.get(path);
    return text === undefined
      ? null
      : ({
          document: jsonFileFixture(JSON.parse(text) as T.JsonValue),
          baseVersions: [project.version(path)],
        } satisfies T.JsonDocumentFile);
  }
  if (command === 'delete_misc_config' && payload.kind === 'corvusSpawnpoints') {
    const path = project.manifest.modRoot + '/' + gameTablePaths.corvusSpawnpoints;
    project.textFiles.delete(path);
    return project.write(null, { kind: 'csv', table: 'corvusSpawnpoints' }, [path]);
  }
  if (command === 'save_misc_config' || command === 'delete_misc_config') {
    const file = project.model.miscFiles.find((file) => file.kind === payload.kind);
    const path = file?.path ?? project.manifest.modRoot + '/' + miscConfigDefinition(String(payload.kind)).path;
    const data = command === 'save_misc_config' ? projectJsonValue((payload.document as T.JsonFileWrite).content) : null;
    if (command === 'delete_misc_config') project.textFiles.delete(path);
    else project.textFiles.set(path, JSON.stringify(data, null, 2) + '\n');
    return project.write(
      data === null ? null : jsonFileFixture(data),
      { kind: 'json', origin: { kind: 'miscConfig', file: payload.kind as T.MiscConfigKind } },
      [path],
    );
  }
  const sources = project.sources();
  if (command === 'query_csv_validation') {
    const request = payload as unknown as T.CsvValidationRequest;
    const context: T.CsvValidationContext = { complete: true, entities: {}, sources: {}, files: {}, classes: {} };
    const pending = [...request.entities];
    const seen = new Set<string>();
    while (pending.length) {
      const { kind, id } = pending.shift()!,
        key = `${kind}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const record = sources.flatMap((source) => [...source.entities.values()]).find((entry) => entry.kind === kind && entry.id === id);
      if (!record) continue;
      const data = record.data as T.RowData,
        local = kind === 'weapon' || kind === 'skill' ? (data.spec as T.RowData) : data;
      context.entities[key] = composeJson(local, record.composition ?? undefined);
      if (kind === 'weapon' && local.projectileSpecId) pending.push({ kind: 'projectile', id: String(local.projectileSpecId) });
      if (kind === 'variant' && local.hullId)
        pending.push({ kind: 'ship', id: String(local.hullId) }, { kind: 'skin', id: String(local.hullId) });
      if (kind === 'skin' && local.baseHullId) pending.push({ kind: 'ship', id: String(local.baseHullId) });
    }
    for (const source of request.sources)
      context.sources[source] = (gameQuery(project, 'query_csv_source_options', { source }) as T.SourceOptionGroup[]).flatMap((group) =>
        group.options.map((option) => option.value),
      );
    for (const source of ['csv:industries.id', 'csv:commodities.id'])
      if (request.sources.includes(source)) {
        const table = source === 'csv:industries.id' ? 'industries' : 'commodities';
        context.sources[`external:${source}`] = sources
          .filter((source) => source !== project)
          .flatMap((source) =>
            source.tables
              .get(table)!
              .rows.filter((row) => !row.isComment)
              .map((row) => String(row.data.id ?? '')),
          );
      }
    for (const path of request.files) context.files[path] = sources.some((source) => gameImages.has(source.manifest.modRoot + '/' + path));
    if (request.entities.some((entity) => entity.kind === 'skill'))
      for (const source of sources) {
        const text = source.textFiles.get(source.manifest.modRoot + '/data/characters/skills/aptitude_data.csv');
        if (text) for (const row of readGameCsv(text).rows) context.sources[`aptitudeEffect:${row.id}`] ??= [row.effect_skill_id!];
      }
    for (const name of request.classes)
      context.classes[name] =
        name.startsWith('com.fs.starfarer.') ||
        sources.some((source) => source.textFiles.has(source.manifest.modRoot + '/' + name.replaceAll('.', '/') + '.java'));
    return context;
  }
  const groups = sources.map((source) => ({
    source,
    origin: source.manifest.modRoot === coreRoot ? ('core' as const) : source === project ? ('mod' as const) : ('reference' as const),
    reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot },
  }));
  if (command === 'query_csv_table_index' || command === 'query_csv_table_rows') {
    const input = payload as unknown as T.CsvTableIndexPayload & T.CsvTableRowsPayload;
    const search = input.search?.trim().toLowerCase();
    const owner = input.source
      ? groups.find(
          (group) =>
            group.origin === input.source!.source &&
            (group.origin !== 'reference' || group.reference.sessionId === input.source!.reference?.sessionId),
        )!.source
      : project;
    const table = owner.tables.get(input.table)!,
      path = owner.manifest.modRoot + '/' + gameTablePaths[input.table];
    const rows =
      command === 'query_csv_table_rows'
        ? input.rowKeys.map((key) => table.rows.find((row) => row.rowKey === key)!)
        : table.rows.filter(
            (row) =>
              !search ||
              (input.searchField === 'id'
                ? [row.data[csvIdentityColumn(input.table)]]
                : input.searchField === 'id-name'
                  ? [row.data[csvIdentityColumn(input.table)], row.data.name]
                  : [row.data[input.searchField]]
              ).some((value) =>
                String(value ?? '')
                  .toLowerCase()
                  .includes(search),
              ),
          );
    return {
      table: input.table,
      header: table.header,
      totalRows: table.rows.length,
      validationRows:
        command === 'query_csv_table_index' && input.validationColumns.length
          ? table.rows.map((row) => ({
              rowKey: row.rowKey,
              isComment: row.isComment,
              data: Object.fromEntries(input.validationColumns.map((key) => [key, row.data[key] ?? ''])),
            }))
          : [],
      rowKeys: rows.map((row) => row.rowKey),
      rows: command === 'query_csv_table_rows' ? rows : rows.slice(0, input.initialCount),
      baseVersions: [owner.version(path)],
    };
  }
  if (command === 'prepare_csv_associated_specs') {
    const table = payload.table as T.CsvTableKey;
    return (payload.changes as T.AssociatedSpecChange[]).map((change): T.AssociatedSpecPreparation => {
      const kind = table === 'ships' ? 'ship' : table === 'weapons' ? 'weapon' : table === 'skills' ? 'skill' : 'system';
      const locate = (owner: GameSource, expected: string) => {
        const location = structuredClone(
          owner.entities.get(owner.entityKey(kind, expected))?.target.source ??
            entityTargetFixture(kind, expected, 'create', owner.manifest.modRoot).write,
        );
        for (const [path, text] of owner.textFiles)
          if (path.endsWith('.' + location.relPath.split('.').at(-1))) {
            try {
              if (JSON.parse(text)[kind === 'ship' ? 'hullId' : 'id'] === expected) {
                location.path = path;
                location.relPath = path.slice(location.root.length + 1);
                break;
              }
            } catch {
              continue;
            }
          }
        if (owner !== project) {
          location.source = owner.manifest.modRoot === coreRoot ? 'core' : 'reference';
          if (location.source === 'reference')
            location.reference = { sessionId: owner.manifest.sessionId, modRoot: owner.manifest.modRoot };
        }
        return location;
      };
      const id = change.action === 'rename' ? change.previousId : change.action === 'delete' ? change.id : change.create.id;
      const source = project
        .sources()
        .map((source) => source.entities.get(source.entityKey(kind, id)))
        .find(Boolean);
      const target = structuredClone(source?.target ?? entityTargetFixture(kind, id, 'create', project.manifest.modRoot));
      if (target.write.root !== project.manifest.modRoot) {
        target.state = 'create';
        target.write = entityTargetFixture(kind, id, 'create', project.manifest.modRoot).write;
      }
      const inspect = (location: T.EntityFileLocation, expected: string): T.AssociatedSpecFile => {
        const owner = project.sources().find((source) => source.manifest.modRoot === location.root)!;
        const text = owner.textFiles.get(location.path);
        let problem: string | null = null;
        try {
          const data = JSON.parse(text!);
          if ((data[kind === 'ship' ? 'hullId' : 'id'] ?? location.path.split('/').at(-1)!.split('.')[0]) !== expected)
            problem = '文件 ID 不匹配';
        } catch (error) {
          problem = text === undefined ? '文件不存在' : String(error);
        }
        return { location, version: { path: location.path, fingerprint: text ?? null }, problem };
      };
      const sourceOwner = project.sources().find((owner) => owner.textFiles.has(locate(owner, id).path)) ?? project;
      const original = change.action === 'rename' ? inspect(locate(sourceOwner, id), id) : null;
      const next = change.action === 'delete' ? change.id : change.create.id;
      const existing = project.entities.get(project.entityKey(kind, next));
      const destination = locate(project, next);
      if (!existing && !project.textFiles.has(destination.path) && original?.location.source === 'mod') {
        destination.relPath = original.location.relPath.replace(/[^/]+$/, next + '.' + original.location.relPath.split('.').at(-1));
        destination.path = destination.root + '/' + destination.relPath;
      }
      const file = inspect(destination, next);
      return {
        target,
        original,
        destination: file,
        baseVersions: [
          project.version(project.manifest.modRoot + '/' + gameTablePaths[table]),
          ...(original?.location.source === 'mod' ? [original.version] : []),
          file.version,
        ],
      };
    });
  }
  if (command === 'create_csv_table') {
    const table = payload.table as T.CsvTableKey,
      path = project.manifest.modRoot + '/' + gameTablePaths[table];
    if (project.textFiles.has(path)) throw new Error('配置文件已存在');
    project.textFiles.set(
      path,
      renderGameCsv(
        getCsvColumnSchemas(table).map((column) => column.key),
        [],
      ),
    );
    return project.write(null, { kind: 'csv', table }, [path]);
  }
  if (command === 'save_csv_patch') {
    const input = payload as unknown as T.CsvSave,
      table = project.tables.get(input.table)!;
    for (const { resolution } of input.associatedSpecs ?? [])
      for (const file of resolution
        ? [resolution.original, resolution.destination].filter((file): file is T.AssociatedSpecFile => Boolean(file))
        : []) {
        const owner = project.sources().find((source) => source.manifest.modRoot === file.location.root)!;
        if ((owner.textFiles.get(file.location.path) ?? null) !== file.version.fingerprint) throw new Error('关联文件已变化，请重新保存');
      }
    const descriptions = structuredClone(project.tables.get('descriptions')!);
    let renamedDescription = false;
    for (const { change, resolution } of input.associatedSpecs)
      if (change.action === 'rename' && resolution?.mode === 'overwrite' && ['ships', 'weapons'].includes(input.table)) {
        const original = resolution.original;
        const source =
          original?.version.fingerprint && !original.problem
            ? JSON.parse(
                project
                  .sources()
                  .find((owner) => owner.manifest.modRoot === original.location.root)!
                  .textFiles.get(original.location.path)!,
              )
            : {};
        if (input.table === 'ships' && 'descriptionId' in source) continue;
        const type = input.table === 'ships' ? 'SHIP' : 'WEAPON';
        const coreRows =
          project
            .sources()
            .find((owner) => owner.manifest.modRoot === coreRoot)
            ?.tables.get('descriptions')?.rows ?? [];
        let row = descriptions.rows.find((row) => row.data.id === change.previousId && row.data.type === type);
        if (!row) {
          const inherited = coreRows.find((row) => row.data.id === change.previousId && row.data.type === type);
          if (inherited) {
            row = structuredClone(inherited);
            descriptions.rows.push(row);
          }
        }
        if (!row) continue;
        if ([...descriptions.rows, ...coreRows].some((row) => row.data.id === change.create.id && row.data.type === type))
          throw new Error('描述 ID 已存在');
        row.data.id = change.create.id;
        renamedDescription = true;
      }
    for (const patch of input.patches) {
      const index = table.rows.findIndex((row) => row.rowKey === patch.rowKey);
      if (patch.action === 'delete') table.rows.splice(index, 1);
      else if (index >= 0) table.rows[index] = { rowKey: patch.rowKey, data: patch.row, isComment: patch.isComment };
      else table.rows.splice(patch.insertAt ?? table.rows.length, 0, { rowKey: patch.rowKey, data: patch.row, isComment: patch.isComment });
    }
    const rows = input.rowOrder ? input.rowOrder.map((key) => table.rows.find((row) => row.rowKey === key)!) : table.rows;
    const keyMap: T.CsvRowKeyMapping[] = [];
    rows.forEach((row, rowIndex) => {
      if (row.rowKey.startsWith(input.table + ':new:')) {
        const previousKey = row.rowKey;
        row.rowKey = project.nextCsvRowKey(input.table);
        keyMap.push({ previousKey, nextKey: row.rowKey, rowIndex });
      }
    });
    const path = project.manifest.modRoot + '/' + gameTablePaths[input.table];
    for (const { change, target, resolution } of input.associatedSpecs ?? []) {
      if (change.action === 'delete') project.textFiles.delete(target.write.path);
      if (change.action !== 'delete') {
        const plan = resolution!;
        const params = change.create;
        const original = plan.original?.version.fingerprint && !plan.original.problem ? plan.original : null;
        const data = original
          ? JSON.parse(
              project
                .sources()
                .find((source) => source.manifest.modRoot === original.location.root)!
                .textFiles.get(original.location.path)!,
            )
          : params.kind === 'ship'
            ? createShipSpec(params.id, params.hullName)
            : params.kind === 'weapon'
              ? createWeaponSpec(params.id, params.specClass)
              : params.kind === 'skill'
                ? createSkillSpec(params.id)
                : createSystemSpec(params.id);
        data[params.kind === 'ship' ? 'hullId' : 'id'] = params.id;
        if (plan.mode === 'overwrite') project.textFiles.set(plan.destination.location.path, JSON.stringify(data, null, 2) + '\n');
        if (plan.original?.location.source === 'mod' && plan.original.location.path !== plan.destination.location.path)
          project.textFiles.delete(plan.original.location.path);
      }
    }
    project.textFiles.set(
      path,
      renderGameCsv(
        table.header,
        rows.map((row) => Object.fromEntries(Object.entries(row.data).map(([key, value]) => [key, String(value ?? '')]))),
      ),
    );
    table.rows = rows;
    if (renamedDescription)
      project.textFiles.set(
        project.manifest.modRoot + '/' + gameTablePaths.descriptions,
        renderGameCsv(
          descriptions.header,
          descriptions.rows.map((row) => Object.fromEntries(Object.entries(row.data).map(([key, value]) => [key, String(value ?? '')]))),
        ),
      );
    const result = project.write<T.CsvTableRowsRead | null>(null, { kind: 'csv', table: input.table }, [
      path,
      ...(input.associatedSpecs ?? []).flatMap(({ target, resolution }) =>
        resolution
          ? [
              resolution.destination.location.path,
              ...(resolution.original?.location.source === 'mod' ? [resolution.original.location.path] : []),
            ]
          : [target.write.path],
      ),
    ]);
    result.keyMap = keyMap;
    result.content = {
      target: { kind: 'csv', table: input.table },
      value: { table: input.table, rows: structuredClone(project.tables.get(input.table)!.rows), baseVersions: result.baseVersions },
    };
    return result;
  }
  if (command === 'query_hull_references') {
    const result: T.HullReferencesResult = {
      groups: [],
      hullNames: {},
      sprites: {},
      builtInWeaponSlots: {},
      weaponSlots: {},
      moduleSlots: {},
    };
    for (const { source, origin, reference } of groups)
      for (const kind of ['ship', 'skin'] as const)
        result.groups.push({
          origin,
          kind,
          ...(origin === 'reference' ? { reference } : {}),
          options: [...source.entities.values()]
            .filter((entity) => entity.kind === kind)
            .map((entity) => ({
              label: String((entity.data as T.RowData).hullName ?? entity.id),
              value: entity.id,
              origin,
              kind,
              resourceRef: entity.resourceRefs.sprite ?? null,
            })),
        });
    for (const id of payload.referenceIds as string[]) {
      if (!sources.some((source) => source.entities.has(source.entityKey('ship', id)) || source.entities.has(source.entityKey('skin', id))))
        continue;
      const kind = sources.some((source) => source.entities.has(source.entityKey('skin', id))) ? 'skin' : 'ship';
      const hull = project.graph(kind, id).hull!;
      result.hullNames[id] = String(hull.spec.hullName ?? id);
      if (hull.sprite) result.sprites[id] = hull.sprite;
      const slots = (hull.slots as T.RowData[]).map((slot) => ({
        id: String(slot.id),
        size: String(slot.size),
        type: String(slot.type),
        mount: String(slot.mount),
        origin: hull.sprite?.source ?? 'mod',
      }));
      result.weaponSlots[id] = slots.filter((slot) => !['STATION_MODULE', 'DECORATIVE', 'SYSTEM'].includes(slot.type));
      result.moduleSlots[id] = slots.filter((slot) => slot.type === 'STATION_MODULE');
      result.builtInWeaponSlots[id] = result.weaponSlots[id]!.filter((slot) => Object.hasOwn(hull.builtInWeapons, slot.id));
    }
    return result;
  }
  if (command === 'query_resource_data_urls')
    return {
      entries: (payload.resources as T.ResourceRef[]).map((resource) => {
        const unavailable =
          resource.source === 'reference' &&
          !sources.some(
            (source) =>
              source !== project &&
              source.manifest.sessionId === resource.reference?.sessionId &&
              source.manifest.modRoot === resource.reference?.modRoot,
          );
        const root = resource.source === 'core' ? coreRoot : (resource.reference?.modRoot ?? project.manifest.modRoot),
          localUrl = gameImages.get(root + '/' + resource.relPath),
          fallbackUrl = resource.source === 'mod' ? gameImages.get(coreRoot + '/' + resource.relPath) : null;
        return {
          ...resource,
          ...(unavailable ? { error: { code: 'reference.unavailable', message: '引用来源已不可用', location: null } } : {}),
          dataUrl: unavailable ? null : (localUrl ?? fallbackUrl ?? null),
        };
      }),
    };
  if (command === 'query_engine_render_assets') {
    const styles = Object.assign(
      {},
      ...[...sources]
        .reverse()
        .map((source) => JSON.parse(source.textFiles.get(source.manifest.modRoot + '/data/config/engine_styles.json') ?? '{}')),
    );
    const resources: Record<string, T.ResourceRef> = {};
    for (const style of Object.values(styles) as T.RowData[])
      for (const field of ['glowSprite', 'glowOutline'])
        if (typeof style[field] === 'string') {
          const relPath = style[field] as string;
          resources[relPath] = {
            ...project.resources('ship', 'engines', { [field]: relPath })[field]!,
            relPath,
            ownerKind: 'ship',
            ownerId: 'engines',
            key: field,
          };
        }
    for (const relPath of ['graphics/fx/engineglow32.png', 'graphics/fx/engineflame32.png', 'graphics/fx/hit_glow.png'])
      resources[relPath] = { source: 'core', relPath, ownerKind: 'ship', ownerId: 'engines', key: relPath };
    return { styles, resources, versions: [] };
  }
  if (command === 'query_csv_row_resources') {
    const table = payload.table as T.CsvTableKey,
      field = iconFields[table];
    return Object.fromEntries(
      (payload.rowKeys as string[]).map((key) => {
        const row =
          (payload.drafts as T.CsvRowRecord[]).find((row) => row.rowKey === key) ??
          project.tables.get(table)!.rows.find((row) => row.rowKey === key)!;
        const id = String(row.data.id ?? '');
        const data = { ...row.data, [field!]: row.data[field!] || (table === 'hullmods' ? 'graphics/hullmods/generic_mod.png' : '') };
        const resource = project.resources(table as T.ResourceOwnerKind, id, data)[table === 'hullmods' ? 'icon' : field!];
        return [key, row.isComment || !id || !resource ? null : { ...resource, source: 'mod', key: 'icon' }];
      }),
    );
  }
  if (command === 'query_csv_row_preview') {
    const row = project.tables.get(payload.table as T.CsvTableKey)!.rows.find((row) => row.rowKey === payload.rowKey);
    if (!row || row.isComment) return { resourceRef: null };
    const id = String(row.data.id);
    if (payload.table === 'wings') return { resourceRef: project.graph('wing', id).hull!.sprite };
    if (payload.table === 'simOpponents') return { resourceRef: project.graph('variant', String(row.data['variant id'])).hull!.sprite };
    const table = payload.table as T.ResourceOwnerKind,
      field = iconFields[table as T.CsvTableKey];
    if (field) {
      const resource = project.resources(table, id, row.data)[table === 'hullmods' ? 'icon' : field];
      return { resourceRef: resource ? { ...resource, key: 'icon' } : null };
    }
    const entity = sources.flatMap((source) => [...source.entities.values()]).find((entity) => entity.id === id);
    return {
      resourceRef:
        entity?.resourceRefs.sprite ?? entity?.resourceRefs.turretSprite ?? project.resources('hullmods', id, row.data).icon ?? null,
    };
  }
  if (command === 'query_image_source_options')
    return groups.map(({ source, origin, reference }) => ({
      origin,
      ...(origin === 'reference' ? { reference } : {}),
      options: [...gameImages.keys()]
        .filter((path) => path.startsWith(source.manifest.modRoot + '/'))
        .map((path) => path.slice(source.manifest.modRoot.length + 1))
        .filter((path) => (payload.directories as string[]).some((directory) => path.startsWith(directory + '/')))
        .map((value) => ({ label: value.split('/').at(-1), value, origin, description: null, resourceRef: null })),
    }));
  if (command === 'query_csv_source_options') {
    const query = String(payload.source),
      parsed = parseCsvFieldSource(query);
    return groups.map(({ source, origin, reference }) => {
      const data = isConfigFieldSource(query)
        ? (JSON.parse(source.textFiles.get(source.manifest.modRoot + '/' + CONFIG_FIELD_SOURCES[query]) ?? '{}') as T.RowData)
        : {};
      const entityKind =
        query === 'csv:projectiles.id'
          ? 'projectile'
          : query === 'csv:variants.variantId'
            ? 'variant'
            : query === 'hull:ids'
              ? 'ship'
              : null;
      const entries = entityKind
        ? [...source.entities.values()].filter(({ kind }) => kind === entityKind).map(({ id }) => ({ value: id, label: id }))
        : parsed
          ? source.tables
              .get(parsed.table)!
              .rows.filter(({ data }) => data[parsed.column] !== undefined && data[parsed.column] !== '')
              .map(({ data }) => ({
                value: String(data[parsed.column]),
                label: String(
                  parsed.column === 'id' || parsed.column === 'variant id' ? (data.name ?? data[parsed.column]) : data[parsed.column],
                ),
              }))
          : Object.keys(query === 'config:designTypes' ? ((data.designTypeColors as T.RowData) ?? {}) : data).map((value) => ({
              value,
              label: value,
            }));
      return {
        origin,
        ...(origin === 'reference' ? { reference } : {}),
        options: [...new Map(entries.filter(({ value }) => value !== 'music').map((entry) => [entry.value, entry])).values()].map(
          (entry) => {
            const table = parsed?.table,
              row = table && source.tables.get(table)!.rows.find(({ data }) => data.id === entry.value);
            const field = table && iconFields[table];
            let resource =
              row && field
                ? source.resources(table as T.ResourceOwnerKind, entry.value, row.data)[field === 'sprite' ? 'icon' : field]
                : null;
            if (resource && resource.source !== 'core')
              resource = { ...resource, source: origin, ...(origin === 'reference' ? { reference } : {}) };
            return { ...entry, origin, description: null, resourceRef: resource ?? null };
          },
        ),
      };
    });
  }
  throw Error('Unsupported game dataset query: ' + command);
}
