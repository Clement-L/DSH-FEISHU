#!/usr/bin/env node
/**
 * feishu-dsh-bot 配置面板 —— 本地网页，管多个飞书机器人 profile。
 *
 *   node panel.mjs            启动面板（默认 http://127.0.0.1:8787）
 *
 * 能做：新建/编辑机器人（飞书应用 + 工作目录 + 白名单 + 沙箱）、启停、看日志、
 *       开关开机自启、连一连自检、启动绑定到当前工作区的那个机器人。
 *
 * 只监听 127.0.0.1，并用一次性 token 换 cookie；密钥不会回传给页面。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileP = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const BOT_MJS = path.join(HERE, 'bot.mjs')
const ROOT_ENV = path.join(HERE, '.env')
const BOTS_ROOT = path.join(HERE, 'bots')
const STATE_ROOT = path.join(HERE, 'state')
const CLAUDE_LARK_ENV = path.join(
  process.env.USERPROFILE || process.env.HOME || '.',
  '.claude',
  'channels',
  'lark',
  '.env',
)
const PANEL_HTML = path.join(HERE, 'panel', 'index.html')

const PORT = Number(process.env.PANEL_PORT || 8787)
const HOST = process.env.PANEL_HOST || '127.0.0.1'
const TOKEN = crypto.randomBytes(16).toString('base64url')

/** DSH 里最近活跃的工作区（按 workspace.json 的 updatedAt 排序） */
function recentWorkspaces() {
  try {
    const file = path.join(os.homedir(), '.dsh', 'storages', 'workspace.json')
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Object.values(j.tables?.workspaces || {})
      .filter((w) => w && w.path)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map((w) => ({ path: w.path, title: w.title || path.basename(w.path), updatedAt: w.updatedAt || '' }))
  } catch {
    return []
  }
}

const RECENT_WORKSPACES = recentWorkspaces()
const WORKSPACE = process.env.PANEL_WORKSPACE || RECENT_WORKSPACES[0]?.path || process.cwd()
const MODES = ['danger-full-access', 'workspace-write', 'read-only']
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

// ───────────────────────────── 读写配置 ─────────────────────────────

function readEnvFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const out = {}
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
      if (m) out[m[1]] = m[2].replace(/^["'](.*)["']$/, '$1').trim()
    }
    return out
  } catch {
    return {}
  }
}

const envFileFor = (name) =>
  name === 'default' ? ROOT_ENV : path.join(BOTS_ROOT, name, '.env')
const stateDirFor = (name) => (name === 'default' ? STATE_ROOT : path.join(STATE_ROOT, name))
const lockFileFor = (name) => path.join(stateDirFor(name), 'ws.lock')

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function livePidFor(name) {
  try {
    const held = JSON.parse(fs.readFileSync(lockFileFor(name), 'utf8'))
    return held.pid && pidAlive(held.pid) ? held.pid : 0
  } catch {
    return 0
  }
}

/** 与 bot.mjs 的解析规则保持一致：命名 profile 不继承根 .env 的应用凭据 */
function envFor(name) {
  const root = readEnvFile(ROOT_ENV)
  if (name !== 'default') {
    delete root.LARK_APP_ID
    delete root.LARK_APP_SECRET
  }
  const merged = { ...root, ...readEnvFile(envFileFor(name)) }
  if (name === 'default' && !merged.LARK_APP_ID) {
    const fallback = readEnvFile(CLAUDE_LARK_ENV)
    if (fallback.LARK_APP_ID) return { ...fallback, ...merged }
  }
  return merged
}

function listNames() {
  const names = ['default']
  let dirs = []
  try {
    dirs = fs
      .readdirSync(BOTS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
  } catch {}
  for (const n of dirs) if (NAME_RE.test(n) && fs.existsSync(envFileFor(n))) names.push(n)
  return names
}

function summaryFor(name) {
  const env = envFor(name)
  const pid = livePidFor(name)
  const appId = env.LARK_APP_ID || ''
  let chats = 0
  let sessionId = ''
  try {
    const st = JSON.parse(fs.readFileSync(path.join(stateDirFor(name), 'state.json'), 'utf8'))
    const entries = Object.values(st.chats || {})
    chats = entries.length
    sessionId = entries.find((c) => c.sessionId)?.sessionId || ''
  } catch {}
  return {
    name,
    isDefault: name === 'default',
    appIdMasked: appId ? `${appId.slice(0, 10)}…${appId.slice(-4)}` : '',
    hasSecret: Boolean(env.LARK_APP_SECRET),
    domain: env.LARK_DOMAIN || 'open.feishu.cn',
    workdir: env.DSH_WORKDIR || WORKSPACE,
    permissionMode: env.DSH_PERMISSION_MODE || 'danger-full-access',
    dmAllow: env.FEISHU_DM_ALLOW || '',
    running: Boolean(pid),
    pid,
    chats,
    sessionId,
    borrowed: name === 'default' && !readEnvFile(ROOT_ENV).LARK_APP_ID && Boolean(appId),
    configFile: envFileFor(name),
  }
}

/** 写入 .env：保留未知键，secret 留空表示"不改" */
function writeEnvFor(name, patch) {
  const file = envFileFor(name)
  const current = readEnvFile(file)
  const next = { ...current }

  const set = (k, v) => {
    if (v === undefined || v === null) return
    if (String(v).trim() === '') delete next[k]
    else next[k] = String(v).trim()
  }
  // 凭据留空表示"保持不变"（编辑时不重填也不会把已有的清掉）
  const setKeep = (k, v) => {
    if (v === undefined || v === null) return
    const s = String(v).trim()
    if (s) next[k] = s
  }

  setKeep('LARK_APP_ID', patch.appId)
  setKeep('LARK_APP_SECRET', patch.appSecret)
  set('LARK_DOMAIN', patch.domain)
  set('FEISHU_DM_ALLOW', patch.dmAllow)
  set('DSH_WORKDIR', patch.workdir)
  set('DSH_PERMISSION_MODE', patch.permissionMode)

  const order = [
    'LARK_APP_ID',
    'LARK_APP_SECRET',
    'LARK_DOMAIN',
    'FEISHU_DM_ALLOW',
    'DSH_WORKDIR',
    'DSH_PERMISSION_MODE',
  ]
  const lines = [`# 由配置面板维护（${new Date().toISOString()}）`]
  for (const k of order) if (next[k] !== undefined) lines.push(`${k}=${next[k]}`)
  const rest = Object.keys(next).filter((k) => !order.includes(k)).sort()
  if (rest.length) {
    lines.push('')
    lines.push('# 其它（面板不管理，原样保留）')
    for (const k of rest) lines.push(`${k}=${next[k]}`)
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

// ───────────────────────────── 动作 ─────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startBot(name) {
  if (livePidFor(name)) return summaryFor(name)
  const child = spawn(process.execPath, [BOT_MJS, '--bot', name], {
    cwd: HERE,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  for (let i = 0; i < 24; i++) {
    await sleep(500)
    if (livePidFor(name)) break
  }
  await sleep(1200) // 等它把 ws 连上
  return summaryFor(name)
}

function stopBot(name) {
  const pid = livePidFor(name)
  if (pid) {
    try {
      execFile('taskkill', ['/PID', String(pid), '/F'], () => {})
    } catch {}
  }
  try {
    fs.unlinkSync(lockFileFor(name))
  } catch {}
  return summaryFor(name)
}

async function autostart(name, action) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await execFileP(
    fs.existsSync(ps) ? ps : 'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'autostart.ps1'), '-Action', action, '-Bot', name],
    { timeout: 30000, windowsHide: true },
  )
  return stdout.trim()
}

async function autostartState(name) {
  try {
    return await autostart(name, 'status')
  } catch {
    return 'unknown'
  }
}

function tailLog(name, lines) {
  try {
    const file = path.join(stateDirFor(name), 'bot.log')
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return text.split(/\r?\n/).slice(-lines).join('\n')
  } catch {
    return '(还没有日志)'
  }
}

async function checkBot(name) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [BOT_MJS, '--bot', name, '--check'], {
      cwd: HERE,
      timeout: 25000,
      windowsHide: true,
    })
    return (stdout + stderr).split(/\r?\n/).filter((l) => l && !/UNDICI|trace-warnings/.test(l)).join('\n')
  } catch (err) {
    const out = `${err.stdout || ''}${err.stderr || ''}`
    return out.split(/\r?\n/).filter((l) => l && !/UNDICI|trace-warnings/.test(l)).join('\n') || String(err.message)
  }
}

// ───────────────────────────── HTTP ─────────────────────────────

const MAX_BODY = 64 * 1024

function json(res, code, data) {
  const body = JSON.stringify(data, null, 2)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(new Error('JSON 解析失败'))
      }
    })
    req.on('error', reject)
  })
}

function cookieToken(req) {
  const raw = req.headers.cookie || ''
  const m = raw.match(/(?:^|;\s*)panel=([^;]+)/)
  return m ? decodeURIComponent(m[1]) : ''
}

async function handleApi(req, res, url) {
  if (cookieToken(req) !== TOKEN && req.headers['x-panel-token'] !== TOKEN) {
    return json(res, 401, { error: '未授权：请用启动时打印的带 token 链接打开面板' })
  }
  const action = url.pathname.replace('/api/', '')
  const q = url.searchParams

  if (action === 'state' && req.method === 'GET') {
    const names = listNames()
    const profiles = []
    for (const n of names) {
      const s = summaryFor(n)
      s.autostart = await autostartState(n)
      profiles.push(s)
    }
    return json(res, 200, { workspace: WORKSPACE, workspaces: RECENT_WORKSPACES.slice(0, 8), profiles, modes: MODES, port: PORT })
  }

  if (action === 'log' && req.method === 'GET') {
    return json(res, 200, { text: tailLog(q.get('name') || 'default', Math.min(Number(q.get('lines')) || 200, 2000)) })
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })

  let body
  try {
    body = await readBody(req)
  } catch (err) {
    return json(res, 400, { error: String(err.message || err) })
  }
  const name = String(body.name || '').trim()

  if (action === 'save') {
    if (!NAME_RE.test(name)) return json(res, 400, { error: '名字只允许字母/数字/_/-，最长 32' })
    const mode = String(body.permissionMode || 'danger-full-access')
    if (!MODES.includes(mode)) return json(res, 400, { error: '沙箱模式不合法' })
    const workdir = String(body.workdir || '').trim() || WORKSPACE
    if (!fs.existsSync(workdir) || !fs.statSync(workdir).isDirectory())
      return json(res, 400, { error: `工作目录不存在：${workdir}` })

    const existing = readEnvFile(envFileFor(name))
    const appId = String(body.appId || '').trim()
    const effectiveAppId = appId || existing.LARK_APP_ID || ''
    const effectiveSecret = String(body.appSecret || '').trim() || existing.LARK_APP_SECRET || ''
    if (name !== 'default' && !effectiveAppId)
      return json(res, 400, { error: '命名机器人必须自己填飞书 App ID（不能共用其它机器人的应用）' })
    if (name !== 'default' && !effectiveSecret)
      return json(res, 400, { error: '命名机器人必须填 App Secret' })

    // 同一个飞书应用不能给两个 profile，否则长连接会抢事件
    for (const other of listNames()) {
      if (other === name) continue
      if (envFor(other).LARK_APP_ID && envFor(other).LARK_APP_ID === effectiveAppId) {
        return json(res, 400, { error: `应用 ${effectiveAppId} 已经被机器人 "${other}" 占用；一个飞书应用只能绑一个机器人` })
      }
    }

    writeEnvFor(name, {
      appId,
      appSecret: body.appSecret,
      domain: body.domain,
      dmAllow: body.dmAllow,
      workdir,
      permissionMode: mode,
    })
    const running = livePidFor(name)
    if (running && body.restartAfterSave) {
      stopBot(name)
      await sleep(800)
      await startBot(name)
    }
    return json(res, 200, { ok: true, profile: summaryFor(name) })
  }

  if (!NAME_RE.test(name)) return json(res, 400, { error: '参数无效' })

  if (action === 'start') return json(res, 200, { profile: await startBot(name) })
  if (action === 'stop') return json(res, 200, { profile: stopBot(name) })
  if (action === 'restart') {
    stopBot(name)
    await sleep(800)
    return json(res, 200, { profile: await startBot(name) })
  }
  if (action === 'check') return json(res, 200, { output: await checkBot(name) })

  if (action === 'autostart') {
    const want = Boolean(body.enabled)
    const result = await autostart(name, want ? 'enable' : 'disable')
    return json(res, 200, { state: result })
  }

  if (action === 'delete') {
    if (name === 'default') return json(res, 400, { error: 'default 不能删除' })
    stopBot(name)
    await autostart(name, 'remove').catch(() => {})
    fs.rmSync(path.join(BOTS_ROOT, name), { recursive: true, force: true })
    fs.rmSync(stateDirFor(name), { recursive: true, force: true })
    return json(res, 200, { ok: true })
  }

  if (action === 'start-workspace') {
    const dir = String(body.dir || WORKSPACE)
    const hit = listNames().find((n) => envFor(n).DSH_WORKDIR === dir)
    if (!hit) return json(res, 404, { error: `还没有绑定到 ${dir} 的机器人，请先新建一个` })
    return json(res, 200, { profile: await startBot(hit), name: hit })
  }

  return json(res, 404, { error: `未知操作 ${action}` })
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)

  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((err) => json(res, 500, { error: String(err?.message || err) }))
    return
  }

  if (url.pathname !== '/' && url.pathname !== '/index.html') {
    res.writeHead(404).end('not found')
    return
  }

  // 根路径：有 token 就换 cookie，没有就看 cookie
  const token = url.searchParams.get('token')
  if (token === TOKEN) {
    res.writeHead(302, {
      location: './',
      'set-cookie': `panel=${encodeURIComponent(TOKEN)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`,
    })
    res.end()
    return
  }
  if (cookieToken(req) !== TOKEN) {
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      '<meta charset="utf-8"><body style="font:15px system-ui;padding:40px">' +
        '<h3>未授权</h3><p>请用启动面板时打印的带 <code>?token=…</code> 的链接打开。</p></body>',
    )
    return
  }
  try {
    const html = fs.readFileSync(PANEL_HTML, 'utf8')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`读取 ${PANEL_HTML} 失败：${err.message}`)
  }
})

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}/?token=${TOKEN}`
  console.log(`\n  feishu-dsh-bot 配置面板\n`)
  console.log(`  ${url}\n`)
  console.log(`  当前工作区：${WORKSPACE}`)
  console.log(`  机器人目录：${BOTS_ROOT}`)
  console.log(`  按 Ctrl+C 退出（不影响已启动的机器人）\n`)

  if (!process.env.PANEL_NO_OPEN) {
    try {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true })
      child.unref()
    } catch {}
  }
})
