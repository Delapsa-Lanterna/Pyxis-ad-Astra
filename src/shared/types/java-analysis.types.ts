export type JavaManagementAction =
  | { kind: 'refresh' | 'download' | 'stop' | 'remove' }
  | { kind: 'directory'; directory: string }
  | { kind: 'probe' | 'test'; javaPath: string };

export interface JavaEnvironment {
  path: string;
  version: string;
  milliseconds: number;
  released: boolean;
  logPath: string | null;
}

export interface JavaLocation {
  line?: number | null;
  column?: number | null;
  role?: string | null;
  context?: string | null;
  sample?: string | null;
  origin?: string | null;
  file: string;
  version: number;
  range: { start: number; end: number };
}
export type JavaBrowsePurpose = 'template' | 'apiPackages' | 'apiTypes' | 'apiMethods' | 'members' | 'type' | 'member';
export type JavaBrowseRequest = { purpose: JavaBrowsePurpose; name?: string; query?: string; offset?: number };
export interface JavaApiEntry {
  typeName: string;
  kind: 'class' | 'interface' | 'enum' | 'annotation' | 'record' | 'field' | 'method' | 'package';
  name: string;
  signature: string;
  key: string;
  origin: string;
}
export interface JavaBrowse {
  template?: string | null;
  binaryName?: string | null;
  purpose: JavaBrowsePurpose;
  project: string;
  revision: number;
  total: number;
  entries: JavaApiEntry[];
  parents: string[];
  declaration: JavaLocation | null;
  documentation?: string | null;
  locations: JavaLocation[];
}
export interface JavaDocumentEdit {
  file: string;
  previousFile?: string;
  version: number;
  source: string | null;
  edits: { from: number; to: number; text: string }[];
}
export type JavaNavigation = 'declaration' | 'references' | 'peek' | 'implementations' | 'supertypes' | 'subtypes' | 'callers' | 'callees';
export type JavaQueryPurpose = 'document' | 'hover' | 'diagnostics' | 'occurrences' | 'game' | JavaNavigation | 'source';
export interface JavaGameArgument {
  target:
    | 'weapon'
    | 'ship'
    | 'system'
    | 'projectile'
    | 'variant'
    | 'skill'
    | 'faction'
    | 'hullmods'
    | 'wings'
    | 'commodities'
    | 'industries'
    | 'abilities'
    | 'marketConditions'
    | 'specialItems'
    | 'texture';
  method: string;
  value: string;
  range: JavaLocation['range'];
}
export interface JavaInspection {
  gameArguments?: JavaGameArgument[];
  binaryName?: string | null;
  purpose: JavaQueryPurpose;
  project: string;
  revision: number;
  file: string;
  version: number;
  source: string | null;
  origin: string | null;
  archiveKind?: 'attached' | 'decompiled' | 'script' | null;
  referenceCount?: number | null;
  inspectedFiles?: number | null;
  documentation?: string | null;
  binding: {
    key?: string | null;
    kind?: number;
    superclass?: string | null;
    interfaces?: string[] | null;
    constant?: string | number | boolean | null;
    name: string;
    owner: string | null;
    type: string | null;
    parameters: string[] | null;
    binary: boolean | null;
  } | null;
  diagnostics: {
    id?: number;
    column?: number;
    file: string;
    version: number;
    start: number;
    end: number;
    line: number;
    message: string;
    severity: string;
  }[];
  outline: {
    references?: number | null;
    detail?: string | null;
    name: string;
    kind: string;
    depth: number;
    range: { start: number; end: number };
  }[];
  locations: JavaLocation[];
}
export type JavaEditPurpose =
  | 'imports'
  | 'quickImport'
  | 'unusedImports'
  | 'removeBom'
  | 'format'
  | 'rename'
  | 'changeSignature'
  | 'moveType'
  | 'extractLocal'
  | 'extractMethod'
  | 'addOverride'
  | 'implement'
  | 'constructor'
  | 'getters'
  | 'setters';
export type JavaAssistPurpose = 'complete' | 'signature' | 'actions' | JavaEditPurpose | 'validate';
export interface JavaSourceEdit {
  file: string;
  version: number;
  source: string;
  target: string | null;
  edits: { from: number; to: number; text: string }[];
}
export interface JavaAssistance {
  assistance: true;
  purpose: JavaAssistPurpose;
  project: string;
  revision: number;
  file: string;
  version: number;
  argument: number;
  candidates: {
    label: string;
    text: string;
    detail: string;
    from: number;
    to: number;
    relevance: number;
    kind?: string;
    owner?: string;
    parameters?: string[];
    names?: string[];
    imports?: JavaSourceEdit['edits'];
  }[];
  files: JavaSourceEdit[];
  choices: { name: string; candidates: string[] }[];
  conflicts: string[];
  actions?: JavaEditPurpose[];
  parameters?: string[];
}

export interface JavaManagementSnapshot {
  revision: number;
  operationKey: string | null;
  queued: number;
  action: JavaManagementAction | null;
  active: boolean;
  phase: string;
  installation: 'unchecked' | 'missing' | 'installed' | 'damaged';
  jdtVersion: string;
  downloadBytes: number;
  installedBytes: number;
  installationPath: string;
  logPath: string;
  stagedBytes: number;
  instances: number;
  projects: number;
  progress: { phase: string; completedBytes: number; totalBytes: number; filesDone: number; filesTotal: number } | null;
  environment: JavaEnvironment | null;
  error: string | null;
}
