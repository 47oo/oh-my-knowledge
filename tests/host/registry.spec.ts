import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { kbMountRequestSchema, kbUpdateRequestSchema } from '../../src/shared/protocol.ts'
import {
  formatKnowledgeBaseTags,
  normalizeManagedFolderName,
  parseKnowledgeBaseTags,
} from '../../src/shared/tags.ts'

describe('KnowledgeBaseRegistry (M1)', () => {
  let baseDir: string
  let managedRoot: string
  let mountedDir: string
  let registryFile: string

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'omk-reg-'))
    managedRoot = join(baseDir, 'managed')
    mountedDir = join(baseDir, 'external-vault')
    registryFile = join(baseDir, 'storage', 'registry.json')
    await mkdtemp(join(tmpdir(), 'omk-noop-')).then(p => rm(p, { recursive: true, force: true }))
  })

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  it('creates managed KB, mounts local folder without writing intrusive files, and never deletes mounted folders on remove', async () => {
    const config = resolveKnowledgeConfig({ defaultRoot: managedRoot })
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(registryFile))

    const managed = await registry.createManaged({ name: 'Product Notes', description: 'Internal docs' })
    expect(managed.kind).toBe('managed')
    expect(existsSync(join(managed.rootPath, 'README.md'))).toBe(true)

    await import('node:fs/promises').then(fs => fs.mkdir(mountedDir, { recursive: true }))
    await writeFile(join(mountedDir, 'hello.md'), '# External\n')

    const mounted = await registry.mountLocal({ name: 'My Vault', rootPath: mountedDir })
    expect(mounted.kind).toBe('mounted')
    // Zero intrusive plugin metadata files written into mounted folder
    expect(await readdir(mountedDir)).toEqual(['hello.md'])

    const listed = await registry.list()
    expect(listed).toHaveLength(2)
    expect(listed.every(item => item.available)).toBe(true)

    // Removing a mounted KB even with deleteFiles:true MUST NOT delete the user's directory
    const removedMounted = await registry.remove(mounted.id, { deleteFiles: true })
    expect(removedMounted.deletedFiles).toBe(false)
    expect(existsSync(join(mountedDir, 'hello.md'))).toBe(true)

    // Removing a managed KB with deleteFiles:true deletes its managed folder
    const removedManaged = await registry.remove(managed.id, { deleteFiles: true })
    expect(removedManaged.deletedFiles).toBe(true)
    expect(existsSync(managed.rootPath)).toBe(false)
  })

  it('preserves exact mount and relocation paths, rejecting whitespace-only input', () => {
    const rootPath = mountedDir + ' '
    expect(kbMountRequestSchema.parse({ rootPath }).rootPath).toBe(rootPath)
    expect(kbUpdateRequestSchema.parse({ kbId: 'kb_1', rootPath }).rootPath).toBe(rootPath)
    expect(kbMountRequestSchema.safeParse({ rootPath: '  ' }).success).toBe(false)
    expect(kbUpdateRequestSchema.safeParse({ kbId: 'kb_1', rootPath: '  ' }).success).toBe(false)
  })

  it('marks unavailable mounted directories without failing list()', async () => {
    const config = resolveKnowledgeConfig({ defaultRoot: managedRoot })
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(registryFile))

    await import('node:fs/promises').then(fs => fs.mkdir(mountedDir, { recursive: true }))
    const mounted = await registry.mountLocal({ name: 'Vanishing Vault', rootPath: mountedDir })
    await rm(mountedDir, { recursive: true, force: true })

    const listed = await registry.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]!.id).toBe(mounted.id)
    expect(listed[0]!.available).toBe(false)
  })

  it('defaults KB name to directory name, preserves CJK/spaces, normalizes tags, and loads legacy registries', async () => {
    expect(parseKnowledgeBaseTags(' #产品, 工作；Product、产品  ')).toEqual(['产品', '工作', 'Product'])
    expect(formatKnowledgeBaseTags(['产品', '工作'])).toBe('产品, 工作')
    expect(normalizeManagedFolderName('   ')).toBeNull()
    expect(normalizeManagedFolderName('///')).toBeNull()
    expect(normalizeManagedFolderName('...')).toBeNull()
    expect(normalizeManagedFolderName('CON')).toBe('CON-kb')

    const config = resolveKnowledgeConfig({ defaultRoot: managedRoot })
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(registryFile))

    // Rejects empty or illegal-only folder names instead of silently falling back to "knowledge-base"
    await expect(registry.createManaged({ name: '///' })).rejects.toMatchObject({ code: 'kb/bad-request' })
    await expect(registry.createManaged({ name: '...' })).rejects.toMatchObject({ code: 'kb/bad-request' })

    // Managed KB preserves Chinese folder name and appends -1 on collision while keeping name synced to folder
    const first = await registry.createManaged({ name: '产品 文档', tags: '产品, 2026，工作' })
    expect(basename(first.rootPath)).toBe('产品 文档')
    expect(first.name).toBe('产品 文档')
    expect(first.tags).toEqual(['产品', '2026', '工作'])

    const second = await registry.createManaged({ name: '产品 文档', tags: ['归档'] })
    expect(basename(second.rootPath)).toBe('产品 文档-1')
    expect(second.name).toBe('产品 文档-1')
    expect(second.tags).toEqual(['归档'])

    // Mounted KB without explicit name uses directory basename and persists tags
    await mkdir(mountedDir, { recursive: true })
    const mounted = await registry.mountLocal({ rootPath: mountedDir, tags: '外部, #Vault' })
    expect(mounted.name).toBe('external-vault')
    expect(mounted.tags).toEqual(['外部', 'Vault'])

    // Editing tags & description preserves directory name
    const updated = await registry.update(mounted.id, { tags: '核心 资料', description: 'Updated' })
    expect(updated.name).toBe('external-vault')
    expect(updated.tags).toEqual(['核心', '资料'])
    expect(updated.description).toBe('Updated')

    // Legacy registry.json without tags field loads seamlessly with empty tags array
    const legacyFile = join(baseDir, 'legacy', 'registry.json')
    await mkdir(dirname(legacyFile), { recursive: true })
    await writeFile(
      legacyFile,
      JSON.stringify({
        version: 1,
        records: [{
          id: 'kb_legacy',
          name: 'Legacy KB',
          description: '',
          rootPath: mountedDir,
          kind: 'mounted',
          assetsDir: 'assets',
          createdAt: 1,
          updatedAt: 2,
        }],
      }),
    )
    const legacyRegistry = new KnowledgeBaseRegistry(config, createFileRegistryStore(legacyFile))
    const legacyRec = await legacyRegistry.get('kb_legacy')
    expect(legacyRec.tags).toEqual([])
  })
})
