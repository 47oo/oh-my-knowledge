import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, posix, resolve } from 'node:path'
import {
  imageMimeTypeForPath,
  lowerExtension,
  normalizeRelativePath,
  relativeAssetReference,
  sanitizeSegment,
} from '../shared/path.ts'
import { KB_FETCH_ROUTES } from '../shared/protocol.ts'
import type { ImageUploadResult, KnowledgeBaseRecord } from '../shared/types.ts'
import type { ResolvedKnowledgeConfig } from './config.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile, ensureDirectory, isWithinRoot, resolveKbPath } from './fs-store.ts'

/**
 * Sniff the canonical file extension of a supported image from its leading magic bytes.
 * Prevents browser clipboards that label copied JPEG/WebP/GIF images as `image.png` from failing validation.
 * @param bytes - raw uploaded image bytes.
 * @returns canonical extension (`.png`, `.jpg`, `.gif`, `.webp`, `.avif`, `.svg`) or `undefined`.
 */
export function sniffImageExtension(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return undefined
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return '.png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return '.jpg'
  }
  if (
    bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return '.gif'
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return '.webp'
  }
  if (
    bytes.length >= 12
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const brand = Buffer.from(bytes.subarray(8, 12)).toString('ascii')
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') {
      return '.avif'
    }
  }
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1024)))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
  if (
    !/<html[\s>]/i.test(head)
    && (
      head.startsWith('<svg')
      || ((head.startsWith('<?xml') || head.startsWith('<!DOCTYPE svg') || head.startsWith('<!--')) && head.includes('<svg'))
    )
  ) {
    return '.svg'
  }
  return undefined
}

/**
 * Inspect leading magic bytes to verify an uploaded image matches its declared format.
 * @param bytes - raw uploaded file bytes.
 * @param ext - lowercased extension with leading dot.
 * @returns true when bytes match the allowed image format.
 */
export function verifyImageMagicBytes(bytes: Uint8Array, ext: string): boolean {
  const sniffed = sniffImageExtension(bytes)
  if (sniffed === undefined) return false
  if (ext === '.jpeg') return sniffed === '.jpg'
  return sniffed === ext
}

function extensionFromMime(mimeType: string | undefined): string {
  const clean = (mimeType ?? '').split(';')[0]?.trim().toLowerCase()
  switch (clean) {
    case 'image/png': return '.png'
    case 'image/jpeg': return '.jpg'
    case 'image/gif': return '.gif'
    case 'image/webp': return '.webp'
    case 'image/avif': return '.avif'
    case 'image/svg+xml': return '.svg'
    default: return ''
  }
}

/**
 * Build the authenticated Fetch URL for displaying an image relative to a Markdown document.
 * @param kbId - knowledge base id.
 * @param docPath - relative path of the owning `.md` document.
 * @param src - relative image path written inside the Markdown file.
 * @param cacheTag - optional cache-busting revision string.
 * @returns document-relative `/api/oh-my-knowledge/asset?...` URL.
 */
export function buildAssetUrl(kbId: string, docPath: string, src: string, cacheTag?: string): string {
  const params = new URLSearchParams({ kbId, docPath, src })
  if (cacheTag !== undefined) params.set('v', cacheTag)
  return `${KB_FETCH_ROUTES.asset}?${params.toString()}`
}

/**
 * Persist an uploaded Markdown image into `<kb.rootPath>/<kb.assetsDir>/` and return its portable relative path.
 * @param kb - target knowledge base.
 * @param config - resolved plugin configuration (enforces `maxImageBytes`).
 * @param input - owning document path, original filename, MIME type, and raw bytes.
 * @returns upload metadata including portable relative path and Markdown snippet.
 */
export async function saveMarkdownImage(
  kb: KnowledgeBaseRecord,
  config: ResolvedKnowledgeConfig,
  input: {
    readonly docPath: string
    readonly filename: string
    readonly mimeType?: string
    readonly bytes: Uint8Array
  },
): Promise<ImageUploadResult> {
  if (input.bytes.byteLength === 0) {
    throw new KbError('asset/unsupported-type', 'Uploaded image is empty')
  }
  if (input.bytes.byteLength > config.maxImageBytes) {
    throw new KbError('asset/too-large', `Image exceeds limit of ${config.maxImageBytes} bytes`, {
      size: input.bytes.byteLength,
      maxBytes: config.maxImageBytes,
    })
  }

  const declaredExt = lowerExtension(input.filename) || extensionFromMime(input.mimeType)
  const sniffedExt = sniffImageExtension(input.bytes)
  const ext = sniffedExt ?? declaredExt
  const mimeType = imageMimeTypeForPath(`file${ext}`)
  if (mimeType === undefined || !verifyImageMagicBytes(input.bytes, ext)) {
    throw new KbError('asset/unsupported-type', `Unsupported or corrupted image format "${ext || input.mimeType || 'unknown'}"`, {
      filename: input.filename,
      mimeType: input.mimeType,
    })
  }

  const docPath = normalizeRelativePath(input.docPath)
  const realRoot = await realpath(kb.rootPath).catch((error: unknown) => {
    throw new KbError('kb/path-unavailable', `Knowledge base directory is unavailable: "${kb.rootPath}"`, { kbId: kb.id }, { cause: error })
  })

  const digest = createHash('sha256').update(input.bytes).digest('hex').slice(0, 12)
  const dateTag = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  const rawStem = declaredExt !== '' && input.filename.toLowerCase().endsWith(declaredExt)
    ? input.filename.slice(0, Math.max(0, input.filename.length - declaredExt.length))
    : input.filename
  const safeStem = sanitizeSegment(rawStem, 'image').slice(0, 40)
  const storedName = `${dateTag}-${digest}-${safeStem}${ext}`
  const normalizedAssetsDir = kb.assetsDir.replace(/^\/+|\/+$/g, '')
  const resolvedAssetsDir = await resolveKbPath(kb, normalizedAssetsDir)
  const assetRelPath = `${resolvedAssetsDir.relPath}/${storedName}`
  const absAssetPath = resolve(resolvedAssetsDir.absPath, storedName)

  if (!isWithinRoot(realRoot, absAssetPath)) {
    throw new KbError('kb/path-outside-root', 'Computed asset path escapes knowledge base root')
  }

  await ensureDirectory(dirname(absAssetPath), realRoot)
  const realAssetsDir = await realpath(dirname(absAssetPath))
  if (!isWithinRoot(realRoot, realAssetsDir)) {
    throw new KbError('kb/path-outside-root', 'Assets directory symlink escapes knowledge base root')
  }
  try {
    await stat(absAssetPath)
  } catch (_missingAsset) {
    await atomicWriteFile(absAssetPath, input.bytes, { existingBaseAbs: realRoot })
  }

  const relativePath = relativeAssetReference(docPath, assetRelPath)
  const alt = safeStem === 'image' || safeStem === 'blob' ? '' : safeStem
  return {
    kbId: kb.id,
    relativePath,
    markdown: `![${alt}](${relativePath})`,
    assetUrl: buildAssetUrl(kb.id, docPath, relativePath, digest),
    size: input.bytes.byteLength,
    mimeType,
  }
}

/**
 * Serve an image referenced by a Markdown document inside a knowledge base.
 * Supports arbitrary relative paths inside `kb.rootPath` (for mounted existing repositories)
 * while enforcing strict `realpath` confinement and image-only whitelist.
 * @param kb - target knowledge base.
 * @param docPath - relative path of the Markdown file referencing the image.
 * @param rawSrc - relative path from the Markdown image destination.
 * @param request - incoming Fetch request (for `HEAD` and `If-None-Match`).
 * @returns Fetch Response carrying image bytes or `304 Not Modified`.
 */
export async function serveMarkdownAsset(
  kb: KnowledgeBaseRecord,
  docPath: string,
  rawSrc: string,
  request: Request,
): Promise<Response> {
  if (rawSrc.includes('\0')) {
    throw new KbError('kb/path-outside-root', 'Invalid asset path')
  }
  let cleanSrc: string
  try {
    cleanSrc = decodeURIComponent(rawSrc.split(/[?#]/, 1)[0] ?? '').replaceAll('\\', '/')
  } catch (error: unknown) {
    throw new KbError('kb/bad-request', `Malformed asset path encoding: "${rawSrc}"`, { src: rawSrc }, { cause: error })
  }
  if (cleanSrc === '' || cleanSrc.startsWith('/') || /^[A-Za-z]:/.test(cleanSrc)) {
    throw new KbError('kb/path-outside-root', `Only relative asset paths are allowed: "${rawSrc}"`)
  }

  const mimeType = imageMimeTypeForPath(cleanSrc)
  if (mimeType === undefined) {
    throw new KbError('asset/unsupported-type', `Unsupported image asset: "${cleanSrc}"`)
  }

  const realRoot = await realpath(kb.rootPath).catch((error: unknown) => {
    throw new KbError('kb/path-unavailable', `Knowledge base directory is unavailable: "${kb.rootPath}"`, { kbId: kb.id }, { cause: error })
  })

  const normalizedDoc = normalizeRelativePath(docPath, { allowEmpty: true })
  const docDir = normalizedDoc === '' ? '' : posix.dirname(normalizedDoc)
  const joinedRel = posix.normalize(docDir === '' || docDir === '.' ? cleanSrc : `${docDir}/${cleanSrc}`)
  if (joinedRel.startsWith('..') || joinedRel.startsWith('/')) {
    throw new KbError('kb/path-outside-root', `Asset escapes knowledge base root: "${rawSrc}"`)
  }

  const candidate = resolve(realRoot, ...joinedRel.split('/'))
  if (!isWithinRoot(realRoot, candidate)) {
    throw new KbError('kb/path-outside-root', `Asset escapes knowledge base root: "${rawSrc}"`)
  }

  let realTarget: string
  try {
    realTarget = await realpath(candidate)
  } catch (error: unknown) {
    throw new KbError('asset/not-found', `Image asset not found: "${cleanSrc}"`, { src: cleanSrc }, { cause: error })
  }
  if (!isWithinRoot(realRoot, realTarget)) {
    throw new KbError('kb/path-outside-root', `Asset symlink escapes knowledge base root: "${rawSrc}"`)
  }

  const info = await stat(realTarget)
  if (!info.isFile()) {
    throw new KbError('asset/not-found', `Asset path is not a file: "${cleanSrc}"`)
  }

  const etag = `"${Math.trunc(info.mtimeMs).toString(36)}-${info.size.toString(36)}"`
  const headers = new Headers({
    'Content-Type': mimeType,
    'Content-Length': String(info.size),
    'ETag': etag,
    'Cache-Control': 'private, no-cache',
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
  })

  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers })
  }
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers })
  }
  const bytes = await readFile(realTarget)
  return new Response(bytes, { status: 200, headers })
}
