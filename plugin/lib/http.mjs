/**
 * 内置 HTTP 面：挂在 DSH 自己的 webServer 上，和 GUI 同源，不需要另起进程。
 *
 *   GET  /feishu                    配置页（多机器人）
 *   GET  /feishu/api/state          全部机器人：状态 + 配置（掩码）+ 会话 + 日志
 *   POST /feishu/api/config         保存某个机器人的配置（写回 YAML，宿主热重载）
 *   POST /feishu/api/check          用给定凭据换一次 token（不开长连接）
 *   POST /feishu/api/reconnect      重建某个机器人的长连接
 *   POST /feishu/api/bots/create    新建机器人（追加一行）
 *   POST /feishu/api/bots/delete    删除机器人（删掉那一行）
 *
 * 一个进程里可能加载了多个机器人实例，但配置页只有一份（谁先加载谁挂），
 * 所以页面数据一律来自共享登记表 lib/registry.mjs + profile 里的 YAML。
 */
import fs from 'node:fs'
import { appendEntry, listEntries, removeEntry, toList, writeEntry } from './config-file.mjs'
import { getBot, listBots } from './registry.mjs'
import { waitForService } from './wait.mjs'

const MODES = ['danger-full-access', 'workspace-write', 'read-only']
const BOT_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

// 页面单独放一个文件：省得在模板字符串里再转义一整套 HTML/JS。
const PAGE_HTML = (() => {
  try {
    return fs.readFileSync(new URL('./page.html', import.meta.url), 'utf8')
  } catch (error) {
    return `<!doctype html><meta charset="utf-8"><h3>page.html 缺失</h3><pre>${String(error?.message || error)}</pre>`
  }
})()

function sendJson(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data, null, 2))
}

function sendHtml(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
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

/** 掩码后的配置：appSecret 只回 hasSecret。 */
function maskConfig(config) {
  const { appSecret, ...rest } = config ?? {}
  return { ...rest, hasSecret: Boolean(appSecret) }
}

/**
 * 校验表单值并拼成要写回 YAML 的 patch。
 *
 * @param {Record<string, unknown>} body
 * @param {{appId?: string, appSecret?: string}} current - 文件里的现值（secret 留空时沿用）
 */
function normalizePatch(body, current) {
  const appId = String(body.appId ?? '').trim() || current.appId || ''
  const appSecret = String(body.appSecret ?? '').trim() || current.appSecret || ''
  if (!appId) throw new Error('App ID 不能为空')

  const domain = String(body.domain || 'open.feishu.cn').trim()
  const permissionMode = String(body.permissionMode || 'danger-full-access')
  if (!MODES.includes(permissionMode)) throw new Error(`沙箱模式不合法：${permissionMode}`)

  const num = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }

  return {
    appId,
    ...(appSecret ? { appSecret } : {}),
    domain,
    dmAllow: toList(body.dmAllow),
    groupAllow: toList(body.groupAllow),
    workdir: String(body.workdir ?? '').trim(),
    permissionMode,
    turnTimeoutMs: num(body.turnTimeoutMs, 3_600_000),
    ackDelayMs: num(body.ackDelayMs, 2500),
    progressIntervalMs: num(body.progressIntervalMs, 8000),
    maxChars: num(body.maxChars, 3500),
    maxTurns: num(body.maxTurns, 0),
    maxContextTokens: num(body.maxContextTokens, 0),
    proxy: String(body.proxy ?? '').trim(),
    enabled: body.enabled !== false,
  }
}

/**
 * 挂载配置页与 API。
 *
 * @param {object} options
 * @param {object} options.ctx
 * @param {string} options.configPath - profile 的 cordis.patch.yml
 * @param {boolean} [options.dev]
 * @param {(message: object) => void} [options.onMessage]
 */
export async function attachHttp({ ctx, configPath, dev = false, onMessage }) {
  const webServer = await waitForService(ctx, 'webServer', 5000)
  if (!webServer?.register) {
    ctx.logger?.info?.('feishu-bridge: 宿主没有 webServer，跳过内置配置页')
    return null
  }

  /** 合并「YAML 里的行」和「进程里活着的实例」。 */
  const snapshot = () => {
    const entries = listEntries(configPath)
    const loaded = new Map(listBots().map(({ botName, handle }) => [botName, handle]))
    const bots = entries.map((entry) => {
      const handle = loaded.get(entry.botName)
      return {
        botName: entry.botName,
        rowId: entry.rowId,
        loaded: Boolean(handle),
        config: maskConfig(entry.config),
        status: handle?.status ?? null,
        chats: handle?.chats() ?? [],
        logs: handle?.logs() ?? [],
      }
    })
    // 有实例但 YAML 里没找到（比如 profile 文件不在这个路径）：也要列出来
    for (const [botName, handle] of loaded) {
      if (bots.some((bot) => bot.botName === botName)) continue
      bots.push({
        botName,
        rowId: handle.rowId,
        loaded: true,
        config: maskConfig(handle.status),
        status: handle.status,
        chats: handle.chats(),
        logs: handle.logs(),
      })
    }
    return { configPath, dev, bots }
  }

  const disposers = []
  try {
    disposers.push(
      webServer.register({ kind: 'exact', path: '/feishu', handler: (req, res) => sendHtml(res, PAGE_HTML) }),
    )
    disposers.push(
      webServer.register({ kind: 'exact', path: '/feishu/', handler: (req, res) => sendHtml(res, PAGE_HTML) }),
    )
    disposers.push(
      webServer.register({
        kind: 'exact',
        path: '/feishu/api/state',
        handler: (req, res) => sendJson(res, 200, snapshot()),
      }),
    )

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: '/feishu/api/config',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
          try {
            const body = await readJsonBody(req)
            const botName = String(body.botName || 'default')
            const entry = listEntries(configPath).find((item) => item.botName === botName)
            if (!entry) throw new Error(`没有这个机器人：${botName}`)
            const patch = normalizePatch(body, {
              appId: entry.config.appId,
              appSecret: entry.config.appSecret,
            })
            const { backup } = writeEntry(configPath, botName, patch)
            ctx.logger?.info?.(`feishu-bridge: ${botName} 配置已写回（备份 ${backup}），等待热重载`)
            return sendJson(res, 200, { ok: true, backup })
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: '/feishu/api/check',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
          try {
            const body = await readJsonBody(req)
            const botName = String(body.botName || 'default')
            const bot = getBot(botName)
            const entry = listEntries(configPath).find((item) => item.botName === botName)
            const appId = String(body.appId ?? '').trim() || entry?.config.appId || ''
            const appSecret = String(body.appSecret ?? '').trim() || entry?.config.appSecret || ''
            const domain = String(body.domain ?? '').trim() || entry?.config.domain || 'open.feishu.cn'

            if (bot?.check) return sendJson(res, 200, await bot.check({ appId, appSecret, domain }))

            // 机器人还没加载（比如刚建好）：这里直接换 token，不依赖实例
            const { Lark, normalizeDomain } = await import('./feishu.mjs')
            const client = new Lark.Client({ appId, appSecret, domain: normalizeDomain(domain) })
            const token = await client.request({
              method: 'POST',
              url: '/open-apis/auth/v3/tenant_access_token/internal',
              data: { app_id: appId, app_secret: appSecret },
            })
            return sendJson(res, token?.code === 0 ? 200 : 400, token?.code === 0
              ? { ok: true, message: `token 有效期 ${token.expire ?? '?'}s` }
              : { ok: false, error: `飞书返回 code=${token?.code} ${token?.msg ?? ''}` })
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: '/feishu/api/reconnect',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
          try {
            const body = await readJsonBody(req)
            const botName = String(body.botName || 'default')
            const bot = getBot(botName)
            if (!bot) throw new Error(`机器人 ${botName} 还没被宿主加载`)
            await bot.reconnect()
            return sendJson(res, 200, { ok: true })
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: '/feishu/api/bots/create',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
          try {
            const body = await readJsonBody(req)
            const botName = String(body.botName || '').trim()
            if (!BOT_NAME_RE.test(botName)) throw new Error('名字只允许字母/数字/_/-，最长 32')
            if (botName === 'default') throw new Error('default 已存在')
            const appId = String(body.appId || '').trim()
            const appSecret = String(body.appSecret || '').trim()
            if (!appId || !appSecret) throw new Error('App ID 与 App Secret 都要填')

            // 一个飞书应用只能绑一个机器人，否则两条长连接会随机抢事件
            const used = listEntries(configPath).find((item) => item.config.appId === appId)
            if (used) throw new Error(`这个应用已经绑在机器人 "${used.botName}" 上了`)

            appendEntry(configPath, botName, {
              appId,
              appSecret,
              domain: String(body.domain || 'open.feishu.cn').trim(),
              dmAllow: toList(body.dmAllow),
              groupAllow: [],
              workdir: String(body.workdir || '').trim(),
              permissionMode: 'danger-full-access',
              turnTimeoutMs: 3_600_000,
              ackDelayMs: 2500,
              progressIntervalMs: 8000,
              maxChars: 3500,
              proxy: '',
              enabled: true,
            })
            ctx.logger?.info?.(`feishu-bridge: 已创建机器人 ${botName}，等待宿主加载`)
            return sendJson(res, 200, { ok: true, botName })
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: '/feishu/api/bots/delete',
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
          try {
            const body = await readJsonBody(req)
            const botName = String(body.botName || '')
            removeEntry(configPath, botName)
            ctx.logger?.info?.(`feishu-bridge: 已删除机器人 ${botName}`)
            return sendJson(res, 200, { ok: true, botName })
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
          }
        },
      }),
    )

    if (dev && onMessage) {
      disposers.push(
        webServer.register({
          kind: 'exact',
          path: '/feishu/api/dev-message',
          handler: async (req, res) => {
            if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
            try {
              const body = await readJsonBody(req)
              const chatId = String(body.chatId || '').trim()
              const content = String(body.content || '').trim()
              if (!chatId || !content) return sendJson(res, 400, { error: 'chatId 和 content 都要有' })
              onMessage({ chatId, senderId: String(body.senderId || 'dev'), chatType: 'p2p', content })
              return sendJson(res, 200, { ok: true, chatId })
            } catch (error) {
              return sendJson(res, 400, { error: String(error?.message || error) })
            }
          },
        }),
      )
    }
  } catch (error) {
    ctx.logger?.warn?.(`feishu-bridge: 注册配置页路由失败：${String(error?.message || error)}`)
    return null
  }

  return {
    dispose() {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {}
      }
    },
  }
}
