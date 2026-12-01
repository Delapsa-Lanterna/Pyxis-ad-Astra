import type { DeepReadonly, EntityFileLocation, JointVariantCatalogRead, RowData } from '@/shared/types';
import { normalizeFsPath, pathBasename } from '@/shared/lib/paths';
import { schemaStringValue } from '@/domain/schema/schema-values';

const localSources = [
  { value: 'core', label: '原版 (Core)' },
  { value: 'mod', label: '本 MOD' },
];
function referenceSourceKey(root: string): string {
  return 'reference:' + normalizeFsPath(root);
}
export function variantSourceOptions(references: DeepReadonly<JointVariantCatalogRead['referenceMods']>) {
  const names = references.map(({ name, modRoot }) => name?.trim() || pathBasename(modRoot));
  const counts = new Map(localSources.map(({ label }) => [label, 1]));
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [
    ...localSources,
    ...references.map(({ modRoot }, index) => ({
      value: referenceSourceKey(modRoot),
      label: counts.get(names[index]!)! > 1 ? `${names[index]} (${pathBasename(modRoot)})` : names[index]!,
    })),
  ];
}

export function variantSourceKey(location: DeepReadonly<EntityFileLocation>, coreRoot: string | null): string {
  if (location.source === 'core' || (coreRoot !== null && normalizeFsPath(location.root) === coreRoot)) return 'core';
  return location.source === 'reference' ? referenceSourceKey(location.reference?.modRoot ?? location.root) : 'mod';
}

export interface VariantSourceFilter {
  coreRoot: string | null;
  excluded: ReadonlySet<string>;
}

export function variantSourceAllowed(location: DeepReadonly<EntityFileLocation>, filter: VariantSourceFilter | undefined): boolean {
  return !filter?.excluded.size || !filter.excluded.has(variantSourceKey(location, filter.coreRoot));
}

export const VARIANT_CARD_HEIGHT = 75;
export const VARIANT_CARD_STEP = VARIANT_CARD_HEIGHT + 3;
export const WEAPON_FILTER_TYPES: Readonly<Record<string, readonly string[]>> = {
  BALLISTIC: ['BALLISTIC'],
  ENERGY: ['ENERGY'],
  MISSILE: ['MISSILE'],
  HYBRID: ['BALLISTIC', 'ENERGY'],
  SYNERGY: ['ENERGY', 'MISSILE'],
  COMPOSITE: ['BALLISTIC', 'MISSILE'],
  UNIVERSAL: ['BALLISTIC', 'ENERGY', 'MISSILE'],
};
const weaponSizes = ['SMALL', 'MEDIUM', 'LARGE'];
export function weaponFilterDefaults(slot: Readonly<RowData>): { types: string[]; sizes: string[] } {
  const type = schemaStringValue(slot.type),
    size = schemaStringValue(slot.size);
  if (type === 'SYSTEM') return { types: [...WEAPON_FILTER_TYPES.UNIVERSAL!], sizes: weaponSizes.slice(0, weaponSizes.indexOf(size) + 1) };
  return {
    types: [...WEAPON_FILTER_TYPES[type]!],
    sizes: ['BALLISTIC', 'ENERGY', 'MISSILE'].includes(type)
      ? { SMALL: ['SMALL'], MEDIUM: ['SMALL', 'MEDIUM'], LARGE: ['MEDIUM', 'LARGE'] }[size]!
      : [size],
  };
}
export function weaponFilterMatches(
  spec: Readonly<RowData>,
  types: readonly string[],
  sizes: readonly string[],
  includeOtherMountTypes = false,
): boolean {
  const mountType = schemaStringValue(spec.mountTypeOverride || spec.type);
  const categories = WEAPON_FILTER_TYPES[mountType] ?? (includeOtherMountTypes ? WEAPON_FILTER_TYPES.UNIVERSAL! : []);
  return categories.some((type) => types.includes(type)) && sizes.includes(schemaStringValue(spec.size));
}
