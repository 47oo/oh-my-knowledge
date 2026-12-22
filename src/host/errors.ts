import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { KbErrorCode } from '../shared/protocol.ts'

/** Structured Host error mapped cleanly to RPC error envelopes and HTTP status codes. */
export class KbError extends Error {
  readonly code: KbErrorCode
  readonly details: Record<string, unknown>

  constructor(code: KbErrorCode, message: string, details: Record<string, unknown> = {}, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'KbError'
    this.code = code
    this.details = details
  }
}

/** Machine-routable `UPPER_SNAKE_CASE` error codes surfaced by Knowledge Base Agent tools on `tool/result`. */
export type KbToolErrorCode =
  | 'KB_NOT_ATTACHED'
  | 'KB_NOT_FOUND'
  | 'KB_PATH_OUTSIDE_ROOT'
  | 'KB_PATH_UNAVAILABLE'
  | 'KB_SOURCE_READ_ONLY'
  | 'KB_BINARY_NOT_EDITABLE'
  | 'KB_DOC_NOT_FOUND'
  | 'KB_DOC_ALREADY_EXISTS'
  | 'KB_DOC_CONFLICT'
  | 'KB_INVALID_EXTENSION'
  | 'KB_EDIT_MATCH_FAILED'
  | 'KB_DELETE_UNCONFIRMED'
  | 'KB_BACKUP_TOO_LARGE'
  | 'KB_UNDO_FAILED'
  | 'KB_UNDO_COMMIT_FAILED'
  | 'KB_FILE_TOO_LARGE'
  | 'KB_IO_FAILED'
  | 'KB_INVALID_REQUEST'
  | 'KB_OPERATION_FAILED'
  | 'KB_EXTRACT_FAILED'

/**
 * Domain `HarnessError` subclass thrown by Knowledge Base Agent tools so `dsh-tools`
 * preserves `error.info = { name: 'KbToolError', code }` in durable `tool/result` records.
 */
export class KbToolError extends HarnessError {
  declare readonly code: KbToolErrorCode

  constructor(code: KbToolErrorCode, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'KbToolError'
  }
}

function mapKbCodeToToolCode(code: KbErrorCode): KbToolErrorCode {
  switch (code) {
    case 'kb/forbidden':
    case 'kb/path-outside-root':
      return 'KB_PATH_OUTSIDE_ROOT'
    case 'kb/not-found':
      return 'KB_NOT_FOUND'
    case 'kb/path-unavailable':
      return 'KB_PATH_UNAVAILABLE'
    case 'kb/source-read-only':
      return 'KB_SOURCE_READ_ONLY'
    case 'doc/not-found':
    case 'asset/not-found':
    case 'edit/not-found':
    case 'version/not-found':
      return 'KB_DOC_NOT_FOUND'
    case 'doc/already-exists':
      return 'KB_DOC_ALREADY_EXISTS'
    case 'doc/version-conflict':
    case 'edit/revert-conflict':
      return 'KB_DOC_CONFLICT'
    case 'doc/invalid-extension':
    case 'asset/unsupported-type':
    case 'source/unsupported-type':
      return 'KB_INVALID_EXTENSION'
    case 'asset/too-large':
    case 'source/too-large':
    case 'version/too-large':
      return 'KB_FILE_TOO_LARGE'
    case 'edit/backup-failed':
      return 'KB_UNDO_FAILED'
    case 'edit/commit-failed':
      return 'KB_UNDO_COMMIT_FAILED'
    case 'source/extract-failed':
    case 'source/preview-unavailable':
    case 'source/render-unavailable':
      return 'KB_EXTRACT_FAILED'
    case 'kb/bad-request':
    case 'kb/unknown-method':
      return 'KB_INVALID_REQUEST'
  }
}

/**
 * Normalize an exception caught inside a Knowledge Base tool body into a `HarnessError`
 * while preserving caller cancellation (`AbortError`) and `dsh-tools` native error classes.
 * @param error - caught failure.
 * @param signal - optional tool execution abort signal.
 * @returns structured error ready to rethrow.
 */
export function toKbToolError(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return error
  if (
    error instanceof KbToolError
    || error instanceof ToolArgsError
    || error instanceof ToolContextUnavailableError
    || (error instanceof Error && error.name === 'AbortError')
  ) {
    return error
  }
  if (error instanceof KbError) {
    return new KbToolError(mapKbCodeToToolCode(error.code), error.message, { cause: error })
  }
  if (error instanceof Error && 'syscall' in error && 'code' in error) {
    return new KbToolError('KB_IO_FAILED', error.message, { cause: error })
  }
  return new KbToolError('KB_OPERATION_FAILED', error instanceof Error ? error.message : String(error), { cause: error })
}

/**
 * Map a structured {@link KbErrorCode} to an appropriate HTTP status code for Fetch routes.
 * @param code - domain error code.
 * @returns HTTP status code.
 */
export function httpStatusForKbError(code: KbErrorCode): number {
  switch (code) {
    case 'kb/forbidden':
    case 'kb/path-outside-root':
    case 'kb/source-read-only':
      return 403
    case 'kb/not-found':
    case 'doc/not-found':
    case 'asset/not-found':
    case 'edit/not-found':
    case 'version/not-found':
      return 404
    case 'doc/already-exists':
    case 'doc/version-conflict':
    case 'edit/revert-conflict':
      return 409
    case 'asset/too-large':
    case 'source/too-large':
    case 'version/too-large':
      return 413
    case 'asset/unsupported-type':
    case 'source/unsupported-type':
    case 'doc/invalid-extension':
      return 415
    case 'kb/path-unavailable':
    case 'source/preview-unavailable':
    case 'source/render-unavailable':
      return 503
    case 'edit/backup-failed':
    case 'edit/commit-failed':
      return 500
    case 'kb/bad-request':
    case 'kb/unknown-method':
    case 'source/extract-failed':
      return 400
  }
}
