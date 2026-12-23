# oh-my-knowledge

[English](README.md) | 中文

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的便携式本地 Markdown 与参考资料知识库插件。

## 核心特性

- **完整支持 DSH Web 与 Desktop（macOS、Windows、Linux）**：同时运行在 DSH Web 与基于 Electron 的 DSH Desktop（`dsh-app://app/`）中，共享同一套 `~/.dsh` 知识库目录与插件状态。在 Desktop 端原生集成了系统目录选择器（挂载目录）、拖拽文件夹挂载（Electron 宿主路径）、参考资料原生「另存为」对话框、PDF/Office 预览与本地图片的 `blob:` 桥接、Host 重连后的 SSE 自动恢复，以及 macOS/Windows 原生标题栏与全屏安全区适配。
- **纯文件可移植存储与多知识库目录树**：支持在 `~/.dsh/knowledge/<folder>/` 下创建托管知识库，也支持直接挂载任意本地目录（如 Obsidian 仓库或项目文档目录）。知识库默认以文件夹名命名，支持自定义标签便于区分，并在左侧栏以顶层可折叠目录树呈现——**绝不向用户知识库目录内写入任何隐藏元数据、数据库或锁文件**。
- **三模式 Markdown 编辑器与图片本地化**：
  - **所见即所得（WYSIWYG）**（默认模式，基于 Milkdown v7）
  - **镜像模式（Mirror）**（CodeMirror 6 源码 + 实时预览，支持双向滚动同步）
  - **阅读模式（Read）**（纯净阅读视图 + 可折叠大纲目录）
  - 支持 GFM 表格/任务列表、Shiki 代码高亮、KaTeX 数学公式、按需加载 Mermaid 图表、YAML Frontmatter 属性卡片、全模式可见的**底部固定字数与行数实时状态栏**、图片灯箱预览、粘贴/拖拽/上传图片自动落盘至便携相对路径 `<kb>/assets/`、内部文档链接跳转、前进/后退浏览历史、防抖自动保存与基于版本号的 CAS 冲突保护。
- **参考资料库与自定义目录展示文件类型**：默认在文件树、`@` 提及补全与 AI `kb_list` 中展示 `.md`、`.pdf`、`.doc`、`.docx`、`.xls`、`.xlsx`、`.csv`、`.tsv`、`.ppt`、`.pptx`。可在 **插件 → oh-my-knowledge**（或 `cordis.yml`）中实时自定义 `visibleExtensions`，新增自定义后缀（如 `.txt`、`.json`、`.yaml`、`.ts`、`.py`、`.png`、`.zip` 或 `*`）或删减默认后缀；隐藏文件（`.` 开头）、`node_modules` 与 `assetsDir` 始终排除。
  - 可见的纯文本与代码文件使用内置 CodeMirror 6 纯文本编辑器（`TextEditorPane`）打开，支持防抖自动保存、`Cmd/Ctrl+S`、实时字数/行数统计、统一全文检索、AI `kb_read` 只读读取与单文件历史版本（含 NUL 字节二进制误判防护）。
  - 可见图片文件支持居中预览与点击灯箱放大；其他二进制文件展示元信息与下载/另存为卡片。
  - 自动文本与结构提取（PDF 按页提取并识别扫描页、Word `.docx`、PowerPoint `.pptx`、Excel `.xlsx`、自动检测 UTF-8/UTF-16/GB18030·GBK 编码的 CSV/TSV，以及通过可选 DSH `officeKit` 支持旧版 Office）。
  - 内置 PDF 预览器、Office 可视化预览（不可用时自动降级为结构化提取文本）以及面向 Excel 与 CSV/TSV 的分页虚拟滚动 `TableViewer`（工作表切换、编码徽标、首行表头开关、原始文本视图）。
  - 参考资料不可直接手工文本编辑，但可参与全文检索、引用跳转、AI 视觉读图（`kb_render_page`）以及一键交由 AI 整理为 Markdown 笔记。AI 的编辑与移动/删除权限仍由 `aiEditExtensions` 与 `aiOrganizeExtensions` 独立控制（删除需二次确认并保留二进制撤销备份）。
- **统一跨库全文检索**：内置增量式中文/CJK 友好（`Intl.Segmenter('zh-CN')` + 二元切词）与短语检索，同时覆盖 Markdown 笔记与已提取的参考资料文本，精准定位至 `line`、`page`、`sheet` 与 `row`。
- **主对话多知识库问答**：在主对话输入框底部一键挂载一个或多个知识库，以可移除标签展示已挂载库，并支持点击 `kb://` 引用链接直达具体行号、页码、工作表或表格行。
- **知识库页 AI 笔记编辑（每文件独立会话、完整 DSH 对话能力与自定义后缀权限）**：右侧可折叠 AI 编辑栏（默认收起，点击「AI 编辑」展开）基于 DSH `origin: 'side'` 隔离会话（不混入主会话侧边栏），**按文件维度持久化会话**——打开时自动恢复当前文件的上一次对话（无历史则新建），切换文件时实时跟随切换，并在文件或目录重命名/移动时自动迁移绑定。会话挂载 DSH 默认 Agent 预设，因此外部插件、技能（`/skill`）、MCP 工具、联网搜索与标准工具均可像普通新对话一样使用，同时叠加 `kb_*` 写工具（`kb_edit`、`kb_write`、`kb_create`、`kb_move`、`kb_delete`）、编辑器实时热刷新、内联 `DiffBlock` 卡片与一键持久化撤销（含已删文件的二进制快照恢复）。编辑当前知识库时，还可从输入框选择器额外挂载其他知识库作为只读参考。AI 允许操作的文件后缀默认为 `.md`，可在 **插件 → oh-my-knowledge** 中热修改即时生效。
- **单文件历史版本与一键回退（默认最多保留 5 版）**：基于纯 Node 内容寻址快照存储（默认存于 `$DSH_HOME/storage/oh-my-knowledge/versions/`，可在 `cordis.yml` 或 **插件 → oh-my-knowledge** 面板自定义路径与版本上限），同时支持 Markdown 笔记与覆盖上传的二进制资料，绝不向知识库目录写入隐藏文件。自动保存按 5 分钟窗口智能合并防刷屏，手动 `Cmd/Ctrl+S`、手动保存快照、AI 编辑前、覆盖上传前与回退前均立即留底；弹窗内支持 `DiffBlock` 差异对比、全文预览、二进制快照下载与一键安全回退。
- **内置插件版本检查与一键原地更新**：通过 DSH `pluginManager` 自动识别 Git/GitHub、npm 仓库或本地目录安装方式，支持新提交/新版本检查（1 小时持久化冷却缓存会在已安装版本、commit 或来源变化时自动失效，并支持手动强制检查）、卸载前严格 4 秒实时 Git 连通性预检、卸载前在 `$DSH_HOME/cache/oh-my-knowledge/` 创建离线本地兜底备份（远端安装与远端回滚均失败时仍可离线恢复并保留原 Git 更新来源）、检测到手动重装时立即停止后台重试，入口覆盖 **插件 → oh-my-knowledge** 与知识库侧栏底部版本栏。

## 在 DeepSeek Harness 中安装

本地开发或打包前需先构建产物：

```sh
pnpm install
pnpm run build
```

### 方式一：在 DSH Desktop 中直接通过 GitHub 安装

仓库已直接追踪构建好的运行时产物（`lib/index.js` 与 `lib/client.js`），因此可在 DSH Desktop 中通过 **插件 → 添加插件** 直接填写仓库地址安装，或使用 CLI：

```sh
dsh plugin --profile desktop add https://github.com/47oo/oh-my-knowledge.git
```

### 方式二：本地链接模式（Web 与 Desktop 开发调试）

将本地仓库链接到 DSH 的 `desktop` 和/或 `web` profile：

```sh
# DSH Desktop profile (~/.dsh/profiles/desktop)
dsh plugin --profile desktop add link:/absolute/path/to/oh-my-knowledge

# DSH Web profile (~/.dsh/profiles/web)
dsh plugin --profile web add link:/absolute/path/to/oh-my-knowledge
```

随后启动 DSH Desktop 或 `dsh web` 即可加载本地构建产物。

### 方式三：打包独立 `.tgz` 分发安装

打包自包含 tarball（内含已构建的 `lib/index.js`、`lib/client.js`、`cordis.patch.yml`、`icon.svg` 与 `locale/*.json`，无本地 workspace `devDependencies`）：

```sh
pnpm run build && pnpm pack
```

将生成的 `oh-my-knowledge-<version>.tgz` 通过 DSH Desktop 的 **插件 → 添加插件** 或 CLI 安装：

```sh
dsh plugin --profile desktop add /absolute/path/to/oh-my-knowledge-0.1.2.tgz
```

启用插件后，左侧导航栏会出现 **知识库** 入口，主对话输入框底部会出现 **知识库** 挂载选择器。DSH Web 与 DSH Desktop 共享 `~/.dsh/knowledge/` 与 `~/.dsh/storage/oh-my-knowledge/` 数据目录。

在 DSH Web 中点击 **挂载本地目录 → 选择文件夹…** 可浏览运行 DSH 所在主机上的目录（Host 会打开页内目录浏览器或系统原生目录选择器），也可以手动输入宿主机绝对路径。对于含首尾空格的目录名，选择器会用引号包裹显示以作区分；手动输入时请填写不含显示引号的真实路径。点击 **选择当前文件夹** 回填路径后点击 **确认** 即可挂载。

## 配置项

可在对应 DSH profile 的 `cordis.yml` 中 `oh-my-knowledge` 节点下自定义以下可选项：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultRoot` | `<DSH_HOME>/knowledge` | 新建托管知识库的默认根目录。 |
| `defaultAssetsDir` | `assets` | 每个知识库内用于保存 Markdown 上传图片的相对目录名。 |
| `maxImageBytes` | `15728640`（15 MiB） | 单张 Markdown 上传图片允许的最大字节数。 |
| `maxSourceFileBytes` | `52428800`（50 MiB） | 单个参考资料上传文件或 AI 删除备份允许的最大字节数。 |
| `maxIndexedTableRows` | `10000` | 每个 Excel 工作表或 CSV/TSV 文件参与全文检索的最大行数上限。 |
| `watchDebounceMs` | `300` | 文件系统监听器变更防抖窗口（毫秒）。 |
| `visibleExtensions` | `[".md", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".tsv", ".ppt", ".pptx"]` | 知识库目录树、`@` 提及补全、全文检索与 AI `kb_list`（与 AI 权限并集）展示的文件后缀（或 `["*"]`）；隐藏文件、`node_modules` 与 `assetsDir` 始终排除。可在 **插件 → oh-my-knowledge** 实时覆盖。 |
| `aiOrganizeExtensions` | `[".md"]` | AI `kb_move` 与 `kb_delete` 工具默认允许操作的文件后缀列表（或 `["*"]`），可在 **插件 → oh-my-knowledge** 实时覆盖。 |
| `aiEditExtensions` | `[".md"]` | AI `kb_create`、`kb_write`、`kb_edit` 默认允许编辑的 UTF-8 文本后缀（或 `["*"]`，始终拦截已知二进制格式），可在 **插件 → oh-my-knowledge** 实时覆盖。 |
| `versionsDir` | `<DSH_HOME>/storage/oh-my-knowledge/versions` | 单文件历史快照与去重 blob 的持久存储目录，可在 **插件 → oh-my-knowledge** 实时覆盖。 |
| `maxFileVersions` | `5` | 单个文件最多保留的历史快照数量（`1`–`100`），可在 **插件 → oh-my-knowledge** 实时覆盖。 |
| `versionAutoCoalesceMs` | `300000`（5 分钟） | 后台自动保存快照的合并时间窗口（毫秒），防止高频自动保存刷满版本槽位。 |

### 文件安全与恢复机制

AI 执行删除前必须获得 DSH 一次性用户确认；若确认不可用、文件超过 `maxSourceFileBytes`，或预览后文件路径/版本发生变化，插件将拒绝删除。

插件将配置、会话映射与缓存统一存储在 `$DSH_HOME/storage/oh-my-knowledge/` 和 `$DSH_HOME/cache/oh-my-knowledge/`。每个文件最多保留 20 条编辑会话历史（另保留最多 20 条知识库级回退会话），内存最多保持 8 个空闲编辑 Agent 热驻留（被淘汰会话按需无缝恢复），跨知识库保留最近 200 条 AI 撤销记录。

每次 AI 修改落盘前，插件会在缓存目录 `undo-pending/` 写入恢复记录，二进制快照保存在 `undo-blobs/`。若磁盘文件已更改但撤销历史未能写入，请在重试前先核对文件内容；错误详情会给出恢复记录标识，可对照其中的 `beforeContent` 或引用的二进制快照手工还原。

共享同一系统临时目录的 Web 与 Desktop 实例通过 `.omk-lock-*` 临时目录协调写入锁（外部编辑器不参与）。若异常崩溃残留忙锁，请先停止两个 Host 实例，仅删除错误详情中指定的空锁目录。

## 开发与测试

```sh
pnpm run typecheck   # 分别校验 Host 与 Client 编译面类型
pnpm run build       # 生成类型声明 + 打包 Host ESM 与 Client DSH 产物
pnpm run test        # 运行源码层单元测试、提取器、检索、Agent 与客户端测试
pnpm run test:bundle # 校验构建后的 Host ESM 与 Client 产物（需先运行 build）
pnpm run test:picker # 在隔离的 DSH Web 实例中运行 Playwright 端到端测试
pnpm run clean       # 清理构建产物
```

`test:picker` 依赖同级目录 `../deepseek-harness` 中已构建的 CLI / Web 应用及其 Playwright Chromium 环境。

- 开发者与 AI 协作规范：[AGENTS.md](AGENTS.md)
- 技术架构与设计说明：[docs/design.md](docs/design.md)
