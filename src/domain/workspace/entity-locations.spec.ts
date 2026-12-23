import { it, expect } from 'vitest';
import { workspaceSearchMatches } from './entity-locations';
import type { EntityLocationEntry } from '@/shared/types';

it('ranks IDs and names across projects while retaining table row identities', () => {
  const entries: EntityLocationEntry[] = [
    { kind: 'table', table: 'weapons', id: 'launcher', name: 'Beta Beam', rowKey: 'one' },
    { kind: 'table', table: 'ships', id: 'alpha_b', name: 'Sample', rowKey: 'two' },
    { kind: 'variant', id: 'alpha', name: 'Assault' },
    { kind: 'projectile', id: 'beam', name: '' },
  ];
  const sources = ['A', 'B'].map((id) => ({
    sessionId: id,
    mod: { modRoot: 'M:/' + id, displayName: 'Project ' + id, version: '', status: 'ready' as const },
    entries,
  }));
  expect(workspaceSearchMatches(sources, ' ALPHA ').map(({ entry }) => entry.id)).toEqual(['alpha', 'alpha', 'alpha_b', 'alpha_b']);
  expect(workspaceSearchMatches(sources, '武器 beta').map(({ entry }) => entry)).toEqual([entries[0], entries[0]]);
  expect(workspaceSearchMatches(sources, '弹体 beam').map(({ sessionId }) => sessionId)).toEqual(['A', 'B']);
  expect(workspaceSearchMatches(sources, 'unknown')).toEqual([]);
});
