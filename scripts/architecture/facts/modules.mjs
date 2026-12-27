import { pairedSourcePaths } from '../../shared/files.mjs';
import { stripRustCommentsAndStrings } from '../../shared/rust-source.mjs';
import { posix } from 'node:path';
/** @typedef {{path: string, group: string, line: number}} ModuleReference */
/** @typedef {{lines: string[], headings: {name: string, index: number}[], references: ModuleReference[], styleLines: number[]}} ModuleFacts */

/** @param {string} text @returns {ModuleFacts} */
export function moduleFacts(text) {
  const lines = text.split(/\r?\n/);
  const headings = [];
  const references = [];
  const styleLines = [];
  let section = '';
  let group = '';
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('## ')) {
      section = line.slice(3);
      group = '';
      headings.push({ name: section, index });
    } else if (line.startsWith('### ')) group = line.slice(4);
    if (/\bcss\b/i.test(line)) styleLines.push(index + 1);
    const reference = section === '参考' ? /^- `([^`]+)`：/.exec(line) : null;
    if (reference) references.push({ path: /** @type {string} */ (reference[1]), group, line: index + 1 });
  }
  return { lines, headings, references, styleLines };
}

const MODULE_DIRECTORY = '.zcode/modules/';
const MODULE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

// Integration suites span several files. Inherit the owner of the entry they exercise.
const suiteSources = new Map([
  ['src/app/components/immersive/ImmersiveRenderers.spec.ts', 'src/app/components/immersive/immersive-render-context.ts'],
  ['src/domain/spec-editor/spec-normalization.spec.ts', 'src/domain/spec-editor/spec-fields.ts'],
  ['src/orchestrators/csv-validation.orchestrator.spec.ts', 'src/orchestrators/csv-save.orchestrator.ts'],
  ['src/orchestrators/workspace-opening-lifecycle.spec.ts', 'src/orchestrators/workspace-opening.orchestrator.ts'],
  ['src/orchestrators/workspace-opening-navigation.spec.ts', 'src/orchestrators/workspace-opening.orchestrator.ts'],
  ['src/services/application-commands.spec.ts', 'src-tauri/src/commands/mod.rs'],
  ['src/services/persistence-commands.spec.ts', 'src-tauri/src/commands/mod.rs'],
  ['src/services/reading-commands.spec.ts', 'src-tauri/src/commands/mod.rs'],
  ['src/services/resource-media-query.spec.ts', 'src/services/resource-media.service.ts'],
  ['src/services/session-query-invalidation.spec.ts', 'src/services/query-cache.service.ts'],
  ['src-tauri/src/services/project/performance_retained_tests.rs', 'src-tauri/src/services/project/performance.rs'],
  ['src-tauri/src/services/project/write/csv_first_save_tests.rs', 'src-tauri/src/services/project/write/csv_patch.rs'],
  ['src-tauri/src/services/project/write/joint_skin_tests.rs', 'src-tauri/src/services/project/write/joint_edit.rs'],
  ['src-tauri/src/services/schema_tests.rs', 'src-tauri/src/domain/schema.rs'],
]);

/** @param {readonly {rel:string,text?:string}[]} files */
function rustTestDeclarations(files) {
  const sources = new Map();
  for (const { rel, text } of files) {
    if (!rel.endsWith('.rs') || !text?.includes('mod ') || !text.includes('test')) continue;
    const code = stripRustCommentsAndStrings(text);
    for (const match of code.matchAll(/((?:#\s*\[[^\]]*\]\s*)*)\bmod\s+(\w+)\s*;/g)) {
      const attribute = /#\s*\[\s*path\s*=\s*\]/.exec(match[1] ?? '');
      let testFile;
      if (attribute) {
        const offset = match.index + attribute.index;
        const path = /"([^"]+)"/.exec(text.slice(offset, offset + attribute[0].length))?.[1];
        if (path) testFile = posix.join(posix.dirname(rel), path);
      } else {
        const directory = /\/(?:mod|lib|main)\.rs$/.test(rel) ? posix.dirname(rel) : rel.slice(0, -3);
        testFile = posix.join(directory, match[2] + '.rs');
      }
      if (testFile && /(?:\/|_)tests?\.rs$/.test(testFile)) sources.set(testFile, rel);
    }
  }
  return sources;
}

/** @param {readonly {rel: string, document: ModuleFacts, text?:string}[]} files @param {ReadonlySet<string>} paths
 * @returns {{descendants:Map<string,string[]>,index:Map<string,{title:string,line:number}>,shared:Set<string>,owners:Map<string,string>,ownershipReferences:{rel:string,file:string,line:number,path:string}[],failures:import('../../shared/frontend-source.mjs').SourceFailure[]}} */
export function moduleMapFacts(files, paths) {
  /** @type {Map<string, string[]>} */
  const descendants = new Map();
  for (const path of paths) {
    const rel = path.replace(/\/$/, '');
    const parts = rel.split('/');
    for (let length = 1; length <= parts.length; length++) {
      const parent = parts.slice(0, length).join('/');
      const children = descendants.get(parent) ?? [];
      children.push(rel);
      descendants.set(parent, children);
    }
  }
  const map = files.find((file) => file.rel === '.zcode/module-map.md');
  /** @type {import('../../shared/frontend-source.mjs').SourceFailure[]} */
  const failures = [];
  /** @param {number} line @param {string} message */
  const report = (line, message) => failures.push({ line, column: 1, message });
  if (!map)
    return {
      descendants,
      index: new Map(),
      shared: new Set(),
      owners: new Map(),
      ownershipReferences: [],
      failures: [{ line: 1, column: 1, message: 'module map index file is missing' }],
    };
  const index = readModuleIndex(map, report);
  const shared = readSharedPaths(map, paths, report);
  const ownershipReferences = readOwnershipReferences(files, descendants);
  const owners = new Map(ownershipReferences.filter(({ rel }) => !shared.has(rel)).map(({ rel, file }) => [rel, file]));
  const declarations = rustTestDeclarations(files);
  for (const rel of paths) {
    if (owners.has(rel) || shared.has(rel)) continue;
    const source = pairedSourcePaths(rel).find((source) => owners.has(source)) ?? suiteSources.get(rel) ?? declarations.get(rel);
    if (!source) continue;
    if (shared.has(source)) shared.add(rel);
    else if (owners.has(source)) owners.set(rel, /** @type {string} */ (owners.get(source)));
  }
  return { descendants, index, shared, owners, ownershipReferences, failures };
}

/** @param {readonly {rel: string, document: ModuleFacts}[]} files @param {ReadonlyMap<string, string[]>} descendants */
function readOwnershipReferences(files, descendants) {
  return files.flatMap((file) =>
    file.rel.startsWith(MODULE_DIRECTORY)
      ? file.document.references.flatMap((reference) =>
          reference.group === '拥有'
            ? (descendants.get(reference.path.replace(/\/$/, '')) ?? []).map((rel) => ({
                rel,
                file: file.rel,
                line: reference.line,
                path: reference.path,
              }))
            : [],
        )
      : [],
  );
}

/** @param {{rel: string, document: ModuleFacts}} map @param {ReadonlySet<string>} paths @param {(line: number, message: string) => void} report */
function readSharedPaths(map, paths, report) {
  const shared = new Set([...paths].filter((path) => /(?:^|\/)shared\//.test(path)));
  let section = '',
    previous = '';
  for (const [index, line] of map.document.lines.entries()) {
    if (line.startsWith('## ')) section = line.slice(3);
    if (section !== '公共文件' || !line || line.startsWith('## ')) continue;
    const match = /^- `([^`]+)`：(\S.*)$/.exec(line);
    if (
      !match ||
      /[\\:*?"<>|]/.test(/** @type {string} */ (match[1])) ||
      /** @type {string} */ (match[1]).split('/').some((part, i, all) => (!part && i !== all.length - 1) || part === '.' || part === '..')
    ) {
      report(index + 1, `public files require a literal path and responsibility`);
      continue;
    }
    const target = /** @type {string} */ (match[1]).replace(/\/$/, '');
    if (!paths.has(target) && !paths.has(target + '/')) report(index + 1, `public path does not exist: ${target}`);
    if (previous && previous >= target) report(index + 1, `public paths must be unique and sorted`);
    previous = target;
    for (const path of paths) if (path === target || path.startsWith(target + '/')) shared.add(path.replace(/\/$/, ''));
  }
  for (const path of paths) {
    const paired = pairedSourcePaths(path);
    if (paired.some((source) => shared.has(source))) shared.add(path);
  }
  return shared;
}

/** @param {{rel: string, document: ModuleFacts}} file @param {(line: number, message: string) => void} report @returns {Map<string, {title: string, line: number}>} */
function readModuleIndex(file, report) {
  const lines = file.document.lines;
  const starts = lines.flatMap((line, index) => (line === '### 正式模块' ? [index] : []));
  const entries = new Map();
  const titles = new Set();
  const entryLines = new Set();
  if (starts.length !== 1) {
    report(1, `module map must have exactly one 正式模块 index`);
    return entries;
  }
  const start = /** @type {number} */ (starts[0]);
  if (lines[start + 1] !== '') report(start + 2, `index heading must have one blank separator`);
  if (!lines[start + 2]) report(start + 3, `module index must start after one blank separator`);
  let inItems = false;
  let ended = false;
  for (let index = start + 2; index < lines.length; index++) {
    const line = /** @type {string} */ (lines[index]);
    if (line.startsWith('#')) break;
    if (line === '') {
      if (inItems) ended = true;
      continue;
    }
    if (ended) report(index + 1, `module index must be a compact list`);
    inItems = true;
    const match = /^- \[([^[\]]+)\]\(modules\/([^()]+)\)：(\S.*)$/.exec(line);
    if (!match || !MODULE_NAME.test(/** @type {string} */ (match[2]))) {
      report(index + 1, `module index entry must be - [title](modules/kebab-case.md)：remark`);
      continue;
    }
    const rel = MODULE_DIRECTORY + match[2];
    if (entries.has(rel)) report(index + 1, `duplicate module index entry ${rel}`);
    if (titles.has(/** @type {string} */ (match[1]))) report(index + 1, `duplicate module index title ${match[1]}`);
    titles.add(/** @type {string} */ (match[1]));
    entryLines.add(index);
    entries.set(rel, { title: /** @type {string} */ (match[1]), line: index + 1 });
  }
  for (let index = 0; index < lines.length; index++) {
    if (/** @type {string} */ (lines[index]).includes('](modules/') && !entryLines.has(index))
      report(index + 1, `module links must be valid entries inside 正式模块`);
  }
  if (!entries.size) report(1, `module index must contain entries`);
  return entries;
}
