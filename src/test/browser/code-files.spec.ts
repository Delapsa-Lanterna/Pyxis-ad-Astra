import { describe, it, expect } from 'vitest';
import { createBrowserWorkspace } from './workspace-runtime';
import { gameAudio, workspaceRoots } from './preview/game-files';
import type {
  JavaDeploy,
  JavaDeployState,
  JavaDeployPreview,
  JavaProjectAction,
  JavaProjectSnapshot,
  CodeFileOperation,
  CodeFilePreview,
  WriteResult,
  WindowRequestReceipt,
} from '@/shared/types';

async function fixture() {
  const workspace = createBrowserWorkspace(),
    project = workspace.projects[1]!,
    root = workspaceRoots[0]!;
  const { sessionId, modRoot } = project.manifest;
  const { label } = (await workspace.invoke('main', 'request_window', {
    payload: {
      identity: { type: 'code-editor', sessionId, modRoot },
      input: { kind: 'code-editor' },
      title: 'Code editor',
      width: 1120,
      height: 780,
      minWidth: 800,
      minHeight: 520,
    },
  })) as WindowRequestReceipt;
  const preview = (operation: CodeFileOperation) =>
    workspace.invoke(label, 'preview_code_files', { operation }) as Promise<CodeFilePreview>;
  const save = (kind: string, input: unknown) =>
    workspace.invoke(label, 'save_project', {
      request: { id: crypto.randomUUID(), edits: [], action: { kind, input } },
    }) as Promise<WriteResult>;
  const apply = async (operation: CodeFileOperation) => save('change_code_files', (await preview(operation)).request);
  const replay = (direction: 'undo' | 'redo') => save('apply_file_change_set', { direction, sessionId, modRoot });
  return { workspace, label, root, project, preview, apply, replay, save };
}

describe('project file operations', () => {
  it('rejects writes to declared non-JAR files, even with an exact current version', async () => {
    const { workspace, label, project, root, save } = await fixture();
    const target = 'src/Entry.java',
      path = root + '/' + target,
      text = 'class Entry {}';
    project.textFiles.set(path, text);
    project.manifest.modInfo!.jars = [target, 'lib/main.jar.bak', 'lib/main.JAR', '../outside.jar', 'mod_info.json:stream.jar'];
    const run = (action: JavaProjectAction) => workspace.invoke(label, 'java_project', { action }) as Promise<JavaProjectSnapshot>;
    const initial = await run({ kind: 'read' });
    const build = await run({ kind: 'build', tasks: [], arguments: [], online: false, configuration: initial.configuration! });
    const artifact = build.build!.artifacts[0]!.id;
    const { sessionId, modRoot } = project.manifest;
    const revision = project.history.revision;
    const write = save('deploy_java_artifact', { sessionId, modRoot, artifact, target, baseVersions: [project.version(path)] });
    await expect(write).rejects.toThrow(/主 JAR.*mod_info\.json.*jars/);
    expect(project.textFiles.get(path)).toBe(text);
    expect(project.jars.has(path)).toBe(false);
    expect(project.history.revision).toBe(revision);
    await expect(workspace.invoke(label, 'preview_java_deployment', { target, artifact })).rejects.toThrow(/主 JAR.*mod_info\.json.*jars/);
    expect((await run({ kind: 'read' })).deployTargets).toEqual(['lib/main.JAR']);
    await expect(workspace.invoke(label, 'preview_java_deployment', { target: 'lib/main.JAR', artifact })).resolves.toMatchObject({
      declared: true,
    });
  });

  it('distinguishes a declared folder from an undeclared deployment target', async () => {
    const { workspace, label, root, project } = await fixture();
    const target = 'lib/occupied.jar';
    const content = root + '/' + target + '/keep.txt';
    project.manifest.modInfo!.jars = [target];
    project.textFiles.set(content, 'keep');
    const version = project.history.revision;
    await expect(workspace.invoke(label, 'inspect_java_deployment', { target })).rejects.toThrow(/部署目标.*JAR 文件/);
    expect(project.textFiles.get(content)).toBe('keep');
    expect(project.jars.has(root + '/' + target)).toBe(false);
    expect(project.history.revision).toBe(version);
  });

  it('keeps the missing Gradle explanation in sync with the sample project', async () => {
    const { workspace, label, root, project } = await fixture();
    const run = (action: JavaProjectAction) => workspace.invoke(label, 'java_project', { action }) as Promise<JavaProjectSnapshot>;
    const { settings } = await run({ kind: 'read' });
    const gradle = { kind: 'save', settings: { ...settings, buildMode: 'gradle' } } as const;
    project.textFiles.delete(root + '/build.gradle');
    expect(await run(gradle)).toMatchObject({ gradle: null, gradleError: { code: 'java_project.gradle_missing' } });
    project.textFiles.set(root + '/build.gradle', '');
    expect(await run({ kind: 'read' })).toMatchObject({ gradle: { source: 'wrapper' }, gradleError: null });
    expect(await run({ kind: 'save', settings })).toMatchObject({ gradle: null, gradleError: null });
  });

  it('retains the last valid settings when a non-JAR primary path is submitted', async () => {
    const { workspace, label, project } = await fixture();
    project.manifest.modInfo!.jars = ['mod_info.json'];
    const run = (action: JavaProjectAction) => workspace.invoke(label, 'java_project', { action }) as Promise<JavaProjectSnapshot>;
    const { settings } = await run({ kind: 'read' });
    await run({ kind: 'save', settings: { ...settings, primaryJar: 'lib/main.jar' } });
    for (const primaryJar of [
      'mod_info.json',
      'lib/foo.jar.bak',
      '.jar',
      'foo:out.jar',
      '../other.jar',
      'C:/main.jar',
      'NUL.jar',
      'bad./lib.jar',
      'lib//a.jar',
    ]) {
      await expect(run({ kind: 'save', settings: { ...settings, primaryJar } })).rejects.toThrow('JAR');
    }
    expect(await run({ kind: 'read' })).toMatchObject({
      primaryJar: 'lib/main.jar',
      deployTargets: ['lib/main.jar'],
      settings: { primaryJar: 'lib/main.jar' },
    });
  });
  it('preserves declared order and merges aliases of the primary JAR', async () => {
    const { workspace, label, project } = await fixture();
    project.manifest.modInfo!.jars = ['lib/b.jar', 'lib/a.jar', 'LIB/A.JAR'];
    const run = (action: JavaProjectAction) => workspace.invoke(label, 'java_project', { action }) as Promise<JavaProjectSnapshot>;
    const { settings } = await run({ kind: 'read' });
    expect((await run({ kind: 'save', settings: { ...settings, primaryJar: 'lib/B.jar' } })).deployTargets).toEqual([
      'lib/b.jar',
      'lib/a.jar',
    ]);
    expect((await run({ kind: 'save', settings: { ...settings, primaryJar: 'lib/other.jar' } })).deployTargets).toEqual([
      'lib/b.jar',
      'lib/a.jar',
      'lib/other.jar',
    ]);
    expect(await workspace.invoke(label, 'inspect_java_deployment', { target: 'lib/b.jar' })).toMatchObject({ declared: true });
  });
  it('checks JAR versions and preserves unrelated edits across deployment, restoration and replay', async () => {
    const { workspace, label, root, project, save, preview, apply, replay } = await fixture();
    const target = 'jars/check.jar',
      path = root + '/' + target;
    const run = (action: JavaProjectAction) => workspace.invoke(label, 'java_project', { action }) as Promise<JavaProjectSnapshot>;
    const inspect = () => workspace.invoke(label, 'inspect_java_deployment', { target }) as Promise<JavaDeployState>;
    const review = (artifact: JavaDeploy['artifact']) =>
      workspace.invoke(label, 'preview_java_deployment', { target, artifact }) as Promise<JavaDeployPreview>;
    const deploy = (review: JavaDeployPreview) => save('deploy_java_artifact', review.request);
    const initial = await run({ kind: 'read' });
    await run({ kind: 'save', settings: { ...initial.settings, primaryJar: target } });
    const build = async () =>
      (await run({ kind: 'build', tasks: [], arguments: [], online: false, configuration: initial.configuration! })).build!.artifacts[0]!;
    expect(await inspect()).toMatchObject({ bytes: 0, declared: false, previous: null, history: [], target: { path, fingerprint: null } });
    await expect(workspace.invoke('main', 'inspect_java_deployment', { target })).rejects.toThrow('当前项目');
    await expect(workspace.invoke(label, 'inspect_java_deployment', { target: 'other.jar' })).rejects.toThrow(
      /主 JAR.*mod_info\.json.*jars/,
    );
    const first = await build(),
      capture = await review(first.id);
    const installed = await deploy(capture);
    expect(installed.changes).toMatchObject([{ beforeExists: false, afterExists: true, afterBinary: true }]);
    expect(project.version(path).fingerprint).toBe(first.fingerprint);
    await expect(workspace.invoke(label, 'load_text_file', { path })).rejects.toMatchObject({ code: 'text.binary' });
    expect((await run({ kind: 'read' })).build?.inputsChanged).toBe(false);
    await expect(deploy(capture)).rejects.toThrow('已变化');
    const repeat = await deploy(await review(first.id));
    expect(repeat.changes).toHaveLength(0);
    expect(repeat.history).toEqual(installed.history);
    expect((await inspect()).previous).toBeNull();
    await apply({ kind: 'createFile', target: 'src/Update.java', text: 'class Update {}' });
    expect((await run({ kind: 'read' })).build?.inputsChanged).toBe(true);
    const second = await build();
    await expect(review(first.id)).rejects.toThrow('构建产物已变化');
    await deploy(await review(second.id));
    const state = await inspect();
    expect(state.history.map((item) => item.label)).toEqual(['部署 Java 产物', '部署 Java 产物']);
    expect(state.previous?.entryId).toBe(state.history[0]!.id);
    const stale = await review(state.previous!);
    await apply({ kind: 'createFile', target: 'note.txt', text: '保留' });
    await expect(deploy(stale)).rejects.toThrow('文件历史已更新');
    const restore = await review((await inspect()).previous!);
    expect(restore.source.fingerprint).toBe(first.fingerprint);
    await deploy(restore);
    expect(project.version(path).fingerprint).toBe(first.fingerprint);
    await replay('undo');
    expect(project.version(path).fingerprint).toBe(second.fingerprint);
    await replay('redo');
    expect(project.version(path).fingerprint).toBe(first.fingerprint);
    expect(project.textFiles.get(root + '/note.txt')).toBe('保留');
    const copy = { kind: 'copy', source: target, target: 'backup.jar' } as const;
    expect((await preview(copy)).bytes).toBe(first.bytes);
    await apply(copy);
    expect(project.version(root + '/backup.jar').fingerprint).toBe(first.fingerprint);
    await apply({ kind: 'move', source: target, target: 'old.jar' });
    expect((await inspect()).previous).toBeNull();
    await replay('undo');
    expect((await inspect()).previous).toBeTruthy();
    expect(project.version(path).fingerprint).toBe(first.fingerprint);
  });
  it('loads current text and version for exact paths and equivalent Windows spellings', async () => {
    const { workspace, label, root, project } = await fixture();
    const path = root + '/notes/Example.txt';
    const alias = root + '\\NOTES\\example.TXT';
    const read = (path: string) => workspace.invoke(label, 'load_text_file', { path });
    project.textFiles.set(path, '');
    const first = await read(path);
    expect(first).toMatchObject({ path, text: '' });
    expect(await read(alias)).toEqual(first);
    project.textFiles.set(path, '新值\r\n');
    project.versions.set(path, 'updated');
    const next = await read(alias);
    expect(next).toMatchObject({ path, text: '新值\r\n', baseVersions: [{ path, fingerprint: 'updated' }] });
    expect(await read(path)).toEqual(next);
    project.textFiles.delete(path);
    await expect(read(alias)).rejects.toMatchObject({ code: 'text.missing' });
  });
  it('keeps empty folders, content, case and both replay directions', async () => {
    const { root, project, apply, replay, preview } = await fixture();
    await apply({ kind: 'createDirectory', target: 'sample/empty' });
    const content = '\uFEFF文档\r\nline\n';
    const add = await apply({ kind: 'createFile', target: 'sample/A.txt', text: content });
    expect(add.history.undoStack.at(-1)?.paths).toEqual([root + '/sample/A.txt']);
    const move = await apply({ kind: 'move', source: 'sample', target: 'Sample' });
    expect(move.sessionUpdates[0]!.content.invalidation.renames).toEqual([[root + '/sample', root + '/Sample']]);
    expect(project.textFiles.get(root + '/Sample/A.txt')).toBe(content);
    expect(project.directories.has(root + '/Sample/empty')).toBe(true);
    const undo = await replay('undo');
    expect(undo.invalidation.renames).toEqual([[root + '/Sample', root + '/sample']]);
    expect(project.textFiles.has(root + '/Sample/A.txt')).toBe(false);
    const redo = await replay('redo');
    expect(redo.invalidation.renames).toEqual(move.invalidation.renames);
    await apply({ kind: 'copy', source: 'Sample', target: 'backup' });
    const selection = await preview({ kind: 'delete', source: 'Sample' });
    expect(selection).toMatchObject({
      directories: ['Sample', 'Sample/empty'],
      files: ['Sample/A.txt'],
      bytes: new TextEncoder().encode(content).length,
    });
    await apply({ kind: 'delete', source: 'Sample' });
    expect(project.textFiles.has(root + '/Sample/A.txt')).toBe(false);
    expect(project.directories.has(root + '/Sample/empty')).toBe(false);
    await replay('undo');
    expect(project.textFiles.get(root + '/Sample/A.txt')).toBe(content);
    expect(project.textFiles.get(root + '/backup/A.txt')).toBe(content);
    expect(project.directories.has(root + '/backup/empty')).toBe(true);
  });
  it('measures binary bytes and retains audio on history replay', async () => {
    const { root, preview, apply, replay } = await fixture();
    const path = root + '/sample.ogg',
      url = 'data:audio/ogg;base64,AP8B';
    gameAudio.set(path, url);
    try {
      const operation = { kind: 'move', source: 'sample.ogg', target: 'copied.ogg' } as const;
      const result = await preview(operation);
      expect(result.bytes).toBe(3);
      expect(result.request.review).not.toContain(url);
      const saved = await apply(operation);
      expect(saved.changes.some((change) => change.afterBinary)).toBe(true);
      expect(gameAudio.has(path)).toBe(false);
      expect(gameAudio.get(root + '/copied.ogg')).toBe(url);
      await replay('undo');
      expect(gameAudio.get(path)).toBe(url);
    } finally {
      gameAudio.delete(path);
      gameAudio.delete(root + '/copied.ogg');
    }
  });
  it('protects the captured selection, project and destination', async () => {
    const { workspace, project, preview, root, save } = await fixture();
    const operation: CodeFileOperation = { kind: 'delete', source: 'sample' };
    project.textFiles.set(root + '/sample/note.txt', 'before');
    const review = await preview(operation);
    project.textFiles.set(root + '/sample/note.txt', 'after');
    await expect(save('change_code_files', review.request)).rejects.toThrow('已变化');
    await expect(save('change_code_files', { ...review.request, sessionId: workspace.projects[2]!.manifest.sessionId })).rejects.toThrow(
      '当前项目',
    );
    await expect(preview({ kind: 'move', source: 'sample', target: 'sample/item' })).rejects.toThrow();
    for (const target of ['mod_info.json', '../item', 'C:/outside', 'NUL.txt', 'a/../b', 'sample/NOTE.txt', 'sample/note.txt/file'])
      await expect(preview({ kind: 'createDirectory', target })).rejects.toThrow();
    expect(project.history.undoStack).toHaveLength(0);
    expect(project.textFiles.get(root + '/sample/note.txt')).toBe('after');
  });
});
