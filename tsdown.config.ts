import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { dirname, relative, resolve, sep } from 'node:path'
import { transform } from 'lightningcss'
import { defineConfig, Rolldown, type TsdownPlugin } from 'tsdown'

const PACKAGE_ID = 'oh-my-knowledge'
const PACKAGE_DIR = import.meta.dirname

/** Platform modules provided directly by the DSH browser module loader. */
const PLATFORM_EXTERNALS = new Set<string>([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

function stripClientSuffix(specifier: string): string {
  return specifier.endsWith('/client') ? specifier.slice(0, -'/client'.length) : specifier
}

function isPlatformExternal(specifier: string): boolean {
  return PLATFORM_EXTERNALS.has(specifier) || PLATFORM_EXTERNALS.has(stripClientSuffix(specifier))
}

const HOST_RUNTIME_DEPS = new Set([
  'zod',
  'exceljs',
  'fflate',
  'iconv-lite',
  'js-yaml',
  'papaparse',
  'pdfjs-dist',
])

function isHostExternal(specifier: string): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return false
  if (isBuiltin(specifier)) return true
  if (specifier.startsWith('@deepseek-ai/')) return true
  const pkg = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0] ?? specifier
  return HOST_RUNTIME_DEPS.has(pkg)
}

const CSS_MODULE_PREFIX = '\0omk-css-module:'
const CSS_GLOBAL_PREFIX = '\0omk-css-global:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

function createDshCssPlugins(styleDeclMarker: string, styleMetaMarker: string): TsdownPlugin[] {
  const styles = new Map<string, { path: string; css: string }>()

  const resolveCss = (source: string, importer: string | undefined): string => {
    if (importer === undefined) return resolve(PACKAGE_DIR, source)
    return resolve(dirname(importer), source)
  }

  const relativeStylePath = (fileId: string): string =>
    relative(PACKAGE_DIR, fileId).split(sep).join('/')

  return [
    {
      name: 'omk-dsh-css-modules',
      resolveId(source, importer) {
        if (!source.endsWith('.module.css')) return null
        return CSS_MODULE_PREFIX + resolveCss(source, importer) + CSS_VIRTUAL_SUFFIX
      },
      async load(id) {
        if (!id.startsWith(CSS_MODULE_PREFIX)) return null
        const fileId = id.slice(CSS_MODULE_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
        this.addWatchFile(fileId)
        const source = await readFile(fileId)
        const compiled = transform({
          filename: fileId,
          code: source,
          cssModules: { pattern: '[hash]_[local]' },
          minify: true,
        })
        const classMap: Record<string, string> = {}
        const entries = Object.entries(compiled.exports ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        for (const [localName, exp] of entries) {
          classMap[localName] = exp.name
        }
        styles.set(id, { path: relativeStylePath(fileId), css: compiled.code.toString() })
        return { code: `export default ${JSON.stringify(classMap)};`, moduleSideEffects: 'no-treeshake' }
      },
    },
    {
      name: 'omk-dsh-css-global',
      resolveId(source, importer) {
        if (!source.endsWith('.css') || source.endsWith('.module.css')) return null
        return CSS_GLOBAL_PREFIX + resolveCss(source, importer) + CSS_VIRTUAL_SUFFIX
      },
      async load(id) {
        if (!id.startsWith(CSS_GLOBAL_PREFIX)) return null
        const fileId = id.slice(CSS_GLOBAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
        this.addWatchFile(fileId)
        const source = await readFile(fileId)
        const compiled = transform({
          filename: fileId,
          code: source,
          minify: true,
        })
        styles.set(id, { path: relativeStylePath(fileId), css: compiled.code.toString() })
        return { code: 'export {};', moduleSideEffects: 'no-treeshake' }
      },
    },
    {
      name: 'omk-dsh-style-factory',
      renderChunk(code, chunk) {
        const declIndex = code.indexOf(styleDeclMarker)
        const metaIndex = code.indexOf(styleMetaMarker)
        if (declIndex < 0 && metaIndex < 0) return null
        const resources = new Map<string, string>()
        for (const moduleId of Object.keys(chunk.modules)) {
          const entry = styles.get(moduleId)
          if (entry !== undefined) resources.set(entry.path, entry.css)
        }
        const styleExpr = [...resources.entries()]
          .map(([path, css]) => `${JSON.stringify(path)}: { text: () => ${JSON.stringify(css)} }`)
          .join(',')
        const output = new Rolldown.RolldownMagicString(code)
        if (declIndex >= 0) {
          output.overwrite(
            declIndex,
            declIndex + styleDeclMarker.length,
            resources.size === 0 ? '' : `var __omkStyles = {${styleExpr}};`,
          )
        }
        if (metaIndex >= 0) {
          output.overwrite(
            metaIndex,
            metaIndex + styleMetaMarker.length,
            resources.size === 0 ? '' : ', meta: () => ({ stylesheets: __omkStyles })',
          )
        }
        return output
      },
    },
  ]
}

function createCanonicalPlatformExternalsPlugin(): TsdownPlugin {
  return {
    name: 'omk-canonical-platform-externals',
    resolveId: {
      order: 'pre',
      handler(source) {
        const canonical = stripClientSuffix(source)
        if (canonical !== source && PLATFORM_EXTERNALS.has(canonical)) {
          return { id: canonical, external: true }
        }
        return null
      },
    },
  }
}

function createBrowserNodeShimPlugin(): TsdownPlugin {
  return {
    name: 'omk-browser-node-shims',
    resolveId(source) {
      if (source === 'node:process' || source === 'process') return '\0omk-shim:process'
      if (source === 'node:path' || source === 'path') return '\0omk-shim:path'
      if (source === 'node:url' || source === 'url') return '\0omk-shim:url'
      return null
    },
    load(id) {
      if (id === '\0omk-shim:process') {
        return 'export const env = {}; export const platform = "browser"; export function cwd() { return "/"; } export default { env, platform, cwd };'
      }
      if (id === '\0omk-shim:path') {
        return 'export const sep = "/"; export function basename(p) { return String(p).split("/").pop() || ""; } export function dirname(p) { const parts = String(p).split("/"); parts.pop(); return parts.join("/") || "."; } export function extname(p) { const b = basename(p); const i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : ""; } export function join(...a) { return a.filter(Boolean).join("/"); } export default { sep, basename, dirname, extname, join };'
      }
      if (id === '\0omk-shim:url') {
        return 'export function fileURLToPath(u) { return String(u).replace(/^file:\\/\\//, ""); } export default { fileURLToPath };'
      }
      return null
    },
  }
}

const styleDeclMarker = `/*__omkStylesDecl_${randomBytes(12).toString('hex')}__*/`
const styleMetaMarker = `/*__omkStylesMeta_${randomBytes(12).toString('hex')}__*/`

export default defineConfig([
  {
    name: `${PACKAGE_ID}/host`,
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: 'esm',
    platform: 'node',
    dts: false,
    sourcemap: true,
    clean: false,
    deps: {
      neverBundle: isHostExternal,
    },
    fixedExtension: false,
    outputOptions: {
      entryFileNames: 'index.js',
    },
  },
  {
    name: `${PACKAGE_ID}/client`,
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    dts: false,
    sourcemap: true,
    minify: { compress: false, mangle: false },
    clean: false,
    deps: {
      neverBundle: (specifier: string) => PLATFORM_EXTERNALS.has(specifier),
      alwaysBundle: (specifier: string) => !isPlatformExternal(specifier),
      onlyBundle: false,
    },
    inputOptions: {
      resolve: {
        conditionNames: [
          (process.env.NODE_ENV ?? 'production') === 'development' ? 'development' : 'production',
          'browser',
          'import',
          'module',
          'default',
        ],
      },
    },
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
    },
    plugins: [
      createCanonicalPlatformExternalsPlugin(),
      createBrowserNodeShimPlugin(),
      ...createDshCssPlugins(styleDeclMarker, styleMetaMarker),
    ],
    outputOptions: {
      codeSplitting: false,
      entryFileNames: 'client.js',
      banner: () => `(() => { ${styleDeclMarker} window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, factory: (require) => {`,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: `return module.exports; }${styleMetaMarker} }); })();`,
    },
  },
])
