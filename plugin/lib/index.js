/**
 * @local/dsh-feishu —— 飞书 ⇄ DSH 桥的 Host 半边。
 *
 *   DSH 宿主进程
 *     ├─ 本插件（可以有多行 = 多个机器人，每个飞书应用一行）
 *     ├─ ctx.agents：每条飞书消息驱动一个进程内 agent（不再 spawn 子进程）
 *     └─ session：落盘，桌面会话列表里看得见同一条会话
 *
 * 一行 = 一个机器人 = 一个飞书应用 = 一个配置块：
 *   - id: feishu-bridge            → botName: default
 *   - id: feishu-bridge-<名字>      → 其它机器人
 * 所有实例在同一进程里，共享一份登记表（lib/registry.mjs），HTTP 配置页只由
 * 第一个挂上的实例提供，但它能列出/操作全部机器人。
 *
 * 文件分工：
 *   feishu.mjs        飞书协议（长连接、发送、markdown 清洗）
 *   agent.mjs         进程内 agent（创建/恢复、preset、权限、事件映射）
 *   bridge.mjs        业务（串行队列、命令、状态条、会话映射）
 *   http.mjs          内置配置页 + API（多机器人）
 *   config-file.mjs   读写 profile 里本插件的 YAML 行
 *   registry.mjs      进程内机器人登记表
 *   index.js          本文件：读配置、装配、生命周期
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBridge } from './bridge.mjs'
import { rowIdFor } from './config-file.mjs'
import { createFeishuChannel, Lark, normalizeDomain } from './feishu.mjs'
import { attachHttp } from './http.mjs'
import { httpOwner, registerBot, unregisterBot } from './registry.mjs'

export const name = 'feishu-bridge'

/**
 * 只声明真正必需的宿主服务。permissionPresets / agentPresets / webServer /
 * agentDefaultModel 用 ctx.get() 按需取——少一个也不该让插件整个不加载。
 */
export const inject = ['agents', 'sessions']

/** 配置默认值；与 cordis.patch.yml 里的注释保持一致。 */
const DEFAULTS = {
  botName: 'default',
  appId: '',
  appSecret: '',
  domain: 'open.feishu.cn',
  dmAllow: [],
  groupAllow: [],
  workdir: '',
  permissionMode: 'danger-full-access',
  turnTimeoutMs: 3_600_000,
  ackDelayMs: 2500,
  progressIntervalMs: 8000,
  maxChars: 3500,
  /** 连续多少轮后自动换新会话；0 = 关闭 */
  maxTurns: 0,
  /** 上一次请求的 inputTokens 超过多少就换新会话；0 = 关闭 */
  maxContextTokens: 0,
  proxy: '',
  enabled: true,
  statusFile: '',
  stateFile: '',
  devPrompt: '',
  devOut: '',
  devHttp: false,
}

const MODES = ['danger-full-access', 'workspace-write', 'read-only']
const BOT_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

/** 凭据只进内存、只显示掩码；日志和 UI 都不该出现明文。 */
function maskId(value) {
  if (!value) return '(未设置)'
  return value.length <= 14 ? value : `${value.slice(0, 10)}…${value.slice(-4)}`
}

function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean)
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  }
  return []
}

function positiveNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/**
 * 把 YAML 里的原始 config 归一成插件内部用的形状。
 * 缺字段用默认值补齐，写错的沙箱模式直接回落到默认值并告警——
 * 一行配置写错不该让整个 profile 起不来。
 *
 * @param {Record<string, unknown>} raw
 * @param {(message: string) => void} warn
 */
export function normalizeConfig(raw, warn) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const env = typeof process === 'object' ? process.env : {}
  const pick = (key) => (input[key] === undefined || input[key] === null ? DEFAULTS[key] : input[key])

  const botName = String(pick('botName') || DEFAULTS.botName).trim()
  if (!BOT_NAME_RE.test(botName)) {
    warn(`botName "${botName}" 不合法（只允许字母/数字/_/-，最长 32），已回落到 default`)
  }
  const safeBotName = BOT_NAME_RE.test(botName) ? botName : DEFAULTS.botName

  const appId = String(pick('appId') || env.LARK_APP_ID || '').trim()
  const appSecret = String(pick('appSecret') || env.LARK_APP_SECRET || '').trim()
  const permissionMode = String(pick('permissionMode') || DEFAULTS.permissionMode)
  if (!MODES.includes(permissionMode)) {
    warn(`permissionMode "${permissionMode}" 不合法，已回落到 ${DEFAULTS.permissionMode}`)
  }

  const stateFile = String(pick('stateFile') || '').trim()
  const statusFile = String(pick('statusFile') || '').trim()
  const perBotDir = path.join(os.homedir(), '.dsh', 'storages', 'feishu-bridge', safeBotName)

  return {
    botName: safeBotName,
    appId,
    appSecret,
    domain: String(pick('domain') || DEFAULTS.domain).trim(),
    dmAllow: toList(pick('dmAllow')),
    groupAllow: toList(pick('groupAllow')),
    workdir: String(pick('workdir') || '').trim(),
    permissionMode: MODES.includes(permissionMode) ? permissionMode : DEFAULTS.permissionMode,
    turnTimeoutMs: positiveNumber(pick('turnTimeoutMs'), DEFAULTS.turnTimeoutMs),
    ackDelayMs: positiveNumber(pick('ackDelayMs'), DEFAULTS.ackDelayMs),
    progressIntervalMs: Number(pick('progressIntervalMs')) >= 0 ? Number(pick('progressIntervalMs')) : DEFAULTS.progressIntervalMs,
    maxChars: positiveNumber(pick('maxChars'), DEFAULTS.maxChars),
    maxTurns: Number(pick('maxTurns')) > 0 ? Number(pick('maxTurns')) : 0,
    maxContextTokens: Number(pick('maxContextTokens')) > 0 ? Number(pick('maxContextTokens')) : 0,
    proxy: String(pick('proxy') || '').trim(),
    enabled: pick('enabled') !== false,
    statusFile: statusFile || path.join(perBotDir, 'status.json'),
    stateFile: stateFile || path.join(perBotDir, 'chats.json'),
    devPrompt: String(pick('devPrompt') || '').trim(),
    devOut: String(pick('devOut') || '').trim(),
    devHttp: pick('devHttp') === true,
  }
}

/**
 * 找出真正在用的 profile patch：扫 ~/.dsh/profiles 下含这一行的文件。
 * 多机器人时按各自的 row id 找。
 */
function findConfigPath(rowId) {
  const root = path.join(os.homedir(), '.dsh', 'profiles')
  const needle = `- id: ${rowId}`
  try {
    for (const name of fs.readdirSync(root)) {
      const file = path.join(root, name, 'cordis.patch.yml')
      try {
        if (fs.readFileSync(file, 'utf8').includes(needle)) return file
      } catch {}
    }
  } catch {}
  return path.join(root, '<profile>', 'cordis.patch.yml')
}

/** 把状态快照写到 statusFile（排障用）。写失败绝不冒泡。 */
function writeStatusFile(file, status, warn) {
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(status, null, 2)}\n`, 'utf8')
  } catch (error) {
    warn(`写 statusFile 失败：${String(error?.message || error)}`)
  }
}

/**
 * 插件入口。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export async function apply(ctx, config) {
  const ring = []
  const pushLog = (level, message) => {
    ring.push(`${new Date().toISOString()} ${level} ${message}`)
    if (ring.length > 300) ring.shift()
  }
  const warn = (message) => {
    ctx.logger.warn(`feishu-bridge: ${message}`)
    pushLog('warn', message)
  }
  const info = (message) => {
    ctx.logger.info(`feishu-bridge: ${message}`)
    pushLog('info', message)
  }
  const cfg = normalizeConfig(config, warn)
  const rowId = rowIdFor(cfg.botName)
  const configPath = findConfigPath(rowId)

  const status = {
    version: '0.3.0',
    milestone: 'M4',
    botName: cfg.botName,
    rowId,
    startedAt: new Date().toISOString(),
    enabled: cfg.enabled,
    appId: maskId(cfg.appId),
    hasSecret: Boolean(cfg.appSecret),
    domain: cfg.domain,
    dmAllowCount: cfg.dmAllow.length,
    groupAllowCount: cfg.groupAllow.length,
    workdir: cfg.workdir || null,
    permissionMode: cfg.permissionMode,
    connected: false,
    chats: 0,
    model: null,
    lastError: null,
    lastTurnAt: null,
    lastReplyPreview: null,
    sessionPermission: null,
    sessionPreset: null,
  }

  const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
  if (selection) status.model = `${selection.provider}/${selection.model}`

  /** 桥的日志出口：既进宿主日志，也进配置页的环形缓冲（error 也要能看到）。 */
  const log = (level, message) => {
    ctx.logger[level]?.(`feishu-bridge[${cfg.botName}]: ${message}`)
    pushLog(level, message)
  }

  info(
    `已加载 v${status.version}（${status.milestone}）bot=${cfg.botName} app=${status.appId} 域名=${cfg.domain} ` +
      `白名单=${cfg.dmAllow.length}人/${cfg.groupAllow.length}群 沙箱=${cfg.permissionMode} 模型=${status.model ?? '-'}`,
  )

  /** @type {{ close(): Promise<void> } | undefined} */
  let bridge
  let channel
  /** @type {{ dispose(): void } | undefined} */
  let http
  let disconnected = false

  const stop = async () => {
    try {
      http?.dispose()
    } catch {}
    http = undefined
    try {
      await bridge?.close()
    } catch (error) {
      warn(`关闭桥失败：${String(error?.message || error)}`)
    }
    try {
      await channel?.disconnect?.()
    } catch {}
    disconnected = true
    status.connected = false
    writeStatusFile(cfg.statusFile, { ...status, loaded: false, unloadedAt: new Date().toISOString() }, warn)
  }

  ctx.effect(() => () => {
    info('已卸载')
    unregisterBot(cfg.botName, handle)
    void stop()
  })

  /** 供登记表 / 配置页使用的实例句柄。 */
  const handle = {
    botName: cfg.botName,
    rowId,
    configPath,
    status,
    logs: () => ring.slice(-200),
    chats: () =>
      [...(bridge?.chats ?? new Map())].map(([chatId, rec]) => ({
        chatId,
        sessionId: rec.sessionId,
        cwd: rec.cwd,
      })),
    reconnect: async () => {
      if (!channel) throw new Error('这个机器人没有在跑长连接')
      await channel.disconnect?.().catch?.(() => {})
      status.connected = false
      await channel.connect()
      status.connected = true
      info('长连接已手动重建')
    },
    /** 用新凭据验一次 token，不开长连接。 */
    check: async (creds) => {
      if (!creds.appId || !creds.appSecret) return { ok: false, error: '缺少 App ID / App Secret' }
      try {
        const client = new Lark.Client({
          appId: creds.appId,
          appSecret: creds.appSecret,
          domain: normalizeDomain(creds.domain),
        })
        const res = await client.request({
          method: 'POST',
          url: '/open-apis/auth/v3/tenant_access_token/internal',
          data: { app_id: creds.appId, app_secret: creds.appSecret },
        })
        if (res?.code === 0) return { ok: true, message: `token 有效期 ${res.expire ?? '?'}s` }
        return { ok: false, error: `飞书返回 code=${res?.code} ${res?.msg ?? ''}` }
      } catch (error) {
        return { ok: false, error: String(error?.message || error) }
      }
    },
  }
  registerBot(cfg.botName, handle)

  // ── 开发自测：不连飞书，用一个假 channel 把整条链路跑一遍 ──
  if (cfg.devPrompt) {
    const sent = []
    const fakeChannel = {
      send: async (chatId, input, options) => {
        const id = `fake-${sent.length + 1}`
        sent.push({ kind: 'send', chatId, input, options, messageId: id })
        return { messageId: id }
      },
      editMessage: async (messageId, text) => {
        sent.push({ kind: 'edit', messageId, text })
      },
    }
    try {
      bridge = createBridge({
        ctx,
        // 自测不许污染真实映射：用一个贴着 devOut 的独立 chats 文件。
        cfg: { ...cfg, stateFile: `${cfg.devOut || path.join(os.tmpdir(), 'feishu-dev-out.json')}.chats.json` },
        channel: fakeChannel,
        log,
        state: status,
      })
      bridge.onMessage({
        chatId: 'dev-chat',
        senderId: 'dev-user',
        chatType: 'p2p',
        messageId: 'dev-message',
        content: cfg.devPrompt,
      })
      await bridge.waitIdle()
      if (cfg.devOut) {
        fs.mkdirSync(path.dirname(cfg.devOut), { recursive: true })
        fs.writeFileSync(cfg.devOut, `${JSON.stringify({ sent, status }, null, 2)}\n`, 'utf8')
      }
      info(`devPrompt 完成：发出 ${sent.length} 条`)
    } catch (error) {
      warn(`devPrompt 失败：${String(error?.message || error)}`)
      if (cfg.devOut) {
        try {
          fs.mkdirSync(path.dirname(cfg.devOut), { recursive: true })
          fs.writeFileSync(
            cfg.devOut,
            `${JSON.stringify({ error: String(error?.message || error), stack: error?.stack, sent }, null, 2)}\n`,
            'utf8',
          )
        } catch {}
      }
    }
    writeStatusFile(cfg.statusFile, { ...status, loaded: true, mode: 'devPrompt' }, warn)
    return
  }

  if (!cfg.enabled) {
    info('enabled=false，跳过长连接')
    writeStatusFile(cfg.statusFile, { ...status, loaded: true }, warn)
    return
  }
  if (!cfg.appId || !cfg.appSecret) {
    warn(
      '缺少飞书应用凭据（appId/appSecret），长连接未启动；' +
        '填进 cordis.patch.yml 的 feishu-bridge.config 或设置 LARK_APP_ID / LARK_APP_SECRET 后重启',
    )
    writeStatusFile(cfg.statusFile, { ...status, loaded: true }, warn)
    return
  }
  if (cfg.dmAllow.length === 0 && cfg.groupAllow.length === 0) {
    warn('白名单为空，任何人都能触发；收到消息会先回对方 open_id，请及时收窄')
  }

  try {
    channel = createFeishuChannel({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      domain: cfg.domain,
      dmAllow: cfg.dmAllow,
      groupAllow: cfg.groupAllow,
      maxChars: cfg.maxChars,
      proxy: cfg.proxy,
      log: (level, message) => ctx.logger[level]?.(`feishu-bridge[${cfg.botName}]: ${message}`),
    })
  } catch (error) {
    status.lastError = String(error?.message || error)
    warn(`建立长连接失败：${status.lastError}`)
    writeStatusFile(cfg.statusFile, { ...status, loaded: true }, warn)
    return
  }

  const toldSender = new Set()
  channel.on('reject', (event) => {
    warn(`拒收 sender=${event.senderId} chat=${event.chatId} reason=${event.reason}`)
    if (event.reason !== 'sender_not_allowed' && event.reason !== 'dm_disabled') return
    if (toldSender.has(event.senderId)) return
    toldSender.add(event.senderId)
    channel
      .send(
        event.chatId,
        {
          text:
            `未授权：你的 open_id 是 ${event.senderId}\n` +
            '把这一行加进飞书机器人的 dmAllow（配置页或 profile 的 cordis.patch.yml）后重启 DSH。',
        },
        { replyTo: event.messageId },
      )
      .catch(() => {})
  })
  channel.on('error', (error) => {
    status.lastError = `${error.code}: ${error.message}`
    warn(`channel: ${status.lastError}`)
  })
  channel.on('reconnecting', () => warn('长连接断开，重连中…'))
  channel.on('reconnected', () => {
    status.connected = true
    info('长连接已重连')
  })
  channel.on('botAdded', (event) => info(`被拉进群 ${event.chatId}`))

  bridge = createBridge({ ctx, cfg, channel, log, state: status })
  channel.on('message', (message) => bridge.onMessage(message))

  // 配置页：整个进程只挂一次（第一个加载的实例负责），但能管所有机器人。
  if (httpOwner.botName === null) {
    httpOwner.botName = cfg.botName
    http = await attachHttp({ ctx, configPath, dev: cfg.devHttp, onMessage: (m) => bridge?.onMessage(m) })
    let origin = ''
    try {
      origin = ctx.get?.('webServer')?.getOrigin?.() ?? ''
    } catch {}
    if (http) info(`配置页由 ${cfg.botName} 挂载：${origin}/feishu`)
    else httpOwner.botName = null
  }

  // 显式建连：connect() 只在第一次握手成功后 resolve，失败要留在 lastError 里。
  Promise.resolve()
    .then(() => channel.connect?.())
    .then(() => {
      if (disconnected) return
      status.connected = true
      info(`✅ 长连接已建立：${maskId(cfg.appId)}（bot=${cfg.botName}）`)
      writeStatusFile(cfg.statusFile, { ...status, loaded: true }, warn)
    })
    .catch((error) => {
      status.connected = false
      status.lastError = String(error?.message || error)
      warn(`长连接建立失败：${status.lastError}`)
      writeStatusFile(cfg.statusFile, { ...status, loaded: true }, warn)
    })

  writeStatusFile(cfg.statusFile, { ...status, loaded: true }, warn)
}
