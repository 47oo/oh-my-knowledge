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
  | 'KB_DOC_NOT_FOUND'
  | 'KB_DOC_ALREADY_EXISTS'
  | 'KB_DOC_CONFLICT'
  | 'KB_INVALID_EXTENSION'
  | 'KB_EDIT_MATCH_FAILED'
  | 'KB_DELETE_UNCONFIRMED'
  | 'KB_EXTRACT_FAILED'

type HarnessErrorConstructor = new (
  message: string,
  code: string,
  options?: ErrorOptions,
) => Error & { readonly code: string }

const HarnessErrorBase = Object.getPrototypeOf(ToolContextUnavailableError) as HarnessErrorConstructor

/**
 * Domain `HarnessError` subclass thrown by Knowledge Base Agent tools so `dsh-tools`
 * preserves `error.info = { name: 'KbToolError', code }` in durable `tool/result` records.
 */
export class KbToolError extends HarnessErrorBase {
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
    case 'source/extract-failed':
    case 'source/preview-unavailable':
    case 'source/render-unavailable':
    case 'kb/bad-request':
    case 'kb/unknown-method':
      return 'KB_EXTRACT_FAILED'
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
  if (error instanceof Error) {
    return new KbToolError('KB_EXTRACT_FAILED', error.message, { cause: error })
  }
  return new KbToolError('KB_EXTRACT_FAILED', String(error))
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
      return 404
    case 'doc/already-exists':
    case 'doc/version-conflict':
    case 'edit/revert-conflict':
      return 409
    case 'asset/too-large':
    case 'source/too-large':
      return 413
    case 'asset/unsupported-type':
    case 'source/unsupported-type':
    case 'doc/invalid-extension':
      return 415
    case 'kb/path-unavailable':
    case 'source/preview-unavailable':
    case 'source/render-unavailable':
      return 503
    case 'kb/bad-request':
    case 'kb/unknown-method':
    case 'source/extract-failed':
      return 400
  }
}
