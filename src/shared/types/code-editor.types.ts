import type { ErrorDiagnostic } from './error.types';
import type { TextFileOpen } from './text-file-editing.types';

export interface CodeEditorSource {
  sessionId: string;
  modRoot: string;
  label: string;
  directory: string | null;
  readOnly: boolean;
}
export interface CodeFileRoot {
  sessionId: string | null;
  modRoot: string;
  label: string;
  readOnly: boolean;
}
export type CodeDocument = { kind: 'text'; text: string } | { kind: 'large' | 'binary' } | { kind: 'problem'; diagnostic: ErrorDiagnostic };

export interface CodeEditorSources {
  fileRoots: CodeFileRoot[];
  revision: number;
  sources: CodeEditorSource[];
  analysisRoots: string[];
}

export interface CodeEditorOpen {
  sessionId: string;
  modRoot: string;
  files: TextFileOpen[];
  javaType?: string;
}
export interface CodeEditorDelivery {
  key: string;
  files: TextFileOpen[];
  javaType?: string;
}

export type CodeFileOperation =
  | { kind: 'createFile'; target: string; text: string }
  | { kind: 'createDirectory'; target: string }
  | { kind: 'move' | 'copy'; source: string; target: string }
  | { kind: 'delete'; source: string };
export interface CodeFileChange {
  sessionId: string;
  modRoot: string;
  operation: CodeFileOperation;
  review: string;
}
export interface CodeFilePreview {
  request: CodeFileChange;
  files: string[];
  directories: string[];
  bytes: number;
}
