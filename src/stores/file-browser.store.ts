import { defineStore } from 'pinia';
import { markRaw, reactive } from 'vue';
import { inFileBranch } from '@/domain/file-browser/file-tree';
import type { FileDirectory, FileBrowserState, FileDirectoryState } from '@/shared/types';
export function createFileBrowserState() {
  const sessions = reactive(new Map<string, FileBrowserState>());
  function establish(sessionId: string, root: string) {
    if (!sessions.has(sessionId))
      sessions.set(sessionId, {
        root,
        directories: new Map(),
        expanded: [],
        selected: null,
        scrollTop: 0,
        sort: { key: 'name', ascending: true },
        search: { text: '', result: null, loading: false, error: '', expanded: [], selected: null, scrollTop: 0 },
      });
    return sessions.get(sessionId)!;
  }
  function directoryState(sessionId: string, directory: string | null): FileDirectoryState {
    const state = sessions.get(sessionId)!;
    if (!state.directories.has(directory)) state.directories.set(directory, { entries: null, loading: false, error: '' });
    return state.directories.get(directory)!;
  }
  function acceptDirectory(sessionId: string, result: FileDirectory) {
    const state = sessions.get(sessionId)!;
    const previous = directoryState(sessionId, result.directory);
    const directories = new Set(result.entries.filter((entry) => entry.kind === 'directory').map((entry) => entry.relPath));
    const removed = new Set<string>();
    for (const entry of previous.entries ?? [])
      if (entry.kind === 'directory' && !directories.has(entry.relPath)) removed.add(entry.relPath);
    if (removed.size) {
      for (const key of state.directories.keys()) if (key !== null && inFileBranch(removed, key)) state.directories.delete(key);
      state.expanded = state.expanded.filter((path) => !inFileBranch(removed, path));
      if (state.selected && inFileBranch(removed, state.selected)) state.selected = null;
    }
    const oldEntries = new Map((previous.entries ?? []).map((entry) => [entry.relPath, entry]));
    if (state.selected && oldEntries.has(state.selected) && !result.entries.some((entry) => entry.relPath === state.selected))
      state.selected = null;
    const entries = result.entries.map((entry) => {
      const old = oldEntries.get(entry.relPath);
      return old &&
        old.name === entry.name &&
        old.kind === entry.kind &&
        old.sizeBytes === entry.sizeBytes &&
        old.modifiedAt === entry.modifiedAt
        ? old
        : entry;
    });
    if (!previous.entries || previous.entries.length !== entries.length || entries.some((entry) => oldEntries.get(entry.relPath) !== entry))
      previous.entries = markRaw(entries);
    previous.error = '';
    return [...removed];
  }
  function releaseProjectState(root: string) {
    for (const [id, state] of sessions) if (state.root === root) sessions.delete(id);
  }
  return { sessions, establish, directoryState, acceptDirectory, releaseProjectState };
}
export const useFileBrowserStore = defineStore('file-browser', createFileBrowserState);
