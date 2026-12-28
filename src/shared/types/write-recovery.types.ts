export type WriteRecoveryState = 'before' | 'after' | 'unchanged' | 'changed' | 'intermediate' | 'unknown';

export interface WriteRecoveryFile {
  index: number;
  path: string;
  oldPath?: string;
  originalPath?: string;
  stagedPath?: string;
  directory: boolean;
  state: WriteRecoveryState;
  beforeHash: string | null;
  afterHash: string | null;
  actualHash: string | null;
  oldActualHash?: string | null;
  reason?: string;
}

export interface PendingWriteRecovery {
  pending: true;
  reviewId: string;
  transactionId: string | null;
  operation: 'write' | 'undo' | 'redo' | 'damaged' | 'unsupported';
  startedAtMs: number | null;
  summary: Record<WriteRecoveryState | 'total', number>;
  offset: number;
  nextOffset: number | null;
  files: WriteRecoveryFile[];
}

export type WriteRecoveryStatus = { pending: false } | PendingWriteRecovery;
export interface WriteRecoveryQuery {
  offset?: number;
  limit?: number;
  reviewId?: string;
}
