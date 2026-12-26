import { describe, it, expect } from 'vitest';
import { createBrowserWorkspace } from './workspace-runtime';
import { gameAudio, workspaceRoots } from './preview/game-files';
import type { CodeFileOperation, CodeFilePreview, WriteResult, WindowRequestReceipt } from '@/shared/types';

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
  return { workspace, root, project, preview, apply, replay, save };
}

describe('project file operations', () => {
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
