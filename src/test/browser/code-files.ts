import { normalizeFsPath, normalizeRelPath } from '@/shared/lib/paths';
import type { CodeFileChange, CodeFileOperation, CodeFilePreview, JavaArtifact } from '@/shared/types';
import { gameAudio, gameImages } from './sample-data';
import type { WorkspaceProject } from './project';

export function browserDisk(
  root: string,
  text: Map<string, string>,
  directories: Set<string>,
  jars: Map<string, Pick<JavaArtifact, 'bytes' | 'fingerprint'>>,
) {
  const local = (source: Map<string, string>) => new Map([...source].filter(([path]) => path.startsWith(root + '/')));
  return {
    jars: new Map(jars),
    text: new Map(text),
    directories: new Set(directories),
    images: local(gameImages),
    audio: local(gameAudio),
  };
}
export type BrowserDisk = ReturnType<typeof browserDisk>;
export interface BrowserFileChange {
  before: BrowserDisk;
  deployed?: string;
  rename: [string, string] | null;
  paths: string[];
  label: string;
}

export function restoreDisk(
  root: string,
  text: Map<string, string>,
  directories: Set<string>,
  jars: BrowserDisk['jars'],
  snapshot: BrowserDisk,
) {
  jars.clear();
  for (const [path, jar] of snapshot.jars) jars.set(path, jar);
  directories.clear();
  for (const directory of snapshot.directories) directories.add(directory);
  for (const [files, saved] of [
    [text, snapshot.text],
    [gameImages, snapshot.images],
    [gameAudio, snapshot.audio],
  ] as const) {
    for (const path of files.keys()) if (path.startsWith(root + '/')) files.delete(path);
    for (const [path, value] of saved) files.set(path, value);
  }
}

const parent = (path: string) => path.slice(0, path.lastIndexOf('/'));
const within = (path: string, base: string) => path === base || path.startsWith(base + '/');
const reviews = new WeakMap<WorkspaceProject, { review: string; contents: string }>();
function browserPaths(disk: BrowserDisk, modRoot: string) {
  const files = [...disk.text.keys(), ...disk.images.keys(), ...disk.audio.keys(), ...disk.jars.keys()].sort();
  const includeParents = (path: string) => {
    for (let dir = parent(path); dir.length > modRoot.length; dir = parent(dir)) disk.directories.add(dir);
  };
  for (const path of files) includeParents(path);
  const names = new Map([...files, ...disk.directories].map((path) => [normalizeFsPath(path), path]));
  const path = (relative: string, creating = false) => {
    const parts = normalizeRelPath(relative).split('/');
    for (const part of parts) {
      if (!part || /[. ]$|[<>:"|?*\p{Cc}]|^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/iu.test(part))
        throw new Error('请使用有效的 Windows 文件或目录名称');
    }
    let result = modRoot;
    for (const [index, name] of parts.entries()) {
      result += '/' + name;
      const found = names.get(normalizeFsPath(result));
      if (found && index !== parts.length - 1 && !disk.directories.has(found)) throw new Error('上级路径应为目录');
      if (found && (!creating || index !== parts.length - 1)) result = found;
    }
    return result;
  };
  return { files, names, path };
}

export function browserDeployPath(project: WorkspaceProject, relative: string) {
  const { modRoot } = project.manifest;
  const disk = browserDisk(project.manifest.modRoot, project.textFiles, project.directories, project.jars);
  const target = browserPaths(disk, modRoot).path(relative);
  if (disk.directories.has(target) || disk.images.has(target) || disk.audio.has(target)) throw new Error('请选择本项目的加载目标');
  return target;
}

function prepare(project: WorkspaceProject, operation: CodeFileOperation) {
  const { modRoot, sessionId } = project.manifest,
    prefix = modRoot + '/';
  const disk = browserDisk(modRoot, project.textFiles, project.directories, project.jars);
  const { files, names, path } = browserPaths(disk, modRoot);
  const source = 'source' in operation ? path(operation.source) : null;
  const target = 'target' in operation ? path(operation.target, true) : null;
  if (source && !names.has(normalizeFsPath(source))) throw new Error('文件已删除或移动');
  if (target) {
    const found = names.get(normalizeFsPath(target));
    if (found && !(operation.kind === 'move' && found === source && found !== target)) throw new Error('目标已存在，请选择其他路径');
    if (source && (within(target, source) || (parent(target) !== modRoot && !disk.directories.has(parent(target)))))
      throw new Error('请选择源目录外的已有目录');
  }

  const selected = source ? files.filter((item) => within(item, source)) : operation.kind === 'createFile' ? [target!] : [];
  const directories = source ? [...disk.directories].filter((item) => within(item, source)).sort() : [];
  if (!source) {
    for (
      let dir = operation.kind === 'createDirectory' ? target! : parent(target!);
      dir !== modRoot && !disk.directories.has(dir);
      dir = parent(dir)
    )
      directories.unshift(dir);
  }
  const content = selected.map((item) => (operation.kind === 'createFile' ? operation.text : disk.text.get(item)));
  const encoder = new TextEncoder();
  const bytes = content.reduce<number>(
    (size, value, i) => size + (value === undefined ? (disk.jars.get(selected[i]!)?.bytes ?? 0) : encoder.encode(value).length),
    0,
  );
  if (bytes > 32 * 1024 * 1024 || selected.length + directories.length > 4097) throw new Error('文件操作范围过大，请分批处理');
  const relative = (item: string) => item.slice(prefix.length);
  const preview: CodeFilePreview = {
    request: {
      sessionId,
      modRoot,
      operation,
      review: crypto.randomUUID(),
    },
    files: selected.map(relative),
    directories: directories.map(relative),
    bytes,
  };
  const contents = JSON.stringify([
    operation,
    directories,
    selected.map((item, i) => [item, content[i] ?? disk.images.get(item) ?? disk.audio.get(item) ?? disk.jars.get(item)]),
  ]);
  return { source, target, selected, directories, preview, disk, contents };
}

export async function previewBrowserFiles(project: WorkspaceProject, operation: CodeFileOperation) {
  const { preview, selected, contents, disk } = prepare(project, operation);
  reviews.set(project, { review: preview.request.review, contents });
  for (const path of selected) {
    const url = disk.images.get(path) ?? disk.audio.get(path);
    if (!url) continue;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`无法读取样本资源 ${path}`);
    preview.bytes += (await response.arrayBuffer()).byteLength;
    if (preview.bytes > 32 * 1024 * 1024) throw new Error('文件操作范围过大，请分批处理');
  }
  return preview;
}
export function changeBrowserFiles(project: WorkspaceProject, change: CodeFileChange) {
  const { source, target, selected, directories, preview, disk, contents } = prepare(project, change.operation);
  const current = reviews.get(project);
  if (
    change.sessionId !== preview.request.sessionId ||
    change.modRoot !== preview.request.modRoot ||
    !current ||
    current.contents !== contents ||
    change.review !== current.review
  )
    throw new Error('文件操作范围或内容已变化，请重新预览');
  reviews.delete(project);
  const before = browserDisk(change.modRoot, project.textFiles, project.directories, project.jars);
  const { operation } = change;
  const paths = new Set<string>();
  if (source) {
    const transfer = (item: string) => {
      const destination = target && target + item.slice(source.length);
      if (operation.kind !== 'copy') paths.add(item);
      if (destination) paths.add(destination);
      return destination;
    };
    for (const dir of directories) {
      const destination = transfer(dir);
      if (operation.kind !== 'copy') disk.directories.delete(dir);
      if (destination) disk.directories.add(destination);
    }
    for (const item of selected) {
      const destination = transfer(item);
      const jar = disk.jars.get(item);
      if (jar) {
        if (destination) disk.jars.set(destination, jar);
        if (operation.kind !== 'copy') disk.jars.delete(item);
        continue;
      }
      const storage = disk.text.has(item) ? disk.text : disk.images.has(item) ? disk.images : disk.audio;
      if (destination) storage.set(destination, storage.get(item)!);
      if (operation.kind !== 'copy') storage.delete(item);
    }
  } else {
    for (const dir of directories) {
      disk.directories.add(dir);
      paths.add(dir);
    }
    if (operation.kind === 'createFile') {
      disk.text.set(target!, operation.text);
      paths.add(target!);
    }
  }
  restoreDisk(change.modRoot, project.textFiles, project.directories, project.jars, disk);
  return project.write(null, null, [...paths], {
    fileChange: {
      before,
      label: {
        createFile: '新建文件',
        createDirectory: '新建目录',
        copy: '复制文件或目录',
        move: '移动或重命名',
        delete: '删除文件或目录',
      }[operation.kind],
      rename: operation.kind === 'move' ? [source!, target!] : null,
      paths: [...paths],
    },
  });
}
