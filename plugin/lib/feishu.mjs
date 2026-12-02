/**
 * 飞书这一侧的全部协议细节：建长连接、发消息、把 markdown 洗成飞书能渲染的样子。
 *
 * 这层刻意不碰 DSH：输入是 chatId + 文本，输出是 channel 句柄和发送函数，
 * 这样 M2 的 agent 桥、M3 的侧栏页都能复用同一份实现，也方便用假 channel 单测。
 *
 * 与 bot.mjs 的差别只有一处：不再有模块级全局 channel 和 transport，
 * 所有函数都显式接一个 channel 实例（插件可能被 HMR 重载，全局状态会漏）。
 */
import { createRequire } from 'node:module'
import * as Lark from '@larksuiteoapi/node-sdk'

// 代理支持是可选依赖：ESM 里没有 require，用 createRequire 才能"装了就用、没装就跳过"。
const require = createRequire(import.meta.url)

export { Lark }

/** 与 bot.mjs 一致的默认单条上限：飞书文本消息有长度限制。 */
export const DEFAULT_MAX_CHARS = 3500

/**
 * 域名归一：SDK 要的是完整 URL（Lark.Domain.Feishu = https://open.feishu.cn），
 * 而配置里人写的一般是裸域名 open.feishu.cn——这里统一翻译，别让用户踩 Invalid URL。
 */
export function normalizeDomain(value) {
  const raw = String(value || '').trim()
  if (!raw) return Lark.Domain.Feishu
  if (/^https?:\/\//i.test(raw)) return raw
  return /larksuite\.com$/i.test(raw) ? Lark.Domain.Lark : Lark.Domain.Feishu
}

/**
 * 建一个飞书长连接 channel。
 *
 * @param {object} options
 * @param {string} options.appId
 * @param {string} options.appSecret
 * @param {string} [options.domain] - open.feishu.cn / open.larksuite.com（也接受完整 URL）
 * @param {string[]} [options.dmAllow] - 私聊 open_id 白名单
 * @param {string[]} [options.groupAllow] - 群 chat_id 白名单
 * @param {number} [options.maxChars]
 * @param {string} [options.proxy] - WS_PROXY，形如 http://127.0.0.1:7897
 * @param {(level: string, message: string) => void} [options.log]
 */
export function createFeishuChannel(options) {
  const log = options.log ?? (() => {})
  const channelOptions = {
    appId: options.appId,
    appSecret: options.appSecret,
    domain: normalizeDomain(options.domain),
    loggerLevel: Lark.LoggerLevel.info,
    source: 'dsh-feishu-bridge',
    includeRawEvent: false,
    policy: {
      dmMode: 'allowlist',
      dmAllowlist: options.dmAllow ?? [],
      groupAllowlist: options.groupAllow ?? [],
      requireMention: true,
      respondToMentionAll: false,
    },
    safety: {
      dedup: { ttl: 10 * 60_000, maxEntries: 500 },
      chatQueue: { enabled: true },
      staleMessageWindowMs: 10 * 60_000,
    },
    outbound: { textChunkLimit: options.maxChars ?? DEFAULT_MAX_CHARS },
  }

  if (options.proxy) {
    try {
      const { HttpsProxyAgent } = require('https-proxy-agent')
      channelOptions.agent = new HttpsProxyAgent(options.proxy)
      log('info', `长连接走代理 ${options.proxy}`)
    } catch {
      log('warn', '配置了代理但没装 https-proxy-agent，改为直连')
    }
  }

  return Lark.createLarkChannel(channelOptions)
}

// ─────────────────── markdown → 飞书能渲染的样子 ───────────────────
// 飞书 post 的 md 元素支持粗体/斜体/行内码/代码块/链接/列表/引用/标题；
// 不支持 GFM 表格、HTML 标签、`---` 分隔线，这三类在这里转成人话。

const FENCE_PLACEHOLDER = '\u0000CB'

/** 先把围栏代码块摘出来，避免后面的正则改到代码里的 # - | */
function protectFences(md) {
  const blocks = []
  const text = md.replace(/(^|\n)(`{3,})([^\n]*)\n[\s\S]*?\n\2(?=\n|$)/g, (match, prefix) => {
    const block = match.slice(prefix.length)
    blocks.push(block)
    return `${prefix}${FENCE_PLACEHOLDER}${blocks.length - 1}\u0000`
  })
  return { text, blocks }
}

function restoreFences(text, blocks) {
  return text.replace(/\u0000CB(\d+)\u0000/g, (_, index) => blocks[Number(index)] ?? '')
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

/** GFM 表格 → 「- **表头**：值 · 值」；飞书渲染表格只会显示一堆竖线。 */
function convertTables(text) {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const isRow = /^\s*\|.*\|\s*$/.test(lines[i])
    const next = lines[i + 1] ?? ''
    const isSeparator = /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(next) && next.includes('-')
    if (isRow && isSeparator) {
      const header = splitRow(lines[i])
      i += 2
      const rows = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(splitRow(lines[i]))
        i += 1
      }
      i -= 1
      for (const cells of rows) {
        if (!cells.some((cell) => cell)) continue
        const label = cells[0] || header[0] || ''
        const rest = cells.slice(1).filter((cell) => cell)
        out.push(rest.length ? `- **${label}**：${rest.join(' · ')}` : `- ${label}`)
      }
      out.push('')
      continue
    }
    out.push(lines[i])
  }
  return out.join('\n')
}

/**
 * 把 markdown 洗成飞书能渲染的写法。纯函数，方便单测。
 *
 * @param {string} md
 * @returns {string}
 */
export function sanitizeMarkdown(md) {
  const { text, blocks } = protectFences(String(md ?? ''))
  let result = text
  // HTML 标签（保留飞书的 <at ...> 提及语法）
  result = result.replace(/<(?!\/?at\b)[a-zA-Z/][^>]*>/g, '')
  // 水平分隔线
  result = result.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '————————')
  result = convertTables(result)
  result = result.replace(/\n{3,}/g, '\n\n')
  return restoreFences(result, blocks).trim()
}

/** 按行切分，尽量不把围栏代码块劈成两半；劈开就会露出 ```。 */
export function chunkMarkdown(md, size = DEFAULT_MAX_CHARS) {
  if (md.length <= size) return [md]
  const lines = md.split('\n')
  const chunks = []
  let current = []
  let currentLen = 0
  let openFence = null

  const flush = () => {
    let body = current.join('\n')
    if (openFence) body += `\n${openFence}` // 先收口，下一块重新开
    if (body.trim()) chunks.push(body)
    current = openFence ? [openFence] : []
    currentLen = openFence ? openFence.length + 1 : 0
  }

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,})/)
    if (fenceMatch) {
      if (openFence) openFence = null
      else openFence = fenceMatch[1]
    }
    if (currentLen + line.length + 1 > size && current.length) {
      const keepFence = openFence
      flush()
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

/** 纯文本分条：按行切，别把一句话切一半。 */
export function chunkText(text, size = DEFAULT_MAX_CHARS) {
  const out = []
  let rest = String(text ?? '')
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size * 0.5) cut = size
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest.length) out.push(rest)
  return out
}

/**
 * 发纯文本（状态条、命令回执走这条）。
 *
 * @returns {Promise<string|undefined>} 第一条消息的 message_id
 */
export async function sendText(channel, chatId, text, { replyTo, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const chunks = chunkText(text, maxChars)
  let firstId
  for (let i = 0; i < chunks.length; i++) {
    const sent = await channel.send(
      chatId,
      { text: chunks[i] },
      i === 0 && replyTo ? { replyTo } : {},
    )
    firstId ??= sent?.messageId
  }
  return firstId
}

/**
 * 发 markdown（正文走这条，飞书渲染成富文本而不是把 ** 和 | 原样吐出来）。
 *
 * @returns {Promise<string|undefined>} 第一条消息的 message_id
 */
export async function sendMarkdown(channel, chatId, md, { replyTo, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const chunks = chunkMarkdown(sanitizeMarkdown(md), maxChars)
  let firstId
  for (let i = 0; i < chunks.length; i++) {
    const sent = await channel.send(
      chatId,
      { markdown: chunks[i] },
      i === 0 && replyTo ? { replyTo } : {},
    )
    firstId ??= sent?.messageId
  }
  return firstId
}

/** 状态条的一句话摘要：`pwsh · 跑一下 npm test`，太长就截断。 */
export function describeTool(tool, input) {
  const args = input ?? {}
  const hint =
    args.description || args.command || args.file_path || args.pattern || args.query || args.prompt || ''
  const short = String(hint).replace(/\s+/g, ' ').slice(0, 60)
  return short ? `${tool} · ${short}` : String(tool || 'tool')
}

/** 把消息里能当正文的内容抽出来；图片/文件现在只回一句提示。 */
export function contentOf(message) {
  const text = (message?.content || '').trim()
  if (text) return text
  if (message?.resources?.length) {
    const kinds = [...new Set(message.resources.map((resource) => resource.type))].join('/')
    return `[用户发来 ${kinds}，当前桥只处理文字——请改用文字描述]`
  }
  return ''
}
