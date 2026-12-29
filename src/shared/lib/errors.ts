import type { ErrorDiagnostic, ErrorLocation, FeedbackNotice, FeedbackFileTarget, FileReference, FieldProblem } from '@/shared/types';
import { commandErrorCopy } from '@/shared/lib/error-messages';
export type { FileReference } from '@/shared/types';

export class AppError extends Error {
  readonly action?: string;
  readonly code?: string;
  readonly command?: string;
  readonly logContext?: Record<string, string>;
  readonly location: ErrorLocation | null;
  override readonly cause?: unknown;
  readonly userMessage?: string;
  readonly fileTarget?: FeedbackFileTarget;
  readonly issues?: FieldProblem[];

  constructor(
    message: string,
    options: {
      action?: string;
      command?: string;
      logContext?: Record<string, string>;
      code?: string;
      location?: ErrorLocation | null;
      cause?: unknown;
      userMessage?: string;
      fileTarget?: FeedbackFileTarget;
      issues?: FieldProblem[];
    } = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.action = options.action;
    this.command = options.command;
    this.logContext = options.logContext;
    this.code = options.code;
    this.location = options.location ?? null;
    this.cause = options.cause;
    this.userMessage = options.userMessage;
    this.fileTarget = options.fileTarget;
    this.issues = options.issues ?? errorProblemsOf(options.cause);
  }
}

function errorProblemsOf(error: unknown): FieldProblem[] | undefined {
  if (error instanceof AppError) return error.issues;
  if (!error || typeof error !== 'object' || !('issues' in error) || !Array.isArray(error.issues)) return undefined;
  return error.issues.filter((issue): issue is FieldProblem =>
    Boolean(
      issue &&
      typeof issue === 'object' &&
      (issue.severity === 'error' || issue.severity === 'warning') &&
      typeof issue.code === 'string' &&
      typeof issue.path === 'string' &&
      typeof issue.message === 'string',
    ),
  );
}

export function withCause(message: string, cause: unknown, action?: string): AppError {
  return new AppError(message, { action, cause });
}

// The notice identifies the operation. Its details keep each cause without making one file the target of the whole group.
export class AppErrorGroup extends AggregateError {
  constructor(
    readonly code: string,
    errors: unknown[],
  ) {
    const details = errors.map((error) => {
      const { code, location, message } = errorDiagnosticOf(error);
      const at = location?.line ? fileReferenceLocationSuffix(location.line, location.column ?? undefined) : null;
      return [code, location?.path, at, message].filter(Boolean).join(' · ');
    });
    super(errors, details.join('\n'));
  }
}

export class MediaReadError extends AppError {
  constructor(readonly failures: readonly (ErrorDiagnostic | AppError)[]) {
    super(`图片读取失败：${failures.length} 项`, { code: 'resource.read_failed', command: 'query_resource_data_urls' });
  }
}

const pendingSteps = {
  cleanup: '清理临时文件',
  receipt: '确认更改结果',
  versions: '核对文件版本',
  history: '更新撤销记录',
  projection: '刷新项目',
  identity: '核对关联文件',
  delivery: '通知其他窗口',
} satisfies Record<NonNullable<ErrorDiagnostic['committedStage']>, string>;

function wireDiagnostic(error: unknown): ErrorDiagnostic | null {
  if (typeof error !== 'object' || error === null) return null;
  const candidate = error as Partial<ErrorDiagnostic>;
  if (typeof candidate.code !== 'string' || typeof candidate.message !== 'string') return null;
  return {
    code: candidate.code,
    message: candidate.message,
    location: candidate.location ?? null,
    fileTarget: candidate.fileTarget,
    ...(candidate.committedStage && Object.hasOwn(pendingSteps, candidate.committedStage)
      ? { committedStage: candidate.committedStage }
      : {}),
  };
}

export function errorDiagnosticOf(error: unknown): ErrorDiagnostic {
  if (error instanceof AppError) {
    const source = error.cause === undefined ? null : errorDiagnosticOf(error.cause);
    return {
      code: error.code ?? source?.code ?? 'ui.action_failed',
      message: source?.message ?? error.message,
      // An editor can add a file location when wrapping a failed save. Only the interrupted operation knows its exact root.
      location: source?.code === 'recovery.pending' ? source.location : (error.location ?? source?.location ?? null),
      fileTarget: error.fileTarget ?? source?.fileTarget,
      committedStage: source?.committedStage,
    };
  }
  const wire = wireDiagnostic(error);
  if (wire) return wire;
  return {
    code: 'unknown',
    message: error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error',
    location: null,
  };
}

export function commandErrorCode(error: unknown): string | null {
  const code = errorDiagnosticOf(error).code;
  return code === 'unknown' ? null : code;
}

export function errorCodeOf(error: unknown): string {
  return errorDiagnosticOf(error).code;
}

export function errorMessageOf(error: unknown): string {
  return errorDiagnosticOf(error).message;
}

function joinErrorMessages(context: string, source: string): string {
  if (!source || context === source || context.endsWith('：' + source)) return context;
  if (!context || source.startsWith(context + '：')) return source;
  return `${context}：${source}`;
}

function failureMessage(error: unknown): string {
  if (error instanceof AppError && error.userMessage) return error.userMessage;
  if (error instanceof AppError && error.cause !== undefined) {
    const source = failureMessage(error.cause);
    // A file result can rethrow its raw diagnostic as an Error without adding any display context.
    if (error.command || error.message === wireDiagnostic(error.cause)?.message) return source;
    return joinErrorMessages(error.message, source);
  }
  const diagnostic = errorDiagnosticOf(error);
  return commandErrorCopy(diagnostic.code) ?? diagnostic.message;
}

export function formatError(error: unknown, context = ''): string {
  const diagnostic = errorDiagnosticOf(error);
  if (!diagnostic.committedStage) return joinErrorMessages(context, failureMessage(error));
  // A save, delete or undo can finish on disk before its editor catches up.
  if (diagnostic.code === 'write.recovery_abandoned') return '文件已更改。已停止处理剩余步骤。';
  const reason = commandErrorCopy(diagnostic.code) ?? '';
  return '文件已更改，还需' + pendingSteps[diagnostic.committedStage] + '。' + reason;
}

export function errorContextOf(error: unknown): Record<string, string | undefined> {
  if (!(error instanceof AppError)) return {};
  const source = errorContextOf(error.cause);
  return { ...source, ...error.logContext, action: error.action ?? source.action, command: error.command ?? source.command };
}

export function warningNotice(userMessage: string, code: string, message: string): FeedbackNotice {
  return { userMessage, diagnostic: { code, message, location: null } };
}

export function extractFileReferenceFromError(error: unknown): FileReference | null {
  const diagnostic = errorDiagnosticOf(error);
  const location = diagnostic.location;
  if (diagnostic.code === 'recovery.pending') return location?.path ? { path: location.path, message: formatError(error) } : null;
  const path = diagnostic.fileTarget?.path ?? location?.path;
  if (!path) return null;
  return {
    target: diagnostic.fileTarget,
    path,
    line: location?.line ?? undefined,
    column: location?.column ?? undefined,
    message: formatError(error),
  };
}

export function fileReferenceLocationSuffix(line: number, column?: number): string {
  return column ? `第 ${line} 行，第 ${column} 列` : `第 ${line} 行`;
}

export function appendFileReferenceLocation(message: string, reference: FileReference | null): string {
  if (!reference?.line) return message;
  return `${message} (${fileReferenceLocationSuffix(reference.line, reference.column)})`;
}
