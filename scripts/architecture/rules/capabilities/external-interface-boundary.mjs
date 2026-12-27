import { defineRule } from '../../diagnostics.mjs';
import { externalEffect } from '../../facts/effects.mjs';
import { modulePartsFromRel } from '../../facts/rust-crate-paths.mjs';
import { rustLayer } from '../../facts/rust-classify.mjs';

const root = 'src-tauri/src/external/';

export const externalInterfaceBoundaryRule = defineRule(
  'external-interface-boundary',
  '.zcode/modules/static-checks.md#规范',
  import.meta.url,
  (context, report) => {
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
