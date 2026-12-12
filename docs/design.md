# oh-my-knowledge 技术架构与实施计划

> 面向 DeepSeek Harness（DSH）的独立外部知识库插件。以本地纯文件存储保证可移植性，支持 Markdown 笔记（所见即所得 / 镜像分屏 / 纯阅读三模式与图片本地化）及 PDF / Word / Excel / CSV·TSV / PPT 只读资料库文件，提供统一跨库全文搜索、主对话多知识库问答，以及知识库页面内 AI 对话直接编辑 Markdown 笔记的能力。

---

## 1. 目标与核心设计约束

### 1.1 已确认的产品决策

| 维度 | 决策 |
| --- | --- |
| **仓库与分发** | 独立外部 DSH 插件包（`oh-my-knowledge`），单包一体化结构，同时声明 `dsh.bundle`（`./cordis.patch.yml`）与 `dsh.client`（`./client`），内置中英文双语（跟随 DSH `ctx.locale`） |
| **磁盘存储与便携性** | 托管默认目录（默认 `~/.dsh/knowledge/<slug>/`，可配置）+ 挂载任意现有本地目录双支持；知识库目录内保持**纯文件、零隐藏数据库**，注册表、索引与解析文本缓存统一存于 DSH 插件存储/缓存 |
| **文件类型与目录组织** | 支持两类内容在知识库任意目录中按主题混排：1) **Markdown 笔记（`.md`）**：唯一可编辑格式；2) **只读资料文件（`.pdf`, `.doc`, `.docx`, `.xls`, `.xlsx`, `.csv`, `.tsv`, `.ppt`, `.pptx`）**：供查阅、检索与 AI 问答/整理笔记使用。文件树带格式图标区分两者，自动隐藏 `assets/` 图片目录及其他不支持的文件类型 |
| **Markdown 图片** | 粘贴/拖拽/上传图片自动保存至 `<kb>/assets/`（可配置）并写入标准相对路径，Host 提供受控图片路由（兼容挂载目录内任意相对路径图片） |
| **编辑器模式（`.md`）** | 三模式切换，**默认所见即所得（WYSIWYG）**：1) 所见即所得（ProseMirror / Milkdown）；2) 镜像分屏（左 CodeMirror 6 源码 + 右实时渲染预览，支持同步滚动）；3) 纯渲染阅读（含 TOC 大纲） |
| **Markdown 语法** | GFM（表格、任务列表、删除线）、Shiki 代码高亮、KaTeX 数学公式、Mermaid 图表、YAML Frontmatter、本地与外链图片（点击灯箱放大） |
| **资料文件预览与解析** | 仅只读预览（用户可上传、重命名、移动、下载、删除）：PDF 用 PDF.js 分页渲染；Word / PPT 优先复用 DSH `dsh-office-kit` 转 PDF 预览（不可用时降级展示结构化提取文本）；Excel 与 CSV/TSV 共用只读表格分页视图（CSV/TSV 自动识别 UTF-8 / BOM / UTF-16 / GBK·GB18030，支持切换首行表头与查看原始文本）；预览区顶部提供「下载原文件」「基于此资料生成/更新 Markdown 笔记」快捷操作。扫描型 PDF / 图表页标记低文本提示，并通过 `kb_render_page` 工具按需渲染页图给支持视觉的模型 |
| **全文搜索** | Host 侧本地增量全文索引（零外部依赖、CJK 中文分词友好、监听文件变更自动更新），统一覆盖 `.md` 笔记与已提取的 PDF/Word/Excel/CSV·TSV/PPT 文本（按页/工作表/行区间定位，大表格设索引行数上限保护）；支持当前知识库 / 跨全部知识库切换、高亮片段与点击直达；预留可插拔检索接口以便扩展语义/向量搜索 |
| **主对话多库问答** | Chat 输入框底部多选挂载 1~N 个知识库，上方展示可移除标签，作为 Session 持久状态保存；模型侧采用 **Agentic 只读工具驱动**（`kb_list` / `kb_search` / `kb_read` / `kb_render_page` + 挂载摘要上下文）并引导附带可点击来源引用（支持定位到 `.md` 行号、PDF/PPT 页码、Excel 工作表或 CSV 行号） |
| **知识库页面浏览** | 左侧导航全局页面三栏布局（文件树+搜索 / 单文档主区域 / 可折叠 AI 编辑面板）；顶部面包屑、大纲与模式切换；支持文档内相对 `.md` 链接跳转、主 Chat 引用直达及前进/后退历史 |
| **知识库页 AI 编辑** | 复用 DSH 原生 Session 引擎（流式、模型切换、历史记录），会话按知识库隔离不混入主侧边栏；仅允许修改/新建/移动/删除 `.md` 笔记，**对 PDF/Word/Excel/CSV·TSV/PPT 资料文件全程只读**；自动感知当前打开文档（含资料文件）与选中片段；编辑/新建 `.md` 即时写盘并热刷新，消息卡片提供 Diff 与「一键撤销」，删除 `.md` 需二次确认 |
| **手动保存与冲突** | `.md` 编辑采用防抖自动保存（~800ms）+ `Ctrl/Cmd+S` 即时保存 + 基于文件版本（mtime + size/hash）的外部修改冲突提示 |

### 1.2 遵循的 DSH 架构不变量

1. **所有注册均为可逆 Effect**：工具、事件、HTTP 路由、RPC 通道、UI Slot、文件监听器均通过 `ctx.effect()` / `ctx.on()` 注册，插件卸载或 HMR 重载时不残留资源。
2. **Model-visible ⟺ logged**：凡影响主 Chat 模型请求的多知识库挂载状态，均以持久插件记录（`appendPluginRecord`）写入 Session 日志，并通过 `ctx.sessionProjections` 投影到客户端与 Agent 请求构建阶段，保证刷新、恢复、Fork 行为一致。
3. **无硬编码可调参数**：默认知识库根目录、图片目录名、最大图片体积、最大资料文件体积、索引防抖间隔、单次检索上限等均作为校验后的 Cordis `Config` 字段暴露。
4. **安全边界清晰**：所有路径解析在 Host 侧强制做 `realpath` / 边界校验，严禁路径遍历逃逸出目标知识库根目录；AI 写工具严格仅允许操作 `.md` 文件，绝不改写或删除二进制资料文件。

---

## 2. 系统总体架构

### 2.1 架构总览

```mermaid
flowchart TB
  subgraph Browser["Browser / Electron Client (./client)"]
    SB["Sidebar Entry\nsidebar.panellist -> main: knowledge-base"]
    KBPage["KB Workspace Page\n3-Pane Layout"]
    Tree["Left Pane\nKB Switcher + .md & Sources Tree + Search"]
    Editor["Center Pane\n.md (WYSIWYG/Mirror/Read) | Sources (PDF/Office/Excel Preview)"]
    KBAIPane["Right Pane\nEmbedded DSH Session (conversation.content)"]
    ChatSlot["Main Chat Composer\nconversation.input.left + dock"]
    DiffCard["Tool Result Card\nDiff Preview + Revert Action"]
    KBPage --> Tree
    KBPage --> Editor
    KBPage --> KBAIPane
  end

  subgraph Transport["Authenticated Transport (dsh-client-connection)"]
    RPC["RPC Channel: /oh-my-knowledge\n(Unary JSON + Validation)"]
    Fetch["Fetch Routes: /api/oh-my-knowledge/*\n(Assets, Source Upload/Download/PDF, SSE)"]
    Proj["Session Projection Wire\nuseProjection('ohMyKnowledge')"]
  end

  subgraph Host["DSH Node Host (./index)"]
    Service["KnowledgeBaseService\nRegistry + FS + CAS + Asset/Source Manager + Watcher"]
    Extract["SourceExtractorService\nPDF / Word / Excel / PPT Text Cache + dsh-office-kit"]
    Search["SearchSeam (KnowledgeRetriever)\nLocalIncrementalIndex (.md + Extracted Sources)"]
    QABind["ChatBindingService\nSessionProjection + Read-only Tools + Context"]
    EditSess["KBEditorSessionService\nIsolated Side Sessions + Scoped .md RW Tools + Undo Log"]
    Storage["ctx.storageDomain\nKB Registry & KB Session Map"]
    Disk[("Local Disk\nPortable .md + PDF/Office + assets/")]
  end

  Tree --> RPC
  Editor --> RPC
  Editor --> Fetch
  ChatSlot --> RPC
  ChatSlot --> Proj
  KBAIPane --> RPC
  DiffCard --> RPC

  RPC --> Service
  RPC --> Extract
  RPC --> Search
  RPC --> QABind
  RPC --> EditSess
  Fetch --> Service
  Fetch --> Extract

  Service --> Storage
  Service --> Disk
  Extract --> Disk
  Search --> Disk
  Search --> Extract
  QABind --> Service
  QABind --> Extract
  QABind --> Search
  EditSess --> Service
  EditSess --> Extract
  EditSess --> Search
```

### 2.2 DSH 扩展点映射

| 功能点 | 使用的 DSH 服务 / 扩展点 | 备注 |
| --- | --- | --- |
| 插件包与加载 | `dsh.bundle.patch` (`./cordis.patch.yml`) + `dsh.client` (`./client`) | 单包安装/卸载，支持 HMR |
| 非会话持久化 | `ctx.storageDomain` | 保存知识库注册表、KB↔AI Session 映射 |
| 主 Chat 挂载持久状态 | `appendPluginRecord` + `ctx.sessionProjections.register` | 随 Session 日志持久化并实时投影至浏览器 |
| Host ↔ Client RPC | `ctx.connection.rpc.handle('/oh-my-knowledge', ...)` | 自动继承 Owner 鉴权，兼容 Web 与 Desktop Electron |
| 图片/资料读写与上传 / 实时通知 | `ctx.connection.fetch.register(...)`（`GET/HEAD` 资产与资料流、`POST` 上传、`GET` SSE 事件流） | 同时兼容 Web HTTP 与 Desktop IPC 桥 |
| Office 转换与页图渲染 | 可选注入 `@deepseek-ai/dsh-office-kit`（`convert()` / `renderImages()`） | 将 Word/PPT 转为 PDF 预览，或按需渲染扫描页/幻灯片 PNG 给视觉模型；未安装时优雅降级 |
| 目录选择（挂载本地目录） | 复用 DSH 现有目录选择器服务 / UI（`ui-directory-picker-*`） | 挂载已有文件夹无需手输路径 |
| 左侧导航入口与主页面 | `sidebar.panellist` + `main` keyed slot (`knowledge-base`) | 点击左侧栏直接切换知识库工作台 |
| 主 Chat 输入区多选挂载 | `conversation.input.left`（挂载按钮）+ `conversation.input.dock`（已挂载芯片条） | 仅在当前会话展示与修改 |
| 主 Chat 只读问答工具 | `ctx.tools.register`（按会话动态可用）+ `agent/pre-step` 或 `ctx.systemPrompt` 挂载摘要 | 仅对挂载了知识库的会话生效 |
| 知识库页内嵌 AI 面板 | `SessionProvider` + `renderFactorySlot('conversation.content', { variant: 'embedded', ... })` | 复用 DSH 完整流式对话与输入体验 |
| 知识库页会话隔离 | `ctx.agents.create({ meta: { origin: 'side', agentPreset: 'minimal' } })` + `agent.ctx.tools.register` | `origin: 'side'` 自动排除在主侧边栏之外；工具仅注册在对应 `agent.ctx` |
| AI 编辑 Diff 卡片 | `ui-tool` keyed 工具卡片注册（按 `kb_edit` / `kb_write` / `kb_create` / `kb_delete`） | 渲染行级 Diff（复用 `DiffBlock`）与「一键撤销」按钮 |
| UI 原子与主题 | `@deepseek-ai/dsh-client-ui-primitives/client`（`Button`, `Menu`, `Modal`, `DiffBlock`, `ImageLightbox`, `MarkdownText`, `Toast` 等）+ `--dsw-*` tokens | 原生明暗主题无缝一致 |

### 2.3 包目录结构与 Manifest 形态

```text
oh-my-knowledge/
├── package.json                 # 声明 dsh.bundle + dsh.client + exports (., ./client, ./cordis.patch.yml)
├── cordis.patch.yml             # 将 oh-my-knowledge 插入 Host 插件树
├── icon.svg                     # 插件图标
├── tsconfig.json                # Solution tsconfig
├── tsconfig.host.json           # Node Host 编译面
├── tsconfig.client.json         # Browser Client 编译面
├── tsdown.config.ts             # 构建 lib/index.js 与 lib/client.js (+ chunks)
├── locale/
│   ├── en.json                  # 插件元信息（Plugins 页面展示）
│   └── zh.json
├── docs/
│   └── design.md                # 本文档
├── src/
│   ├── index.ts                 # Host 插件入口（Config、inject、apply）
│   ├── shared/
│   │   ├── types.ts             # 领域类型、Branded IDs（KnowledgeBaseId, DocPath 等）
│   │   ├── protocol.ts          # Zod schema：RPC 请求/响应、错误码、SSE 事件、Projection 视图
│   │   └── path.ts              # 平台无关相对路径规范化、.md 校验、图片后缀白名单
│   ├── host/
│   │   ├── config.ts            # Cordis Config schema 与默认值解析
│   │   ├── registry.ts          # 知识库注册表（基于 ctx.storageDomain）
│   │   ├── fs-store.ts          # 统一文件树（.md + 资料文件）、读写、CAS 冲突校验、目录与重命名/删除
│   │   ├── assets.ts            # Markdown 图片保存（<kb>/assets/）、校验、Fetch 路由（含 ETag/CSP）
│   │   ├── sources.ts           # PDF/Word/Excel/PPT 上传落盘、受控下载、Office-to-PDF 预览与页图渲染
│   │   ├── watcher.ts           # 目录文件监听（防抖、忽略自身写入回环、广播 SSE）
│   │   ├── undo-log.ts          # AI 修改 .md 前快照存储与一键撤销执行器
│   │   ├── rpc.ts               # /oh-my-knowledge RPC 分发与参数校验
│   │   └── events-stream.ts     # /api/oh-my-knowledge/events SSE 实时推送
│   ├── extract/
│   │   ├── types.ts             # ExtractedDocument（按 page / sheet / rows 切分 + lowTextPages 标记）
│   │   ├── cache.ts             # 提取结果私有磁盘缓存（按 sha256 + mtimeMs 失效，不侵入知识库目录）
│   │   ├── pdf.ts               # PDF 逐页文本提取（pdfjs-dist / unpdf）与低文本扫描页检测
│   │   ├── docx.ts              # Word (.docx / .doc via office-kit) 段落/标题/表格提取
│   │   ├── excel.ts             # Excel (.xlsx / .xls) 工作表与单元格结构化文本提取
│   │   ├── csv.ts               # CSV / TSV（UTF-8/BOM/UTF-16/GBK 自动识别 + PapaParse RFC 4180 分页提取）
│   │   └── pptx.ts              # PPT (.pptx / .ppt via office-kit) 逐页幻灯片与备注文本提取
│   ├── search/
│   │   ├── seam.ts              # KnowledgeRetriever 抽象接口（Capability Seam）
│   │   ├── tokenizer.ts         # Intl.Segmenter 中文分词 + 英文词干/大小写归一化 + 子串回退
│   │   ├── markdown-parser.ts   # 提取标题层级、Frontmatter、纯文本段落与行号映射
│   │   └── local-index.ts       # 本地增量倒排索引（统一索引 .md 与资料提取缓存）
│   ├── agent/
│   │   ├── projection.ts        # SessionProjection（主 Chat 挂载 KB 列表 + KB 编辑上下文）
│   │   ├── qa-binding.ts        # 主 Chat 挂载读写、动态系统摘要注入、只读工具集
│   │   ├── kb-session.ts        # 知识库页隔离 AI Session 生命周期与上下文注入（当前文档/资料/选区）
│   │   └── tools.ts             # 只读 kb_list/kb_search/kb_read/kb_render_page + 仅限 .md 的读写工具
│   └── client/
│       ├── index.ts             # Client 插件入口（slots、locale、sidebar、main、composer、tool cards）
│       ├── locales.ts           # 客户端运行时中英文字典
│       ├── api.ts               # 类型安全的 RPC Client + 图片/资料上传 + SSE 订阅
│       ├── store.ts             # 知识库列表、当前选中库/文件、导航历史、脏状态管理
│       ├── navigation.ts        # 跨视图跳转（Chat 引用 -> 定位 .md 行号或 PDF/PPT 页码、Excel Sheet）
│       ├── workspace/
│       │   ├── KnowledgePage.tsx        # 三栏主容器（可拖拽宽度）
│       │   ├── SidebarTree.tsx          # 知识库切换/创建/挂载 + 混排文件树 + 上传资料/新建文档
│       │   ├── SearchPanel.tsx          # 单库 / 全库搜索面板（支持按文件类型过滤）与高亮跳转
│       │   ├── EditorPane.tsx           # .md 顶部面包屑、模式切换、保存状态、冲突条、TOC
│       │   ├── WysiwygEditor.tsx        # Milkdown (ProseMirror + Remark) 编辑器封装
│       │   ├── MirrorEditor.tsx         # CodeMirror 6 + 实时预览分屏 + 双向同步滚动
│       │   ├── ReadView.tsx             # .md 沉浸阅读视图 + 图片灯箱 + 内链跳转
│       │   ├── MarkdownPreview.tsx      # 统一预览渲染器（GFM/Shiki/KaTeX/Mermaid/Frontmatter/本地图）
│       │   ├── SourcePreviewPane.tsx    # 资料文件只读预览容器（下载 / 转为 Markdown 笔记 / 低文本提示）
│       │   ├── PdfViewer.tsx            # 懒加载 PDF.js 分页渲染与缩放/页码定位
│       │   ├── TableViewer.tsx          # Excel 工作表与 CSV/TSV 共用只读分页表格视图（含列头吸顶/原始文本切换）
│       │   ├── ExtractedTextViewer.tsx  # Office 转换不可用时的结构化提取文本降级视图
│       │   └── KbAiSidebar.tsx          # 右侧可折叠 AI 编辑面板（嵌入 conversation.content）
│       └── chat/
│           ├── ComposerKbPicker.tsx     # 主 Chat 输入框左下角知识库多选按钮
│           ├── ComposerKbChips.tsx      # 主 Chat 输入框上方已挂载知识库标签条
│           ├── KbToolCard.tsx           # AI 编辑工具结果卡片（DiffBlock + 一键撤销）
│           └── KbCitationLink.tsx       # 回答中知识库文档/资料链接点击拦截与跳转
└── tests/
    ├── host/                    # 路径安全、CAS、注册表、图片与资料路由、撤回日志单测
    ├── extract/                 # PDF/Word/Excel/CSV·TSV/PPT 文本提取、编码检测、低文本检测与缓存失效单测
    ├── search/                  # 中文分词、.md 与资料混合索引、增量更新、跨库检索单测
    ├── agent/                   # SessionProjection、只读/读写工具隔离、资料文件防写保护单测
    └── client/                  # 核心 Store、编辑器模式切换、资料预览降级与冲突状态单测
```

---

## 3. 数据模型与便携文件存储

### 3.1 知识库注册表（存于 `ctx.storageDomain`，零侵入磁盘目录）

每个知识库在 `ctx.storageDomain` 的 `oh-my-knowledge` 命名空间下持久化为一条记录：

```ts
export interface KnowledgeBaseRecord {
  readonly id: KnowledgeBaseId          // nanoid / uuid branded string
  readonly name: string                 // 展示名称
  readonly description: string          // 可选描述（同时作为 AI 问答时的知识库简介）
  readonly rootPath: string             // 规范化绝对路径（realpath 解析后）
  readonly kind: 'managed' | 'mounted'  // 托管（创建在默认根下）或挂载（用户现有目录）
  readonly assetsDir: string            // 相对 rootPath 的图片保存目录，默认 'assets'
  readonly createdAt: number
  readonly updatedAt: number
}
```

**管理规则**：
- **新建托管库**：在 `config.defaultRoot`（默认 `<dshHome>/knowledge/`）下以安全 slug 创建子目录，初始化一篇可选欢迎文档（`README.md`）。
- **挂载本地目录**：通过 DSH 目录选择器选取任意本地目录，校验其存在且可读，立即注册并触发首次后台索引；**不会向该目录写入任何 `.kb` 隐藏文件或数据库**。
- **解绑 / 删除**：
  - `mounted` 类型移除时，仅删除注册表记录与插件私有索引缓存，**绝不删除用户原始文件夹**。
  - `managed` 类型删除时，默认仅解除注册，提供显式复选框「同时删除磁盘文件」并要求二次确认。
- **失效目录容错**：若已挂载目录在磁盘上被外部移动或删除，列表中保留该条目并标记 `unavailable`，提示用户重新定位路径或移除，不阻塞其他知识库加载。

### 3.2 统一目录树（Markdown + 资料文件）与路径安全

- **文件可见性与分类**：
  - 同一知识库目录树内同时展示两类受支持文件（可自由按主题放进任意子目录）：
    1. **Markdown 笔记**（`kind: 'markdown'`）：`.md`（大小写不敏感），唯一可编辑格式；
    2. **只读资料文件**（`kind: 'source'`）：`.pdf`、`.doc`、`.docx`、`.xls`、`.xlsx`、`.csv`、`.tsv`、`.ppt`、`.pptx`（大小写不敏感），在文件树中使用各自格式图标（复用 `FileTypeIcon`）与只读标识展示。
  - 跳过隐藏目录（`.` 开头，如 `.git`、`.obsidian`）、`node_modules`、当前库配置的 `assetsDir` 图片目录以及其他未列入白名单的文件后缀。
  - 空子目录允许展示，方便用户先建分类文件夹再新建文档或上传资料。
- **路径安全校验（Host 强约束）**：
  1. 拒绝绝对路径、空字节、Windows/POSIX 越界片段（`..` 解析后脱离 `rootPath`）。
  2. 对目标路径及其父目录执行 `fs.realpath`，确认符号链接解析后的真实路径仍严格位于 `kb.rootPath` 之内（防止 symlink 逃逸）。
  3. **用户文件管理**：允许对 `.md` 和资料文件执行重命名、移动、删除（删除需确认），以及上传资料文件到任意合法子目录。
  4. **AI 写操作硬约束**：AI 工具仅允许创建、编辑、移动或删除 `.md` 文件；任何试图通过 AI 写工具修改或删除 PDF / Word / Excel / CSV·TSV / PPT 的请求在 Host 侧直接拒绝（`kb/source-read-only`）。

### 3.3 文档版本与并发冲突控制（CAS）

每次读取文档返回：

```ts
export interface MarkdownDocument {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath                // 相对 kb.rootPath 的 POSIX 路径，如 'guides/intro.md'
  readonly content: string
  readonly version: DocVersion          // `${mtimeMs}:${size}:${sha256Prefix}`
  readonly mtimeMs: number
  readonly size: number
}
```

- 前端保存时必须携带 `expectedVersion`；Host 写入前重新校验磁盘当前版本。
- 若版本一致，采用「临时文件 + `rename`」原子写回，返回新 `version`。
- 若磁盘已被外部编辑器或 AI 修改，返回 `kb/version-conflict`（附带最新磁盘内容与 `version`）：
  - 当编辑器处于**干净（无未保存修改）**状态且收到 SSE 文件变更事件时，静默热刷新内容并尽量保持滚动位置；
  - 当编辑器存在**未保存本地修改**时，顶部弹出非阻塞冲突条，提供「重新加载磁盘版本 / 覆盖磁盘 / 对比差异」三个选项。

### 3.4 图片存储与安全访问

1. **写入路径（粘贴 / 拖拽 / 工具栏上传）**：
   - 浏览器通过 `POST /api/oh-my-knowledge/upload?kbId=...&docPath=...`（`multipart/form-data` 或原始二进制 + `Content-Type`）上传图片。
   - Host 校验 MIME 类型与文件魔数（白名单：`png`, `jpeg`, `gif`, `webp`, `avif`, `svg`）及体积上限（`config.maxImageBytes`，默认 15 MiB）。
   - 保存至 `<kb.rootPath>/<kb.assetsDir>/<YYYYMMDD>-<shortHash>-<sanitizedName>.<ext>`（若同内容哈希已存在可直接复用去重）。
   - Host 计算相对于 `docPath` 所在目录的 POSIX 相对路径（如 `assets/20261201-a1b2c3-diagram.png` 或 `../assets/...`），返回标准 Markdown 片段与可访问 URL。
2. **读取路径（渲染本地图片）**：
   - `GET / HEAD /api/oh-my-knowledge/asset?kbId=<id>&docPath=<relMdPath>&src=<relativeSrc>`
   - Host 基于 `docPath` 所在目录解析 `src`（兼容挂载已有仓库中散落在任意子目录的图片，如 `./images/a.png`），做 `realpath` 边界校验确认仍在 `kb.rootPath` 内，且扩展名属于图片白名单。
   - 响应附带安全头：`Content-Security-Policy: sandbox`、`X-Content-Type-Options: nosniff`、`ETag` 与条件请求 `304`，SVG 仅通过 `<img>` 加载，绝不内联注入页面 DOM。
3. **孤儿图片策略**：删除 Markdown 中的图片引用时**不自动删磁盘图片**（避免撤销/多文档复用丢失素材），后续可在知识库设置中提供显式「扫描并清理未引用图片」工具。

### 3.5 PDF / Word / Excel / CSV·TSV / PPT 资料文件存储、提取缓存与预览流

1. **上传与纯文件落盘**：
   - 用户可在文件树工具栏点击「上传资料」或直接将 `.pdf` / `.doc` / `.docx` / `.xls` / `.xlsx` / `.csv` / `.tsv` / `.ppt` / `.pptx` 拖拽到知识库任意目标目录。
   - 浏览器通过 `POST /api/oh-my-knowledge/source-upload?kbId=...&dirPath=...` 上传；Host 校验扩展名、文件格式（PDF `%PDF-`、ZIP/OOXML `PK`、OLE2 `D0 CF 11 E0`；CSV/TSV 校验无非法二进制 NUL 字节且可按受支持编码解码）及大小上限（`config.maxSourceFileBytes`，默认 50 MiB）。
   - 直接按规范化文件名原子写入目标目录（重名时自动追加序号或按用户选择覆盖），**不修改原文件、不在知识库目录内写入任何伴生元数据文件**，保证整体目录完全便携。
2. **结构化文本提取与私有缓存**：
   - 提取结果缓存于插件私有缓存目录 `<dshHome>/cache/oh-my-knowledge/extracted/<sha256>.json`，键为文件内容 `sha256`（文件内容变化自动失效，不依赖路径）：
     ```ts
     export interface ExtractedSection {
       readonly locator:
         | { readonly kind: 'page'; readonly page: number }                             // PDF / Word / PPT 页码 (1-based)
         | { readonly kind: 'sheet'; readonly sheet: string; readonly rowCount: number } // Excel 工作表
         | { readonly kind: 'rows'; readonly rowStart: number; readonly rowEnd: number; readonly totalRows: number } // CSV / TSV 行块
       readonly title?: string
       readonly text: string
       readonly lowText?: boolean // 疑似扫描页或纯图片幻灯片（如字符数 < 阈值）
     }
     ```
   - **各格式提取引擎**：
     - **PDF**：使用 Node 端 `pdfjs-dist` 逐页提取文本层，统计单页字符数标记 `lowTextPages`（供界面提示与 AI 判断是否调用 `kb_render_page`）。
     - **Word（`.docx` / `.doc`）**：`.docx` 直接解析 OOXML 段落、标题与表格；老格式 `.doc` 优先通过 DSH `dsh-office-kit` 转换为 PDF/文本后提取（不可用时明确标记不可解析并提示转换或下载）。
     - **Excel（`.xlsx` / `.xls`）**：按工作表逐 Sheet 提取表头与单元格行文本（支持 Markdown 表格形式输出供 AI 与预览使用，受单表最大单元格上限保护）。
     - **CSV / TSV（`.csv` / `.tsv`）**：自动检测并解码常见文本编码（UTF-8 / UTF-8 BOM / UTF-16 LE·BE BOM / GBK·GB18030），采用 RFC 4180 解析库（PapaParse）正确处理引号内换行、逗号/制表符转义与不等长列；记录检测到的编码、列头摘要与总行数，并按行块分片入索引（超过 `config.maxIndexedTableRows` 上限时保留前 N 行与列头并标记截断，避免超大 CSV 撑爆内存）。
     - **PPT（`.pptx` / `.ppt`）**：`.pptx` 解析每张幻灯片文本框、表格与演讲者备注，标记纯图/少字页为 `lowText`；老格式 `.ppt` 优先经 `dsh-office-kit` 转 PDF 后逐页提取。
3. **预览与页图渲染链路**：
   - **PDF 原文件流**：`GET /api/oh-my-knowledge/source?kbId=...&path=...` 直接以流式字节返回原 PDF（含 `ETag` 与 `Range` / 条件请求支持），前端懒加载 PDF.js 渲染。
   - **Word / PPT 转 PDF 预览**：`GET /api/oh-my-knowledge/source-pdf?kbId=...&path=...` 优先调用 `ctx.get('officeKit')?.convert(...)` 返回转换后的 PDF 字节（利用 `office-kit` 内置队列与内容哈希缓存）；若当前环境无 `office-kit` 或转换失败，前端平滑降级展示结构化提取文本视图，并保留下载原文件按钮。
   - **Excel 与 CSV / TSV 共用表格预览**：通过 RPC `source.tablePage`（按 `sheet?` + `rowOffset` + `pageSize` 分页读取）渲染统一 `TableViewer`（Excel 展示工作表切换标签；CSV / TSV 展示检测编码、支持切换「首行作为表头」与「表格 / 原始文本」视图）。
   - **扫描页/图表页按需视觉渲染**：调用 `office-kit` 的 `renderImages()`（支持 PDF via `pdftoppm` 及 Office 文档）将指定页码渲染为受尺寸/字节上限约束的 PNG，供 AI 工具 `kb_render_page` 返回给支持视觉的模型。

---

## 4. 全文检索引擎设计

### 4.1 Capability Seam 抽象（为语义搜索留接口）

```ts
export interface SearchQuery {
  readonly query: string
  readonly kbIds?: readonly KnowledgeBaseId[] // 省略则搜全部知识库
  readonly fileKinds?: readonly ('markdown' | 'pdf' | 'word' | 'excel' | 'csv' | 'ppt')[] // 可选按类型筛选（csv 包含 .csv/.tsv）
  readonly limit?: number
  readonly includeSnippets?: boolean
}

export interface SearchHit {
  readonly kbId: KnowledgeBaseId
  readonly kbName: string
  readonly path: DocPath
  readonly fileKind: 'markdown' | 'pdf' | 'word' | 'excel' | 'csv' | 'ppt'
  readonly title: string
  readonly matchedHeading?: string
  readonly line?: number                      // .md 命中行号（1-based）
  readonly page?: number                      // PDF / Word / PPT 命中页码（1-based）
  readonly sheet?: string                     // Excel 命中工作表名
  readonly row?: number                       // CSV / TSV 或 Excel 命中行号（1-based）
  readonly score: number
  readonly snippets: readonly SearchSnippet[] // 带高亮起止偏移的上下文片段
}

export interface KnowledgeRetriever {
  readonly id: string
  search(query: SearchQuery, signal?: AbortSignal): Promise<readonly SearchHit[]>
  indexMarkdown(kbId: KnowledgeBaseId, path: DocPath, content: string, mtimeMs: number): Promise<void>
  indexExtractedSource(kbId: KnowledgeBaseId, path: DocPath, fileKind: 'pdf' | 'word' | 'excel' | 'csv' | 'ppt', sections: readonly ExtractedSection[], mtimeMs: number): Promise<void>
  removeDocument(kbId: KnowledgeBaseId, path: DocPath): Promise<void>
  removeKnowledgeBase(kbId: KnowledgeBaseId): Promise<void>
}
```

### 4.2 本地增量索引实现（零原生依赖 + 中文友好 + 统一覆盖笔记与资料）

- **索引持久化位置**：存入 DSH 插件私有缓存目录（如 `<dshHome>/cache/oh-my-knowledge/index.json` 或按库分片 JSON），与知识库文件夹彻底分离。
- **统一索引结构**：
  - `.md` 文档按正文行与标题切分建立索引，命中精确返回 `line` 与 `matchedHeading`；
  - PDF / Word / Excel / CSV·TSV / PPT 由 `SourceExtractorService` 在后台异步队列提取文本（带并发上限、体积上限与大表格最大索引行数上限，不阻塞启动），逐页/逐工作表/逐行块入库，命中精确返回 `page`、`sheet` 或 `row`；
  - 若某资料文件存在扫描页（`lowText`），仍索引文件名与已提取的文字页，并在元数据中记录低文本页码列表。
- **分词与匹配策略**：
  1. **多字段加权**：`filename`（权重 4.0）> `headings / sheetName`（权重 3.0）> `frontmatter.tags/title`（权重 2.5）> `body`（权重 1.0）。
  2. **中文与英文混合分词**：使用 Node 24 内置 `Intl.Segmenter('zh-CN', { granularity: 'word' })` 切分中文词组，同时对 CJK 连续段生成 bigram（二元组）索引；英文做小写归一化与标点切分。
  3. **精确短语与子串回退**：支持 `"exact phrase"` 精确短语匹配；对极短查询（1~2 字符）或代码标识符（如 `ctx.slots`）在候选集上做子串校验并精确计算行号/页码与高亮偏移。
- **增量同步**：
  - 启动时对比各知识库受支持文件（`.md` + 资料文件）的 `mtimeMs + size`，仅重算变更/新增文件，移除已删文件。
  - 运行期由 `watcher.ts` 监听文件变动（防抖 300ms）触发增量更新；通过 Host 自身接口发生的写操作或资料上传直接触发索引更新。

---

## 5. Markdown 编辑器与渲染架构

### 5.1 三模式协同与统一数据源

编辑器核心维护一份规范化的内存状态 `{ content, version, dirty, mode, cursorLine, selection }`，三种模式共享同一份文档源码与图片解析器：

1. **所见即所得模式（WYSIWYG，默认）**
   - 引擎：**Milkdown**（基于 ProseMirror + Remark/Unified），具备原生 Markdown AST 序列化能力，避免普通富文本编辑器保存时破坏原有 Markdown 格式。
   - 能力：块级/行内快捷语法（`#`、`>`、`- [ ]`、代码围栏）、浮动选区格式栏、表格行列可视化编辑、行内与块级公式（KaTeX）、Mermaid 图表预览块（点击可切换编辑源码）、图片拖拽/粘贴上传、图片点击打开 DSH `ImageLightbox`、相对 `.md` 链接按 `Cmd/Ctrl+Click`（或阅读模式单击）在知识库内跳转。
   - **往返保真约束**：仅当用户在编辑器内实际修改文档（`docChanged`）后才触发序列化与 `dirty = true`，打开纯浏览绝不改写原文件。

2. **镜像分屏模式（Mirror / Split）**
   - 左侧：**CodeMirror 6**（`@codemirror/lang-markdown`、代码围栏高亮、行号、搜索替换、快捷键、粘贴/拖拽图片自动上传并在光标处插入 `![alt](assets/...)`）。
   - 右侧：**`MarkdownPreview`** 实时渲染面板（防抖 120ms 增量更新，支持源码行号锚点 `data-source-line`）。
   - **双向同步滚动**：基于 `data-source-line` 锚点插值映射，左侧滚动时平滑对齐右侧对应段落，右侧滚动时反向对齐左侧（带防循环锁），并支持拖拽调整左右分栏比例。

3. **纯渲染阅读模式（Read）**
   - 居中舒适版宽渲染 `MarkdownPreview`，隐藏编辑工具栏，右侧（或悬浮抽屉）展开可点击跳转的**文档目录大纲（TOC）**，当前滚动所在章节高亮。

### 5.2 统一 Markdown 渲染流水线（`MarkdownPreview`）

- 尽可能复用 `@deepseek-ai/dsh-client-ui-primitives/client` 的样式令牌与渲染能力（GFM + Shiki 代码高亮 + KaTeX 数学公式），并通过自定义 delegate / remark-rehype 扩展补充：
  - **YAML Frontmatter**：文档首部 `--- ... ---` 渲染为可折叠的元信息卡片（属性键值/标签），不污染正文排版。
  - **Mermaid 围栏块**：懒加载 `mermaid` 独立 chunk，仅在文档包含 ` ```mermaid ` 时按需拉取，跟随 DSH 明暗主题渲染 SVG，语法错误时优雅降级显示错误提示与源码。
  - **本地图片重写**：将相对图片路径重写为 `/api/oh-my-knowledge/asset?kbId=...&docPath=...&src=...&v=<mtime>`，保留外链 HTTP(S) 图片，点击弹出 `ImageLightbox`。
  - **内部 `.md` 链接**：识别指向当前知识库内相对 `.md` 文件（及 `#heading` 锚点）的链接，拦截默认跳转并在知识库页面中直接打开目标文档与定位标题。

### 5.3 单文档浏览、资料只读预览与导航历史

- **Markdown 文档（`.md`）**：顶部工具栏包含 `← / →` 浏览历史 · `知识库 / 文件夹 / 文档.md` 面包屑 · 保存状态指示 · 三模式分段切换器（所见即所得 / 镜像 / 阅读）· 大纲开关 · AI 助手开关。
- **只读资料文件（PDF / Word / Excel / CSV·TSV / PPT）**：点击文件树中的资料文件时，中间区自动切换为 `SourcePreviewPane`：
  - 顶部栏展示面包屑、只读格式徽章、文件大小/页数（或工作表数/总行数与检测编码）、**「下载原文件」**、**「查看提取文本 / 切回视觉预览」**（适用于 PDF/Word/PPT）或 **「表格 / 原始文本」**（适用于 CSV/TSV）、以及 **「让 AI 整理为 Markdown 笔记」**（自动打开右侧 AI 面板并填入基于当前资料整理笔记的快捷上下文）。
  - **PDF**：懒加载 PDF.js 分页渲染，支持缩放预设与从搜索结果/Chat 引用精确跳转到 `#page=N`。
  - **Word / PPT**：优先请求 `/api/oh-my-knowledge/source-pdf` 由 `dsh-office-kit` 转 PDF 复用 PDF.js 渲染；若无 `office-kit` 或转换失败，自动降级为 `ExtractedTextViewer` 并给出清晰说明。
  - **Excel 与 CSV / TSV**：共用 `TableViewer`（列头吸顶、分页渲染）：Excel 展示工作表切换标签（支持 `#sheet=<name>`）；CSV / TSV 自动识别编码并支持一键切换「首行是否为表头」与「原始文本」视图（支持 `#row=<N>` 定位）。
  - **低文本提示条**：当 PDF/PPT 检测到扫描页（`lowTextPages` 非空）时，顶部提示「部分页面文本较少（可能为扫描件或图表），AI 问答时可按需使用视觉读图」。
- 内存维护按窗口生命周期的统一浏览栈（`{ kbId, path, line?, page?, sheet?, row? }[]`），支持 `.md` 与资料文件混合切换、内链跳转及从主 Chat 引用跳转后的原路返回。

---

## 6. 主对话框多知识库问答设计

### 6.1 会话级绑定与持久化（`SessionProjection`）

遵循 DSH **Model-visible ⟺ logged** 原则，主 Chat 对话框挂载的知识库列表不存于浏览器 `localStorage`，而是作为 Session 持久插件记录写入会话日志：

```ts
// 写入会话日志（ignorable: true，老版本或卸载插件后读取会话不崩溃）
appendPluginRecord(session, 'plugin:oh-my-knowledge/bindings', {
  kbIds: ['kb_01', 'kb_02'],
})
```

- 注册 `ProjectionDefinition<'ohMyKnowledge', KbSessionState>` 到 `ctx.sessionProjections`：
  - `wire.view` 向浏览器投影 `{ kbIds: readonly KnowledgeBaseId[] }`。
  - 浏览器通过 `useProjection('ohMyKnowledge')` 订阅当前会话的知识库挂载列表。
  - 若用户在空白新会话（尚未创建 Session）就点击挂载知识库，前端先暂存在草稿/待建状态，待会话首条消息或工作区绑定创建 Session 后一并写入；已存在的 Session 直接调用 RPC `bindings/set` 写入日志。

### 6.2 主 Chat 输入区 UI 扩展

1. **`conversation.input.left`（挂载触发按钮）**：
   - 渲染带知识库图标的紧凑按钮（含已挂载数量角标，如 `知识库 (2)`）。
   - 点击打开 `Menu` / 弹出面板：展示所有可用知识库列表（支持搜索过滤、多选勾选框、显示每个库的文档数与简介），底部提供「管理知识库 →」快捷跳转到知识库页面。
2. **`conversation.input.dock`（已挂载标签栏）**：
   - 当当前会话挂载了 $\ge 1$ 个知识库时，在输入框上方渲染一行紧凑的 `Tag` / `Pill` 芯片列表（如 `[📚 产品文档 ×] [📚 架构笔记 ×]`）；点击芯片可快速查看该库简介或跳转，点击 `×` 立即解绑。

### 6.3 模型侧 Agentic 检索机制

当会话的 `ohMyKnowledge` 投影包含至少 1 个有效知识库时：

1. **只读工具集（按会话条件可见）**：
   - `kb_list(kbId?, dirPath?)`：列出已挂载知识库清单，或指定知识库下某目录的 `.md` 笔记、资料文件（含格式与页数/工作表元信息）及子目录。
   - `kb_search(query, kbIds?, fileKinds?, limit?)`：在当前会话挂载的知识库范围内执行统一全文检索（同时搜 `.md` 与已提取的 PDF/Word/Excel/CSV·TSV/PPT 文本），返回命中路径、格式、行号/页码/工作表名与上下文片段（若传入未挂载的 `kbId`，Host 直接拒绝）。
   - `kb_read(kbId, path, startLine?, endLine?, heading?, pageStart?, pageEnd?, sheet?, rowStart?, rowEnd?)`：读取已挂载知识库中的 `.md` 文件（按行/章节）或 PDF / Word / Excel / CSV·TSV / PPT 提取文本（按页码范围、工作表名或表格行区间，附带列头摘要）；若目标页被标记为低文本扫描页，结果会显式提示模型可调用 `kb_render_page`。
   - `kb_render_page(kbId, path, pages)`：按需将指定 PDF / Word / PPT 页码渲染为受尺寸限制的 PNG 图片返回给模型（底层复用 `dsh-office-kit` / `pdftoppm`，限制单次最多页数与像素/字节上限）；用于阅读扫描版 PDF、架构图或图表密集的 PPT。
2. **模型上下文引导**：
   - 在会话首步或挂载列表变化时，注入精简的运行时上下文摘要：列出已挂载知识库的 `id`、`name`、`description`、笔记/资料数量及顶层目录名，并指导模型：
     - 回答涉及知识库的问题时主动调用 `kb_search` / `kb_list` / `kb_read`（遇到扫描页或图表页可调用 `kb_render_page`）；
     - 在回答中以约定链接格式引用来源：`.md` 使用 `[标题](kb://<kbId>/<encodedPath>#L<line>)`，PDF/Word/PPT 使用 `[标题 p.N](kb://<kbId>/<encodedPath>#page=<N>)`，Excel 使用 `[标题/Sheet](kb://<kbId>/<encodedPath>#sheet=<name>)`，CSV/TSV 使用 `[标题 第N行](kb://<kbId>/<encodedPath>#row=<N>)`。
3. **可点击来源引用**：
   - 客户端注册自定义 Markdown 链接处理（拦截 `kb://` 协议链接）：渲染为带对应文件格式图标的来源徽章，点击后自动调用 `ctx.layout.selectPanel('knowledge-base')` 并导航打开目标知识库、文档与精确行号/页码/工作表。

---

## 7. 知识库独立页面与 AI 对话编辑

### 7.1 三栏工作台布局

通过 `sidebar.panellist` 注册导航项（id: `knowledge-base`），并在 `main` keyed slot 注册 `KnowledgePage`：

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ [←][→]  产品文档 / architecture / overview.md  [已保存]   [所见即所得|镜像|阅读] [大纲] [AI] │
├──────────────────┬───────────────────────────────────────┬───────────────────┤
│ [知识库切换 v][+] │                                       │ AI 文档助手  [新会话] │
│ [搜索全部/当前库] │      .md 编辑器 / 资料只读预览区       │                   │
│ ───────────────  │  (WYSIWYG/Mirror/Read | PDF/Office)   │ [当前: overview.md]│
│ ▾ architecture/  │                                       │                   │
│   • overview.md  │   # 系统总览                           │ 对话流式消息...    │
│   • spec.pdf 📄  │   ...                                 │ ┌─ kb_edit ─────┐ │
│ ▾ finance/       │   ![架构图](assets/arch.png)           │ │ +3 -1  [撤销] │ │
│   • q3.xlsx  📊  │                                       │ └───────────────┘ │
│                  │                                       │ ┌───────────────┐ │
│ [+笔记][+上传资料]│                                       │ │ 输入指令...   │ │
└──────────────────┴───────────────────────────────────────┴───────────────────┘
```

- 左右两栏均支持拖拽调整宽度与一键折叠（窄屏下自动切换为抽屉/面板视图）。

### 7.2 复用 DSH Session 引擎与严格隔离

1. **会话创建与隔离**：
   - 用户打开某个知识库的右侧 AI 面板时，前端调用 RPC `kbSession/getOrCreate({ kbId })`。
   - Host 查询 `ctx.storageDomain` 中该知识库绑定的当前 `sessionId`；若不存在或用户点击「新建对话」，通过 `ctx.agents.create` 创建新 Session：
     - `meta.origin = 'side'`：利用 DSH `ui-workspace` 对 `origin === 'side'` 的原生过滤规则，**不出现在主左侧边栏的普通聊天列表中**。
     - `meta.agentPreset = 'minimal'`（或最小无工具配置）：确保该 Session **不继承** Bash / 通用文件系统等危险工具。
   - 同时在 `ohMyKnowledge` SessionProjection 中写入 `{ mode: 'kb-editor', editorKbId: kbId }`，使该 Session 即使在进程重启后恢复也能准确识别自己的知识库编辑身份并重新挂载对应工具。
2. **前端嵌入渲染**：
   - 通过 `ctx.sessions.retain(sessionId, { source: 'ohMyKnowledge', facets: { conversation: true } })` 持有会话。
   - 使用 `<SessionProvider session={session}>{renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero: false, onWorkspaceSelected })}</SessionProvider>` 直接复用 DSH 原生消息流、模型选择器、停止生成与输入框。

### 7.3 自动感知当前文档（含资料文件）与选区

- 在知识库页面 AI 面板的输入区上方展示当前感知上下文条：
  - 打开 `.md` 时：`当前文档：architecture/overview.md` + 可选 `已选中第 12–18 行 (142 字)`；
  - 打开 PDF / Word / Excel / CSV·TSV / PPT 时：`当前资料：architecture/spec.pdf（第 4 页）`、`finance/q3.xlsx（Sheet: 汇总）` 或 `finance/orders.csv（第 1–100 行 / 共 2,400 行）`（只读资料标识）。
- 发送消息前通过 RPC `kbSession/setEditorContext` 更新当前焦点，在 `agent/pre-step` 阶段注入结构化上下文并记入日志：
  - 用户可直接说「润色这一段」「基于这份 PDF 第 3–6 页帮我整理一篇 Markdown 笔记保存到 `notes/spec-summary.md`」「分析 `orders.csv` 并把汇总结论写进 `overview.md`」。

### 7.4 知识库专属读写工具集与安全回退

仅通过 `agent.ctx.tools.register(...)` 挂载到知识库编辑 Session（严格限定于 `editorKbId`；**写/删工具仅允许 `.md` 文件，对 PDF / Word / Excel / CSV·TSV / PPT 资料文件全程只读**）：

| 工具名 | 能力 | 安全与回退策略 |
| --- | --- | --- |
| `kb_list` | 列出当前知识库目录、`.md` 笔记与资料文件 | 只读 |
| `kb_search` | 在当前知识库中统一全文检索 `.md` 与资料文件 | 只读 |
| `kb_read` | 读取 `.md`（按行/章节）或资料文件提取文本（按页码/工作表/表格行区间） | 只读 |
| `kb_render_page` | 将当前知识库内 PDF / Word / PPT 指定页渲染为 PNG 供视觉阅读 | 只读（受页数/尺寸上限保护） |
| `kb_edit` | 对指定 `.md` 文件执行精确片段替换（search/replace 或行范围替换） | 仅限 `.md`；写入前记录快照至 `UndoLog`，原子写盘，返回 `editId` 与结构化行级 Diff，实时通知编辑器刷新 |
| `kb_write` | 整篇覆写指定 `.md` 文件 | 仅限 `.md`；记录修改前完整内容快照，支持一键回滚 |
| `kb_create` | 新建 `.md` 文件（自动创建中间目录，若目标已存在则拒绝覆写） | 仅限 `.md`；记录 `editId`（撤销时安全删除该新建文件） |
| `kb_move` | 重命名或移动 `.md` 文件（可选更新库内相对引用） | 仅限 `.md`；记录旧路径与新路径快照，支持一键还原 |
| `kb_delete` | 删除指定 `.md` 文件 | 仅限 `.md`；**强制二次确认**（接入 DSH 审批/确认机制，明确展示将删除的文件路径与摘要）；确认删除后仍将原内容归档至 `UndoLog` 以便误操作恢复 |

### 7.5 即时生效、Diff 展示与一键撤销

- 每次 `kb_edit` / `kb_write` / `kb_create` / `kb_move` / `kb_delete` 执行成功后：
  1. Host 将 `{ editId, kbId, op, path, beforeContent, afterContent, createdAt }` 存入 `UndoLog`（按会话/知识库保留最近 N 条，支持持久化至插件缓存目录以便刷新后仍可撤销）。
  2. Host 通过 SSE 推送 `doc/changed` 事件，若该文件正是用户当前打开的文档且无未保存手动冲突，编辑器立即平滑更新内容并短暂高亮变更区域。
  3. 工具结果携带精简的结构化 Diff 摘要与 `editId`；客户端注册专属 `KbToolCard` 复用 DSH `DiffBlock` 展示增删行，并提供 **「撤销此次修改」** 按钮（调用 RPC `edits/revert({ editId })`；撤销前校验当前文件是否已被后续修改，若有后续修改提示用户确认覆盖）。

---

## 8. 通信协议与安全边界

### 8.1 RPC 通道方法表（`channel: '/oh-my-knowledge'`）

所有调用均经由 DSH `ctx.connection.rpc` 通道并强制验证 `peer.principal.kind === 'owner'`，请求与响应全部使用 `zod` 校验：

| 分组 | Method | 说明 |
| --- | --- | --- |
| **知识库管理** | `kb.list` / `kb.create` / `kb.mount` / `kb.update` / `kb.remove` | 增删改查知识库注册表 |
| **文件与目录** | `doc.tree` / `doc.read` / `doc.save` / `doc.create` / `doc.mkdir` / `doc.move` / `doc.delete` | 目录树返回 `.md` 与资料文件；`doc.save/create` 仅限 `.md`（含 CAS）；用户可移动/删除资料文件 |
| **资料解析读取** | `source.meta` / `source.extracted` / `source.tablePage` | 获取 PDF/Word/Excel/CSV·TSV/PPT 页数、检测编码、低文本页标记、提取文本与表格分页数据 |
| **全文搜索** | `search.query` / `search.reindex` | 单库或跨库全文检索（统一覆盖 `.md` 与资料）与手动重建索引 |
| **主 Chat 挂载** | `bindings.set` | 设置指定主 Chat Session 挂载的 `kbIds`（写入持久插件记录） |
| **KB AI 会话** | `kbSession.getOrCreate` / `kbSession.createNew` / `kbSession.list` / `kbSession.setEditorContext` | 管理知识库隔离 AI 会话与当前焦点文档/资料/选区 |
| **变更撤销** | `edits.revert` | 按 `editId` 一键回滚 AI 对 `.md` 文档的修改 |

### 8.2 Fetch 路由表（`ctx.connection.fetch`）

| 路由 | 方法 | 用途 |
| --- | --- | --- |
| `/api/oh-my-knowledge/asset` | `GET`, `HEAD` | 认证读取知识库内相对路径图片（含路径穿越防护、图片白名单、`ETag`、`CSP: sandbox`） |
| `/api/oh-my-knowledge/upload` | `POST` | 上传 Markdown 粘贴/拖拽的图片并写入 `<kb>/assets/`，返回相对路径与可渲染 URL |
| `/api/oh-my-knowledge/source-upload` | `POST` | 上传 PDF / Word / Excel / CSV·TSV / PPT 资料文件到知识库目标目录（格式与大小校验、零侵入纯文件落盘） |
| `/api/oh-my-knowledge/source` | `GET`, `HEAD` | 认证读取或下载知识库内资料原文件（支持 PDF 流式预览与附件下载） |
| `/api/oh-my-knowledge/source-pdf` | `GET`, `HEAD` | 通过 DSH `dsh-office-kit` 将 Word / PPT 转为 PDF 字节流供前端预览（不可用返回 `source/preview-unavailable` 触发前端降级） |
| `/api/oh-my-knowledge/events` | `GET` (SSE) | 实时向客户端推送文件变更（`doc/changed`、`tree/changed`）、资料解析进度、索引状态与知识库注册表更新 |

### 8.3 错误码规范

统一返回结构化错误码：
- `kb/not-found`、`kb/path-unavailable`、`kb/path-outside-root`、`kb/source-read-only`
- `doc/not-found`、`doc/already-exists`、`doc/invalid-extension`、`doc/version-conflict`
- `asset/unsupported-type`、`asset/too-large`、`asset/not-found`
- `source/unsupported-type`、`source/too-large`、`source/extract-failed`、`source/preview-unavailable`、`source/render-unavailable`
- `edit/not-found`、`edit/revert-conflict`
- `kb/forbidden`（非 owner principal 或试图访问未挂载的知识库）

---

## 9. 国际化与 UI 融合

- **插件元信息**：`locale/en.json`、`locale/zh.json` 供 DSH Plugins 页面展示标题与描述。
- **运行时 UI 字典**：注册 `ohMyKnowledge` 命名空间到 `ctx.locale`，所有按钮、菜单、占位符、错误提示均走 `t(...)`，杜绝硬编码中文或英文。
- **视觉规范**：完全消费 DSH 现有 `--dsw-*` CSS 变量与字体/字号/圆角令牌，复用 `dsh-client-ui-primitives/client` 控件，同时在明暗主题与窄屏抽屉下表现一致。
- **DSH Desktop（Electron）适配与原生桥接**：
  - 复用 `dsh.client.platform: "web"` 并在 `dsh-app://app/` 下自动启用桌面桥接（`src/client/desktop.ts`）：挂载本地知识库优先调用 `window.__DSH_DIRECTORY_PICKER__.pick()`。Web 通过 `ctx.uiWorkspace.listDirectory()` 逐级浏览宿主目录，仅在宿主使用原生选择器或旧版服务没有列表接口时调用 `pickDirectory()`。侧边栏拖入本地文件夹通过 `window.__DSH_HOST_PATHS__.pathFor()` 预填挂载弹窗，资料文件保存对接 `ctx.fileActions` / `window.dshDesktop.fileActions.save`（`mode: 'saveAs'`，通过受控 `blob:` URL 传递认证字节）。
  - 在 `dsh-app:` 协议下，Markdown 本地图片与 PDF / Office 转 PDF 预览统一通过 `fetch()` 拉取并转为生命周期受控的 `blob:` URL，失败自动降级展示结构化提取文本；监听 `connection/reset` 在桌面休眠唤醒或 Host 重连后自动重建 SSE 订阅与状态刷新。
  - 窗口标题栏与跨平台文件系统兼容：Windows（`html[data-windows-titlebar]`）与 macOS 全屏（`html[data-platform='darwin'][data-fullscreen]`）消除重复顶部留白，macOS 窗口态顶条启用 `-webkit-app-region: drag` 与折叠侧栏安全区避让；Host 侧加固大小写不敏感重命名（两段式安全改名）、Windows `rename` 瞬时锁重试与盘符大小写一致性。

---

## 10. 分阶段实施计划与验收标准

按「先打通工程与核心文件链路 → 再做 Markdown 编辑器 → 再扩展 PDF/Office 资料库提取与预览 → 再建统一全文检索 → 再接入两处 AI 能力 → 最后打磨与完整验证」的顺序划分为 7 个里程碑：

### M0：工程骨架与 DSH 插件装载验证
- **任务**：初始化 `oh-my-knowledge`（`package.json`、`cordis.patch.yml`、`tsconfig.*`、`tsdown.config.ts`、Vitest 配置、中英文 locale、占位插件入口与左侧栏空白知识库页面）。
- **验收**：`pnpm build` 产出 `lib/index.js` 与 `lib/client.js`；通过 `dsh plugin add link:...` 成功挂载到 DSH Web profile，左侧导航出现「知识库」入口且点击可切换主面板，无报错且支持卸载清理。

### M1：知识库管理、统一文件系统与受控图片/资料上传链路
- **任务**：实现 `KnowledgeBaseRegistry`（`ctx.storageDomain`）、托管创建 + 本地目录挂载、`fs-store`（`.md` 与 PDF/Word/Excel/CSV·TSV/PPT 混排文件树、`.md` 读写与 CAS 版本控制、目录与文件重命名/移动/删除、严格路径边界校验）、Markdown 图片上传/读取路由、资料文件上传/下载路由、文件监听与 SSE 实时事件流。
- **验收**：单元测试覆盖路径穿越/symlink 逃逸/CAS 冲突/图片与资料格式白名单校验；界面可新建或挂载本地目录、浏览混排文件树、上传 PDF/Word/Excel/CSV·TSV/PPT 到任意子目录并执行新建/重命名/删除。

### M2：三模式 Markdown 编辑器与图片/内链体验
- **任务**：实现 `.md` 单文档中心编辑区（面包屑、前进/后退历史、防抖自动保存 + `Ctrl/Cmd+S` + 冲突处理条）、`MarkdownPreview`（GFM / Shiki / KaTeX / Mermaid 懒加载 / Frontmatter / 本地图与灯箱 / 相对 `.md` 内链跳转）、Milkdown WYSIWYG 编辑器、CodeMirror 6 镜像分屏（含同步滚动）及纯阅读模式 + TOC 大纲；打通粘贴/拖拽/按钮上传图片。
- **验收**：三种模式间切换无数据丢失且不产生无意义的脏写；粘贴图片落盘到 `<kb>/assets/` 且用外部工具打开该文件夹时图片与文档完全正常；修改磁盘文件可触发干净态自动刷新与脏态冲突提示。

### M3：PDF / Word / Excel / CSV·TSV / PPT 文本提取、私有缓存与只读预览
- **任务**：实现 `src/extract/` 五类格式解析器（PDF 逐页文本 + 低文本扫描页检测、Word `.docx`/`.doc`、Excel `.xlsx`/`.xls` 按 Sheet 提取、CSV/TSV 编码自动检测 UTF-8/BOM/UTF-16/GBK + PapaParse RFC 4180 分行块提取、PPT `.pptx`/`.ppt` 逐页与备注提取）及按 `sha256` 失效的私有缓存；对接 `dsh-office-kit` 的 Word/PPT 转 PDF 预览与按需页图渲染；实现前端 `SourcePreviewPane`（PDF.js 分页缩放、Word/PPT PDF 预览与提取文本降级、Excel 与 CSV/TSV 共用分页 `TableViewer`、下载与快捷转笔记动作）。
- **验收**：五类真实样本文件（含 GBK 编码与引号换行 CSV）提取与缓存失效通过单测；上传或挂载含上述资料的目录后可在知识库页直接只读预览，无 `office-kit` 时 Word/PPT 平滑降级为结构化文本且目录内无任何侵入性隐藏文件。

### M4：统一本地增量全文检索
- **任务**：实现 `KnowledgeRetriever` 接口、`Intl.Segmenter` 中文分词与多字段加权索引，统一索引 `.md` 笔记与资料提取缓存（大表格受最大索引行数保护）；实现左侧搜索面板（当前库 / 跨全部知识库、按文件类型筛选、高亮片段、点击直达 `.md` 行号、PDF/PPT 页码、Excel 工作表或 CSV 行号）。
- **验收**：中英文混合、`.md` 与 PDF/Word/Excel/CSV·TSV/PPT 混合检索及文件增删改增量更新均通过单测；点击搜索结果准确打开对应文档并定位到目标行/页/工作表。

### M5：主对话框多知识库问答
- **任务**：实现 `SessionProjection`（`plugin:oh-my-knowledge/bindings`）、主 Chat `conversation.input.left` 多选按钮与 `conversation.input.dock` 标签栏、会话条件只读工具集（`kb_list` / `kb_search` / `kb_read` / `kb_render_page`）、挂载摘要上下文注入与 `kb://` 引用点击直达（支持 `#L<line>`、`#page=<N>`、`#sheet=<name>`、`#row=<N>`）。
- **验收**：在主对话框勾选多个知识库后刷新页面仍保留绑定；AI 能跨多个已挂载知识库同时检索 `.md` 与各类资料文件并作答（遇扫描页可调用 `kb_render_page`），严禁读取未挂载知识库；点击回答中的引用可直接跳至知识库对应位置。

### M6：知识库页面 AI 对话编辑与撤销回退
- **任务**：实现 `kbSession` 隔离会话（`origin: 'side'` + 最小基础预设 + `agent.ctx` 局部注册工具，写工具硬约束仅限 `.md`、对资料文件全程只读）、右侧可折叠嵌入对话面板（`conversation.content`）、当前文档/资料与选区自动感知、`UndoLog` 快照与一键撤销、`KbToolCard`（`DiffBlock` + 撤销按钮）及 `kb_delete` 二次确认。
- **验收**：知识库页 AI 会话不混入主侧边栏列表、无法调用 Bash 且拒绝改删 PDF/Office/CSV 资料；通过对话让 AI 基于资料生成或编辑 `.md` 后编辑器即时热刷新，点击「一键撤销」可精确恢复；删除 `.md` 必经用户确认。

### M7：打磨、边界测试与文档完善
- **任务**：完善中英双语校对、明暗主题与窄屏响应式适配、空状态与异常恢复提示（失效挂载目录、超大文件/大 CSV 截断提示、扫描型 PDF、无 `office-kit` 降级、坏图片、断线重连）、端到端集成测试及 `README.md` 使用与安装文档。
- **验收**：全量 `typecheck`、`vitest` 与 `build` 通过；在真实 DSH Web 环境中走通创建/挂载知识库 → 编辑 `.md` 与插图 → 上传并预览 PDF/Word/Excel/CSV·TSV/PPT → 跨库全文搜索 → 主对话多库问答与引用跳转 → 知识库页 AI 读资料写 `.md` 与一键撤销的完整闭环。
