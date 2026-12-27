import assert from 'node:assert/strict';
import { basename, join } from 'node:path';

const version = '2026-07-28';
const protocolKey = 'io.modelcontextprotocol/protocolVersion';
const clientKey = 'io.modelcontextprotocol/clientCapabilities';
const serverKey = 'io.modelcontextprotocol/serverInfo';
const clientInfo = { name: 'pyxis-external-tests', version: '1' };
const metadata = { [protocolKey]: version, [clientKey]: {} };
const detail = { name: 'entity_get', arguments: { kind: 'weapon', ids: ['atlas'], fields: ['OPs'] } };
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };

/** @typedef {import('./process.mjs').Run} Run */
/** @param {number|string} id @param {string} method @param {unknown} [params] */
function request(id, method, params) {
  return { jsonrpc: '2.0', id, method, params };
}

/** @param {number|string} id @param {string} method @param {object} [params] */
function modern(id, method, params = {}) {
  return request(id, method, { _meta: metadata, ...params });
}

/** @param {number|string} requestId @param {unknown} [reason] */
function cancel(requestId, reason) {
  return { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } };
}

/** @param {Run} run @param {string} modRoot @param {object[]} messages @param {string} [access] */
async function pipe(run, modRoot, messages, access = 'read') {
  const rawInput = Buffer.concat(messages.map((body) => (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body) + '\r\n'))));
  const stdout = await run(['mcp', 'stdio', '--project', modRoot, '--access', access], { rawInput });
  const lines = stdout.split('\n');
  assert.equal(lines.pop(), '', 'Missing MCP newline');
  return lines.map((line) => {
    const body = JSON.parse(line);
    assert.equal(body.jsonrpc, '2.0');
    assert.notEqual('result' in body, 'error' in body);
    if (body.error) assert.ok(body.error.message.trim());
    return body;
  });
}

/** @param {Run} run @param {string} modRoot */
async function discovery(run, modRoot) {
  const replies = await pipe(run, modRoot, [
    modern('inline', 'tools/call', detail),
    modern(1, 'server/discover', { _meta: { ...metadata, 'io.modelcontextprotocol/clientInfo': clientInfo } }),
    modern('1', 'tools/list'),
    modern(2, 'ping'),
    modern(3, 'tools/call', { name: 'entity_get', arguments: {} }),
    modern(4, 'server/discover', { _meta: { ...metadata, [protocolKey]: '2099-01-01' } }),
    request(5, 'server/discover'),
    modern(6, 'tools/list', { _meta: { [protocolKey]: version } }),
    modern(7, 'tools/list', { _meta: { [clientKey]: {} } }),
    modern(8, 'tools/list', { _meta: { ...metadata, [clientKey]: [] } }),
    modern(9, 'tools/list', { _meta: { ...metadata, 'io.modelcontextprotocol/clientInfo': { name: 'missing-version' } } }),
    modern(10, 'tools/list', { cursor: 'unissued' }),
    modern(11, 'tools/call', { name: 'project_inspect', arguments: [] }),
    modern(12, 'tools/call', { name: 'change_apply' }),
    modern(13, 'unknown'),
    modern(14, 'tools/call', { name: 'project_inspect' }),
  ]);
  assert.deepEqual(
    replies.map((reply) => reply.id),
    ['inline', 1, '1', 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
  );
  const [read, discover, list, unsupportedPing, invalid, unsupported] = replies;
  assert.equal(unsupportedPing.error?.code, -32601, 'The modern protocol removed ping');
  assert.equal(read.result.structuredContent.records[0].fields.OPs, '6');
  assert.deepEqual(discover.result.capabilities, { tools: {} });
  assert.ok(discover.result.supportedVersions.includes(version));
  for (const { result } of [discover, list]) {
    assert.equal(result.cacheScope, 'private');
    assert.equal(result.ttlMs, 0);
  }
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.ok(!['change_plan', 'change_apply', 'java_build', 'java_deploy'].includes(tool.name));
  }
  assert.ok(list.result.tools.some((/** @type {{name:string}} */ tool) => tool.name === detail.name));
  assert.equal(invalid.result.isError, true);
  assert.ok(invalid.result.structuredContent.code);
  assert.equal(unsupported.error.code, -32022);
  assert.equal(unsupported.error.data.requested, '2099-01-01');
  assert.deepEqual(unsupported.error.data.supported, discover.result.supportedVersions);
  for (const reply of replies.slice(6, 14)) assert.equal(reply.error?.code, -32602, 'Invalid params for ' + reply.id);
  assert.equal(replies[14].error.code, -32601);
  assert.equal(replies[15].result.structuredContent.access, 'read');
  for (const { result } of replies.filter((reply) => reply.result)) {
    assert.equal(result.resultType, 'complete');
    assert.equal(result._meta[serverKey].name, 'pyxis-ad-astra');
    assert.ok(result._meta[serverKey].version);
    if (result.content) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
}

/** @param {Run} run @param {string} modRoot */
async function legacy(run, modRoot) {
  for (const protocolVersion of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2099-01-01']) {
    const params = { protocolVersion, capabilities: {}, clientInfo };
    const replies = await pipe(run, modRoot, [
      request(0, 'initialize', { protocolVersion }),
      request(1, 'initialize', params),
      cancel(1),
      request(2, 'ping'),
      { ...initialized, params: false },
      request(3, 'tools/list'),
      initialized,
      request(4, 'initialize', params),
      request(5, 'tools/list'),
      request(6, 'tools/call', detail),
      request(7, 'tools/list', null),
      request(8, 'tools/call', { name: detail.name, arguments: null }),
      request(9, 'tools/list', { _meta: [] }),
      request(10, 'ping'),
    ]);
    assert.deepEqual(
      replies.map((reply) => reply.id),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    assert.equal(replies[0].error.code, -32602);
    assert.equal(replies[1].result.protocolVersion, protocolVersion === '2099-01-01' ? '2025-11-25' : protocolVersion);
    assert.deepEqual(replies[2].result, {});
    assert.equal(replies[3].error.code, -32600);
    assert.equal(replies[4].error.code, -32600);
    assert.ok(replies[5].result.tools.length);
    assert.equal(replies[6].result.structuredContent.records[0].fields.OPs, '6');
    for (const reply of replies.slice(7, 10)) assert.equal(reply.error.code, -32602);
    assert.deepEqual(replies[10].result, {});
  }
  await run(['mcp', '--project', modRoot], {
    async mcp({ request }) {
      assert.deepEqual((await request('1', 'ping', {})).result, {});
      assert.equal((await request('1', 'ping', {})).error.code, -32600);
      for (let i = 0; i < 2000; i++) {
        const reply = await request(787, 'server/discover', { _meta: metadata });
        assert.equal(reply.error, undefined, 'Sequential request ' + i + ' failed: ' + JSON.stringify(reply.error));
        assert.equal(reply.result.resultType, 'complete');
      }
    },
  });
}

/** @param {Run} run @param {string} modRoot */
async function frames(run, modRoot) {
  const limit = 8 * 1024 * 1024;
  const padded = JSON.stringify(modern(3, 'server/discover')).padEnd(limit, ' ');
  const replies = await pipe(run, modRoot, [
    Buffer.from('{\n'),
    Buffer.from([0xff, 10]),
    [],
    { jsonrpc: '2.0', id: false, method: 'ping' },
    { jsonrpc: '2.0', id: null, method: 'ping' },
    request(1.1, 'ping'),
    Buffer.from(padded + '\r\n'),
    Buffer.from(padded + ' extra\n'),
    modern(4, 'server/discover'),
  ]);
  assert.deepEqual(
    replies.map((reply) => reply.error?.code),
    [-32700, -32700, -32600, -32600, -32600, -32600, undefined, -32700, undefined],
  );
  for (const message of replies.slice(0, 6)) assert.ok(!('id' in message), 'An invalid ID must be omitted from MCP errors');
  assert.deepEqual(
    replies.filter((reply) => reply.result).map((reply) => reply.id),
    [3, 4],
  );
  const [failure] = await pipe(run, join(modRoot, 'private-missing-folder'), [modern('failure', 'tools/call', detail)]);
  assert.equal(failure.result.isError, true);
  assert.ok(failure.result.structuredContent.code);
  for (const secret of [basename(modRoot), 'private-missing-folder']) assert.ok(!JSON.stringify(failure).includes(secret));
}

/** @param {Run} run @param {string} modRoot */
async function disconnect(run, modRoot) {
  const input = { operations: [{ operation: 'set_field', kind: 'weapon', id: 'atlas', field: 'OPs', expected: 6, value: 8 }] };
  const plan = JSON.parse(await run(['cli', 'change', 'plan', '--project', modRoot, '--stdin', '--json'], { input }));
  const write = { name: 'change_apply', arguments: { ...input, planId: plan.planId } };
  // The first read opens a project while the reader observes the queued calls, cancellation and EOF.
  const replies = await pipe(
    run,
    modRoot,
    [
      modern('open', 'tools/call', detail),
      modern(7, 'tools/call', detail),
      modern('7', 'tools/call', detail),
      cancel(7),
      cancel('7', false),
      cancel('future'),
      modern('future', 'tools/call', detail),
      modern('cancelled', 'tools/call', write),
      cancel('cancelled', 'test'),
      modern('eof', 'tools/call', write),
      modern('read', 'tools/call', detail),
    ],
    'apply',
  );
  assert.deepEqual(
    replies.map((reply) => reply.id),
    ['open', '7', 'future', 'read'],
  );
  for (const reply of replies) assert.equal(reply.result.structuredContent.records[0].fields.OPs, '6');
  // A backlog must not keep the reader from observing a disconnect until after a queued write.
  const backlog = Array.from({ length: 32 }, (_, index) => modern(index, 'tools/call', detail));
  const queued = await pipe(
    run,
    modRoot,
    [modern('open', 'tools/call', detail), modern('pending', 'tools/call', write), ...backlog],
    'apply',
  );
  const reads = queued.filter((reply) => reply.id !== 'pending');
  assert.deepEqual(
    reads.map((reply) => reply.id),
    ['open', ...backlog.map((call) => call.id)],
  );
  for (const reply of reads) assert.equal(reply.result.structuredContent.records[0].fields.OPs, '6');
  for (const reply of queued.filter((entry) => entry.id === 'pending')) assert.equal(reply.error.code, -32603);
}

/** @param {Run} run @param {string} modRoot */
export async function protocol(run, modRoot) {
  /** @type {unknown[]} */
  const errors = [];
  for (const verify of [discovery, legacy, frames, disconnect]) {
    try {
      await verify(run, modRoot);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'MCP protocol checks failed');
}
