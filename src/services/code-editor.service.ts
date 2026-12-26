import { commandChannel, invokeCommand } from '@/shared/runtime/command.runtime';
import type { CodeDocument, FileEntry, CodeEditorDelivery, TextFileOpenResult, CodeEditorOpen, CodeEditorSources } from '@/shared/types';

export function queryCodeEditorSources() {
  return invokeCommand<CodeEditorSources>('code_editor_sources');
}

export function queryCodeCoreFiles() {
  return invokeCommand<FileEntry[]>('code_editor_core_files');
}
export function queryCodeDocuments(source: string | null, paths: string[]) {
  return invokeCommand<CodeDocument[]>('code_editor_documents', { source, paths });
}

export function openCodeEditor(input: CodeEditorOpen) {
  return invokeCommand<TextFileOpenResult[]>('open_code_editor', { key: crypto.randomUUID(), input });
}
export function subscribeCodeEditor(receive: (delivery: CodeEditorDelivery) => void) {
  return invokeCommand<void>('subscribe_code_editor', { channel: commandChannel(receive) });
}
export function finishCodeEditorOpen(key: string, results: TextFileOpenResult[]) {
  return invokeCommand<void>('finish_code_editor_open', { key, results });
}
