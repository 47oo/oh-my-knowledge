import { createHash, randomBytes } from 'node:crypto'
import { constants, copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, win32 } from 'node:path'
import {
  classifyAnyFileKind,
  classifyFileKind,
  classifySourceKind,
  hasBinaryNulByte,
  isExcludedKbPath,
  isInsideAssetsDir,
  isMarkdownPath,
  lowerExtension,
  normalizeRelativePath,
} from '../shared/path.ts'
import {
  canAiEditTextPath,
  canAiOrganizePath,
  DEFAULT_VISIBLE_EXTENSIONS,
  isKnownBinaryExtension,
  matchesExtensionAllowlist,
  type KnowledgeAiPolicy,
} from '../shared/extension-policy.ts'
import type {
  DocPath,
  DocVersion,
  KnowledgeBaseRecord,
  KnowledgeFileKind,
  MarkdownDocument,
  TreeNode,
} from '../shared/types.ts'
import { KbError } from './errors.ts'

const IGNORED_DIRS = new Set(['node_modules', '.git', '.obsidian', '.svn', '.hg'])
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const HARDLINK_FALLBACK_CODES = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EXDEV',
  'EISDIR',
  'EINVAL',
  'EACCES',
])
const COPYFILE_FALLBACK_CODES = new Set([
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EISDIR',
  'EINVAL',
])

/**
 * Rename a file with brief retry on transient Windows file-lock errors (`EPERM` / `EACCES` / `EBUSY`).
 * @param fromPath - source path.
 * @param toPath - destination path.
 * @param options - optional overrides for deterministic tests.
 */
export async function renameWithRetry(
  fromPath: string,
  toPath: string,
  options: {
    readonly renameFn?: (from: string, to: string) => Promise<void>
    readonly maxAttempts?: number
    readonly baseDelayMs?: number
  } = {},
): Promise<void> {
  const renameFn = options.renameFn ?? rename
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5)
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 20)
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await renameFn(fromPath, toPath)
      return
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
      if (!TRANSIENT_RENAME_CODES.has(code) || attempt === maxAttempts) {
        throw error
      }
      if (baseDelayMs > 0) {
        await new Promise(resolveTimer => setTimeout(resolveTimer, baseDelayMs * attempt))
      }
    }
  }
}

/**
 * Compute optimistic concurrency version from file metadata and content digest.
 * @param mtimeMs - filesystem modification timestamp.
 * @param size - byte size of the file.
 * @param bytes - file contents used to hash content identity.
 * @returns deterministic {@link DocVersion}.
 */
export function computeDocVersion(mtimeMs: number, size: number, bytes: Uint8Array | string): DocVersion {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  return `${Math.trunc(mtimeMs)}:${size}:${hash}` as DocVersion
}

/**
 * Check whether `candidate` is strictly equal to or nested inside `root` after canonicalization.
 * Handles Windows drive-letter casing and filenames beginning with `..` (e.g. `..notes.md`).
 * @param root - realpath-canonicalized root directory.
 * @param candidate - realpath-canonicalized candidate path.
 * @param platform - optional OS platform override for tests.
 * @returns true if candidate stays within root.
 */
export function isWithinRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathApi = platform === 'win32' ? win32 : posix
  const normRoot = platform === 'win32' ? root.toLowerCase() : root
  const normCandidate = platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = pathApi.relative(normRoot, normCandidate)
  return (
    rel === ''
    || (
      rel !== '..'
      && !rel.startsWith(`..${pathApi.sep}`)
      && !rel.startsWith('../')
      && !rel.startsWith('..\\')
      && !pathApi.isAbsolute(rel)
    )
  )
}

/**
 * Compute the physical destination path for a case-only rename while preserving the requested leaf casing.
 * On case-insensitive filesystems (macOS APFS / Windows NTFS), `realpath` on the destination resolves back
 * to the existing entry's old casing, so the leaf name must come from the validated target relative path.
 * @param fromAbsPath - canonical source path on disk.
 * @param toRelPath - validated POSIX destination relative path.
 * @param platform - optional OS platform override for tests.
 * @returns absolute destination path retaining the requested leaf casing.
 */
export function resolveCaseOnlyTargetPath(
  fromAbsPath: string,
  toRelPath: DocPath,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = platform === 'win32' ? win32 : posix
  const leaf = toRelPath.split('/').pop() ?? ''
  return pathApi.join(pathApi.dirname(fromAbsPath), leaf)
}

/**
 * Compute a POSIX relative path inside `realRoot` for a canonicalized path verified by {@link isWithinRoot}.
 * @param realRoot - canonical KB root directory.
 * @param absPath - canonical target path within `realRoot`.
 * @returns POSIX relative {@link DocPath} (empty string for root itself).
 */
export function canonicalRelativePath(realRoot: string, absPath: string): DocPath {
  const rel = relative(realRoot, absPath).replace(/\\/g, '/')
  return (rel === '.' ? '' : rel) as DocPath
}

/**
 * Resolve a relative path inside a knowledge base root while defending against `..` and symlink escapes.
 * Also returns `canonicalRelPath` (the realpath-derived relative path inside `realRoot`) so callers
 * can enforce extension and `assetsDir` checks against both the requested path and any in-root symlink target.
 * @param kb - target knowledge base record.
 * @param rawRelPath - untrusted POSIX/OS relative path.
 * @param options - resolution constraints.
 * @returns canonical KB root, normalized relative path, canonical target relative path, and verified absolute target path.
 */
export async function resolveKbPath(
  kb: KnowledgeBaseRecord,
  rawRelPath: string,
  options: { allowEmpty?: boolean; mustExist?: boolean } = {},
): Promise<{
  readonly realRoot: string
  readonly relPath: DocPath
  readonly canonicalRelPath: DocPath
  readonly absPath: string
}> {
  let relPath: DocPath
  try {
    relPath = normalizeRelativePath(rawRelPath, { allowEmpty: options.allowEmpty })
  } catch (error: unknown) {
    throw new KbError('kb/path-outside-root', error instanceof Error ? error.message : 'Invalid path', { path: rawRelPath })
  }

  let realRoot: string
  try {
    realRoot = await realpath(kb.rootPath)
  } catch (error: unknown) {
    throw new KbError('kb/path-unavailable', `Knowledge base directory is unavailable: "${kb.rootPath}"`, { kbId: kb.id }, { cause: error })
  }

  const candidate = relPath === '' ? realRoot : resolve(realRoot, ...relPath.split('/'))
  if (!isWithinRoot(realRoot, candidate)) {
    throw new KbError('kb/path-outside-root', `Path escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath })
  }

  try {
    const resolvedTarget = await realpath(candidate)
    if (!isWithinRoot(realRoot, resolvedTarget)) {
      throw new KbError('kb/path-outside-root', `Symlink escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath })
    }
    return {
      realRoot,
      relPath,
      canonicalRelPath: canonicalRelativePath(realRoot, resolvedTarget),
      absPath: resolvedTarget,
    }
  } catch (error: unknown) {
    if (error instanceof KbError) throw error
    if (options.mustExist === true) {
      throw new KbError('doc/not-found', `File or directory not found: "${relPath}"`, { kbId: kb.id, path: relPath }, { cause: error })
    }
    const candidateLink = await lstat(candidate).catch((lstatErr: NodeJS.ErrnoException) => {
      if (lstatErr.code === 'ENOENT' || lstatErr.code === 'ENOTDIR') return null
      throw lstatErr
    })
    if (candidateLink?.isSymbolicLink()) {
      throw new KbError('kb/path-outside-root', `Symlink target is unavailable or escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath }, { cause: error })
    }
    // Walk up to the nearest existing ancestor and verify its realpath stays inside realRoot.
    let probe = dirname(candidate)
    let canonicalAbs = candidate
    while (probe !== realRoot && probe !== dirname(probe)) {
      try {
        const realAncestor = await realpath(probe)
        if (!isWithinRoot(realRoot, realAncestor)) {
          throw new KbError('kb/path-outside-root', `Parent symlink escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath })
        }
        const tail = relative(probe, candidate)
        canonicalAbs = tail === '' ? realAncestor : join(realAncestor, tail)
        break
      } catch (ancestorError: unknown) {
        if (ancestorError instanceof KbError) throw ancestorError
        const probeLink = await lstat(probe).catch((lstatErr: NodeJS.ErrnoException) => {
          if (lstatErr.code === 'ENOENT' || lstatErr.code === 'ENOTDIR') return null
          throw lstatErr
        })
        if (probeLink?.isSymbolicLink()) {
          throw new KbError('kb/path-outside-root', `Parent symlink target is unavailable or escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath }, { cause: ancestorError })
        }
        probe = dirname(probe)
      }
    }
    return {
      realRoot,
      relPath,
      canonicalRelPath: canonicalRelativePath(realRoot, canonicalAbs),
      absPath: canonicalAbs,
    }
  }
}

// Keep coordination outside portable folders. Web and Desktop sharing a temp
// directory serialize the version check and publication. Never steal a busy lock.
export async function withFileLock<T>(absPath: string, run: () => Promise<T>): Promise<T> {
  const key = process.platform === 'linux' ? absPath : absPath.normalize().toLowerCase()
  const lock = join(tmpdir(), '.omk-lock-' + createHash('sha256').update(key).digest('hex').slice(0, 24))
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (attempt >= 100) throw new KbError('kb/path-unavailable', 'Document is busy. Retry after the other write completes.', { lock })
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    return await run()
  } finally {
    await rmdir(lock).catch(error => {
      console.warn('[oh-my-knowledge] Could not release file lock', error)
    })
  }
}

type WrittenFile = { readonly size: number; readonly mtimeMs: number }

function isSamePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase()
  }
  return resolve(a) === resolve(b)
}

async function inspectDirectoryStep(dirPath: string, stopBase: string | undefined): Promise<'directory' | 'missing'> {
  let linkInfo
  try {
    linkInfo = await lstat(dirPath)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return 'missing'
    if (code === 'ENOTDIR') {
      throw new KbError('doc/already-exists', 'A file blocks a parent directory segment', { conflict: 'parent-not-directory' }, { cause: error })
    }
    throw error
  }
  if (linkInfo.isSymbolicLink()) {
    let resolvedTarget: string
    try {
      resolvedTarget = await realpath(dirPath)
    } catch (error: unknown) {
      throw new KbError('kb/path-outside-root', 'Directory symlink target cannot be resolved inside knowledge base root', {}, { cause: error })
    }
    if (stopBase !== undefined && !isWithinRoot(stopBase, resolvedTarget)) {
      throw new KbError('kb/path-outside-root', 'Directory symlink escapes knowledge base root')
    }
    const targetInfo = await stat(resolvedTarget)
    if (!targetInfo.isDirectory()) {
      throw new KbError('doc/already-exists', 'A file already exists on the directory path', { conflict: 'parent-not-directory' })
    }
    return 'directory'
  }
  if (!linkInfo.isDirectory()) {
    throw new KbError('doc/already-exists', 'A file already exists on the directory path', { conflict: 'parent-not-directory' })
  }
  return 'directory'
}

/**
 * Create missing directory segments one level at a time while verifying symlinks and non-directory collisions.
 * Avoids recursive `mkdir` root-traversal `EISDIR` failures on Windows virtual/cloud drives (such as Google Drive `G:\`).
 * Throws `KbError('doc/already-exists')` (`details.conflict = 'parent-not-directory'`) when a non-directory file blocks any segment,
 * and `KbError('kb/path-outside-root')` when a directory symlink is dangling or escapes `existingBaseAbs`.
 * @param targetDirAbs - target directory path to ensure; idempotent when `targetDirAbs` already exists as a directory.
 * @param existingBaseAbs - when provided, normalizes as an upper containment bound where upward probing stops and symlink targets must remain; when omitted, walks upward until the nearest existing ancestor directory or filesystem root.
 */
export async function ensureDirectory(targetDirAbs: string, existingBaseAbs?: string): Promise<void> {
  const resolvedTarget = resolve(targetDirAbs)
  let stopBase: string | undefined
  if (existingBaseAbs !== undefined) {
    stopBase = resolve(existingBaseAbs)
    if (!isWithinRoot(stopBase, resolvedTarget)) {
      throw new KbError('kb/path-outside-root', 'Target directory escapes expected base root')
    }
  }

  if ((await inspectDirectoryStep(resolvedTarget, stopBase)) === 'directory') {
    return
  }

  const missing: string[] = [resolvedTarget]
  let current = dirname(resolvedTarget)

  while (current !== dirname(current)) {
    if (stopBase !== undefined) {
      if (isSamePath(current, stopBase) || !isWithinRoot(stopBase, current)) break
    }
    const state = await inspectDirectoryStep(current, stopBase)
    if (state === 'directory') break
    missing.push(current)
    current = dirname(current)
  }

  for (let i = missing.length - 1; i >= 0; i -= 1) {
    const dir = missing[i]!
    try {
      await mkdir(dir)
    } catch (error: unknown) {
      if (error instanceof KbError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'EISDIR' || code === 'EPERM') {
        const afterState = await inspectDirectoryStep(dir, stopBase)
        if (afterState === 'directory') continue
      }
      throw error
    }
  }
}

async function removeTempQuietly(tempPath: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await unlink(tempPath)
      return
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (code === 'ENOENT') return
      if (!TRANSIENT_RENAME_CODES.has(code) || attempt === 3) {
        console.warn('[oh-my-knowledge] Could not remove temporary file', error)
        return
      }
      await new Promise(resolveTimer => setTimeout(resolveTimer, 20 * attempt))
    }
  }
}

/**
 * Stage `data` in a sibling `.omk-tmp-*` file and publish it to `absPath` without overwriting an existing entry.
 * Falls back from `link` to `copyFile(..., COPYFILE_EXCL)` and exclusive `writeFile(..., { flag: 'wx' })` when a
 * virtual or FAT volume rejects hard links (including Windows `ERROR_INVALID_FUNCTION -> EISDIR`), removing any partial
 * destination file if a fallback write fails mid-stream.
 * Throws `KbError('doc/already-exists')` with `details.conflict = 'target'` when `absPath` already exists, or with
 * `details.conflict = 'parent-not-directory'` when an ancestor segment is a regular file.
 * @param absPath - verified destination file path.
 * @param data - file contents to write.
 * @param options - optional containment bound (`existingBaseAbs`) forwarded to {@link ensureDirectory}; when omitted, parent creation walks up to the nearest existing ancestor directory.
 * @returns written byte size and modification timestamp.
 */
export async function createExclusive(
  absPath: string,
  data: string | Uint8Array,
  options: { readonly existingBaseAbs?: string } = {},
): Promise<WrittenFile> {
  await ensureDirectory(dirname(absPath), options.existingBaseAbs)
  const temp = join(dirname(absPath), '.omk-tmp-' + randomBytes(12).toString('hex'))
  await writeFile(temp, data, { flag: 'wx' }).catch(async error => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(temp, { force: true }).catch(() => undefined)
    throw error
  })
  try {
    const info = await stat(temp)
    return await withFileLock(absPath, async () => {
      try {
        await link(temp, absPath)
        return info
      } catch (linkError: unknown) {
        const linkCode = (linkError as NodeJS.ErrnoException).code ?? ''
        if (linkCode === 'EEXIST') {
          throw new KbError('doc/already-exists', 'Destination path already exists', { conflict: 'target' }, { cause: linkError })
        }
        const existing = await lstat(absPath).catch((lstatErr: NodeJS.ErrnoException) => {
          if (lstatErr.code === 'ENOENT') return null
          throw lstatErr
        })
        if (existing !== null) {
          throw new KbError('doc/already-exists', 'Destination path already exists', { conflict: 'target' }, { cause: linkError })
        }
        if (!HARDLINK_FALLBACK_CODES.has(linkCode)) throw linkError
        try {
          await copyFile(temp, absPath, constants.COPYFILE_EXCL)
          return await stat(absPath)
        } catch (copyError: unknown) {
          const copyCode = (copyError as NodeJS.ErrnoException).code ?? ''
          if (copyCode === 'EEXIST') {
            throw new KbError('doc/already-exists', 'Destination path already exists', { conflict: 'target' }, { cause: copyError })
          }
          const afterCopyExisting = await lstat(absPath).catch((lstatErr: NodeJS.ErrnoException) => {
            if (lstatErr.code === 'ENOENT') return null
            throw lstatErr
          })
          if (afterCopyExisting !== null && afterCopyExisting.isDirectory()) {
            throw new KbError('doc/already-exists', 'Destination path already exists', { conflict: 'target' }, { cause: copyError })
          }
          if (!COPYFILE_FALLBACK_CODES.has(copyCode)) {
            if (afterCopyExisting !== null) {
              await unlink(absPath).catch(() => undefined)
            }
            throw copyError
          }
          if (afterCopyExisting !== null) {
            throw new KbError('doc/already-exists', 'Destination path already exists', { conflict: 'target' }, { cause: copyError })
          }
          try {
            await writeFile(absPath, data, { flag: 'wx' })
          } catch (writeError: unknown) {
            const writeCode = (writeError as NodeJS.ErrnoException).code ?? ''
            if (writeCode === 'EEXIST') {
              throw new KbError('doc/already-exists', 'Destination path already exists', { conflict: 'target' }, { cause: writeError })
            }
            await unlink(absPath).catch(() => undefined)
            throw writeError
          }
          return await stat(absPath)
        }
      }
    })
  } finally {
    await removeTempQuietly(temp)
  }
}

/**
 * Atomically write bytes to a target file via sibling temp file + rename.
 * @param absPath - verified destination path.
 * @param data - content to write.
 * @param options - optional containment bound (`existingBaseAbs`) forwarded to {@link ensureDirectory}; when omitted, parent creation walks up to the nearest existing ancestor directory.
 * @returns written byte size and modification timestamp.
 */
export async function atomicWriteFile(
  absPath: string,
  data: string | Uint8Array,
  options: { readonly existingBaseAbs?: string } = {},
): Promise<WrittenFile> {
  await ensureDirectory(dirname(absPath), options.existingBaseAbs)
  const tempPath = join(dirname(absPath), `.omk-tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    await writeFile(tempPath, data)
    const info = await stat(tempPath)
    await renameWithRetry(tempPath, absPath)
    return info
  } catch (error: unknown) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Count supported Markdown and reference files in a directory tree.
 * @param nodes - tree nodes returned by {@link listKnowledgeTree}.
 * @returns markdownCount and sourceCount totals.
 */
export function countTreeFiles(nodes: readonly TreeNode[]): { markdownCount: number; sourceCount: number } {
  let markdownCount = 0
  let sourceCount = 0
  for (const node of nodes) {
    if (node.kind === 'folder') {
      const sub = countTreeFiles(node.children)
      markdownCount += sub.markdownCount
      sourceCount += sub.sourceCount
    } else if (node.fileKind === 'markdown') {
      markdownCount += 1
    } else {
      sourceCount += 1
    }
  }
  return { markdownCount, sourceCount }
}

/**
 * Recursively list visible files and folders inside a knowledge base according to `visibleExtensions`.
 * Always skips hidden directories/files, `node_modules`, configured `assetsDir`, and symlinks escaping the KB root
 * or targeting `assetsDir`.
 * @param kb - target knowledge base record.
 * @param visibleExtensions - normalized lowercase extensions (or `*`) to display; defaults to built-in Markdown and reference formats.
 * @returns sorted tree nodes (folders first, then files).
 */
export async function listKnowledgeTree(
  kb: KnowledgeBaseRecord,
  visibleExtensions: readonly string[] = DEFAULT_VISIBLE_EXTENSIONS,
): Promise<TreeNode[]> {
  const { realRoot } = await resolveKbPath(kb, '', { allowEmpty: true, mustExist: true })
  const visitedDirs = new Set<string>([realRoot])

  const walk = async (dirAbs: string, dirRel: string): Promise<TreeNode[]> => {
    const entries = await readdir(dirAbs, { withFileTypes: true })
    const folders: TreeNode[] = []
    const files: TreeNode[] = []

    for (const entry of entries) {
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue
      const rel = (dirRel === '' ? entry.name : `${dirRel}/${entry.name}`) as DocPath
      if (isInsideAssetsDir(rel, kb.assetsDir)) continue

      const abs = join(dirAbs, entry.name)
      let realEntry: string
      try {
        realEntry = await realpath(abs)
      } catch (_brokenSymlink) {
        // Skip broken symlinks silently rather than failing the whole tree scan.
        continue
      }
      if (!isWithinRoot(realRoot, realEntry)) continue
      const canonicalRel = canonicalRelativePath(realRoot, realEntry)
      if (isInsideAssetsDir(canonicalRel, kb.assetsDir) || isExcludedKbPath(canonicalRel)) continue

      let info
      try {
        info = await stat(realEntry)
      } catch (_unstatableEntry) {
        // Entry disappeared or became inaccessible during directory scan.
        continue
      }

      if (info.isDirectory()) {
        if (visitedDirs.has(realEntry)) continue
        visitedDirs.add(realEntry)
        const children = await walk(realEntry, rel)
        folders.push({ kind: 'folder', name: entry.name, path: rel, children })
      } else if (info.isFile()) {
        if (
          !matchesExtensionAllowlist(rel, visibleExtensions)
          || !matchesExtensionAllowlist(canonicalRel, visibleExtensions)
        ) {
          continue
        }
        const fileKind = classifyAnyFileKind(canonicalRel)
        files.push({
          kind: 'file',
          name: entry.name,
          path: rel,
          fileKind,
          readOnly: fileKind !== 'markdown' && fileKind !== 'text',
          size: info.size,
          mtimeMs: info.mtimeMs,
        })
      }
    }

    const compareNames = (a: TreeNode, b: TreeNode): number =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    folders.sort(compareNames)
    files.sort(compareNames)
    return [...folders, ...files]
  }

  return walk(realRoot, '')
}

/** Directory tree node returned for AI agent tools (`kb_list`). */
export type AgentTreeNode =
  | {
    readonly kind: 'folder'
    readonly name: string
    readonly path: DocPath
    readonly children: readonly AgentTreeNode[]
  }
  | {
    readonly kind: 'file'
    readonly name: string
    readonly path: DocPath
    readonly fileKind: KnowledgeFileKind
    readonly readOnly: boolean
    readonly size: number
    readonly mtimeMs: number
  }

/**
 * Recursively list files visible to AI tools inside a knowledge base: files matching `visibleExtensions`
 * united with any additional files permitted by the active AI extension policy (`aiOrganizeExtensions` / `aiEditExtensions`).
 * Always skips hidden directories/files, `node_modules`, `assetsDir`, and symlinks targeting `assetsDir` or outside root.
 * @param kb - target knowledge base record.
 * @param policy - optional active AI extension policy.
 * @param visibleExtensions - normalized lowercase extensions (or `*`) visible in the KB directory; defaults to built-in formats.
 * @returns sorted agent tree nodes (folders first, then files).
 */
export async function listAgentKnowledgeTree(
  kb: KnowledgeBaseRecord,
  policy?: KnowledgeAiPolicy,
  visibleExtensions: readonly string[] = DEFAULT_VISIBLE_EXTENSIONS,
): Promise<AgentTreeNode[]> {
  const { realRoot } = await resolveKbPath(kb, '', { allowEmpty: true, mustExist: true })
  const visitedDirs = new Set<string>([realRoot])

  const walk = async (dirAbs: string, dirRel: string): Promise<AgentTreeNode[]> => {
    const entries = await readdir(dirAbs, { withFileTypes: true })
    const folders: AgentTreeNode[] = []
    const files: AgentTreeNode[] = []

    for (const entry of entries) {
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue
      const rel = (dirRel === '' ? entry.name : `${dirRel}/${entry.name}`) as DocPath
      if (isInsideAssetsDir(rel, kb.assetsDir)) continue

      const abs = join(dirAbs, entry.name)
      let realEntry: string
      try {
        realEntry = await realpath(abs)
      } catch (_brokenSymlink) {
        // Skip broken symlinks silently rather than failing the whole tree scan.
        continue
      }
      if (!isWithinRoot(realRoot, realEntry)) continue
      const canonicalRel = canonicalRelativePath(realRoot, realEntry)
      if (isInsideAssetsDir(canonicalRel, kb.assetsDir) || isExcludedKbPath(canonicalRel)) continue

      let info
      try {
        info = await stat(realEntry)
      } catch (_unstatableEntry) {
        // Entry disappeared or became inaccessible during directory scan.
        continue
      }

      if (info.isDirectory()) {
        if (visitedDirs.has(realEntry)) continue
        visitedDirs.add(realEntry)
        const children = await walk(realEntry, rel)
        folders.push({ kind: 'folder', name: entry.name, path: rel, children })
      } else if (info.isFile()) {
        const visible = matchesExtensionAllowlist(rel, visibleExtensions)
          && matchesExtensionAllowlist(canonicalRel, visibleExtensions)
        const editable = policy !== undefined
          ? canAiEditTextPath(rel, policy) && canAiEditTextPath(canonicalRel, policy)
          : isMarkdownPath(rel) && isMarkdownPath(canonicalRel)
        const organizable = policy !== undefined
          ? canAiOrganizePath(rel, policy) && canAiOrganizePath(canonicalRel, policy)
          : false
        if (!visible && !editable && !organizable) continue
        const fileKind = classifyAnyFileKind(canonicalRel)
        files.push({
          kind: 'file',
          name: entry.name,
          path: rel,
          fileKind,
          readOnly: !editable,
          size: info.size,
          mtimeMs: info.mtimeMs,
        })
      }
    }

    const compareNames = (a: AgentTreeNode, b: AgentTreeNode): number =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    folders.sort(compareNames)
    files.sort(compareNames)
    return [...folders, ...files]
  }

  return walk(realRoot, '')
}

/**
 * Read a UTF-8 text document inside a knowledge base and compute its optimistic concurrency version.
 * By default restricts to `.md`; pass `allowAnyText: true` after policy validation for custom text extensions.
 * @param kb - target knowledge base.
 * @param rawPath - relative path to the text file.
 * @param options - optional extension policy override.
 * @returns loaded document with content and version.
 */
export async function readTextDoc(
  kb: KnowledgeBaseRecord,
  rawPath: string,
  options: { readonly allowAnyText?: boolean } = {},
): Promise<MarkdownDocument> {
  const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath, { mustExist: true })
  if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) {
    throw new KbError('kb/path-outside-root', `Cannot read text files inside assets directory "${kb.assetsDir}"`, { path: relPath })
  }
  if (options.allowAnyText === true) {
    if (isKnownBinaryExtension(relPath) || isKnownBinaryExtension(canonicalRelPath)) {
      throw new KbError('doc/invalid-extension', `Binary file cannot be opened as UTF-8 text: "${relPath}"`, { path: relPath })
    }
  } else if (!isMarkdownPath(relPath) || !isMarkdownPath(canonicalRelPath)) {
    throw new KbError('doc/invalid-extension', `Only .md files can be opened as Markdown notes: "${relPath}"`, { path: relPath })
  }
  const info = await stat(absPath)
  if (!info.isFile()) {
    throw new KbError('doc/not-found', `Path is not a regular file: "${relPath}"`, { path: relPath })
  }
  const rawBytes = await readFile(absPath)
  if (options.allowAnyText === true && hasBinaryNulByte(rawBytes)) {
    throw new KbError('doc/invalid-extension', `Binary file cannot be opened as UTF-8 text: "${relPath}"`, {
      path: relPath,
      binaryDetected: true,
    })
  }
  const content = rawBytes.toString('utf8')
  const version = computeDocVersion(info.mtimeMs, info.size, content)
  return {
    kbId: kb.id,
    path: relPath,
    content,
    version,
    mtimeMs: info.mtimeMs,
    size: info.size,
  }
}

/**
 * Read a Markdown document and compute its optimistic concurrency version.
 * @param kb - target knowledge base.
 * @param rawPath - relative path to the `.md` file.
 * @returns loaded Markdown document.
 */
export async function readMarkdownDoc(kb: KnowledgeBaseRecord, rawPath: string): Promise<MarkdownDocument> {
  return await readTextDoc(kb, rawPath)
}

/**
 * Save a UTF-8 text document with optional optimistic concurrency check (`expectedVersion`).
 * By default restricts to `.md`; pass `allowAnyText: true` after policy validation for custom text extensions.
 * @param kb - target knowledge base.
 * @param rawPath - relative path to the file.
 * @param content - full text to persist.
 * @param expectedVersion - optional prior version for CAS conflict detection.
 * @param options - optional extension policy override.
 * @returns saved document with updated version metadata.
 */
export async function saveTextDoc(
  kb: KnowledgeBaseRecord,
  rawPath: string,
  content: string,
  expectedVersion?: string,
  options: { readonly allowAnyText?: boolean } = {},
): Promise<MarkdownDocument> {
  const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath, { mustExist: true })
  if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) {
    throw new KbError('kb/path-outside-root', `Cannot edit text files inside assets directory "${kb.assetsDir}"`, { path: relPath })
  }
  if (options.allowAnyText === true) {
    if (isKnownBinaryExtension(relPath) || isKnownBinaryExtension(canonicalRelPath)) {
      throw new KbError('doc/invalid-extension', `Binary file cannot be edited as UTF-8 text: "${relPath}"`, { path: relPath })
    }
  } else if (!isMarkdownPath(relPath) || !isMarkdownPath(canonicalRelPath)) {
    throw new KbError('doc/invalid-extension', `Only .md files can be edited: "${relPath}"`, { path: relPath })
  }
  return withFileLock(absPath, async () => {
    const current = await readTextDoc(kb, canonicalRelPath, options)
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      throw new KbError('doc/version-conflict', `Document "${relPath}" was modified on disk`, {
        kbId: kb.id,
        path: relPath,
        expectedVersion,
        currentVersion: current.version,
        currentContent: current.content,
      })
    }
    const info = await atomicWriteFile(absPath, content, { existingBaseAbs: realRoot })
    const version = computeDocVersion(info.mtimeMs, info.size, content)
    return {
      kbId: kb.id,
      path: relPath,
      content,
      version,
      mtimeMs: info.mtimeMs,
      size: info.size,
    }
  })
}

/**
 * Save a Markdown document with optional optimistic concurrency check (`expectedVersion`).
 * @param kb - target knowledge base.
 * @param rawPath - relative path to the `.md` file.
 * @param content - full Markdown text to persist.
 * @param expectedVersion - optional prior version for CAS conflict detection.
 * @returns saved Markdown document with updated version metadata.
 */
export async function saveMarkdownDoc(
  kb: KnowledgeBaseRecord,
  rawPath: string,
  content: string,
  expectedVersion?: string,
): Promise<MarkdownDocument> {
  return await saveTextDoc(kb, rawPath, content, expectedVersion)
}

/**
 * Create a new UTF-8 text document inside a knowledge base, refusing to overwrite existing files.
 * By default restricts to `.md`; pass `allowAnyText: true` after policy validation for custom text extensions.
 * @param kb - target knowledge base.
 * @param rawPath - relative path for the new file.
 * @param content - optional initial content.
 * @param options - optional extension policy override.
 * @returns newly created document metadata.
 */
export async function createTextDoc(
  kb: KnowledgeBaseRecord,
  rawPath: string,
  content = '',
  options: { readonly allowAnyText?: boolean } = {},
): Promise<MarkdownDocument> {
  const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath)
  if (options.allowAnyText === true) {
    if (isKnownBinaryExtension(relPath) || isKnownBinaryExtension(canonicalRelPath)) {
      throw new KbError('doc/invalid-extension', `Binary file cannot be created as UTF-8 text: "${relPath}"`, { path: relPath })
    }
  } else if (!isMarkdownPath(relPath) || !isMarkdownPath(canonicalRelPath)) {
    throw new KbError('doc/invalid-extension', `New notes must end with .md: "${relPath}"`, { path: relPath })
  }
  if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) {
    throw new KbError('kb/path-outside-root', `Cannot create text files inside assets directory "${kb.assetsDir}"`, { path: relPath })
  }
  let info: WrittenFile
  try {
    info = await createExclusive(absPath, content, { existingBaseAbs: realRoot })
  } catch (error: unknown) {
    if (error instanceof KbError && error.code === 'doc/already-exists') {
      let msg = `Document already exists: "${relPath}"`
      if (error.details.conflict === 'parent-not-directory') {
        msg = `Parent path is an existing file, not a directory: "${relPath}"`
      }
      throw new KbError('doc/already-exists', msg, { kbId: kb.id, path: relPath, conflict: error.details.conflict }, { cause: error })
    }
    throw error
  }
  const version = computeDocVersion(info.mtimeMs, info.size, content)
  return {
    kbId: kb.id,
    path: relPath,
    content,
    version,
    mtimeMs: info.mtimeMs,
    size: info.size,
  }
}

/**
 * Create a new Markdown document inside a knowledge base, refusing to overwrite existing files.
 * @param kb - target knowledge base.
 * @param rawPath - relative path ending in `.md`.
 * @param content - optional initial content.
 * @returns newly created Markdown document.
 */
export async function createMarkdownDoc(
  kb: KnowledgeBaseRecord,
  rawPath: string,
  content = '',
): Promise<MarkdownDocument> {
  return await createTextDoc(kb, rawPath, content)
}

/**
 * Create a subdirectory inside a knowledge base.
 * Idempotent when `rawPath` already exists as a directory; throws `KbError('doc/already-exists')` when a non-directory
 * file occupies `rawPath` or any ancestor segment, and `KbError('kb/path-outside-root')` on reserved `assetsDir` or root escape.
 * @param kb - target knowledge base.
 * @param rawPath - relative folder path.
 * @returns normalized relative path of the ensured directory.
 */
export async function createFolder(kb: KnowledgeBaseRecord, rawPath: string): Promise<DocPath> {
  const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath)
  if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) {
    throw new KbError('kb/path-outside-root', `Cannot manage reserved assets directory "${kb.assetsDir}"`, { path: relPath })
  }
  try {
    await ensureDirectory(absPath, realRoot)
  } catch (error: unknown) {
    if (error instanceof KbError && error.code === 'doc/already-exists') {
      throw new KbError('doc/already-exists', `File already exists at folder path: "${relPath}"`, { kbId: kb.id, path: relPath }, { cause: error })
    }
    throw error
  }
  return relPath
}

/**
 * Move or rename a file or folder inside a knowledge base.
 * When `allowSource` is false (AI tool calls), only `.md` files may be moved.
 * @param kb - target knowledge base.
 * @param rawFrom - source relative path.
 * @param rawTo - destination relative path.
 * @param options - permission controls.
 * @returns normalized source and destination paths.
 */
export async function moveEntry(
  kb: KnowledgeBaseRecord,
  rawFrom: string,
  rawTo: string,
  options: {
    readonly allowSource?: boolean
    readonly allowedExtensions?: readonly string[]
    readonly allowAnyExtension?: boolean
  } = {},
): Promise<{ readonly fromPath: DocPath; readonly toPath: DocPath }> {
  const from = await resolveKbPath(kb, rawFrom, { mustExist: true })
  const to = await resolveKbPath(kb, rawTo)
  if (from.relPath === to.relPath) return { fromPath: from.relPath, toPath: to.relPath }
  if (
    isInsideAssetsDir(from.relPath, kb.assetsDir)
    || isInsideAssetsDir(from.canonicalRelPath, kb.assetsDir)
    || isInsideAssetsDir(to.relPath, kb.assetsDir)
    || isInsideAssetsDir(to.canonicalRelPath, kb.assetsDir)
  ) {
    throw new KbError('kb/path-outside-root', 'Cannot move entries into or out of assets directory', {
      fromPath: from.relPath,
      toPath: to.relPath,
    })
  }

  if (
    options.allowedExtensions !== undefined
    && (
      isExcludedKbPath(from.relPath)
      || isExcludedKbPath(from.canonicalRelPath)
      || isExcludedKbPath(to.relPath)
      || isExcludedKbPath(to.canonicalRelPath)
    )
  ) {
    throw new KbError('kb/path-outside-root', 'Cannot move hidden or excluded directory entries', {
      fromPath: from.relPath,
      toPath: to.relPath,
    })
  }

  return withFileLock(from.absPath, () => moveResolved(kb, from, to, options))
}

type ResolvedKbPath = Awaited<ReturnType<typeof resolveKbPath>>

async function moveResolved(
  kb: KnowledgeBaseRecord,
  from: ResolvedKbPath,
  to: ResolvedKbPath,
  options: NonNullable<Parameters<typeof moveEntry>[3]>,
): Promise<{ readonly fromPath: DocPath; readonly toPath: DocPath }> {
  const fromStat = await lstat(from.absPath)
  if (fromStat.isFile()) {
    const fromExt = lowerExtension(from.relPath)
    const fromCanonicalExt = lowerExtension(from.canonicalRelPath)
    const toExt = lowerExtension(to.relPath)
    const toCanonicalExt = lowerExtension(to.canonicalRelPath)
    if (options.allowAnyExtension === true) {
      if (fromExt !== toExt || fromCanonicalExt !== toCanonicalExt) {
        throw new KbError('doc/invalid-extension', `Destination must preserve file extension (${fromCanonicalExt || 'none'}): "${to.relPath}"`, {
          fromPath: from.relPath,
          toPath: to.relPath,
        })
      }
    } else if (options.allowedExtensions !== undefined) {
      if (
        !matchesExtensionAllowlist(from.relPath, options.allowedExtensions)
        || !matchesExtensionAllowlist(from.canonicalRelPath, options.allowedExtensions)
      ) {
        if (options.allowSource === true) {
          throw new KbError('doc/invalid-extension', `File "${from.relPath}" is not permitted by configured visible file extensions`, {
            path: from.relPath,
          })
        }
        throw new KbError('kb/source-read-only', `File "${from.relPath}" is not permitted by configured AI move/delete extensions`, {
          path: from.relPath,
        })
      }
      if (
        !matchesExtensionAllowlist(to.relPath, options.allowedExtensions)
        || !matchesExtensionAllowlist(to.canonicalRelPath, options.allowedExtensions)
      ) {
        if (options.allowSource === true) {
          throw new KbError('doc/invalid-extension', `Destination "${to.relPath}" is not permitted by configured visible file extensions`, {
            path: to.relPath,
          })
        }
        throw new KbError('kb/source-read-only', `Destination "${to.relPath}" is not permitted by configured AI move/delete extensions`, {
          path: to.relPath,
        })
      }
      if (fromExt !== toExt || fromCanonicalExt !== toCanonicalExt) {
        throw new KbError('doc/invalid-extension', `Destination must preserve file extension (${fromCanonicalExt || 'none'}): "${to.relPath}"`, {
          fromPath: from.relPath,
          toPath: to.relPath,
        })
      }
    } else {
      const fromKind = classifyFileKind(from.relPath)
      const fromCanonicalKind = classifyFileKind(from.canonicalRelPath)
      if (fromKind === undefined || fromCanonicalKind === undefined || fromKind !== fromCanonicalKind) {
        throw new KbError('doc/invalid-extension', `Unsupported file type: "${from.relPath}"`, { path: from.relPath })
      }
      if (fromKind !== 'markdown' && options.allowSource !== true) {
        throw new KbError('kb/source-read-only', `Reference file "${from.relPath}" is read-only for AI tools`, { path: from.relPath })
      }
      const toKind = classifyFileKind(to.relPath)
      const toCanonicalKind = classifyFileKind(to.canonicalRelPath)
      if (toKind !== fromKind || toCanonicalKind !== fromKind) {
        throw new KbError('doc/invalid-extension', `Destination must preserve file type (${fromKind}): "${to.relPath}"`, {
          fromPath: from.relPath,
          toPath: to.relPath,
        })
      }
    }
  } else if (fromStat.isDirectory()) {
    if (options.allowSource !== true) {
      throw new KbError('kb/source-read-only', 'AI tools may only move individual files permitted by configured extensions', { path: from.relPath })
    }
    const isCaseOnlyDirRename = from.relPath.toLowerCase() === to.relPath.toLowerCase()
    if (!isCaseOnlyDirRename && isWithinRoot(from.absPath, to.absPath)) {
      throw new KbError('kb/bad-request', 'Cannot move a folder into itself', { fromPath: from.relPath, toPath: to.relPath })
    }
  }

  let caseOnlyRename = false
  try {
    const toStat = await lstat(to.absPath)
    if (
      from.relPath.toLowerCase() === to.relPath.toLowerCase()
      && fromStat.dev === toStat.dev
      && fromStat.ino === toStat.ino
    ) {
      // On case-insensitive filesystems (macOS APFS / Windows NTFS), `lstat(to)` resolves to the same inode.
      caseOnlyRename = true
    } else {
      throw new KbError('doc/already-exists', `Target already exists: "${to.relPath}"`, { path: to.relPath })
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  if (caseOnlyRename) {
    const targetAbsPath = resolveCaseOnlyTargetPath(from.absPath, to.relPath)
    if (targetAbsPath === from.absPath) {
      return { fromPath: from.relPath, toPath: to.relPath }
    }
    const stagingPath = join(dirname(targetAbsPath), `.omk-rename-${process.pid}-${randomBytes(6).toString('hex')}`)
    await renameWithRetry(from.absPath, stagingPath)
    try {
      await renameWithRetry(stagingPath, targetAbsPath)
    } catch (error: unknown) {
      await renameWithRetry(stagingPath, from.absPath).catch(() => undefined)
      throw error
    }
  } else {
    await ensureDirectory(dirname(to.absPath), to.realRoot)
    await withFileLock(to.absPath, async () => {
      try {
        await lstat(to.absPath)
        throw new KbError('doc/already-exists', 'Move destination already exists', { path: to.relPath })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      await renameWithRetry(from.absPath, to.absPath)
    })
  }
  return { fromPath: from.relPath, toPath: to.relPath }
}

/**
 * Delete a file or directory inside a knowledge base.
 * When `allowSource` is false (AI tool calls), only `.md` files may be deleted.
 * @param kb - target knowledge base.
 * @param rawPath - relative path to delete.
 * @param options - permission and recursion controls.
 * @returns deleted normalized path and file kind if it was a file.
 */
export async function deleteEntry(
  kb: KnowledgeBaseRecord,
  rawPath: string,
  options: {
    readonly allowSource?: boolean
    readonly recursive?: boolean
    readonly allowedExtensions?: readonly string[]
    readonly approved?: {
      readonly absPath: string
      readonly version: DocVersion
      readonly size: number
      readonly signal: AbortSignal
    }
  } = {},
): Promise<{ readonly path: DocPath; readonly isDirectory: boolean }> {
  const target = await resolveKbPath(kb, rawPath, { mustExist: true })
  if (isInsideAssetsDir(target.relPath, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) {
    throw new KbError('kb/path-outside-root', 'Cannot delete reserved assets directory entries directly', { path: target.relPath })
  }
  if (
    options.allowedExtensions !== undefined
    && (isExcludedKbPath(target.relPath) || isExcludedKbPath(target.canonicalRelPath))
  ) {
    throw new KbError('kb/path-outside-root', 'Cannot delete hidden or excluded directory entries', { path: target.relPath })
  }
  const info = await stat(target.absPath)
  if (info.isFile()) {
    if (options.allowedExtensions !== undefined) {
      if (
        !matchesExtensionAllowlist(target.relPath, options.allowedExtensions)
        || !matchesExtensionAllowlist(target.canonicalRelPath, options.allowedExtensions)
      ) {
        if (options.allowSource === true) {
          throw new KbError('doc/invalid-extension', `File "${target.relPath}" is not permitted by configured visible file extensions`, {
            path: target.relPath,
          })
        }
        throw new KbError('kb/source-read-only', `File "${target.relPath}" is not permitted by configured AI move/delete extensions`, {
          path: target.relPath,
        })
      }
    } else {
      const isMd = isMarkdownPath(target.relPath) && isMarkdownPath(target.canonicalRelPath)
      const isSource = classifySourceKind(target.relPath) !== undefined && classifySourceKind(target.canonicalRelPath) !== undefined
      if (!isMd && !isSource) {
        throw new KbError('doc/invalid-extension', `Unsupported file cannot be deleted via KB API: "${target.relPath}"`, { path: target.relPath })
      }
      if (!isMd && options.allowSource !== true) {
        throw new KbError('kb/source-read-only', `Reference file "${target.relPath}" is read-only for AI tools`, { path: target.relPath })
      }
    }
    await withFileLock(target.absPath, async () => {
      const approved = options.approved
      if (approved !== undefined) {
        const current = await stat(target.absPath)
        if (approved.absPath !== target.absPath || current.size !== approved.size
          || computeDocVersion(current.mtimeMs, current.size, await readFile(target.absPath)) !== approved.version) {
          throw new KbError('doc/version-conflict', 'The file changed after the deletion preview. Request approval again.')
        }
        approved.signal.throwIfAborted()
      }
      await unlink(target.absPath)
    })
    return { path: target.relPath, isDirectory: false }
  }
  if (info.isDirectory()) {
    if (options.allowSource !== true) {
      throw new KbError('kb/source-read-only', 'AI tools may not delete folders', { path: target.relPath })
    }
    if (options.recursive !== true) {
      const remaining = await readdir(target.absPath)
      if (remaining.length > 0) {
        throw new KbError('kb/bad-request', `Folder "${target.relPath}" is not empty`, { path: target.relPath })
      }
    }
    await rm(target.absPath, { recursive: true, force: false })
    return { path: target.relPath, isDirectory: true }
  }
  throw new KbError('doc/not-found', `Unsupported entry type: "${target.relPath}"`, { path: target.relPath })
}
