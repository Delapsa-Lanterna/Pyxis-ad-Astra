import type { EntityLocationEntry, EntityLocationTarget } from '@/shared/types/entity-query.types';
import type { ErrorDiagnostic } from '@/shared/types/error.types';
/** Metadata for one imported Mod in the workspace */
export interface ModEntry {
  modRoot: string;
  displayName: string;
  version: string;
  status: 'loading' | 'ready' | 'error';
  referenceable?: boolean;
  error?: string;
}

export interface ModOpeningFailureFile {
  path: string;
  line?: number;
  column?: number;
}

export interface ModOpeningFailure {
  modRoot: string;
  message: string;
  diagnostic: ErrorDiagnostic;
  file: ModOpeningFailureFile | null;
}

export interface RelationSubject {
  sessionId: string;
  entry: EntityLocationEntry;
}

export interface CsvFieldSubject extends RelationSubject {
  entry: Extract<EntityLocationEntry, { kind: 'table' }>;
  column: string;
  columns: string[];
}

export type WorkspaceEntityLocation = (Exclude<EntityLocationTarget, { kind: 'projectile' }> | { kind: 'mod-info' | 'misc-config' }) & {
  sessionId: string;
  modRoot: string;
  id: string;
  field?: string;
};

/** Which main-content view is shown */
export type WorkspaceView = 'overview' | 'table' | 'settings' | 'mod-overview' | 'file-history' | 'json-editor' | 'about' | 'file-browser';

/** Which JSON document is shown when currentView === 'json-editor' */
export type JsonEditorPageId = 'mod-info' | 'factions' | 'skins' | 'variants' | 'mission' | 'misc-config';
