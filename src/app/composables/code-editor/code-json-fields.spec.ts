import { expect, it } from 'vitest';
import { jsonFileFixture } from '@/test/fixtures/json-file';
import { codeJsonFields } from './code-json-fields';
import { displayOffset, readTextContent, sourceOffset } from '@/shared/runtime/text-content';

function inspect(relative: string, source: string) {
  const raw = source.replace(/^\uFEFF/, '');
  const file = jsonFileFixture(JSON.parse(raw), raw);
  return codeJsonFields(file, source, relative);
}
it('keeps module and weapon names separate from IDs across BOM, astral characters and CRLF', () => {
  const text =
    '\ufeff{\r\n  "displayName": "船🌟",\n  "weaponGroups":[{"weapons":{"WS.一":"lightmg"}}],\r  "modules":[{"a[b]":"port"}], "wings":["broadsword_wing"],"unknown":"ignored"\r\n}';
  const source = readTextContent(text);
  const result = inspect('test.variant', text);
  const at = (value: string) => result.locate(text.indexOf(value) + 1)!;
  const { slots, games } = result.references();
  expect(slots.map((x) => [x.value, x.field!.source, x.path])).toEqual([
    ['WS.一', 'hull:weaponSlots', 'weaponGroups[0]["weapons"]["WS.一"]'],
    ['a[b]', 'hull:moduleSlots', 'modules[0]["a[b]"]'],
  ]);
  expect(games.map((x) => [x.value, x.target])).toEqual([
    ['lightmg', 'weapon'],
    ['port', 'variant'],
    ['broadsword_wing', 'wings'],
  ]);
  for (const item of [...games, ...slots]) {
    const { start, end } = item.range;
    expect(text.slice(start, end)).toBe(JSON.stringify(item.value));
    expect(sourceOffset(source, displayOffset(source, start))).toBe(start);
    expect(sourceOffset(source, displayOffset(source, end))).toBe(end);
    expect(result.locate(start)?.value).toBe(item.value);
    expect(result.locate(end - 1)?.value).toBe(item.value);
  }
  expect(at('WS.一')).toMatchObject({ role: 'key', value: 'WS.一', field: { source: 'hull:weaponSlots' } });
  expect(at('lightmg')).toMatchObject({ role: 'value', field: { source: 'csv:weapons.id' } });
  expect(at('a[b]').role).toBe('key');
  expect(at('ignored').field).toBeUndefined();
  expect(result.locate(text.indexOf('  "modules"'))).toMatchObject({ role: 'object', path: '' });
  expect(result.locate(text.length)).toBeUndefined();
  expect(result.locate(0)).toBeUndefined();
});
it('resolves keys independently of property order, escape spelling and trailing whitespace', () => {
  const source = '{"0":2, "every\\u0046rameEffect":"com.X", "turretSprite":"graphics/a.png", "other":{"turretSprite":"unused"}}';
  const data = inspect('test.wpn', source);
  expect(data.locate(source.indexOf('every'))).toMatchObject({ role: 'key', value: 'everyFrameEffect', field: { script: true } });
  expect(data.locate(source.indexOf('com.X'))?.field?.script).toBe(true);
  expect(data.references().games).toEqual([
    { target: 'texture', value: 'graphics/a.png', range: { start: source.indexOf('"graphics'), end: source.indexOf('.png"') + 5 } },
  ]);
  const empty = inspect('test.ship', '{"weaponSlots":[{  }]}');
  expect(empty.locate(18)).toMatchObject({ role: 'object', path: 'weaponSlots[0]' });
});
it('treats annotated nested settings as scripts and unregistered files as plain structure', () => {
  const text = '{"plugins":{"name.with.dots":"a.Plugin"}}';
  const settings = inspect('data/config/settings.json', text);
  expect(settings.locate(text.indexOf('Plugin'))).toMatchObject({ field: { script: true }, path: 'plugins["name.with.dots"]' });
  expect(inspect('example.json', text).locate(text.indexOf('Plugin'))?.field).toBeUndefined();
});
it('seeks wide configurations without line splitting or key-value confusion', () => {
  const entries = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['S' + i, 'weapon' + i]));
  const text = JSON.stringify({ weaponGroups: [{ weapons: entries }] });
  const parsed = inspect('test.variant', text);
  for (const index of [0, 2499, 4999]) {
    expect(parsed.locate(text.indexOf('"S' + index + '"') + 1)?.value).toBe('S' + index);
    expect(parsed.locate(text.indexOf('"weapon' + index + '"') + 1)?.value).toBe('weapon' + index);
  }
  expect(parsed.references().slots).toHaveLength(5000);
});

it('addresses punctuation in top-level dictionary keys and scopes mission icons to their own directory', () => {
  const text = '{"Group.A":{"key.name":"Value"}}';
  expect(inspect('data/strings/strings.json', text).locate(text.indexOf('Value'))?.path).toBe('["Group.A"]["key.name"]');
  const source = '{"title":"Demo","icon":"icon.jpg","background":"graphics/backgrounds/world.jpg"}';
  const mission = inspect('data/missions/demo/descriptor.json', source);
  expect(mission.locate(source.indexOf('Demo'))?.field?.key).toBe('title');
  expect(mission.references().games.map((x) => x.value)).toEqual(['graphics/backgrounds/world.jpg']);
});
