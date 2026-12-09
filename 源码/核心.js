/**
 * 工作区整理 · 核心逻辑（纯 Node，无第三方依赖）
 *
 * 模型（用户要求）：
 *  1. 根目录只放「大会话文件夹」——一个主题/项目一个，名字由模型自拟（中文）；
 *  2. 一个大会话里的所有对话（会话）都写进同一个大文件夹；
 *  3. 大文件夹内部按功能再分子目录，名字中文，用到才建，不预建空目录；
 *  4. 根目录不允许出现散落文件；散件按扩展名收进所属大文件夹的分类子目录。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** 自动整理散落文件时的分类落点（用到哪个才建哪个），也是给模型的命名参考 */
export const SUGGESTED_FOLDERS = ['文档', '数据', '脚本', '图片', '音视频', '压缩包', '临时', '其他']

/** 项目类别目录（根目录第一层）：项目大文件夹放在类别目录里面，不再直接摊在根目录 */
export const DEFAULT_CATEGORIES = ['软件设计', '工程开发', '课程大作业', '文档']

/** 根目录允许长期存在的目录（不是散落物，也不参与「该归到哪个大会话」的判断） */
export const DEFAULT_ALLOWED_DIRS = ['对话记录', '历史归档', '插件', 'node_modules', '.git', '.dsh']

/** 根目录允许长期存在的文件（默认只放总览） */
export const DEFAULT_ALLOWED_FILES = ['工作区总览.md']

/** 扩展名 → 子目录 */
export const CLASSIFY_RULES = [
  ['文档', ['.md', '.markdown', '.txt', '.rtf', '.doc', '.docx', '.pdf', '.odt', '.ppt', '.pptx', '.xls', '.xlsx', '.epub', '.tex', '.hwp']],
  ['数据', ['.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.toml', '.ini', '.sql', '.db', '.sqlite', '.sqlite3', '.parquet', '.npy', '.npz', '.mat', '.log', '.dat', '.bin']],
  ['脚本', ['.py', '.js', '.mjs', '.cjs', '.ts', '.ps1', '.psm1', '.bat', '.cmd', '.sh', '.m', '.r', '.jl', '.lua', '.vb', '.vbs', '.ipynb', '.ahk', '.php', '.rb', '.go', '.rs', '.c', '.cpp', '.h', '.java', '.cs']],
  ['图片', ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.tif', '.tiff', '.heic', '.avif', '.psd', '.raw']],
  ['音视频', ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.wav', '.mp3', '.flac', '.m4a', '.ogg', '.aac', '.wmv', '.flv', '.m4v']],
  ['压缩包', ['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst']],
]

/** 判断字符串里是否含中日韩统一表意文字 */
export function hasChinese(text) {
  return /[\u4e00-\u9fff]/.test(String(text ?? ''))
}

/** 清洗成安全的文件夹名：去掉非法字符、压缩空白、去掉结尾的点 */
export function sanitizeFolderName(raw, maxLength = 60) {
  let name = String(raw ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  if (name.length > maxLength) name = name.slice(0, maxLength).trim()
  return name
}

/** 允许 `项目/子目录` 这种相对路径形式，逐段清洗 */
export function sanitizeRelativeFolder(raw) {
  const segments = String(raw ?? '')
    .split(/[\\/]+/)
    .map((segment) => sanitizeFolderName(segment, 40))
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
  return segments.join('/')
}

/** 按扩展名决定归属子目录 */
export function classify(fileName, extraRules = []) {
  const ext = path.extname(String(fileName ?? '')).toLowerCase()
  for (const [folder, exts] of extraRules) {
    if (Array.isArray(exts) && exts.includes(ext)) return folder
  }
  for (const [folder, exts] of CLASSIFY_RULES) {
    if (exts.includes(ext)) return folder
  }
  return '其他'
}

/** 本地日期 YYYY-MM-DD */
export function localDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function timestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${localDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

async function exists(target) {
  try {
    await fs.stat(target)
    return true
  } catch {
    return false
  }
}

export async function isDir(target) {
  try {
    return (await fs.stat(target)).isDirectory()
  } catch {
    return false
  }
}

export async function isFile(target) {
  try {
    return (await fs.stat(target)).isFile()
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ *
 * 记录文件：profile 目录下，记录「根目录 → 会话 → 大会话文件夹」以及首次整理状态
 * ------------------------------------------------------------------ */

function defaultStorePath() {
  const base = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh')
  return path.join(base, '.workspace-organizer', 'folders.json')
}

export function createStore(file = defaultStorePath()) {
  let data = null
  let queue = Promise.resolve()

  async function load() {
    if (data) return data
    try {
      data = JSON.parse(await fs.readFile(file, 'utf8'))
      if (!data || typeof data !== 'object') data = {}
    } catch {
      data = {}
    }
    data.roots ??= {}
    return data
  }

  function save() {
    queue = queue.then(async () => {
      try {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf8')
      } catch {
        /* 记录文件写不进去不影响主流程 */
      }
    })
    return queue
  }

  return {
    file,
    async record(root) {
      const all = await load()
      const rec = (all.roots[root] ??= { 会话: {}, 首次整理: false, 基线目录: null })
      rec.会话 ??= {}
      return rec
    },
    save,
    async flush() {
      await queue
    },
  }
}

/* ------------------------------------------------------------------ *
 * 大会话文件夹
 * ------------------------------------------------------------------ */

async function writeBigReadme(folder, info) {
  const target = path.join(folder, '说明.md')
  if (await exists(target)) return
  const lines = [
    `# ${info.name}`,
    '',
    `- 建立时间：${timestamp()}`,
    `- 归属会话：${(info.sessions ?? []).map((id) => `\`${id}\``).join('、') || '（暂无）'}`,
    '',
    '## 这个文件夹是干什么的',
    '',
    '**一个主题 / 项目 = 一个大文件夹**，放在类别目录（`软件设计/`、`工程开发/`、`课程大作业/`、`文档/` 等）下面：属于这个主题的所有对话，产出都写在这里，不再往工作区根目录新开文件夹。',
    '',
    '## 目录怎么分',
    '',
    '**子目录不固定**：按实际产出的东西来建，名字用中文、一看就懂（`上机报告`、`参数表`、`现场照片`、`实验数据` 都行），不建空目录。',
    '',
    '需要按扩展名归置时，这些是默认落点（用到才建）：',
    '',
    `| 子目录 | 放什么 |`,
    `| --- | --- |`,
    `| 文档 | Word / PDF / PPT / Excel / Markdown 等成品文档 |`,
    `| 数据 | csv、json、数据库、日志、实验数据 |`,
    `| 脚本 | .py / .js / .ps1 / .m 等源码与自动化脚本 |`,
    `| 图片 | 截图、示意图、照片 |`,
    `| 音视频 | 录屏、录音、视频素材 |`,
    `| 压缩包 | zip / 7z / rar 等打包件 |`,
    `| 临时 | 中间产物，交付前请清理 |`,
    `| 其他 | 以上都不属于的东西 |`,
    '',
    '> 工作区根目录不允许出现散落文件；「工作区整理」插件每轮开始前会把根目录散件按上表收进本文件夹。',
    '',
  ]
  await fs.writeFile(target, lines.join('\n'), 'utf8')
}

/**
 * 取得（必要时创建）大会话文件夹。name 可含 `/` 表示下级目录。
 * 默认不写「说明.md」——纯对话不该因为建过目录就留下一个空壳文件夹。
 * @returns {{folder:string, name:string, created:boolean}}
 */
export async function resolveBigFolder({ root, name, category = '', writeReadme = false, ensure = true }) {
  let clean = sanitizeRelativeFolder(name)
  if (!clean) throw new Error('大会话文件夹名不能为空')
  if (category && !clean.includes('/')) {
    const cat = sanitizeRelativeFolder(category)
    if (!cat) throw new Error('类别名不合法')
    clean = `${cat}/${clean}`
  }

  const folder = path.join(root, ...clean.split('/'))
  const created = !(await isDir(folder))
  if (created && ensure) {
    await fs.mkdir(folder, { recursive: true })
    if (writeReadme) await writeBigReadme(folder, { name: clean })
  }
  return { folder, name: clean, created }
}

/**
 * 重命名大会话文件夹：改名 + 同步所有指向旧名的会话归属 + 记别名，旧名以后还能对上新名。
 * @returns {{from:string,to:string,folder:string,changed:string[]}}
 */
export async function renameBigFolder({ root, store, sessionId, from, to }) {
  const cleanFrom = sanitizeRelativeFolder(from)
  const cleanTo = sanitizeRelativeFolder(to)
  if (!cleanFrom) throw new Error('原文件夹名为空')
  if (!cleanTo) throw new Error('新文件夹名不合法')
  if (cleanFrom === cleanTo) throw new Error('新旧名字一样，不需要改名')
  const src = path.join(root, ...cleanFrom.split('/'))
  const dst = path.join(root, ...cleanTo.split('/'))
  if (!(await isDir(src))) throw new Error(`找不到原文件夹：${src}`)
  if (await isDir(dst)) throw new Error(`目标已存在：${dst}；如果它们其实是同一个主题，直接 workspace_group({ name: "${cleanTo}" }) 复用，不要覆盖`)
  await fs.mkdir(path.dirname(dst), { recursive: true })
  await fs.rename(src, dst)
  const rec = await store.record(root)
  const changed = []
  for (const [sid, value] of Object.entries(rec.会话 ?? {})) {
    if (value === cleanFrom) {
      rec.会话[sid] = cleanTo
      changed.push(sid)
    }
  }
  rec.改名记录 ??= []
  rec.改名记录.push({ 旧名: cleanFrom, 新名: cleanTo, 时间: timestamp(), 会话: sessionId ?? null })
  rec.别名 ??= {}
  rec.别名[cleanFrom] = cleanTo
  rec.别名[cleanTo] = cleanTo
  await store.save()
  return { from: cleanFrom, to: cleanTo, folder: dst, changed }
}

/** 旧名 → 现名（改过名的大文件夹），没改过返回 null */
export async function aliasOf({ root, name, store }) {
  const rec = await store.record(root)
  const mapped = rec.别名?.[String(name ?? '')]
  if (!mapped) return null
  if (!(await isDir(path.join(root, ...String(mapped).split('/'))))) return null
  return mapped
}

/** 记录会话 → 大会话文件夹的归属 */
export async function bindSession({ root, sessionId, name, store }) {
  const rec = await store.record(root)
  rec.会话[sessionId] = name
  await store.save()
  return name
}

/** 查会话的归属；目录已被删掉时返回 null */
export async function bindingOf({ root, sessionId, store }) {
  const rec = await store.record(root)
  const name = rec.会话[sessionId]
  if (!name) return null
  if (!(await isDir(path.join(root, ...String(name).split('/'))))) return null
  return name
}

/**
 * 列出工作区里可当大会话文件夹用的目录。
 * 类别目录（如 `软件设计/`）下的子目录都算；根目录里没归类的旧目录也算（category 为空，提示迁移）。
 * @returns {Array<{name:string, label:string, category:string, chinese:boolean}>}
 */
export async function listBigFolders({ root, categories = DEFAULT_CATEGORIES, allowedDirs = DEFAULT_ALLOWED_DIRS }) {
  const allow = new Set(allowedDirs)
  const cats = new Set(categories)
  const result = []
  let entries = []
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (cats.has(entry.name)) {
      let children = []
      try {
        children = await fs.readdir(path.join(root, entry.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of children) {
        if (!child.isDirectory() || child.name.startsWith('.')) continue
        result.push({ name: `${entry.name}/${child.name}`, label: child.name, category: entry.name, chinese: hasChinese(child.name) })
      }
      continue
    }
    if (allow.has(entry.name)) continue
    result.push({ name: entry.name, label: entry.name, category: '', chinese: hasChinese(entry.name) })
  }
  return result.sort((a, b) => `${a.category}/${a.label}`.localeCompare(`${b.category}/${b.label}`, 'zh-Hans-CN'))
}

/* ------------------------------------------------------------------ *
 * 根目录整理
 * ------------------------------------------------------------------ */
async function uniqueDest(dir, name) {
  const ext = path.extname(name)
  const base = name.slice(0, name.length - ext.length)
  let candidate = path.join(dir, name)
  let i = 2
  while (await exists(candidate)) {
    candidate = path.join(dir, `${base} (${i++})${ext}`)
  }
  return candidate
}

async function moveFile(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true })
  try {
    await fs.rename(src, dest)
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      await fs.copyFile(src, dest)
      await fs.unlink(src)
    } else {
      throw error
    }
  }
}

/**
 * 整理工作区根目录：散落文件 → 所属大会话文件夹的分类子目录。
 * @returns {{moved:[{from:string,to:string}], errors:[{file:string,error:string}], violations:string[], target:string, archived:boolean}}
 */
export async function tidyRoot(options) {
  const {
    root,
    folder,
    store,
    allowedFiles = DEFAULT_ALLOWED_FILES,
    allowedDirs = DEFAULT_ALLOWED_DIRS,
    categories = DEFAULT_CATEGORIES,
    historyFolder = '历史归档',
    archiveFirstRun = true,
    extraRules = [],
    dryRun = false,
  } = options

  const rec = await store.record(root)
  const allowFiles = new Set(allowedFiles)
  const allowDirs = new Set(allowedDirs)
  const cats = new Set(categories)
  const firstRun = !rec.首次整理
  const archived = firstRun && archiveFirstRun
  const target = archived ? path.join(root, historyFolder) : folder

  const moved = []
  const errors = []
  const violations = []
  const dirs = []
  let entries = []
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    return { moved, errors: [{ file: root, error: String(error?.message ?? error) }], violations, target, archived }
  }

  for (const entry of entries) {
    const name = entry.name
    if (name.startsWith('.')) continue
    const full = path.join(root, name)

    if (entry.isDirectory()) {
      dirs.push(name)
      if (allowDirs.has(name) || cats.has(name)) continue
      const baseline = rec.基线目录
      const known = Array.isArray(baseline) && baseline.includes(name)
      if (!known && !hasChinese(name)) {
        violations.push(name)
      }
      continue
    }
    if (!entry.isFile()) continue
    if (allowFiles.has(name)) continue

    const sub = classify(name, extraRules)
    const destDir = path.join(target, sub)
    try {
      if (dryRun) {
        moved.push({ from: full, to: path.join(destDir, name) })
        continue
      }
      const dest = await uniqueDest(destDir, name)
      await moveFile(full, dest)
      moved.push({ from: full, to: dest })
    } catch (error) {
      errors.push({ file: name, error: String(error?.message ?? error) })
    }
  }

  if (!dryRun) {
    if (!Array.isArray(rec.基线目录)) rec.基线目录 = dirs
    rec.首次整理 = true
    await store.save()
  }

  return { moved, errors, violations, target, archived }
}

/** 只扫描不改动，用于报告 */
export async function scanRoot(options) {
  const {
    root,
    allowedFiles = DEFAULT_ALLOWED_FILES,
    allowedDirs = DEFAULT_ALLOWED_DIRS,
    categories = DEFAULT_CATEGORIES,
  } = options
  const allowFiles = new Set(allowedFiles)
  const allowDirs = new Set(allowedDirs)
  const cats = new Set(categories)
  const loose = []
  const dirs = []
  let entries = []
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return { loose, dirs, ok: false }
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.isDirectory()) {
      const category = cats.has(entry.name)
      dirs.push({ name: entry.name, category, allowed: allowDirs.has(entry.name) || category, chinese: hasChinese(entry.name) })
      continue
    }
    if (!entry.isFile()) continue
    if (allowFiles.has(entry.name)) continue
    loose.push(entry.name)
  }
  return { loose, dirs, ok: true }
}
