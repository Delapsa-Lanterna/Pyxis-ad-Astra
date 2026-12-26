import { computed, effectScope, onScopeDispose, shallowReactive, shallowRef } from 'vue';
import { useCodeCatalog } from './use-code-catalog';
import { useFileBrowser } from '@/app/composables/file-browser/use-file-browser';
import { createFileBrowserState } from '@/stores/file-browser.store';
import { queryCodeEditorSources } from '@/services/code-editor.service';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { errorDiagnosticOf } from '@/shared/lib/errors';
import { closestRootForPath, joinRootRelativePath, normalizeFsPath, relativePathFromRoot } from '@/shared/lib/paths';
import type { CodeEditorSource, CodeEditorSources } from '@/shared/types';

export function useCodeProject(openFile: (path: string, readOnly: boolean, temporary: boolean) => Promise<unknown>) {
  const feedback = useAppFeedback(),
    reads = useQueryReadOwner();
  const sources = shallowRef<CodeEditorSources | null>(null),
    branches = shallowReactive<CodeProjectBranch[]>([]),
    searchText = shallowRef(''),
    problem = shallowRef('');
  const catalog = useCodeCatalog(sources);
  const browseScroll = shallowRef(0),
    searchScroll = shallowRef(0);
  let disposed = false,
    opening = Promise.resolve();
  function branch(source: CodeEditorSource) {
    const state = shallowReactive({ source, opened: !source.readOnly });
    const scope = effectScope();
    const browser = scope.run(() =>
      useFileBrowser(
        () => (state.opened ? state.source : null),
        (_target, path) => open(state.source, path),
        {
          state: createFileBrowserState(),
          directory: source.directory,
          prefetch: false,
          feedback,
          contextMenu: false,
          include: (entry) => !source.readOnly || entry.kind !== 'file' || /\.java$/i.test(entry.name),
        },
      ),
    )!;
    return Object.assign(state, { browser, release: () => scope.stop() });
  }
  function open(source: CodeEditorSource, path: string, temporary = false) {
    const work = opening.then(async () => {
      if (disposed || !branches.some((entry) => entry.source === source)) return;
      try {
        await openFile(joinRootRelativePath(source.modRoot, path).replaceAll('\\', '/'), source.readOnly, temporary);
      } catch (error) {
        if (!disposed) feedback.error(error, '打开文件失败');
      }
    });
    opening = work;
    return work;
  }
  async function refreshSources() {
    await reads.consume('sources', {}, queryCodeEditorSources, {
      ready(value) {
        const key = (source: CodeEditorSource) => source.sessionId + ':' + source.directory;
        const previous = new Map(branches.map((entry) => [key(entry.source), entry]));
        const next = value.sources.map((source) => {
          const current = previous.get(key(source));
          previous.delete(key(source));
          if (current) {
            current.source = source;
            return current;
          }
          return branch(source);
        });
        for (const entry of previous.values()) entry.release();
        branches.splice(0, branches.length, ...next);
        sources.value = value;
        catalog.invalidate();
        problem.value = '';
      },
      error: (error) => {
        problem.value = errorDiagnosticOf(error).message;
      },
    });
    await Promise.all(branches.map((entry) => entry.browser.ready));
  }
  async function search() {
    await Promise.all(branches.filter((entry) => entry.opened).map((entry) => entry.browser.actions.submitSearch()));
  }
  let revealVersion = 0;
  function setSearch(value: string) {
    revealVersion++;
    searchText.value = value;
    for (const entry of branches.filter((entry) => entry.opened)) entry.browser.actions.setSearch(value);
  }
  function collapseAll() {
    revealVersion++;
    for (const entry of branches) if (entry.opened) entry.browser.actions.collapseAll();
  }
  function sourceFor(path: string) {
    const roots = new Map(
      branches.map((entry) => {
        const { modRoot, directory } = entry.source;
        return [directory ? joinRootRelativePath(modRoot, directory) : modRoot, entry];
      }),
    );
    return roots.get(closestRootForPath(roots.keys(), path) ?? '');
  }
  async function reveal(path: string, explicit = false) {
    if (searchText.value.trim()) {
      if (!explicit) return;
      setSearch('');
    }
    const version = ++revealVersion;
    await ready;
    const entry = sourceFor(path);
    if (!entry || disposed || version !== revealVersion) return;
    if (!entry.opened) entry.opened = true;
    const { source, browser } = entry;
    const current = () => !disposed && version === revealVersion && entry.opened && branches.includes(entry) && entry.source === source;
    await browser.ready;
    if (!current()) return;
    let parent = source.directory;
    const parts = relativePathFromRoot(source.modRoot, path)
      .split('/')
      .slice(parent?.split('/').length ?? 0);
    const expand: string[] = [];
    for (const [index, part] of parts.entries()) {
      const entries = browser.view.directories.get(parent)?.entries;
      const child =
        entries?.find((item) => item.name === part) ?? entries?.find((item) => normalizeFsPath(item.name) === normalizeFsPath(part));
      if (!child) return;
      if (index === parts.length - 1) {
        if (child.kind === 'restricted') return;
        if (expand.length) browser.actions.setExpanded([...new Set([...browser.view.expanded, ...expand])]);
        for (const branch of branches) if (branch.opened) branch.browser.actions.select(branch === entry ? [child.relPath] : []);
        return { entry, path: child.relPath };
      }
      if (child.kind !== 'directory') return;
      parent = child.relPath;
      expand.push(parent);
      if (!browser.view.directories.get(parent)?.entries && !(await browser.actions.load(parent))) return;
      if (!current()) return;
    }
    return undefined;
  }
  const ready = refreshSources();
  onScopeDispose(() => {
    disposed = true;
    for (const entry of branches.splice(0)) entry.release();
  });
  return {
    sources,
    catalog,
    branches,
    problem,
    searchText,
    scrollTop: computed(() => (searchText.value.trim() ? searchScroll.value : browseScroll.value)),
    setScroll(top: number) {
      (searchText.value.trim() ? searchScroll : browseScroll).value = top;
    },
    ready,
    refreshSources,
    async toggle(entry: CodeProjectBranch) {
      entry.opened = !entry.opened;
      if (entry.opened) {
        await entry.browser.ready;
        entry.browser.actions.setSearch(searchText.value);
      }
    },
    async refresh() {
      await refreshSources();
      await Promise.all(branches.filter((entry) => entry.opened).map((entry) => entry.browser.actions.refresh()));
    },
    search,
    setSearch,
    collapseAll,
    sourceFor,
    reveal,
    cancelReveal: () => revealVersion++,
    preview: (entry: CodeProjectBranch, path: string) => open(entry.source, path, true),
    analysisRoots: computed<string[]>((previous) => {
      const roots = sources.value?.analysisRoots ?? [];
      return previous?.length === roots.length && previous.every((root, index) => root === roots[index]) ? previous : roots;
    }),
    settle: () => opening,
  };
}
export type CodeProjectBranch = {
  source: CodeEditorSource;
  opened: boolean;
  browser: ReturnType<typeof useFileBrowser>;
  release: () => void;
};
