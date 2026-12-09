/**
 * 工作区整理 · DSH 插件入口
 *
 * 规则（用户要求）：
 *  1. 一个主题 / 项目 = 工作区根目录下一个「大会话文件夹」，名字自拟、中文；
 *  2. 属于这个主题的所有对话（会话）产出都写进同一个大文件夹，不再一次对话开一个；
 *  3. 大文件夹内部按功能再分中文子目录，用到才建，不预建空目录；
 *  4. 根目录不允许出现散落文件。
 *
 * 生效方式：
 *  - 系统提示注入规范：已归组就报出大文件夹路径；未归组就要求先调用 workspace_group；
 *  - 每轮开始（agent/pre-step step 1）把根目录散件收进本对话所属的大文件夹；
 *  - 工具：workspace_group / workspace_folder / workspace_tidy / workspace_report。
 */
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_ALLOWED_DIRS,
  DEFAULT_ALLOWED_FILES,
  DEFAULT_CATEGORIES,
  SUGGESTED_FOLDERS,
  aliasOf,
  bindSession,
  bindingOf,
  createStore,
  hasChinese,
  isDir,
  listBigFolders,
  renameBigFolder,
  resolveBigFolder,
  sanitizeRelativeFolder,
  scanRoot,
  tidyRoot,
} from './核心.js'

export const name = 'dsh-workspace-organizer'

const LOG_PREFIX = '工作区整理: '

/** 插件配置（无 schema，缺省值在这里兜底；profile 的 cordis.patch.yml 可覆盖） */
const DEFAULT_CONFIG = {
  /** 工作区根目录；留空则依次尝试会话工作目录、进程工作目录 */
  workspaceRoot: '',
  /** 是否每轮自动把根目录散件收进所属大文件夹 */
  autoTidy: true,
  /** 首次运行时把散件移入「历史归档」而不是当前大文件夹 */
  archiveFirstRun: true,
  /** 历史归档目录名 */
  historyFolder: '历史归档',
  /** 聊天 / 问答类对话统一放这里，不单独建文件夹 */
  conversationFolder: '对话记录',
  /** 项目类别目录（根目录第一层）：新建项目先选类别，类别下再建项目文件夹 */
  categories: DEFAULT_CATEGORIES,
  /** 新建大文件夹时是否写「说明.md」（默认不写，避免对话建了空壳） */
  writeReadme: false,
  /** 根目录允许长期存在的文件名 */
  allowedRootFiles: DEFAULT_ALLOWED_FILES,
  /** 根目录允许长期存在的目录名（不参与「该归到哪个大文件夹」的候选） */
  allowedRootDirs: DEFAULT_ALLOWED_DIRS,
  /** 自定义分类：{ 子目录名: [扩展名...] } */
  extraClassify: {},
  /** 是否往系统提示里注入工作区规范 */
  injectPrompt: true,
  /** 是否提示根目录里非中文命名的文件夹（只提示，不搬动） */
  warnNonChineseDirs: true,
}

function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG }
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || value === null || value === '') continue
      cfg[key] = value
    }
  }
  cfg.allowedRootFiles = Array.isArray(cfg.allowedRootFiles) && cfg.allowedRootFiles.length ? cfg.allowedRootFiles : DEFAULT_ALLOWED_FILES
  cfg.allowedRootDirs = Array.isArray(cfg.allowedRootDirs) && cfg.allowedRootDirs.length ? cfg.allowedRootDirs : DEFAULT_ALLOWED_DIRS
  cfg.categories = Array.isArray(cfg.categories) && cfg.categories.length
    ? cfg.categories.map((c) => String(c).trim()).filter(Boolean)
    : DEFAULT_CATEGORIES
  cfg.extraRules = Object.entries(cfg.extraClassify ?? {})
    .map(([folder, exts]) => [folder, Array.isArray(exts) ? exts.map((e) => String(e).toLowerCase()) : []])
    .filter(([, exts]) => exts.length > 0)
  return cfg
}

function sessionIdOf(agent) {
  try {
    return String(agent?.session?.id ?? agent?.id ?? '')
  } catch {
    return ''
  }
}

function isSubagent(agent) {
  try {
    const header = agent?.session?.header
    if (!header) return false
    if (header.origin === 'subagent') return true
    if (header.parentSession !== undefined && header.parentSession !== null) return true
    if (typeof header.parentSessionId === 'string' && header.parentSessionId !== '') return true
  } catch {
    /* 读不到就当主会话 */
  }
  return false
}

function parentIdOf(session) {
  try {
    const header = session?.header ?? {}
    const value = header.parentSessionId ?? header.parentSession?.id ?? header.parentSession ?? header.parentSessionID
    return typeof value === 'string' && value.trim() ? value.trim() : ''
  } catch {
    return ''
  }
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const store = createStore()
  const cache = new Map()
  const hooks = new Map()
  let disposed = false

  const log = (level, message) => {
    try {
      const sink = ctx.logger?.[level]
      if (typeof sink === 'function') sink.call(ctx.logger, LOG_PREFIX + message)
    } catch {
      /* 没有 logger 就算了 */
    }
  }

  /* ---------------- 根目录解析 ---------------- */

  async function resolveRoot(agent) {
    const session = agent?.session
    const candidates = []
    const push = (value) => {
      if (typeof value === 'string' && value.trim()) candidates.push(path.resolve(value.trim()))
    }
    push(cfg.workspaceRoot)
    push(session?.header?.workingDirectory)
    push(session?.header?.cwd)
    push(session?.workingDirectory)
    push(session?.cwd)
    push(session?.header?.metadata?.workingDirectory)
    try {
      const service = ctx.get('workingDirectory')
      const value = service?.current?.() ?? service?.get?.()
      if (typeof value === 'string') push(value)
    } catch {
      /* 忽略 */
    }
    push(process.env.DSH_WORKSPACE_ROOT)
    push(process.cwd())
    for (const candidate of candidates) {
      if (await isDir(candidate)) return candidate
    }
    return candidates[0] ?? process.cwd()
  }

  /* ---------------- 会话 → 大会话文件夹 ---------------- */

  function sessionById(id) {
    if (!id) return null
    try {
      const sessions = ctx.get('sessions')
      return sessions?.get?.(id) ?? null
    } catch {
      return null
    }
  }

  /** 从当前会话往上找父会话，返回会话 id 链（自己在前） */
  function sessionChain(agent) {
    const chain = []
    const seen = new Set()
    let current = agent?.session ?? null
    let currentId = sessionIdOf(agent)
    for (let depth = 0; depth < 12; depth++) {
      if (currentId && !seen.has(currentId)) {
        seen.add(currentId)
        chain.push(currentId)
      }
      const parentId = parentIdOf(current)
      if (!parentId || seen.has(parentId)) break
      const parent = sessionById(parentId)
      if (!parent) break
      current = parent
      currentId = parent.id ?? parent.sessionId ?? parentId
    }
    return chain
  }

  /**
   * 解析当前会话所属的大文件夹。
   * 自己没归组就继承父会话的归属（子会话 / 分叉会话自动跟随）。
   * @returns {Promise<{root:string, sessionId:string, name:string|null, folder:string|null, inheritedFrom?:string}>}
   */
  async function resolveInfo(agent, options = {}) {
    const sessionId = sessionIdOf(agent) || 'unknown-session'
    const cached = cache.get(sessionId)
    const root = options.refresh === true || !cached ? await resolveRoot(agent) : cached.root
    const base = { root, sessionId, name: null, folder: null }

    let name = await bindingOf({ root, sessionId, store })
    if (!name) {
      for (const ancestorId of sessionChain(agent)) {
        if (ancestorId === sessionId) continue
        const inherited = await bindingOf({ root, sessionId: ancestorId, store })
        if (inherited) {
          name = inherited
          await bindSession({ root, sessionId, name, store })
          base.inheritedFrom = ancestorId
          break
        }
      }
    }
    if (!name) {
      cache.set(sessionId, base)
      return base
    }
    const resolved = await resolveBigFolder({ root, name, ensure: false })
    if (resolved.created) {
      // 手动改名 / 搬动 / 删除后以手动结果为准：不自动重建旧目录，交回「未归组」让模型按实际结构重新归组
      const info = { ...base, staleName: resolved.name }
      cache.set(sessionId, info)
      return info
    }
    const info = { root, sessionId, name: resolved.name, folder: resolved.folder }
    if (base.inheritedFrom) info.inheritedFrom = base.inheritedFrom
    cache.set(sessionId, info)
    return info
  }

  async function candidates(root) {
    return listBigFolders({ root, categories: cfg.categories, allowedDirs: cfg.allowedRootDirs })
  }

  async function tidy(info, dryRun = false) {
    return tidyRoot({
      root: info.root,
      folder: info.folder,
      store,
      allowedFiles: cfg.allowedRootFiles,
      allowedDirs: cfg.allowedRootDirs,
      categories: cfg.categories,
      historyFolder: cfg.historyFolder,
      archiveFirstRun: cfg.archiveFirstRun && !dryRun,
      extraRules: cfg.extraRules,
      dryRun,
    })
  }

  /* ---------------- 系统提示文本 ---------------- */

  function sessionTitleOf(agent) {
    try {
      const service = ctx.get('sessionTitle')
      const value = service?.get?.(agent?.session)?.title
      return typeof value === 'string' ? value.trim() : ''
    } catch {
      return ''
    }
  }

  function boundPrompt(info, sub = false, title = '') {
    const chatArchive = info.name === cfg.conversationFolder
    const category = info.name.includes('/') ? info.name.split('/')[0] : ''
    const leaf = info.name.includes('/') ? info.name.split('/').pop() : info.name
    const lines = [
      '## 工作区整理 · 大会话文件夹',
      `本对话归属：\`${info.folder}\`${category ? `（类别：\`${category}\`，项目名：\`${leaf}\`）` : ''}${chatArchive ? '（聊天/问答留档，统一放这里，不单独建文件夹）' : sub ? '（来自父对话的主题）' : ''}`,
      `同一个主题的所有对话共用这一个文件夹；工作区根目录 \`${info.root}\` 只放类别目录（${cfg.categories.map((c) => `\`${c}/\``).join('、')}）、\`${cfg.conversationFolder}/\`、\`${cfg.historyFolder}/\`、插件目录和总览，不再新开文件夹、不放文件。`,
      '子目录：**不固定**——按实际产出的东西自己建，名字用中文（如 `上机报告/`、`参数表/`、`现场照片/`），不建空目录',
      '默认落点（用到哪个才建哪个）：' + SUGGESTED_FOLDERS.map((n) => `\`${n}/\``).join(' '),
      '硬性规则：',
      '1. 所有产出写进上面那个文件夹；根目录只允许出现类别目录、' + `\`${cfg.conversationFolder}/\`、\`${cfg.historyFolder}/\`、插件目录和总览文档。`,
      '2. 大文件夹内按功能分子目录，中文名、不预建空目录；拿不准先放 `其他/`。产品/项目的专有名称允许用英文。',
      '3. 成品文档、源码脚本、数据日志分开放；中间产物放 `临时/` 并在交付前清理。',
      '4. 需要绝对路径调工具 `workspace_folder`；要换主题/新建大文件夹调 `workspace_group`；清点根目录调 `workspace_tidy`。',
      '5. 插件每轮开始会把根目录散件收进本文件夹，不要和它抢同一批文件。',
      '6. 工作区里已有的项目目录（`软件设计/IcsWatch`、`工程开发/Pylon` 这类）是多个对话共用的历史成果，**不要**整体搬进别处、也不要删里面的文件。',
      '7. **名字会随对话演进**：聊到现在，如果这个对话的主题已经比文件夹名更准确（比如从泛泛的「某某项目」变成了「某某项目的用量面板」），调用 `workspace_rename({ name: "更准确的名字" })` 改正——它会真改名并同步本主题所有对话的归属；**不要**为了改名另建文件夹。',
      '8. **人工手动改动优先**：发现文件夹被手动改名、搬动、新建或删掉时，立刻以手动后的实际结构为准——不要改回去、不要重建旧目录、不要另建同名文件夹；同步更新归属记录、总览和相关路径引用，让插件与文档都顺着手动结果走。',
    ]
    if (!chatArchive && title && title !== leaf) {
      lines.push(`（本对话当前标题：\`${title}\`；如果它比文件夹名更贴切，用 \`workspace_rename\` 修正。）`)
    }
    return lines.join('\n')
  }

  async function unboundPrompt(info) {
    const list = await candidates(info.root)
    const grouped = new Map()
    for (const item of list) {
      const key = item.category || '（未归类，需迁移）'
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(item.label)
    }
    const listText = grouped.size > 0
      ? '现有大文件夹（能对上就直接复用，传 `类别/名字`）：\n' +
        [...grouped.entries()].map(([cat, names]) => `- ${cat}：${names.map((n) => `\`${n}\``).join('、')}`).join('\n')
      : '现在还没有任何大文件夹。'
    return [
      '## 工作区整理 · 还没归组',
      ...(info?.staleName
        ? [`**注意**：本对话原来归到 \`${info.staleName}\`，但该目录现在不在工作区里（可能被手动改名 / 搬走 / 删掉）。以手动后的实际结构为准：找到它的新位置就直接用 \`workspace_group\` 归过去，找不到就重新起名——**不要**重建旧目录。`]
        : []),
      '先判断这个对话会不会产出文件，再决定要不要归组：',
      '- **纯问答 / 咨询 / 闲聊**：不归组、不建文件夹，也不要往工作区写文件（需要临时文件就写系统临时目录）。',
      `- **要留档的对话**（想把问答记录保存下来）：调 \`workspace_group({ name: "${cfg.conversationFolder}", conversation: true })\`，统一放进「${cfg.conversationFolder}」，**不要**单独建文件夹。`,
      '- **属于某个项目 / 主题**（要产出报告、代码、数据）：**先想清楚属于哪一类项目**，再归组：',
      `  现有类别：${cfg.categories.map((c) => `\`${c}\``).join('、')}；都不合适就自拟一个新类别名（中文、表示项目类型，如 \`硬件调试\`）。`,
      '  调 `workspace_group({ name: "项目名", category: "类别名" })`；类别不存在会自动新建，已有项目就传已有名字复用。',
      '命名：中文、按主题/项目起名，**不要**带日期前缀（`2026-11-16 xxx`）或会话短码（`（b28c2c）`）；名字之后可以随对话演进用 `workspace_rename` 修正。',
      listText,
      `归组之前不要把文件写进工作区根目录 \`${info.root}\`；一个主题只建一个大文件夹（放在类别目录里面），同一主题的后续对话沿用同一个。`,
      '**人工手动改动优先**：如果发现目录已被手动改名/搬动/新建/删除，按手动后的实际结构来（复用新位置、不要再建旧的），并把归属记录和总览改成手动结果。',
    ].join('\n')
  }

  /* ---------------- 每个会话的钩子（可对已运行会话补挂） ---------------- */

  function attachAgent(agent) {
    if (!agent || hooks.has(agent) || disposed) return
    try {
      const handle = agent.ctx.on('agent/pre-step', async (payload, next) => {
        try {
          if (disposed) return next()
          if (payload?.step !== 1) return next()
          if (isSubagent(agent)) return next()
          const info = await resolveInfo(agent)
          if (!cfg.autoTidy || !info.folder) return next()
          const report = await tidy(info, false)
          const decision = await next()
          if (report.moved.length === 0) return decision
          if (decision === undefined || decision?.kind !== 'enter' || !Array.isArray(decision.messages)) {
            return decision
          }
          const summary = report.moved
            .slice(0, 12)
            .map((item) => `\`${path.basename(item.from)}\` → \`${path.relative(info.root, item.to)}\``)
            .join('；')
          const text = `[工作区整理] 已把根目录 ${report.moved.length} 个散落文件收进 \`${info.name}\`：${summary}${report.moved.length > 12 ? ' 等' : ''}`
          return {
            ...decision,
            messages: [
              ...decision.messages,
              { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'runtime-context' } },
            ],
          }
        } catch (error) {
          log('warn', `自动整理失败：${String(error?.message ?? error)}`)
          return next()
        }
      })
      hooks.set(agent, handle)
    } catch (error) {
      log('warn', `挂载会话钩子失败：${String(error?.message ?? error)}`)
    }
  }

  /* ---------------- 系统提示注入 ---------------- */

  if (cfg.injectPrompt) {
    try {
      ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        const assembled = await next()
        try {
          const agent = context?.agent
          if (!agent) return assembled
          attachAgent(agent)
          const info = await resolveInfo(agent)
          if (!info) return assembled
          const text = info.folder ? boundPrompt(info, isSubagent(agent), sessionTitleOf(agent)) : await unboundPrompt(info)
          const sections = Array.isArray(assembled?.sections) ? assembled.sections : []
          return {
            ...assembled,
            sections: [...sections, { name: 'workspace-organizer:规范', order: 88, text }],
          }
        } catch (error) {
          log('warn', `注入提示失败 ${String(error?.message ?? error)}`)
          return assembled
        }
      })
    } catch (error) {
      log('warn', `无法注册系统提示注入：${String(error?.message ?? error)}`)
    }
  }

  /* ---------------- 工具 ---------------- */

  const toolOutput = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
  }

  async function listSubdirs(folder) {
    try {
      return (await fs.readdir(folder, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
    } catch {
      return []
    }
  }

  const DATED_OR_CODED = /^\d{4}[-_.年]\d{1,2}[-_.月]|（[0-9a-z]{6}）|\([0-9a-z]{6}\)/i

  const tools = [
    {
      name: 'workspace_group',
      description:
        '把本对话归入一个「大会话文件夹」：先选项目类别（软件设计/工程开发/课程大作业/文档…，没有就新建），类别下再建项目文件夹。已有项目就传 `类别/名字` 复用；纯聊天/问答要留档用 conversation: true，统一放进「对话记录」。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '项目文件夹名，如 `IcsWatch`、`农机配图方案`；也可直接传 `类别/名字`（如 `软件设计/IcsWatch`）' },
          category: { type: 'string', description: '项目类别，如 `软件设计`、`工程开发`、`课程大作业`、`文档`；不存在会自动新建。传了 name 含 `/` 时可省略' },
          conversation: { type: 'boolean', description: '聊天/问答类留档：true 时统一归到「对话记录」，不单独建文件夹（默认 false）' },
          create: { type: 'boolean', description: '目录不存在时是否新建（默认 true；新建英文专有名称目录时需显式传 true）' },
        },
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args, exec) {
        const agent = exec?.agent
        const sessionId = sessionIdOf(agent) || 'unknown-session'
        const root = await resolveRoot(agent)
        const conversation = args?.conversation === true
        const rawName = String(args?.name ?? '').trim()
        if (!conversation && !rawName) {
          return '要么传项目名 name + category，要么对聊天/问答类留档传 conversation: true（统一放进「' + cfg.conversationFolder + '」）。'
        }
        const explicitPath = sanitizeRelativeFolder(rawName)
        if (!conversation && !explicitPath) return '文件夹名不合法：请给一个中文名，例如 `IcsWatch`、`农机配图方案`。'
        const leaf = conversation ? cfg.conversationFolder : explicitPath.split('/').pop()
        const dated = !conversation && DATED_OR_CODED.test(leaf)
        if (dated) {
          return [
            `「${leaf}」像日期/会话短码式的旧命名，不要用。换成主题名：按「这是什么项目、要做出什么」起中文名，例如 \`农机配图方案\`、\`制动试验数据处理\`。`,
          ].join('\n')
        }
        let category = ''
        let relative = ''
        if (conversation) {
          relative = cfg.conversationFolder
        } else if (explicitPath.includes('/')) {
          relative = explicitPath
          category = explicitPath.split('/')[0]
        } else {
          category = String(args?.category ?? '').trim()
          if (!category) {
            return [
              '归组前先定项目类别：它属于哪一类？',
              `现有类别：${cfg.categories.map((c) => `\`${c}\``).join('、')}；都不合适就自拟一个新类别名（中文、表示项目类型）。`,
              `确认后这样调：\`workspace_group({ name: "${explicitPath}", category: "软件设计" })\`（类别不存在会自动新建）。`,
            ].join('\n')
          }
          const cleanCat = sanitizeRelativeFolder(category)
          if (!cleanCat || cleanCat.includes('/')) return `类别名不合法：\`${category}\`，给一个单层中文类别名，例如 \`软件设计\`。`
          category = cleanCat
          relative = `${category}/${explicitPath}`
        }
        const alias = await aliasOf({ root, name: relative, store }) ?? await aliasOf({ root, name: leaf, store })
        const note = alias && alias !== relative ? `（旧名 \`${relative}\` 已改名为 \`${alias}\`，沿用它）` : ''
        if (alias) relative = alias
        const folderPath = path.join(root, ...relative.split('/'))
        const existed = await isDir(folderPath)
        const nameList = () => candidates(root).then((list) => list.map((d) => d.name).join('、') || '（无）')
        if (!existed && args?.create === false) {
          return `没有这个文件夹：${folderPath}\n现有大文件夹：${await nameList()}`
        }
        if (!existed && !conversation && !hasChinese(leaf) && args?.create !== true) {
          return [
            `「${leaf}」不是中文名。产品/项目的专有名称可以用英文，确认是专有名称就带 create: true 再调一次。`,
            `现有大文件夹：${await nameList()}`,
          ].join('\n')
        }
        const resolved = await resolveBigFolder({ root, name: relative, writeReadme: cfg.writeReadme === true })
        await bindSession({ root, sessionId, name: resolved.name, store })
        cache.delete(sessionId)
        const subs = await listSubdirs(resolved.folder)
        const lines = []
        if (conversation) {
          lines.push(`已归入统一的聊天文件夹：${resolved.folder}${note}`)
          lines.push('聊天/问答类不单独建文件夹：需要留档就写进这里（按主题建中文子目录，或写成一份 `话题-日期.md`）。')
        } else {
          lines.push(`大会话文件夹：${resolved.folder}${note}`)
          lines.push(`类别：\`${category}\`（同一类别的其他项目并列在 \`${path.join(root, category)}\` 下）`)
          lines.push(`状态：${resolved.created ? '新建' : '复用已有'}；本会话已归入`)
        }
        lines.push(subs.length > 0 ? `现有子目录：${subs.join('、')}` : '现有子目录：（无，按需要自建中文子目录）')
        lines.push('之后本对话（含派生子会话）的所有产出都写进这个文件夹，根目录不再新建文件夹。')
        if (resolved.created && !conversation) log('info', `新建大会话文件夹 ${resolved.name}`)
        return lines.join('\n')
      },
    },
    {
      name: 'workspace_rename',
      description:
        '给本对话所属的大文件夹改名：名字随对话演进而修正（一开始的名字可能泛，后来主题更明确了）。会真的重命名目录并同步同主题所有对话的归属，不新建文件夹。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '新名字：中文、比现在更准确，不带日期前缀和会话短码' },
          reason: { type: 'string', description: '为什么改名（可选，如“话题已经从泛泛的插件开发缩到用量统计面板”）' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args, exec) {
        const agent = exec?.agent
        const sessionId = sessionIdOf(agent) || 'unknown-session'
        const info = await resolveInfo(agent)
        if (!info.folder) return '本对话还没归组，先调用 `workspace_group`，再用 `workspace_rename` 修正名字。'
        if (info.name === cfg.conversationFolder) {
          return `「${cfg.conversationFolder}」是统一放聊天/问答的大文件夹，不要改名。这个话题有真实主题了，就用 \`workspace_group({ name: "主题名" })\` 归到对应主题。`
        }
        const clean = sanitizeRelativeFolder(args?.name ?? '')
        if (!clean) return '新名字不合法：给一个中文名，例如 `IcsWatch 用量面板`。'
        if (DATED_OR_CODED.test(clean)) return `「${clean}」像日期/会话短码式的旧命名，不要用；换成主题名。`
        const currentCategory = info.name.includes('/') ? info.name.split('/')[0] : ''
        const parent = clean.includes('/') ? '' : currentCategory
        const targetName = parent ? `${parent}/${clean}` : clean
        if (targetName === info.name) return `名字没变，还是 \`${info.name}\`。`
        const target = path.join(info.root, ...targetName.split('/'))
        if (await isDir(target)) {
          return `目标已存在：${target}。如果它们其实是同一个主题，直接 \`workspace_group({ name: "${targetName}" })\` 复用即可，不要覆盖。`
        }
        try {
          const result = await renameBigFolder({ root: info.root, store, sessionId, from: info.name, to: targetName })
          cache.clear()
          return [
            `已改名：\`${result.from}\` → \`${result.to}\``,
            `新路径：${result.folder}`,
            `同步更新了 ${result.changed.length} 个会话的归属${args?.reason ? `；原因：${args.reason}` : ''}。`,
            '以后这个主题的对话都写进新名字的文件夹；旧名会被自动对到新名，不用再建旧目录。',
          ].join('\n')
        } catch (error) {
          return `改名失败：${String(error?.message ?? error)}`
        }
      },
    },
    {
      name: 'workspace_folder',
      description:
        '取得本对话所属的「大会话文件夹」绝对路径（未归组时返回待选列表，提示先调用 workspace_group）。写产出文件之前先调用它拿路径。',
      parameters: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: '重新解析根目录（默认 false，用缓存）' },
        },
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args, exec) {
        const info = await resolveInfo(exec?.agent, { refresh: args?.refresh === true })
        if (!info.folder) {
          const list = await candidates(info.root)
          const grouped = new Map()
          for (const item of list) {
            const key = item.category || '（未归类，需迁移）'
            if (!grouped.has(key)) grouped.set(key, [])
            grouped.get(key).push(item.label)
          }
          return [
            '本对话还没归组。',
            ...(info.staleName
              ? [`原来归到 \`${info.staleName}\`，但该目录已经不在了（可能被手动改名 / 搬走 / 删掉）；按手动后的实际位置重新归组，不要重建旧目录。`]
              : []),
            `工作区根目录：${info.root}`,
            `项目类别：${cfg.categories.map((c) => `\`${c}\``).join('、')}（可自拟新类别）`,
            '现有大文件夹：',
            ...([...grouped.entries()].map(([cat, names]) => `- ${cat}：${names.map((n) => `\`${n}\``).join('、')}`) || []),
            '先调用 `workspace_group({ name: "项目名", category: "类别名" })` 归组（复用已有名字，或自拟一个中文名新建），再写文件。',
          ].join('\n')
        }
        const subs = await listSubdirs(info.folder)
        const lines = [
          `工作区根目录：${info.root}`,
          `大会话文件夹：${info.folder}`,
          `现有子目录：${subs.join('、') || '（不预设，按需要自建中文子目录）'}`,
        ]
        if (info.inheritedFrom) lines.push(`（归属继承自父会话 ${info.inheritedFrom}）`)
        if (info.name === cfg.conversationFolder) lines.push(`（这是聊天/问答的统一文件夹；话题明确成项目后，用 workspace_group 归到对应主题）`)
        lines.push('规则：产出写进这个文件夹（子目录按实际内容取中文名），根目录不放任何文件；主题比文件夹名更准确时用 `workspace_rename` 改名。')
        return lines.join('\n')
      },
    },
    {
      name: 'workspace_tidy',
      description:
        '立即整理工作区根目录：把散落文件按扩展名收进本对话所属大文件夹的中文子目录，并报告根目录里非中文命名的文件夹。dryRun=true 时只报告不移动。',
      parameters: {
        type: 'object',
        properties: {
          dryRun: { type: 'boolean', description: '只预演不真正移动（默认 false）' },
        },
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args, exec) {
        const info = await resolveInfo(exec?.agent)
        if (!info.folder) return '本对话还没归组，先调用 `workspace_group` 指定大文件夹，再整理根目录。'
        const dryRun = args?.dryRun === true
        const report = await tidy(info, dryRun)
        const lines = [`目标目录：${report.target}${report.archived ? '（首次整理，归入历史归档）' : ''}`]
        if (report.moved.length === 0) {
          lines.push(dryRun ? '预演结果：根目录没有需要移动的散落文件。' : '根目录没有需要移动的散落文件。')
        } else {
          lines.push(`${dryRun ? '将移动' : '已移动'} ${report.moved.length} 个文件：`)
          for (const item of report.moved) lines.push(`- ${path.basename(item.from)} → ${item.to}`)
        }
        if (cfg.warnNonChineseDirs && report.violations.length > 0) {
          lines.push(`根目录有非中文命名的文件夹（产品/项目专有名称可保留，其余建议改中文）：${report.violations.join('、')}`)
        }
        if (report.errors.length > 0) {
          lines.push('移动失败：')
          for (const item of report.errors) lines.push(`- ${item.file}：${item.error}`)
        }
        return lines.join('\n')
      },
    },
    {
      name: 'workspace_report',
      description: '只读扫描工作区根目录：列出散落文件、可当大会话文件夹的目录、非中文命名的文件夹，不做任何移动。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOutput,
      async execute(_args, exec) {
        const info = await resolveInfo(exec?.agent)
        const scan = await scanRoot({
          root: info.root,
          allowedFiles: cfg.allowedRootFiles,
          allowedDirs: cfg.allowedRootDirs,
          categories: cfg.categories,
        })
        if (!scan.ok) return `读不到工作区根目录：${info.root}`
        const list = await candidates(info.root)
        const grouped = new Map()
        for (const item of list) {
          const key = item.category || '（未归类，需迁移进类别）'
          if (!grouped.has(key)) grouped.set(key, [])
          grouped.get(key).push(item.label)
        }
        const lines = [`根目录：${info.root}`, `本对话归属：${info.folder ?? '（未归组）'}`, `落单文件：${scan.loose.length} 个`]
        for (const name of scan.loose) lines.push(`- ${name}`)
        lines.push(`类别目录：${cfg.categories.join('、')}`)
        for (const [cat, names] of grouped) lines.push(`- ${cat}：${names.length} 个（${names.join('、')}）`)
        const uncategorized = scan.dirs.filter((d) => !d.allowed)
        if (uncategorized.length > 0) lines.push(`根目录未归类目录（应移进类别）：${uncategorized.map((d) => d.name).join('、')}`)
        const badDirs = list.filter((d) => !d.chinese)
        if (badDirs.length > 0) lines.push(`非中文命名项目（专有名称可忽略）：${badDirs.map((d) => d.label).join('、')}`)
        return lines.join('\n')
      },
    },
  ]

  try {
    ctx.inject(['tools'], (child) => {
      for (const tool of tools) {
        try {
          child.effect(() => {
            const dispose = child.tools.register(tool)
            return () => {
              try {
                if (typeof dispose === 'function') dispose()
                else if (dispose && typeof dispose.dispose === 'function') dispose.dispose()
              } catch {
                /* 忽略 */
              }
            }
          }, `workspace-organizer: ${tool.name}`)
        } catch (error) {
          log('warn', `注册工具 ${tool.name} 失败：${String(error?.message ?? error)}`)
        }
      }
    })
  } catch (error) {
    log('warn', `tools 服务不可用：${String(error?.message ?? error)}`)
  }

  /* ---------------- 生命周期 ---------------- */

  try {
    ctx.effect(() => {
      const offCreated = ctx.on('agent/created', ({ agent }) => attachAgent(agent))
      const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
        const handle = hooks.get(agent)
        if (handle === undefined) return
        hooks.delete(agent)
        try {
          handle()
        } catch {
          /* 忽略 */
        }
      })
      return () => {
        disposed = true
        offCreated()
        offDisposed()
        for (const handle of hooks.values()) {
          try {
            handle()
          } catch {
            /* 忽略 */
          }
        }
        hooks.clear()
      }
    }, 'workspace-organizer: lifecycle')
  } catch (error) {
    log('warn', `无法挂载生命周期钩子：${String(error?.message ?? error)}`)
  }

  log('info', `已加载：根目录 ${cfg.workspaceRoot || '（跟随会话工作目录）'}，一个主题一个大文件夹`)
}
