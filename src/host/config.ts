import { homedir } from 'node:os'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import {
  DEFAULT_AI_EDIT_EXTENSIONS,
  DEFAULT_AI_ORGANIZE_EXTENSIONS,
  parseExtensionList,
} from '../shared/extension-policy.ts'

/** Raw user-configurable plugin options validated by Cordis at load time. */
export interface KnowledgePluginConfig {
  /** Base directory where managed knowledge bases are created. Defaults to `<dshHome>/knowledge` or `~/.dsh/knowledge`. */
  readonly defaultRoot?: string
  /** Relative subfolder inside each knowledge base where pasted/uploaded Markdown images are stored. */
  readonly defaultAssetsDir: string
  /** Maximum accepted Markdown image upload size in bytes. */
  readonly maxImageBytes: number
  /** Maximum size in bytes for a reference upload or an AI deletion backup. */
  readonly maxSourceFileBytes: number
  /** Maximum number of rows indexed per CSV/TSV or Excel sheet to protect memory. */
  readonly maxIndexedTableRows: number
  /** Debounce window in milliseconds for filesystem watch events. */
  readonly watchDebounceMs: number
  /** File extensions (or `*`) AI organize tools (`kb_move`, `kb_delete`) may operate on. Defaults to `['.md']`. */
  readonly aiOrganizeExtensions: string[]
  /** File extensions (or `*`) AI text-editing tools (`kb_create`, `kb_write`, `kb_edit`) may operate on. Defaults to `['.md']`. */
  readonly aiEditExtensions: string[]
}

/** Resolved runtime configuration with concrete filesystem paths. */
export interface ResolvedKnowledgeConfig {
  readonly defaultRoot: string
  readonly defaultAssetsDir: string
  readonly maxImageBytes: number
  readonly maxSourceFileBytes: number
  readonly maxIndexedTableRows: number
  readonly watchDebounceMs: number
  readonly aiOrganizeExtensions: readonly string[]
  readonly aiEditExtensions: readonly string[]
}

const DEFAULT_MAX_IMAGE_BYTES = 15 * 1024 * 1024
const DEFAULT_MAX_SOURCE_FILE_BYTES = 50 * 1024 * 1024
const DEFAULT_MAX_INDEXED_TABLE_ROWS = 10_000
const DEFAULT_WATCH_DEBOUNCE_MS = 300

/** Cordis schema validating plugin configuration at load time. */
export const Config: Schema<Partial<KnowledgePluginConfig>, KnowledgePluginConfig> = Schema.object({
  defaultRoot: Schema.string().description('Base directory for newly created managed knowledge bases.'),
  defaultAssetsDir: Schema.string()
    .default('assets')
    .description('Relative directory inside each knowledge base for uploaded Markdown images.'),
  maxImageBytes: Schema.natural()
    .min(1024)
    .default(DEFAULT_MAX_IMAGE_BYTES)
    .description('Maximum Markdown image upload size in bytes.'),
  maxSourceFileBytes: Schema.natural()
    .min(1024)
    .default(DEFAULT_MAX_SOURCE_FILE_BYTES)
    .description('Maximum size in bytes for a reference upload or an AI deletion backup.'),
  maxIndexedTableRows: Schema.natural()
    .min(100)
    .default(DEFAULT_MAX_INDEXED_TABLE_ROWS)
    .description('Maximum rows indexed per spreadsheet sheet or CSV/TSV file.'),
  watchDebounceMs: Schema.natural()
    .min(50)
    .default(DEFAULT_WATCH_DEBOUNCE_MS)
    .description('Debounce delay in milliseconds for directory watch updates.'),
  aiOrganizeExtensions: Schema.array(Schema.string())
    .default([...DEFAULT_AI_ORGANIZE_EXTENSIONS])
    .description('Allowed file extensions (or "*") for AI move and delete tools (kb_move, kb_delete).'),
  aiEditExtensions: Schema.array(Schema.string())
    .default([...DEFAULT_AI_EDIT_EXTENSIONS])
    .description('Allowed text file extensions (or "*") for AI text-editing tools (kb_create, kb_write, kb_edit).'),
})

/**
 * Validate and resolve relative asset directory name without permitting traversal.
 * @param raw - configured relative assets directory name.
 * @returns normalized single or nested relative POSIX-safe path.
 */
function resolveAssetsDir(raw: string): string {
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (trimmed === '' || trimmed === '.' || trimmed.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`oh-my-knowledge: invalid defaultAssetsDir "${raw}"`)
  }
  return trimmed
}

/**
 * Resolve plugin configuration into concrete runtime values.
 * @param input - validated configuration values supplied by Cordis.
 * @param env - environment mapping used to resolve default DSH home when `defaultRoot` is omitted.
 * @returns normalized runtime configuration.
 */
export function resolveKnowledgeConfig(
  input: Partial<KnowledgePluginConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedKnowledgeConfig {
  const dshHome = env.DSH_HOME && env.DSH_HOME.trim() !== ''
    ? resolve(env.DSH_HOME.trim())
    : join(homedir(), '.dsh')
  const rawRoot = input.defaultRoot?.trim()
  const defaultRoot = rawRoot && rawRoot !== ''
    ? (isAbsolute(rawRoot) ? normalize(rawRoot) : resolve(dshHome, rawRoot))
    : join(dshHome, 'knowledge')

  const defaultAssetsDir = resolveAssetsDir(input.defaultAssetsDir ?? 'assets')
  const maxImageBytes = input.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
  const maxSourceFileBytes = input.maxSourceFileBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES
  const maxIndexedTableRows = input.maxIndexedTableRows ?? DEFAULT_MAX_INDEXED_TABLE_ROWS
  const watchDebounceMs = input.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS

  if (!Number.isInteger(maxImageBytes) || maxImageBytes < 1024) {
    throw new Error(`oh-my-knowledge: invalid maxImageBytes "${String(maxImageBytes)}"`)
  }
  if (!Number.isInteger(maxSourceFileBytes) || maxSourceFileBytes < 1024) {
    throw new Error(`oh-my-knowledge: invalid maxSourceFileBytes "${String(maxSourceFileBytes)}"`)
  }
  if (!Number.isInteger(maxIndexedTableRows) || maxIndexedTableRows < 100) {
    throw new Error(`oh-my-knowledge: invalid maxIndexedTableRows "${String(maxIndexedTableRows)}"`)
  }
  if (!Number.isInteger(watchDebounceMs) || watchDebounceMs < 50) {
    throw new Error(`oh-my-knowledge: invalid watchDebounceMs "${String(watchDebounceMs)}"`)
  }

  const aiOrganizeExtensions = input.aiOrganizeExtensions !== undefined
    ? parseExtensionList(input.aiOrganizeExtensions)
    : [...DEFAULT_AI_ORGANIZE_EXTENSIONS]
  const aiEditExtensions = input.aiEditExtensions !== undefined
    ? parseExtensionList(input.aiEditExtensions, { rejectBinary: true })
    : [...DEFAULT_AI_EDIT_EXTENSIONS]

  return {
    defaultRoot,
    defaultAssetsDir,
    maxImageBytes,
    maxSourceFileBytes,
    maxIndexedTableRows,
    watchDebounceMs,
    aiOrganizeExtensions,
    aiEditExtensions,
  }
}
