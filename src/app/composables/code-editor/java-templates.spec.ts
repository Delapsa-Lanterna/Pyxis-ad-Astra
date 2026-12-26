import { expect, it } from 'vitest';
import { javaDeclarations, javaQualifiedName, javaTemplate } from './java-templates';

it('uses the closest source root, preserves spelling and creates a valid top level declaration', () => {
  const roots = ['M:/project/src', 'M:/project/src/generated'];
  expect(javaTemplate('m:/Project/src/generated/海图/Deck$3.java', roots, 'class')).toBe('package 海图;\n\npublic class Deck$3 {\n\n}\n');
  expect(javaTemplate('M:/project/src/Signal.java', roots, 'interface')).toBe('public interface Signal {\n\n}\n');
  expect(javaTemplate('M:/project/src/a/b/Size.java', roots, 'enum')).toBe('package a.b;\n\npublic enum Size {\n\n}\n');
  for (const name of ['src2/Valid', 'src/../Valid', 'src/bad-name', 'src/true/X', 'src/abstract', 'src/1Test', 'src/record'])
    expect(() => javaTemplate('M:/project/' + name + '.java', roots, 'class')).toThrow();
});
it('uses the declared package and unambiguous top level name even for uncommitted changes', () => {
  const file = 'M:/project/source/Beacon.java';
  expect(javaQualifiedName(file, '/* package x; */ package demo . orbit; class Other {} @Test class Beacon { class B {} }')).toBe(
    'demo.orbit.Beacon',
  );
  expect(javaQualifiedName(file, '@Deprecated package primary; public @interface Example {}')).toBe('primary.Example');
  expect(javaQualifiedName(file, 'record Item(int size) {}')).toBe('Item');
  expect(() => javaQualifiedName(file, 'class A {} class B {}')).toThrow('顶层');
  expect(() => javaQualifiedName(file, '// class A {}')).toThrow('顶层');
});

it('collects the package and every top-level type for the log filter', () => {
  expect(javaDeclarations('/*package q;*/ package mod . scripts; class Outer {class Nested{}} enum Mode{} interface Tick{}')).toEqual({
    parts: ['mod', 'scripts'],
    names: ['Outer', 'Mode', 'Tick'],
  });
  expect(javaDeclarations('class NoPackage {}')).toEqual({ parts: [], names: ['NoPackage'] });
});
