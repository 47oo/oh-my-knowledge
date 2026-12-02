import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createFolder,
  createMarkdownDoc,
  deleteEntry,
  listKnowledgeTree,
  moveEntry,
  readMarkdownDoc,
  saveMarkdownDoc,
} from '../../src/host/fs-store.ts'
import { KbError } from '../../src/host/errors.ts'
import type { KnowledgeBaseId, KnowledgeBaseRecord } from '../../src/shared/types.ts'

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
})
