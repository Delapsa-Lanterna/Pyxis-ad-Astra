import { describe, it, expect } from 'vitest';
import { indexScriptUses, scriptSelection, type CodeRecord, manifestPath, settingsPath } from './code-script-uses';
import type { CodeEditorSources, CodeFileRoot, RowData } from '@/shared/types';

const source = (label: string): CodeFileRoot => ({
  sessionId: label === 'core' ? null : label,
  label,
  modRoot: 'M:/' + label,
  readOnly: label !== 'own',
});
const own = source('own'),
  base = source('core'),
  lib = source('lib'),
  later = source('later');
const sources: CodeEditorSources = {
  sources: [],
  analysisRoots: [],
  revision: 1,
  tables: [],
  fileRoots: [own, lib, later, base],
  coreRoot: base.modRoot,
  compositionRoots: [base.modRoot, lib.modRoot],
};
const path = 'data/weapons/blinker.wpn';
function weapon(source: CodeFileRoot, data: RowData, relative = path): CodeRecord {
  return { source, target: { kind: 'file', entityKind: 'weapon', relPath: relative, id: 'blinker' }, name: '灯', relative, data };
}
function config(source: CodeFileRoot, kind: 'modInfo' | 'settings', data: RowData): CodeRecord {
  return {
    source,
    target: kind === 'settings' ? { kind: 'miscConfig', file: kind } : { kind },
    name: kind,
    relative: kind === 'settings' ? settingsPath : manifestPath,
    data,
  };
}
function row(source: CodeFileRoot, rowKey: string, script?: string): CodeRecord {
  return {
    source,
    target: { kind: 'table', table: 'hullmods', rowKey, id: 'a' },
    name: 'A',
    relative: 'hull_mods.csv',
    data: script ? { script } : {},
  };
}
describe('script references by authored field', () => {
  it('projects only the physical columns and file keys that can contain class names', () => {
    expect(scriptSelection(true)).toEqual({
      core: true,
      tables: {
        abilities: ['plugin', 'ai'],
        industries: ['plugin'],
        hullmods: ['script'],
        specialItems: ['plugin'],
        submarkets: ['script'],
        marketConditions: ['script'],
      },
      files: {
        skill: ['effectGroups'],
        projectile: ['onFireEffect', 'onHitEffect'],
        weapon: ['everyFrameEffect', 'beamEffect'],
        system: ['statsScript', 'aiScript'],
      },
    });
    expect([manifestPath, settingsPath]).toEqual(['mod_info.json', 'data/config/settings.json']);
  });
  it('keeps authored duplicates, falls through missing keys, and distinguishes later references', () => {
    const { byName, problems } = indexScriptUses(sources, [
      weapon(own, { everyFrameEffect: 'green', other: 'fake' }),
      weapon(lib, { everyFrameEffect: 'green', beamEffect: 'beam' }),
      weapon(later, { everyFrameEffect: 'later' }),
      weapon(base, { beamEffect: 'old', everyFrameEffect: 'red' }),
      row(own, '0', 'primary'),
      row(own, '1', 'second'),
      row(base, '1', 'below'),
      config(own, 'modInfo', { modPlugin: 'plugin', replace: [settingsPath] }),
      config(own, 'settings', { plugins: { 'key.a': 'main' } }),
      config(base, 'settings', { plugins: { 'key.a': 'previous', '0': 'lower' } }),
    ]);
    expect(problems).toEqual([]);
    const entries = (name: string) => byName.get(name)?.map((use) => [use.field, use.state]);
    expect(entries('green')).toEqual([
      ['everyFrameEffect', 'active'],
      ['everyFrameEffect', 'hidden'],
    ]);
    expect(entries('old')).toEqual([['beamEffect', 'hidden']]);
    expect(entries('beam')).toEqual([['beamEffect', 'active']]);
    expect(entries('later')).toEqual([['everyFrameEffect', 'external']]);
    expect(entries('fake')).toBeUndefined();
    expect(entries('plugin')).toEqual([['file.modPlugin', 'active']]);
    expect(entries('previous')).toEqual([['file.plugins["key.a"]', 'hidden']]);
    expect(entries('lower')).toEqual([['file.plugins["0"]', 'active']]);
    expect(entries('primary')).toEqual([['script', 'duplicate']]);
    expect(entries('second')).toEqual([['script', 'duplicate']]);
    expect(entries('below')).toEqual([['script', 'hidden']]);
  });
  it('applies physical replacements, path selection, and whole-row masking', () => {
    const { byName } = indexScriptUses(sources, [
      weapon(own, { beamEffect: 'ignored' }),
      weapon(lib, { everyFrameEffect: 'chosen' }),
      config(lib, 'modInfo', { replace: [path.replaceAll('/', '\\')] }),
      weapon(base, { beamEffect: 'other' }, 'data/weapons/another.wpn'),
      row(own, 'a'),
      row(lib, 'b', 'lib.entry'),
    ]);
    expect(['ignored', 'chosen', 'other', 'lib.entry'].map((key) => byName.get(key)?.[0]?.state)).toEqual([
      'hidden',
      'active',
      'hidden',
      'hidden',
    ]);
  });
  it('retains the binary inner type and written indices when a skill resets and appends groups', () => {
    const group = (script: string) => ({ effects: [{ script }] });
    const skill = (source: CodeFileRoot, effectGroups: RowData['groups']): CodeRecord => ({
      source,
      name: 'skill',
      target: { kind: 'file', entityKind: 'skill', id: 'skill', relPath: 'a.skill' },
      relative: 'a.skill',
      data: { effectGroups },
    });
    const { byName } = indexScriptUses(sources, [
      skill(own, [group('e.Outer$Inner')]),
      skill(lib, ['core_clearArray', group('e.Outer$Inner')]),
      skill(base, [group('e.Outer$Inner')]),
    ]);
    expect(byName.get('e.Outer$Inner')?.map((use) => [use.field, use.state])).toEqual([
      ['effectGroups[0]["effects"][0]["script"]', 'active'],
      ['effectGroups[1]["effects"][0]["script"]', 'active'],
      ['effectGroups[0]["effects"][0]["script"]', 'hidden'],
    ]);
    expect(byName.get('e.Outer')).toBeUndefined();
    const invalid = indexScriptUses(sources, [skill(own, [group('demo')]), skill(base, 'invalid')]);
    expect(invalid.problems[0]).toContain('a.skill');
    expect(invalid.byName.get('demo')?.[0]?.state).toBe('unknown');
  });
});
