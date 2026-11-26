// dsh-selfheal · 自愈医院（插件版）
// 只读体检：DRoot / 插件挂载 / 最近日志 / 会话目录，一次问清，给修法。
// 不写任何配置、不改任何插件的状态；想看报告就跑工具，不用它自己动手。

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-selfheal'
export const inject = ['tools']

const MAX_LOG_LINES = 400
const MAX_FINDINGS = 5
/** 每天几点跑一次夜巡（24 小时制，本地时间） */
const DEFAULT_DAILY_AT = '18:30'

/** 可能是数据根的目录（DSH 允许自定义数据根，所以多试几个） */
function rootCandidates(explicit) {
  const list = []
  if (typeof explicit === 'string' && explicit.trim()) list.push(explicit.trim())
  for (const key of ['DSH_DATA_ROOT', 'DSH_HOME', 'DSH_PROFILE_ROOT']) {
    const value = process.env[key]
    if (value && value.trim()) list.push(value.trim())
  }
  const home = homedir()
  list.push(join(home, '.dsh'), join(home, '.deepseek', 'dsh-data'))
  const appData = process.env.APPDATA
  if (appData) list.push(join(appData, '@deepseek-ai', 'dsh-desktop'))
  return list
}

function looksLikeRoot(dir) {
  try {
    return existsSync(join(dir, 'profiles')) || existsSync(join(dir, 'profiles', 'desktop'))
  } catch {
    return false
  }
}

function pickRoot(explicit) {
  for (const dir of rootCandidates(explicit)) {
    if (looksLikeRoot(dir)) return dir
  }
  return undefined
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

function tailLines(path, limit) {
  const text = readFileSync(path, 'utf8')
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  return lines.slice(-limit)
}

/** 1) 数据根 + 桌面 profile */
function checkRoot(root) {
  if (!root) {
    return {
      ok: false,
      detail: '没找到 DSH 数据根（找过 DSH_DATA_ROOT、~/.dsh、%APPDATA%\\@deepseek-ai\\dsh-desktop）。',
      advice: '在工具里传 root 参数，指到有 profiles 目录的那一层。',
    }
  }
  const profile = join(root, 'profiles', 'desktop')
  if (!existsSync(profile)) {
    return { ok: false, detail: `数据根在 ${root}，但里面没有 profiles\\desktop。`, advice: '确认这是 DSH 的数据根，不是安装目录。' }
  }
  const pkg = readJson(join(profile, 'package.json'))
  if (!pkg) {
    return { ok: false, detail: `${profile}\\package.json 读不出来（不是合法 JSON，或没有权限）。`, advice: '这份 profile 的清单坏了，先从备份\\.dsh-undo 或 profile-backup 里换回来。' }
  }
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  return { ok: true, detail: `数据根 ${root}，profile 清单可读，登记 ${bundles.length} 个 bundle。`, profile, pkg, bundles }
}

/** 2) 装着的插件：补丁文件在不在、入口文件在不在 */
function checkPlugins(profile) {
  const modules = join(profile, 'node_modules')
  if (!existsSync(modules)) return { ok: true, detail: '没装第三方插件（node_modules 还没有）。' }
  const broken = []
  let total = 0
  const inspect = (dir, label) => {
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) return
    const meta = readJson(pkgPath)
    const patch = meta?.dsh?.bundle?.patch
    if (!patch) return
    total += 1
    if (!existsSync(join(dir, patch))) broken.push(`${label}（缺 ${patch}）`)
    const main = typeof meta?.main === 'string' ? meta.main : undefined
    if (main && !existsSync(join(dir, main))) broken.push(`${label}（入口 ${main} 不在）`)
  }
  let top
  try {
    top = readdirSync(modules, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
  } catch {
    return { ok: false, detail: `读不了 ${modules}。`, advice: '检查目录权限，或把 node_modules 复制一份再试。' }
  }
  for (const entry of top) {
    if (entry.name.startsWith('@')) {
      const scopeDir = join(modules, entry.name)
      let children = []
      try {
        children = readdirSync(scopeDir, { withFileTypes: true }).filter((child) => child.isDirectory())
      } catch {
        continue
      }
      for (const child of children) inspect(join(scopeDir, child.name), `${entry.name}/${child.name}`)
      continue
    }
    inspect(join(modules, entry.name), entry.name)
  }
  if (broken.length > 0) {
    return { ok: false, detail: `${total} 个插件里 ${broken.length} 处文件缺：${broken.slice(0, 6).join('；')}`, advice: '这几件要么重装，要么先 disable，别让它们在启动时抛错。' }
  }
  return { ok: true, detail: `${total} 个带补丁的插件，入口与 cordis.patch.yml 都在。` }
}

/**
 * 3) 装上了但没挂起来：清单登记的 bundle 在不在 node_modules 里，
 * 最近一次启动有没有加载失败的记录。光看文件在不在，查不出这一类。
 */
function checkMount(profile, root, bundles) {
  const modules = join(profile, 'node_modules')
  // @deepseek-ai/* 是随 DSH 一起发的内置包，不在 profile 的 node_modules 里，别误报
  const builtin = bundles.filter((name) => name.startsWith('@deepseek-ai/'))
  const installed = bundles.filter((name) => !name.startsWith('@deepseek-ai/'))
  const missing = []
  for (const name of installed) {
    if (!existsSync(join(modules, name, 'package.json'))) missing.push(`${name}（清单登记了，node_modules 里没有）`)
  }
  const found = newestLog(root)
  let bootErrors = []
  if (found.path) {
    try {
      bootErrors = tailLines(found.path, MAX_LOG_LINES).filter((line) =>
        /(failed to load|must declare output|did not finish starting|Cannot find package|ERR_MODULE_NOT_FOUND|plugin .{0,80}failed|failed to apply)/i.test(line.trim()),
      )
    } catch {
      /* 读不到日志就不判这一项 */
    }
  }
  if (missing.length === 0 && bootErrors.length === 0) {
    return {
      ok: true,
      detail: `清单登记 ${bundles.length} 个 bundle（其中 ${builtin.length} 个随 DSH 自带、${installed.length} 个装在 profile 里），最近日志里没有加载失败。`,
    }
  }
  const parts = []
  if (missing.length > 0) parts.push(`${missing.length} 个登记了却没装：${missing.slice(0, 4).join('；')}`)
  if (bootErrors.length > 0) {
    const unique = [...new Set(bootErrors.map((line) => line.trim().slice(0, 200)))]
    parts.push(`最近日志里 ${bootErrors.length} 行像加载失败：${unique.slice(0, 3).join(' ⏎ ')}`)
  }
  return {
    ok: false,
    detail: parts.join('；'),
    advice: '登记的包不在就先重装它；日志里点名哪个插件失败，先 disable 那一个，重启再体检。',
  }
}

/** 日志目录可能在哪儿：Windows / macOS / Linux 各一套，DSH_LOG_DIR 可以盖掉 */
function logCandidates(root) {
  const list = []
  const env = process.env.DSH_LOG_DIR
  if (env && env.trim()) list.push(env.trim())
  const appData = process.env.APPDATA
  if (appData) list.push(join(appData, '@deepseek-ai', 'dsh-desktop', 'logs'))
  const home = homedir()
  if (process.platform === 'darwin') list.push(join(home, 'Library', 'Logs', '@deepseek-ai', 'dsh-desktop'))
  if (process.platform !== 'win32') list.push(join(home, '.config', '@deepseek-ai', 'dsh-desktop', 'logs'))
  if (root) list.push(join(root, 'logs'))
  return list
}

function findLogDir(root) {
  for (const dir of logCandidates(root)) {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) return dir
    } catch {
      /* 读不了就换下一个 */
    }
  }
  return undefined
}

/** 最新一份日志：找到返回路径，找不到返回 note，读不了返回 error */
function newestLog(root) {
  const dir = findLogDir(root)
  if (!dir) return { dir: undefined, path: undefined, note: `没找到日志目录（找过 ${logCandidates(root).join('、')}）` }
  let files
  try {
    files = readdirSync(dir).filter((file) => file.endsWith('.log')).map((file) => join(dir, file))
  } catch {
    return { dir, path: undefined, error: `读不了日志目录 ${dir}。` }
  }
  if (files.length === 0) return { dir, path: undefined, note: `日志目录空着（${dir}）` }
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return { dir, path: files[0] }
}

/** 4) 最近的日志：只挑“像崩了”的行 */
function checkLogs(root) {
  const found = newestLog(root)
  if (found.error) return { ok: false, detail: found.error, advice: '确认 DSH 进程还活着，日志是被写住的。' }
  if (!found.path) return { ok: true, detail: `${found.note}，跳过。` }
  const newest = found.path
  let lines
  try {
    lines = tailLines(newest, MAX_LOG_LINES)
  } catch {
    return { ok: false, detail: `读不了最新的日志 ${newest}。`, advice: '文件可能正被占用，稍后再试。' }
  }
  const bad = lines.filter((line) => {
    const text = line.trim()
    // 日志里的分隔线、小标题不是错（`--- error ---` 这种）
    if (/^-{2,}.*-{2,}$/.test(text)) return false
    return /(unhandled|uncaught|fatal|TypeError|ReferenceError|SyntaxError|RangeError|is not a function|is not iterable|Cannot read propert|ERR_[A-Z_]+|Error:)/.test(text)
  })
  if (bad.length === 0) return { ok: true, detail: `最新日志 ${newest.split(/[\\/]/).pop()} 最近 ${lines.length} 行里没有崩溃字样。` }
  const unique = [...new Set(bad.map((line) => line.trim().slice(0, 240)))]
  // 关窗退出时 DSH 会记一条 renderer exited: killed，这是正常收尾，不是病
  if (unique.every((line) => /Desktop renderer exited/i.test(line))) {
    return { ok: true, detail: `最新日志里有 ${bad.length} 行出自上次关窗（renderer exited），属正常收尾。` }
  }
  return {
    ok: false,
    detail: `最新日志里有 ${bad.length} 行像出错，头几条：${unique.filter((line) => !/Desktop renderer exited/i.test(line)).slice(0, MAX_FINDINGS).join(' ⏎ ')}`,
    advice: '先看这几行前面的插件名；插件抛错就先 disable 它，重启再确认。',
  }
}

/** 4) 会话目录：有没有写坏的文件 */
function checkSessions(root) {
  const sessions = join(root, 'sessions')
  if (!existsSync(sessions)) return { ok: true, detail: '还没有会话目录。' }
  let dirs
  try {
    dirs = readdirSync(sessions, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return { ok: false, detail: `读不了 ${sessions}。`, advice: '检查权限。' }
  }
  let newest
  for (const dir of dirs) {
    const file = join(sessions, dir.name)
    try {
      const info = statSync(file)
      if (!newest || info.mtimeMs > newest.mtimeMs) newest = { name: dir.name, mtimeMs: info.mtimeMs, empty: readdirSync(file).length === 0 }
    } catch {
      /* 单个目录读不了不算有病 */
    }
  }
  const empty = dirs.filter((dir) => {
    try {
      return readdirSync(join(sessions, dir.name)).length === 0
    } catch {
      return false
    }
  }).length
  return {
    ok: true,
    detail: `${dirs.length} 个会话目录${newest ? `，最近动过的是 ${newest.name}` : ''}${empty > 0 ? `，其中 ${empty} 个是空的` : ''}。`,
  }
}

function collect(args = {}) {
  const root = pickRoot(args.root)
  const checks = []
  const first = checkRoot(root)
  checks.push({ id: 'root', title: '数据根', ok: first.ok, detail: first.detail, advice: first.advice })
  if (first.ok) {
    checks.push({ id: 'plugins', title: '插件文件', ...checkPlugins(first.profile) })
    checks.push({ id: 'mount', title: '插件挂载', ...checkMount(first.profile, root, first.bundles) })
    checks.push({ id: 'logs', title: '最近日志', ...checkLogs(root) })
    checks.push({ id: 'sessions', title: '会话目录', ...checkSessions(root) })
  }
  const sick = checks.filter((check) => !check.ok)
  return {
    ok: sick.length === 0,
    root: root ?? '(没找到)',
    sick: sick.length,
    checks,
    summary: sick.length === 0 ? '各项都正常。' : `${sick.length} 项要处理：${sick.map((check) => check.title).join('、')}。`,
  }
}

/** 解析 "HH:MM"（也认中文冒号）；写错了退回默认 18:30 */
function parseDailyAt(value) {
  const match = /^(\d{1,2})\s*[:：]\s*(\d{2})$/.exec(typeof value === 'string' ? value.trim() : '')
  if (match) {
    const hour = Number(match[1])
    const minute = Number(match[2])
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute, text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` }
    }
  }
  return { hour: 18, minute: 30, text: DEFAULT_DAILY_AT }
}

/** 距离下一个 hour:minute 还有多少毫秒（今天已过就排到明天） */
function msUntil(hour, minute, now = new Date()) {
  const next = new Date(now.getTime())
  next.setHours(hour, minute, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next.getTime() - now.getTime()
}

function formatReport(report) {
  const lines = [`体检结果：${report.summary}（数据根 ${report.root}）`]
  for (const check of report.checks) {
    lines.push(`${check.ok ? '✅' : '❌'} ${check.title}：${check.detail}`)
    if (!check.ok && check.advice) lines.push(`   → ${check.advice}`)
  }
  return lines
}

/**
 * 夜巡：跑一遍体检，把结果写进数据根的 selfheal 目录。
 * 一切正常只更新 夜巡报告.md；有毛病才多写一份 急件.txt，让人一眼看见。
 */
function runNightly(report, root, dirName) {
  if (!root) return { written: false }
  const dir = join(root, dirName)
  try {
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
    const body = [`# 夜巡报告`, ``, `时间：${stamp}`, `结论：${report.ok ? '正常' : report.summary}`, ``, ...formatReport(report).map((line) => `- ${line}`), ``].join('\n')
    writeFileSync(join(dir, '夜巡报告.md'), body, 'utf8')
    appendFileSync(join(dir, '夜巡记录.log'), `${stamp} ${report.ok ? 'OK' : 'SICK'} ${report.summary}\n`, 'utf8')
    if (!report.ok) writeFileSync(join(dir, '急件.txt'), `${stamp}\n${formatReport(report).join('\n')}\n`, 'utf8')
    else if (existsSync(join(dir, '急件.txt'))) writeFileSync(join(dir, '急件.txt'), '', 'utf8')
    return { written: true, dir }
  } catch {
    return { written: false }
  }
}

/** 给自测用（不影响运行时） */
export const __internals = { parseDailyAt, msUntil, runNightly, collect }

export const apply = (ctx, config = {}) => {
  const disposers = []

  disposers.push(
    ctx.tools.register({      name: 'selfheal_check',
      description:
        '自愈体检：一次查完 DSH 数据根、插件文件、插件挂载（装了却没挂起来）、最近日志、会话目录，返回哪一项有病和怎么修。只读，不改任何配置。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: 'DSH 数据根（有 profiles 目录的那一层）；不填就自动找' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', description: '各项是否都正常' },
            report: { type: 'string', description: '给人看的体检报告全文' },
          },
          required: ['ok', 'report'],
        },
        render(_args, value) {
          return [{ type: 'text', text: String(value?.report ?? '') }]
        },
      },
      async execute(args) {
        const report = collect(args ?? {})
        return { ok: report.ok, report: formatReport(report).join('\n') }
      },
    }),
  )

  // 每天一次夜巡：默认 18:30（本地时间），config.dailyAt 可改，config.nightly = false 可关
  const daily = parseDailyAt(config?.dailyAt ?? DEFAULT_DAILY_AT)
  const dirName = typeof config?.dirName === 'string' && config.dirName.trim() ? config.dirName.trim() : join('.dsh', '工作区', 'selfheal')

  // 夜巡查出过问题的话，下次开 DSH 时在系统提示里吭一声（读的是上次留下的 急件.txt）
  try {
    const root = pickRoot(config?.root)
    if (root) {
      const alertPath = join(root, dirName, '急件.txt')
      if (existsSync(alertPath)) {
        const alert = readFileSync(alertPath, 'utf8').trim()
        if (alert) {
          const section = ctx.systemPrompt?.section?.({
            name: 'selfheal-nightly',
            order: 2100,
            text: `【自愈医院·夜巡】上次巡检查出问题：\n${alert.slice(0, 1200)}\n先按上面的提示处理；想复查就跑 selfheal_check。`,
          })
          if (typeof section === 'function') disposers.push(section)
        }
      }
    }
  } catch {
    /* 没有 systemPrompt 服务也不影响体检本身 */
  }

  if (config?.nightly !== false) {
    let timer
    const arm = () => {
      timer = setTimeout(() => {
        try {
          const root = pickRoot(config?.root)
          const report = collect({ root })
          runNightly(report, root, dirName)
          if (!report.ok) ctx.logger?.warn?.(`selfheal: 夜巡查出 ${report.sick} 项问题，报告在 ${join(root ?? '', dirName)}`)
        } catch {
          /* 夜巡自己不许把 DSH 拖下水 */
        }
        arm()
      }, msUntil(daily.hour, daily.minute))
      if (timer && typeof timer.unref === 'function') timer.unref()
    }
    arm()
    disposers.push(() => clearTimeout(timer))
  }

  return () => {
    for (const dispose of disposers) dispose()
  }
}
