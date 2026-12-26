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
}
export interface CodeEditorDelivery {
  key: string;
  files: TextFileOpen[];
}
