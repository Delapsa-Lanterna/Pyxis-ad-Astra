let windowsPathCaseMap: ReadonlyMap<number, number>;

export function initializeWindowsPathCase(mapping: ReadonlyArray<readonly [number, number]>) {
  windowsPathCaseMap = new Map(mapping);
}

function windowsPathCase(path: string): string {
  // Windows ordinal rules operate on UTF-16 units and preserve path offsets.
  return path
    .split('')
    .map((unit) => String.fromCharCode(windowsPathCaseMap.get(unit.charCodeAt(0)) ?? unit.charCodeAt(0)))
    .join('');
}

function fsPathSpelling(path: string): string {
  const normalized = normalizeRelPath(path)
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '')
    .replace(/\/+$/, '');
  const prefix = normalized.startsWith('//') ? '//' : normalized.startsWith('/') ? '/' : '';
  return prefix + normalized.split('/').filter(Boolean).join('/');
}

export function normalizeFsPath(path: string): string {
  return windowsPathCase(fsPathSpelling(path));
}

/** Scope repeated path comparisons to one graph, problem list or save. */
export function createFsPathNormalizer() {
  const paths = new Map<string, string>();
  return (path: string) => {
    if (!paths.has(path)) paths.set(path, normalizeFsPath(path));
    return paths.get(path)!;
  };
}

export function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, '/');
}

export function invalidWindowsName(part: string) {
  return !part || /[. ]$|[<>:"|?*\p{Cc}]|^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/iu.test(part);
}

export function pathHasParentDirComponent(path: string): boolean {
  return normalizeRelPath(path)
    .split('/')
    .some((part) => part === '..');
}

export function isAbsoluteFsPath(path: string): boolean {
  const normalized = normalizeRelPath(path);
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith('/');
}

export function pathBasename(path: string): string {
  return normalizeRelPath(path).split('/').filter(Boolean).pop() || path;
}

export function joinRootRelativePath(root: string, relativePath: string): string {
  const parts = normalizeRelPath(relativePath).split('/').filter(Boolean);
  return [root.replace(/[\\/]+$/, ''), ...parts].join('\\');
}

export function gameModsDirectoryPath(starsectorRoot: string): string {
  return joinRootRelativePath(starsectorRoot, 'mods');
}

export function gameCoreDirectoryPath(starsectorRoot: string): string {
  return joinRootRelativePath(starsectorRoot, 'starsector-core');
}

export function pathBelongsToRoot(path: string, root: string): boolean {
  if (pathHasParentDirComponent(path) || pathHasParentDirComponent(root)) return false;
  const normalizedPath = normalizeFsPath(path);
  const normalizedRoot = normalizeFsPath(root);
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function pathIsProjectScopedChangedPath(path: string, root: string): boolean {
  if (pathHasParentDirComponent(path)) return false;
  return !isAbsoluteFsPath(path) || pathBelongsToRoot(path, root);
}

export function closestRootForPath(roots: Iterable<string>, path: string): string | null {
  const matches = [...roots].filter((root) => pathBelongsToRoot(path, root));
  matches.sort((a, b) => normalizeFsPath(b).length - normalizeFsPath(a).length);
  return matches[0] ?? null;
}

export function relativePathFromRoot(root: string, path: string): string {
  return fsPathSpelling(path).slice(fsPathSpelling(root).length + 1);
}

export function renamedPath(path: string, renames?: readonly [string, string][]) {
  const match = renames?.find(([before]) => pathBelongsToRoot(path, before));
  if (!match) return;
  const [before, after] = match;
  const suffix = relativePathFromRoot(before, path);
  const next = suffix ? joinRootRelativePath(after, suffix) : after;
  return fsPathSpelling(path) === fsPathSpelling(next) ? undefined : next;
}
