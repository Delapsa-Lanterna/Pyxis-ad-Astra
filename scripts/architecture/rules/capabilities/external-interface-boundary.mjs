import { defineRule } from '../../diagnostics.mjs';
import { specFile } from '../../facts/classify.mjs';
import { policyPosition } from '../../facts/command-contract.mjs';
import { externalEffect } from '../../facts/effects.mjs';
import { externalRegistrations } from '../../facts/rust.mjs';
import { modulePartsFromRel } from '../../facts/rust-crate-paths.mjs';
import { rustLayer } from '../../facts/rust-classify.mjs';
import { commandOwners, saveActionOwners } from './command-policy.mjs';
import { coverage, sharedTools } from './external-policy.mjs';

const root = 'src-tauri/src/external/';
const policies = 'scripts/architecture/rules/capabilities/';
const policy = policies + 'external-policy.mjs';

/** @param {import('../../facts/context.mjs').ArchitectureContext} context @param {import('../../diagnostics.mjs').Report} report */
function checkCoverage(context, report) {
  const commands = policies + 'command-policy.mjs';
  const expected = 'desktop, CLI and MCP applicability';
  /** @param {string} file @param {string} symbol @param {string} reason @param {string} expectation @param {string} [target] */
  function issue(file, symbol, reason, expectation, target = policy) {
    report({ rel: file }, policyPosition(context.byPath.get(file), symbol), reason, { symbol, expected: expectation, target });
  }
  for (const [entries, key] of /** @type {const} */ ([
    [commandOwners, 'commands'],
    [saveActionOwners, 'saves'],
  ])) {
    const declared = new Set(Object.values(entries).flat());
    for (const row of coverage)
      for (const symbol of row[key] ?? []) {
        if (!declared.delete(symbol))
          issue(policy, symbol, 'coverage requires one registered desktop action', 'unique desktop action', commands);
      }
    for (const symbol of declared) issue(commands, symbol, 'desktop action has no coverage decision', expected);
  }
  for (const row of coverage) {
    const external = Boolean(row.tools?.length || row.operations?.length);
    if (external === Boolean(row.exception?.trim()) || external !== Boolean(row.external))
      issue(policy, row.area, 'each area requires external coverage or a specific desktop exception', expected);
    const tests = [row.desktop, ...(row.external ? [row.external] : [])];
    for (const target of tests) {
      const valid =
        target === row.desktop ? specFile(target) || target.startsWith('scripts/desktop/cases/') : target.startsWith('scripts/external/');
      if (!valid || !context.paths.has(target))
        issue(policy, row.area, 'capability coverage must identify an existing test', 'representative test', target);
    }
  }
  const registered = new Set();
  for (const file of context.rust) {
    if (!file.rel.startsWith(root)) continue;
    for (const item of externalRegistrations(file)) {
      if (!item.name || !sharedTools.includes(item.name) || registered.has(item.name)) {
        report(file, item, 'shared tools require unique literal names in the capability contract', {
          symbol: item.name ?? 'dynamic',
          target: policy,
          expected,
        });
      } else registered.add(item.name);
    }
  }
  for (const name of sharedTools)
    if (!registered.delete(name))
      issue(policy, name, 'coverage refers to a missing or repeated tool', 'registered shared tool', root + 'catalog.rs');
}

export const externalInterfaceBoundaryRule = defineRule(
  'external-interface-boundary',
  '.zcode/modules/static-checks.md#规范',
  import.meta.url,
  (context, report) => {
    if (context.byPath.has(root + 'catalog.rs') || context.byPath.has(policy)) checkCoverage(context, report);
    const protocols = new Map(['cli', 'mcp'].map((name) => [name, new Set(['capabilities', 'execute'])]));
    for (const file of context.rust) {
      if (rustLayer(file.rel) !== 'external') continue;
      const protocol = modulePartsFromRel(file.rel)[1];
      const required = protocol && protocols.get(protocol);
      if (required) {
        const service = file.rust.references.find((edge) => edge.path[0] === 'services');
        if (service)
          report(file, service, 'protocol handlers must delegate business operations to shared execution', {
            target: 'crate::' + service.target.join('::'),
            expected: 'external::execute',
          });
      }
      const writes = new Set();
      for (const call of file.rust.calls) {
        // An imported name alone cannot establish that a protocol uses the common registry.
        if (required && call.target.startsWith('external::')) required.delete(call.target.slice('external::'.length));
        // Builders can grant write access before a later method selects the destination.
        if (
          externalEffect(call.target) === 'write' ||
          /^(?:std|tokio)::fs::(?:OpenOptions::|DirBuilder::|File::options)/.test(call.target)
        ) {
          writes.add(call.target);
          report(file, call, 'external interfaces must delegate file writes to business services', {
            target: call.target,
            symbol: call.name,
            expected: 'business service',
          });
        }
      }
      // Generic instantiations and callbacks can retain the write capability without a direct call.
      for (const edge of file.rust.references) {
        const target = edge.target.join('::');
        if (writes.has(target) || externalEffect(target) !== 'write') continue;
        writes.add(target);
        report(file, edge, 'external interfaces must delegate file writes to business services', { target, expected: 'business service' });
      }
    }
    for (const [protocol, required] of protocols) {
      const file = context.byPath.get(root + protocol + '.rs') ?? context.byPath.get(root + protocol + '/mod.rs');
      if (!file) {
        const entry = context.byPath.get(root + 'mod.rs');
        if (entry)
          report(entry, { line: 1, column: 1 }, 'shared execution requires both CLI and MCP adapters', {
            symbol: protocol,
            target: root + protocol + '.rs',
            expected: 'protocol adapter',
          });
        continue;
      }
      for (const symbol of required)
        report(file, file.rust.functions[0] ?? { line: 1, column: 1 }, 'protocol must call the shared ' + symbol + ' function', {
          target: root + 'mod.rs',
          symbol,
          expected: 'external::' + symbol,
        });
    }
  },
);
