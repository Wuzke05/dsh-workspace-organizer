/**
 * 冒烟测试：不依赖 DSH 运行时，直接验证核心目录逻辑与插件挂载面。
 * 运行：node test/smoke.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readdir, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmp = await mkdtemp(path.join(os.tmpdir(), 'wso-test-'))
process.env.DSH_PROFILE_DIR = path.join(tmp, '.dsh-home')

const core = await import('../源码/核心.js')
const entry = await import('../源码/入口.js')

const root = path.join(tmp, '工作区')
// 与插件内部 createStore() 的默认路径保持一致，才能共享同一份归属记录
const store = core.createStore(path.join(tmp, '.dsh-home', '.workspace-organizer', 'folders.json'))

async function seed() {
  await mkdir(root, { recursive: true })
  for (const dir of ['软件设计', '工程开发', '文档', '对话记录']) {
    await mkdir(path.join(root, dir), { recursive: true })
  }
  await writeFile(path.join(root, '说明.md'), '# 散件')
  await writeFile(path.join(root, '数据.csv'), 'a,b\n1,2\n')
  await writeFile(path.join(root, '截图.png'), 'x')
}

try {
  await seed()

  /* 1. 建大文件夹（两级结构） */
  const created = await core.resolveBigFolder({ root, name: '农机配图方案', category: '工程开发' })
  assert.equal(created.created, true)
  assert.equal(created.name, '工程开发/农机配图方案')
  assert.equal(existsSync(created.folder), true)

  /* 2. 归组 + 首次整理：散件按扩展名进分类子目录 */
  await core.bindSession({ root, sessionId: 'sess-1', name: created.name, store })
  const tidy = await core.tidyRoot({
    root,
    folder: created.folder,
    store,
    categories: core.DEFAULT_CATEGORIES,
    allowedDirs: core.DEFAULT_ALLOWED_DIRS,
    archiveFirstRun: false,
  })
  assert.equal(tidy.moved.length, 3, `应移动 3 个散件，实际 ${tidy.moved.length}`)
  const subs = (await readdir(created.folder, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort()
  assert.deepEqual(subs, ['数据', '文档', '图片'].sort())
  assert.equal(existsSync(path.join(created.folder, '文档', '说明.md')), true)
  assert.equal(existsSync(path.join(created.folder, '数据', '数据.csv')), true)

  /* 3. 改名：目录真改名 + 归属同步 + 旧名别名 */
  const renamed = await core.renameBigFolder({
    root,
    store,
    sessionId: 'sess-1',
    from: '工程开发/农机配图方案',
    to: '工程开发/农机配图方案-液压部分',
  })
  assert.equal(renamed.from, '工程开发/农机配图方案')
  assert.ok(renamed.changed.includes('sess-1'))
  assert.equal(existsSync(renamed.folder), true)
  assert.equal(existsSync(path.join(root, '工程开发', '农机配图方案')), false)
  const alias = await core.aliasOf({ root, name: '工程开发/农机配图方案', store })
  assert.equal(alias, '工程开发/农机配图方案-液压部分')
  assert.equal(await core.bindingOf({ root, sessionId: 'sess-1', store }), '工程开发/农机配图方案-液压部分')

  /* 4. 列表与只读扫描 */
  const list = await core.listBigFolders({ root, categories: core.DEFAULT_CATEGORIES, allowedDirs: core.DEFAULT_ALLOWED_DIRS })
  const labels = list.map((d) => d.name)
  assert.ok(labels.includes('工程开发/农机配图方案-液压部分'), `列表里应有新名字：${labels.join(',')}`)
  const scan = await core.scanRoot({ root, categories: core.DEFAULT_CATEGORIES, allowedDirs: core.DEFAULT_ALLOWED_DIRS })
  assert.equal(scan.ok, true)
  assert.equal(scan.loose.length, 0, `根目录不应再有散件：${scan.loose.join(',')}`)

  /* 5. 插件挂载面：工具注册 + 系统提示注入 */
  const tools = new Map()
  const handlers = new Map()
  const child = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    effect(fn) {
      return fn()
    },
    on() {
      return () => {}
    },
    get() {
      return undefined
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get() {
      return undefined
    },
    inject(_deps, callback) {
      callback(child)
    },
  }
  entry.apply(ctx, { workspaceRoot: root })
  assert.deepEqual(
    [...tools.keys()].sort(),
    ['workspace_folder', 'workspace_group', 'workspace_rename', 'workspace_report', 'workspace_tidy'],
  )

  const assemble = handlers.get('system-prompt/assemble')
  assert.equal(typeof assemble, 'function', '应注册 system-prompt/assemble')

  // 已在核心层把 sess-1 归到新名字，插件读取同一份记录文件
  await core.bindSession({ root, sessionId: 'sess-1', name: '工程开发/农机配图方案-液压部分', store })
  await store.flush()

  const bound = await assemble({ sections: [] }, { agent: { session: { id: 'sess-1', header: { workingDirectory: root } } } }, async () => ({ sections: [] }))
  const boundText = bound.sections.map((s) => s.text).join('\n')
  assert.ok(boundText.includes('工作区整理 · 大会话文件夹'), '已归组时应注入归属提示')
  assert.ok(boundText.includes('农机配图方案-液压部分'), '提示里应包含大文件夹名')

  const unbound = await assemble({ sections: [] }, { agent: { session: { id: 'sess-2', header: { workingDirectory: root } } } }, async () => ({ sections: [] }))
  const unboundText = unbound.sections.map((s) => s.text).join('\n')
  assert.ok(unboundText.includes('工作区整理 · 还没归组'), '未归组时应注入归组引导')

  /* 6. 日期/短码式命名会被工具拒绝 */
  const group = tools.get('workspace_group')
  const rejected = await group.execute(
    { name: '2026-11-16 测试', category: '软件设计' },
    { agent: { session: { id: 'sess-3', header: { workingDirectory: root } } } },
  )
  assert.match(rejected, /日期\/会话短码式的旧命名/)

  console.log('✔ 核心目录逻辑（建目录 / 整理 / 改名 / 别名 / 列表 / 扫描）通过')
  console.log('✔ 插件挂载面（5 个工具注册 + 已归组 / 未归组提示注入）通过')
  console.log('✔ 工具护栏（拒绝日期式命名）通过')
} finally {
  await rm(tmp, { recursive: true, force: true })
}
