import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { shellPrelude, windowsShellEnvironment } from '../shared/test-shell.mjs';
import { invoke } from './process.mjs';

/** @typedef {import('./process.mjs').Launch} Launch */
const request = { kind: 'weapon', ids: ['w'], fields: ['id', 'name', 'OPs'] };
const path = 'data/weapons/weapon_data.csv';
const original = 'name,id,OPs\r\n冲量 🌠,w,8\r\n';

/** @param {string} cwd */
export async function fixture(cwd) {
  const project = join(cwd, '协议 验收 🌠');
  const table = join(project, path);
  await mkdir(dirname(table), { recursive: true });
  const descriptor = { id: 'external_clients', name: '测试 🌠', version: '1.0.0', gameVersion: '0.98a' };
  await writeFile(join(project, 'mod_info.json'), JSON.stringify(descriptor), { flag: 'wx' });
  await writeFile(table, original, { flag: 'wx' });
  return project;
}

/** @param {string} sdkRoot @param {string} api @param {string} transport */
async function loadClient(sdkRoot, api, transport) {
  const resolver = createRequire(resolve(sdkRoot, 'package.json'));
  const { Client } = await import(pathToFileURL(resolver.resolve(api)).href);
  const { StdioClientTransport } = await import(pathToFileURL(resolver.resolve(transport)).href);
  return { Client, StdioClientTransport };
}

/** @param {Launch} launch @param {string} project @param {string} [sdkRoot] */
export async function clients({ exe, cwd, env }, project, sdkRoot = process.env.PYXIS_MCP_SDK_ROOT) {
  const packages = /** @type {const} */ (['@modelcontextprotocol/sdk', '@modelcontextprotocol/client']);
  if (!sdkRoot || !packages.every((name) => existsSync(join(sdkRoot, 'node_modules', name, 'package.json'))))
    return { result: 'missing-sdk' };
  const versions = [];
  for (const [index, name] of packages.entries()) {
    const manifest = JSON.parse(await readFile(join(sdkRoot, 'node_modules', name, 'package.json'), 'utf8'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version.split('.')[0], String(index + 1));
    versions.push(name + '@' + manifest.version);
  }
  const legacy = await loadClient(sdkRoot, packages[0] + '/client/index.js', packages[0] + '/client/stdio.js');
  const modern = await loadClient(sdkRoot, packages[1], packages[1] + '/stdio');
  const operations = [{ operation: 'set_field', kind: 'weapon', id: 'w', field: 'OPs', expected: '8', value: '9' }];
  const table = join(project, path);
  let handoff = '';
  for (const [sdk, access] of /** @type {const} */ ([
    [legacy, 'propose'],
    [modern, 'apply'],
  ])) {
    const options = sdk === modern ? { versionNegotiation: { mode: 'auto' } } : {};
    const client = new sdk.Client({ name: 'pyxis-acceptance', version: '1.0.0' }, options);
    const transport = new sdk.StdioClientTransport({
      command: exe,
      args: ['mcp', '--project', project, '--access', access],
      cwd,
      env,
      stderr: 'inherit',
    });
    /** @param {string} name @param {object} input */
    async function call(name, input) {
      const response = await client.callTool({ name, arguments: input });
      assert.ok(!response.isError && response.structuredContent, JSON.stringify(response));
      return response.structuredContent;
    }
    try {
      await client.connect(transport);
      const names = new Set();
      /** @type {string | undefined} */
      let cursor;
      do {
        /** @type {{tools:{name:string}[],nextCursor?:string}} */
        const page = await client.listTools({ cursor });
        for (const tool of page.tools) names.add(tool.name);
        cursor = page.nextCursor;
      } while (cursor);
      for (const name of ['entity_get', 'change_plan', 'change_verify']) assert.ok(names.has(name), name);
      assert.equal(names.has('change_apply'), access === 'apply');
      assert.ok(names.has('recovery_status'));
      assert.equal(names.has('recovery_acknowledge'), access === 'apply');
      assert.ok(!names.has('java_build') && !names.has('java_deploy'));
      assert.deepEqual(await call('recovery_status', {}), { pending: false });
      const current = (await call('entity_get', request)).records[0].fields;
      assert.equal(current.name, '冲量 🌠');
      assert.equal(current.OPs, '8');
      if (access === 'propose') {
        const proposal = await call('change_plan', { operations });
        assert.match(proposal.planId, /^[a-f0-9]{64}$/);
        assert.deepEqual(proposal.changes, [
          { operation: 'set_field', kind: 'weapon', id: 'w', field: 'OPs', before: '8', after: '9', path },
        ]);
        handoff = JSON.stringify({ planId: proposal.planId, operations });
      } else {
        const reviewed = JSON.parse(handoff);
        const receipt = await call('change_apply', reviewed);
        assert.equal(receipt.planId, reviewed.planId);
        assert.equal(receipt.committed, true);
        assert.equal(receipt.verified, true);
        assert.equal((await call('change_verify', { files: receipt.files })).verified, true);
        assert.equal((await call('entity_get', request)).records[0].fields.OPs, '9');
      }
    } finally {
      await client.close();
    }
    assert.equal(await readFile(table, 'utf8'), access === 'propose' ? original : original.replace(',8\r\n', ',9\r\n'));
  }
  return { result: 'passed', versions };
}

/** @param {Launch} launch @param {string} project */
export async function hosts({ exe, cwd, env }, project) {
  const executable = 'cli entity get --project';
  const options = '--access read --json --stdin';
  const command = ['"' + exe + '"', executable, '"' + project + '"', options].join(' ');
  const shell = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    (await shellPrelude()) +
      ';' +
      '$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);' +
      // Windows PowerShell can start in PSHOME when the working directory contains brackets.
      'Set-Location -LiteralPath $env:PYXIS_CWD -ErrorAction Stop;' +
      '[Console]::In.ReadToEnd() | & $env:PYXIS_EXE ' +
      executable +
      ' $env:PYXIS_PROJECT ' +
      options +
      ' | Write-Output; exit $LASTEXITCODE',
  ];
  const args = [...executable.split(' '), project, ...options.split(' ')];
  /** @type {[string,string,string[]][]} */
  const cases = [
    [
      'node',
      process.execPath,
      [
        '-e',
        "require('node:child_process').execFileSync(process.argv[1],process.argv.slice(2),{stdio:'inherit',windowsHide:true})",
        exe,
        ...args,
      ],
    ],
    [
      'python',
      'python.exe',
      [
        '-I',
        '-X',
        'utf8',
        '-c',
        // A GUI-subsystem child needs explicit streams when Python closes inherited handles.
        'import sys,subprocess;sys.exit(subprocess.call(sys.argv[1:],stdin=sys.stdin.buffer,stdout=sys.stdout.buffer,stderr=sys.stderr.buffer))',
        exe,
        ...args,
      ],
    ],
    ['powershell', 'powershell.exe', shell],
    ['pwsh', 'pwsh.exe', shell],
    ['cmd', 'cmd.exe', ['/d', '/s', '/c', '%PYXIS_COMMAND%']],
  ];
  const executed = [],
    missing = [];
  const directories = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const environment = { ...env, PATHEXT: '.EXE', PYXIS_EXE: exe, PYXIS_PROJECT: project, PYXIS_COMMAND: command };
  for (const [name, binary, parameters] of cases) {
    const host = name === 'node' ? binary : directories.map((directory) => join(directory, binary)).find((file) => existsSync(file));
    if (!host) {
      missing.push(name);
      continue;
    }
    const hostEnv =
      name === 'powershell' || name === 'pwsh'
        ? { ...environment, ...(await windowsShellEnvironment(cwd, dirname(host))), PYXIS_CWD: cwd }
        : environment;
    const response = JSON.parse(await invoke({ exe: host, cwd, env: hostEnv }, parameters, { input: request }));
    assert.equal(response.records.length, 1, name);
    assert.deepEqual(response.records[0].fields, { id: 'w', name: '冲量 🌠', OPs: '8' }, name);
    executed.push(name);
  }
  assert.equal(await readFile(join(project, path), 'utf8'), original);
  return { result: missing.length ? 'missing-host' : 'passed', executed, missing };
}
