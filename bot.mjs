#!/usr/bin/env node
/**
 * feishu-dsh-bot —— 飞书 ⇄ DeepSeek Harness 桥
 *
 * 手机飞书里给机器人发消息 → 长连接推给本机 → 起一个 `dsh headless` 子进程干活
 * → 把结果回发到飞书。工具执行、文件改动全部发生在这台电脑上。
 *
 * 用法：
 *   node bot.mjs                        启动桥（常驻）
 *   node bot.mjs --check                只做连通性自检（令牌 + 长连接），8 秒后退出
 *   node bot.mjs --dry-run "干活的内容"   不连飞书，直接跑一轮 dsh，打印事件
 *
 * 配置全部来自 .env（见 .env.example），环境变量优先。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import * as Lark from '@larksuiteoapi/node-sdk'

const BOT_DIR = path.dirname(fileURLToPath(import.meta.url))

// ─────────────────── profile：一台机器跑多个机器人 ───────────────────
// 每个机器人一个 profile：bots/<名字>/.env 放它自己的飞书应用凭据与工作目录，
// 状态/日志/锁落在 state/<名字>/，互不干扰。
// 不带 --bot 就是 default：沿用根 .env 与 state/（兼容原来的单机器人用法）。
const rawArgv = process.argv.slice(2)
let BOT_NAME = 'default'
const cliArgs = []
for (let i = 0; i < rawArgv.length; i++) {
  const a = rawArgv[i]
  if (a === '--bot' || a === '-b') {
    BOT_NAME = rawArgv[++i] ?? ''
    continue
  }
  cliArgs.push(a)
}
if (!/^[A-Za-z0-9_-]{1,32}$/.test(BOT_NAME)) {
  console.error(`无效的 bot 名字${BOT_NAME ? `：${BOT_NAME}` : ''}；只允许字母/数字/_/-，最长 32`)
  process.exit(1)
}
const IS_DEFAULT_BOT = BOT_NAME === 'default'
const ROOT_ENV = path.join(BOT_DIR, '.env')
const BOTS_ROOT = path.join(BOT_DIR, 'bots')
const CLAUDE_LARK_ENV = path.join(os.homedir(), '.claude', 'channels', 'lark', '.env')

const STATE_DIR = process.env.DSH_FEISHU_STATE_DIR
  ? path.resolve(process.env.DSH_FEISHU_STATE_DIR)
  : IS_DEFAULT_BOT
    ? path.join(BOT_DIR, 'state')
    : path.join(BOT_DIR, 'state', BOT_NAME)
const LOG_FILE = path.join(STATE_DIR, 'bot.log')
const STATE_FILE = path.join(STATE_DIR, 'state.json')
const LOCK_FILE = path.join(STATE_DIR, 'ws.lock')

// ───────────────────────────── 配置 ─────────────────────────────

/** 极简 .env 解析：KEY=VALUE，忽略注释与空行。只读，不碰 process.env。 */
function readEnvFile(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  const loaded = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    loaded[m[1]] = m[2]
      .replace(/^["'](.*)["']$/, '$1')
      .trim()
  }
  return loaded
}

/** 优先级：真实环境变量 > bots/<名字>/.env > 根 .env（共享默认值）。 */
const ENV_AT_START = { ...process.env }
/** 记录我们自己从 .env 注入的键，拉起子进程时必须剔掉，否则子进程会继承父进程的配置。 */
const INJECTED_KEYS = new Set()
function applyEnv(map) {
  for (const [k, v] of Object.entries(map)) {
    if (ENV_AT_START[k] === undefined) {
      process.env[k] = v
      INJECTED_KEYS.add(k)
    }
  }
}
function rootEnvForNamedBot() {
  // 命名 profile 不许继承根 .env 的飞书应用凭据：否则两个机器人会连同一个应用，
  // 长连接集群投递下消息会被随机分走。根 .env 只提供公共默认值（key、字数上限等）。
  const root = readEnvFile(ROOT_ENV)
  if (IS_DEFAULT_BOT) return root
  delete root.LARK_APP_ID
  delete root.LARK_APP_SECRET
  return root
}

applyEnv({
  ...rootEnvForNamedBot(),
  ...(IS_DEFAULT_BOT ? {} : readEnvFile(path.join(BOTS_ROOT, BOT_NAME, '.env'))),
})

// 只有 default 允许"借用" Claude channel 的凭据；别的 profile 必须自带应用，
// 否则多个 profile 会撞同一个飞书应用（长连接集群投递 → 消息随机丢给其中一个）。
let reusedForeignEnv = false
if (IS_DEFAULT_BOT && (!process.env.LARK_APP_ID || !process.env.LARK_APP_SECRET)) {
  const fallback = readEnvFile(CLAUDE_LARK_ENV)
  if (fallback.LARK_APP_ID && fallback.LARK_APP_SECRET) {
    applyEnv(fallback)
    reusedForeignEnv = true
  }
}

const APP_ID = process.env.LARK_APP_ID
const APP_SECRET = process.env.LARK_APP_SECRET
const LARK_DOMAIN = process.env.LARK_DOMAIN || 'open.feishu.cn'
const IS_LARK_GLOBAL = /larksuite\.com$/i.test(LARK_DOMAIN)
const DOMAIN = IS_LARK_GLOBAL ? Lark.Domain.Lark : Lark.Domain.Feishu

// 默认指向 Windows 桌面版安装位置；用 DSH_EXE / DSH_CLI 覆盖即可（例如 CLI 版或其它安装路径）。
const DSH_INSTALL_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Programs',
  'DeepSeek Harness',
)
const DSH_EXE = process.env.DSH_EXE || path.join(DSH_INSTALL_DIR, 'DeepSeek Harness.exe')
const DSH_CLI =
  process.env.DSH_CLI ||
  path.join(
    DSH_INSTALL_DIR,
    'resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js',
  )
// 工作目录：默认就是启动 bot 时所在的目录，建议在 .env 里显式写死
const WORKDIR = path.resolve(process.env.DSH_WORKDIR || process.cwd())
// workspace-write 在本机跑不了控制台子进程（0xC0000142），默认给全权；
// 想收紧就设 DSH_PERMISSION_MODE=workspace-write（那样只能读写文件，shell 会失败）。
const PERMISSION_MODE = process.env.DSH_PERMISSION_MODE || 'danger-full-access'
const TURN_TIMEOUT_MS = Number(process.env.DSH_TURN_TIMEOUT_MS || 3_600_000)
const MAX_CHARS = Number(process.env.FEISHU_MAX_CHARS || 3500)
const PROGRESS_MIN_INTERVAL_MS = Number(process.env.FEISHU_PROGRESS_MS || 8000)
const ACK_DELAY_MS = Number(process.env.FEISHU_ACK_MS || 2500)
const WS_PROXY = process.env.WS_PROXY || ''

/** 从 DSH 自己的凭据库里兜底取 DeepSeek key（桌面端存在这里）。 */
function readDshApiKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY
  try {
    const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
    const m = yaml.match(/^\s*DEEPSEEK_API_KEY:\s*(\S+)\s*$/m)
    if (m) return m[1]
  } catch {}
  return undefined
}

/** 白名单：FEISHU_DM_ALLOW，缺省复用 Claude channel 的 access.json。 */
function resolveAllowlist() {
  const fromEnv = (process.env.FEISHU_DM_ALLOW || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (fromEnv.length) return fromEnv
  try {
    const access = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), '.claude', 'channels', 'lark', 'access.json'), 'utf8'),
    )
    if (Array.isArray(access.allowFrom) && access.allowFrom.length) return access.allowFrom
  } catch {}
  return []
}

const DM_ALLOWLIST = resolveAllowlist()
const GROUP_ALLOWLIST = (process.env.FEISHU_GROUP_ALLOW || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

// ───────────────────────────── 日志 ─────────────────────────────

fs.mkdirSync(STATE_DIR, { recursive: true })

function log(level, ...args) {
  const line = `${new Date().toISOString()} [${level}] ${args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ')}`
  console.log(line)
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.1`)
    }
    // 新文件先写 BOM，Windows PowerShell 5.1 的 Get-Content 才会按 UTF-8 读中文
    const isNew = !fs.existsSync(LOG_FILE) || fs.statSync(LOG_FILE).size === 0
    fs.appendFileSync(LOG_FILE, (isNew ? '\uFEFF' : '') + line + '\n')
  } catch {}
}

// ───────────────────────────── 状态 ─────────────────────────────

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return { chats: {} }
  }
}

function writeState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
  } catch (err) {
    log('warn', '写状态失败', String(err))
  }
}

const state = readState()
state.chats ??= {}
for (const [chatId, rec] of Object.entries(state.chats)) {
  state.chats[chatId] = { cwd: WORKDIR, ...rec }
}

// ───────────────────────────── 单实例锁 ─────────────────────────────

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function acquireLock() {
  try {
    const held = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))
    if (held.pid && held.pid !== process.pid && pidAlive(held.pid)) {
      log(
        'error',
        `已经有一个 bot 在跑（pid ${held.pid}）。同一个飞书应用只允许一条长连接` +
          `（飞书是集群投递，多开会随机丢消息）。先停掉旧的，或删掉 ${LOCK_FILE}。`,
      )
      process.exit(1)
    }
  } catch {}
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
}

function releaseLock() {
  try {
    const held = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))
    if (held.pid === process.pid) fs.unlinkSync(LOCK_FILE)
  } catch {}
}

// ───────────────────────────── dsh 子进程 ─────────────────────────────

/**
 * 跑一轮 dsh headless，把事件流交给 onEvent。
 * prompt 走 stdin（`-`），避免 Windows 命令行引号/长度问题。
 */
function runDsh({ prompt, sessionId, cwd, signal, onEvent }) {
  return new Promise((resolve) => {
    const args = ['--expose-internals', DSH_CLI]
    args.push('headless')
    if (sessionId) args.push('--session-id', sessionId)
    args.push('--json', '-')

    const env = { ...process.env, DSH_PERMISSION_MODE: PERMISSION_MODE, ELECTRON_RUN_AS_NODE: '1' }
    const key = readDshApiKey()
    if (key) env.DEEPSEEK_API_KEY = key
    delete env.NODE_USE_ENV_PROXY

    const child = spawn(DSH_EXE, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const result = { finalText: '', sessionId: undefined, exitCode: undefined, stderr: '', error: undefined }
    let stderrBuf = ''

    const timer = setTimeout(() => {
      result.error = `超时（${Math.round(TURN_TIMEOUT_MS / 1000)}s），已终止`
      try {
        child.kill()
      } catch {}
    }, TURN_TIMEOUT_MS)

    if (signal) {
      const onAbort = () => {
        result.error = '已被 /stop 终止'
        try {
          child.kill()
        } catch {}
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let evt
      try {
        evt = JSON.parse(trimmed)
      } catch {
        return
      }
      if (evt.type === 'session' && evt.sessionId) result.sessionId = evt.sessionId
      if (evt.type === 'final' && typeof evt.text === 'string') result.finalText = evt.text
      try {
        onEvent?.(evt)
      } catch (err) {
        log('warn', '事件回调出错', String(err))
      }
    })

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString()
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000)
    })

    child.on('error', (err) => {
      result.error ??= `启动 dsh 失败：${err.message}`
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      result.exitCode = code
      result.stderr = stderrBuf.trim()
      if (!result.error && code !== 0 && !result.finalText) {
        result.error = `dsh 以 ${code} 退出`
      }
      resolve(result)
    })

    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
  })
}

// ───────────────────────────── 队列 ─────────────────────────────

/** 每个 chat 一条串行队列；同一会话不能并发跑两轮。 */
const queues = new Map()
const runners = new Map() // chatId -> AbortController（供 /stop）

function enqueue(chatId, task) {
  const prev = queues.get(chatId) ?? Promise.resolve()
  const next = prev.then(task, task)
  queues.set(
    chatId,
    next.catch(() => {}).finally(() => {
      if (queues.get(chatId) === next) queues.delete(chatId)
    }),
  )
  return next
}

// ───────────────────────────── 输出格式化 ─────────────────────────────

function chunkText(text, size = MAX_CHARS) {
  const out = []
  let rest = text
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size * 0.5) cut = size
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest.length) out.push(rest)
  return out
}

function describeTool(evt) {
  const input = evt.input ?? {}
  const hint =
    input.description || input.command || input.file_path || input.pattern || input.query || input.prompt || ''
  const short = String(hint).replace(/\s+/g, ' ').slice(0, 60)
  return short ? `${evt.tool} · ${short}` : String(evt.tool || 'tool')
}

// ───────────────────────────── 飞书侧 ─────────────────────────────

let channel

/** 出站抽象：真跑时是飞书，--simulate 时是控制台，便于不打扰用户地自测全链路。 */
const transport = {
  send: (chatId, input, opts) => channel.send(chatId, input, opts),
  editMessage: (messageId, text) => channel.editMessage(messageId, text),
}

async function sendText(chatId, text, replyTo) {
  const chunks = chunkText(text)
  let firstId
  for (let i = 0; i < chunks.length; i++) {
    const sent = await transport.send(chatId, { text: chunks[i] }, i === 0 && replyTo ? { replyTo } : {})
    firstId ??= sent?.messageId
  }
  return firstId
}

// ─────────────── markdown → 飞书能渲染的样子 ───────────────
// 飞书 post 的 `md` 元素支持：粗体/斜体/删除线/行内码/代码块/链接/列表/引用/标题。
// 不支持：GFM 表格、HTML 标签、`---` 分隔线。后三类在这里转成飞书吃得下的写法。

const FENCE_PLACEHOLDER = '\u0000CB'

/** 把围栏代码块先摘出来，避免后续正则改到代码里的 # - | */
function protectFences(md) {
  const blocks = []
  const text = md.replace(/(^|\n)(`{3,})([^\n]*)\n[\s\S]*?\n\2(?=\n|$)/g, (m, prefix) => {
    const block = m.slice(prefix.length)
    blocks.push(block)
    return `${prefix}${FENCE_PLACEHOLDER}${blocks.length - 1}\u0000`
  })
  return { text, blocks }
}

function restoreFences(text, blocks) {
  return text.replace(/\u0000CB(\d+)\u0000/g, (_, i) => blocks[Number(i)] ?? '')
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

/** GFM 表格 → 「- **表头**：值 · 值」的列表；飞书渲染表格只会显示一堆竖线 */
function convertTables(text) {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const row = /^\s*\|.*\|\s*$/.test(lines[i])
    const sep = /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1] ?? '') && (lines[i + 1] ?? '').includes('-')
    if (row && sep) {
      const header = splitRow(lines[i])
      i += 2
      const rows = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(splitRow(lines[i]))
        i += 1
      }
      i -= 1
      for (const cells of rows) {
        if (!cells.some((c) => c)) continue
        const label = cells[0] || header[0] || ''
        const rest = cells.slice(1).filter((c) => c)
        out.push(rest.length ? `- **${label}**：${rest.join(' · ')}` : `- ${label}`)
      }
      out.push('')
      continue
    }
    out.push(lines[i])
  }
  return out.join('\n')
}

function sanitizeMarkdown(md) {
  const { text, blocks } = protectFences(md)
  let r = text
  // HTML 标签（保留飞书的 <at ...> 提及语法）
  r = r.replace(/<(?!\/?at\b)[a-zA-Z/][^>]*>/g, '')
  // 水平分隔线
  r = r.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '————————')
  r = convertTables(r)
  r = r.replace(/\n{3,}/g, '\n\n')
  return restoreFences(r, blocks).trim()
}

/** 按行切分，尽量不把围栏代码块劈成两半（劈开就会露出 ``` ） */
function chunkMarkdown(md, size = MAX_CHARS) {
  if (md.length <= size) return [md]
  const lines = md.split('\n')
  const chunks = []
  let current = []
  let currentLen = 0
  let openFence = null

  const flush = (forceFence) => {
    let body = current.join('\n')
    if (openFence) body += `\n${openFence}` // 先收口，下一块重新开
    if (body.trim()) chunks.push(body)
    current = openFence ? [openFence] : []
    currentLen = openFence ? openFence.length + 1 : 0
    if (!forceFence) openFence = null
  }

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,})/)
    if (fenceMatch) {
      if (openFence) openFence = null
      else openFence = fenceMatch[1]
    }
    if (currentLen + line.length + 1 > size && current.length) {
      const keepFence = openFence
      flush(true)
      openFence = keepFence
      if (keepFence) current = [keepFence]
    }
    current.push(line)
    currentLen += line.length + 1
  }
  const tail = current.join('\n')
  if (tail.trim()) chunks.push(tail)
  return chunks
}

/** 发 markdown；飞书渲染成富文本，而不是把 ** 和 | 原样吐出来 */
async function sendMarkdown(chatId, md, replyTo) {
  const clean = sanitizeMarkdown(md)
  const chunks = chunkMarkdown(clean)
  let firstId
  for (let i = 0; i < chunks.length; i++) {
    const sent = await transport.send(chatId, { markdown: chunks[i] }, i === 0 && replyTo ? { replyTo } : {})
    firstId ??= sent?.messageId
  }
  return firstId
}

const HELP = [
  '我在，直接发消息就行。消息会交给这台电脑上的 DSH 干活，结果回这里。',
  '',
  '/new            开一段新会话（清掉之前的上下文）',
  '/status         看当前会话、目录、队列',
  '/cwd <路径>     换个工作目录再聊',
  '/stop           掐掉正在跑的这一轮',
  '/help           这条说明',
].join('\n')

async function handleCommand(msg) {
  const chatId = msg.chatId
  const rec = (state.chats[chatId] ??= { cwd: WORKDIR })
  const [cmd, ...rest] = msg.content.trim().split(/\s+/)
  const arg = rest.join(' ').trim()

  switch (cmd) {
    case '/help': {
      await sendText(chatId, HELP, msg.messageId)
      return true
    }
    case '/new': {
      delete state.chats[chatId].sessionId
      writeState(state)
      await sendText(chatId, '🆕 已开新会话，下一条消息从零开始。', msg.messageId)
      return true
    }
    case '/status': {
      const queued = queues.has(chatId) ? '有任务在跑或排队' : '空闲'
      await sendText(
        chatId,
        [
          `会话：${rec.sessionId ?? '（还没开始，下一条消息新建）'}`,
          `目录：${rec.cwd}`,
          `沙箱：${PERMISSION_MODE}`,
          `状态：${queued}`,
        ].join('\n'),
        msg.messageId,
      )
      return true
    }
    case '/cwd': {
      if (!arg) {
        await sendText(chatId, `当前目录：${rec.cwd}`, msg.messageId)
        return true
      }
      const target = path.resolve(rec.cwd, arg)
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        await sendText(chatId, `❌ 目录不存在：${target}`, msg.messageId)
        return true
      }
      rec.cwd = target
      delete rec.sessionId
      writeState(state)
      await sendText(chatId, `📁 已切到 ${target}\n（会话已重置，避免上下文串目录）`, msg.messageId)
      return true
    }
    case '/stop': {
      const ctl = runners.get(chatId)
      if (!ctl) {
        await sendText(chatId, '现在没有在跑的任务。', msg.messageId)
        return true
      }
      ctl.abort()
      await sendText(chatId, '🛑 已发出停止信号。', msg.messageId)
      return true
    }
    default:
      return false
  }
}

async function handlePrompt(msg) {
  const chatId = msg.chatId
  const rec = (state.chats[chatId] ??= { cwd: WORKDIR })
  rec.cwd ??= WORKDIR

  const controller = new AbortController()
  runners.set(chatId, controller)
  const startedAt = Date.now()

  let ackMessageId
  let ackTimer = setTimeout(() => {
    sendText(chatId, '⏳ 收到，开始干活…', msg.messageId)
      .then((id) => {
        ackMessageId = id
      })
      .catch(() => {})
  }, ACK_DELAY_MS)

  let lastProgressAt = 0
  let steps = 0
  let lastProgress = ''

  try {
    const result = await runDsh({
      prompt: msg.content,
      sessionId: rec.sessionId,
      cwd: rec.cwd,
      signal: controller.signal,
      onEvent: (evt) => {
        if (evt.type === 'tool_call') {
          steps += 1
          const now = Date.now()
          if (ackMessageId && now - lastProgressAt >= PROGRESS_MIN_INTERVAL_MS) {
            lastProgressAt = now
            lastProgress = describeTool(evt)
            transport
              .editMessage(ackMessageId, `⏳ 干活中（第 ${steps} 步）：${lastProgress}`)
              .catch(() => {})
          }
        }
      },
    })

    clearTimeout(ackTimer)
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0)

    if (result.sessionId && result.sessionId !== rec.sessionId) {
      rec.sessionId = result.sessionId
      writeState(state)
    }

    let body = result.finalText?.trim()
    const failed = !body
    if (failed) {
      body = result.error ? `**❌ ${result.error}**` : '（这一轮没有产生文字输出）'
      if (result.stderr) body += `\n\n\`\`\`\n${result.stderr.slice(-1200)}\n\`\`\``
    }

    if (ackMessageId) {
      // 「收到」那条只留状态：文本消息改不成富文本，正文单独发一条
      const head = failed ? '⚠️ 完成（有错误）' : '✅ 完成'
      const detail = [steps ? `${steps} 步` : '', `${elapsed}s`].filter(Boolean).join(' · ')
      const status = `${head} · ${detail}`
      try {
        await transport.editMessage(ackMessageId, status)
      } catch {
        // 改不动就别让状态条卡在「收到」上
        await sendText(chatId, status).catch(() => {})
      }
    }
    await sendMarkdown(chatId, body, ackMessageId ? undefined : msg.messageId)
    log('info', `done chat=${chatId} steps=${steps} chars=${body.length} elapsed=${elapsed}s`)
  } catch (err) {
    clearTimeout(ackTimer)
    log('error', '处理失败', String(err))
    await sendMarkdown(chatId, `**❌ 出错了**：${err?.message ?? err}`, msg.messageId).catch(() => {})
  } finally {
    if (runners.get(chatId) === controller) runners.delete(chatId)
  }
}

function contentOf(msg) {
  const text = (msg.content || '').trim()
  if (text) return text
  if (msg.resources?.length) {
    const kinds = [...new Set(msg.resources.map((r) => r.type))].join('/')
    return `[用户发来 ${kinds}，当前桥只处理文字——请改用文字描述]`
  }
  return ''
}

// ───────────────────────────── 入口 ─────────────────────────────

async function cmdDryRun(prompt) {
  log('info', `dry-run: cwd=${WORKDIR} mode=${PERMISSION_MODE}`)
  const t0 = Date.now()
  const result = await runDsh({
    prompt,
    cwd: WORKDIR,
    onEvent: (evt) => {
      if (evt.type === 'tool_call') log('info', `  🔧 ${describeTool(evt)}`)
      if (evt.type === 'text' && evt.text) process.stdout.write(`  💬 ${evt.text}\n`)
    },
  })
  log('info', `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s exit=${result.exitCode}`)
  if (result.sessionId) log('info', `session=${result.sessionId}`)
  if (result.error) log('error', result.error)
  if (result.stderr) log('warn', `stderr: ${result.stderr.slice(-600)}`)
  console.log('\n===== 最终答复 =====\n' + (result.finalText || '(空)'))
  return result.error ? 1 : 0
}

async function cmdCheck() {
  log('info', `自检：app=${APP_ID?.slice(0, 10)}… domain=${LARK_DOMAIN}`)
  channel = Lark.createLarkChannel({
    appId: APP_ID,
    appSecret: APP_SECRET,
    domain: DOMAIN,
    loggerLevel: Lark.LoggerLevel.info,
    source: 'feishu-dsh-bot',
    policy: { dmMode: 'open' },
  })
  channel.on('error', (e) => log('error', `channel: ${e.message}`))
  channel.on('reconnecting', () => log('warn', '长连接断开，重连中…'))
  channel.on('reconnected', () => log('info', '长连接已重连'))
  try {
    await channel.connect()
    log('info', `✅ 长连接已建立，bot=${channel.botIdentity?.name ?? '?'} (${channel.botIdentity?.openId ?? '?'})`)
    log('info', `机器人身份：${JSON.stringify(channel.botIdentity ?? {})}`)
    const status = channel.getConnectionStatus?.()
    log('info', `连接状态：${JSON.stringify(status ?? {})}`)
  } catch (err) {
    log('error', `❌ 连接失败：${err?.message ?? err}`)
    process.exitCode = 1
    return
  } finally {
    setTimeout(async () => {
      try {
        await channel.disconnect()
      } catch {}
      process.exit(process.exitCode ?? 0)
    }, 8000)
  }
}

async function cmdRun() {
  if (!APP_ID || !APP_SECRET) {
    log(
      'error',
      '缺少飞书应用凭据：LARK_APP_ID / LARK_APP_SECRET。' +
        `在 ${path.join(BOT_DIR, '.env')} 里填，或放到 ${CLAUDE_LARK_ENV}。`,
    )
    process.exit(1)
  }
  if (!DM_ALLOWLIST.length && !GROUP_ALLOWLIST.length) {
    log('error', '缺少白名单：FEISHU_DM_ALLOW 至少填一个 open_id，否则谁都能驱动这台电脑。')
    process.exit(1)
  }
  if (!fs.existsSync(WORKDIR)) {
    log('error', `工作目录不存在：${WORKDIR}`)
    process.exit(1)
  }
  // 注意：DSH_CLI 在 app.asar 内部，是 Electron 的虚拟路径，普通 node 的 existsSync 看不到它，
  // 所以只检查真实存在的 exe，CLI 路径留给 Electron 自己解析。
  if (!fs.existsSync(DSH_EXE)) {
    log('error', `找不到 dsh 可执行文件：DSH_EXE=${DSH_EXE}`)
    process.exit(1)
  }

  acquireLock()

  log('info', `启动：bot=${BOT_NAME} workdir=${WORKDIR} mode=${PERMISSION_MODE} dmAllow=${DM_ALLOWLIST.join(',') || '-'}`)
  if (reusedForeignEnv) log('info', `飞书凭据复用自 ${CLAUDE_LARK_ENV}`)
  if (!readDshApiKey()) log('warn', '没找到 DEEPSEEK_API_KEY，dsh 可能会报 MISSING_CREDENTIAL')

  const channelOptions = {
    appId: APP_ID,
    appSecret: APP_SECRET,
    domain: DOMAIN,
    loggerLevel: Lark.LoggerLevel.info,
    source: 'feishu-dsh-bot',
    includeRawEvent: false,
    policy: {
      dmMode: 'allowlist',
      dmAllowlist: DM_ALLOWLIST,
      groupAllowlist: GROUP_ALLOWLIST,
      requireMention: true,
      respondToMentionAll: false,
    },
    safety: { dedup: { ttl: 10 * 60_000, maxEntries: 500 }, chatQueue: { enabled: true }, staleMessageWindowMs: 10 * 60_000 },
    outbound: { textChunkLimit: MAX_CHARS },
  }
  if (WS_PROXY) {
    try {
      const { HttpsProxyAgent } = await import('https-proxy-agent')
      channelOptions.agent = new HttpsProxyAgent(WS_PROXY)
      log('info', `WebSocket 走代理 ${WS_PROXY}`)
    } catch (err) {
      log('warn', `WS_PROXY 用了但加载 https-proxy-agent 失败：${String(err)}`)
    }
  }

  channel = Lark.createLarkChannel(channelOptions)

  // 被拒的白名单是最常见的首次失败；单聊里回一句自己的 open_id，省得去后台翻
  const toldSender = new Set()
  channel.on('reject', (evt) => {
    log('warn', `拒收 sender=${evt.senderId} chat=${evt.chatId} reason=${evt.reason}`)
    if (evt.reason !== 'sender_not_allowed' && evt.reason !== 'dm_disabled') return
    if (toldSender.has(evt.senderId)) return
    toldSender.add(evt.senderId)
    channel
      .send(
        evt.chatId,
        {
          text:
            `未授权：你的 open_id 是 ${evt.senderId}\n` +
            `把这行加进 ${path.join(BOT_DIR, '.env')} 的 FEISHU_DM_ALLOW= 后重启 bot 即可。`,
        },
        { replyTo: evt.messageId },
      )
      .catch(() => {})
  })
  channel.on('error', (err) => log('error', `channel: ${err.code} ${err.message}`))
  channel.on('reconnecting', () => log('warn', '长连接断开，重连中…'))
  channel.on('reconnected', () => log('info', '长连接已重连'))
  channel.on('botAdded', (evt) => log('info', `被拉进群 ${evt.chatId}`))

  channel.on('message', (msg) => {
    // 3 秒内必须返回：这里只做解析和入队，绝不 await 长时间工作
    try {
      const text = contentOf(msg)
      if (!text) return
      log('info', `in chat=${msg.chatId} from=${msg.senderId} type=${msg.chatType} len=${text.length}`)

      void enqueue(msg.chatId, async () => {
        try {
          if (text.startsWith('/')) {
            if (await handleCommand({ ...msg, content: text })) return
          }
          await handlePrompt({ ...msg, content: text })
        } catch (err) {
          log('error', '队列任务异常', String(err))
        }
      })
    } catch (err) {
      log('error', '消息处理异常', String(err))
    }
  })

  try {
    await channel.connect()
  } catch (err) {
    // 隐藏窗口 + 后台启动时，这里不 log 就什么都看不到
    log('error', `❌ 连接失败（bot=${BOT_NAME}）：${err?.message ?? err}`)
    releaseLock()
    process.exit(1)
  }
  log('info', `✅ 已连接：${channel.botIdentity?.name ?? 'bot'}，在飞书里给它发消息即可`)

  const shutdown = async (sig) => {
    log('info', `收到 ${sig}，退出中…`)
    for (const ctl of runners.values()) ctl.abort()
    try {
      await channel.disconnect()
    } catch {}
    releaseLock()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('unhandledRejection', (reason) => log('error', 'unhandledRejection', String(reason)))
}

/** 发两条对比消息：老式纯文本（露符号）vs 新式 markdown（渲染后），让人肉眼判断。 */
async function cmdDemo(receiveId) {
  const sample = [
    '# 任务完成',
    '',
    '我改了 **3 个文件**，其中 `bot.mjs` 是关键：',
    '',
    '| 文件 | 改动 | 状态 |',
    '| --- | --- | --- |',
    '| bot.mjs | 换成 markdown 发送 | ✅ |',
    '| README.md | 补文档 | ✅ |',
    '',
    '```powershell',
    'node bot.mjs --check',
    '```',
    '',
    '---',
    '',
    '注意：<br>飞书不吃 HTML 标签，也不吃 GFM 表格。',
  ].join('\n')
  channel = Lark.createLarkChannel({
    appId: APP_ID,
    appSecret: APP_SECRET,
    domain: DOMAIN,
    loggerLevel: Lark.LoggerLevel.warn,
    source: 'feishu-dsh-bot',
    policy: { dmMode: 'open' },
  })
  await channel.send(receiveId, { text: `【旧：纯文本】\n${sample}` })
  await sendMarkdown(receiveId, `**【新：markdown 渲染】**\n\n${sample}`)
  log('info', '对比消息已发送')
  return 0
}

/** 打印「随便一段 agent 输出」经过清洗和分块后的样子，用来调格式，不打扰飞书。 */
function cmdTestMd() {
  const sample = [
    '# 任务完成',
    '',
    '我改了 **3 个文件**，其中 `bot.mjs` 是关键：',
    '',
    '| 文件 | 改动 | 状态 |',
    '| --- | --- | --- |',
    '| bot.mjs | 换成 markdown 发送 | ✅ |',
    '| README.md | 补文档 | ✅ |',
    '| run.cmd | 加 chcp | ✅ |',
    '',
    '```powershell',
    'node bot.mjs --check   # 这一行里的 ** 不该被当成粗体',
    '```',
    '',
    '---',
    '',
    '注意：<br>飞书不吃 HTML 标签，也不吃 GFM 表格。',
  ].join('\n')
  const clean = sanitizeMarkdown(sample)
  const chunks = chunkMarkdown(clean, MAX_CHARS)
  console.log('===== 原始（现在会露符号的那种）=====')
  console.log(sample)
  console.log(`\n===== 清洗后（${chunks.length} 块）=====`)
  chunks.forEach((c, i) => console.log(`--- #${i + 1} ---\n${c}`))
  return 0
}

/** 用假传输跑一遍完整的「收到 → 干活 → 回消息」链路，不打扰飞书。 */
async function cmdSimulate(prompt) {
  let fakeId = 0
  const printed = []
  transport.send = async (chatId, input, opts) => {
    fakeId += 1
    const kind = input.markdown ? 'markdown' : input.text ? 'text' : 'other'
    const body = input.markdown ?? input.text ?? JSON.stringify(input)
    printed.push(`[send ${kind} → ${chatId}]${opts?.replyTo ? ` replyTo=${opts.replyTo}` : ''}\n${body}`)
    return { messageId: `om_fake_${fakeId}` }
  }
  transport.editMessage = async (messageId, text) => {
    printed.push(`[edit ${messageId}]\n${text}`)
  }
  log('info', `simulate: cwd=${WORKDIR} mode=${PERMISSION_MODE}`)
  const t0 = Date.now()
  await handlePrompt({ chatId: 'sim', senderId: 'sim', messageId: 'om_sim_in', content: prompt })
  log('info', `simulate 完成，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  delete state.chats.sim
  writeState(state)
  console.log('\n===== 飞书侧会收到的顺序 =====')
  printed.forEach((p, i) => console.log(`--- #${i + 1} ---\n${p}`))
  return 0
}

/** 发一条测试消息，验证「机器人能发给你」。receive_id 可以是 open_id / chat_id。 */
async function cmdSay(receiveId, text) {
  const idType = receiveId.startsWith('oc_') ? 'chat_id' : 'open_id'
  channel = Lark.createLarkChannel({
    appId: APP_ID,
    appSecret: APP_SECRET,
    domain: DOMAIN,
    loggerLevel: Lark.LoggerLevel.warn,
    source: 'feishu-dsh-bot',
    policy: { dmMode: 'open' },
  })
  const res = await channel.rawClient.im.v1.message.create({
    params: { receive_id_type: idType },
    data: { receive_id: receiveId, msg_type: 'text', content: JSON.stringify({ text }) },
  })
  if (res.code !== 0) {
    log('error', `发送失败 code=${res.code} msg=${res.msg}`)
    return 1
  }
  log('info', `已发送 message_id=${res.data?.message_id}`)
  return 0
}

// ─────────────────── 多机器人：清单 / 批量启停 ───────────────────

function botEnvFileFor(name) {
  return name === 'default' ? ROOT_ENV : path.join(BOTS_ROOT, name, '.env')
}

function stateDirFor(name) {
  return name === 'default' ? path.join(BOT_DIR, 'state') : path.join(BOT_DIR, 'state', name)
}

function mergedEnvFor(name) {
  const root = readEnvFile(ROOT_ENV)
  if (name !== 'default') {
    // 与运行时的规则保持一致：命名 profile 不继承根 .env 的应用凭据
    delete root.LARK_APP_ID
    delete root.LARK_APP_SECRET
  }
  const merged = { ...root, ...readEnvFile(botEnvFileFor(name)) }
  // default 会在缺凭据时借用 ~/.claude/channels/lark/.env，检查冲突时必须算进去
  if (name === 'default' && !merged.LARK_APP_ID) {
    const fallback = readEnvFile(CLAUDE_LARK_ENV)
    if (fallback.LARK_APP_ID) return { ...fallback, ...merged }
  }
  return merged
}

function lockFileFor(name) {
  return path.join(stateDirFor(name), 'ws.lock')
}

function livePidFor(name) {
  try {
    const held = JSON.parse(fs.readFileSync(lockFileFor(name), 'utf8'))
    return held.pid && pidAlive(held.pid) ? held.pid : 0
  } catch {
    return 0
  }
}

function listBots() {
  const names = ['default']
  let dirs = []
  try {
    dirs = fs
      .readdirSync(BOTS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
  } catch {}
  for (const n of dirs) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(n)) continue
    if (fs.existsSync(path.join(BOTS_ROOT, n, '.env'))) names.push(n)
  }
  return names
}

function maskId(id) {
  if (!id) return '(未配置)'
  return id.length <= 14 ? id : `${id.slice(0, 12)}…`
}

function cmdList() {
  const names = listBots()
  const rows = names.map((name) => {
    const env = mergedEnvFor(name)
    const pid = livePidFor(name)
    return {
      名字: name,
      应用: maskId(env.LARK_APP_ID),
      工作目录: env.DSH_WORKDIR || 'E:\\buyu',
      状态: pid ? `运行中 pid ${pid}` : '已停止',
    }
  })
  console.table(rows)

  const byApp = new Map()
  for (const name of names) {
    const id = mergedEnvFor(name).LARK_APP_ID
    if (!id) continue
    if (!byApp.has(id)) byApp.set(id, [])
    byApp.get(id).push(name)
  }
  for (const [id, group] of byApp) {
    if (group.length > 1) {
      console.log(`\n⚠️ 这些 profile 用的是同一个飞书应用（${maskId(id)}）：${group.join(', ')}`)
      console.log('   同一个应用只允许一条长连接真正生效（飞书集群投递，消息随机给其中一个）。')
      console.log('   多机器人必须各自用自己的飞书应用（不同 App ID / App Secret）。')
    }
  }
  return 0
}

function cmdPrintConfig() {
  const env = mergedEnvFor(BOT_NAME)
  console.log(`bot          : ${BOT_NAME}${IS_DEFAULT_BOT ? '（默认，沿用根 .env）' : ''}`)
  console.log(`配置文件     : ${ROOT_ENV}${IS_DEFAULT_BOT ? '' : ` + ${botEnvFileFor(BOT_NAME)}`}`)
  console.log(`状态目录     : ${STATE_DIR}`)
  console.log(`飞书应用     : ${maskId(env.LARK_APP_ID)}${reusedForeignEnv ? '（借用 ~/.claude/channels/lark）' : ''}`)
  console.log(`工作目录     : ${env.DSH_WORKDIR || 'E:\\buyu'}`)
  console.log(`沙箱模式     : ${env.DSH_PERMISSION_MODE || 'danger-full-access'}`)
  console.log(`飞书域名     : ${env.LARK_DOMAIN || 'open.feishu.cn'}`)
  console.log(`DM 白名单    : ${env.FEISHU_DM_ALLOW || '(空缺，尝试读 access.json)'}`)
  const keyFrom = env.DEEPSEEK_API_KEY
    ? '.env'
    : readDshApiKey()
      ? '~/.dsh/.credentials.yaml'
      : '缺失'
  console.log(`DeepSeek key : ${keyFrom}`)
  const pid = livePidFor(BOT_NAME)
  console.log(`运行状态     : ${pid ? `运行中 pid ${pid}` : '已停止'}`)
  return 0
}

async function cmdStartAll() {
  const names = listBots()

  // 先全部检查，再动手：同一个飞书应用只能给一个 profile
  const seen = new Map()
  const problems = []
  for (const name of names) {
    const id = mergedEnvFor(name).LARK_APP_ID
    if (!id) {
      if (name === 'default' && !fs.existsSync(ROOT_ENV)) continue // 老的单机用法，允许没有根 .env
      problems.push(`${name}: 没有配置 LARK_APP_ID`)
      continue
    }
    if (seen.has(id)) problems.push(`${name} 与 ${seen.get(id)} 用的是同一个应用（${maskId(id)}）`)
    else seen.set(id, name)
  }
  if (problems.length) {
    console.error('拒绝启动，先修这些：')
    for (const p of problems) console.error(`  - ${p}`)
    console.error('\n多机器人必须各自有自己的飞书应用（不同 App ID / App Secret）。')
    return 1
  }

  // 子进程只继承"真正的"环境变量；父进程从 .env 解析出来的键必须剔掉，
  // 否则每个 bot 都会拿到父进程（通常是 default）的飞书应用凭据。
  const childEnv = { ...process.env }
  for (const k of INJECTED_KEYS) delete childEnv[k]

  for (const name of names) {
    if (!mergedEnvFor(name).LARK_APP_ID && name === 'default' && !fs.existsSync(ROOT_ENV)) continue
    const pid = livePidFor(name)
    if (pid) {
      console.log(`- ${name}: 已在运行（pid ${pid}），跳过`)
      continue
    }
    const child = spawn(process.execPath, [path.join(BOT_DIR, 'bot.mjs'), '--bot', name], {
      cwd: BOT_DIR,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv,
    })
    child.unref()
    console.log(`- ${name}: 已拉起（pid ${child.pid}）`)
  }

  await new Promise((r) => setTimeout(r, 7000))
  console.log('\n=== 7 秒后状态 ===')
  for (const name of names) {
    const pid = livePidFor(name)
    console.log(`- ${name}: ${pid ? `运行中 pid ${pid}` : '没起来，看 state/…/bot.log'}`)
  }
  return 0
}

function cmdStopAll() {
  const names = listBots()
  let stopped = 0
  for (const name of names) {
    const pid = livePidFor(name)
    if (!pid) {
      console.log(`- ${name}: 未在运行`)
      continue
    }
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' })
      stopped += 1
      console.log(`- ${name}: 已停止（pid ${pid}）`)
    } catch (err) {
      console.log(`- ${name}: 停止失败 ${String(err)}`)
    }
    try {
      fs.unlinkSync(lockFileFor(name))
    } catch {}
  }
  console.log(stopped ? `共停止 ${stopped} 个` : '没有需要停止的')
  return 0
}

const argv = cliArgs
if (argv[0] === '--list') {
  process.exit(cmdList())
} else if (argv[0] === '--start-all') {
  process.exit(await cmdStartAll())
} else if (argv[0] === '--stop-all') {
  process.exit(cmdStopAll())
} else if (argv[0] === '--print-config') {
  process.exit(cmdPrintConfig())
} else if (argv[0] === '--demo') {
  process.exit(await cmdDemo(argv[1] || DM_ALLOWLIST[0]))
} else if (argv[0] === '--test-md') {
  process.exit(cmdTestMd())
} else if (argv[0] === '--simulate') {
  const prompt = argv.slice(1).join(' ').trim() || '用一条 pwsh 查当前时间，并说出你在哪个目录'
  process.exit(await cmdSimulate(prompt))
} else if (argv[0] === '--say') {
  const receiveId = argv[1]
  const text = argv.slice(2).join(' ') || '🤖 DSH 桥接自检：发消息通道正常。'
  if (!receiveId) {
    console.error('用法：node bot.mjs [--bot 名字] --say <open_id|chat_id> [文本]')
    process.exit(1)
  }
  process.exit(await cmdSay(receiveId, text))
} else if (argv[0] === '--dry-run') {
  const prompt = argv.slice(1).join(' ').trim()
  if (!prompt) {
    console.error('用法：node bot.mjs [--bot 名字] --dry-run "要让电脑干的事"')
    process.exit(1)
  }
  process.exit(await cmdDryRun(prompt))
} else if (argv[0] === '--help' || argv[0] === '-h') {
  console.log(
    [
      'node bot.mjs [--bot 名字]     启动某个机器人（常驻）',
      'node bot.mjs --list           列出所有机器人、应用、工作目录、运行状态',
      'node bot.mjs --start-all      把 bots/ 下所有机器人一起拉起',
      'node bot.mjs --stop-all       停掉所有机器人',
      'node bot.mjs --print-config   打印当前机器人解析后的配置',
      'node bot.mjs --check          飞书令牌 + 长连接自检（8s）',
      'node bot.mjs --dry-run "..."  不连飞书，直接跑一轮 dsh',
      'node bot.mjs --simulate "..." 用假传输跑完整链路',
      'node bot.mjs --test-md        看 markdown 清洗/分块结果',
      'node bot.mjs --demo           往飞书发新旧格式对比消息',
    ].join('\n'),
  )
} else if (argv[0] === '--check') {
  await cmdCheck()
} else {
  await cmdRun()
}
