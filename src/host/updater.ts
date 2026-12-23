import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, realpath, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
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
const URL_USER_INFO_RE = /((?:git\+)?https?:\/\/)[^/\s@]+@/gi
const SENSITIVE_ENV_KEY_RE = /KEY|PASSWORD|SECRET|TOKEN/i
const MAX_LOG_LINES = 60

/** Default cooldown window for background update checks (1 hour). */
export const UPDATE_CHECK_COOLDOWN_MS = 60 * 60 * 1000

/**
 * Default timeout (ms) for pre-removal Git connectivity verification.
 * Kept strictly below DSH's 5000ms `githubConnectionTimeoutMs` so slow/unstable proxies abort before
 * uninstalling the running bundle instead of passing preflight and failing immediately inside `installBundle`.
 */
export const DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS = 4_000

/** Default backoff delays (ms) between pre-removal Git connectivity checks. */
export const DEFAULT_PREFLIGHT_RETRY_DELAYS_MS: readonly number[] = [1_000]

/** Default exponential backoff delays (ms) between transient network install/restore retries. */
export const DEFAULT_INSTALL_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_000, 6_000]

/** Git auth refusals prove the remote Git host answered within the deadline rather than timing out. */
const GIT_AUTH_REFUSAL_RE = /The requested URL returned error:\s*40[13]\b|Authentication failed|could not read Username/i

const NON_RETRYABLE_ERROR_CODES = new Set([
  'invalid-spec',
  'not-bundle',
  'incompatible-version',
  'unsupported-platform',
  'already-installed',
  'ambiguous-install',
  'unexpected-package',
  'not-removable',
  'stop-profile',
  'bundle-in-use',
  'management-required',
])

const NON_RETRYABLE_PACKAGE_KINDS = new Set([
  'build-blocked',
  'not-found',
  'no-matching-version',
  'disk-full',
  'permission',
  'pnpm-missing',
])

const TRANSIENT_NETWORK_DIAG_RE =
  /\b(?:ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_5\d\d|ERR_PNPM_FETCH_TIMEOUT|FETCH_ERROR)\b|timed?\s*out|network|socket hang up|TLS handshake|SSL_ERROR_SYSCALL|gnutls_handshake|Could not resolve host|unable to access|Connection reset|Failed to connect|early EOF/i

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
  readonly failedAt?: 'registry' | 'spec-host'
  readonly restartReason?: string
  readonly error?: { readonly code?: string; readonly diagnostic?: string }
  readonly packageResult?: {
    readonly output?: string
    readonly kind?: string
    readonly timedOut?: boolean
  }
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
  /** Optional cache directory for temporary pre-removal offline rollback backups. */
  readonly cacheDir?: string
  readonly now?: () => number
  readonly cooldownMs?: number
  readonly resolveGitHead?: (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<RemoteGitHead>
  readonly verifyGitReachable?: (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<void>
  readonly readLockfileCommit?: (profileDir: string) => Promise<string | null>
  readonly createRollbackBackup?: (profileDir: string) => Promise<string | null>
  readonly preflightRetryDelaysMs?: readonly number[]
  readonly retryDelaysMs?: readonly number[]
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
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

interface PersistedRollbackOrigin {
  readonly backupDir: string
  readonly sourceSpec: string
  readonly commit: string | null
}

interface PersistedUpdateFile {
  readonly version: 1
  readonly checkCache?: {
    readonly result: PluginUpdateCheckResult
    readonly cachedAt: number
  }
  readonly lastStatus?: PluginUpdateStatus
  readonly rollbackOrigin?: PersistedRollbackOrigin
}

function cloneJobStatus(state: MutableUpdateJobState): PluginUpdateStatus {
  return {
    ...state,
    logs: [...state.logs],
  }
}

function stripHttpUrlCredentials(text: string): string {
  return text.replace(URL_USER_INFO_RE, '$1')
}

function sanitizeDiagnosticText(text: string): string {
  return stripHttpUrlCredentials(text.replace(ANSI_ESCAPE_RE, ''))
}

function appendLog(state: MutableUpdateJobState, line: string): void {
  const cleaned = sanitizeDiagnosticText(line).trim()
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
  if (diag) return sanitizeDiagnosticText(diag)
  const code = result.error?.code?.trim()
  const output = result.packageResult?.output ? sanitizeDiagnosticText(result.packageResult.output).trim() : ''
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
  let raw: string
  try {
    raw = await readFile(statePath, 'utf8')
  } catch (_readError) {
    return { version: 1 }
  }
  let parsed: Partial<PersistedUpdateFile>
  try {
    parsed = JSON.parse(raw) as Partial<PersistedUpdateFile>
  } catch (_parseError) {
    return { version: 1 }
  }
  if (parsed.version === 1) {
    const origin = parsed.rollbackOrigin
    const validOrigin = origin !== undefined
      && typeof origin.backupDir === 'string' && origin.backupDir.trim() !== ''
      && typeof origin.sourceSpec === 'string' && origin.sourceSpec.trim() !== ''
      && (origin.commit === null || typeof origin.commit === 'string')
      ? origin
      : undefined
    return {
      version: 1,
      ...(parsed.checkCache !== undefined ? { checkCache: parsed.checkCache } : {}),
      ...(parsed.lastStatus !== undefined ? { lastStatus: parsed.lastStatus } : {}),
      ...(validOrigin !== undefined ? { rollbackOrigin: validOrigin } : {}),
    }
  }
  return { version: 1 }
}

async function writePersistedFile(statePath: string, data: PersistedUpdateFile): Promise<void> {
  try {
    await mkdir(dirname(statePath), { recursive: true })
  } catch (_mkdirError) {
    return
  }
  try {
    await atomicWriteFile(statePath, JSON.stringify(data, null, 2) + '\n')
  } catch (_writeError) {
    // Best-effort status/cache persistence must not abort an update operation.
  }
}

function normalizeLocalSpecPath(spec: string): string {
  const stripped = spec.trim().replace(/^(?:file|link):/i, '')
  const resolved = resolve(stripped)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function matchesManagedBackupSpec(sourceSpec: string | undefined, origin: PersistedRollbackOrigin | undefined): boolean {
  if (sourceSpec === undefined || origin === undefined || !isLocalPathSpec(sourceSpec)) return false
  return normalizeLocalSpecPath(sourceSpec) === normalizeLocalSpecPath(origin.backupDir)
}

/**
 * Snapshot the currently installed `oh-my-knowledge` bundle files into an isolated cache directory
 * before HMR `removeBundle` deletes `node_modules/oh-my-knowledge`, enabling offline fallback rollback
 * if remote GitHub install and remote rollback both fail over an unstable network.
 * @param profileDir - DSH profile directory containing `node_modules/oh-my-knowledge`.
 * @param backupDir - Destination directory under the plugin cache for the offline backup copy.
 * @returns The resolved backup directory path when created, or `null` if no installed package exists.
 */
export async function createLocalRollbackBackup(profileDir: string, backupDir: string): Promise<string | null> {
  const installedLink = join(profileDir, 'node_modules', PACKAGE_NAME)
  let sourceDir: string
  try {
    sourceDir = await realpath(installedLink)
  } catch (_error) {
    // Missing or unreadable node_modules package (e.g., mocked profile) skips offline backup safely.
    return null
  }
  if (!existsSync(join(sourceDir, 'package.json'))) return null

  const targetDir = resolve(backupDir)
  // When recovering from a previous offline backup install, node_modules/oh-my-knowledge may already resolve to targetDir.
  if (normalizeLocalSpecPath(sourceDir) === normalizeLocalSpecPath(targetDir)) {
    return targetDir
  }
  const parentDir = dirname(targetDir)
  let stagingDir: string | undefined
  try {
    await mkdir(parentDir, { recursive: true, mode: 0o700 })
    stagingDir = join(parentDir, `.rollback-staging-${randomBytes(6).toString('hex')}`)
    await cp(sourceDir, stagingDir, {
      recursive: true,
      dereference: true,
      filter: (entryPath: string) => {
        const rel = relative(sourceDir, entryPath)
        if (rel === '') return true
        const firstSeg = rel.split(/[\\/]/u)[0]
        return firstSeg !== 'node_modules' && firstSeg !== '.git'
      },
    })
    if (!existsSync(join(stagingDir, 'package.json'))) {
      await rm(stagingDir, { recursive: true, force: true })
      return null
    }
    await rm(targetDir, { recursive: true, force: true })
    await rename(stagingDir, targetDir)
    return targetDir
  } catch (_backupError) {
    if (stagingDir !== undefined) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
    return null
  }
}

/** Check whether a pnpm dependency spec points to a local path. */
export function isLocalPathSpec(spec: string): boolean {
  const trimmed = spec.trim()
  return /^(?:file|link):/i.test(trimmed) || isAbsolute(trimmed) || /^\.{1,2}[\\/]/u.test(trimmed)
}

/** Parse a Git/GitHub install spec into normalized repo URL, ref/commit, and GitHub slug. */
export function parseGitInstallSpec(rawSpec: string): ParsedGitSpec | null {
  const spec = stripHttpUrlCredentials(rawSpec.trim())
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

/**
 * Build a non-interactive child environment for `git ls-remote` with credential-shaped and `DSH_*` variables
 * removed so Host API keys and harness secrets are not inherited by spawned Git processes or helpers.
 * @param baseEnv - Source environment map (defaults to `process.env`).
 * @returns Sanitized child environment map.
 */
export function buildScrubbedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue
    if (key.toUpperCase().startsWith('DSH_')) continue
    env[key] = value
  }
  env.LC_ALL = 'C'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GCM_INTERACTIVE = 'never'
  env.GIT_ASKPASS = ''
  env.SSH_ASKPASS = ''
  env.SSH_ASKPASS_REQUIRE = 'never'
  return env
}

async function defaultResolveGitHead(parsed: ParsedGitSpec, signal?: AbortSignal): Promise<RemoteGitHead> {
  const refArg = parsed.ref ?? 'HEAD'
  let commit: string | null = null
  let gitError: string | null = null

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-remote', '--', parsed.lsRemoteUrl, refArg],
      {
        timeout: 15_000,
        windowsHide: true,
        signal,
        env: buildScrubbedGitEnv(),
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
    gitError = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))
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
 * Verify live Git transport reachability to `parsed.lsRemoteUrl` via non-interactive
 * `git -c credential.helper= ls-remote` before removing an installed HMR bundle.
 * Matches DSH's `checkGithubConnection` probe and enforces a stricter timeout (`DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS`)
 * so unstable/slow connections abort safely before uninstalling the running plugin.
 * @param parsed - Normalized Git install spec.
 * @param signal - Optional cancellation signal used before removal starts.
 * @param timeoutMs - Optional reachability deadline in milliseconds (defaults to `DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS`).
 * @throws {Error} When `git ls-remote` fails with a network/timeout error, is aborted via `signal`, or prints no commit hash.
 */
export async function verifyGitRepositoryReachable(
  parsed: ParsedGitSpec,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS,
): Promise<void> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'credential.helper=', 'ls-remote', '--', parsed.lsRemoteUrl, 'HEAD'],
      {
        timeout: timeoutMs,
        windowsHide: true,
        signal,
        env: buildScrubbedGitEnv(),
      },
    )
    const firstLine = stdout.split(/\r?\n/u).map(l => l.trim()).find(Boolean)
    const sha = firstLine?.split(/\s+/u)[0]
    if (sha === undefined || !FULL_SHA_RE.test(sha)) {
      throw new Error(`git ls-remote returned no commit from ${sanitizeDiagnosticText(parsed.lsRemoteUrl)}`)
    }
  } catch (error: unknown) {
    if (signal?.aborted) throw error
    const stderr = typeof (error as { stderr?: unknown })?.stderr === 'string'
      ? (error as { stderr: string }).stderr
      : ''
    const message = error instanceof Error ? error.message : String(error)
    // An HTTP 401/403 authentication refusal proves the host answered within the deadline; leave auth to pnpm.
    if (GIT_AUTH_REFUSAL_RE.test(`${message}\n${stderr}`)) {
      return
    }
    throw error
  }
}

function toAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError')
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(toAbortError(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortableSleep(
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(toAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    sleepFn(ms, signal).then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function resolveVerifyGitReachable(
  deps: PluginUpdaterDeps,
): (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<void> {
  if (deps.verifyGitReachable !== undefined) {
    return deps.verifyGitReachable
  }
  const resolveHead = deps.resolveGitHead
  if (resolveHead !== undefined) {
    return async (parsed, signal) => {
      await resolveHead(parsed, signal)
    }
  }
  return verifyGitRepositoryReachable
}

function formatDelaySeconds(ms: number): string {
  const seconds = ms / 1000
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`
}

function isRetryableInstallFailure(result: DshChangeResultLike): boolean {
  if (result.application !== 'failed') return false
  // `stage === 'enable'` means pnpm finished installing files and Cordis activation failed; do not retry install.
  if (result.stage === 'enable') return false
  const code = result.error?.code
  if (code !== undefined && NON_RETRYABLE_ERROR_CODES.has(code)) return false
  const pkgKind = result.packageResult?.kind
  if (pkgKind !== undefined && NON_RETRYABLE_PACKAGE_KINDS.has(pkgKind)) return false
  if (result.failedAt === 'spec-host' || result.failedAt === 'registry') return true
  if (result.packageResult?.timedOut === true) return true
  if (pkgKind === 'network' || pkgKind === 'timeout') return true
  const diagnostic = [result.error?.diagnostic ?? '', result.packageResult?.output ?? ''].join('\n')
  return TRANSIENT_NETWORK_DIAG_RE.test(diagnostic)
}

interface InstalledIdentity {
  readonly currentVersion: string
  readonly currentCommit: string | null
  readonly sourceSpec: string | null
  readonly installed: boolean
}

function matchesCachedIdentity(cached: PluginUpdateCheckResult, identity: InstalledIdentity): boolean {
  if (cached.currentVersion !== identity.currentVersion) return false
  const cachedCommit = cached.currentCommit !== null ? cached.currentCommit.toLowerCase() : null
  const currentCommit = identity.currentCommit !== null ? identity.currentCommit.toLowerCase() : null
  if (cachedCommit !== currentCommit) return false
  const cachedSource = cached.sourceSpec ?? null
  if (cachedSource !== identity.sourceSpec) return false
  if (identity.installed && cached.sourceKind === 'unavailable') return false
  if (!identity.installed && cached.sourceKind !== 'unavailable' && cached.sourceKind !== 'local') return false
  return true
}

async function isBundleInstalled(manager: DshPluginManagerLike): Promise<boolean> {
  try {
    const list = await manager.listBundles()
    return list.some(item => item.name === PACKAGE_NAME && item.installed === true)
  } catch (_error) {
    // Transient manager read errors must not falsely claim external reinstallation.
    return false
  }
}

/**
 * Host service that detects how `oh-my-knowledge` was installed (Git/GitHub, npm registry, or local path),
 * checks for newer commits/versions with a 1-hour persisted cooldown cache, and orchestrates Host-authoritative
 * self-updates through DSH's built-in `pluginManager` with scoped Cordis lifecycle cleanup and disk-backed status.
 */
export class PluginUpdaterService {
  private readonly pluginVersion: string
  private readonly statePath: string
  private readonly backupDir: string
  private readonly now: () => number
  private readonly cooldownMs: number
  private readonly resolveGitHead: (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<RemoteGitHead>
  private readonly verifyGitReachable: (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<void>
  private readonly readLockfileCommit: (profileDir: string) => Promise<string | null>
  private readonly createRollbackBackup: (profileDir: string) => Promise<string | null>
  private readonly preflightRetryDelaysMs: readonly number[]
  private readonly retryDelaysMs: readonly number[]
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly pluginAbort = new AbortController()
  private readonly activeChecks = new Set<Promise<unknown>>()
  private readonly preRemovalJobs = new Set<Promise<void>>()
  private activeJob: MutableUpdateJobState | undefined
  private startingUpdate: Promise<PluginUpdateStatus> | undefined
  private inflightCheck: Promise<PluginUpdateCheckResult> | undefined
  private memoryCache: { readonly result: PluginUpdateCheckResult; readonly cachedAt: number } | undefined
  private persistQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly ctx: Context, deps: PluginUpdaterDeps) {
    this.pluginVersion = deps.pluginVersion
    this.statePath = join(deps.storageDir, 'update-state.json')
    const backupRoot = deps.cacheDir ?? join(deps.storageDir, 'cache')
    this.backupDir = resolve(join(backupRoot, 'rollback-backup', PACKAGE_NAME))
    this.now = deps.now ?? (() => Date.now())
    this.cooldownMs = deps.cooldownMs ?? UPDATE_CHECK_COOLDOWN_MS
    this.resolveGitHead = deps.resolveGitHead ?? defaultResolveGitHead
    this.verifyGitReachable = resolveVerifyGitReachable(deps)
    this.readLockfileCommit = deps.readLockfileCommit ?? readInstalledGitCommitFromLockfile
    this.createRollbackBackup = deps.createRollbackBackup ?? (profileDir => createLocalRollbackBackup(profileDir, this.backupDir))
    this.preflightRetryDelaysMs = deps.preflightRetryDelaysMs ?? DEFAULT_PREFLIGHT_RETRY_DELAYS_MS
    this.retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_INSTALL_RETRY_DELAYS_MS
    this.sleep = deps.sleep ?? defaultSleep
  }

  /**
   * Abort any in-flight update checks and pre-removal update preflights owned by this plugin instance,
   * then await child exit, timer cleanup, and final state persistence before returning.
   */
  async dispose(): Promise<void> {
    this.pluginAbort.abort()
    await Promise.allSettled([...this.activeChecks, ...this.preRemovalJobs])
    await Promise.allSettled([this.persistQueue])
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
    readonly recoveredFromBackup: PersistedRollbackOrigin | undefined
    readonly currentVersion: string
  }> {
    const manager = this.getPluginManager()
    const profileDir = this.getProfileDir()
    let bundle: DshBundleInfoLike | undefined
    if (manager !== undefined) {
      try {
        const list = await manager.listBundles()
        bundle = list.find(item => item.name === PACKAGE_NAME)
      } catch (_error) {
        // Manager lookup failures degrade cleanly to profile manifest fallback.
        bundle = undefined
      }
    }
    const rawSourceSpec = bundle?.source ?? await this.readProfileDepSpec(profileDir)
    const cleanSourceSpec = rawSourceSpec !== undefined ? stripHttpUrlCredentials(rawSourceSpec) : undefined
    const persisted = await readPersistedFile(this.statePath)
    const recoveredFromBackup = matchesManagedBackupSpec(cleanSourceSpec, persisted.rollbackOrigin)
      ? persisted.rollbackOrigin
      : undefined
    const sourceSpec = recoveredFromBackup !== undefined
      ? stripHttpUrlCredentials(recoveredFromBackup.sourceSpec)
      : cleanSourceSpec
    const currentVersion = bundle?.version ?? this.pluginVersion
    return { manager, profileDir, bundle, sourceSpec, recoveredFromBackup, currentVersion }
  }

  private async readInstalledIdentity(): Promise<InstalledIdentity> {
    const { profileDir, bundle, sourceSpec, recoveredFromBackup, currentVersion } = await this.inspectInstallation()
    const parsedGit = sourceSpec !== undefined ? parseGitInstallSpec(sourceSpec) : null
    let currentCommit: string | null = null
    if (parsedGit !== null || bundle?.update === 'git') {
      const effectiveGit = parsedGit ?? parseGitInstallSpec(DEFAULT_GIT_REPO_URL)!
      if (effectiveGit.pinnedCommit !== null) {
        currentCommit = effectiveGit.pinnedCommit
      } else if (recoveredFromBackup?.commit !== undefined && recoveredFromBackup.commit !== null) {
        currentCommit = recoveredFromBackup.commit
      } else if (profileDir !== undefined) {
        currentCommit = await this.readLockfileCommit(profileDir)
      }
    }
    return {
      currentVersion,
      currentCommit,
      sourceSpec: sourceSpec ?? null,
      installed: bundle?.installed === true,
    }
  }

  private async clearPersistedCheckCache(): Promise<void> {
    this.memoryCache = undefined
    await this.enqueuePersist(prev => ({
      version: 1,
      ...(prev.lastStatus !== undefined ? { lastStatus: prev.lastStatus } : {}),
      ...(prev.rollbackOrigin !== undefined ? { rollbackOrigin: prev.rollbackOrigin } : {}),
    }))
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
   * Reuses a 1-hour persisted cached result unless `force: true` is passed or the locally installed
   * version, Git commit, or source specification changed (e.g., after manual uninstall and reinstall).
   * @param options - Cache bypass and cancellation options.
   * @returns Current installation identity and remote update availability.
   */
  async checkUpdate(options: { readonly force?: boolean; readonly signal?: AbortSignal } = {}): Promise<PluginUpdateCheckResult> {
    this.pluginAbort.signal.throwIfAborted()
    const combinedSignal = options.signal !== undefined
      ? AbortSignal.any([this.pluginAbort.signal, options.signal])
      : this.pluginAbort.signal
    combinedSignal.throwIfAborted()

    const force = options.force === true
    const tracked = this.runCheckUpdate(force, combinedSignal)
    this.activeChecks.add(tracked)
    try {
      return await tracked
    } finally {
      this.activeChecks.delete(tracked)
    }
  }

  private async runCheckUpdate(force: boolean, combinedSignal: AbortSignal): Promise<PluginUpdateCheckResult> {
    if (!force) {
      const cached = await this.readCachedCheck()
      combinedSignal.throwIfAborted()
      if (cached !== undefined && this.now() - cached.cachedAt < this.cooldownMs) {
        const currentIdentity = await this.readInstalledIdentity()
        combinedSignal.throwIfAborted()
        if (matchesCachedIdentity(cached.result, currentIdentity)) {
          return { ...cached.result, fromCache: true }
        }
        // Installed package changed externally (e.g., manual uninstall + reinstall or HMR race):
        // evict the stale cache immediately so even a subsequent offline check never resurrects it.
        await this.clearPersistedCheckCache()
        combinedSignal.throwIfAborted()
      }
      if (this.inflightCheck !== undefined) {
        return await this.inflightCheck
      }
    }

    const run = this.performCheck(combinedSignal)
    if (!force) {
      this.inflightCheck = run
    }
    try {
      const result = await run
      if (!this.pluginAbort.signal.aborted) {
        if (result.error === null) {
          const entry = { result, cachedAt: this.now() }
          this.memoryCache = entry
          await this.enqueuePersist(prev => ({ ...prev, checkCache: entry }))
        } else {
          // If a forced check fails while offline, still evict any cached result belonging to an older install.
          const cached = await this.readCachedCheck()
          if (cached !== undefined && !matchesCachedIdentity(cached.result, {
            currentVersion: result.currentVersion,
            currentCommit: result.currentCommit,
            sourceSpec: result.sourceSpec,
            installed: result.sourceKind !== 'unavailable',
          })) {
            await this.clearPersistedCheckCache()
          }
        }
      }
      return result
    } finally {
      if (this.inflightCheck === run) {
        this.inflightCheck = undefined
      }
    }
  }

  private async performCheck(signal: AbortSignal): Promise<PluginUpdateCheckResult> {
    const checkedAt = this.now()
    const { manager, profileDir, bundle, sourceSpec, recoveredFromBackup, currentVersion } = await this.inspectInstallation()
    signal.throwIfAborted()

    if (recoveredFromBackup === undefined && sourceSpec !== undefined && isLocalPathSpec(sourceSpec)) {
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
      let currentCommit: string | null = null
      if (effectiveGit.pinnedCommit !== null) {
        currentCommit = effectiveGit.pinnedCommit
      } else if (recoveredFromBackup?.commit !== undefined && recoveredFromBackup.commit !== null) {
        currentCommit = recoveredFromBackup.commit
      } else if (profileDir !== undefined) {
        currentCommit = await this.readLockfileCommit(profileDir)
      }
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
          error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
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
            error: sanitizeDiagnosticText(listed.reason),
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
          error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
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

  /** Return the current or most recent self-update status (reading instance live state or persisted record). */
  async getStatus(): Promise<PluginUpdateStatus> {
    if (this.activeJob !== undefined) {
      return cloneJobStatus(this.activeJob)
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
    this.pluginAbort.signal.throwIfAborted()
    if (this.activeJob !== undefined && this.activeJob.running) {
      return cloneJobStatus(this.activeJob)
    }
    if (this.startingUpdate !== undefined) {
      return await this.startingUpdate
    }
    const starting = this.startUpdateOnce()
    this.startingUpdate = starting
    try {
      return await starting
    } finally {
      if (this.startingUpdate === starting) {
        this.startingUpdate = undefined
      }
    }
  }

  private async startUpdateOnce(): Promise<PluginUpdateStatus> {
    let check = await this.checkUpdate({ force: false })
    if (check.error !== null || (check.sourceKind !== 'local' && check.sourceKind !== 'unavailable' && !check.canUpdate)) {
      check = await this.checkUpdate({ force: true })
    }
    this.pluginAbort.signal.throwIfAborted()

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
    this.pluginAbort.signal.throwIfAborted()
    this.activeJob = state
    const clearActiveJob = () => {
      if (this.activeJob === state) {
        this.activeJob = undefined
      }
    }

    const hasHmr = this.hasHmr()
    const profileDir = this.getProfileDir()
    const nowFn = this.now
    const enqueuePersist = (update: (prev: PersistedUpdateFile) => PersistedUpdateFile) => this.enqueuePersist(update)
    const rollbackSpec = (() => {
      if (check.sourceKind !== 'git') return check.sourceSpec
      if (check.sourceSpec !== null && check.currentCommit !== null) {
        const parsed = parseGitInstallSpec(check.sourceSpec)
        if (parsed !== null) return buildPinnedGitSpec(parsed, check.currentCommit)
      }
      return check.sourceSpec ?? DEFAULT_GIT_REPO_URL
    })()

    this.memoryCache = undefined
    const preRemovalGate = Promise.withResolvers<void>()
    let preRemovalReleased = false
    const releasePreRemovalHold = () => {
      if (preRemovalReleased) return
      preRemovalReleased = true
      this.preRemovalJobs.delete(preRemovalGate.promise)
      preRemovalGate.resolve()
    }
    this.preRemovalJobs.add(preRemovalGate.promise)

    void runScopedUpdate({
      state,
      manager,
      hasHmr,
      profileDir,
      ctx: this.ctx,
      preflightSignal: this.pluginAbort.signal,
      verifyGitReachable: this.verifyGitReachable,
      createRollbackBackup: this.createRollbackBackup,
      preflightRetryDelaysMs: this.preflightRetryDelaysMs,
      retryDelaysMs: this.retryDelaysMs,
      sleepFn: this.sleep,
      releasePreRemovalHold,
      clearActiveJob,
      enqueuePersist,
      nowFn,
      targetSpec,
      targetVersion,
      rollbackSpec,
    })

    return cloneJobStatus(state)
  }
}

async function runScopedUpdate(params: {
  readonly state: MutableUpdateJobState
  readonly manager: DshPluginManagerLike
  readonly hasHmr: boolean
  readonly profileDir: string | undefined
  readonly ctx: Context
  readonly preflightSignal: AbortSignal
  readonly verifyGitReachable: (parsed: ParsedGitSpec, signal?: AbortSignal) => Promise<void>
  readonly createRollbackBackup: (profileDir: string) => Promise<string | null>
  readonly preflightRetryDelaysMs: readonly number[]
  readonly retryDelaysMs: readonly number[]
  readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly releasePreRemovalHold: () => void
  readonly clearActiveJob: () => void
  readonly enqueuePersist: (update: (prev: PersistedUpdateFile) => PersistedUpdateFile) => Promise<void>
  readonly nowFn: () => number
  readonly targetSpec: string | null
  readonly targetVersion: string | null
  readonly rollbackSpec: string | null
}): Promise<void> {
  const {
    state,
    manager,
    hasHmr,
    profileDir,
    ctx,
    preflightSignal,
    verifyGitReachable,
    createRollbackBackup,
    preflightRetryDelaysMs,
    retryDelaysMs,
    sleepFn,
    releasePreRemovalHold,
    clearActiveJob,
    enqueuePersist,
    nowFn,
    targetSpec,
    targetVersion,
    rollbackSpec,
  } = params

  let rollbackOriginUpdate: PersistedRollbackOrigin | null | undefined

  const persistState = (
    clearCheckCache = false,
    overrides?: Partial<PluginUpdateStatus>,
  ): Promise<void> => {
    const snapshot: PluginUpdateStatus = {
      ...cloneJobStatus(state),
      ...overrides,
    }
    return enqueuePersist((prev) => {
      let nextOrigin = prev.rollbackOrigin
      if (rollbackOriginUpdate === null) {
        nextOrigin = undefined
      } else if (rollbackOriginUpdate !== undefined) {
        nextOrigin = rollbackOriginUpdate
      }
      return {
        version: 1,
        ...(!clearCheckCache && prev.checkCache !== undefined ? { checkCache: prev.checkCache } : {}),
        ...(nextOrigin !== undefined ? { rollbackOrigin: nextOrigin } : {}),
        lastStatus: snapshot,
      }
    })
  }

  // Bind log-listener cleanup to `ctx.effect` and observe host-wide install logs via `{ global: true }` without
  // touching Cordis root. Do NOT clear `activeJob` here: during HMR self-update `removeBundle` disposes this fiber
  // while `installBundle` and any backoff retries continue running until `finally` settles below.
  const disposeObserverEffect = ctx.effect(() => {
    const offLog = ctx.on('plugin-manager/install-log' as never, ((chunk: { readonly text?: string }) => {
      if (typeof chunk?.text === 'string') {
        appendLog(state, chunk.text)
      }
    }) as never, { global: true })
    return () => {
      offLog()
    }
  }, 'oh-my-knowledge: self-update observer')

  let clearCacheOnFinish = false
  let localBackupDir: string | null = null
  let keepLocalBackupOnExit = false
  let removedBundle = false

  try {
    if (state.sourceKind === 'registry' && targetVersion !== null && typeof manager.updateBundle === 'function') {
      preflightSignal.throwIfAborted()
      state.step = 'installing'
      appendLog(state, `Updating ${PACKAGE_NAME} from ${state.fromVersion} to ${targetVersion}...`)
      // Clear persisted checkCache before installing so the newly activated HMR instance never reads stale cache.
      await persistState(true)
      preflightSignal.throwIfAborted()
      // Under HMR, DSH's `updateBundle` internally unloads this plugin fiber via `removeBundle`, so release the
      // pre-removal hold right before delegating to avoid `dispose()` awaiting the call that triggered it.
      if (hasHmr) {
        releasePreRemovalHold()
      }
      const res = await manager.updateBundle(PACKAGE_NAME, targetVersion)
      const outcome = res.result?.application
      if (outcome === 'applied') {
        state.step = 'completed'
        state.restartRequired = false
        clearCacheOnFinish = true
        rollbackOriginUpdate = null
        appendLog(state, `Updated to ${targetVersion}.`)
      } else if (outcome === 'restart-required') {
        state.step = 'restart-required'
        state.restartRequired = true
        clearCacheOnFinish = true
        rollbackOriginUpdate = null
        appendLog(state, `Installed ${targetVersion}; restart DSH to activate.`)
      } else {
        state.restoredPrevious = res.restore?.application === 'applied' || res.restore?.application === 'restart-required'
        state.step = 'failed'
        state.error = formatChangeError(res.result, 'Registry plugin update failed.')
        appendLog(state, `Update failed: ${state.error}`)
      }
      return
    }

    const installBundleFn = manager.installBundle
    if (targetSpec === null || typeof installBundleFn !== 'function') {
      state.step = 'failed'
      state.error = 'DSH pluginManager.installBundle is unavailable.'
      return
    }

    const invokeInstallBundle = async (spec: string): Promise<DshChangeResultLike> => {
      try {
        return await installBundleFn(spec, { enabled: true })
      } catch (error: unknown) {
        const diagnostic = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))
        return {
          application: 'failed',
          stage: 'install',
          error: { code: 'operation-error', diagnostic },
        }
      }
    }

    let tracksRemoval = false
    const detectedExternalReinstall = async (): Promise<boolean> => {
      if (!tracksRemoval) return false
      return await isBundleInstalled(manager)
    }

    // Retry transient network/timeout failures with exponential backoff. Post-removal sleeps intentionally do NOT
    // listen to `preflightSignal` because `removeBundle` disposes the outgoing plugin fiber mid-update.
    const installWithRetry = async (
      spec: string,
      label: 'Install' | 'Restore',
      delays: readonly number[] = retryDelaysMs,
    ): Promise<{ readonly result: DshChangeResultLike; readonly externalReinstall: boolean }> => {
      const totalAttempts = 1 + delays.length
      let lastResult: DshChangeResultLike = { application: 'failed', stage: 'install' }
      for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
        if (attempt > 0 && await detectedExternalReinstall()) {
          return { result: lastResult, externalReinstall: true }
        }
        lastResult = await invokeInstallBundle(spec)
        if (lastResult.application === 'applied' || lastResult.application === 'restart-required') {
          return { result: lastResult, externalReinstall: false }
        }
        if (lastResult.error?.code === 'already-installed') {
          return { result: lastResult, externalReinstall: true }
        }
        const delayMs = delays[attempt]
        if (delayMs !== undefined && isRetryableInstallFailure(lastResult)) {
          const reason = formatChangeError(lastResult, 'transient network error')
          appendLog(
            state,
            `${label} attempt ${attempt + 1}/${totalAttempts} hit a transient network/timeout error (${reason}); retrying in ${formatDelaySeconds(delayMs)}...`,
          )
          void persistState(true)
          await sleepFn(delayMs)
          continue
        }
        return { result: lastResult, externalReinstall: false }
      }
      return { result: lastResult, externalReinstall: false }
    }

    if (hasHmr && typeof manager.removeBundle === 'function') {
      if (state.sourceKind === 'git') {
        const parsedTarget = parseGitInstallSpec(targetSpec)
        if (parsedTarget === null) {
          state.step = 'failed'
          state.error = `Invalid Git update target specification: ${sanitizeDiagnosticText(targetSpec)}`
          appendLog(state, state.error)
          return
        }
        state.step = 'checking'
        appendLog(state, `Verifying Git repository connectivity (${parsedTarget.displayLabel}) before removing current version...`)
        await persistState()

        const totalPreflightAttempts = 1 + preflightRetryDelaysMs.length
        let preflightError: string | null = null
        for (let attempt = 0; attempt < totalPreflightAttempts; attempt += 1) {
          preflightSignal.throwIfAborted()
          try {
            await verifyGitReachable(parsedTarget, preflightSignal)
            preflightError = null
            break
          } catch (error: unknown) {
            if (preflightSignal.aborted) throw error
            preflightError = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)).trim()
            const delayMs = preflightRetryDelaysMs[attempt]
            if (delayMs !== undefined) {
              appendLog(
                state,
                `Git connectivity check ${attempt + 1}/${totalPreflightAttempts} failed (${preflightError}); retrying in ${formatDelaySeconds(delayMs)}...`,
              )
              void persistState()
              await abortableSleep(sleepFn, delayMs, preflightSignal)
            }
          }
        }

        if (preflightError !== null) {
          state.step = 'failed'
          state.error = preflightError
          appendLog(state, `Aborted before uninstall because Git repository is unreachable: ${preflightError}`)
          return
        }

        if (profileDir !== undefined) {
          preflightSignal.throwIfAborted()
          localBackupDir = await createRollbackBackup(profileDir)
          preflightSignal.throwIfAborted()
        }
      }

      preflightSignal.throwIfAborted()
      state.step = 'removing'
      appendLog(state, `Removing installed ${PACKAGE_NAME} before installing update...`)
      // Clear persisted checkCache before removal so the new instance activated by `installBundle` never reads stale cache.
      await persistState(true)
      preflightSignal.throwIfAborted()
      // Release the pre-removal hold immediately before `removeBundle`: unloading the outgoing fiber triggers
      // `updater.dispose()`, which must not deadlock waiting on the continuation that persists the new install.
      releasePreRemovalHold()
      const removed = await manager.removeBundle(PACKAGE_NAME)
      if (removed.application === 'failed' || removed.application === 'cancelled') {
        state.step = 'failed'
        state.error = formatChangeError(removed, 'Failed to remove existing plugin before updating.')
        appendLog(state, `Removal failed: ${state.error}`)
        return
      }

      removedBundle = true
      tracksRemoval = !(await isBundleInstalled(manager))

      state.step = 'installing'
      appendLog(state, `Installing ${targetSpec}...`)
      await persistState(true)
      const installAttempt = await installWithRetry(targetSpec, 'Install')
      if (installAttempt.externalReinstall) {
        state.step = 'completed'
        state.restartRequired = false
        state.error = null
        clearCacheOnFinish = true
        rollbackOriginUpdate = null
        appendLog(state, `Detected external installation of ${PACKAGE_NAME}; stopped background update retries.`)
        return
      }
      const installed = installAttempt.result
      if (installed.application === 'applied') {
        state.step = 'completed'
        state.restartRequired = false
        clearCacheOnFinish = true
        rollbackOriginUpdate = null
        appendLog(state, 'Update installed and reloaded.')
        return
      }
      if (installed.application === 'restart-required') {
        state.step = 'restart-required'
        state.restartRequired = true
        clearCacheOnFinish = true
        rollbackOriginUpdate = null
        appendLog(state, 'Update installed; restart DSH to activate.')
        return
      }

      const installError = formatChangeError(installed, 'Failed to install updated plugin.')
      appendLog(state, `Install failed: ${installError}`)
      // When activation failed at `stage === 'enable'`, our own broken install left the bundle present in
      // `listBundles()`, so do NOT treat that as an external reinstall; remove it first before rollback.
      if (installed.stage !== 'enable' && await detectedExternalReinstall()) {
        state.step = 'completed'
        state.restartRequired = false
        state.error = null
        clearCacheOnFinish = true
        rollbackOriginUpdate = null
        appendLog(state, `Detected external installation of ${PACKAGE_NAME}; skipped rollback.`)
        return
      }
      state.step = 'restoring'
      await persistState(true)
      if (installed.stage === 'enable') {
        appendLog(state, 'Removing partially installed update before rollback...')
        await manager.removeBundle(PACKAGE_NAME).catch(() => undefined)
        tracksRemoval = !(await isBundleInstalled(manager))
      }
      let restoredOk = false
      if (rollbackSpec !== null) {
        appendLog(state, `Restoring previous version (${rollbackSpec})...`)
        const restoreAttempt = await installWithRetry(rollbackSpec, 'Restore')
        if (restoreAttempt.externalReinstall) {
          state.step = 'completed'
          state.restartRequired = false
          state.error = null
          clearCacheOnFinish = true
          rollbackOriginUpdate = null
          appendLog(state, `Detected external installation of ${PACKAGE_NAME}; stopped background rollback.`)
          return
        }
        restoredOk = restoreAttempt.result.application === 'applied' || restoreAttempt.result.application === 'restart-required'
      }
      if (!restoredOk && localBackupDir !== null) {
        if (await detectedExternalReinstall()) {
          state.step = 'completed'
          state.restartRequired = false
          state.error = null
          clearCacheOnFinish = true
          rollbackOriginUpdate = null
          appendLog(state, `Detected external installation of ${PACKAGE_NAME}; skipped offline backup restore.`)
          return
        }
        appendLog(state, 'Remote rollback failed; restoring previous version from local offline backup...')
        // Persist `rollbackOrigin` BEFORE invoking `installBundle`: under HMR the restored plugin instance boots
        // and runs `checkUpdate({ force: false })` before `installBundle` resolves, and must see its Git origin.
        rollbackOriginUpdate = {
          backupDir: localBackupDir,
          sourceSpec: stripHttpUrlCredentials(rollbackSpec ?? targetSpec),
          commit: state.fromCommit,
        }
        await persistState(true)
        const offlineRes = await invokeInstallBundle(`file:${localBackupDir}`)
        restoredOk = offlineRes.application === 'applied' || offlineRes.application === 'restart-required'
        if (restoredOk) {
          keepLocalBackupOnExit = true
          clearCacheOnFinish = true
          appendLog(state, 'Previous version restored from local offline backup; Git update source preserved.')
        } else {
          rollbackOriginUpdate = null
        }
      }
      state.restoredPrevious = restoredOk
      if (!keepLocalBackupOnExit) {
        appendLog(state, state.restoredPrevious ? 'Previous version restored.' : 'Could not automatically restore previous version.')
      }
      state.step = 'failed'
      state.error = installError
      return
    }

    preflightSignal.throwIfAborted()
    state.step = 'installing'
    appendLog(state, `Installing ${targetSpec}...`)
    await persistState(true)
    preflightSignal.throwIfAborted()
    const installAttempt = await installWithRetry(targetSpec, 'Install')
    const installed = installAttempt.result
    if (installed.application === 'applied') {
      state.step = 'completed'
      state.restartRequired = false
      clearCacheOnFinish = true
      rollbackOriginUpdate = null
      appendLog(state, 'Update installed.')
    } else if (installed.application === 'restart-required') {
      state.step = 'restart-required'
      state.restartRequired = true
      clearCacheOnFinish = true
      rollbackOriginUpdate = null
      appendLog(state, 'Update installed; restart DSH to activate.')
    } else {
      state.step = 'failed'
      state.error = formatChangeError(installed, 'Failed to install updated plugin.')
      appendLog(state, `Install failed: ${state.error}`)
    }
  } catch (error: unknown) {
    state.step = 'failed'
    state.error = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))
    appendLog(state, `Unexpected error: ${state.error}`)
  } finally {
    if (localBackupDir !== null && removedBundle && !keepLocalBackupOnExit) {
      await rm(localBackupDir, { recursive: true, force: true }).catch(() => undefined)
    }
    const finishedAt = nowFn()
    state.finishedAt = finishedAt
    // Durably flush the terminal snapshot BEFORE advertising `running = false`
    // so observers and teardown never race with the final atomic write.
    await persistState(clearCacheOnFinish, { running: false, finishedAt })
    state.running = false
    disposeObserverEffect()
    clearActiveJob()
    releasePreRemovalHold()
  }
}
