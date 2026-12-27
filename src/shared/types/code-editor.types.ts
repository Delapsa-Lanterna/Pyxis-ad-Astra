import type { CsvTableKey } from './project-identity.types';
import type { JsonFileContent } from './file-content.types';
import type { JsonDocumentOrigin } from './document-identity.types';
import type { EntityRecord } from './entity-query.types';
import type { ErrorDiagnostic } from './error.types';
import type { TextFileOpen, TextFileOpenResult } from './text-file-editing.types';

export type CodeDestination =
  | Omit<Extract<EntityRecord, { kind: 'table' }>, 'data' | 'name' | 'cell'>
  | Omit<Extract<EntityRecord, { kind: 'file' }>, 'data' | 'name'>
  | Exclude<JsonDocumentOrigin, { kind: 'entity' }>
  | { kind: 'mission'; id: string };
export interface CodeLocation {
  sessionId: string;
  modRoot: string;
  core: boolean;
  target: CodeDestination;
  field: string | null;
}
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

export type CodeInspection =
  | { kind: 'json'; file: JsonFileContent }
  | { kind: 'csv'; header: string[]; rows: { start: number; ends: number[]; values: string[]; comment: boolean }[] }
  | { kind: 'problem'; offset: number; diagnostic: ErrorDiagnostic };

export interface CodeEditorSources {
  fileRoots: CodeFileRoot[];
  coreRoot: string | null;
  /** Lower JSON layers, in merge order. Entity and file lookup retains fileRoots order. */
  compositionRoots: string[];
  tables: [CsvTableKey, string][];
  revision: number;
  sources: CodeEditorSource[];
  analysisRoots: string[];
}

export interface CodeScriptRequest {
  template: 'modPlugin' | 'hullmod' | 'system' | 'weapon' | 'beam' | 'onHit' | 'onFire' | 'systemAI';
  field: string;
  previous: string;
}
export interface CodeEditorResult extends TextFileOpenResult {
  javaType?: string;
}
export interface CodeEditorOpen {
  sessionId: string;
  modRoot: string;
  files: TextFileOpen[];
  javaType?: string;
  script?: CodeScriptRequest;
  configuration?: { path: string; field: string[]; readOnly: boolean };
}
export interface CodeEditorDelivery extends Pick<CodeEditorOpen, 'files' | 'javaType' | 'script' | 'configuration'> {
  key: string;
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

export type CodePanel = 'diagnostics' | 'references' | 'changes' | 'tasks' | 'output' | 'deploy' | 'log';
export interface CodeView {
  size: number;
  guides: boolean;
  space: boolean;
  wrap: boolean;
  indent: number;
}
export interface CodePosition {
  line: number;
  column: number;
  anchorLine: number;
  anchorColumn: number;
  /** `top` is a pixel offset from this logical line, or from the start of the document when `topLine` is absent. */
  topLine?: number;
  top: number;
  left: number;
}
export interface CodeTab {
  reference: string | null;
  path: string;
  pinned: boolean;
  position: CodePosition;
}
export interface CodeLayout {
  tree: boolean;
  treeWidth: number;
  outline: boolean;
  outlineWidth: number;
  panel: CodePanel | null;
  panelHeight: number;
  side: 'files' | 'search' | 'api';
  overview: boolean;
  follow: boolean;
  view: CodeView;
  treeTop: number;
  outlineTop: number;
  overviewTop: number;
  panelTop: number;
  branches: { reference: string | null; directory: string | null; opened: boolean; expanded: string[]; selected: string | null }[];
  tabs: CodeTab[];
  active: number | null;
  split: { tab: number; vertical: boolean; ratio: number; position: CodePosition } | null;
}
