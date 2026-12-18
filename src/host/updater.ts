import { execFile } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import yaml from 'js-yaml'
import type {
  PluginUpdateCheckResult,
  PluginUpdateSourceKind,
  PluginUpdateStatus,
  PluginUpdateStep,
} from '../shared/protocol.ts'
import { atomicWriteFile } from './fs-store.ts'

const execFileAsync = promisify(execFile)

const PACKAGE_NAME = 'oh-my-knowledge'
const DEFAULT_GIT_REPO_URL = 'https://github.com/47oo/oh-my-knowledge.git'
const FULL_SHA_RE = /^[0-9a-f]{40}$/i
const EXTRACT_SHA_RE = /([0-9a-f]{40})/i
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g
const MAX_LOG_LINES = 60

/** Default cooldown window for background update checks (1 hour). */
export const UPDATE_CHECK_COOLDOWN_MS = 60 * 60 * 1000

const ROOT_JOB_SYMBOL = Symbol.for('oh-my-knowledge.rootActiveUpdateJob.v1')

interface DshBundleInfoLike {
  readonly name: string
  readonly version?: string
  readonly installed?: boolean
  readonly enabled?: boolean
  readonly availability?: string
  readonly official?: boolean
  readonly source?: string
  readonly update?: 'registry' | 'git'
}

interface DshChangeResultLike {
  readonly application?: 'applied' | 'restart-required' | 'failed' | 'cancelled' | 'overridden'
  readonly stage?: string
  readonly restartReason?: string
  readonly error?: { readonly code?: string; readonly diagnostic?: string }
  readonly packageResult?: { readonly output?: string }
}

interface DshUpdateResultLike {
  readonly from?: string
  readonly to?: string
  readonly step?: string
  readonly result?: DshChangeResultLike
  readonly restore?: DshChangeResultLike
}

interface DshVersionItemLike {
  readonly version: string
  readonly prerelease?: boolean
  readonly deprecated?: string
  readonly bundle?: boolean
  readonly incompatible?: unknown
}

type DshVersionListLike =
  | { readonly status: 'listed'; readonly installed: string; readonly versions: readonly DshVersionItemLike[] }
  | { readonly status: 'refused'; readonly problem?: string; readonly reason: string }

/** Minimal duck-typed subset of DSH `pluginManager` compatible with DSH 0.2.2-rc.5 and >=0.2.3. */
export interface DshPluginManagerLike {
  listBundles(): Promise<readonly DshBundleInfoLike[]>
  listVersions?(name: string, options?: unknown, signal?: AbortSignal): Promise<DshVersionListLike>
  updateBundle?(name: string, version: string, options?: unknown): Promise<DshUpdateResultLike>
  removeBundle?(name: string): Promise<DshChangeResultLike>
  installBundle?(spec: string, options?: { readonly enabled?: boolean; readonly saveExact?: boolean }): Promise<DshChangeResultLike>
}

interface ProfileContextLike {
  readonly dir?: string
  readonly name?: string
}

export interface ParsedGitSpec {
  readonly rawSpec: string
  readonly repoBase: string
  readonly lsRemoteUrl: string
  readonly githubSlug: { readonly owner: string; readonly repo: string } | null
  readonly pinnedCommit: string | null
  readonly ref: string | null
  readonly pathParam: string | null
  readonly displayLabel: string
}

export interface RemoteGitHead {
  readonly commit: string
  readonly version: string | null
}

export interface PluginUpdaterDeps {
  readonly pluginVersion: string
  readonly storageDir: string
  readonly now?: () => number
  readonly cooldownMs?: number
  readonly resolveGitHead?: (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<RemoteGitHead>
  readonly readLockfileCommit?: (profileDir: string) => Promise<string | null>
}

interface MutableUpdateJobState {
  running: boolean
  step: PluginUpdateStep
  sourceKind: PluginUpdateSourceKind
  fromVersion: string
  fromCommit: string | null
  toVersion: string | null
  toCommit: string | null
  logs: string[]
  restartRequired: boolean
  restoredPrevious: boolean
  error: string | null
  startedAt: number | null
  finishedAt: number | null
}

interface PersistedUpdateFile {
  readonly version: 1
  readonly checkCache?: {
    readonly result: PluginUpdateCheckResult
    readonly cachedAt: number
  }
  readonly lastStatus?: PluginUpdateStatus
}

interface RootContextWithActiveJob extends Context {
  [ROOT_JOB_SYMBOL]?: MutableUpdateJobState
}

function getRootActiveJob(ctx: Context): MutableUpdateJobState | undefined {
  const root = ((ctx as { root?: Context }).root ?? ctx) as RootContextWithActiveJob
  return root[ROOT_JOB_SYMBOL]
}

function setRootActiveJob(rootCtx: Context, state: MutableUpdateJobState | undefined): void {
  const target = rootCtx as RootContextWithActiveJob
  if (state === undefined) {
    delete target[ROOT_JOB_SYMBOL]
  } else {
    target[ROOT_JOB_SYMBOL] = state
  }
}

function cloneJobStatus(state: MutableUpdateJobState): PluginUpdateStatus {
  return {
    ...state,
    logs: [...state.logs],
  }
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '')
}

function appendLog(state: MutableUpdateJobState, line: string): void {
  const cleaned = stripAnsi(line).trim()
  if (cleaned === '') return
  for (const part of cleaned.split(/\r?\n/u)) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    state.logs.push(trimmed)
    if (state.logs.length > MAX_LOG_LINES) {
      state.logs.splice(0, state.logs.length - MAX_LOG_LINES)
    }
  }
}

function formatChangeError(result: DshChangeResultLike | undefined, fallback: string): string {
  if (result === undefined) return fallback
  const diag = result.error?.diagnostic?.trim()
  if (diag) return stripAnsi(diag)
  const code = result.error?.code?.trim()
  const output = result.packageResult?.output ? stripAnsi(result.packageResult.output).trim() : ''
  if (code && output) return `${code}: ${output.slice(-400)}`
  if (code) return code
  if (output) return output.slice(-400)
  return fallback
}

function compareSimpleSemver(a: string, b: string): number {
  const parse = (v: string): readonly [number, number, number] | null => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(v.trim())
    if (!match) return null
    return [Number(match[1]), Number(match[2]), Number(match[3])]
  }
  const pa = parse(a)
  const pb = parse(b)
  if (pa === null || pb === null) return 0
  if (pa[0] !== pb[0]) return pa[0] - pb[0]
  if (pa[1] !== pb[1]) return pa[1] - pb[1]
  return pa[2] - pb[2]
}

async function readPersistedFile(statePath: string): Promise<PersistedUpdateFile> {
  try {
    const raw = await readFile(statePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedUpdateFile>
    if (parsed.version === 1) {
      return {
        version: 1,
        ...(parsed.checkCache !== undefined ? { checkCache: parsed.checkCache } : {}),
        ...(parsed.lastStatus !== undefined ? { lastStatus: parsed.lastStatus } : {}),
      }
    }
  } catch {
    // Missing or unreadable state file resets cleanly to an empty record.
  }
  return { version: 1 }
}

async function writePersistedFile(statePath: string, data: PersistedUpdateFile): Promise<void> {
  try {
    await mkdir(dirname(statePath), { recursive: true })
    await atomicWriteFile(statePath, JSON.stringify(data, null, 2) + '\n')
  } catch {
    // Best-effort status/cache persistence must not abort an update operation.
  }
}

/** Check whether a pnpm dependency spec points to a local path. */
export function isLocalPathSpec(spec: string): boolean {
  const trimmed = spec.trim()
  return /^(?:file|link):/i.test(trimmed) || isAbsolute(trimmed) || /^\.{1,2}[\\/]/u.test(trimmed)
}

/** Parse a Git/GitHub install spec into normalized repo URL, ref/commit, and GitHub slug. */
export function parseGitInstallSpec(rawSpec: string): ParsedGitSpec | null {
  const spec = rawSpec.trim()
  if (spec === '' || /\.(?:tgz|tar\.gz)(?:#.*)?$/i.test(spec)) return null

  const isShorthand = /^(?:github|gitlab|bitbucket|gist):/i.test(spec)
  const isGitUrl = /^git(?:\+[a-z]+)?:\/\//i.test(spec) || /^git@[^:]+:/i.test(spec)
  const isHostedRepoUrl = /^https?:\/\/[^/]+\/[^/]+\/[^/#]+(?:\.git)?(?:#.*)?$/i.test(spec)
  if (!isShorthand && !isGitUrl && !isHostedRepoUrl) return null

  const hashIdx = spec.indexOf('#')
  const repoBase = hashIdx === -1 ? spec : spec.slice(0, hashIdx)
  const fragment = hashIdx === -1 ? '' : spec.slice(hashIdx + 1)

  let pathParam: string | null = null
  let pinnedCommit: string | null = null
  let ref: string | null = null

  if (fragment !== '') {
    const parts = fragment.split('&').filter(Boolean)
    const refParts: string[] = []
    for (const part of parts) {
      if (part.startsWith('path:')) {
        pathParam = part
      } else {
        refParts.push(part)
      }
    }
    const rawRef = refParts.join('&')
    const normalizedRef = rawRef.startsWith('commit:') ? rawRef.slice('commit:'.length) : rawRef
    if (FULL_SHA_RE.test(normalizedRef)) {
      pinnedCommit = normalizedRef.toLowerCase()
    } else if (rawRef !== '') {
      ref = rawRef
    }
  }

  let lsRemoteUrl = repoBase
  if (/^github:/i.test(repoBase)) {
    const slug = repoBase.slice('github:'.length).replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
    lsRemoteUrl = `https://github.com/${slug}.git`
  } else if (/^gitlab:/i.test(repoBase)) {
    const slug = repoBase.slice('gitlab:'.length).replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
    lsRemoteUrl = `https://gitlab.com/${slug}.git`
  } else if (/^bitbucket:/i.test(repoBase)) {
    const slug = repoBase.slice('bitbucket:'.length).replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
    lsRemoteUrl = `https://bitbucket.org/${slug}.git`
  } else if (/^git\+https?:\/\//i.test(repoBase)) {
    lsRemoteUrl = repoBase.slice('git+'.length)
  }

  let githubSlug: { readonly owner: string; readonly repo: string } | null = null
  const ghMatch =
    /^(?:https?:\/\/|git\+https?:\/\/|ssh:\/\/git@|git@)github\.com[:/]([^/]+)\/([^/#]+?)(?:\.git)?$/i.exec(lsRemoteUrl)
  if (ghMatch !== null && ghMatch[1] && ghMatch[2]) {
    githubSlug = { owner: ghMatch[1], repo: ghMatch[2] }
  }

  const displayLabel = githubSlug !== null
    ? `github:${githubSlug.owner}/${githubSlug.repo}${ref ? `#${ref}` : ''}`
    : `${repoBase.replace(/^git\+/i, '').replace(/\.git$/i, '')}${ref ? `#${ref}` : ''}`

  return {
    rawSpec: spec,
    repoBase,
    lsRemoteUrl,
    githubSlug,
    pinnedCommit,
    ref,
    pathParam,
    displayLabel,
  }
}

/** Build a pnpm install spec pinned to a specific 40-char commit SHA while preserving repository & path. */
export function buildPinnedGitSpec(parsed: ParsedGitSpec, commit: string): string {
  const fragment = parsed.pathParam !== null ? `${commit}&${parsed.pathParam}` : commit
  return `${parsed.repoBase}#${fragment}`
}

/** Extract the installed 40-char commit SHA for `oh-my-knowledge` from a profile's `pnpm-lock.yaml`, if present. */
export async function readInstalledGitCommitFromLockfile(profileDir: string): Promise<string | null> {
  let raw: string
  try {
    raw = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return null
  }
  let doc: unknown
  try {
    doc = yaml.load(raw)
  } catch {
    return null
  }
  if (typeof doc !== 'object' || doc === null) return null
  const root = doc as {
    importers?: Record<string, { dependencies?: Record<string, { version?: unknown } | string> }>
    dependencies?: Record<string, { version?: unknown } | string>
    packages?: Record<string, { resolution?: { commit?: unknown; tarball?: unknown } }>
  }

  const depCandidates = [
    root.importers?.['.']?.dependencies?.[PACKAGE_NAME],
    root.dependencies?.[PACKAGE_NAME],
  ]
  for (const dep of depCandidates) {
    const versionStr = typeof dep === 'string'
      ? dep
      : typeof dep === 'object' && dep !== null && typeof dep.version === 'string'
        ? dep.version
        : null
    if (versionStr !== null) {
      const m = EXTRACT_SHA_RE.exec(versionStr)
      if (m?.[1]) return m[1].toLowerCase()
    }
  }

  if (root.packages !== undefined && typeof root.packages === 'object') {
    for (const [key, pkg] of Object.entries(root.packages)) {
      if (!key.startsWith(`${PACKAGE_NAME}@`)) continue
      const fromKey = EXTRACT_SHA_RE.exec(key)
      if (fromKey?.[1]) return fromKey[1].toLowerCase()
      if (typeof pkg?.resolution?.commit === 'string' && FULL_SHA_RE.test(pkg.resolution.commit)) {
        return pkg.resolution.commit.toLowerCase()
      }
      if (typeof pkg?.resolution?.tarball === 'string') {
        const fromTar = EXTRACT_SHA_RE.exec(pkg.resolution.tarball)
        if (fromTar?.[1]) return fromTar[1].toLowerCase()
      }
    }
  }
  return null
}

async function fetchRemoteGithubPackageVersion(
  slug: { readonly owner: string; readonly repo: string },
  commit: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const timeout = AbortSignal.timeout(4000)
    const combined = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
    const res = await fetch(
      `https://raw.githubusercontent.com/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/${commit}/package.json`,
      { signal: combined, headers: { 'user-agent': 'oh-my-knowledge' } },
    )
    if (!res.ok) return null
    const parsed = await res.json() as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() !== '' ? parsed.version.trim() : null
  } catch {
    return null
  }
}

async function defaultResolveGitHead(parsed: ParsedGitSpec, signal?: AbortSignal): Promise<RemoteGitHead> {
  const refArg = parsed.ref ?? 'HEAD'
  let commit: string | null = null
  let gitError: string | null = null

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-remote', parsed.lsRemoteUrl, refArg],
      {
        timeout: 15_000,
        windowsHide: true,
        signal,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    )
    const firstLine = stdout.split(/\r?\n/u).map(l => l.trim()).find(Boolean)
    const sha = firstLine?.split(/\s+/u)[0]
    if (sha !== undefined && FULL_SHA_RE.test(sha)) {
      commit = sha.toLowerCase()
    } else {
      gitError = `git ls-remote returned no commit for ${refArg}`
    }
  } catch (error: unknown) {
    if (signal?.aborted) throw error
    gitError = error instanceof Error ? error.message : String(error)
  }

  // Fallback to GitHub REST API when `git` is unavailable or blocked; `HEAD` resolves any default branch.
  if (commit === null && parsed.githubSlug !== null) {
    const refSegment = encodeURIComponent(parsed.ref ?? 'HEAD')
    const timeout = AbortSignal.timeout(12_000)
    const combined = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
    const res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.githubSlug.owner)}/${encodeURIComponent(parsed.githubSlug.repo)}/commits/${refSegment}`,
      {
        signal: combined,
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'oh-my-knowledge',
        },
      },
    )
    if (!res.ok) {
      throw new Error(gitError ?? `GitHub API returned HTTP ${res.status}`)
    }
    const payload = await res.json() as { sha?: unknown }
    if (typeof payload.sha !== 'string' || !FULL_SHA_RE.test(payload.sha)) {
      throw new Error('GitHub API response did not include a valid commit SHA')
    }
    commit = payload.sha.toLowerCase()
  }

  if (commit === null) {
    throw new Error(gitError ?? 'Could not resolve remote Git commit')
  }

  const version = parsed.githubSlug !== null
    ? await fetchRemoteGithubPackageVersion(parsed.githubSlug, commit, signal)
    : null

  return { commit, version }
}

/**
 * Host service that detects how `oh-my-knowledge` was installed (Git/GitHub, npm registry, or local path),
 * checks for newer commits/versions with a 1-hour persisted cooldown cache, and orchestrates Host-authoritative
 * self-updates through DSH's built-in `pluginManager` with Cordis root-scoped lifecycle cleanup.
 */
export class PluginUpdaterService {
  private readonly pluginVersion: string
  private readonly statePath: string
  private readonly now: () => number
  private readonly cooldownMs: number
  private readonly resolveGitHead: (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<RemoteGitHead>
  private readonly readLockfileCommit: (profileDir: string) => Promise<string | null>
  private readonly pluginAbort = new AbortController()
  private readonly activeChecks = new Set<Promise<unknown>>()
  private inflightCheck: Promise<PluginUpdateCheckResult> | undefined
  private memoryCache: { readonly result: PluginUpdateCheckResult; readonly cachedAt: number } | undefined
  private persistQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly ctx: Context, deps: PluginUpdaterDeps) {
    this.pluginVersion = deps.pluginVersion
    this.statePath = join(deps.storageDir, 'update-state.json')
    this.now = deps.now ?? (() => Date.now())
    this.cooldownMs = deps.cooldownMs ?? UPDATE_CHECK_COOLDOWN_MS
    this.resolveGitHead = deps.resolveGitHead ?? defaultResolveGitHead
    this.readLockfileCommit = deps.readLockfileCommit ?? readInstalledGitCommitFromLockfile
  }

  /** Abort any in-flight update checks owned by this plugin instance and await settlement. */
  async dispose(): Promise<void> {
    this.pluginAbort.abort()
    await Promise.allSettled([...this.activeChecks, this.persistQueue])
  }

  private getPluginManager(): DshPluginManagerLike | undefined {
    const mgr = this.ctx.get('pluginManager' as never) as DshPluginManagerLike | undefined
    return mgr !== undefined && typeof mgr.listBundles === 'function' ? mgr : undefined
  }

  private getProfileDir(): string | undefined {
    const profile = this.ctx.get('profileContext' as never) as ProfileContextLike | undefined
    return typeof profile?.dir === 'string' && profile.dir.trim() !== '' ? profile.dir : undefined
  }

  private hasHmr(): boolean {
    return this.ctx.get('hmr' as never) !== undefined
  }

  private enqueuePersist(update: (prev: PersistedUpdateFile) => PersistedUpdateFile): Promise<void> {
    const next = this.persistQueue.then(async () => {
      const prev = await readPersistedFile(this.statePath)
      await writePersistedFile(this.statePath, update(prev))
    }, async () => {
      const prev = await readPersistedFile(this.statePath)
      await writePersistedFile(this.statePath, update(prev))
    })
    this.persistQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async readProfileDepSpec(profileDir: string | undefined): Promise<string | undefined> {
    if (profileDir === undefined) return undefined
    try {
      const raw = await readFile(join(profileDir, 'package.json'), 'utf8')
      const pkg = JSON.parse(raw) as { dependencies?: Record<string, unknown> }
      const value = pkg.dependencies?.[PACKAGE_NAME]
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    } catch {
      return undefined
    }
  }

  private async inspectInstallation(): Promise<{
    readonly manager: DshPluginManagerLike | undefined
    readonly profileDir: string | undefined
    readonly bundle: DshBundleInfoLike | undefined
    readonly sourceSpec: string | undefined
    readonly currentVersion: string
  }> {
    const manager = this.getPluginManager()
    const profileDir = this.getProfileDir()
    let bundle: DshBundleInfoLike | undefined
    if (manager !== undefined) {
      try {
        const list = await manager.listBundles()
        bundle = list.find(item => item.name === PACKAGE_NAME)
      } catch {
        bundle = undefined
      }
    }
    const sourceSpec = bundle?.source ?? await this.readProfileDepSpec(profileDir)
    const currentVersion = bundle?.version ?? this.pluginVersion
    return { manager, profileDir, bundle, sourceSpec, currentVersion }
  }

  private async readCachedCheck(): Promise<{ readonly result: PluginUpdateCheckResult; readonly cachedAt: number } | undefined> {
    if (this.memoryCache !== undefined) return this.memoryCache
    const persisted = await readPersistedFile(this.statePath)
    if (persisted.checkCache !== undefined) {
      this.memoryCache = persisted.checkCache
      return persisted.checkCache
    }
    return undefined
  }

  /**
   * Check whether a newer commit or release is available for `oh-my-knowledge`.
   * Reuses a 1-hour persisted cached result unless `force: true` is passed.
   */
  async checkUpdate(options: { readonly force?: boolean; readonly signal?: AbortSignal } = {}): Promise<PluginUpdateCheckResult> {
    this.pluginAbort.signal.throwIfAborted()
    const combinedSignal = options.signal !== undefined
      ? AbortSignal.any([this.pluginAbort.signal, options.signal])
      : this.pluginAbort.signal
    combinedSignal.throwIfAborted()

    const force = options.force === true
    if (!force) {
      const cached = await this.readCachedCheck()
      if (cached !== undefined && this.now() - cached.cachedAt < this.cooldownMs) {
        return { ...cached.result, fromCache: true }
      }
      if (this.inflightCheck !== undefined) {
        return await this.inflightCheck
      }
    }

    const run = this.performCheck(combinedSignal)
    this.activeChecks.add(run)
    if (!force) {
      this.inflightCheck = run
    }
    try {
      const result = await run
      if (result.error === null && !this.pluginAbort.signal.aborted) {
        const entry = { result, cachedAt: this.now() }
        this.memoryCache = entry
        await this.enqueuePersist(prev => ({ ...prev, checkCache: entry }))
      }
      return result
    } finally {
      this.activeChecks.delete(run)
      if (this.inflightCheck === run) {
        this.inflightCheck = undefined
      }
    }
  }

  private async performCheck(signal: AbortSignal): Promise<PluginUpdateCheckResult> {
    const checkedAt = this.now()
    const { manager, profileDir, bundle, sourceSpec, currentVersion } = await this.inspectInstallation()
    signal.throwIfAborted()

    if (sourceSpec !== undefined && isLocalPathSpec(sourceSpec)) {
      return {
        packageName: PACKAGE_NAME,
        currentVersion,
        currentCommit: null,
        sourceKind: 'local',
        sourceLabel: sourceSpec,
        sourceSpec,
        updateAvailable: false,
        canUpdate: false,
        latestVersion: currentVersion,
        latestCommit: null,
        targetSpec: null,
        checkedAt,
        fromCache: false,
        error: null,
      }
    }

    if (manager === undefined || bundle === undefined || !bundle.installed) {
      return {
        packageName: PACKAGE_NAME,
        currentVersion,
        currentCommit: null,
        sourceKind: 'unavailable',
        sourceLabel: sourceSpec ?? '',
        sourceSpec: sourceSpec ?? null,
        updateAvailable: false,
        canUpdate: false,
        latestVersion: null,
        latestCommit: null,
        targetSpec: null,
        checkedAt,
        fromCache: false,
        error: null,
      }
    }

    const parsedGit = sourceSpec !== undefined ? parseGitInstallSpec(sourceSpec) : null
    if (parsedGit !== null || bundle.update === 'git') {
      const effectiveGit = parsedGit ?? parseGitInstallSpec(DEFAULT_GIT_REPO_URL)!
      const currentCommit = effectiveGit.pinnedCommit
        ?? (profileDir !== undefined ? await this.readLockfileCommit(profileDir) : null)
      signal.throwIfAborted()

      try {
        const remote = await this.resolveGitHead(effectiveGit, signal)
        const commitDiffers = currentCommit !== null
          ? remote.commit.toLowerCase() !== currentCommit.toLowerCase()
          : (remote.version !== null && compareSimpleSemver(remote.version, currentVersion) > 0)
        return {
          packageName: PACKAGE_NAME,
          currentVersion,
          currentCommit,
          sourceKind: 'git',
          sourceLabel: effectiveGit.displayLabel,
          sourceSpec: effectiveGit.rawSpec,
          updateAvailable: commitDiffers,
          canUpdate: true,
          latestVersion: remote.version ?? currentVersion,
          latestCommit: remote.commit,
          targetSpec: buildPinnedGitSpec(effectiveGit, remote.commit),
          checkedAt,
          fromCache: false,
          error: null,
        }
      } catch (error: unknown) {
        if (signal.aborted) throw error
        return {
          packageName: PACKAGE_NAME,
          currentVersion,
          currentCommit,
          sourceKind: 'git',
          sourceLabel: effectiveGit.displayLabel,
          sourceSpec: effectiveGit.rawSpec,
          updateAvailable: false,
          canUpdate: false,
          latestVersion: null,
          latestCommit: null,
          targetSpec: null,
          checkedAt,
          fromCache: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    if (typeof manager.listVersions === 'function') {
      try {
        const listed = await manager.listVersions(PACKAGE_NAME, undefined, signal)
        if (listed.status === 'refused') {
          return {
            packageName: PACKAGE_NAME,
            currentVersion,
            currentCommit: null,
            sourceKind: 'registry',
            sourceLabel: sourceSpec ?? PACKAGE_NAME,
            sourceSpec: sourceSpec ?? null,
            updateAvailable: false,
            canUpdate: false,
            latestVersion: null,
            latestCommit: null,
            targetSpec: null,
            checkedAt,
            fromCache: false,
            error: listed.reason,
          }
        }
        const candidate = listed.versions.find(
          item => item.prerelease !== true && item.bundle !== false && item.incompatible === undefined,
        )
        return {
          packageName: PACKAGE_NAME,
          currentVersion,
          currentCommit: null,
          sourceKind: 'registry',
          sourceLabel: PACKAGE_NAME,
          sourceSpec: sourceSpec ?? null,
          updateAvailable: candidate !== undefined,
          canUpdate: candidate !== undefined,
          latestVersion: candidate?.version ?? currentVersion,
          latestCommit: null,
          targetSpec: candidate !== undefined ? `${PACKAGE_NAME}@${candidate.version}` : null,
          checkedAt,
          fromCache: false,
          error: null,
        }
      } catch (error: unknown) {
        if (signal.aborted) throw error
        return {
          packageName: PACKAGE_NAME,
          currentVersion,
          currentCommit: null,
          sourceKind: 'registry',
          sourceLabel: PACKAGE_NAME,
          sourceSpec: sourceSpec ?? null,
          updateAvailable: false,
          canUpdate: false,
          latestVersion: null,
          latestCommit: null,
          targetSpec: null,
          checkedAt,
          fromCache: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    return {
      packageName: PACKAGE_NAME,
      currentVersion,
      currentCommit: null,
      sourceKind: 'unavailable',
      sourceLabel: sourceSpec ?? '',
      sourceSpec: sourceSpec ?? null,
      updateAvailable: false,
      canUpdate: false,
      latestVersion: null,
      latestCommit: null,
      targetSpec: null,
      checkedAt,
      fromCache: false,
      error: null,
    }
  }

  /** Return the current or most recent self-update status (reading root-scoped live state or persisted record). */
  async getStatus(): Promise<PluginUpdateStatus> {
    const live = getRootActiveJob(this.ctx)
    if (live !== undefined) {
      return cloneJobStatus(live)
    }
    const persisted = await readPersistedFile(this.statePath)
    if (persisted.lastStatus !== undefined) {
      return persisted.lastStatus
    }
    return {
      running: false,
      step: 'idle',
      sourceKind: 'unavailable',
      fromVersion: this.pluginVersion,
      fromCommit: null,
      toVersion: null,
      toCommit: null,
      logs: [],
      restartRequired: false,
      restoredPrevious: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    }
  }

  /**
   * Start a Host-authoritative self-update via DSH's `pluginManager`.
   * Target specs and versions are always resolved directly by the Host from the installed bundle's origin
   * rather than trusted from client RPC arguments.
   */
  async startUpdate(): Promise<PluginUpdateStatus> {
    const live = getRootActiveJob(this.ctx)
    if (live !== undefined && live.running) {
      return cloneJobStatus(live)
    }

    let check = await this.checkUpdate({ force: false })
    if (check.error !== null || (check.sourceKind !== 'local' && check.sourceKind !== 'unavailable' && !check.canUpdate)) {
      check = await this.checkUpdate({ force: true })
    }

    const manager = this.getPluginManager()
    if (manager === undefined || check.sourceKind === 'unavailable' || check.sourceKind === 'local') {
      const failedState: PluginUpdateStatus = {
        running: false,
        step: 'failed',
        sourceKind: check.sourceKind,
        fromVersion: check.currentVersion,
        fromCommit: check.currentCommit,
        toVersion: null,
        toCommit: null,
        logs: [],
        restartRequired: false,
        restoredPrevious: false,
        error: check.sourceKind === 'local'
          ? 'Local path installation cannot be updated remotely.'
          : 'DSH pluginManager service is unavailable in this environment.',
        startedAt: this.now(),
        finishedAt: this.now(),
      }
      await this.enqueuePersist(prev => ({ ...prev, lastStatus: failedState }))
      return failedState
    }

    const targetSpec = check.targetSpec
    const targetVersion = check.latestVersion
    const targetCommit = check.latestCommit

    if (check.sourceKind === 'git' && targetSpec === null) {
      const failedState: PluginUpdateStatus = {
        running: false,
        step: 'failed',
        sourceKind: 'git',
        fromVersion: check.currentVersion,
        fromCommit: check.currentCommit,
        toVersion: targetVersion,
        toCommit: targetCommit,
        logs: [],
        restartRequired: false,
        restoredPrevious: false,
        error: check.error ?? 'No target Git commit was resolved for update.',
        startedAt: this.now(),
        finishedAt: this.now(),
      }
      await this.enqueuePersist(prev => ({ ...prev, lastStatus: failedState }))
      return failedState
    }

    if (check.sourceKind === 'registry' && (!targetVersion || targetVersion === check.currentVersion)) {
      const failedState: PluginUpdateStatus = {
        running: false,
        step: 'failed',
        sourceKind: 'registry',
        fromVersion: check.currentVersion,
        fromCommit: null,
        toVersion: targetVersion,
        toCommit: null,
        logs: [],
        restartRequired: false,
        restoredPrevious: false,
        error: check.error ?? 'No newer registry version is available.',
        startedAt: this.now(),
        finishedAt: this.now(),
      }
      await this.enqueuePersist(prev => ({ ...prev, lastStatus: failedState }))
      return failedState
    }

    const rootCtx = (this.ctx as { root?: Context }).root ?? this.ctx
    const state: MutableUpdateJobState = {
      running: true,
      step: 'checking',
      sourceKind: check.sourceKind,
      fromVersion: check.currentVersion,
      fromCommit: check.currentCommit,
      toVersion: targetVersion,
      toCommit: targetCommit,
      logs: [],
      restartRequired: false,
      restoredPrevious: false,
      error: null,
      startedAt: this.now(),
      finishedAt: null,
    }
    setRootActiveJob(rootCtx, state)

    const hasHmr = this.hasHmr()
    const nowFn = this.now
    const statePath = this.statePath
    const rollbackSpec = (() => {
      if (check.sourceKind !== 'git') return check.sourceSpec
      if (check.sourceSpec !== null && check.currentCommit !== null) {
        const parsed = parseGitInstallSpec(check.sourceSpec)
        if (parsed !== null) return buildPinnedGitSpec(parsed, check.currentCommit)
      }
      return check.sourceSpec ?? DEFAULT_GIT_REPO_URL
    })()

    this.memoryCache = undefined
    void runRootScopedUpdate({
      state,
      manager,
      hasHmr,
      rootCtx,
      statePath,
      nowFn,
      targetSpec,
      targetVersion,
      rollbackSpec,
    })

    return cloneJobStatus(state)
  }
}

async function runRootScopedUpdate(params: {
  readonly state: MutableUpdateJobState
  readonly manager: DshPluginManagerLike
  readonly hasHmr: boolean
  readonly rootCtx: Context
  readonly statePath: string
  readonly nowFn: () => number
  readonly targetSpec: string | null
  readonly targetVersion: string | null
  readonly rollbackSpec: string | null
}): Promise<void> {
  const { state, manager, hasHmr, rootCtx, statePath, nowFn, targetSpec, targetVersion, rollbackSpec } = params

  let persistChain: Promise<void> = Promise.resolve()
  const persistState = (
    clearCheckCache = false,
    overrides?: Partial<PluginUpdateStatus>,
  ): Promise<void> => {
    const snapshot: PluginUpdateStatus = {
      ...cloneJobStatus(state),
      ...overrides,
    }
    persistChain = persistChain.then(async () => {
      const prev = await readPersistedFile(statePath)
      const next: PersistedUpdateFile = {
        version: 1,
        ...(!clearCheckCache && prev.checkCache !== undefined ? { checkCache: prev.checkCache } : {}),
        lastStatus: snapshot,
      }
      await writePersistedFile(statePath, next)
    })
    return persistChain
  }

  // Bind cleanup to `rootCtx.effect` so the listener and root slot always reverse if the Host shuts down.
  let disposeRootEffect: (() => void) | undefined
  if (typeof rootCtx.effect === 'function') {
    try {
      disposeRootEffect = rootCtx.effect(() => {
        const offLog = typeof rootCtx.on === 'function'
          ? rootCtx.on('plugin-manager/install-log' as never, ((chunk: { readonly text?: string }) => {
            if (typeof chunk?.text === 'string') {
              appendLog(state, chunk.text)
            }
          }) as never)
          : undefined
        return () => {
          offLog?.()
          if (getRootActiveJob(rootCtx) === state) {
            setRootActiveJob(rootCtx, undefined)
          }
        }
      }, 'oh-my-knowledge: self-update observer')
    } catch {
      disposeRootEffect = undefined
    }
  }

  let clearCacheOnFinish = false

  try {
    if (state.sourceKind === 'registry' && targetVersion !== null && typeof manager.updateBundle === 'function') {
      state.step = 'installing'
      appendLog(state, `Updating ${PACKAGE_NAME} from ${state.fromVersion} to ${targetVersion}...`)
      void persistState()
      const res = await manager.updateBundle(PACKAGE_NAME, targetVersion)
      const outcome = res.result?.application
      if (outcome === 'applied') {
        state.step = 'completed'
        state.restartRequired = false
        clearCacheOnFinish = true
        appendLog(state, `Updated to ${targetVersion}.`)
      } else if (outcome === 'restart-required') {
        state.step = 'restart-required'
        state.restartRequired = true
        clearCacheOnFinish = true
        appendLog(state, `Installed ${targetVersion}; restart DSH to activate.`)
      } else {
        state.restoredPrevious = res.restore?.application === 'applied' || res.restore?.application === 'restart-required'
        state.step = 'failed'
        state.error = formatChangeError(res.result, 'Registry plugin update failed.')
        appendLog(state, `Update failed: ${state.error}`)
      }
      return
    }

    if (targetSpec === null || typeof manager.installBundle !== 'function') {
      state.step = 'failed'
      state.error = 'DSH pluginManager.installBundle is unavailable.'
      return
    }

    if (hasHmr && typeof manager.removeBundle === 'function') {
      state.step = 'removing'
      appendLog(state, `Removing installed ${PACKAGE_NAME} before installing update...`)
      void persistState()
      const removed = await manager.removeBundle(PACKAGE_NAME)
      if (removed.application === 'failed' || removed.application === 'cancelled') {
        state.step = 'failed'
        state.error = formatChangeError(removed, 'Failed to remove existing plugin before updating.')
        appendLog(state, `Removal failed: ${state.error}`)
        return
      }

      state.step = 'installing'
      appendLog(state, `Installing ${targetSpec}...`)
      void persistState()
      const installed = await manager.installBundle(targetSpec, { enabled: true })
      if (installed.application === 'applied') {
        state.step = 'completed'
        state.restartRequired = false
        clearCacheOnFinish = true
        appendLog(state, 'Update installed and reloaded.')
        return
      }
      if (installed.application === 'restart-required') {
        state.step = 'restart-required'
        state.restartRequired = true
        clearCacheOnFinish = true
        appendLog(state, 'Update installed; restart DSH to activate.')
        return
      }

      const installError = formatChangeError(installed, 'Failed to install updated plugin.')
      appendLog(state, `Install failed: ${installError}`)
      state.step = 'restoring'
      void persistState()
      if (installed.stage === 'enable') {
        appendLog(state, 'Removing partially installed update before rollback...')
        await manager.removeBundle(PACKAGE_NAME).catch(() => undefined)
      }
      if (rollbackSpec !== null) {
        appendLog(state, `Restoring previous version (${rollbackSpec})...`)
        const restored = await manager.installBundle(rollbackSpec, { enabled: true }).catch(() => undefined)
        state.restoredPrevious = restored?.application === 'applied' || restored?.application === 'restart-required'
        appendLog(state, state.restoredPrevious ? 'Previous version restored.' : 'Could not automatically restore previous version.')
      }
      state.step = 'failed'
      state.error = installError
      return
    }

    state.step = 'installing'
    appendLog(state, `Installing ${targetSpec}...`)
    void persistState()
    const installed = await manager.installBundle(targetSpec, { enabled: true })
    if (installed.application === 'applied') {
      state.step = 'completed'
      state.restartRequired = false
      clearCacheOnFinish = true
      appendLog(state, 'Update installed.')
    } else if (installed.application === 'restart-required') {
      state.step = 'restart-required'
      state.restartRequired = true
      clearCacheOnFinish = true
      appendLog(state, 'Update installed; restart DSH to activate.')
    } else {
      state.step = 'failed'
      state.error = formatChangeError(installed, 'Failed to install updated plugin.')
      appendLog(state, `Install failed: ${state.error}`)
    }
  } catch (error: unknown) {
    state.step = 'failed'
    state.error = error instanceof Error ? error.message : String(error)
    appendLog(state, `Unexpected error: ${state.error}`)
  } finally {
    const finishedAt = nowFn()
    state.finishedAt = finishedAt
    // Durably flush the terminal snapshot BEFORE advertising `running = false`
    // so observers and teardown never race with the final atomic write.
    await persistState(clearCacheOnFinish, { running: false, finishedAt })
    state.running = false
    disposeRootEffect?.()
    if (getRootActiveJob(rootCtx) === state) {
      setRootActiveJob(rootCtx, undefined)
    }
  }
}
