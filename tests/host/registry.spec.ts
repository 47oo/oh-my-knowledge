import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'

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
})
