import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverage, sharedOperations, sharedTools } from './external-policy.mjs';

test('inspection decisions point to the suites exercising each client contract', () => {
  for (const [name, suite] of /** @type {const} */ ([
    ['change_inspect', 'changes'],
    ['config_inspect', 'scope'],
  ])) {
    const row = coverage.find((entry) => entry.tools?.includes(name));
    assert.ok(row, name);
    assert.equal(row.external, 'scripts/external/' + suite + '.mjs');
    assert.ok(row.desktop);
    assert.equal(row.exception, undefined);
  }
});

test('each capability and typed operation has a single explicit decision', () => {
  for (const values of [coverage.map((row) => row.area), sharedTools, sharedOperations]) {
    assert.ok(values.length);
    assert.equal(new Set(values).size, values.length);
  }
  for (const row of coverage) {
    assert.ok(row.tools?.length || row.operations?.length || row.commands?.length || row.saves?.length, row.area);
    assert.equal(Boolean(row.external), !row.exception?.trim(), row.area);
  }
});
