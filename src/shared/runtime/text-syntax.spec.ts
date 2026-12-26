import { expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree, foldable, getIndentation } from '@codemirror/language';
import { textLanguageFeatures } from './text-features';
import { textSyntax } from './text-syntax';

function parse(path: string, doc: string) {
  const state = EditorState.create({ doc, extensions: textLanguageFeatures(path, EditorState.create({ doc }).doc) });
  const tokens: [string, string][] = [];
  ensureSyntaxTree(state, state.doc.length, 1000)!.iterate({
    enter(node) {
      if (node.name !== 'Document') tokens.push([node.name, doc.slice(node.from, node.to)]);
    },
  });
  return { tokens, state };
}
it('uses game syntax for every config extension, retaining quoted hashes and bare keys', () => {
  for (const ext of ['ship', 'wpn', 'proj', 'variant', 'skin', 'system', 'skill', 'faction', 'json'])
    expect(textSyntax('data/test.' + ext.toUpperCase())).toBe('json');
  expect(textSyntax('src/java')).toBe('plain');
  expect(textSyntax('example.java.bak')).toBe('plain');
  const { tokens, state } = parse('weapon.wpn', '{\n  id: "test#active", # id: ignored\n  "points" = [1, 2]\n}');
  expect(tokens).toContainEqual(['propertyName', 'id']);
  expect(tokens).toContainEqual(['string', '"test#active"']);
  expect(tokens).toContainEqual(['comment', '# id: ignored']);
  expect(tokens).toContainEqual(['propertyName', '"points"']);
  expect(foldable(state, 0, 1)).toEqual({ from: 1, to: state.doc.length - 1 });
  expect(getIndentation(state, state.doc.line(2).from)).toBe(2);
});
it('distinguishes physical CSV headers, comments, escaped quotes and multiline content', () => {
  const { tokens } = parse('ships.csv', 'name,id\n#skip,x\n"long ""field\n#active",1\n,#value');
  expect(tokens.slice(0, 3)).toEqual([
    ['propertyName', 'name'],
    ['separator', ','],
    ['propertyName', 'id'],
  ]);
  expect(tokens.filter(([tag]) => tag === 'comment')).toEqual([['comment', '#skip,x']]);
  expect(tokens).toContainEqual(['string', '#active"']);
  expect(tokens).toContainEqual(['number', '1']);
});
it.each([
  ['build.gradle', '/* dependencies\nignored */\ndependencies {', 'keyword', 'dependencies'],
  ['settings.gradle.kts', 'val value = "abc"', 'keyword', 'val'],
  ['gradle.properties', '! comment\njava.home = a', 'propertyName', 'java.home'],
  ['test.xml', '<!-- test -->\n<a name="b" />', 'attributeName', 'name'],
  ['starsector.log', '126 ERROR sample.Run', 'keyword', 'ERROR'],
])('identifies %s', (path, doc, tag, token) => {
  expect(parse(path, doc).tokens).toContainEqual([tag, token]);
});
