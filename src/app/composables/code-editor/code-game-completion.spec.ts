import { expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { CompletionContext } from '@codemirror/autocomplete';
import { describeChoice, gameOptions, gamePrefix } from './code-game-completion';
import type { GameChoice, GameCatalog } from './code-game-catalog';

const owner = { sessionId: 'm', label: '星区', modRoot: 'M:/mod', readOnly: false };
const sample = (id: string, label = id): GameChoice => ({ id, label, owner, resource: null, summary: 'ENERGY · LARGE', covered: ['Core'] });
const list = [sample('graphics/'), sample('graphics/star.png'), sample('lamp', '灯'), sample('amp"blue\\b', '星灯')];
const catalog: GameCatalog = { sessionId: 'm', choices: new Map(list.map((c) => [c.id, c])), complete: true, problems: [] };

it('ranks prefix and name, replaces the full argument as one escaped edit and invalidates old suggestions', () => {
  const doc = '星🪐\ns.getWeaponSpec("amp_old");';
  const state = EditorState.create({ doc, extensions: [history()] });
  const from = doc.indexOf('amp'),
    to = doc.indexOf('");');
  const context = new CompletionContext(state, from + 3, false);
  let live = true;
  const results = (prefix: string) =>
    gameOptions(
      context,
      catalog,
      'weapon',
      prefix,
      from,
      to,
      () => null,
      () => live,
      (id) => JSON.stringify(id).slice(1, -1),
    )!;
  expect(results('灯').options.map((c) => c.label)).toEqual(['lamp', 'amp"blue\\b']);
  const prefix = gamePrefix(context, 'amp_old', from, to);
  expect(prefix).toBe('amp');
  const options = results(prefix).options;
  expect(options.map((c) => c.label)).toEqual(['amp"blue\\b', 'lamp']);
  expect(options[0]!.detail).toContain('星灯 · ENERGY · LARGE · 星区');
  expect(describeChoice('weapon', list[3]!)).toContain('覆盖 · Core');
  const selected = options[0]!;
  if (typeof selected.apply !== 'function') throw Error('expected completion action');
  const view = new EditorView({ state });
  try {
    live = false;
    selected.apply(view, selected, from, to);
    expect(view.state.doc.toString()).toBe(doc);
    live = true;
    selected.apply(view, selected, from, to);
    expect(view.state.doc.toString()).toBe('星🪐\ns.getWeaponSpec("amp\\"blue\\\\b");');
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  } finally {
    view.destroy();
  }
});

it('retains the full path on insertion while displaying one level of folders and filenames', () => {
  const context = new CompletionContext(EditorState.create({ doc: '"graphics/s"' }), 11, true);
  const paths = gameOptions(
    context,
    catalog,
    'texture',
    'graphics/s',
    1,
    11,
    () => null,
    () => true,
    (id) => id,
  )!;
  expect(paths.options[0]).toMatchObject({ label: 'graphics/star.png', displayLabel: 'star.png', type: 'file' });
  const folders = gameOptions(
    context,
    catalog,
    'texture',
    'gr',
    1,
    11,
    () => null,
    () => true,
    (id) => id,
  )!;
  expect(folders.options[0]).toMatchObject({ label: 'graphics/', type: 'folder' });
});
