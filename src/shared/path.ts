import type { DocPath, KnowledgeFileKind, SourceFileKind } from './types.ts'

function posixBasename(path: string): string {
  const clean = path.replaceAll('\\', '/').replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx < 0 ? clean : clean.slice(idx + 1)
}

function posixDirname(path: string): string {
  const clean = path.replaceAll('\\', '/').replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx < 0 ? '' : clean.slice(0, idx)
}

function posixRelative(fromDir: string, toPath: string): string {
  const fromParts = fromDir === '' ? [] : fromDir.split('/').filter(Boolean)
  const toParts = toPath.split('/').filter(Boolean)
  let shared = 0
  while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) {
    shared += 1
  }
  const ups = Array<string>(fromParts.length - shared).fill('..')
  const rest = toParts.slice(shared)
  return [...ups, ...rest].join('/')
}

const MARKDOWN_EXTENSIONS = new Set(['.md'])

const SOURCE_EXTENSION_MAP: ReadonlyMap<string, SourceFileKind> = new Map([
  ['.pdf', 'pdf'],
  ['.doc', 'word'],
  ['.docx', 'word'],
  ['.xls', 'excel'],
  ['.xlsx', 'excel'],
  ['.csv', 'csv'],
  ['.tsv', 'csv'],
  ['.ppt', 'ppt'],
  ['.pptx', 'ppt'],
])

const IMAGE_MIME_MAP: ReadonlyMap<string, string> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
])

const SOURCE_MIME_MAP: ReadonlyMap<string, string> = new Map([
  ['.pdf', 'application/pdf'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.tsv', 'text/tab-separated-values; charset=utf-8'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
])

/** Known binary formats blocked from UTF-8 text editing even when `*` is configured. */
export const BINARY_TEXT_EDIT_BLOCKLIST: ReadonlySet<string> = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.bmp',
  '.tif',
  '.tiff',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.mp3',
  '.mp4',
  '.wav',
  '.flac',
  '.ogg',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
  '.bin',
  '.class',
  '.pyc',
  '.sqlite',
  '.db',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
])

/**
 * Extract lowercased file extension (including leading dot), or empty string when absent.
 * @param filename - file name or path.
 * @returns lowercased extension such as `.md` or `.pdf`.
 */
export function lowerExtension(filename: string): string {
  const base = posixBasename(filename)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return ''
  return base.slice(dot).toLowerCase()
}

/**
 * Classify a file path into a built-in knowledge base file kind (Markdown or rich reference document),
 * or `undefined` for custom/other file extensions.
 * @param filename - file name or relative path.
 * @returns built-in file kind or undefined.
 */
export function classifyFileKind(filename: string): 'markdown' | SourceFileKind | undefined {
  const ext = lowerExtension(filename)
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown'
  return SOURCE_EXTENSION_MAP.get(ext)
}

/**
 * Classify any file path into a concrete knowledge base file kind.
 * Built-in Markdown and rich reference formats map to their specialized kinds; supported images map to `'image'`;
 * known binary formats map to `'file'`; all other files (such as `.txt`, `.json`, `.yaml`, `.ts`, `.py`) map to `'text'`.
 * @param filename - file name or relative path.
 * @returns classified knowledge file kind.
 */
export function classifyAnyFileKind(filename: string): KnowledgeFileKind {
  const builtin = classifyFileKind(filename)
  if (builtin !== undefined) return builtin
  const ext = lowerExtension(filename)
  if (IMAGE_MIME_MAP.has(ext)) return 'image'
  if (ext !== '' && BINARY_TEXT_EDIT_BLOCKLIST.has(ext)) return 'file'
  return 'text'
}

/**
 * Probe the leading bytes of a buffer for raw NUL bytes that indicate a binary payload rather than UTF-8 text.
 * @param bytes - raw file bytes.
 * @param probeLimit - maximum leading bytes to scan (defaults to 8192).
 * @returns `true` when a NUL byte is present in the inspected prefix.
 */
export function hasBinaryNulByte(bytes: Uint8Array, probeLimit = 8192): boolean {
  const limit = Math.min(bytes.byteLength, probeLimit)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

/**
 * Check whether a file path is a supported Markdown note (`.md`).
 * @param filename - file name or relative path.
 * @returns true for `.md` files.
 */
export function isMarkdownPath(filename: string): boolean {
  return classifyFileKind(filename) === 'markdown'
}

/**
 * Check whether a file path is a supported read-only reference file.
 * @param filename - file name or relative path.
 * @returns classified source kind, or undefined.
 */
export function classifySourceKind(filename: string): SourceFileKind | undefined {
  return SOURCE_EXTENSION_MAP.get(lowerExtension(filename))
}

/**
 * Resolve the safe MIME type for a supported Markdown image extension.
 * @param filename - image filename or relative path.
 * @returns MIME type string or undefined when unsupported.
 */
export function imageMimeTypeForPath(filename: string): string | undefined {
  return IMAGE_MIME_MAP.get(lowerExtension(filename))
}

/**
 * Resolve the MIME type for a supported reference document extension.
 * @param filename - reference filename or relative path.
 * @returns MIME type string or undefined when unsupported.
 */
export function sourceMimeTypeForPath(filename: string): string | undefined {
  return SOURCE_MIME_MAP.get(lowerExtension(filename))
}

/**
 * Validate and normalize a POSIX path relative to a knowledge base root.
 * Rejects absolute paths, Windows drive letters, NUL bytes, and `..` traversal segments.
 * @param raw - untrusted relative path input.
 * @param options - whether an empty path (root directory) is permitted.
 * @returns normalized POSIX relative path.
 */
export function normalizeRelativePath(raw: string, options: { allowEmpty?: boolean } = {}): DocPath {
  if (raw.includes('\0')) {
    throw new Error('Path contains invalid NUL byte')
  }
  const unified = raw.trim().replaceAll('\\', '/')
  if (/^[A-Za-z]:/.test(unified) || unified.startsWith('/')) {
    throw new Error(`Absolute paths are not allowed: "${raw}"`)
  }
  const trimmed = unified.replace(/^\/+|\/+$/g, '')
  if (trimmed === '' || trimmed === '.') {
    if (options.allowEmpty === true) return '' as DocPath
    throw new Error('Relative path must not be empty')
  }
  const segments = trimmed.split('/')
  const clean: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      throw new Error(`Path traversal is not allowed: "${raw}"`)
    }
    clean.push(segment)
  }
  if (clean.length === 0) {
    if (options.allowEmpty === true) return '' as DocPath
    throw new Error('Relative path must not be empty')
  }
  return clean.join('/') as DocPath
}

/**
 * Sanitize an untrusted filename or title segment into a portable filesystem-safe slug.
 * @param raw - raw filename or title stem.
 * @param fallback - fallback name when sanitization yields empty text.
 * @returns filesystem-safe segment.
 */
export function sanitizeSegment(raw: string, fallback = 'untitled'): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return cleaned === '' ? fallback : cleaned
}

/**
 * Compute a portable POSIX relative path from a Markdown document to an asset file inside the same KB.
 * @param docPath - POSIX relative path of the `.md` document (e.g. `guides/intro.md`).
 * @param assetRelPath - POSIX relative path of the image from KB root (e.g. `assets/pic.png`).
 * @returns relative path suitable for Markdown image syntax.
 */
export function relativeAssetReference(docPath: string, assetRelPath: string): string {
  const docDir = posixDirname(normalizeRelativePath(docPath))
  const assetNorm = normalizeRelativePath(assetRelPath)
  const rel = posixRelative(docDir, assetNorm)
  return rel.startsWith('.') ? rel : `./${rel}`
}

const EXCLUDED_KB_SEGMENTS = new Set(['node_modules', '.git', '.obsidian', '.svn', '.hg'])

/**
 * Check whether any segment of a relative path belongs to a permanently excluded hidden entry
 * (dot-prefixed) or ignored directory (`node_modules`, `.git`, `.obsidian`, `.svn`, `.hg`).
 * @param relPath - relative path inside a knowledge base.
 * @returns `true` when the path must never be listed, read, edited, indexed, or served.
 */
export function isExcludedKbPath(relPath: string): boolean {
  const clean = relPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (clean === '') return false
  for (const segment of clean.split('/')) {
    if (segment === '') continue
    if (segment.startsWith('.') || EXCLUDED_KB_SEGMENTS.has(segment)) return true
  }
  return false
}

/**
 * Check whether a relative path sits inside (or equals) the configured assets directory.
 * @param relPath - normalized POSIX relative path.
 * @param assetsDir - normalized assets directory name.
 * @returns true when the path belongs to the assets directory.
 */
export function isInsideAssetsDir(relPath: string, assetsDir: string): boolean {
  const normPath = relPath.toLowerCase()
  const normAssets = assetsDir.replace(/^\/+|\/+$/g, '').toLowerCase()
  return normPath === normAssets || normPath.startsWith(`${normAssets}/`)
}
