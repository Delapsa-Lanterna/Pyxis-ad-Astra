import { commandChannel, invokeCommand, invokeSaveCommand, type SaveCommandRequest } from '@/shared/runtime/command.runtime';
import type {
  CodeDestination,
  CodeInspection,
  ErrorDiagnostic,
  CodeFileChange,
  CodeFileOperation,
  CodeFilePreview,
  WriteResult,
  CodeDocument,
  FileEntry,
  CodeEditorDelivery,
  CodeLayout,
  CodeEditorResult,
  CodeEditorOpen,
  CodeEditorSources,
} from '@/shared/types';

export function queryCodeEditorSources() {
  return invokeCommand<CodeEditorSources>('code_editor_sources');
}

export function inspectCodeDocument<F extends 'json' | 'csv'>(format: F, text: string) {
  return invokeCommand<Extract<CodeInspection, { kind: F | 'problem' }>>('inspect_code_document', { format, text });
}

export function queryCodeCoreFiles() {
  return invokeCommand<FileEntry[]>('code_editor_core_files');
}
export function queryCodeDocuments(source: string | null, paths: string[]) {
  return invokeCommand<CodeDocument[]>('code_editor_documents', { source, paths });
}

export function openCodeEditor(input: CodeEditorOpen) {
  return invokeCommand<CodeEditorResult[]>('open_code_editor', { key: crypto.randomUUID(), input });
}
export function subscribeCodeEditor(receive: (delivery: CodeEditorDelivery) => void) {
  return invokeCommand<void>('subscribe_code_editor', { channel: commandChannel(receive) });
}
export function finishCodeEditorOpen(key: string, results: CodeEditorResult[], diagnostic?: ErrorDiagnostic) {
  return invokeCommand<void>('finish_code_editor_open', { key, results, diagnostic });
}

export function previewCodeFiles(operation: CodeFileOperation) {
  return invokeCommand<CodeFilePreview>('preview_code_files', { operation });
}
export function changeCodeFiles(payload: CodeFileChange, request?: SaveCommandRequest) {
  return invokeSaveCommand<WriteResult>('change_code_files', { payload }, [], request);
}
export function locateCodeRecord(source: string | null, target: CodeDestination, field?: string) {
  return invokeCommand<void>('locate_code_record', { source, target, field: field ?? null });
}
export function revealCodePath(source: string | null, path: string | null) {
  return invokeCommand<void>('reveal_code_path', { source, path });
}

export function readCodeLayout() {
  return invokeCommand<CodeLayout | null>('read_code_layout');
}
export function saveCodeLayout(layout: CodeLayout) {
  return invokeCommand<void>('save_code_layout', { layout });
}
