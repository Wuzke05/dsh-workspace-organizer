# 工作区整理 · dsh-workspace-organizer

> 把 DSH 工作区整理成「类别 → 项目 → 功能子目录」：一个主题一个大文件夹，散落文件自动归位，文件夹名随对话演进。

DSH 默认让每个会话自己决定文件写到哪里。聊上几十轮之后，工作区根目录就会散落一堆文件，并且一次对话开一个目录。这个插件把一套明确的工作区规则注入系统提示，并提供 5 个工具，让 agent 自己完成归组、收纳与改名。

## 它做什么

- **两级结构**：根目录只放「类别目录」，项目文件夹放在类别下面；类别目录不用先建好，插件会按对话内容自动创建。
- **一个主题 = 一个大文件夹**：同一主题的所有对话（含派生子会话、分叉）共用 `类别/项目`，不再一次对话开一个。
- **纯聊天不建目录**：不产出文件的对话不归组；要留档的聊天统一进 `对话记录/`。
- **自动收纳散件**：已归组的会话每轮开始时，根目录的散落文件按扩展名收进 `文档/`、`数据/`、`脚本/`、`图片/` 等子目录，并把移动清单回报到上下文。
- **名字可以演进**：`workspace_rename` 真改名并同步本主题所有会话的归属，旧名自动映射到新名。
- **人工改动优先**：目录被手动改名 / 搬走 / 删除后，不还原、不重建旧目录，按手动后的实际结构重新归组。

## 工作方式

| 时机 | 动作 |
|---|---|
| 系统提示组装时 | 注入本对话归属的大文件夹路径、子目录规则和硬性规则；**未归组**时注入判断流程（纯聊天 / 留档 / 项目）与候选大文件夹列表 |
| 每轮开始（第 1 步） | 只有**已归组**的会话才扫描根目录，把散件移进本文件夹；有移动就在上下文里追加一行清单 |
| 首次整理时 | 散件移进 `历史归档/`（只做一次），不塞进某个主题 |
| 调工具时 | 归组 / 改名 / 取路径 / 立即整理 / 只读清点 |

插件不搬已存在的目录、不重命名项目文件夹，避免破坏构建脚本里的硬编码路径。

## 安装

要求：已安装 DSH，并有一个可用的 profile（桌面版默认 `desktop`）。

**从 tgz 安装（目前的一键方式）：**

```powershell
dsh plugin --profile desktop add 'file:.\发布\dsh-workspace-organizer-1.4.0.tgz'
```

> 尚未发布到 npm：`dsh-workspace-organizer` 这个包名已被另一个插件占用，npm 版本要等以后换个空闲名字补发，补发后会更新本节。

**从本地源码目录安装（开发时）：**

```powershell
dsh plugin --profile desktop add 'file:G:\deepseek工作区\插件\工作区整理'
```

**从 tgz 安装：**

```powershell
dsh plugin --profile desktop add 'file:.\dsh-workspace-organizer-1.4.0.tgz'
```

更新已安装的本地插件时，`add` 会报 `already-installed`，需要先移除再安装：

```powershell
dsh plugin --profile desktop remove dsh-workspace-organizer
dsh plugin --profile desktop add 'file:...'
```

`file:` 依赖是**复制**而不是链接：改完源码必须重装一次才会生效。改完可以先跑 `npm run check`。

## 快速上手

1. 打开一个会产出文件的对话，先说明主题；
2. agent 会先问类别，然后调用：

```js
workspace_group({ name: "农机配图方案", category: "工程开发" })
```

3. 之后的产出都写进 `<工作区根目录>\工程开发\农机配图方案\`，子目录按实际内容自建（不预建空目录）；
4. 主题聊得更具体之后：

```js
workspace_rename({ name: "农机配图方案-液压部分" })
```

纯聊天不需要建目录；想留档时：

```js
workspace_group({ name: "对话记录", conversation: true })
```

## 工具

| 工具 | 用途 |
|---|---|
| `workspace_group` | 把本对话归入 `类别/项目`：名字已存在=复用，不存在=新建；`conversation: true` 归到统一的 `对话记录/`；拒绝日期前缀 / 会话短码式命名；英文专有名称需显式 `create: true` |
| `workspace_rename` | 给本对话所属大文件夹改名：真重命名目录 + 同步同主题所有会话的归属 + 记别名；目标已存在则拒绝 |
| `workspace_folder` | 返回工作区根目录、本对话所属大文件夹、现有子目录；未归组时返回候选列表。写产出前先调它 |
| `workspace_tidy` | 立即整理根目录；`dryRun: true` 只预演。未归组直接拒绝 |
| `workspace_report` | 只读清点根目录：散落文件、大文件夹清单、非中文命名文件夹 |

## 配置

在插件包自己的 `cordis.patch.yml` 里改 `workspace-organizer` 条目的 `config:`（改完重装生效），或者在 profile 的补丁层（`~/.dsh/profiles/<profile>/cordis.patch.yml`）加一条同 `id: workspace-organizer` 的条目覆盖同名配置项：

| 键 | 默认 | 说明 |
|---|---|---|
| `workspaceRoot` | `''` | 工作区根目录。留空时依次尝试**会话工作目录 → 进程工作目录**；也可以设成固定路径 |
| `autoTidy` | `true` | 是否每轮自动整理根目录（只对已归组会话生效） |
| `archiveFirstRun` | `true` | 首次运行时散件是否归入 `历史归档` |
| `historyFolder` | `历史归档` | 归档目录名 |
| `conversationFolder` | `对话记录` | 聊天 / 问答留档统一放这里 |
| `categories` | `['软件设计', '工程开发', '课程大作业', '文档']` | 初始预置类别（仅作起点）；实际类别目录按内容自动创建、自动复用，可改成你的习惯 |
| `writeReadme` | `false` | 新建大文件夹时是否写一份 `说明.md`（默认关，避免留下空壳目录） |
| `allowedRootFiles` | `['工作区总览.md']` | 根目录允许长期存在的文件 |
| `allowedRootDirs` | `['对话记录', '历史归档', '插件', 'node_modules', '.git', '.dsh']` | 根目录允许长期存在的目录（类别目录单独判断） |
| `extraClassify` | `{}` | 额外分类，例：`{ 图纸: ['.dwg', '.step', '.stp'] }` |
| `injectPrompt` | `true` | 是否注入系统提示 |
| `warnNonChineseDirs` | `true` | 是否提示根目录里非中文命名的文件夹（只提示，不搬动） |

## 目录长什么样

> 类别目录名由插件按内容自动生成，下图的 `软件设计\`、`工程开发\` 等只是示意。

```text
<工作区根目录>\
├─ 工作区总览.md            ← 根目录唯一允许的散落文件（可改）
├─ 软件设计\
│  ├─ IcsWatch\
│  │  ├─ 文档\  图片\  脚本\
│  │  └─ ...
│  └─ GameSpace\
├─ 工程开发\
│  └─ Pylon\  固件\  3D建模\  文档\
├─ 课程大作业\
│  └─ 有限元大作业\  文档\  数据\  图片\
├─ 文档\
│  └─ 结伴定位终端\
├─ 对话记录\                ← 聊天留档，一个话题一个子目录
└─ 历史归档\                ← 首次整理收走的散件
```

子目录名不固定：按实际产出建，用到才建，名字用中文（产品/项目专有名称可用英文）。

## 记录文件

会话 → 大文件夹的归属、首次整理状态、目录基线、改名记录与别名，存在：

```text
<DSH_PROFILE_DIR>\.workspace-organizer\folders.json
```

删掉它等于让插件忘掉所有归组（大文件夹本身不会消失），各对话会退回「未归组」，需要重新 `workspace_group`。

## 已知限制

- **只搬文件，不搬目录**：不会自动把已有项目目录挪进类别或改名，避免破坏硬编码路径。
- **多会话共享一个根目录**：散件由最先跑到整理的已归组会话收走；要归到自己主题，产出时直接写进大文件夹。
- **归组靠模型判断**：插件保证「归了组就往那个文件夹写」，主题归得对不对取决于对话里的判断；装错可用 `workspace_group` 改绑（只改记录，不搬已写文件）。
- **改名靠提示驱动**：提示里会带一句「标题比名字更贴切就改」，是否改、改成什么由模型判断。

## 开发

```powershell
npm run check   # node --check 两个源码文件
npm test        # 冒烟测试：临时目录里跑建目录 / 整理 / 改名 / 别名 / 工具注册 / 提示注入
```

源码在 `源码/`：`入口.js` 是插件挂载（提示注入、钩子、工具注册），`核心.js` 是纯 Node 的归组 / 收纳 / 改名逻辑。没有运行时依赖，也不需要构建步骤。详细设计、配置与排错见 [`文档/说明.md`](文档/说明.md)。

## License

[MIT](LICENSE) © 2026 dsh-workspace-organizer contributors

---

## English

`dsh-workspace-organizer` keeps a DSH workspace tidy: projects live under category folders (`软件设计/`, `工程开发/`, …), one topic maps to exactly one big folder shared by every session in that topic, loose files in the workspace root are filed into per-type subfolders at the start of each turn, and folders can be renamed as the topic becomes clearer. Pure chat sessions create nothing. Five tools (`workspace_group`, `workspace_rename`, `workspace_folder`, `workspace_tidy`, `workspace_report`) plus a prompt section drive it.

```powershell
dsh plugin --profile desktop add dsh-workspace-organizer
```
