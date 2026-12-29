import type * as T from '@/shared/types';
import { cell, isCsvBusinessRow } from '@/shared/lib/starsector';
import type { WeaponSpriteField } from '@/shared/lib/starsector/weapon-sprite-fields';
import { associatedSpecKind } from '@/domain/csv-editor/associated-specs';
import { csvListValues } from '@/domain/schema/csv-value-validation';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { valueCatalog } from '@/domain/schema/value-catalogs';
import { isRowData } from '@/shared/lib/row-data';
import {
  CONFIG_FIELD_SOURCES,
  configFieldSection,
  isConfigFieldSource,
  parseCsvFieldSource,
} from '@/domain/schema/schema-source-definitions';
import type { GameSource } from './project';

interface Group {
  source: GameSource;
  origin: T.ResourceSource;
  reference: T.ReferenceSource;
}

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

// The native thumbnail order differs from drawing one mount at a time.
const thumbnailFields: WeaponSpriteField[] = [
  'turretSprite',
  'hardpointSprite',
  'turretUnderSprite',
  'hardpointUnderSprite',
  'turretGunSprite',
  'hardpointGunSprite',
  'turretGlowSprite',
  'hardpointGlowSprite',
];

export function weaponThumbnail(resources: Record<string, T.ResourceRef>) {
  const field = thumbnailFields.find((field) => resources[field]);
  return field ? { ...resources[field]!, key: 'sprite' } : null;
}

function owned(resource: T.ResourceRef | null | undefined, { origin, reference }: Group): T.ResourceRef | null {
  if (!resource || resource.source === 'core') return resource ?? null;
  return { ...resource, source: origin, ...(origin === 'reference' ? { reference } : {}) };
}

export function tableIcon(group: Group, table: T.CsvTableKey, data: T.RowData, id = cell(data.id)): T.ResourceRef | null {
  const field = iconFields[table];
  if (!field || !id.trim()) return null;
  const relPath = cell(data[field]).trim() || (table === 'hullmods' ? 'graphics/hullmods/generic_mod.png' : '');
  if (!relPath) return null;
  return owned({ ownerKind: table as T.ResourceOwnerKind, ownerId: id.trim(), relPath, source: 'mod', key: 'icon' }, group);
}

function available(groups: Group[], current: Group) {
  return groups.filter((group) => current.origin === 'mod' || group === current || group.origin === 'core');
}

function findSpec(groups: Group[], kind: T.EntityKind, id: string) {
  for (const group of groups) {
    const entity = group.source.entities.get(group.source.entityKey(kind, id));
    if (entity) return { group, entity };
  }
  return null;
}

function hullLookup(withNames: boolean) {
  const names = new Map<Group, Map<string, string>>();
  function shipName(group: Group, id: string) {
    if (!withNames) return '';
    let index = names.get(group);
    if (!index) {
      index = new Map();
      for (const { data, isComment } of group.source.tables.get('ships')!.rows) {
        if (isComment) continue;
        const key = cell(data.id),
          name = cell(data.name).trim();
        if (group.origin === 'core' ? !name : index.has(key)) continue;
        index.set(key, name);
      }
      names.set(group, index);
    }
    return index.get(id) ?? '';
  }
  return (sources: Group[], hullId: string) => {
    let id = hullId,
      name = '';
    let resourceRef: T.ResourceRef | null = null;
    let ownerKind: T.ResourceOwnerKind = 'ship';
    const visited = new Set<string>();
    while (id) {
      if (visited.has(id)) {
        if (!withNames) break;
        throw Error('循环船体皮肤引用: ' + hullId);
      }
      visited.add(id);
      // A local table may rename a hull whose sprite is still supplied by another project.
      if (sources[0]!.origin === 'mod') name ||= shipName(sources[0]!, id);
      const owner = sources.find(
        ({ source }) => source.entities.has(source.entityKey('skin', id)) || source.entities.has(source.entityKey('ship', id)),
      );
      if (!owner) break;
      const { source } = owner;
      const hull = source.entities.get(source.entityKey('skin', id)) ?? source.entities.get(source.entityKey('ship', id))!;
      const spec = hull.data as T.RowData;
      if (id === hullId) ownerKind = hull.kind === 'skin' ? 'skin' : 'ship';
      name ||= shipName(owner, id) || cell(spec.hullName).trim();
      const sprite = hull.resourceRefs.sprite;
      if (!resourceRef && sprite && spec.spriteName)
        resourceRef = {
          ...sprite,
          source: owner.origin,
          ownerKind,
          ownerId: hullId,
          key: 'thumbnail',
          ...(owner.origin === 'reference' ? { reference: owner.reference } : {}),
        };
      if (resourceRef && (!withNames || name)) break;
      id = cell(spec.baseHullId);
    }
    return { name, resourceRef };
  };
}

function weaponIcon(groups: Group[], id: string) {
  const spec = findSpec(groups, 'weapon', id);
  return spec ? owned(weaponThumbnail(spec.entity.resourceRefs), spec.group) : null;
}

export function rowPreview(groups: Group[], table: T.CsvTableKey, row: T.CsvRowRecord) {
  const id = cell(row.data.id).trim();
  const project = groups[0]!;
  if (table === 'weapons') return weaponIcon([project], id);
  if (table === 'ships') return hullLookup(false)(groups, id).resourceRef;
  if (table === 'wings' || table === 'simOpponents') {
    const variant = table === 'wings' ? cell(row.data.variant) : cell(row.data['variant id']);
    const owner = table === 'wings' ? [project] : groups.filter((group) => group.origin !== 'reference');
    const spec = findSpec(owner, 'variant', variant.trim())?.entity.data as T.RowData | undefined;
    return spec ? hullLookup(false)(groups, cell(spec.hullId)).resourceRef : null;
  }
  return tableIcon(project, table, row.data, id);
}

type Metadata = { label: string; description: string | null };
function blueprintNames(groups: Group[], group: Group) {
  const local = group.origin === 'reference' ? group : groups[0]!;
  const owners = local.origin === 'core' ? [local] : [local, ...groups.filter((owner) => owner.origin === 'core')];
  const entries = new Map<string, Metadata>();
  for (const { source } of [...owners].reverse()) {
    for (const { isComment, data } of source.tables.get('specialItems')!.rows) {
      if (isComment || !csvListValues(cell(data.tags)).includes('package_bp')) continue;
      const tag = cell(data['plugin params']).trim(),
        label = cell(data.name).trim();
      if (tag && label) entries.set(tag, { label, description: cell(data.desc).trim() || null });
    }
  }
  for (const { kind, id, data } of local.source.entities.values()) {
    if (kind !== 'faction' || !isRowData(data)) continue;
    const name = cell(data.displayName ?? data.displayNameLong ?? id);
    for (const key of ['knownShips', 'knownWeapons', 'knownFighters']) {
      const section = data[key];
      if (!isRowData(section) || !Array.isArray(section.tags)) continue;
      for (const tag of section.tags) {
        if (typeof tag !== 'string' || entries.has(tag)) continue;
        const value = tag.trim().toLowerCase();
        if (value.startsWith(id.trim().toLowerCase() + '_') && value.endsWith('_bp'))
          entries.set(tag, { label: name + '蓝图', description: '根据势力 ' + name + ' 的配置生成的蓝图标签。' });
      }
    }
  }
  return entries;
}

function tokenCatalog(table: T.CsvTableKey, column: string) {
  const field = getCsvColumnSchemas(table).find((field) => field.key === column);
  const catalog = field?.optionCatalog ? valueCatalog(field.optionCatalog) : null;
  const order = catalog ? (field?.options ?? field?.suggestions ?? []) : [];
  const positions = new Map(order.map((value, i) => [value, i]));
  const patterns = (field?.optionPatterns ?? []).map((prefix) => catalog!.patterns.find((pattern) => pattern.prefix === prefix)!);
  function entry(value: string) {
    if (positions.has(value)) return catalog!.values[value];
    for (const pattern of patterns) {
      if (!value.startsWith(pattern.prefix)) continue;
      const suffix = value.slice(pattern.prefix.length);
      if (/^\d+$/.test(suffix) && Number(suffix) <= pattern.max) return { ...pattern, label: pattern.label + ' ' + Number(suffix) };
    }
    return null;
  }
  return { order, positions, patterns, entry };
}

function display(value: string, name: string) {
  return name.trim() && name !== value ? name + ' (' + value + ')' : value;
}

export function gameSourceOptions(groups: Group[], query: string) {
  const key = query.replace(/^csv:/, '');
  const parsed = parseCsvFieldSource(query);
  const catalog = parsed && parsed.column !== 'id' ? tokenCatalog(parsed.table, parsed.column) : null;
  const seen = new Set<string>();
  const result: T.SourceOptionGroup[] = [];
  const hull = hullLookup(true);
  for (const group of groups) {
    const { source, origin, reference } = group;
    const owners = available(groups, group);
    const options: T.SourceOption[] = [];
    function add(value: string, label = value, resourceRef: T.ResourceRef | null = null, description: string | null = null) {
      if (seen.has(value)) return;
      seen.add(value);
      options.push({ value, label, resourceRef, description, origin });
    }
    if (isConfigFieldSource(query)) {
      const data = JSON.parse(source.textFiles.get(source.manifest.modRoot + '/' + CONFIG_FIELD_SOURCES[query]) ?? '{}') as T.RowData;
      const section = configFieldSection(query);
      const entries = section === null ? data : data[section];
      for (const value of Object.keys(entries ?? {})) if (query !== 'config:sounds' || value !== 'music') add(value);
    } else if (parsed) {
      const { table, column } = parsed;
      const specKind = associatedSpecKind(table);
      const blueprints = column === 'tags' ? blueprintNames(groups, group) : null;
      function tag(value: string) {
        if (seen.has(value)) return;
        const entry = catalog!.entry(value) ?? blueprints?.get(value);
        add(value, entry ? value + ' (' + entry.label + ')' : value, null, entry?.description);
      }
      function ship(id: string, name = '') {
        const info = hull(owners, id);
        add(id, display(id, name.trim() || info.name), info.resourceRef);
      }
      for (const row of source.tables.get(table)!.rows) {
        if (row.isComment || (table === 'skills' && !isCsvBusinessRow(row, table))) continue;
        const { data } = row;
        const value = data[column];
        if (typeof value !== 'string' || !value.trim()) continue;
        if (column !== 'id') {
          for (const token of csvListValues(value)) tag(token);
          continue;
        }
        if (seen.has(value)) continue;
        if (specKind && !findSpec(groups, specKind, value) && !(specKind === 'ship' && findSpec(groups, 'skin', value))) continue;
        const name = cell(data.name ?? data.displayName);
        if (table === 'ships') ship(value, name);
        else if (table === 'wings') {
          const variant = findSpec(owners, 'variant', cell(data.variant).trim())?.entity.data as T.RowData | undefined;
          const info = variant ? hull(owners, cell(variant.hullId)) : null;
          add(value, display(value, cell(variant?.displayName).trim() || name), info?.resourceRef);
        } else add(value, display(value, name), table === 'weapons' ? weaponIcon(owners, value) : tableIcon(group, table, data, value));
      }
      if (table === 'ships' && (column === 'id' || column === 'tags')) {
        for (const entity of source.entities.values()) {
          if (entity.kind !== 'skin') continue;
          if (column === 'id') {
            if (!seen.has(entity.id)) ship(entity.id);
          } else {
            const tags = (entity.data as T.RowData).tags;
            if (Array.isArray(tags)) for (const value of tags) if (typeof value === 'string' && value.trim()) tag(value.trim());
          }
        }
      }
      if (catalog) {
        if (origin === 'core') {
          for (const value of catalog.order) tag(value);
          for (const pattern of catalog.patterns)
            options.push({
              value: pattern.prefix + '*',
              label: pattern.prefix + '* (' + pattern.label + ')',
              origin,
              resourceRef: null,
              description: pattern.description,
              templateValue: pattern.prefix + '0',
              templateMax: pattern.max,
            });
        }
        if (catalog.positions.size)
          options.sort(
            (a, b) => (catalog.positions.get(a.value) ?? catalog.order.length) - (catalog.positions.get(b.value) ?? catalog.order.length),
          );
      }
    } else {
      const kind =
        key === 'projectiles.id'
          ? 'projectile'
          : key === 'factions.id'
            ? 'faction'
            : key === 'variants.variantId'
              ? 'variant'
              : key === 'hull:ids'
                ? 'ship'
                : null;
      for (const entity of source.entities.values()) {
        if (entity.kind !== kind || seen.has(entity.id)) continue;
        const { id, resourceRefs: refs } = entity;
        const data = entity.data as T.RowData;
        if (kind === 'variant') {
          const hullId = cell(data.hullId),
            info = hull(owners, hullId);
          const name = info.name || hullId,
            variant = cell(data.displayName).trim();
          add(id, variant ? name + ' (' + variant + ')' : name, info.resourceRef);
        } else {
          const resource = kind === 'faction' ? (refs.crest ?? refs.logo) : (refs.bulletSprite ?? refs.sprite);
          add(id, display(id, cell(data.displayName)), owned(resource, group));
        }
      }
    }
    if (options.length) result.push({ origin, ...(origin === 'reference' ? { reference } : {}), options });
  }
  return result;
}

export function gameImageOptions(groups: Group[], paths: readonly string[], request: T.ImageSourceOptionsPayload) {
  const seen = new Set<string>(),
    results: T.SourceOptionGroup[] = [];
  const mission = request.missionId ? 'data/missions/' + request.missionId + '/' : '';
  for (const { source, origin, reference } of groups) {
    const root = source.manifest.modRoot + '/' + mission;
    const candidates = new Set<string>();
    for (const directory of request.directories) {
      const prefix = directory === '.' ? '' : directory + '/';
      for (const path of paths) {
        if (!path.startsWith(root + prefix)) continue;
        const relative = path.slice(root.length);
        const slash = relative.indexOf('/', prefix.length);
        candidates.add(request.children && slash >= 0 ? relative.slice(0, slash + 1) : relative);
      }
    }
    const options: T.SourceOption[] = [];
    const owner = origin === 'reference' ? { reference } : {};
    for (const value of [...candidates].sort()) {
      if (seen.has(value)) continue;
      seen.add(value);
      const folder = value.endsWith('/');
      const resourceRef: T.ResourceRef | null =
        request.children && !folder
          ? { ...owner, source: origin, ownerKind: 'texture', key: 'texture', ownerId: mission + value, relPath: mission + value }
          : null;
      options.push({ label: value.split('/').at(folder ? -2 : -1)!, value, origin, description: null, resourceRef });
    }
    if (options.length) results.push({ origin, options, ...owner });
  }
  return results;
}
