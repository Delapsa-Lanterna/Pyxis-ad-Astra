import type { EditorView } from '@codemirror/view';
import { readCodeLayout, saveCodeLayout } from '@/services/code-editor.service';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';
import type { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import { joinRootRelativePath, normalizeFsPath, pathBelongsToRoot, relativePathFromRoot } from '@/shared/lib/paths';
import type { CodeLayout } from '@/shared/types';
import type { useCodeProject } from './use-code-project';
import { codePosition, restoreCodePosition } from './code-reading-position';

export interface CodeReadingView {
  restore: (saved: CodeLayout, files: (TextFile | undefined)[]) => void;
  capture: (indexes: ReadonlyMap<TextFile, number>) => Omit<CodeLayout, 'branches' | 'treeTop' | 'tabs' | 'active'>;
}

export function useCodeReading(
  host: ReturnType<typeof useTextFiles>,
  project: ReturnType<typeof useCodeProject>,
  layout: CodeReadingView,
  archive: (file: TextFile) => boolean,
  editor: () => EditorView | undefined,
) {
  const feedback = useAppFeedback();
  let writable = true;
  async function restore(saved: CodeLayout) {
    await project.ready;
    if (host.isDisposed()) return;
    if (!project.sources.value) throw new AppError(project.problem.value);
    const issues: string[] = [];
    const opened: (TextFile | undefined)[] = [];
    async function restoreTabs() {
      for (const [index, tab] of saved.tabs.entries()) {
        if (host.isDisposed()) break;
        try {
          const root =
            tab.reference === null
              ? host.root
              : project.catalog.roots.value.find(
                  (source) => source.readOnly && normalizeFsPath(source.modRoot) === normalizeFsPath(tab.reference!),
                )?.modRoot;
          if (!root) throw new AppError('引用已移除：' + tab.reference);
          const path = joinRootRelativePath(root, tab.path).replaceAll('\\', '/');
          let source: string | undefined;
          if (tab.reference !== null) {
            const reference = project.catalog.reference(path);
            if (reference?.modRoot !== root) throw new AppError('文件的引用来源已变化：' + path);
            source = await project.catalog.readReference(path);
          }
          const result = await host.preload(path, source);
          if (!result?.created || host.isDisposed()) continue;
          const file = result.document;
          opened[index] = file;
          restoreCodePosition(file.document, tab.position);
          if (tab.pinned) host.pin(file);
        } catch (error) {
          issues.push(tab.path + ' · ' + errorDiagnosticOf(error).message);
        }
      }
    }
    await Promise.all([restoreTabs(), project.restoreTree(saved.branches, saved.treeTop)]);
    if (host.isDisposed()) return;
    if (!host.active.value && !host.location.value) {
      const live = new Set(host.documents);
      const files = opened.map((file) => (file && live.has(file) ? file : undefined));
      layout.restore(saved, files);
      host.active.value = (saved.active !== null && files[saved.active]) || files.find(Boolean) || null;
    }
    if (issues.length) feedback.error(new AppError(issues.join('\n')), '未能恢复 ' + issues.length + ' 个文件');
  }
  function failed(error: unknown) {
    writable = false;
    if (!host.isDisposed()) feedback.error(error, '无法恢复代码编辑器布局，已保留原记录');
  }
  const ready = Promise.all([host.ready, readCodeLayout().catch(failed)]).then(async ([, saved]) => {
    if (saved && !host.isDisposed()) await restore(saved).catch(failed);
  });
  function capture(): CodeLayout {
    const indexes = new Map<TextFile, number>();
    const tabs: CodeLayout['tabs'] = [];
    const current = editor();
    if (current && host.active.value) host.active.value.document.captureScroll(current);
    for (const file of host.documents) {
      if (
        file === host.preview.value ||
        host.modified(file) ||
        file.pendingPath.value ||
        file.problem.value ||
        file.session.hasPendingExternalValue.value ||
        archive(file)
      )
        continue;
      const path = file.path.value;
      const root = file.readOnly ? project.catalog.reference(path)?.modRoot : host.root;
      if (!root || !pathBelongsToRoot(path, root)) continue;
      indexes.set(file, tabs.length);
      tabs.push({
        reference: file.readOnly ? root : null,
        path: relativePathFromRoot(root, path),
        pinned: host.pinned.has(file),
        position: codePosition(file.document),
      });
    }
    return {
      ...layout.capture(indexes),
      branches: project.captureTree(),
      treeTop: Math.max(0, Math.round(project.browseScroll.value)),
      tabs,
      active: host.active.value ? (indexes.get(host.active.value) ?? null) : null,
    };
  }
  async function flush() {
    if (!writable || host.isDisposed()) return;
    const value = capture();
    try {
      await saveCodeLayout(value);
    } catch (error) {
      const decision = await feedback.choose({
        title: '未能保存代码编辑器布局',
        content: errorDiagnosticOf(error).message + '\n如果跳过，下次打开时仍使用上次保存的布局和文件位置。',
        choices: [{ label: '跳过保存布局并关闭', value: 'skip', type: 'warning' }],
        cancelText: '返回编辑器',
      });
      if (decision !== 'skip') throw error;
    }
  }
  return { ready, flush };
}
