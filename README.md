# oh-my-knowledge

English | [中文](README_zh.md)

Portable local Markdown and reference-document knowledge base plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

## Features

- **Full DSH Web & Desktop support (macOS, Windows, Linux)**: Runs on both DSH Web and the Electron-based DSH Desktop shell (`dsh-app://app/`), sharing the same `~/.dsh` knowledge bases and plugin state. On Desktop, it integrates the native OS folder picker for mounting directories, drag-a-folder-to-mount via Electron host paths, native **Save as** dialogs for reference documents, `blob:` bridging for PDF/Office previews and local images, automatic SSE recovery after Host reconnects, and platform-native macOS/Windows titlebar and fullscreen clearance.
- **Portable pure-file storage & multi-KB tree**: Create managed knowledge bases under `~/.dsh/knowledge/<folder>/` or mount any existing local directory (such as an Obsidian vault or project docs tree). Each knowledge base uses its folder name by default, supports custom tags for quick identification, and appears directly as a top-level collapsible folder in the sidebar—zero hidden plugin metadata, databases, or lock files are ever written inside your knowledge base folders.
- **3-mode Markdown editor with images**:
  - **WYSIWYG** (default, powered by Milkdown v7)
  - **Mirror** (CodeMirror 6 source + synchronized live preview with bidirectional scroll sync)
  - **Read** (clean reading view + collapsible TOC outline)
  - Supports GFM tables/task lists, Shiki code highlighting, KaTeX math, lazy Mermaid diagrams, YAML Frontmatter cards, a fixed bottom status bar with live word and line counts across all modes, lightbox image preview, paste/drop/upload images into portable `<kb>/assets/` relative paths, internal link navigation, back/forward history, debounced auto-save, and CAS conflict protection.
- **Read-only reference document library & customizable visible file types**: By default shows `.md`, `.pdf`, `.doc`, `.docx`, `.xls`, `.xlsx`, `.csv`, `.tsv`, `.ppt`, and `.pptx` files in the directory tree, `@` mention completions, and AI `kb_list`. Customize `visibleExtensions` live in **Plugins → oh-my-knowledge** (or `cordis.yml`) to add custom extensions (e.g. `.txt`, `.json`, `.yaml`, `.ts`, `.py`, `.png`, `.zip`, or `*`) or hide built-in ones while always excluding hidden dot-files, `node_modules`, and `assetsDir`.
  - Visible plain-text and source-code files open in a dedicated CodeMirror 6 editor (`TextEditorPane`) with auto-save, `Cmd/Ctrl+S`, live word/line counts, unified full-text search, read-only AI `kb_read`, and version history (while automatically guarding against misnamed binary files containing NUL bytes).
  - Visible images render with click-to-zoom lightbox preview; other binary files display a clean metadata and download card.
  - Automatic text & structure extraction (PDF page-by-page with scanned-page detection, Word `.docx`, PowerPoint `.pptx`, Excel `.xlsx`, CSV/TSV with UTF-8/UTF-16/GB18030·GBK auto-detection, and legacy Office via optional DSH `officeKit`).
  - Built-in PDF viewer, Office visual preview with automatic extracted-text fallback, and paginated virtual `TableViewer` for Excel & CSV/TSV (sheet switcher, encoding badge, first-row-header toggle, raw view).
  - Reference files cannot be text-edited directly—they can be searched, cited, visually inspected (`kb_render_page`), and summarized into new Markdown notes. AI write/move/delete permissions stay independently governed by `aiEditExtensions` and `aiOrganizeExtensions` (with confirmation and binary undo backup).
- **Unified full-text search**: Incremental CJK-aware (`Intl.Segmenter('zh-CN')` + bigrams) & phrase search across Markdown notes and extracted reference documents with exact `line`, `page`, `sheet`, and `row` locators.
- **Main Chat multi-KB Q&A**: Attach one or more knowledge bases to any conversation from the composer toolbar, inspect mounted KBs via removable chips, and jump straight to cited lines/pages/sheets/rows via clickable `kb://` links.
- **KB-page AI note editing with per-file conversations, full DSH parity & customizable extension permissions**: Collapsible right-hand AI editor sidebar (collapsed by default; opens on **AI editor**) with per-file persistent DSH `origin: 'side'` sessions (hidden from the main chat sidebar)—automatically resuming each file's last conversation or starting a new one, switching live as you navigate between files, and migrating bindings when files or folders are moved or renamed. Mounted with DSH's default Agent preset—so external plugins, skills (`/skill`), MCP tools, web search, and standard tools work just like a regular new conversation alongside `kb_*` write tools (`kb_edit`, `kb_write`, `kb_create`, `kb_move`, `kb_delete`), live editor reload, inline `DiffBlock` tool cards, and one-click persistent revert (including binary blob recovery for deleted files). You can also attach additional knowledge bases from the composer picker as read-only references while editing the active KB. Allowed file suffixes default to `.md` and can be customized live in **Plugins → oh-my-knowledge** without restarting.
- **Per-file version history & rollback (up to 5 versions by default)**: Pure-Node content-addressed snapshot store (`$DSH_HOME/storage/oh-my-knowledge/versions/`, customizable in `cordis.yml` or live in **Plugins → oh-my-knowledge**) supporting Markdown notes and overwritten reference files without writing hidden files into knowledge base folders. Coalesces rapid auto-saves within a 5-minute window while capturing explicit `Cmd/Ctrl+S`, manual snapshots, pre-AI edits, reference overwrites, and pre-restore backups immediately. Inspect inline `DiffBlock` changes or full text previews, download historical binary snapshots, and roll back safely in one click.
- **Built-in plugin update checker & one-click updater**: Auto-detects Git/GitHub, npm registry, or local path installs via DSH `pluginManager`, checks for new commits or releases (with a 1-hour persisted cooldown cache automatically invalidated whenever the installed version, commit, or source changes, plus manual force-check), verifies live Git connectivity under a strict 4-second deadline before uninstalling, creates a temporary pre-removal local offline backup under `$DSH_HOME/cache/oh-my-knowledge/` so failed unstable-network updates roll back even when GitHub is unreachable (while preserving the Git update origin), yields immediately if the plugin is reinstalled manually mid-update, and surfaces progress logs from both **Plugins → oh-my-knowledge** and the Knowledge Base sidebar footer.

## Installation in DeepSeek Harness

Build the plugin first:

```sh
pnpm install
pnpm run build
```

### Option 1: Install directly from GitHub in DSH Desktop

Prebuilt runtime bundles (`lib/index.js` and `lib/client.js`) are tracked in this repository, so you can install directly in DSH Desktop via **Plugins → Add plugin** using the repository URL (or via CLI):

```sh
dsh plugin --profile desktop add https://github.com/47oo/oh-my-knowledge.git
```

### Option 2: Local link for development (Web & Desktop)

Register the local plugin into your DSH `desktop` and/or `web` profile:

```sh
# DSH Desktop profile (~/.dsh/profiles/desktop)
dsh plugin --profile desktop add link:/absolute/path/to/oh-my-knowledge

# DSH Web profile (~/.dsh/profiles/web)
dsh plugin --profile web add link:/absolute/path/to/oh-my-knowledge
```

Then launch DSH Desktop (or `dsh web` for Web).

### Option 3: Self-contained tarball (`.tgz`) for DSH Desktop Plugins UI / distribution

Pack a self-contained tarball (includes built `lib/index.js`, `lib/client.js`, `cordis.patch.yml`, `icon.svg`, and `locale/*.json`, with no local workspace `devDependencies`):

```sh
pnpm run build && pnpm pack
```

Install the generated `oh-my-knowledge-<version>.tgz` either from DSH Desktop's **Plugins → Add plugin** panel or via CLI:

```sh
dsh plugin --profile desktop add /absolute/path/to/oh-my-knowledge-0.1.2.tgz
```

Once enabled, a **Knowledge base** entry appears in the left navigation rail, and a **Knowledge bases** picker appears in the Main Chat composer. Both DSH Web and DSH Desktop share the same `~/.dsh/knowledge/` and `~/.dsh/storage/oh-my-knowledge/` data directories.

In DSH Web, **Mount local folder → Browse...** selects a folder on the machine running DSH. The host opens either an in-page browser or its native chooser. You can also enter an absolute host path. The picker quotes names with leading or trailing whitespace to distinguish them. Enter the actual path without the display quotes. **Select this folder** fills in the path and **Confirm** mounts it.

## Configuration

Optional settings can be customized in your DSH profile's `cordis.yml` under `oh-my-knowledge`:

| Option | Default | Description |
| --- | --- | --- |
| `defaultRoot` | `<DSH_HOME>/knowledge` | Base directory for newly created managed knowledge bases. |
| `defaultAssetsDir` | `assets` | Relative folder inside each KB for uploaded Markdown images. |
| `maxImageBytes` | `15728640` (15 MiB) | Maximum accepted Markdown image upload size in bytes. |
| `maxSourceFileBytes` | `52428800` (50 MiB) | Maximum size of a reference upload or an AI deletion backup in bytes. |
| `maxIndexedTableRows` | `10000` | Maximum rows indexed per Excel sheet or CSV/TSV file. |
| `watchDebounceMs` | `300` | Debounce window (ms) for filesystem watcher updates. |
| `visibleExtensions` | `[".md", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".tsv", ".ppt", ".pptx"]` | File extensions (or `["*"]`) displayed in knowledge base trees, `@` mention completions, search indexing, and AI `kb_list` (united with AI policy suffixes). Always excludes dot-files, `node_modules`, and `assetsDir`. Overridable live from **Plugins → oh-my-knowledge**. |
| `aiOrganizeExtensions` | `[".md"]` | Default file suffixes (or `["*"]`) that AI `kb_move` and `kb_delete` tools may operate on. Overridable live from **Plugins → oh-my-knowledge**. |
| `aiEditExtensions` | `[".md"]` | Default UTF-8 text file suffixes (or `["*"]`, always excluding known binary formats) that AI `kb_create`, `kb_write`, and `kb_edit` tools may edit. Overridable live from **Plugins → oh-my-knowledge**. |
| `versionsDir` | `<DSH_HOME>/storage/oh-my-knowledge/versions` | Directory storing durable per-file version snapshots and deduplicated blobs. Overridable live from **Plugins → oh-my-knowledge**. |
| `maxFileVersions` | `5` | Maximum historical snapshots retained per file (`1`–`100`). Overridable live from **Plugins → oh-my-knowledge**. |
| `versionAutoCoalesceMs` | `300000` (5 min) | Coalescing window (ms) preventing 800ms auto-save bursts from exhausting a file's snapshot slots. |

### File safety and recovery

AI deletion requires one-time approval from DSH. If approval is unavailable, the file exceeds `maxSourceFileBytes`, or the path or version changes after the preview, the plugin refuses the deletion.

The plugin stores settings, session mappings and caches under `$DSH_HOME/storage/oh-my-knowledge/` and `$DSH_HOME/cache/oh-my-knowledge/`. It keeps up to 20 editor sessions per file (plus up to 20 fallback knowledge-base sessions), retains up to 8 idle editor agents warm in memory (resuming evicted sessions transparently on demand), and keeps the latest 200 AI undo records across knowledge bases.

Before an AI change, the plugin saves a recovery record in the cache under `undo-pending/`. Binary snapshots live in `undo-blobs/`. If the file changes but history cannot be saved, check the file before retrying. The error identifies the recovery record. Compare its `beforeContent` or referenced blob with the file before manually restoring it.

Web and Desktop instances sharing a system temporary directory coordinate writes through temporary `.omk-lock-*` directories there. Other editors do not participate. If a crash leaves a busy lock, stop both hosts and remove only the empty lock directory identified in the error details.

## Development

```sh
pnpm run typecheck   # Typecheck Host and Client compiler faces
pnpm run build       # Emit types + Host ESM bundle + Client DSH bundle
pnpm run test        # Run source-plane unit, extractor, search, and agent tests
pnpm run test:bundle # Run built-artifact bundle verification (after pnpm run build)
pnpm run test:picker # Exercise the built plugin in an isolated DSH Web profile
pnpm run clean       # Remove build outputs
```

The picker test uses the built CLI and Web app in `../deepseek-harness` and that workspace's Playwright Chromium installation.

Contributor & agent development guide: [AGENTS.md](AGENTS.md). Architecture & design specification: [docs/design.md](docs/design.md).
