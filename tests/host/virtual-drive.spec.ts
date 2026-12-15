import { lstat, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsMockState = vi.hoisted(() => ({
  linkErrorCode: null as string | null,
  copyFileMode: null as 'eisdir' | 'partial-enospc' | null,
  writeFileDestEnospcOnce: false,
  recursiveMkdirEisdir: false,
  singleMkdirMode: null as 'materialize-then-eisdir' | 'fail-eisdir' | null,
  windowsFileChildLstatEnoent: false,
  virtualRoot: '',
}))

function isMockedPath(candidate: unknown): boolean {
  if (fsMockState.virtualRoot === '') return false
  const rel = relative(fsMockState.virtualRoot, String(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../'))
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async link(existingPath: Parameters<typeof actual.link>[0], newPath: Parameters<typeof actual.link>[1]) {
      if (fsMockState.linkErrorCode !== null && isMockedPath(existingPath)) {
        const code = fsMockState.linkErrorCode
        throw Object.assign(
          new Error(`${code}: illegal operation on a directory, link '${String(existingPath)}' -> '${String(newPath)}'`),
          { errno: -4068, code, syscall: 'link', path: String(existingPath), dest: String(newPath) },
        )
      }
      return actual.link(existingPath, newPath)
    },
    async copyFile(
      src: Parameters<typeof actual.copyFile>[0],
      dest: Parameters<typeof actual.copyFile>[1],
      mode?: Parameters<typeof actual.copyFile>[2],
    ) {
      if (fsMockState.copyFileMode !== null && isMockedPath(src)) {
        if (fsMockState.copyFileMode === 'partial-enospc') {
          await actual.writeFile(dest, 'partial', { flag: 'wx' })
          throw Object.assign(
            new Error(`ENOSPC: no space left on device, copyfile '${String(src)}' -> '${String(dest)}'`),
            { errno: -28, code: 'ENOSPC', syscall: 'copyfile', path: String(src), dest: String(dest) },
          )
        }
        throw Object.assign(
          new Error(`EISDIR: illegal operation on a directory, copyfile '${String(src)}' -> '${String(dest)}'`),
          { errno: -4068, code: 'EISDIR', syscall: 'copyfile', path: String(src), dest: String(dest) },
        )
      }
      return actual.copyFile(src, dest, mode)
    },
    async writeFile(
      file: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) {
      const target = String(file)
      const isTemp = target.includes('.omk-tmp-')
      if (fsMockState.writeFileDestEnospcOnce && !isTemp && isMockedPath(target)) {
        fsMockState.writeFileDestEnospcOnce = false
        await actual.writeFile(file, '', { flag: 'wx' })
        throw Object.assign(
          new Error(`ENOSPC: no space left on device, write '${target}'`),
          { errno: -28, code: 'ENOSPC', syscall: 'write', path: target },
        )
      }
      return actual.writeFile(file, data, options)
    },
    async mkdir(dirPath: Parameters<typeof actual.mkdir>[0], options?: Parameters<typeof actual.mkdir>[1]) {
      const target = String(dirPath)
      if (isMockedPath(target)) {
        const isRecursive = typeof options === 'object' && options !== null && options.recursive === true
        if (fsMockState.recursiveMkdirEisdir && isRecursive) {
          throw Object.assign(
            new Error(`EISDIR: illegal operation on a directory, mkdir '${fsMockState.virtualRoot}'`),
            { errno: -4068, code: 'EISDIR', syscall: 'mkdir', path: fsMockState.virtualRoot },
          )
        }
        if (!isRecursive && fsMockState.singleMkdirMode !== null) {
          if (fsMockState.singleMkdirMode === 'materialize-then-eisdir') {
            await actual.mkdir(dirPath)
          }
          throw Object.assign(
            new Error(`EISDIR: illegal operation on a directory, mkdir '${target}'`),
            { errno: -4068, code: 'EISDIR', syscall: 'mkdir', path: target },
          )
        }
      }
      return actual.mkdir(dirPath, options)
    },
    async lstat(targetPath: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) {
      try {
        return await actual.lstat(targetPath, options)
      } catch (error: unknown) {
        // Windows GetFileAttributesW reports ERROR_PATH_NOT_FOUND (ENOENT) rather than ENOTDIR
        // when probing a child under a regular file.
        if (
          fsMockState.windowsFileChildLstatEnoent
          && isMockedPath(targetPath)
          && (error as NodeJS.ErrnoException).code === 'ENOTDIR'
        ) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${String(targetPath)}'`), {
            code: 'ENOENT',
            syscall: 'lstat',
            path: String(targetPath),
          })
        }
        throw error
      }
    },
  }
})

import { saveMarkdownImage } from '../../src/host/assets.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KbError } from '../../src/host/errors.ts'
import { createFolder, createMarkdownDoc, listKnowledgeTree } from '../../src/host/fs-store.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { saveSourceFile } from '../../src/host/sources.ts'
import type { KnowledgeBaseId, KnowledgeBaseRecord } from '../../src/shared/types.ts'

describe('virtual & cloud drive filesystem compatibility', () => {
  let rootDir: string
  let outsideDir: string
  let kb: KnowledgeBaseRecord

  function resetMockState(): void {
    fsMockState.linkErrorCode = null
    fsMockState.copyFileMode = null
    fsMockState.writeFileDestEnospcOnce = false
    fsMockState.recursiveMkdirEisdir = false
    fsMockState.singleMkdirMode = null
    fsMockState.windowsFileChildLstatEnoent = false
    fsMockState.virtualRoot = ''
  }

  beforeEach(async () => {
    resetMockState()
    rootDir = await mkdtemp(join(tmpdir(), 'omk-virtual-drive-'))
    outsideDir = await mkdtemp(join(tmpdir(), 'omk-virtual-outside-'))
    fsMockState.virtualRoot = rootDir
    kb = {
      id: 'kb_virtual' as KnowledgeBaseId,
      name: '项目知识库',
      description: '',
      tags: [],
      rootPath: rootDir,
      kind: 'mounted',
      assetsDir: 'assets',
      createdAt: 1,
      updatedAt: 1,
    }
  })

  afterEach(async () => {
    resetMockState()
    await rm(rootDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  })

  it('creates Markdown notes and removes .omk-tmp-* when hardlink fails with EISDIR', async () => {
    fsMockState.linkErrorCode = 'EISDIR'
    fsMockState.recursiveMkdirEisdir = true

    const created = await createMarkdownDoc(kb, '第一阶段 架构设计/第一章 概述.md', '# 第一章 概述\n\n内容')
    expect(created.path).toBe('第一阶段 架构设计/第一章 概述.md')
    expect(created.content).toBe('# 第一章 概述\n\n内容')

    const subDir = join(rootDir, '第一阶段 架构设计')
    expect(await readFile(join(subDir, '第一章 概述.md'), 'utf8')).toBe('# 第一章 概述\n\n内容')
    const entries = await readdir(subDir)
    expect(entries.filter(name => name.startsWith('.omk-tmp-'))).toEqual([])

    await expect(createMarkdownDoc(kb, '第一阶段 架构设计/第一章 概述.md', 'dup'))
      .rejects.toMatchObject({ code: 'doc/already-exists' })
  })

  it('falls back to exclusive writeFile and cleans up partial target files on mid-write failures', async () => {
    fsMockState.linkErrorCode = 'EISDIR'
    fsMockState.copyFileMode = 'partial-enospc'

    await expect(createMarkdownDoc(kb, 'notes/ch1.md', '# Ch1\n')).rejects.toMatchObject({ code: 'ENOSPC' })
    await expect(lstat(join(rootDir, 'notes', 'ch1.md'))).rejects.toMatchObject({ code: 'ENOENT' })

    fsMockState.copyFileMode = 'eisdir'
    fsMockState.writeFileDestEnospcOnce = true
    await expect(createMarkdownDoc(kb, 'notes/ch1.md', '# Ch1\n')).rejects.toMatchObject({ code: 'ENOSPC' })
    await expect(lstat(join(rootDir, 'notes', 'ch1.md'))).rejects.toMatchObject({ code: 'ENOENT' })

    const created = await createMarkdownDoc(kb, 'notes/ch1.md', '# Ch1\n')
    expect(created.path).toBe('notes/ch1.md')
    expect(await readFile(join(rootDir, 'notes', 'ch1.md'), 'utf8')).toBe('# Ch1\n')
    await expect(createMarkdownDoc(kb, 'notes/ch1.md', 'dup'))
      .rejects.toMatchObject({ code: 'doc/already-exists' })
  })

  it('uploads reference files on non-hardlink drives and fails immediately when dirPath is an existing file on Windows', async () => {
    fsMockState.linkErrorCode = 'EISDIR'
    fsMockState.recursiveMkdirEisdir = true
    const config = resolveKnowledgeConfig({ defaultRoot: rootDir })

    const first = await saveSourceFile(kb, config, {
      dirPath: '参考资料/规范',
      filename: 'outline.pdf',
      bytes: new TextEncoder().encode('%PDF-1.7 first'),
    })
    expect(first.path).toBe('参考资料/规范/outline.pdf')

    const second = await saveSourceFile(kb, config, {
      dirPath: '参考资料/规范',
      filename: 'outline.pdf',
      bytes: new TextEncoder().encode('%PDF-1.7 second'),
    })
    expect(second.path).toBe('参考资料/规范/outline (1).pdf')

    await writeFile(join(rootDir, 'README.md'), '# Readme\n')
    fsMockState.windowsFileChildLstatEnoent = true

    let caught: unknown
    try {
      await saveSourceFile(kb, config, {
        dirPath: 'README.md',
        filename: 'outline.pdf',
        bytes: new TextEncoder().encode('%PDF-1.7 blocked'),
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(KbError)
    expect((caught as KbError).code).toBe('doc/already-exists')
    expect((caught as KbError).message).not.toContain(rootDir)
  })

  it('creates nested directories step-by-step, distinguishes genuine single-mkdir EISDIR, and blocks file/symlink collisions', async () => {
    fsMockState.recursiveMkdirEisdir = true
    fsMockState.singleMkdirMode = 'materialize-then-eisdir'

    const folderPath = await createFolder(kb, '第一阶段 架构设计/模块清单')
    expect(folderPath).toBe('第一阶段 架构设计/模块清单')
    expect((await stat(join(rootDir, '第一阶段 架构设计', '模块清单'))).isDirectory()).toBe(true)

    const tree = await listKnowledgeTree(kb)
    expect(tree).toMatchObject([
      {
        kind: 'folder',
        name: '第一阶段 架构设计',
        path: '第一阶段 架构设计',
        children: [{ kind: 'folder', name: '模块清单', path: '第一阶段 架构设计/模块清单', children: [] }],
      },
    ])

    // Negative control: when mkdir throws EISDIR and the directory was not created, the error must surface.
    fsMockState.singleMkdirMode = 'fail-eisdir'
    await expect(createFolder(kb, '未创建目录')).rejects.toMatchObject({ code: 'EISDIR' })
    fsMockState.singleMkdirMode = null

    await writeFile(join(rootDir, 'existing.md'), '# Existing\n')
    fsMockState.windowsFileChildLstatEnoent = true
    for (const blocked of ['existing.md', 'existing.md/child', 'existing.md/deep/child']) {
      await expect(createFolder(kb, blocked)).rejects.toMatchObject({ code: 'doc/already-exists' })
    }
    await expect(createMarkdownDoc(kb, 'existing.md/deep/note.md', '# Note')).rejects.toSatisfy((err: unknown) => {
      return err instanceof KbError && err.code === 'doc/already-exists' && !err.message.includes(rootDir)
    })

    // Dangling and escaping symlinks inside KB root must be rejected with kb/path-outside-root
    await symlink(join(outsideDir, 'nonexistent-target'), join(rootDir, 'dangling-dir'))
    await expect(createFolder(kb, 'dangling-dir/sub')).rejects.toMatchObject({ code: 'kb/path-outside-root' })
    await expect(createMarkdownDoc(kb, 'dangling-dir/note.md', '# Escape')).rejects.toMatchObject({ code: 'kb/path-outside-root' })
    expect(await readdir(outsideDir)).toEqual([])
  })

  it('creates managed knowledge bases (even with trailing-slash defaultRoot) and saves assets on virtual drives', async () => {
    fsMockState.linkErrorCode = 'EISDIR'
    fsMockState.recursiveMkdirEisdir = true
    const config = resolveKnowledgeConfig({ defaultRoot: `${join(rootDir, 'managed-root')}/` })
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(rootDir, 'state', 'registry.json')))

    const managed = await registry.createManaged({ name: '技术规范库', description: '云端目录测试' })
    expect(await readFile(join(managed.rootPath, 'README.md'), 'utf8')).toContain('# 技术规范库')

    const pngBytes = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    ])
    const uploaded = await saveMarkdownImage(managed, config, {
      docPath: 'README.md',
      filename: 'cover.png',
      bytes: pngBytes,
    })
    expect(uploaded.relativePath).toMatch(/^\.\/assets\/.*cover\.png$/)
  })
})
