# oh-my-knowledge

Portable local Markdown and reference-document knowledge base plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

## Features

- **Portable pure-file storage**: Create managed knowledge bases under `~/.dsh/knowledge/<slug>/` or mount any existing local directory (such as an Obsidian vault or project docs tree). Zero hidden plugin metadata, databases, or lock files are ever written inside your knowledge base folders—copy or sync any folder with Git, Syncthing, or iCloud at any time.
- **3-mode Markdown editor with images**:
  - **WYSIWYG** (default, powered by Milkdown v7)
  - **Mirror** (CodeMirror 6 source + synchronized live preview with bidirectional scroll sync)
  - **Read** (clean reading view + collapsible TOC outline)
  - Supports GFM tables/task lists, Shiki code highlighting, KaTeX math, lazy Mermaid diagrams, YAML Frontmatter cards, lightbox image preview, paste/drop/upload images into portable `<kb>/assets/` relative paths, internal link navigation, back/forward history, debounced auto-save, and CAS conflict protection.
- **Read-only reference document library**: Upload and browse `.pdf`, `.doc`, `.docx`, `.xls`, `.xlsx`, `.csv`, `.tsv`, `.ppt`, and `.pptx` files alongside Markdown notes.
  - Automatic text & structure extraction (PDF page-by-page with scanned-page detection, Word `.docx`, PowerPoint `.pptx`, Excel `.xlsx`, CSV/TSV with UTF-8/UTF-16/GB18030·GBK auto-detection, and legacy Office via optional DSH `officeKit`).
  - Built-in PDF viewer, Office visual preview with automatic extracted-text fallback, and paginated virtual `TableViewer` for Excel & CSV/TSV (sheet switcher, encoding badge, first-row-header toggle, raw view).
  - Reference files are strictly read-only for AI tools—they can be searched, cited, visually inspected (`kb_render_page`), and summarized into new Markdown notes, never overwritten.
- **Unified full-text search**: Incremental CJK-aware (`Intl.Segmenter('zh-CN')` + bigrams) & phrase search across Markdown notes and extracted reference documents with exact `line`, `page`, `sheet`, and `row` locators.
- **Main Chat multi-KB Q&A**: Attach one or more knowledge bases to any conversation from the composer toolbar, inspect mounted KBs via removable chips, and jump straight to cited lines/pages/sheets/rows via clickable `kb://` links.
- **KB-page AI note editing**: Collapsible right-hand AI editor sidebar backed by an isolated DSH `origin: 'side'` session (hidden from the main chat sidebar) with Markdown-only write tools (`kb_edit`, `kb_write`, `kb_create`, `kb_move`, `kb_delete`), live editor reload, inline `DiffBlock` tool cards, and one-click persistent revert.

## Installation in DeepSeek Harness

Build the plugin first:

```sh
pnpm install
pnpm run build
```

Then register it into your DSH `web` (or `desktop`) profile:

```sh
dsh plugin --profile web add link:/absolute/path/to/oh-my-knowledge
```

Start DSH Web:

```sh
dsh web
```

A **Knowledge base** entry appears in the left navigation rail, and a **Knowledge bases** picker appears in the Main Chat composer.

## Configuration

Optional settings can be customized in your DSH profile's `cordis.yml` under `oh-my-knowledge`:

| Option | Default | Description |
| --- | --- | --- |
| `defaultRoot` | `<DSH_HOME>/knowledge` | Base directory for newly created managed knowledge bases. |
| `defaultAssetsDir` | `assets` | Relative folder inside each KB for uploaded Markdown images. |
| `maxImageBytes` | `15728640` (15 MiB) | Maximum accepted Markdown image upload size in bytes. |
| `maxSourceFileBytes` | `52428800` (50 MiB) | Maximum accepted reference file upload size in bytes. |
| `maxIndexedTableRows` | `10000` | Maximum rows indexed per Excel sheet or CSV/TSV file. |
| `watchDebounceMs` | `300` | Debounce window (ms) for filesystem watcher updates. |

All persisted plugin state (registry, extracted text cache, KB editor session map, and undo log) lives exclusively outside your knowledge base directories under `$DSH_HOME/storage/oh-my-knowledge/` and `$DSH_HOME/cache/oh-my-knowledge/` (the full-text inverted index is rebuilt incrementally in memory from cached extractions and Markdown files).

## Development

```sh
pnpm run typecheck   # Typecheck Host and Client compiler faces
pnpm run build       # Emit types + Host ESM bundle + Client DSH bundle
pnpm run test        # Run source-plane unit, extractor, search, and agent tests
pnpm run test:bundle # Run built-artifact bundle verification (after pnpm run build)
pnpm run clean       # Remove build outputs
```

Architecture & design specification: [docs/design.md](docs/design.md).
