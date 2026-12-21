import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildPinnedGitSpec,
  parseGitInstallSpec,
  PluginUpdaterService,
  readInstalledGitCommitFromLockfile,
  type DshPluginManagerLike,
} from '../../src/host/updater.ts'

const SHA_OLD = '1111111111111111111111111111111111111111'
const SHA_NEW = '2222222222222222222222222222222222222222'

async function waitForIdle(updater: PluginUpdaterService): Promise<Awaited<ReturnType<PluginUpdaterService['getStatus']>>> {
  for (let i = 0; i < 60; i += 1) {
    const status = await updater.getStatus()
    if (!status.running) return status
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return await updater.getStatus()
}

describe('PluginUpdaterService', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'omk-updater-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('parses GitHub shorthand, HTTPS, SSH, pinned commit, and path specs accurately', () => {
    const shorthand = parseGitInstallSpec('github:47oo/oh-my-knowledge')
    expect(shorthand).toMatchObject({
      lsRemoteUrl: 'https://github.com/47oo/oh-my-knowledge.git',
      githubSlug: { owner: '47oo', repo: 'oh-my-knowledge' },
      pinnedCommit: null,
      ref: null,
    })
    expect(buildPinnedGitSpec(shorthand!, SHA_NEW)).toBe(`github:47oo/oh-my-knowledge#${SHA_NEW}`)

    const pinned = parseGitInstallSpec(`https://github.com/47oo/oh-my-knowledge.git#${SHA_OLD}&path:sub`)
    expect(pinned).toMatchObject({
      lsRemoteUrl: 'https://github.com/47oo/oh-my-knowledge.git',
      pinnedCommit: SHA_OLD,
      ref: null,
      pathParam: 'path:sub',
    })
    expect(buildPinnedGitSpec(pinned!, SHA_NEW)).toBe(`https://github.com/47oo/oh-my-knowledge.git#${SHA_NEW}&path:sub`)

    const branchSpec = parseGitInstallSpec('git+https://github.com/47oo/oh-my-knowledge.git#main')
    expect(branchSpec).toMatchObject({
      lsRemoteUrl: 'https://github.com/47oo/oh-my-knowledge.git',
      ref: 'main',
      pinnedCommit: null,
    })

    expect(parseGitInstallSpec('oh-my-knowledge@0.1.2')).toBeNull()
    expect(parseGitInstallSpec('file:/tmp/oh-my-knowledge')).toBeNull()
  })

  it('extracts installed Git commit SHA from pnpm-lock.yaml', async () => {
    await writeFile(
      join(tmpDir, 'pnpm-lock.yaml'),
      [
        'lockfileVersion: "9.0"',
        'importers:',
        '  .:',
        '    dependencies:',
        '      oh-my-knowledge:',
        '        specifier: github:47oo/oh-my-knowledge',
        `        version: https://codeload.github.com/47oo/oh-my-knowledge/tar.gz/${SHA_OLD}`,
      ].join('\n'),
    )
    await expect(readInstalledGitCommitFromLockfile(tmpDir)).resolves.toBe(SHA_OLD)
  })

  it('detects Git updates even with unchanged semver, persists 1-hour cache cooldown, and honors force=true', async () => {
    const root = new Context()
    const manager: DshPluginManagerLike = {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        enabled: true,
        source: 'github:47oo/oh-my-knowledge',
      }],
    }
    root.provide('pluginManager' as never, manager as never)
    root.provide('profileContext' as never, { dir: tmpDir, name: 'desktop' } as never)

    let currentTime = 1_000_000
    const resolveGitHead = vi.fn(async () => ({ commit: SHA_NEW, version: '0.1.2' }))
    const storageDir = join(tmpDir, 'storage-a')

    const updater = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir,
      now: () => currentTime,
      resolveGitHead,
      readLockfileCommit: async () => SHA_OLD,
    })

    const first = await updater.checkUpdate()
    expect(first).toMatchObject({
      sourceKind: 'git',
      currentVersion: '0.1.2',
      currentCommit: SHA_OLD,
      latestVersion: '0.1.2',
      latestCommit: SHA_NEW,
      updateAvailable: true,
      canUpdate: true,
      targetSpec: `github:47oo/oh-my-knowledge#${SHA_NEW}`,
      fromCache: false,
      error: null,
    })
    expect(resolveGitHead).toHaveBeenCalledTimes(1)

    // A fresh service instance pointing to the same storageDir reuses the persisted 1-hour cache.
    currentTime += 10 * 60 * 1000
    const reloadedUpdater = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir,
      now: () => currentTime,
      resolveGitHead,
      readLockfileCommit: async () => SHA_OLD,
    })
    const cached = await reloadedUpdater.checkUpdate({ force: false })
    expect(cached.fromCache).toBe(true)
    expect(resolveGitHead).toHaveBeenCalledTimes(1)

    // Force bypasses cooldown immediately.
    const forced = await reloadedUpdater.checkUpdate({ force: true })
    expect(forced.fromCache).toBe(false)
    expect(resolveGitHead).toHaveBeenCalledTimes(2)
  })

  it('isolates check caches and job states across independent Cordis contexts and aborts in-flight checks on dispose', async () => {
    const ctxA = new Context()
    const ctxB = new Context()
    const storageA = join(tmpDir, 'ctx-a')
    const storageB = join(tmpDir, 'ctx-b')

    ctxA.provide('pluginManager' as never, {
      listBundles: async () => [{ name: 'oh-my-knowledge', version: '0.1.2', installed: true, source: 'file:/local/a' }],
    } as never)
    ctxB.provide('pluginManager' as never, {
      listBundles: async () => [{ name: 'oh-my-knowledge', version: '0.1.2', installed: true, source: `github:47oo/oh-my-knowledge#${SHA_OLD}` }],
    } as never)

    const updaterA = new PluginUpdaterService(ctxA, { pluginVersion: '0.1.2', storageDir: storageA })
    const resA = await updaterA.checkUpdate()
    expect(resA.sourceKind).toBe('local')

    let observedAbort = false
    const started = Promise.withResolvers<void>()
    const updaterB = new PluginUpdaterService(ctxB, {
      pluginVersion: '0.1.2',
      storageDir: storageB,
      resolveGitHead: (_parsed, signal) => new Promise((_resolve, reject) => {
        started.resolve()
        signal?.addEventListener('abort', () => {
          observedAbort = true
          reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      }),
    })

    const pendingCheck = updaterB.checkUpdate()
    await started.promise
    await updaterB.dispose()
    await expect(pendingCheck).rejects.toMatchObject({ name: 'AbortError' })
    expect(observedAbort).toBe(true)
  })

  it('detects local path installs, unavailable managers, and npm registry updates without duplicated labels', async () => {
    const localCtx = new Context()
    localCtx.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: 'file:/home/dev/oh-my-knowledge',
      }],
    } as never)

    const localUpdater = new PluginUpdaterService(localCtx, { pluginVersion: '0.1.2', storageDir: join(tmpDir, 's1') })
    const localResult = await localUpdater.checkUpdate({ force: true })
    expect(localResult.sourceKind).toBe('local')
    expect(localResult.canUpdate).toBe(false)
    expect(localResult.updateAvailable).toBe(false)

    const unmanagedCtx = new Context()
    const unmanagedUpdater = new PluginUpdaterService(unmanagedCtx, { pluginVersion: '0.1.2', storageDir: join(tmpDir, 's2') })
    const unmanagedResult = await unmanagedUpdater.checkUpdate({ force: true })
    expect(unmanagedResult.sourceKind).toBe('unavailable')
    expect(unmanagedResult.sourceLabel).toBe('')

    const regCtx = new Context()
    regCtx.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: 'oh-my-knowledge@0.1.2',
        update: 'registry',
      }],
      listVersions: async () => ({
        status: 'listed',
        installed: '0.1.2',
        versions: [
          { version: '0.2.0-beta.1', prerelease: true, bundle: true },
          { version: '0.1.5', prerelease: false, bundle: true },
        ],
      }),
    } as never)

    const regUpdater = new PluginUpdaterService(regCtx, { pluginVersion: '0.1.2', storageDir: join(tmpDir, 's3') })
    const regResult = await regUpdater.checkUpdate({ force: true })
    expect(regResult).toMatchObject({
      sourceKind: 'registry',
      sourceLabel: 'oh-my-knowledge',
      updateAvailable: true,
      canUpdate: true,
      latestVersion: '0.1.5',
      targetSpec: 'oh-my-knowledge@0.1.5',
    })
  })

  it('runs HMR Git self-update via removeBundle + installBundle and persists final status across plugin reload', async () => {
    const root = new Context()
    const calls: string[] = []
    const manager: DshPluginManagerLike = {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: `https://github.com/47oo/oh-my-knowledge.git#${SHA_OLD}`,
      }],
      removeBundle: async (name) => {
        calls.push(`remove:${name}`)
        return { application: 'applied' }
      },
      installBundle: async (spec) => {
        calls.push(`install:${spec}`)
        return { application: 'applied' }
      },
    }
    root.provide('pluginManager' as never, manager as never)
    root.provide('hmr' as never, {} as never)
    const storageDir = join(tmpDir, 'hmr-reload')

    const updaterBeforeReload = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir,
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
    })

    await updaterBeforeReload.startUpdate()
    const finalStatus = await waitForIdle(updaterBeforeReload)
    expect(finalStatus.step).toBe('completed')
    expect(finalStatus.restartRequired).toBe(false)
    expect(calls).toEqual([
      'remove:oh-my-knowledge',
      `install:https://github.com/47oo/oh-my-knowledge.git#${SHA_NEW}`,
    ])

    // Simulate a fresh Host plugin instance loaded after HMR reload: status survives in storageDir.
    const updaterAfterReload = new PluginUpdaterService(root, { pluginVersion: '0.1.3', storageDir })
    const reloadedStatus = await updaterAfterReload.getStatus()
    expect(reloadedStatus.step).toBe('completed')
    expect(reloadedStatus.toCommit).toBe(SHA_NEW)
  })

  it('automatically rolls back to the previous pinned commit when HMR Git install fails', async () => {
    const root = new Context()
    const calls: string[] = []
    const manager: DshPluginManagerLike = {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: 'github:47oo/oh-my-knowledge',
      }],
      removeBundle: async (name) => {
        calls.push(`remove:${name}`)
        return { application: 'applied' }
      },
      installBundle: async (spec) => {
        calls.push(`install:${spec}`)
        if (spec.includes(SHA_NEW)) {
          return { application: 'failed', stage: 'install', error: { code: 'operation-error', diagnostic: 'network timeout' } }
        }
        return { application: 'applied' }
      },
    }
    root.provide('pluginManager' as never, manager as never)
    root.provide('hmr' as never, {} as never)
    root.provide('profileContext' as never, { dir: tmpDir } as never)

    const updater = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'rollback'),
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
      readLockfileCommit: async () => SHA_OLD,
    })

    await updater.startUpdate()
    const finalStatus = await waitForIdle(updater)
    expect(finalStatus.step).toBe('failed')
    expect(finalStatus.restoredPrevious).toBe(true)
    expect(finalStatus.error).toContain('network timeout')
    expect(calls).toEqual([
      'remove:oh-my-knowledge',
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
      `install:github:47oo/oh-my-knowledge#${SHA_OLD}`,
    ])
  })

  it('reports restart-required when updating on a non-HMR profile and supports registry updateBundle', async () => {
    const root = new Context()
    root.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: `github:47oo/oh-my-knowledge#${SHA_OLD}`,
      }],
      installBundle: async () => ({ application: 'restart-required', restartReason: 'no-hmr' }),
    } as never)

    const updater = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'non-hmr'),
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
    })

    await updater.startUpdate()
    const status = await waitForIdle(updater)
    expect(status.step).toBe('restart-required')
    expect(status.restartRequired).toBe(true)

    const regRoot = new Context()
    const updateBundleSpy = vi.fn(async () => ({
      from: '0.1.2',
      to: '0.1.5',
      step: 'install',
      result: { application: 'applied' as const },
    }))
    regRoot.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: 'oh-my-knowledge@0.1.2',
        update: 'registry',
      }],
      listVersions: async () => ({
        status: 'listed',
        installed: '0.1.2',
        versions: [{ version: '0.1.5', prerelease: false, bundle: true }],
      }),
      updateBundle: updateBundleSpy,
    } as never)

    const regUpdater = new PluginUpdaterService(regRoot, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'reg-update'),
    })
    await regUpdater.startUpdate()
    const regStatus = await waitForIdle(regUpdater)
    expect(regStatus.step).toBe('completed')
    expect(updateBundleSpy).toHaveBeenCalledWith('oh-my-knowledge', '0.1.5')
  })

  it('runs status checks, deduplicates concurrent starts, and cleans up install-log listeners inside a scoped Cordis plugin context', async (t) => {
    const root = new Context()
    t.onTestFinished(() => root.fiber.dispose())
    const calls: string[] = []
    const headGate = Promise.withResolvers<{ commit: string; version: string }>()
    const manager: DshPluginManagerLike = {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: `github:47oo/oh-my-knowledge#${SHA_OLD}`,
      }],
      removeBundle: async (name) => {
        calls.push(`remove:${name}`)
        return { application: 'applied' }
      },
      installBundle: async (spec) => {
        calls.push(`install:${spec}`)
        root.emit('plugin-manager/install-log' as never, { text: 'installing new commit' } as never)
        return { application: 'applied' }
      },
    }
    root.provide('pluginManager' as never, manager as never)
    root.provide('hmr' as never, {} as never)

    let scopedUpdater: PluginUpdaterService | undefined
    await root.plugin({
      name: 'scoped-updater-test',
      inject: [],
      apply(ctx) {
        scopedUpdater = new PluginUpdaterService(ctx, {
          pluginVersion: '0.1.2',
          storageDir: join(tmpDir, 'scoped-plugin'),
          resolveGitHead: () => headGate.promise,
        })
      },
    })

    expect(scopedUpdater).toBeDefined()
    const initialStatus = await scopedUpdater!.getStatus()
    expect(initialStatus.step).toBe('idle')

    const startA = scopedUpdater!.startUpdate()
    const startB = scopedUpdater!.startUpdate()
    headGate.resolve({ commit: SHA_NEW, version: '0.1.3' })
    await Promise.all([startA, startB])

    const finalStatus = await waitForIdle(scopedUpdater!)
    expect(finalStatus.step).toBe('completed')
    expect(finalStatus.logs.some(line => line.includes('installing new commit'))).toBe(true)
    expect(calls).toEqual([
      'remove:oh-my-knowledge',
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
    ])

    // Verify ctx.effect reversed the global install-log listener upon completion.
    root.emit('plugin-manager/install-log' as never, { text: 'stale log after completion' } as never)
    const afterStatus = await scopedUpdater!.getStatus()
    expect(afterStatus.logs.some(line => line.includes('stale log after completion'))).toBe(false)
  })
})
