import { mkdir, mkdtempDisposable, readFile, copyFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { root, component, output, resources, files, writeJson, sha256, run, javaTool, mavenArguments, versions } from './runtime.mjs';

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, cache: { type: 'string' }, verify: { type: 'boolean' } } });
const cache = values.cache ?? join(output, 'cache/maven');
if (values['dry-run']) {
  console.log(JSON.stringify({ component, output, resources, java: javaTool('java'), cache, verify: values.verify }));
} else {
  const env = { ...process.env, JAVA_HOME: process.env.AST_JDK ?? process.env.JAVA_HOME };
  // Maven embeds the POM and resource bytes. Stage LF inputs even when Git considers an older CRLF checkout clean.
  await mkdir(output, { recursive: true });
  await using project = await mkdtempDisposable(join(output, 'maven-'));
  const source = join(component, 'java');
  for (const file of [join(source, 'pom.xml'), ...(await files(join(source, 'src')))]) {
    const target = join(project.path, relative(source, file));
    await mkdir(dirname(target), { recursive: true });
    if (/\.(xml|properties|mf)$/i.test(file)) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
      await writeFile(target, text.replaceAll('\r\n', '\n'));
    } else await copyFile(file, target);
  }
  const packaged = join(project.path, 'target');
  await run(
    'maven-package',
    javaTool('java'),
    [
      ...mavenArguments(),
      '-B',
      '-ntp',
      '-Dmaven.repo.local=' + cache,
      '-Dbuild.output=' + packaged,
      '-Drevision=' + versions.engine,
      '-Danalysis.protocol=' + versions.protocol,
      '-Danalysis.java=' + versions.java,
      '-Danalysis.language=' + versions.language,
      '-Danalysis.jdt=' + versions.jdt,
      '-f',
      join(project.path, 'pom.xml'),
      'package',
    ],
    env,
  );
  /** @type {{artifacts:{path:string,url:string,bytes:number,sha256:string,bundle?:string}[]}} */
  const lock = JSON.parse((await readFile(join(resources, 'dependencies.lock.json'), 'utf8')).replaceAll('${jdt}', versions.jdt));
  const thirdParty = join(output, 'dependencies');
  await mkdir(join(thirdParty, 'lib'), { recursive: true });
  const artifacts = [];
  for (const item of lock.artifacts) {
    const data = await readFile(join(packaged, item.path));
    if (data.length !== item.bytes || sha256(data) !== item.sha256) throw new Error('Dependency differs from lock: ' + item.path);
    await writeJson(join(output, 'dependency-check.json'), { checked: artifacts.length + 1, last: item.path });
    await copyFile(join(packaged, item.path), join(thirdParty, item.path));
    artifacts.push({ path: item.path, url: item.url, bytes: item.bytes, sha256: item.sha256 });
  }
  const bundles = lock.artifacts.filter((item) => item.bundle).map((item) => item.path);
  const version =
    'jdt-' +
    versions.jdt +
    '-' +
    sha256(JSON.stringify(artifacts.map(({ path, bytes, sha256: hash }) => ({ path, bytes, sha256: hash })))).slice(0, 16);
  const dependencies = {
    version,
    protocol: versions.protocol,
    java: versions.java,
    bundles,
    files: artifacts.map(({ path, bytes, sha256: hash }) => ({ path, bytes, sha256: hash })),
  };
  await writeJson(join(thirdParty, 'engine.json'), dependencies);
  const offline = join(output, 'jdt-dependencies.zip');
  await run('dependency-archive', javaTool('jar'), [
    '--create',
    '--file',
    offline,
    '--no-manifest',
    '--date=2026-11-08T00:00:00Z',
    '-C',
    thirdParty,
    'engine.json',
    '-C',
    thirdParty,
    'lib',
  ]);
  const archive = await readFile(offline);
  const catalog = {
    version,
    protocol: versions.protocol,
    java: versions.java,
    bytes: archive.length,
    sha256: sha256(archive),
    artifacts,
    bundles,
  };
  // CI compares a private rebuild without replacing local edits or stale checked-in files.
  const destination = values.verify ? join(project.path, 'resources') : resources;
  await mkdir(destination, { recursive: true });
  for (const entry of [
    { from: 'java-analysis-' + versions.engine + '.jar', to: 'engine.jar' },
    { from: 'java-analysis-' + versions.engine + '-launcher.jar', to: 'launcher.jar' },
  ])
    await copyFile(join(packaged, entry.from), join(destination, entry.to));
  const ownFiles = await Promise.all(
    ['engine.jar', 'launcher.jar'].map(async (path) => {
      const data = await readFile(join(destination, path));
      return { path, bytes: data.length, sha256: sha256(data) };
    }),
  );
  await writeJson(join(destination, 'catalog.json'), catalog);
  await writeJson(join(destination, 'builtin.json'), {
    version: versions.engine,
    protocol: versions.protocol,
    java: versions.java,
    launcher: 'launcher.jar',
    bundle: 'engine.jar',
    decompiler: artifacts.find((item) => item.path.startsWith('lib/vineflower-'))?.path,
    framework: 'lib/org.eclipse.osgi-3.24.300.jar',
    dependencies,
    files: ownFiles,
  });
  await run('java-bytecode', javaTool('java'), [
    join(root, 'scripts/java-analysis/VerifyResources.java'),
    String(versions.java),
    destination,
    join(thirdParty, 'lib'),
  ]);
  if (values.verify) {
    const names = [...ownFiles.map((file) => file.path), 'catalog.json', 'builtin.json'];
    await run('committed-resources', 'git', ['diff', '--exit-code', 'HEAD', '--', ...names.map((name) => join(resources, name))]);
    for (const name of names) {
      const actual = await readFile(join(destination, name));
      if (!actual.equals(await readFile(join(resources, name)))) throw Error('Rebuilt Java resource differs from the repository: ' + name);
    }
  }
  await writeJson(join(output, 'reports/package.json'), {
    dependencySet: version,
    jars: artifacts.length,
    downloadBytes: artifacts.reduce((n, f) => n + f.bytes, 0),
    builtinJavaBytes: ownFiles.reduce((n, f) => n + f.bytes, 0),
    archiveBytes: (await stat(offline)).size,
  });
}
