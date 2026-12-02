/**
 * 飞书长连接预检：用真实凭据连一次、拿到机器人身份、再断开。
 * 不启动任何 agent，也不接消息，只为确认「凭据 + 网络 + 长连接」这条路通。
 *
 *   node plugin/test/feishu-connect.check.mjs
 *
 * 凭据读取顺序：环境变量 → ~/.claude/channels/lark/.env（沿用旧 bot 的那套）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFeishuChannel } from '../lib/feishu.mjs'

function readEnvFile(file) {
  const out = {}
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
      if (m) out[m[1]] = m[2].replace(/^["'](.*)["']$/, '$1').trim()
    }
  } catch {}
  return out
}

const fallback = readEnvFile(path.join(os.homedir(), '.claude', 'channels', 'lark', '.env'))
const appId = process.env.LARK_APP_ID || fallback.LARK_APP_ID
const appSecret = process.env.LARK_APP_SECRET || fallback.LARK_APP_SECRET
const domain = process.env.LARK_DOMAIN || fallback.LARK_DOMAIN || 'open.feishu.cn'

if (!appId || !appSecret) {
  console.error('缺少 LARK_APP_ID / LARK_APP_SECRET')
  process.exit(1)
}

const channel = createFeishuChannel({
  appId,
  appSecret,
  domain,
  dmAllow: [process.env.FEISHU_DM_ALLOW || ''].filter(Boolean),
  log: (level, message) => console.log(`[${level}] ${message}`),
})

channel.on('error', (error) => console.log('[error]', error.code, error.message))
channel.on('reconnecting', () => console.log('[warn] 重连中'))
channel.on('reconnected', () => console.log('[info] 已重连'))

const started = Date.now()
try {
  await channel.connect()
  const bot = channel.botIdentity
  console.log(`✅ 长连接成功（${Date.now() - started}ms）：${bot?.name ?? bot?.appName ?? '(未知)'} ${bot?.openId ?? ''}`)
  const ws = channel.getConnectionStatus?.()
  console.log('ws:', JSON.stringify(ws ?? null).slice(0, 300))
} catch (error) {
  console.error(`❌ 长连接失败（${Date.now() - started}ms）：${String(error?.message || error)}`)
  process.exitCode = 1
} finally {
  await channel.disconnect().catch(() => {})
  console.log('已断开，未留下第二条连接')
}
