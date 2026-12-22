import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildPinnedGitSpec,
  buildScrubbedGitEnv,
  DEFAULT_INSTALL_RETRY_DELAYS_MS,
  parseGitInstallSpec,
  PluginUpdaterService,
  readInstalledGitCommitFromLockfile,
  verifyGitRepositoryReachable,
  type DshPluginManagerLike,
} from '../../src/host/updater.ts'

const SHA_OLD = '1111111111111111111111111111111111111111'
const SHA_NEW = '2222222222222222222222222222222222222222'

async function waitForIdle(updater: PluginUpdaterService): Promise<Awaited<ReturnType<PluginUpdaterService['getStatus']>>> {
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    const status = await updater.getStatus()
    if (!status.running) return status
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const latest = await updater.getStatus()
  if (latest.running) {
    throw new Error(`Updater job remained running past 4000ms deadline (step=${latest.step})`)
  }
  return latest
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

    const sleeps: number[] = []
    const updater = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'rollback'),
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
      readLockfileCommit: async () => SHA_OLD,
      sleep: async (ms) => { sleeps.push(ms) },
    })

    await updater.startUpdate()
    const finalStatus = await waitForIdle(updater)
    expect(finalStatus.step).toBe('failed')
    expect(finalStatus.restoredPrevious).toBe(true)
    expect(finalStatus.error).toContain('network timeout')
    expect(sleeps).toEqual([...DEFAULT_INSTALL_RETRY_DELAYS_MS])
    expect(calls).toEqual([
      'remove:oh-my-knowledge',
      ...Array.from({ length: 1 + DEFAULT_INSTALL_RETRY_DELAYS_MS.length }, () => `install:github:47oo/oh-my-knowledge#${SHA_NEW}`),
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

  it('aborts before removeBundle when preflight Git connectivity fails even with a fresh cached update check', async (t) => {
    const root = new Context()
    t.onTestFinished(() => root.fiber.dispose())
    const calls: string[] = []
    const manager: DshPluginManagerLike = {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        enabled: true,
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

    const sleeps: number[] = []
    let preflightCalls = 0
    const updater = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'preflight-abort'),
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
      verifyGitReachable: async () => {
        preflightCalls += 1
        throw new Error('fatal: unable to access https://github.com/47oo/oh-my-knowledge.git/: Failed to connect to github.com port 443')
      },
      preflightRetryDelaysMs: [800],
      sleep: async (ms) => { sleeps.push(ms) },
    })

    const cachedCheck = await updater.checkUpdate({ force: true })
    expect(cachedCheck.canUpdate).toBe(true)

    await updater.startUpdate()
    const finalStatus = await waitForIdle(updater)
    expect(finalStatus.step).toBe('failed')
    expect(finalStatus.restoredPrevious).toBe(false)
    expect(finalStatus.error).toContain('Failed to connect to github.com')
    expect(preflightCalls).toBe(2)
    expect(sleeps).toEqual([800])
    expect(calls).toEqual([])
  })

  it('recovers from transient preflight, install, and rollback network failures with exponential backoff even after plugin fiber disposal', async (t) => {
    const root = new Context()
    t.onTestFinished(() => root.fiber.dispose())

    const callsA: string[] = []
    const sleepsA: number[] = []
    let installAttemptsA = 0
    let preflightAttemptsA = 0
    let pluginForkA: { dispose: () => Promise<void> } | undefined
    let updaterA: PluginUpdaterService | undefined

    const managerA: DshPluginManagerLike = {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: `github:47oo/oh-my-knowledge#${SHA_OLD}`,
      }],
      removeBundle: async (name) => {
        callsA.push(`remove:${name}`)
        if (pluginForkA !== undefined) {
          const fork = pluginForkA
          pluginForkA = undefined
          await fork.dispose()
        }
        return { application: 'applied' }
      },
      installBundle: async (spec) => {
        callsA.push(`install:${spec}`)
        installAttemptsA += 1
        if (installAttemptsA === 1) {
          return {
            application: 'failed',
            stage: 'install',
            failedAt: 'spec-host',
            packageResult: { kind: 'timeout', timedOut: true, output: 'dsh: connection to github.com timed out after 5000ms' },
            error: { code: 'operation-error', diagnostic: 'dsh: connection to github.com timed out after 5000ms' },
          }
        }
        if (installAttemptsA === 2) {
          throw new Error('read ECONNRESET')
        }
        return { application: 'applied' }
      },
    }
    root.provide('pluginManager' as never, managerA as never)
    root.provide('hmr' as never, {} as never)

    pluginForkA = await root.plugin({
      name: 'omk-retry-test',
      inject: [],
      apply(ctx) {
        const svc = new PluginUpdaterService(ctx, {
          pluginVersion: '0.1.2',
          storageDir: join(tmpDir, 'retry-success'),
          resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
          verifyGitReachable: async () => {
            preflightAttemptsA += 1
            if (preflightAttemptsA === 1) {
              throw new Error('Could not resolve host: github.com')
            }
          },
          preflightRetryDelaysMs: [500],
          retryDelaysMs: [1500, 3000, 6000],
          sleep: async (ms) => { sleepsA.push(ms) },
        })
        updaterA = svc
        ctx.effect(() => async () => {
          await svc.dispose()
        })
      },
    })

    await updaterA!.startUpdate()
    const statusA = await waitForIdle(updaterA!)
    expect(statusA.step).toBe('completed')
    expect(preflightAttemptsA).toBe(2)
    expect(installAttemptsA).toBe(3)
    expect(sleepsA).toEqual([500, 1500, 3000])
    expect(callsA).toEqual([
      'remove:oh-my-knowledge',
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
    ])

    const rootB = new Context()
    t.onTestFinished(() => rootB.fiber.dispose())
    const callsB: string[] = []
    const sleepsB: number[] = []
    let rollbackAttemptsB = 0
    rootB.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: `github:47oo/oh-my-knowledge#${SHA_OLD}`,
      }],
      removeBundle: async (name: string) => {
        callsB.push(`remove:${name}`)
        return { application: 'applied' }
      },
      installBundle: async (spec: string) => {
        callsB.push(`install:${spec}`)
        if (spec.includes(SHA_NEW)) {
          return {
            application: 'failed',
            stage: 'install',
            packageResult: { kind: 'network', output: 'ERR_PNPM_FETCH_TIMEOUT' },
            error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH_TIMEOUT' },
          }
        }
        rollbackAttemptsB += 1
        if (rollbackAttemptsB === 1) {
          return {
            application: 'failed',
            stage: 'install',
            failedAt: 'spec-host',
            error: { code: 'operation-error', diagnostic: 'connect ETIMEDOUT' },
          }
        }
        return { application: 'applied' }
      },
    } as never)
    rootB.provide('hmr' as never, {} as never)

    const updaterB = new PluginUpdaterService(rootB, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'retry-rollback'),
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
      retryDelaysMs: [1000, 2000],
      sleep: async (ms) => { sleepsB.push(ms) },
    })
    await updaterB.startUpdate()
    const statusB = await waitForIdle(updaterB)
    expect(statusB.step).toBe('failed')
    expect(statusB.restoredPrevious).toBe(true)
    expect(sleepsB).toEqual([1000, 2000, 1000])
    expect(callsB).toEqual([
      'remove:oh-my-knowledge',
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
      `install:github:47oo/oh-my-knowledge#${SHA_OLD}`,
      `install:github:47oo/oh-my-knowledge#${SHA_OLD}`,
    ])

    const rootC = new Context()
    t.onTestFinished(() => rootC.fiber.dispose())
    const callsC: string[] = []
    const sleepsC: number[] = []
    rootC.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: `github:47oo/oh-my-knowledge#${SHA_OLD}`,
      }],
      removeBundle: async (name: string) => {
        callsC.push(`remove:${name}`)
        return { application: 'applied' }
      },
      installBundle: async (spec: string) => {
        callsC.push(`install:${spec}`)
        if (spec.includes(SHA_NEW)) {
          return {
            application: 'failed',
            stage: 'install',
            error: { code: 'not-bundle', diagnostic: 'missing dsh.bundle' },
          }
        }
        return { application: 'applied' }
      },
    } as never)
    rootC.provide('hmr' as never, {} as never)

    const updaterC = new PluginUpdaterService(rootC, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'non-retryable'),
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
      retryDelaysMs: [1000, 2000],
      sleep: async (ms) => { sleepsC.push(ms) },
    })
    await updaterC.startUpdate()
    const statusC = await waitForIdle(updaterC)
    expect(statusC.step).toBe('failed')
    expect(statusC.restoredPrevious).toBe(true)
    expect(sleepsC).toEqual([])
    expect(callsC).toEqual([
      'remove:oh-my-knowledge',
      `install:github:47oo/oh-my-knowledge#${SHA_NEW}`,
      `install:github:47oo/oh-my-knowledge#${SHA_OLD}`,
    ])
  })

  it('awaits quiescent preflight settlement and cancels pending retry timers on external dispose without calling removeBundle', async (t) => {
    const root = new Context()
    t.onTestFinished(() => root.fiber.dispose())
    const calls: string[] = []
    root.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: `github:47oo/oh-my-knowledge#${SHA_OLD}`,
      }],
      removeBundle: async (name: string) => {
        calls.push(`remove:${name}`)
        return { application: 'applied' }
      },
      installBundle: async (spec: string) => {
        calls.push(`install:${spec}`)
        return { application: 'applied' }
      },
    } as never)
    root.provide('hmr' as never, {} as never)

    // 1. Barrier test: pause inside verifyGitReachable, start dispose(), verify dispose() waits until preflight
    // settles and durable terminal state is written, and verify removeBundle never runs.
    const enteredPreflight = Promise.withResolvers<void>()
    const releasePreflight = Promise.withResolvers<void>()
    let preflightAborted = false
    const storageA = join(tmpDir, 'quiescent-barrier')
    const updaterA = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir: storageA,
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
      verifyGitReachable: async (_parsed, signal) => {
        signal?.addEventListener('abort', () => { preflightAborted = true }, { once: true })
        enteredPreflight.resolve()
        await releasePreflight.promise
      },
    })

    await updaterA.checkUpdate({ force: true })
    await updaterA.startUpdate()
    await enteredPreflight.promise

    let disposeSettled = false
    const disposing = updaterA.dispose().then(() => { disposeSettled = true })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(preflightAborted).toBe(true)
    expect(disposeSettled).toBe(false)

    // Release verifyGitReachable as if it completed right as abort arrived: preflightSignal gate before removeBundle
    // must still prevent uninstalling the plugin.
    releasePreflight.resolve()
    await disposing
    expect(disposeSettled).toBe(true)
    expect(calls).toEqual([])
    const persistedA = JSON.parse(await readFile(join(storageA, 'update-state.json'), 'utf8')) as {
      lastStatus?: { running?: boolean; step?: string }
    }
    expect(persistedA.lastStatus?.running).toBe(false)
    expect(persistedA.lastStatus?.step).toBe('failed')

    // 2. Real timer cancellation: preflight enters a 60s default backoff timer; dispose() cancels it immediately.
    const enteredSecondSleep = Promise.withResolvers<void>()
    const updaterB = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir: join(tmpDir, 'quiescent-timer'),
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
      verifyGitReachable: async () => {
        queueMicrotask(() => enteredSecondSleep.resolve())
        throw new Error('connect ETIMEDOUT')
      },
      preflightRetryDelaysMs: [60_000],
    })
    await updaterB.checkUpdate({ force: true })
    await updaterB.startUpdate()
    await enteredSecondSleep.promise
    await updaterB.dispose()
    expect(calls).toEqual([])
    expect((await updaterB.getStatus()).running).toBe(false)
  })

  it('scrubs sensitive and DSH_* variables from Git subprocess environments and redacts URL credentials from persisted state', async (t) => {
    const scrubbed = buildScrubbedGitEnv({
      PATH: '/usr/bin',
      HOME: '/home/user',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      DEEPSEEK_API_KEY: 'sk-test-secret',
      openai_api_key: 'sk-lower-secret',
      GITHUB_TOKEN: 'ghp-secret',
      MY_PASSWORD: 'pw',
      CLIENT_SECRET: 'sec',
      DSH_HOME: '/tmp/dsh',
      dsh_internal: '1',
    })
    expect(scrubbed.PATH).toBe('/usr/bin')
    expect(scrubbed.HOME).toBe('/home/user')
    expect(scrubbed.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(scrubbed.GIT_TERMINAL_PROMPT).toBe('0')
    expect(scrubbed.DEEPSEEK_API_KEY).toBeUndefined()
    expect(scrubbed.openai_api_key).toBeUndefined()
    expect(scrubbed.GITHUB_TOKEN).toBeUndefined()
    expect(scrubbed.MY_PASSWORD).toBeUndefined()
    expect(scrubbed.CLIENT_SECRET).toBeUndefined()
    expect(scrubbed.DSH_HOME).toBeUndefined()
    expect(scrubbed.dsh_internal).toBeUndefined()

    const secretToken = 'ghp_TestCredentialValue987654321'
    const authedSpec = `https://ci-bot:${secretToken}@git.example.com/team/oh-my-knowledge.git#${SHA_OLD}`
    const parsed = parseGitInstallSpec(authedSpec)!
    expect(parsed.displayLabel).toBe('https://git.example.com/team/oh-my-knowledge')
    expect(parsed.displayLabel).not.toContain(secretToken)

    const root = new Context()
    t.onTestFinished(() => root.fiber.dispose())
    root.provide('pluginManager' as never, {
      listBundles: async () => [{
        name: 'oh-my-knowledge',
        version: '0.1.2',
        installed: true,
        source: authedSpec,
      }],
      removeBundle: async () => ({ application: 'applied' }),
      installBundle: async () => ({
        application: 'failed',
        stage: 'install',
        error: {
          code: 'not-bundle',
          diagnostic: `fatal: authentication failed for 'https://ci-bot:${secretToken}@git.example.com/team/oh-my-knowledge.git/'`,
        },
      }),
    } as never)
    root.provide('hmr' as never, {} as never)

    const storageDir = join(tmpDir, 'redacted-storage')
    const updater = new PluginUpdaterService(root, {
      pluginVersion: '0.1.2',
      storageDir,
      resolveGitHead: async () => ({ commit: SHA_NEW, version: '0.1.3' }),
    })

    await updater.startUpdate()
    const status = await waitForIdle(updater)
    expect(status.step).toBe('failed')
    expect(status.error).not.toContain(secretToken)
    expect(status.logs.join('\n')).not.toContain(secretToken)
    const rawStateFile = await readFile(join(storageDir, 'update-state.json'), 'utf8')
    expect(rawStateFile).not.toContain(secretToken)
  })

  it('verifies live Git transport reachability via git ls-remote against a local HTTP Git server', async (t) => {
    const workRepo = join(tmpDir, 'git-work')
    const bareRoot = join(tmpDir, 'git-bare')
    const bareRepo = join(bareRoot, '47oo', 'oh-my-knowledge.git')
    const emptyGitConfig = join(tmpDir, 'empty.gitconfig')
    await mkdir(workRepo, { recursive: true })
    await mkdir(bareRepo, { recursive: true })
    await writeFile(emptyGitConfig, '')

    const gitSetupEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: emptyGitConfig,
    }
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo], { env: gitSetupEnv })
    execFileSync('git', ['init', '-b', 'main'], { cwd: workRepo, env: gitSetupEnv })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workRepo, env: gitSetupEnv })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workRepo, env: gitSetupEnv })
    await writeFile(join(workRepo, 'package.json'), '{"name":"oh-my-knowledge","version":"0.1.2"}\n')
    execFileSync('git', ['add', '.'], { cwd: workRepo, env: gitSetupEnv })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workRepo, env: gitSetupEnv })
    execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: workRepo, env: gitSetupEnv })
    execFileSync('git', ['push', 'origin', 'main'], { cwd: workRepo, env: gitSetupEnv })
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: bareRepo, env: gitSetupEnv })
    execFileSync('git', ['update-server-info'], { cwd: bareRepo, env: gitSetupEnv })

    // Keep the ephemeral port exclusively bound until teardown and switch a connection-drop flag for the negative
    // assertion so concurrent CI workers cannot bind the port between positive and negative checks.
    let dropConnections = false
    const openSockets = new Set<Socket>()
    const server = createServer((req, res) => {
      if (dropConnections) {
        req.socket.destroy()
        return
      }
      const rel = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
      const full = join(bareRoot, rel)
      if (!full.startsWith(bareRoot) || !existsSync(full) || statSync(full).isDirectory()) {
        res.statusCode = 404
        res.end('not found')
        return
      }
      res.statusCode = 200
      createReadStream(full).pipe(res)
    })
    server.on('connection', (socket) => {
      openSockets.add(socket)
      socket.once('close', () => openSockets.delete(socket))
    })
    const closeServer = () => new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve()
        return
      }
      for (const socket of openSockets) socket.destroy()
      server.close(() => resolve())
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    t.onTestFinished(closeServer)

    const port = (server.address() as AddressInfo).port
    const spec = parseGitInstallSpec(`http://127.0.0.1:${port}/47oo/oh-my-knowledge.git`)!

    // Bypass any ambient HTTP_PROXY on loopback and restore the exact prior process.env presence/value.
    const savedProxyEnv = new Map<string, { present: boolean; value: string | undefined }>()
    for (const key of ['NO_PROXY', 'no_proxy', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']) {
      savedProxyEnv.set(key, { present: Object.hasOwn(process.env, key), value: process.env[key] })
    }
    const restoreEnv = () => {
      for (const [key, entry] of savedProxyEnv) {
        if (!entry.present || entry.value === undefined) {
          Reflect.deleteProperty(process.env, key)
        } else {
          process.env[key] = entry.value
        }
      }
    }
    t.onTestFinished(restoreEnv)

    try {
      process.env.NO_PROXY = '127.0.0.1,localhost'
      process.env.no_proxy = '127.0.0.1,localhost'
      process.env.GIT_CONFIG_NOSYSTEM = '1'
      process.env.GIT_CONFIG_GLOBAL = emptyGitConfig

      await expect(verifyGitRepositoryReachable(spec)).resolves.toBeUndefined()
      dropConnections = true
      await expect(verifyGitRepositoryReachable(spec)).rejects.toThrow()
    } finally {
      restoreEnv()
    }
  })
})
