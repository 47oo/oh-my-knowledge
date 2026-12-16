import type { ComponentType } from 'react'
import type { PickOutcome, ReferenceInsert, TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { formatKbMention, parseKbMention, type KbMentionKind } from '../../shared/mention.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, TreeNode } from '../../shared/types.ts'
import type { NS } from '../locales.ts'

/** Minimal structural type matching DSH `@deepseek-ai/dsh-client-ui-input-trigger` candidate rows. */
export interface KbTriggerCandidate {
  readonly name: string
  readonly label?: string
  readonly description?: string
  readonly icon?: 'file' | 'folder' | 'session' | ComponentType<IconProps>
  readonly hint?: string
  readonly section?: string
  readonly value?: string
  readonly drill?: boolean
}

/** Minimal structural type matching DSH input-trigger breadcrumb items. */
export interface KbTriggerCrumb {
  readonly label: string
  readonly value: string
  readonly current?: boolean
}

/** Minimal structural type matching DSH input-trigger candidate query requests. */
export interface KbTriggerCandidateRequest {
  readonly query: string
  readonly quoted?: boolean
  readonly position: 'leading' | 'inline'
  readonly drilled: boolean
  readonly signal: AbortSignal
}

/** Minimal structural type matching DSH input-trigger header requests. */
export interface KbTriggerHeaderRequest {
  readonly query: string
  readonly quoted?: boolean
  readonly drilled: boolean
}

/** Minimal structural type matching DSH input-trigger pick callbacks. */
export interface KbTriggerPick {
  readonly candidate: KbTriggerCandidate
  readonly session: { readonly sessionId: SessionId }
  readonly position: 'leading' | 'inline'
  readonly via: 'menu' | 'space' | 'enter'
  readonly action: 'pick' | 'drill'
  readonly span: TokenSpan
}

/** Minimal structural type matching DSH `InputTriggerSource`. */
export interface KbInputTriggerSource {
  readonly trigger: '@'
  readonly name: string
  readonly order?: number
  readonly showGroupTitle?: boolean
  /**
   * Fetch `@` completion candidates for a session and live query.
   * @param session - stable client session projection.
   * @param req - live query, quoting, drill flag, and abort signal.
   * @returns ordered menu candidates for this source.
   */
  candidates(
    session: { readonly sessionId: SessionId },
    req: KbTriggerCandidateRequest,
  ): Promise<readonly KbTriggerCandidate[]>
  /**
   * Produce synchronous breadcrumb items when a KB directory drill is active.
   * @param session - stable client session projection.
   * @param req - live query and drill flag.
   * @returns breadcrumb trail, or `undefined` when no KB drill header applies.
   */
  header?(
    session: { readonly sessionId: SessionId },
    req: KbTriggerHeaderRequest,
  ): readonly KbTriggerCrumb[] | undefined
  /**
   * Handle selecting or drilling into a candidate or breadcrumb item.
   * @param pick - picked item, session context, action verb, and token span.
   * @returns reference insertion, drill text update, or `undefined`.
   */
  onPick(pick: KbTriggerPick): PickOutcome
  /**
   * Open an inserted Knowledge Base reference chip in the workspace panel.
   * @param session - session owning the composer.
   * @param reference - chip reference id and appearance.
   * @returns true when this source handled navigation.
   */
  openReference?(
    session: { readonly sessionId: SessionId },
    reference: Pick<ReferenceInsert, 'ref' | 'appearance'>,
  ): boolean
  readonly codec?: {
    /** @param ref - stored mention reference. @returns clipboard text. */
    clipboardText(ref: string): string
    /** @param ref - stored mention reference. @param signal - submit abort signal. @returns model-visible text. */
    serialize(ref: string, signal: AbortSignal): Promise<string>
  }
}

/** Input-trigger source returned by {@link createKbMentionSource} with a reset hook for reconnect/teardown. */
export interface KbMentionTriggerSource extends KbInputTriggerSource {
  /** Clear all cached per-session directory drill states. */
  reset(): void
}

/** Minimal structural type matching DSH `ctx.inputTriggers`. */
export interface InputTriggerServiceLike {
  /**
   * Register one input-trigger source with the host pipeline.
   * @param source - trigger source definition.
   * @returns disposer that unregisters the source.
   */
  registerSource(source: KbInputTriggerSource): () => void
}

/** Dependencies injected into {@link createKbMentionSource}. */
export interface KbMentionSourceDeps {
  /** Resolve attached or active-editor KB ids for one Session (empty when none are attached). */
  readonly getSessionKbIds: (sessionId: SessionId) => readonly KnowledgeBaseId[]
  /** List all registered KBs (cached and invalidated by caller on SSE / reconnect). */
  readonly listKnowledgeBases: (signal?: AbortSignal) => Promise<readonly KnowledgeBaseSummary[]>
  /** Load one KB's directory tree (cached and invalidated by caller on SSE / reconnect). */
  readonly getTree: (kbId: KnowledgeBaseId, signal?: AbortSignal) => Promise<readonly TreeNode[]>
  /** Navigate to a Knowledge Base file in the workspace panel. */
  readonly openFile: (kbId: KnowledgeBaseId, path: DocPath) => void
  /** Reveal and expand a Knowledge Base directory in the workspace panel. */
  readonly openFolder: (kbId: KnowledgeBaseId, path: DocPath) => void
  /** Bound locale translator for the oh-my-knowledge namespace. */
  readonly t: TranslateNS<typeof NS>
}

/** Canonical trigger source name registered under `@`. */
export const KB_MENTION_SOURCE_NAME = 'oh-my-knowledge'

/**
 * Distinct non-slash drill token grammar (`@kb:<segments joined by ›>›`).
 * Omitting `/` prevents DSH's sibling `ui-reference` source from rendering a duplicate Workspace
 * breadcrumb bar or matching KB drill paths against the Session's workspace filesystem.
 */
const KB_DRILL_PREFIX = 'kb:'
const KB_DRILL_SEP = '›'

const MAX_ROOT_CANDIDATES_SINGLE = 20
const MAX_ROOT_CANDIDATES_TOTAL = 24
const MIN_ROOT_CANDIDATES_PER_KB = 6
const MAX_SEARCH_CANDIDATES_TOTAL = 24
const MAX_DRILL_CANDIDATES = 40
const MAX_ACTIVE_DRILL_SESSIONS = 50

interface KbDrillScope {
  readonly kbId: KnowledgeBaseId
  readonly kbDisplayName: string
  readonly kbPrefix: string
  readonly useKbPrefix: boolean
}

type KbCandidatePayload =
  | {
    readonly kind: 'entry'
    readonly entryKind: KbMentionKind
    readonly scope: KbDrillScope
    readonly path: DocPath
    readonly label: string
    readonly quoted: boolean
  }
  | {
    readonly kind: 'drill-root'
    readonly quoted: boolean
  }
  | {
    readonly kind: 'drill-kb-root'
    readonly scope: KbDrillScope
    readonly quoted: boolean
  }
  | {
    readonly kind: 'drill-dir'
    readonly scope: KbDrillScope
    readonly path: DocPath
    readonly quoted: boolean
  }

interface FlatTreeEntry {
  readonly kind: KbMentionKind
  readonly name: string
  readonly path: DocPath
  readonly parent: string
}

function assertNever(value: never): never {
  throw new Error(`Unexpected KB mention payload: ${JSON.stringify(value)}`)
}

function parentDirOfPath(path: string): string {
  const slash = path.lastIndexOf('/')
  if (slash < 0) return ''
  return path.slice(0, slash)
}

function parentFolderHint(rootPath: string): string {
  const parts = rootPath.replaceAll('\\', '/').split('/').filter(Boolean)
  if (parts.length < 2) return ''
  return parts[parts.length - 2] ?? ''
}

function buildKbDisplayMap(kbs: readonly KnowledgeBaseSummary[]): Map<KnowledgeBaseId, string> {
  const nameCounts = new Map<string, number>()
  for (const kb of kbs) {
    nameCounts.set(kb.name, (nameCounts.get(kb.name) ?? 0) + 1)
  }
  const used = new Set<string>()
  const result = new Map<KnowledgeBaseId, string>()
  for (const kb of kbs) {
    let label = kb.name
    if ((nameCounts.get(kb.name) ?? 0) > 1) {
      const hint = parentFolderHint(kb.rootPath)
      const candidate = hint !== '' ? `${kb.name} (${hint})` : `${kb.name} (${kb.id})`
      if (used.has(candidate)) {
        label = `${kb.name} (${kb.id})`
      } else {
        label = candidate
      }
    }
    used.add(label)
    result.set(kb.id, label)
  }
  return result
}

function sanitizeDrillSegment(segment: string): string {
  return segment
    .replace(/[\u0000-\u001f\u007f-\u009f"]/gu, '')
    .replaceAll('/', '-')
    .replaceAll(KB_DRILL_SEP, '-')
}

function buildKbContext(
  kb: KnowledgeBaseSummary,
  displayNames: ReadonlyMap<KnowledgeBaseId, string>,
  useKbPrefix: boolean,
  t: TranslateNS<typeof NS>,
): { readonly scope: KbDrillScope; readonly section: string } {
  const kbDisplayName = displayNames.get(kb.id) ?? kb.name
  const sanitized = sanitizeDrillSegment(kbDisplayName)
  const kbPrefix = sanitized !== '' ? sanitized : kb.id
  return {
    scope: { kbId: kb.id, kbDisplayName, kbPrefix, useKbPrefix },
    section: t('kbMentionSection', { name: kbDisplayName }),
  }
}

function canDrillFolderPath(path: string): boolean {
  return !/[\u0000-\u001f\u007f-\u009f"›]/u.test(path)
}

function formatDrillToken(scope: KbDrillScope, dirPath: string, preserveQuote: boolean): string | undefined {
  const segments: string[] = []
  if (scope.useKbPrefix) segments.push(scope.kbPrefix)
  if (dirPath !== '') {
    for (const seg of dirPath.split('/').filter(Boolean)) {
      if (!canDrillFolderPath(seg)) return undefined
      segments.push(seg)
    }
  }
  const body = `${KB_DRILL_PREFIX}${segments.join(KB_DRILL_SEP)}${KB_DRILL_SEP}`
  if (/[\u0000-\u001f\u007f-\u009f"]/u.test(body)) return undefined
  const quoted = preserveQuote || /\s/u.test(body)
  return quoted ? `@"${body}` : `@${body}`
}

function parseDrilledQuery(
  query: string,
  scope: KbDrillScope,
): { readonly dirPath: string; readonly filterText: string } | undefined {
  if (!query.startsWith(KB_DRILL_PREFIX)) return undefined
  let rest = query.slice(KB_DRILL_PREFIX.length)
  if (scope.useKbPrefix) {
    const expected = `${scope.kbPrefix}${KB_DRILL_SEP}`
    if (!rest.startsWith(expected)) return undefined
    rest = rest.slice(expected.length)
  }
  const lastSep = rest.lastIndexOf(KB_DRILL_SEP)
  if (lastSep < 0) {
    if (scope.useKbPrefix) {
      return { dirPath: '', filterText: rest }
    }
    return undefined
  }
  const dirPath = rest
    .slice(0, lastSep)
    .split(KB_DRILL_SEP)
    .filter(Boolean)
    .join('/')
  const filterText = rest.slice(lastSep + 1)
  return { dirPath, filterText }
}

function sortTreeNodes(nodes: readonly TreeNode[]): TreeNode[] {
  return [...nodes].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

function makeFlatEntry(node: TreeNode, parent = parentDirOfPath(node.path)): FlatTreeEntry {
  return {
    kind: node.kind === 'folder' ? 'folder' : 'file',
    name: node.name,
    path: node.path,
    parent,
  }
}

function flattenTree(nodes: readonly TreeNode[], out: FlatTreeEntry[] = []): FlatTreeEntry[] {
  for (const node of sortTreeNodes(nodes)) {
    out.push(makeFlatEntry(node))
    if (node.kind === 'folder' && node.children.length > 0) {
      flattenTree(node.children, out)
    }
  }
  return out
}

function findFolderChildren(nodes: readonly TreeNode[], dirPath: string): readonly TreeNode[] | undefined {
  if (dirPath === '') return nodes
  const segments = dirPath.split('/').filter(Boolean)
  let current = nodes
  for (const segment of segments) {
    const folder = current.find(node => node.kind === 'folder' && node.name === segment)
    if (folder === undefined || folder.kind !== 'folder') return undefined
    current = folder.children
  }
  return current
}

function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase()
}

function scoreSingleTerm(
  nameNorm: string,
  pathNorm: string,
  scopedNorm: string,
  term: string,
): number {
  if (nameNorm === term) return 0
  if (nameNorm.startsWith(term)) return 1
  const nameIdx = nameNorm.indexOf(term)
  if (nameIdx > 0) {
    const prev = nameNorm[nameIdx - 1] ?? ''
    if (/[\s._\-/()[\]]/u.test(prev)) return 2
    return 3
  }
  if (pathNorm.startsWith(term)) return 4
  if (pathNorm.includes(term)) return 5
  if (scopedNorm.includes(term)) return 6
  return -1
}

function scoreEntryMatch(entry: FlatTreeEntry, kbDisplayName: string, query: string): number {
  const terms = normalizeSearchText(query).split(/\s+/u).filter(Boolean)
  if (terms.length === 0) return -1
  const nameNorm = normalizeSearchText(entry.name)
  const pathNorm = normalizeSearchText(entry.path)
  const scopedNorm = `${normalizeSearchText(kbDisplayName)}/${pathNorm}`

  let totalScore = 0
  for (const term of terms) {
    const termScore = scoreSingleTerm(nameNorm, pathNorm, scopedNorm, term)
    if (termScore < 0) return -1
    totalScore += termScore
  }
  return totalScore
}

function parsePayload(raw: string | undefined): KbCandidatePayload | undefined {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw) as KbCandidatePayload
  } catch (_malformedPayload) {
    return undefined
  }
}

function toTriggerCandidate(params: {
  readonly entry: FlatTreeEntry
  readonly scope: KbDrillScope
  readonly section: string
  readonly description?: string
  readonly quoted: boolean
}): KbTriggerCandidate {
  const isFolder = params.entry.kind === 'folder'
  const payload: KbCandidatePayload = {
    kind: 'entry',
    entryKind: params.entry.kind,
    scope: params.scope,
    path: params.entry.path,
    label: params.entry.name,
    quoted: params.quoted,
  }
  const drillable = isFolder && canDrillFolderPath(params.entry.path)
  return {
    name: isFolder ? `${params.entry.name}/` : params.entry.name,
    ...(params.description !== undefined && params.description !== '' ? { description: params.description } : {}),
    icon: isFolder ? 'folder' : 'file',
    section: params.section,
    value: JSON.stringify(payload),
    ...(drillable ? { drill: true } : {}),
  }
}

/**
 * Create the `@` input-trigger source for Knowledge Base files and directories.
 * Ranks above workspace files (`order: -10`), groups multi-KB results by KB name,
 * supports directory selection (Enter/Click) and in-place drill-down (Tab/chevron + crumbs)
 * isolated from sibling workspace folder drills, and stays silent in sessions without attached KBs.
 * @param deps - session binding resolver, cached KB/tree loaders, navigation callbacks, and locale translator.
 * @returns input-trigger source ready for `inputTriggers.registerSource`.
 */
export function createKbMentionSource(deps: KbMentionSourceDeps): KbMentionTriggerSource {
  const activeDrillBySession = new Map<SessionId, KbDrillScope>()

  const rememberDrill = (sessionId: SessionId, scope: KbDrillScope): void => {
    if (activeDrillBySession.has(sessionId)) {
      activeDrillBySession.delete(sessionId)
    } else if (activeDrillBySession.size >= MAX_ACTIVE_DRILL_SESSIONS) {
      const oldest = activeDrillBySession.keys().next().value
      if (oldest !== undefined) activeDrillBySession.delete(oldest)
    }
    activeDrillBySession.set(sessionId, scope)
  }

  const applyDrill = (
    sessionId: SessionId,
    scope: KbDrillScope,
    dirPath: string,
    quoted: boolean,
  ): PickOutcome => {
    const text = formatDrillToken(scope, dirPath, quoted)
    if (text === undefined) return undefined
    rememberDrill(sessionId, scope)
    return { text, continue: true }
  }

  return {
    trigger: '@',
    name: KB_MENTION_SOURCE_NAME,
    order: -10,
    showGroupTitle: false,

    reset() {
      activeDrillBySession.clear()
    },

    async candidates(session, { query, quoted = false, drilled, signal }) {
      const targetIds = deps.getSessionKbIds(session.sessionId)
      if (targetIds.length === 0) {
        activeDrillBySession.delete(session.sessionId)
        return []
      }

      if (!drilled) {
        activeDrillBySession.delete(session.sessionId)
      }

      // If another `@` source (e.g. Workspace files) owns the active drill, stay completely silent.
      const activeDrill = drilled ? activeDrillBySession.get(session.sessionId) : undefined
      if (drilled) {
        if (activeDrill === undefined) return []
        const parsedCheck = parseDrilledQuery(query, activeDrill)
        if (parsedCheck === undefined) {
          activeDrillBySession.delete(session.sessionId)
          return []
        }
      }

      const allKbs = await deps.listKnowledgeBases(signal)
      if (signal.aborted) return []

      const byId = new Map<KnowledgeBaseId, KnowledgeBaseSummary>()
      for (const kb of allKbs) byId.set(kb.id, kb)

      const attachedKbs: KnowledgeBaseSummary[] = []
      for (const id of targetIds) {
        const kb = byId.get(id)
        if (kb !== undefined && kb.available) attachedKbs.push(kb)
      }
      if (attachedKbs.length === 0) {
        activeDrillBySession.delete(session.sessionId)
        return []
      }

      const displayNames = buildKbDisplayMap(attachedKbs)
      const useKbPrefix = attachedKbs.length > 1

      // Drilled directory browsing inside a specific KB
      if (drilled && activeDrill !== undefined) {
        const drillKb = attachedKbs.find(kb => kb.id === activeDrill.kbId)
        const parsedDrill = drillKb !== undefined ? parseDrilledQuery(query, activeDrill) : undefined
        if (drillKb === undefined || parsedDrill === undefined) {
          activeDrillBySession.delete(session.sessionId)
          return []
        }
        const tree = await deps.getTree(drillKb.id, signal)
        if (signal.aborted) return []
        const children = findFolderChildren(tree, parsedDrill.dirPath)
        if (children === undefined) {
          activeDrillBySession.delete(session.sessionId)
          return []
        }

        const { scope, section } = buildKbContext(drillKb, displayNames, useKbPrefix, deps.t)
        const filterText = parsedDrill.filterText.trim()

        if (filterText === '') {
          return sortTreeNodes(children)
            .slice(0, MAX_DRILL_CANDIDATES)
            .map(node => toTriggerCandidate({
              entry: makeFlatEntry(node),
              scope,
              section,
              quoted,
            }))
        }

        const subtreeEntries = flattenTree(children)
        const ranked = subtreeEntries
          .map((entry) => {
            let relFromDir: string = entry.path
            if (parsedDrill.dirPath !== '' && entry.path.startsWith(`${parsedDrill.dirPath}/`)) {
              relFromDir = entry.path.slice(parsedDrill.dirPath.length + 1)
            }
            const relParent = parentDirOfPath(relFromDir)
            const score = scoreEntryMatch({ ...entry, path: relFromDir as DocPath }, scope.kbDisplayName, filterText)
            return { entry, relParent, score }
          })
          .filter(item => item.score >= 0)
          .sort((a, b) => a.score - b.score || a.entry.path.localeCompare(b.entry.path))
          .slice(0, MAX_DRILL_CANDIDATES)

        return ranked.map(item => toTriggerCandidate({
          entry: item.entry,
          scope,
          section,
          description: item.relParent,
          quoted,
        }))
      }

      // Fetch trees for all attached available KBs in parallel (one failing KB never blocks others).
      const treeResults = await Promise.all(
        attachedKbs.map(async (kb) => {
          try {
            const tree = await deps.getTree(kb.id, signal)
            return { kb, tree }
          } catch (_treeError) {
            return { kb, tree: [] as readonly TreeNode[] }
          }
        }),
      )
      if (signal.aborted) return []

      const trimmedQuery = query.trim()
      const candidates: KbTriggerCandidate[] = []

      if (trimmedQuery === '') {
        let perKbLimit = MAX_ROOT_CANDIDATES_SINGLE
        if (attachedKbs.length > 1) {
          perKbLimit = Math.max(MIN_ROOT_CANDIDATES_PER_KB, Math.floor(MAX_ROOT_CANDIDATES_TOTAL / attachedKbs.length))
        }
        for (const { kb, tree } of treeResults) {
          const { scope, section } = buildKbContext(kb, displayNames, useKbPrefix, deps.t)
          const topNodes = sortTreeNodes(tree).slice(0, perKbLimit)
          for (const node of topNodes) {
            candidates.push(toTriggerCandidate({
              entry: makeFlatEntry(node, ''),
              scope,
              section,
              quoted,
            }))
          }
        }
        return candidates
      }

      // Recursive cross-KB multi-term search grouped by KB in attachment order
      const matchedByKb = treeResults.map(({ kb, tree }) => {
        const { scope, section } = buildKbContext(kb, displayNames, useKbPrefix, deps.t)
        const matches = flattenTree(tree)
          .map(entry => ({ entry, score: scoreEntryMatch(entry, scope.kbDisplayName, trimmedQuery) }))
          .filter(item => item.score >= 0)
          .sort((a, b) =>
            a.score - b.score
            || a.entry.path.split('/').length - b.entry.path.split('/').length
            || a.entry.path.localeCompare(b.entry.path))
        return { scope, section, matches }
      })

      const allRanked: Array<{ kbIndex: number; matchIndex: number; score: number; path: string }> = []
      matchedByKb.forEach((group, kbIndex) => {
        group.matches.forEach((m, matchIndex) => {
          allRanked.push({ kbIndex, matchIndex, score: m.score, path: m.entry.path })
        })
      })
      allRanked.sort((a, b) => a.score - b.score || a.kbIndex - b.kbIndex || a.path.localeCompare(b.path))

      const selectedByKb = new Map<number, Set<number>>()
      for (const picked of allRanked.slice(0, MAX_SEARCH_CANDIDATES_TOTAL)) {
        let set = selectedByKb.get(picked.kbIndex)
        if (set === undefined) {
          set = new Set<number>()
          selectedByKb.set(picked.kbIndex, set)
        }
        set.add(picked.matchIndex)
      }

      matchedByKb.forEach((group, kbIndex) => {
        const allowed = selectedByKb.get(kbIndex)
        if (allowed === undefined || allowed.size === 0) return
        group.matches.forEach((m, matchIndex) => {
          if (!allowed.has(matchIndex)) return
          candidates.push(toTriggerCandidate({
            entry: m.entry,
            scope: group.scope,
            section: group.section,
            description: m.entry.parent,
            quoted,
          }))
        })
      })

      return candidates
    },

    header(session, req) {
      if (!req.drilled) {
        activeDrillBySession.delete(session.sessionId)
        return undefined
      }
      const scope = activeDrillBySession.get(session.sessionId)
      if (scope === undefined) return undefined
      const parsed = parseDrilledQuery(req.query, scope)
      if (parsed === undefined) {
        activeDrillBySession.delete(session.sessionId)
        return undefined
      }

      const quoted = req.quoted === true
      const segments = parsed.dirPath === '' ? [] : parsed.dirPath.split('/').filter(Boolean)
      const crumbs: KbTriggerCrumb[] = []

      if (scope.useKbPrefix) {
        crumbs.push({
          label: deps.t('kbMentionRoot'),
          value: JSON.stringify({ kind: 'drill-root', quoted } satisfies KbCandidatePayload),
        })
        crumbs.push({
          label: scope.kbDisplayName,
          value: JSON.stringify({
            kind: 'drill-kb-root',
            scope,
            quoted,
          } satisfies KbCandidatePayload),
          ...(segments.length === 0 ? { current: true } : {}),
        })
      } else {
        crumbs.push({
          label: scope.kbDisplayName,
          value: JSON.stringify({ kind: 'drill-root', quoted } satisfies KbCandidatePayload),
          ...(segments.length === 0 ? { current: true } : {}),
        })
      }

      for (const [index, segment] of segments.entries()) {
        const subPath = segments.slice(0, index + 1).join('/') as DocPath
        crumbs.push({
          label: segment,
          value: JSON.stringify({
            kind: 'drill-dir',
            scope,
            path: subPath,
            quoted,
          } satisfies KbCandidatePayload),
          ...(index === segments.length - 1 ? { current: true } : {}),
        })
      }

      return crumbs
    },

    onPick({ candidate, session, action }) {
      const payload = parsePayload(candidate.value)
      if (payload === undefined) return undefined

      switch (payload.kind) {
        case 'drill-root':
          activeDrillBySession.delete(session.sessionId)
          return { text: payload.quoted ? '@"' : '@', continue: true }
        case 'drill-kb-root':
          return applyDrill(session.sessionId, payload.scope, '', payload.quoted)
        case 'drill-dir':
          return applyDrill(session.sessionId, payload.scope, payload.path, payload.quoted)
        case 'entry': {
          if (payload.entryKind === 'folder' && action === 'drill') {
            return applyDrill(session.sessionId, payload.scope, payload.path, payload.quoted)
          }
          activeDrillBySession.delete(session.sessionId)
          const mention = formatKbMention({
            kbId: payload.scope.kbId,
            path: payload.path,
            kind: payload.entryKind,
            label: payload.label,
          })
          return {
            insert: {
              source: KB_MENTION_SOURCE_NAME,
              ref: mention,
              label: payload.entryKind === 'folder' ? `${payload.label}/` : payload.label,
              appearance: payload.entryKind === 'folder' ? 'folder' : 'file',
              clipboardText: mention,
            },
          }
        }
        default:
          return assertNever(payload)
      }
    },

    openReference(_session, { ref }) {
      const parsed = parseKbMention(ref)
      if (parsed === undefined) return false
      if (parsed.kind === 'folder') {
        deps.openFolder(parsed.kbId, parsed.path)
      } else {
        deps.openFile(parsed.kbId, parsed.path)
      }
      return true
    },

    codec: {
      clipboardText: ref => ref,
      serialize: ref => Promise.resolve(ref),
    },
  }
}
