# AGENTS.md

`oh-my-knowledge` is a standalone external Cordis plugin for DeepSeek Harness (DSH, `>=0.2.0-0 <1.0.0`). It ships a Node Host ESM bundle (`src/index.ts` → `lib/index.js`) and a Browser/Electron Client bundle (`src/client/index.ts` → `lib/client.js`) in one package. Local `devDependencies` link `@deepseek-ai/*` packages from the sibling `../deepseek-harness` checkout.

## Context pointers

- **System architecture, storage layout, and end-to-end flows:** read [docs/design.md](docs/design.md) before changing Host/Client transport, session projections, search indexing, or AI tool contracts.
- **User features, install modes, and configuration defaults:** keep [README.md](README.md) and [README_zh.md](README_zh.md) in sync whenever changing user-visible behavior, config fields, or recovery semantics.
- **DSH review, lifecycle, error-handling, UI, and test standards:** `.agents/skills/` symlinks the sibling DSH skill set. Load `cordis-styling-nitpicking` for Host/Client lifecycle or disposal edits, `dsh-error-handling` for failure/recovery paths, `dsh-client-ui-ux` before UI/CSS changes, `dsh-ci-test-reliability` for async/subprocess/filesystem tests, and `dsh-code-review` before handing off a change.

## Compiler faces and tracked bundles

Two TypeScript programs isolate Host and Browser code; keep them strictly separate:

- **Host face** (`tsconfig.host.json`, `NodeNext`): `src/index.ts`, `src/shared/**`, `src/host/**`, `src/extract/**`, `src/search/**`, `src/agent/**`. Import no `src/client/**`, DOM, or React modules.
- **Client face** (`tsconfig.client.json`, `Bundler`, `react-jsx`): `src/shared/**`, `src/extract/types.ts`, `src/search/seam.ts`, `src/client/**`. Import no `node:*` builtins, `src/host/**`, `src/agent/**`, or `src/index.ts`.
- **Shared pure modules** (`src/shared/**`): runtime-agnostic TypeScript (pure data, Zod schemas, path/Markdown/citation helpers) safe in both Node and browsers.

**Git-tracked runtime bundles:** `.gitignore` ignores `lib/*` except `!lib/index.js` and `!lib/client.js` so DSH Desktop and CLI can install straight from GitHub. Any change under `src/` requires rebuilding both bundles (`pnpm run build`) and verifying them (`pnpm run test:bundle`) before committing.

**Externalization contract (`tsdown.config.ts`):**

- `lib/index.js` keeps `@deepseek-ai/*`, Node builtins, and `package.json` runtime `dependencies` external. Every Host `@deepseek-ai/*` runtime import must remain declared in `peerDependencies` (`tests/client/bundle.spec.ts` enforces this).
- `lib/client.js` is wrapped in `window.__ModuleLoader__.load({ id: 'oh-my-knowledge', ... })` with LightningCSS-compiled stylesheets injected into `meta().stylesheets` and `__omkStyles`. Keep DSH browser platform modules external via `PLATFORM_EXTERNALS` and bundle feature-only dependencies (Milkdown, CodeMirror, Mermaid, Shiki).

## Commands and completion checks

```sh
pnpm run typecheck     # Typecheck Host and Client compiler faces (tsc --noEmit)
pnpm run test          # Vitest unit/host/extract/search/agent/client tests (node env)
pnpm run build         # Emit lib/types + bundle lib/index.js and lib/client.js (tsdown)
pnpm run test:bundle   # Smoke-test built ESM Host + built Client in DSH __ModuleLoader__
pnpm run test:picker   # Playwright E2E in isolated DSH Web (requires built ../deepseek-harness)
git diff --check       # Verify trailing newlines and clean diff hygiene
```

If `pnpm` is absent from a non-interactive shell `PATH`, invoke `./node_modules/.bin/tsc`, `./node_modules/.bin/vitest`, and `./node_modules/.bin/tsdown` directly.

Before finishing any code change:

1. Pass `typecheck` across both faces.
2. Pass focused and full `test` suites covering every touched module (Vitest runs in `environment: 'node'` with no `jsdom`; test client markup via `renderToStaticMarkup` and pure helpers, and use Playwright against isolated `dsh web` when verifying live browser layout or interactive effects).
3. Run `build` and `test:bundle` whenever `src/`, `package.json`, `cordis.patch.yml`, or `locale/*.json` changed.
4. Pass `git diff --check` with every modified file ending in a single trailing newline.

## Module map

```text
src/index.ts        Host Cordis plugin entrypoint (name, inject, Config, apply, ordered shutdown)
src/shared/         Cross-face branded types, Zod RPC protocol, path/Markdown/citation/mention/policy helpers
src/host/           Registry, pure-file store + CAS, assets/sources, undo log, file version store, watcher, SSE bus, RPC/Fetch routes, settings, self-updater
src/extract/        Reference extractors (PDF, DOCX, XLSX, CSV/TSV, PPTX) and optional DSH officeKit PDF preview bridge
src/search/         Incremental CJK-aware local search index and pluggable retriever seam
src/agent/          Session projection, Main Chat multi-KB Q&A tools/prompt, per-file AI editor sessions, scoped write tools
src/client/         Browser Cordis plugin entrypoint, RPC client, bilingual locales, nav store, Desktop adapters, chat/settings/workspace UI
locale/*.json       DSH plugin manifest metadata (en / zh)
cordis.patch.yml    DSH bundle patch inserting oh-my-knowledge into the Host profile
```

## Architecture and safety invariants

- **Portable pure-file knowledge bases:** Keep user KB directories free of hidden plugin metadata, lock files, caches, or databases. Persist plugin state strictly under `$DSH_HOME/storage/oh-my-knowledge/` and caches/undo blobs under `$DSH_HOME/cache/oh-my-knowledge/`. Cross-process write locks live in the OS temp dir (`.omk-lock-*`).
- **Strict path confinement:** Resolve every user, RPC, asset, and AI tool path through `normalizeRelativePath` and `resolveKbPath` (`realpath` verification) before touching disk; reject path traversal, symlink escapes, and AI writes/deletes inside `assetsDir`.
- **Customizable visible file types (`visibleExtensions`):** Defaults to `DEFAULT_VISIBLE_EXTENSIONS` (10 built-in Markdown & reference formats) and is live-configurable via `settings-store.ts` and `PluginConfigPanel.tsx`. Controls `listKnowledgeTree` (sidebar tree, `@` mentions, KB counts), `LocalKnowledgeIndex` (indexes visible `'text'` files up to 2 MiB while skipping NUL-byte binaries), `kb_read` (read-only plain text), and `listAgentKnowledgeTree` (`kb_list` takes the union `visibleExtensions ∪ aiOrganizeExtensions ∪ aiEditExtensions`). Always exclude dot-files, `node_modules`, `.git`, `.obsidian`, `.svn`, `.hg`, `assetsDir`, and symlink escapes even when `*` is configured. Keep AI write/move/delete permissions strictly independent under `aiEditExtensions` / `aiOrganizeExtensions`.
- **Cordis lifecycle and quiescent teardown:** Register every tool, event listener, HTTP/RPC route, UI slot, watcher, and timer inside `ctx.effect()` or `ctx.on()` with no module-level mutable singletons. Keep Host shutdown ordered (`src/index.ts`): set `disposed`, drain `updater.dispose()` → `kbSessions.disposeAll()` → tracked background tasks → `versions.dispose()`, then close `watcher` and `events`. Guard post-disposal mutations (`renamePath` / `deletePath` / `getOrCreate` / `createNew` / `captureSnapshot`) so no disk writes start after teardown.
- **Per-file version history (`src/host/version-store.ts`):** Store content-addressed snapshots outside KB folders (default `$DSH_HOME/storage/oh-my-knowledge/versions/`, live-configurable via `versionsDir` and `maxFileVersions` in `settings-store.ts`). Never nest the version-index lock with a document file lock; coalesce background auto-saves within `versionAutoCoalesceMs`, deduplicate identical SHA-256 hashes, back up current bytes as `'pre-restore'` before restoring, and contain post-commit version sync errors via `ctx.logger.warn`.
- **Model-visible state is logged:** Persist session KB bindings and active editor context through `KbSessionStateService` (`SessionProjection`), never out-of-band caches.
- **Per-file AI editor sessions (`src/agent/kb-session.ts`):**
  - Bind sessions per `(kbId, normalizedDocPath)` in `activeByKbFile` / `historyByKbFile` while preserving legacy KB-level `activeByKb` / `historyByKb` fallback when `docPath` is omitted.
  - Bound warm idle `AgentHandle`s with the LRU cap (`MAX_IDLE_EDITOR_HANDLES = 8`), skipping handles with `agent.status === 'running'`; evicted sessions resume transparently on demand.
  - Persist `kb-sessions.json` before releasing displaced handles and roll back in-memory maps on write failure.
  - Contain post-commit session-sync errors in `doc.move`, `doc.delete`, `edits.revert`, `kb_move`, and `kb_delete` (log via `ctx.logger.warn`) so a secondary `kb-sessions.json` failure never fails an already-committed disk mutation or skips `tree/changed` and search reindex.
- **DSH version compatibility (`>=0.2.0-0 <1.0.0`):**
  - Keep `/api/oh-my-knowledge/rpc` Fetch transport alongside `connection.rpc` fallback for DSH `<=0.2.2`.
  - Keep `origin: 'side'` downgrade fallback when creating editor sessions on DSH `<=0.2.2`.
  - Keep legacy `__omkStyles` style-tag fallback in `src/client/index.ts` alongside `meta().stylesheets`.
- **Errors and security:**
  - Throw typed `KbError` across Host/RPC paths and `KbToolError` inside AI tools; keep Promise-returning service methods rejecting asynchronously rather than throwing synchronously.
  - Scrub credential-like variables from spawned Git environments and redact HTTP(S) URL credentials from updater diagnostics and caches (`src/host/updater.ts`).
  - Keep any empty `catch` to a single-statement `try`, a descriptive `_error` binding, and an inline comment stating why discarding is safe.
  - Use explicit `if` statements instead of nested ternaries or complex ternary branches, avoid new `as unknown` casts, and use ESM relative `.ts` imports everywhere in `src/`.
- **Client UI, state, and localization:**
  - Keep all product UI copy in `src/client/locales.ts` (`en` in sentence case, `zh` idiomatic Chinese) and manifest titles/descriptions in `locale/en.json` and `locale/zh.json`.
  - Style with CSS Modules using DSH `--dsw-*` design tokens and `font-weight <= 500`. Keep the left sidebar footer (`PluginUpdateSidebarBar`) and `EditorPane` bottom status bar aligned at matching height (`38px`).
  - Keep `KnowledgeNavigationStore` `showAiPanel: false` by default so browsing files displays stats without eagerly spawning AI sessions.
  - Pass data and callbacks (never React nodes) through slots, render `<SessionProvider session={ref}>` without an artificial `key`, and show dismissible inline error notices when actions fail beside populated content.
- **Configurability and documentation:**
  - Expose deployment-varying limits and defaults through validated `Config` fields in `src/host/config.ts` and document them in `README.md` and `README_zh.md`.
  - Add concise JSDoc with `@param` and `@returns` on public service/API methods and exported utilities.
