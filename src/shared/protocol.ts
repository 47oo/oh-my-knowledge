import { z } from 'zod'

/** Authenticated Connection RPC channel owned by oh-my-knowledge. */
export const KB_RPC_CHANNEL = '/oh-my-knowledge'

/** Authenticated Fetch routes owned by oh-my-knowledge. */
export const KB_FETCH_ROUTES = {
  rpc: '/api/oh-my-knowledge/rpc',
  asset: '/api/oh-my-knowledge/asset',
  uploadImage: '/api/oh-my-knowledge/upload',
  uploadSource: '/api/oh-my-knowledge/source-upload',
  source: '/api/oh-my-knowledge/source',
  sourcePdf: '/api/oh-my-knowledge/source-pdf',
  versionBlob: '/api/oh-my-knowledge/version-blob',
  events: '/api/oh-my-knowledge/events',
} as const

/** Main panel and sidebar navigation identifier. */
export const KB_PANEL_ID = 'knowledge-base'

/** Client locale namespace identifier. */
export const KB_LOCALE_NS = 'ohMyKnowledge'

/** RPC method names exposed on {@link KB_RPC_CHANNEL}. */
export const KB_RPC_METHODS = {
  ping: 'ping',
  kbList: 'kb.list',
  kbCreate: 'kb.create',
  kbMount: 'kb.mount',
  kbUpdate: 'kb.update',
  kbRemove: 'kb.remove',
  docTree: 'doc.tree',
  docRead: 'doc.read',
  docSave: 'doc.save',
  docCreate: 'doc.create',
  docMkdir: 'doc.mkdir',
  docMove: 'doc.move',
  docDelete: 'doc.delete',
  sourceExtracted: 'source.extracted',
  sourceTablePage: 'source.tablePage',
  searchQuery: 'search.query',
  searchReindex: 'search.reindex',
  bindingsSet: 'bindings.set',
  kbSessionGetOrCreate: 'kbSession.getOrCreate',
  kbSessionCreateNew: 'kbSession.createNew',
  kbSessionSetEditorContext: 'kbSession.setEditorContext',
  editsRevert: 'edits.revert',
  editsStatus: 'edits.status',
  versionsList: 'versions.list',
  versionsRead: 'versions.read',
  versionsCreate: 'versions.create',
  versionsRestore: 'versions.restore',
  settingsGet: 'settings.get',
  settingsUpdate: 'settings.update',
  settingsReset: 'settings.reset',
  pluginUpdateCheck: 'plugin.update.check',
  pluginUpdateStart: 'plugin.update.start',
  pluginUpdateStatus: 'plugin.update.status',
} as const

/** Structured error codes returned across Host RPC and Fetch boundaries. */
export type KbErrorCode =
  | 'kb/forbidden'
  | 'kb/unknown-method'
  | 'kb/bad-request'
  | 'kb/not-found'
  | 'kb/path-unavailable'
  | 'kb/path-outside-root'
  | 'kb/source-read-only'
  | 'doc/not-found'
  | 'doc/already-exists'
  | 'doc/invalid-extension'
  | 'doc/version-conflict'
  | 'asset/unsupported-type'
  | 'asset/too-large'
  | 'asset/not-found'
  | 'source/unsupported-type'
  | 'source/too-large'
  | 'source/extract-failed'
  | 'source/preview-unavailable'
  | 'source/render-unavailable'
  | 'edit/backup-failed'
  | 'edit/commit-failed'
  | 'edit/not-found'
  | 'edit/revert-conflict'
  | 'version/not-found'
  | 'version/too-large'

export const pingResponseSchema = z.object({
  plugin: z.literal('oh-my-knowledge'),
  version: z.string(),
  defaultRoot: z.string(),
  defaultAssetsDir: z.string(),
  maxImageBytes: z.number().int().positive(),
  maxSourceFileBytes: z.number().int().positive(),
  maxIndexedTableRows: z.number().int().positive(),
  readyAt: z.number().int().nonnegative(),
})

export type PingResponse = z.infer<typeof pingResponseSchema>

const tagsInputSchema = z.union([z.string().max(500), z.array(z.string().max(64)).max(40)])

export const kbCreateRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  tags: tagsInputSchema.optional(),
  assetsDir: z.string().trim().min(1).max(120).optional(),
  initReadme: z.boolean().optional(),
})

// Whitespace can distinguish two directories on the Host.
const rootPathSchema = z.string().refine(path => path.trim() !== '')

export const kbMountRequestSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  rootPath: rootPathSchema,
  description: z.string().trim().max(500).optional(),
  tags: tagsInputSchema.optional(),
  assetsDir: z.string().trim().min(1).max(120).optional(),
})

export const kbUpdateRequestSchema = z.object({
  kbId: z.string().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  tags: tagsInputSchema.optional(),
  rootPath: rootPathSchema.optional(),
  assetsDir: z.string().trim().min(1).max(120).optional(),
})

export const kbRemoveRequestSchema = z.object({
  kbId: z.string().min(1),
  deleteFiles: z.boolean().optional(),
})

export const docTreeRequestSchema = z.object({
  kbId: z.string().min(1),
})

export const docReadRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
})

export const docSaveRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
  content: z.string(),
  expectedVersion: z.string().optional(),
  saveOrigin: z.enum(['auto', 'manual']).optional(),
})

export const docCreateRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
  content: z.string().optional(),
})

export const docMkdirRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
})

export const docMoveRequestSchema = z.object({
  kbId: z.string().min(1),
  fromPath: z.string().min(1),
  toPath: z.string().min(1),
})

export const docDeleteRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
  recursive: z.boolean().optional(),
})

export const sourceExtractedRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
})

export const sourceTablePageRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
  sheet: z.string().optional(),
  rowOffset: z.number().int().nonnegative().optional(),
  pageSize: z.number().int().positive().max(1000).optional(),
})

export const knowledgeFileKindSchema = z.enum([
  'markdown',
  'pdf',
  'word',
  'excel',
  'csv',
  'ppt',
  'text',
  'image',
  'file',
])

export const searchQueryRequestSchema = z.object({
  query: z.string().max(400),
  kbIds: z.array(z.string().min(1)).optional(),
  fileKinds: z.array(knowledgeFileKindSchema).optional(),
  limit: z.number().int().positive().max(100).optional(),
})

export const searchReindexRequestSchema = z.object({
  kbId: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  force: z.boolean().optional(),
}).refine(
  req => req.path === undefined || req.kbId !== undefined,
  { message: 'kbId is required when path is specified', path: ['kbId'] },
)

export const bindingsSetRequestSchema = z.object({
  sessionId: z.string().min(1),
  kbIds: z.array(z.string().min(1)),
})

export const kbSessionRequestSchema = z.object({
  kbId: z.string().min(1),
  docPath: z.string().min(1).optional(),
})

export const kbSessionContextRequestSchema = z.object({
  sessionId: z.string().min(1),
  context: z.object({
    path: z.string().min(1),
    fileKind: knowledgeFileKindSchema,
    selection: z.object({
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive(),
      text: z.string().max(8000),
    }).nullable().optional(),
  }).nullable(),
})

export const editsRevertRequestSchema = z.object({
  editId: z.string().min(1),
  force: z.boolean().optional(),
})

export const editsStatusRequestSchema = z.object({
  editId: z.string().min(1),
})

export const fileVersionSourceSchema = z.enum([
  'auto-save',
  'manual-save',
  'snapshot',
  'ai-edit',
  'upload-overwrite',
  'pre-restore',
])

export type FileVersionSource = z.infer<typeof fileVersionSourceSchema>

export const fileVersionEncodingSchema = z.enum(['utf8', 'binary'])

export type FileVersionEncoding = z.infer<typeof fileVersionEncodingSchema>

export const fileVersionEntrySchema = z.object({
  versionId: z.string().min(1),
  hash: z.string().min(1),
  size: z.number().int().nonnegative(),
  encoding: fileVersionEncodingSchema,
  createdAt: z.number().int().nonnegative(),
  source: fileVersionSourceSchema,
  words: z.number().int().nonnegative().optional(),
  lines: z.number().int().nonnegative().optional(),
  label: z.string().max(120).optional(),
})

export type FileVersionEntry = z.infer<typeof fileVersionEntrySchema>

export const versionsListRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
})

export const versionsListResponseSchema = z.object({
  versions: z.array(fileVersionEntrySchema),
  maxVersions: z.number().int().positive(),
  versionsDir: z.string(),
})

export type FileVersionsListResult = z.infer<typeof versionsListResponseSchema>

export const versionsReadRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
  versionId: z.string().min(1),
})

export const versionsReadResponseSchema = z.object({
  entry: fileVersionEntrySchema,
  content: z.string().nullable(),
})

export type FileVersionReadResult = z.infer<typeof versionsReadResponseSchema>

export const versionsCreateRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
  label: z.string().trim().max(120).optional(),
})

export const versionsCreateResponseSchema = z.object({
  entry: fileVersionEntrySchema,
  created: z.boolean(),
})

export type FileVersionCreateResult = z.infer<typeof versionsCreateResponseSchema>

export const versionsRestoreRequestSchema = z.object({
  kbId: z.string().min(1),
  path: z.string().min(1),
  versionId: z.string().min(1),
  expectedVersion: z.string().optional(),
  force: z.boolean().optional(),
})

export const versionsRestoreResponseSchema = z.object({
  restoredPath: z.string(),
  version: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  backupEntry: fileVersionEntrySchema.nullable(),
})

export type FileVersionRestoreResult = z.infer<typeof versionsRestoreResponseSchema>

export const settingsUpdateRequestSchema = z.object({
  visibleExtensions: z.union([z.string().max(1000), z.array(z.string().max(64)).max(200)]).optional(),
  aiOrganizeExtensions: z.union([z.string().max(1000), z.array(z.string().max(64)).max(200)]).optional(),
  aiEditExtensions: z.union([z.string().max(1000), z.array(z.string().max(64)).max(200)]).optional(),
  versionsDir: z.string().max(1000).optional(),
  maxFileVersions: z.number().int().min(1).max(100).optional(),
})

export const settingsResponseSchema = z.object({
  visibleExtensions: z.array(z.string()),
  aiOrganizeExtensions: z.array(z.string()),
  aiEditExtensions: z.array(z.string()),
  versionsDir: z.string(),
  maxFileVersions: z.number().int().positive(),
  defaults: z.object({
    visibleExtensions: z.array(z.string()),
    aiOrganizeExtensions: z.array(z.string()),
    aiEditExtensions: z.array(z.string()),
    versionsDir: z.string(),
    maxFileVersions: z.number().int().positive(),
  }),
})

export type PluginSettingsSnapshot = z.infer<typeof settingsResponseSchema>

export const pluginUpdateSourceKindSchema = z.enum(['git', 'registry', 'local', 'unavailable'])
export type PluginUpdateSourceKind = z.infer<typeof pluginUpdateSourceKindSchema>

export const pluginUpdateCheckRequestSchema = z.object({
  force: z.boolean().optional(),
})

export const pluginUpdateCheckResponseSchema = z.object({
  packageName: z.string(),
  currentVersion: z.string(),
  currentCommit: z.string().nullable(),
  sourceKind: pluginUpdateSourceKindSchema,
  sourceLabel: z.string(),
  sourceSpec: z.string().nullable(),
  updateAvailable: z.boolean(),
  canUpdate: z.boolean(),
  latestVersion: z.string().nullable(),
  latestCommit: z.string().nullable(),
  targetSpec: z.string().nullable(),
  checkedAt: z.number().int().nonnegative(),
  fromCache: z.boolean(),
  error: z.string().nullable(),
})

export type PluginUpdateCheckResult = z.infer<typeof pluginUpdateCheckResponseSchema>

export const pluginUpdateStepSchema = z.enum([
  'idle',
  'checking',
  'removing',
  'installing',
  'restoring',
  'completed',
  'restart-required',
  'failed',
])

export type PluginUpdateStep = z.infer<typeof pluginUpdateStepSchema>

export const pluginUpdateStartRequestSchema = z.object({})

export const pluginUpdateStatusResponseSchema = z.object({
  running: z.boolean(),
  step: pluginUpdateStepSchema,
  sourceKind: pluginUpdateSourceKindSchema,
  fromVersion: z.string(),
  fromCommit: z.string().nullable(),
  toVersion: z.string().nullable(),
  toCommit: z.string().nullable(),
  logs: z.array(z.string()),
  restartRequired: z.boolean(),
  restoredPrevious: z.boolean(),
  error: z.string().nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
  finishedAt: z.number().int().nonnegative().nullable(),
})

export type PluginUpdateStatus = z.infer<typeof pluginUpdateStatusResponseSchema>
