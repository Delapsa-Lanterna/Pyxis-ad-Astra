import type { EntityLocationEntry, ModEntry } from '@/shared/types';
import { MODULE_LABELS } from '@/shared/lib/starsector';

export const entityPages = {
  'mod-info': 'mod-info',
  'misc-config': 'misc-config',
  variant: 'variants',
  skin: 'skins',
  mission: 'mission',
  faction: 'factions',
} as const;
const labels = { variant: '装配', skin: '舰船皮肤', faction: '势力', mission: '战役', projectile: '弹体' };

export interface WorkspaceSearchMatch {
  entry: EntityLocationEntry;
  sessionId: string;
  mod: ModEntry;
  category: string;
}

export function workspaceSearchMatches(
  sources: { sessionId: string; mod: ModEntry; entries: readonly EntityLocationEntry[] }[],
  search: string,
) {
  const query = search.trim().toLowerCase();
  const exact: WorkspaceSearchMatch[] = [],
    prefixes: WorkspaceSearchMatch[] = [],
    others: WorkspaceSearchMatch[] = [];
  const terms = query.split(/\s+/);
  for (const { sessionId, mod, entries } of sources) {
    const project = mod.displayName.toLowerCase();
    for (const entry of entries) {
      const category = entry.kind === 'table' ? MODULE_LABELS[entry.table] : labels[entry.kind];
      const id = entry.id.toLowerCase(),
        name = entry.name.toLowerCase();
      if (query && !terms.every((term) => id.includes(term) || name.includes(term) || category.includes(term) || project.includes(term)))
        continue;
      const group = query && (id === query || name === query) ? exact : id.startsWith(query) || name.startsWith(query) ? prefixes : others;
      group.push({ entry, sessionId, mod, category });
    }
  }
  return exact.concat(prefixes, others);
}
