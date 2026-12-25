import { describe, expect, it } from 'vitest';
import { csvValidationRequest, hasCsvValidationInvalidation } from './csv-rule-context';
import { savedWriteFixture } from '@/test/fixtures/write-result';
import type { CsvValidationRequest, EntityKind } from '@/shared/types';

function request(kind: EntityKind = 'ship'): CsvValidationRequest {
  return { entities: [{ kind, id: 'sample' }], sources: [], files: [], classes: [] };
}
describe('CSV validation dependency scope', () => {
  it.each(['hullmods', 'industries', 'abilities', 'specialItems', 'submarkets', 'marketConditions'] as const)(
    'refreshes every script field in %s for file and directory changes',
    (table) => {
      const input = csvValidationRequest(table, [
        {
          rowKey: 'probe',
          isComment: false,
          data: { id: 'probe', script: 'probe.Outer$Inner', plugin: 'probe.Outer$Inner', ai: 'probe.Outer$Inner' },
        },
      ]);
      for (const source of ['mod', 'reference', 'core'] as const)
        for (const relPath of ['probe/Outer.java', 'src/probe/Outer.java', 'probe/Outer$Inner.class', 'probe', 'src/probe']) {
          const scope = savedWriteFixture().invalidation;
          scope.resources = [{ source, relPath }];
          expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
        }
    },
  );
  it.each(['mod', 'core', 'reference'] as const)('requests both hull types and refreshes descriptions for %s skin changes', (source) => {
    const input = csvValidationRequest(
      'descriptions',
      ['first', 'second'].map((rowKey) => ({
        rowKey,
        isComment: false,
        data: { id: 'sample', type: 'SHIP' },
      })),
    );
    expect(input.entities).toEqual([
      { kind: 'ship', id: 'sample' },
      { kind: 'skin', id: 'sample' },
    ]);
    const scope = savedWriteFixture().invalidation;
    scope.entities = [{ kind: 'skin', id: 'sample' }];
    scope.resources = [{ source, relPath: 'data/hulls/skins/sample.skin' }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
  });
  it.each(['mod_info.json', 'data/hulls/ship_data.csv', 'graphics/unrelated.png'])(
    'retains spec validation when %s changes independently',
    (relPath) => {
      const scope = savedWriteFixture().invalidation;
      scope.entities = relPath.endsWith('.csv') ? [{ kind: 'ship', id: null }] : [];
      scope.resources = [{ source: 'mod', relPath }];
      expect(hasCsvValidationInvalidation(scope, request())).toBe(false);
    },
  );
  it.each([
    ['ship', 'ship', 'data/hulls/sample.ship'],
    ['weapon', 'projectile', 'data/weapons/proj/sample.proj'],
    ['variant', 'skin', 'data/hulls/skins/sample.skin'],
  ] as const)('refreshes %s validation for its %s dependency', (kind, dependency, relPath) => {
    const scope = savedWriteFixture().invalidation;
    scope.entities = [{ kind: dependency, id: 'sample' }];
    scope.resources = [{ source: 'mod', relPath }];
    expect(hasCsvValidationInvalidation(scope, request(kind))).toBe(true);
  });
  it('retains a local variant across unrelated saves and follows renames, wildcard and layer changes', () => {
    const input = request('variant');
    const scope = savedWriteFixture().invalidation;
    scope.entities = [{ kind: 'variant', id: 'other' }];
    scope.resources = [{ source: 'mod', relPath: 'data/variants/other.variant' }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(false);
    for (const source of ['core', 'reference'] as const) {
      scope.resources = [{ source, relPath: 'data/variants/other.variant' }];
      expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
    }
    scope.resources = [{ source: 'mod', relPath: 'data/variants/other.variant' }];
    scope.entities.push({ kind: 'variant', id: 'sample' });
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
    scope.entities = [{ kind: 'variant', id: null }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
  });
  it.each([
    ['variant', 'ship', 'data/hulls/hull.ship'],
    ['variant', 'skin', 'data/hulls/skins/hull.skin'],
    ['skin', 'ship', 'data/hulls/hull.ship'],
    ['weapon', 'projectile', 'data/weapons/proj/shot.proj'],
  ] as const)('follows indirect %s dependencies when %s has a different ID', (kind, dependency, relPath) => {
    const scope = savedWriteFixture().invalidation;
    scope.entities = [{ kind: dependency, id: 'different' }];
    scope.resources = [{ source: 'mod', relPath }];
    expect(hasCsvValidationInvalidation(scope, request(kind))).toBe(true);
  });
  it('shares config and catalog scope matching with field options', () => {
    const scope = savedWriteFixture().invalidation;
    const input = request();
    input.sources = ['config:hullStyles'];
    scope.resources = [{ source: 'core', relPath: 'data/config/engine_styles.json' }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(false);
    scope.resources = [{ source: 'mod', relPath: 'data/config' }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
    scope.resources = [];
    input.sources = ['csv:ships.id'];
    scope.queryScopes = [{ kind: 'csv-source-options', table: 'ships', source: 'csv:ships.name', entity: null, resource: null }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(false);
    scope.queryScopes = [{ kind: 'csv-source-options', table: null, source: 'csv:ships.id', entity: null, resource: null }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
    scope.queryScopes = [];
    input.sources = [];
    scope.session = true;
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
  });
  it('refreshes matching source catalogs, image paths and script archives', () => {
    const scope = savedWriteFixture().invalidation;
    const input = request();
    input.sources = ['csv:shipSystems.id'];
    scope.queryScopes = [{ kind: 'csv-source-options', table: 'shipSystems', source: null, entity: null, resource: null }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
    scope.queryScopes = [];
    input.files = ['graphics/sample.png'];
    scope.resources = [{ source: 'mod', relPath: 'graphics' }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
    input.files = [];
    input.classes = ['sample.Script'];
    scope.resources = [{ source: 'mod', relPath: 'jars/sample.jar' }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
    scope.resources = [{ source: 'mod', relPath: 'mod_info.json' }];
    expect(hasCsvValidationInvalidation(scope, input)).toBe(true);
  });
});
