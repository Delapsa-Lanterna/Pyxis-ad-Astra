import type * as T from '@/shared/types';
import type { WorkspaceProject } from './project';
import { browserVariantWeapons } from './model';
import { gameTablePaths } from './sample-data';
import { entityTargetFixture } from '../fixtures/entity-target';
import { jointRecordData } from '@/domain/joint-edit';
import { variantModuleSlots } from '@/shared/lib/starsector/variant-modules';
import skinFields from '../../../schemas/skin-hull-fields.json';

export function buildGameJoint(
  project: WorkspaceProject,
  root: T.JointEditRoot,
  values: Record<string, T.JointValue> | null,
  replacePaths: readonly string[] = [],
): T.JointEditSnapshot {
  const records = new Map<string, T.JointEditRecord>();
  const variants: Record<string, T.JointHull> = {};
  const binding: Record<string, string> = {};
  const sources = project.sources();
  const data = (key: string) => {
    const record = records.get(key)!;
    return jointRecordData(record, record.value);
  };
  function csv(table: T.CsvTableKey, id: string, type?: string) {
    const matches = (row: T.CsvRow) => !row.isComment && row.data.id === id && (!type || row.data.type === type);
    const source = sources.find((source) => source.tables.get(table)!.rows.some(matches)) ?? project;
    const row = source.tables.get(table)!.rows.find(matches);
    const path = source.manifest.modRoot + '/' + gameTablePaths[table];
    const key = table + ':' + id + ':' + (type ?? '');
    if (!records.has(key)) {
      const location = {
        source:
          source === project
            ? ('mod' as const)
            : source.manifest.modRoot.endsWith('/starsector-core')
              ? ('core' as const)
              : ('reference' as const),
        root: source.manifest.modRoot,
        path,
        relPath: gameTablePaths[table],
        ...(source === project ? {} : { reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } }),
      };
      const value: T.JointValue = values?.[key] ?? { state: 'present', value: { id, ...(type ? { type } : {}), ...(row?.data ?? {}) } };
      const write = {
        source: 'mod' as const,
        root: project.manifest.modRoot,
        relPath: gameTablePaths[table],
        path: project.manifest.modRoot + '/' + gameTablePaths[table],
      };
      records.set(key, {
        key,
        document: null,
        target: {
          kind: 'csv',
          table,
          rowKey: source === project && row ? row.rowKey : table + ':new:joint-' + records.size,
          identity: { id, ...(type ? { type } : {}) },
          write,
        },
        source: row ? location : null,
        sourceVersion: source.version(path),
        baseVersions: [project.version(write.path)],
        value,
        resourceRefs: Object.fromEntries(
          Object.entries(
            source.resources(
              table === 'ships' ||
                table === 'wings' ||
                table === 'descriptions' ||
                table === 'corvusSpawnpoints' ||
                table === 'simOpponents'
                ? 'ship'
                : table === 'weapons'
                  ? 'weapon'
                  : table,
              id,
              row?.data ?? {},
            ),
          ).map(([key, resource]) => [
            key,
            resource.source === 'core' || location.source !== 'reference'
              ? resource
              : {
                  ...resource,
                  source: 'reference',
                  reference: location.reference,
                },
          ]),
        ),
        referencedBy: [],
      });
    }
    return key;
  }
  function spec(kind: T.EntityKind, id: string) {
    const key = kind + ':' + id;
    if (records.has(key)) return key;
    const source = sources.find((source) => source.entities.has(source.entityKey(kind, id)));
    if (!source) throw Error(`Missing ${kind} source ${id}`);
    const entity = source.entities.get(source.entityKey(kind, id))!;
    const target = entityTargetFixture(kind, id, source === project ? 'existing' : 'create', project.manifest.modRoot);
    target.write.relPath = entity.target.write.relPath;
    target.write.path = project.manifest.modRoot + '/' + target.write.relPath;
    target.source = {
      ...entity.target.source!,
      source: source === project ? 'mod' : source.manifest.modRoot.endsWith('/starsector-core') ? 'core' : 'reference',
      ...(source === project ? {} : { reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } }),
    };
    const value = values?.[key] ?? {
      state: 'present' as const,
      value: structuredClone(kind === 'weapon' ? (entity.data as T.RowData).spec! : entity.data),
    };
    const resources = Object.fromEntries(
      Object.entries(entity.resourceRefs).map(([key, resource]) => [
        key,
        {
          ...resource,
          source: resource.source === 'core' ? 'core' : target.source!.source,
          ...(source === project || resource.source === 'core'
            ? {}
            : { reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } }),
        },
      ]),
    );
    records.set(key, {
      key,
      document: entity.document,
      composition:
        source === project && entity.composition
          ? { ...entity.composition, replace: entity.composition.replace || replacePaths.includes(target.write.relPath) }
          : undefined,
      target: { kind: 'spec', target },
      source: target.source,
      sourceVersion: entity.baseVersions[0]!,
      baseVersions: entity.baseVersions,
      value,
      resourceRefs: resources,
      referencedBy: [],
    });
    return key;
  }
  function weapon(id: string) {
    const key = spec('weapon', id),
      row = csv('weapons', id),
      description = csv('descriptions', id, 'WEAPON');
    const projectile = data(key).projectileSpecId;
    if (typeof projectile === 'string' && sources.some((source) => source.entities.has(source.entityKey('projectile', projectile))))
      spec('projectile', projectile);
    return { spec: key, csv: row, description, ...(typeof projectile === 'string' ? { projectile: 'projectile:' + projectile } : {}) };
  }
  function hull(id: string, variantKey: string): T.JointHull {
    const skin = sources.some((source) => source.entities.has(source.entityKey('skin', id))) ? spec('skin', id) : null;
    const hullId = skin ? String(data(skin).baseHullId) : id;
    const hullKey = spec('ship', hullId),
      rowKey = csv('ships', hullId);
    const base = data(hullKey),
      overlay = skin ? data(skin) : {};
    const description = csv('descriptions', String(overlay.descriptionId ?? id), 'SHIP');
    const slots = (base.weaponSlots as T.RowData[])
      .filter((slot) => !((overlay.removeWeaponSlots as string[]) ?? []).includes(String(slot.id)))
      .map((slot) => ({
        ...slot,
        ...((overlay.weaponSlotChanges as T.RowData | undefined)?.[String(slot.id)] as T.RowData | undefined),
      }));
    const ship: T.RowData = {
      ...base,
      ...(skin
        ? {
            hullId: id,
            hullName: overlay.hullName ?? base.hullName,
            spriteName: overlay.spriteName ?? base.spriteName,
            weaponSlots: slots,
            engineSlots: ((base.engineSlots as T.RowData[]) ?? []).filter(
              (_, index) => !((overlay.removeEngineSlots as number[]) ?? []).includes(index),
            ),
          }
        : {}),
    };
    const fields = Object.fromEntries(Object.keys(data(rowKey)).map((path) => [path, [{ recordKey: rowKey, path }]]));
    if (skin)
      for (const [field, paths] of Object.entries(skinFields))
        fields[field] = [{ recordKey: rowKey, path: field }, ...paths.map((path) => ({ recordKey: skin, path }))];
    const builtin = {
      ...Object.fromEntries(
        Object.entries((base.builtInWeapons as Record<string, string>) ?? {}).filter(
          ([slot]) =>
            !((overlay.removeBuiltInWeapons as string[]) ?? []).includes(slot) &&
            !((overlay.removeWeaponSlots as string[]) ?? []).includes(slot),
        ),
      ),
      ...(overlay.builtInWeapons as Record<string, string> | undefined),
    };
    const mods = [
      ...((base.builtInMods as string[]) ?? []).filter((id) => !((overlay.removeBuiltInMods as string[]) ?? []).includes(id)),
      ...((overlay.builtInMods as string[]) ?? []),
    ];
    const variant = data(variantKey);
    const { weapons, ids } = browserVariantWeapons(variant, slots, builtin);
    for (const id of ids) weapon(id);
    for (const value of [
      ...mods,
      ...((variant.hullMods as string[]) ?? []),
      ...((variant.permaMods as string[]) ?? []),
      ...((variant.sMods as string[]) ?? []),
    ])
      csv('hullmods', value);
    const systemId = String(overlay.systemId ?? data(rowKey)['system id'] ?? '');
    if (systemId && sources.some((source) => source.entities.has(source.entityKey('system', systemId)))) {
      spec('system', systemId);
      csv('shipSystems', systemId);
      csv('descriptions', systemId, 'SHIP_SYSTEM');
    }
    const result: T.JointHull = {
      spec: ship,
      variantKey,
      hullKey,
      skinKeys: skin ? [skin] : [],
      fields,
      displayBindings: { csv: rowKey, description },
      weapons,
      sprite: (skin ? records.get(skin)!.resourceRefs.sprite : null) ?? records.get(hullKey)!.resourceRefs.sprite ?? null,
      slots,
      hints: String(data(rowKey).hints ?? '')
        .split(',')
        .map((value) => value.trim()),
      builtInWeapons: builtin,
      builtInMods: mods,
      builtInWings: (base.builtInWings as string[]) ?? [],
      modules: [],
    };
    variants[variantKey] = result;
    for (const [slotId, moduleId] of variantModuleSlots(variant.modules)) {
      const child = spec('variant', moduleId);
      if (!variants[child]) hull(String(data(child).hullId), child);
      result.modules.push({ slotId, variantKey: child });
    }
    for (const wingId of [...result.builtInWings, ...((variant.wings as string[]) ?? [])].filter(Boolean)) wing(wingId);
    return result;
  }
  function wing(id: string) {
    const wingKey = csv('wings', id),
      variant = spec('variant', String(data(wingKey).variant));
    const resolvedHull = variants[variant] ?? hull(String(data(variant).hullId), variant);
    return {
      csv: wingKey,
      variant,
      hull: resolvedHull.hullKey,
      spec: resolvedHull.hullKey,
      hullCsv: resolvedHull.displayBindings.csv!,
      description: resolvedHull.displayBindings.description!,
      system: 'system:' + data(resolvedHull.displayBindings.csv!)['system id'],
    };
  }
  let resolvedHull: T.JointHull | null = null;
  if (root.kind === 'weapon') Object.assign(binding, weapon(root.id));
  else if (root.kind === 'wing') {
    Object.assign(binding, wing(root.id));
    resolvedHull = variants[binding.variant!]!;
  } else {
    const key = spec(root.kind === 'variant' ? 'variant' : root.kind === 'skin' ? 'skin' : 'ship', root.id);
    resolvedHull = hull(root.kind === 'variant' ? String(data(key).hullId) : root.id, key);
    Object.assign(binding, {
      spec: key,
      csv: resolvedHull.displayBindings.csv,
      description: resolvedHull.displayBindings.description,
      system: 'system:' + data(resolvedHull.displayBindings.csv!)['system id'],
      ...(root.kind === 'variant' ? { variant: key } : {}),
    });
  }
  const settings = Object.assign(
    {},
    ...[...sources]
      .reverse()
      .map((source) => JSON.parse(source.textFiles.get(source.manifest.modRoot + '/data/config/settings.json') ?? '{}') as T.RowData),
  );
  return {
    root,
    records: [...records.values()],
    bindings: binding,
    referenceSettings: { values: settings, versions: [], resources: {} },
    baseVersions: [
      ...new Map([...records.values()].flatMap((record) => record.baseVersions).map((version) => [version.path, version])).values(),
    ],
    hull: resolvedHull,
    variants,
    catalog: null,
    newSources: [],
  };
}
