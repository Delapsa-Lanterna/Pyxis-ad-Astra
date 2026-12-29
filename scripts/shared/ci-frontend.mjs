import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileHash } from './test-output.mjs';

// Both Tauri builds still run the process guard and version synchronization.
// The Windows build job already typechecked and bundled these exact bytes.
export const preparedConfig = JSON.stringify({
  build: { beforeBuildCommand: 'node scripts/prepare-build.mjs && npm run version && node scripts/shared/ci-frontend.mjs verify' },
});

async function digest() {
  const revision = process.env.GITHUB_SHA;
  if (!revision || !/^[0-9a-f]{40}$/.test(revision)) throw Error('Expected the current Git revision');
  const directory = 'dist';
  if (!(await lstat(directory)).isDirectory()) throw Error('Expected a frontend directory');
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw Error('Unexpected frontend entry: ' + entry.name);
    files.push(join(entry.parentPath, entry.name));
  }
  if (!files.includes(join(directory, 'index.html'))) throw Error('Missing dist/index.html');
  const hash = createHash('sha256').update(revision);
  for (const file of files.sort()) {
    const name = relative(directory, file).split(sep).join('/');
    hash.update(JSON.stringify([name, await fileHash(file)]));
  }
  return hash.digest('hex');
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== 'hash' && mode !== 'verify') throw Error('Expected hash or verify');
  const actual = await digest();
  if (mode === 'verify' && process.env.PYXIS_FRONTEND_SHA256 !== actual)
    throw Error('Frontend contents or revision changed before packaging');
  console.log(actual);
}
