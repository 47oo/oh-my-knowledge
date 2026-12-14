import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createFolder,
  createMarkdownDoc,
  deleteEntry,
  isWithinRoot,
  listKnowledgeTree,
  moveEntry,
  readMarkdownDoc,
  renameWithRetry,
  resolveCaseOnlyTargetPath,
  saveMarkdownDoc,
} from '../../src/host/fs-store.ts'
import { KbError } from '../../src/host/errors.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseRecord } from '../../src/shared/types.ts'

describe('fs-store (M1)', () => {
  let rootDir: string
  let outsideDir: string
  let kb: KnowledgeBaseRecord

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'omk-kb-'))
    outsideDir = await mkdtemp(join(tmpdir(), 'omk-outside-'))
    kb = {
      id: 'kb_test' as KnowledgeBaseId,
      name: 'Test KB',
      description: '',
      tags: [],
      rootPath: rootDir,
      kind: 'managed',
      assetsDir: 'assets',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  })

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  })

  it('lists mixed .md and reference files while hiding assets/, dotfiles, and unsupported extensions', async () => {
    await mkdir(join(rootDir, 'assets'), { recursive: true })
    await mkdir(join(rootDir, '.git'), { recursive: true })
    await mkdir(join(rootDir, 'docs'), { recursive: true })

    await writeFile(join(rootDir, 'README.md'), '# Root\n')
    await writeFile(join(rootDir, 'docs', 'guide.md'), '# Guide\n')
    await writeFile(join(rootDir, 'docs', 'spec.pdf'), '%PDF-1.4\n')
    await writeFile(join(rootDir, 'docs', 'data.csv'), 'a,b\n1,2\n')
    await writeFile(join(rootDir, 'docs', 'slides.pptx'), 'PK\x03\x04')
    await writeFile(join(rootDir, 'docs', 'ignored.exe'), 'nope')
    await writeFile(join(rootDir, 'assets', 'hidden.md'), '# Should be hidden\n')
    await writeFile(join(rootDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')

    const tree = await listKnowledgeTree(kb)
    expect(tree.map(n => n.name)).toEqual(['docs', 'README.md'])
    const docsNode = tree[0]!
    expect(docsNode.kind).toBe('folder')
    if (docsNode.kind === 'folder') {
      expect(docsNode.children.map(n => n.name)).toEqual(['data.csv', 'guide.md', 'slides.pptx', 'spec.pdf'])
      expect(docsNode.children.map(n => n.kind === 'file' ? [n.fileKind, n.readOnly] : [])).toEqual([
        ['csv', true],
        ['markdown', false],
        ['ppt', true],
        ['pdf', true],
      ])
    }
  })

  it('blocks path traversal and symlink escapes outside knowledge base root', async () => {
    const secretFile = join(outsideDir, 'secret.md')
    await writeFile(secretFile, 'top secret')
    await symlink(secretFile, join(rootDir, 'escape.md'))

    await expect(readMarkdownDoc(kb, '../secret.md')).rejects.toMatchObject({ code: 'kb/path-outside-root' })
    await expect(readMarkdownDoc(kb, '/etc/passwd')).rejects.toMatchObject({ code: 'kb/path-outside-root' })
    await expect(readMarkdownDoc(kb, 'escape.md')).rejects.toMatchObject({ code: 'kb/path-outside-root' })
  })

  it('enforces CAS optimistic concurrency on saveMarkdownDoc', async () => {
    const created = await createMarkdownDoc(kb, 'notes/todo.md', 'v1')
    const saved = await saveMarkdownDoc(kb, 'notes/todo.md', 'v2', created.version)
    expect(saved.content).toBe('v2')
    expect(saved.version).not.toBe(created.version)

    let caught: unknown
    try {
      await saveMarkdownDoc(kb, 'notes/todo.md', 'stale-overwrite', created.version)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(KbError)
    expect((caught as KbError).code).toBe('doc/version-conflict')
    expect((caught as KbError).details.currentContent).toBe('v2')
  })

  it('prevents AI tools (allowSource=false) from moving or deleting reference files while allowing user actions', async () => {
    await createFolder(kb, 'archive')
    await writeFile(join(rootDir, 'report.pdf'), '%PDF-1.7\n')

    await expect(moveEntry(kb, 'report.pdf', 'archive/report.pdf', { allowSource: false }))
      .rejects.toMatchObject({ code: 'kb/source-read-only' })
    await expect(deleteEntry(kb, 'report.pdf', { allowSource: false }))
      .rejects.toMatchObject({ code: 'kb/source-read-only' })

    const moved = await moveEntry(kb, 'report.pdf', 'archive/report.pdf', { allowSource: true })
    expect(moved.toPath).toBe('archive/report.pdf')
    const deleted = await deleteEntry(kb, 'archive/report.pdf', { allowSource: true })
    expect(deleted.path).toBe('archive/report.pdf')
  })

  it('handles Windows backslash paths, cross-drive checks, and double-dot filenames safely in isWithinRoot', () => {
    expect(isWithinRoot('/kb', '/kb/..notes.md', 'linux')).toBe(true)
    expect(isWithinRoot('/kb', '/kb/sub/..draft.md', 'linux')).toBe(true)
    expect(isWithinRoot('/kb', '/kb/../outside.md', 'linux')).toBe(false)
    expect(isWithinRoot('C:\\Users\\Alice\\KB', 'c:\\users\\alice\\kb\\notes\\a.md', 'win32')).toBe(true)
    expect(isWithinRoot('C:\\Users\\Alice\\KB', 'C:\\Users\\Alice\\Other\\a.md', 'win32')).toBe(false)
    expect(isWithinRoot('C:\\Users\\Alice\\KB', 'D:\\Users\\Alice\\KB\\a.md', 'win32')).toBe(false)
    expect(isWithinRoot('C:\\Users\\Alice\\KB', 'C:\\Users\\Alice\\KB\\..\\secret.md', 'win32')).toBe(false)
  })

  it('preserves requested leaf casing for case-only renames on macOS and Windows', () => {
    expect(resolveCaseOnlyTargetPath('/kb/notes/readme.md', 'notes/README.md' as DocPath, 'darwin'))
      .toBe('/kb/notes/README.md')
    expect(resolveCaseOnlyTargetPath('C:\\Users\\Alice\\KB\\notes\\readme.md', 'notes/README.md' as DocPath, 'win32'))
      .toBe('C:\\Users\\Alice\\KB\\notes\\README.md')
  })

  it('retries transient Windows file-lock errors in renameWithRetry', async () => {
    let attempts = 0
    await renameWithRetry('a.tmp', 'a.md', {
      baseDelayMs: 0,
      maxAttempts: 4,
      renameFn: async () => {
        attempts += 1
        if (attempts < 3) {
          const err = new Error('locked') as NodeJS.ErrnoException
          err.code = attempts === 1 ? 'EPERM' : 'EBUSY'
          throw err
        }
      },
    })
    expect(attempts).toBe(3)

    let nonTransientAttempts = 0
    await expect(renameWithRetry('a.tmp', 'a.md', {
      baseDelayMs: 0,
      maxAttempts: 4,
      renameFn: async () => {
        nonTransientAttempts += 1
        const err = new Error('missing') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      },
    })).rejects.toThrow('missing')
    expect(nonTransientAttempts).toBe(1)
  })

  it('supports case-only renames without triggering doc/already-exists', async () => {
    await createMarkdownDoc(kb, 'notes/readme.md', '# Hello\n')
    const moved = await moveEntry(kb, 'notes/readme.md', 'notes/README.md', { allowSource: false })
    expect(moved).toEqual({ fromPath: 'notes/readme.md', toPath: 'notes/README.md' })
    const doc = await readMarkdownDoc(kb, 'notes/README.md')
    expect(doc.content).toBe('# Hello\n')
  })

  it('allows only one concurrent create or save from the same version', async () => {
    const creates = await Promise.allSettled(['A', 'B'].map(body => createMarkdownDoc(kb, 'race.md', body)))
    expect(creates.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: 'doc/already-exists' } }])
    const original = await readMarkdownDoc(kb, 'race.md')
    const saves = await Promise.allSettled(['C', 'D'].map(body => saveMarkdownDoc(kb, 'race.md', body, original.version)))
    expect(saves.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: 'doc/version-conflict' } }])
    const saved = await readMarkdownDoc(kb, 'race.md')
    expect(saves.filter(r => r.status === 'fulfilled')).toMatchObject([{ value: saved }])
  })
})
