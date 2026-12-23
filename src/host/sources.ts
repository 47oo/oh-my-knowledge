import { lstat, readFile, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { matchesExtensionAllowlist } from '../shared/extension-policy.ts'
import {
  classifyAnyFileKind,
  classifySourceKind,
  imageMimeTypeForPath,
  isExcludedKbPath,
  isInsideAssetsDir,
  lowerExtension,
  sanitizeSegment,
  sourceMimeTypeForPath,
} from '../shared/path.ts'
import type { DocPath, KnowledgeBaseRecord, SourceUploadResult } from '../shared/types.ts'
import type { ResolvedKnowledgeConfig } from './config.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile, createExclusive, resolveKbPath, withFileLock } from './fs-store.ts'

/**
 * Validate uploaded reference-document bytes against their expected container signature.
 * @param bytes - uploaded bytes.
 * @param ext - lowercased extension with leading dot.
 * @returns true when bytes match the allowed reference format.
 */
export function verifySourceMagicBytes(bytes: Uint8Array, ext: string): boolean {
  if (bytes.length === 0) return false
  switch (ext) {
    case '.pdf':
      return bytes.length >= 5
        && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
    case '.docx':
    case '.xlsx':
    case '.pptx':
      // OOXML ZIP archive header (PK\x03\x04 or empty archive PK\x05\x06)
      return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
        && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
    case '.doc':
    case '.xls':
    case '.ppt':
      // Legacy OLE2 Compound File Binary Format header
      return bytes.length >= 8
        && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
        && bytes[4] === 0xa1 && bytes[5] === 0xb1 && bytes[6] === 0x1a && bytes[7] === 0xe1
    case '.csv':
    case '.tsv': {
      // Allow UTF-16 BOM text files, otherwise reject raw NUL bytes typical of binary payloads.
      const isUtf16Le = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe
      const isUtf16Be = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff
      if (isUtf16Le || isUtf16Be) return true
      const limit = Math.min(bytes.length, 4096)
      for (let i = 0; i < limit; i += 1) {
        if (bytes[i] === 0x00) return false
      }
      return true
    }
    default:
      return false
  }
}

async function readPriorFileBytesForOverwrite(absPath: string, maxBytes: number): Promise<Buffer | undefined> {
  let existingInfo
  try {
    existingInfo = await stat(absPath)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!existingInfo.isFile() || existingInfo.size > maxBytes) return undefined
  return await readFile(absPath)
}

/**
 * Save an uploaded reference document (PDF, Word, Excel, CSV/TSV, PPT) as a pure file inside the KB directory.
 * @param kb - target knowledge base.
 * @param config - resolved plugin configuration (enforces `maxSourceFileBytes`).
 * @param input - target directory, original filename, raw bytes, and overwrite option.
 * @returns persisted file metadata.
 */
export async function saveSourceFile(
  kb: KnowledgeBaseRecord,
  config: ResolvedKnowledgeConfig,
  input: {
    readonly dirPath?: string
    readonly filename: string
    readonly bytes: Uint8Array
    readonly overwrite?: boolean
    /** Optional hook called with the existing file bytes immediately before an overwrite replaces the target. */
    readonly beforeOverwrite?: (path: DocPath, existingBytes: Uint8Array) => Promise<void>
  },
): Promise<SourceUploadResult> {
  if (input.bytes.byteLength === 0) {
    throw new KbError('source/unsupported-type', 'Uploaded reference file is empty')
  }
  if (input.bytes.byteLength > config.maxSourceFileBytes) {
    throw new KbError('source/too-large', `File exceeds limit of ${config.maxSourceFileBytes} bytes`, {
      size: input.bytes.byteLength,
      maxBytes: config.maxSourceFileBytes,
    })
  }

  const ext = lowerExtension(input.filename)
  const fileKind = classifySourceKind(input.filename)
  if (fileKind === undefined || !verifySourceMagicBytes(input.bytes, ext)) {
    throw new KbError('source/unsupported-type', `Unsupported or invalid reference file "${input.filename}"`, {
      filename: input.filename,
    })
  }

  const dir = await resolveKbPath(kb, input.dirPath ?? '', { allowEmpty: true })
  if (dir.relPath !== '' && isInsideAssetsDir(dir.relPath, kb.assetsDir)) {
    throw new KbError('kb/path-outside-root', `Cannot upload reference files into reserved assets directory "${kb.assetsDir}"`)
  }

  const rawStem = input.filename.slice(0, Math.max(0, input.filename.length - ext.length))
  const safeStem = sanitizeSegment(rawStem, 'document')
  for (let counter = 0; ; counter++) {
    const filename = counter === 0 ? safeStem + ext : `${safeStem} (${counter})${ext}`
    const target = await resolveKbPath(kb, posix.join(dir.relPath, filename))
    if (isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) {
      throw new KbError('kb/path-outside-root', 'Cannot upload into the reserved assets directory')
    }
    // Skip occupied names before staging a large upload. Exclusive publication
    // still handles another writer winning the race after this check.
    if (input.overwrite !== true) {
      try {
        await lstat(target.absPath)
        continue
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOTDIR') {
          throw new KbError('doc/already-exists', `Parent path is an existing file, not a directory: "${target.relPath}"`, {
            kbId: kb.id,
            path: target.relPath,
            conflict: 'parent-not-directory',
          }, { cause: error })
        }
        if (code !== 'ENOENT') throw error
      }
    }
    try {
      let info
      if (input.overwrite === true) {
        if (input.beforeOverwrite !== undefined) {
          let existingBytes: Buffer | undefined
          try {
            existingBytes = await readPriorFileBytesForOverwrite(target.absPath, config.maxSourceFileBytes)
          } catch (_unreadablePriorTarget) {
            // Unreadable prior file should not block an explicit overwrite upload.
          }
          if (existingBytes !== undefined) {
            await input.beforeOverwrite(target.relPath, existingBytes)
          }
        }
        info = await withFileLock(target.absPath, () => atomicWriteFile(target.absPath, input.bytes, { existingBaseAbs: target.realRoot }))
      } else {
        info = await createExclusive(target.absPath, input.bytes, { existingBaseAbs: target.realRoot })
      }
      return { kbId: kb.id, path: target.relPath, fileKind, size: info.size, mtimeMs: info.mtimeMs }
    } catch (error: unknown) {
      const isTargetOccupied = error instanceof KbError
        && error.code === 'doc/already-exists'
        && error.details.conflict === 'target'
      if (input.overwrite === true || !isTargetOccupied) {
        if (error instanceof KbError && error.code === 'doc/already-exists') {
          throw new KbError('doc/already-exists', `Parent path is an existing file, not a directory: "${target.relPath}"`, {
            kbId: kb.id,
            path: target.relPath,
            conflict: error.details.conflict,
          }, { cause: error })
        }
        throw error
      }
    }
  }
}

/**
 * Serve an original reference document or visible custom file from a knowledge base for preview or download.
 * Built-in reference documents remain servable unconditionally; other files (such as images, plain text,
 * or binary downloads) require matching `options.allowedExtensions`.
 * @param kb - target knowledge base.
 * @param rawPath - relative path inside the knowledge base.
 * @param request - incoming Fetch request.
 * @param options - download disposition and optional visible-extension allowlist.
 * @returns Fetch Response carrying the original file bytes.
 */
export async function serveSourceFile(
  kb: KnowledgeBaseRecord,
  rawPath: string,
  request: Request,
  options: {
    readonly download?: boolean
    readonly allowedExtensions?: readonly string[]
  } = {},
): Promise<Response> {
  const target = await resolveKbPath(kb, rawPath, { mustExist: true })
  if (
    isInsideAssetsDir(target.relPath, kb.assetsDir)
    || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)
    || isExcludedKbPath(target.relPath)
    || isExcludedKbPath(target.canonicalRelPath)
  ) {
    throw new KbError('kb/path-outside-root', `Cannot serve hidden, ignored, or assets file: "${target.relPath}"`, {
      path: target.relPath,
    })
  }
  let mimeType = sourceMimeTypeForPath(target.canonicalRelPath)
  if (mimeType === undefined) {
    const allowed = options.allowedExtensions
    const isPermittedCustom = allowed !== undefined
      && matchesExtensionAllowlist(target.relPath, allowed)
      && matchesExtensionAllowlist(target.canonicalRelPath, allowed)
    if (!isPermittedCustom) {
      throw new KbError('source/unsupported-type', `File is not a supported reference document: "${target.relPath}"`)
    }
    const imageMime = imageMimeTypeForPath(target.canonicalRelPath)
    if (imageMime !== undefined) {
      mimeType = imageMime
    } else if (classifyAnyFileKind(target.canonicalRelPath) === 'text' || classifyAnyFileKind(target.canonicalRelPath) === 'markdown') {
      mimeType = 'text/plain; charset=utf-8'
    } else {
      mimeType = 'application/octet-stream'
    }
  }
  const info = await stat(target.absPath)
  if (!info.isFile()) {
    throw new KbError('doc/not-found', `Reference file not found: "${target.relPath}"`)
  }

  const etag = `"${Math.trunc(info.mtimeMs).toString(36)}-${info.size.toString(36)}"`
  const filename = posix.basename(target.relPath)
  const headers = new Headers({
    'Content-Type': mimeType,
    'Content-Length': String(info.size),
    'ETag': etag,
    'Cache-Control': 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  })
  if (mimeType === 'image/svg+xml' && options.download !== true) {
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
  }
  if (options.download === true) {
    headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
  }

  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers })
  }
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers })
  }
  const bytes = await readFile(target.absPath)
  return new Response(bytes, { status: 200, headers })
}
