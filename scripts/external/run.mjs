import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { TestWorkspace } from '../shared/test-workspace.mjs';
import { catalog } from './catalog.mjs';
import { changes } from './changes.mjs';
import { clients, fixture, hosts } from './clients.mjs';
import { entities } from './entities.mjs';
import { files } from './files.mjs';
import { java } from './java.mjs';
import { assertExternalExecutable, invoke, privateEnvironment } from './process.mjs';
import { pagination } from './pagination.mjs';
import { protocol } from './protocol.mjs';
import { prepareWeapons, queries } from './queries.mjs';
import { recovery } from './recovery.mjs';
import { scope } from './scope.mjs';
import { startup } from './startup.mjs';
import { transport } from './transport.mjs';

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({
  options: {
    suite: { type: 'string', default: 'startup' },
    exe: { type: 'string', default: join(root, 'src-tauri/target/release/pyxis-ad-astra.exe') },
    'dry-run': { type: 'boolean' },
  },
});
const { suite } = values;
const exe = resolve(values.exe);
if (
  ![
    'startup',
    'catalog',
    'queries',
    'changes',
    'protocol',
    'recovery',
    'java',
    'files',
    'entities',
    'scope',
    'clients',
    'hosts',
    'transport',
    'pagination',
    'all',
  ].includes(suite)
)
  throw Error('Unknown external suite: ' + suite);

/** @param {string} name @param {string | undefined} result */
function acceptance(name, result) {
  if (suite !== 'all' && suite !== name) return 'skipped';
  return result === 'passed' ? 'executed' : 'restricted';
}

/** @param {TestWorkspace} work */
async function run(work) {
  const cwd = await realpath(work.root);
  const modRoot = join(cwd, '中文 测试 Mod');
  const modId = 'external_' + randomUUID();
  const descriptor = join(modRoot, 'mod_info.json');
  const { env, directories } = await privateEnvironment(cwd);
  await mkdir(modRoot);
  const mod = { id: modId, name: '外部测试', version: '1.0.0', gameVersion: '0.98a' };
  await writeFile(descriptor, JSON.stringify(mod) + '\r\n', { flag: 'wx' });
  const paths = [cwd, ...directories, modRoot, descriptor];
  async function snapshot() {
    const entries = [];
    for (const path of paths) {
      const stats = await lstat(path, { bigint: true });
      assert.ok(stats.isFile() || stats.isDirectory(), path);
      const data = stats.isFile() ? await readFile(path) : (await readdir(path)).sort();
      entries.push({ path, ino: stats.ino, mtime: stats.mtimeNs, ctime: stats.ctimeNs, data });
    }
    return entries;
  }
  /** @type {string[]} */
  const checks = [];
  let before = await snapshot();
  /** @type {import('./process.mjs').Run} */
  const execute = async (args, options) => {
    const result = await invoke({ exe, cwd, env }, args, options);
    assert.deepEqual(await snapshot(), before, 'External inspection modified the project or private directories');
    checks.push(args.join(' '));
    return result;
  };
  if (suite === 'catalog' || suite === 'all') await catalog(execute, modRoot);
  if (suite === 'startup' || suite === 'all') {
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    await startup(execute, { modRoot, modId }, version);
  }
  /** @type {import('./process.mjs').Run} */
  const edit = async (args, options) => {
    const result = await invoke({ exe, cwd, env }, args, options);
    checks.push(args.join(' '));
    return result;
  };
  if (['queries', 'changes', 'protocol', 'all'].includes(suite)) {
    paths.push(...(await prepareWeapons(modRoot, suite === 'queries' || suite === 'all')));
    before = await snapshot();
    if (suite === 'queries' || suite === 'all') await queries(execute, modRoot);
    if (suite === 'protocol' || suite === 'all') await protocol(execute, modRoot);
    if (suite === 'changes' || suite === 'all') await changes(edit, execute, modRoot);
  }
  if (suite === 'scope' || suite === 'all') await scope(edit, cwd);
  const interruption = suite === 'recovery' || suite === 'all' ? await recovery(edit, { exe, cwd, env }) : undefined;
  if (suite === 'transport' || suite === 'all') await transport(edit, cwd);
  if (suite === 'pagination' || suite === 'all') await pagination(edit, cwd);
  if (suite === 'entities' || suite === 'all') await entities(edit, cwd);
  if (suite === 'files' || suite === 'all') await files(edit, cwd);
  const javaChecks = suite === 'java' || suite === 'all' ? await java(edit, cwd) : undefined;
  let hostChecks, clientChecks;
  if (['hosts', 'clients', 'all'].includes(suite)) {
    const project = await fixture(cwd);
    if (suite !== 'clients') hostChecks = await hosts({ exe, cwd, env }, project);
    if (suite !== 'hosts') clientChecks = await clients({ exe, cwd, env }, project);
  }
  return { checks, recovery: interruption, java: javaChecks, hosts: hostChecks, clients: clientChecks };
}

if (values['dry-run']) console.log(JSON.stringify({ suite, exe, workspaceParent: tmpdir() }));
else {
  await assertExternalExecutable(exe);
  const work = await TestWorkspace.create(tmpdir(), 'pyxis-external');
  /** @type {unknown[]} */
  const errors = [];
  let results;
  try {
    results = await run(work);
  } catch (error) {
    errors.push(error);
  }
  try {
    await work.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) throw new AggregateError(errors, 'External suite failed: ' + work.root);
  const status = {
    javaAnalysis: acceptance('java', results?.java?.analysis),
    javaBuildAndDeploy: acceptance('java', results?.java?.buildAndDeploy),
    clients: acceptance('clients', results?.clients?.result),
    hosts: acceptance('hosts', results?.hosts?.result),
  };
  const pass = !Object.values(status).includes('restricted');
  console.log(JSON.stringify({ suite, exe, ...results, acceptance: status, resourcesReleased: true, pass }));
  if (!pass) process.exitCode = 1;
}
