/**
 * 桥的「业务层」：每条飞书私聊一条串行队列，命令与普通消息分流，
 * 状态条（收到 → 干活中 → 完成）和正文的分条发送都在这里。
 *
 * 与 bot.mjs 的 handlePrompt/handleCommand 是同一套行为，差别只有两点：
 *   1. 不再 spawn 子进程，而是 ensureAgent + runTurn（进程内）；
 *   2. 会话映射不再写 state.json，而是写 DSH 自己的 storages 目录，插件卸载时能收干净。
 *
 * 这层不直接碰飞书协议（那在 feishu.mjs）也不直接碰 agent（那在 agent.mjs），
 * 所以可以用假的 channel / 假 agent 跑测试。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureAgent, runTurn } from './agent.mjs'
import { contentOf, describeTool, sendMarkdown, sendText } from './feishu.mjs'

const HELP = [
  '我在，直接发消息就行。消息会交给这台电脑上的 DSH 干活，结果回这里。',
  '',
  '/new            开一段新会话（清掉之前的上下文）',
  '/status         看当前会话、目录、队列',
  '/cwd <路径>     换个工作目录再聊',
  '/stop           掐掉正在跑的这一轮',
  '/help           这条说明',
].join('\n')

/** 原子写：先写临时文件再 rename，避免断电留下半个 JSON。 */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

/**
 * @param {object} options
 * @param {object} options.ctx - 插件 context
 * @param {object} options.cfg - 归一后的插件配置
 * @param {object} options.channel - 飞书 channel（createFeishuChannel 的返回值）
 * @param {(level: string, message: string) => void} options.log
 * @param {object} [options.state] - 供 M3/statusFile 读的可观测状态
 */
export function createBridge({ ctx, cfg, channel, log, state }) {
  const chatsFile = cfg.stateFile || path.join(ctx.baseDir || process.cwd(), 'feishu-chats.json')
  const persisted = readJson(chatsFile)
  /** chatId → { cwd, sessionId, agent, queued } */
  const chats = new Map(Object.entries(persisted.chats ?? {}))
  const queues = new Map()
  const runners = new Map()

  const persist = () => {
    const out = {}
    for (const [chatId, rec] of chats) {
      out[chatId] = {
        cwd: rec.cwd,
        sessionId: rec.sessionId ?? null,
        turns: rec.turns ?? 0,
        lastInputTokens: rec.lastInputTokens ?? 0,
      }
    }
    try {
      writeJsonAtomic(chatsFile, { chats: out })
    } catch (error) {
      log('warn', `写会话映射失败：${String(error?.message || error)}`)
    }
  }

  const defaultCwd = () => cfg.workdir || process.cwd()

  const recFor = (chatId) => {
    let rec = chats.get(chatId)
    if (!rec) {
      rec = { cwd: defaultCwd() }
      chats.set(chatId, rec)
    }
    rec.cwd ??= defaultCwd()
    rec.turns ??= 0
    rec.lastInputTokens ??= 0
    return rec
  }

  /**
   * 上下文止损：轮数或上一次请求的 inputTokens 超过上限，就把这条会话丢掉重开。
   * 用户明确说过"不介意清空重开"，所以这里是硬重置，不做摘要压缩。
   *
   * @param {string} chatId
   * @param {object} rec
   * @returns {Promise<boolean>} 是否发生了重置
   */
  const rotateIfNeeded = async (chatId, rec) => {
    const turnLimit = Number(cfg.maxTurns) > 0 ? Number(cfg.maxTurns) : 0
    const tokenLimit = Number(cfg.maxContextTokens) > 0 ? Number(cfg.maxContextTokens) : 0
    let reason = ''
    if (turnLimit && (rec.turns ?? 0) >= turnLimit) reason = `已连续 ${rec.turns} 轮`
    else if (tokenLimit && (rec.lastInputTokens ?? 0) >= tokenLimit) reason = `上一次请求约 ${rec.lastInputTokens} tokens`
    if (!reason) return false

    const old = rec.agent
    rec.agent = undefined
    delete rec.sessionId
    rec.turns = 0
    rec.lastInputTokens = 0
    persist()
    if (old) {
      try {
        await old.dispose()
      } catch (error) {
        log('warn', `重置时释放旧 agent 失败：${String(error?.message || error)}`)
      }
    }
    log('info', `上下文重置 chat=${chatId} 原因=${reason}`)
    await sendText(channel, chatId, `🔄 上下文已重置（${reason}），这条消息会开一段新会话。`)
    return true
  }

  /** 每个 chat 一条串行队列：同一会话不能并发跑两轮。 */
  const enqueue = (chatId, task) => {
    const prev = queues.get(chatId) ?? Promise.resolve()
    const next = prev.then(task, task)
    // 注意：map 里存的是"收口后"的 promise，清理时也必须比对同一个对象——
    // 拿 next 去比永远不会相等，队列条目会一直挂着，waitIdle 就会空转。
    const settled = next
      .catch(() => {})
      .finally(() => {
        if (queues.get(chatId) === settled) queues.delete(chatId)
      })
    queues.set(chatId, settled)
    return settled
  }

  async function handleCommand(message) {
    const chatId = message.chatId
    const rec = recFor(chatId)
    const [cmd, ...rest] = String(message.content).trim().split(/\s+/)
    const arg = rest.join(' ').trim()

    switch (cmd) {
      case '/help':
        await sendText(channel, chatId, HELP, { replyTo: message.messageId })
        return true
      case '/new': {
        const old = rec.agent
        rec.agent = undefined
        delete rec.sessionId
        persist()
        if (old) {
          try {
            await old.dispose()
          } catch (error) {
            log('warn', `释放旧 agent 失败：${String(error?.message || error)}`)
          }
        }
        await sendText(channel, chatId, '🆕 已开新会话，下一条消息从零开始。', { replyTo: message.messageId })
        return true
      }
      case '/status': {
        const busy = runners.has(chatId) ? '有任务在跑或排队' : '空闲'
        const turnLimit = Number(cfg.maxTurns) > 0 ? Number(cfg.maxTurns) : 0
        const tokenLimit = Number(cfg.maxContextTokens) > 0 ? Number(cfg.maxContextTokens) : 0
        const limit =
          turnLimit || tokenLimit
            ? `上限：${[turnLimit ? `${turnLimit} 轮` : '', tokenLimit ? `${tokenLimit} tokens` : '']
                .filter(Boolean)
                .join(' / ')}（超了自动换新会话）`
            : '上限：未设置（不会自动重置，可用 /new 手动清空）'
        await sendText(
          channel,
          chatId,
          [
            `会话：${rec.sessionId ?? '（还没开始，下一条消息新建）'}`,
            `目录：${rec.cwd}`,
            `沙箱：${cfg.permissionMode}`,
            `状态：${busy}`,
            `模型：${state?.model ?? '（宿主默认）'}`,
            `已跑：${rec.turns ?? 0} 轮 · 上次请求约 ${rec.lastInputTokens ?? 0} tokens`,
            limit,
          ].join('\n'),
          { replyTo: message.messageId },
        )
        return true
      }
      case '/cwd': {
        if (!arg) {
          await sendText(channel, chatId, `当前目录：${rec.cwd}`, { replyTo: message.messageId })
          return true
        }
        const target = path.resolve(rec.cwd, arg)
        if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
          await sendText(channel, chatId, `❌ 目录不存在：${target}`, { replyTo: message.messageId })
          return true
        }
        const old = rec.agent
        rec.agent = undefined
        rec.cwd = target
        delete rec.sessionId
        persist()
        if (old) {
          try {
            await old.dispose()
          } catch {}
        }
        await sendText(channel, chatId, `📁 已切到 ${target}\n（会话已重置，避免上下文串目录）`, {
          replyTo: message.messageId,
        })
        return true
      }
      case '/stop': {
        const controller = runners.get(chatId)
        if (!controller) {
          await sendText(channel, chatId, '现在没有在跑的任务。', { replyTo: message.messageId })
          return true
        }
        controller.abort()
        await sendText(channel, chatId, '🛑 已发出停止信号。', { replyTo: message.messageId })
        return true
      }
      default:
        return false
    }
  }

  async function handlePrompt(message) {
    const chatId = message.chatId
    const rec = recFor(chatId)
    const controller = new AbortController()
    runners.set(chatId, controller)
    const startedAt = Date.now()

    // 先看要不要止损：轮数/上下文超限就直接丢掉旧会话，这条消息开新的。
    try {
      await rotateIfNeeded(chatId, rec)
    } catch (error) {
      log('warn', `检查上下文上限失败：${String(error?.message || error)}`)
    }

    /** @type {string|undefined} */
    let ackMessageId
    const ackTimer = setTimeout(() => {
      sendText(channel, chatId, '⏳ 收到，开始干活…', { replyTo: message.messageId })
        .then((id) => {
          ackMessageId = id
        })
        .catch(() => {})
    }, cfg.ackDelayMs)

    let steps = 0
    let lastProgressAt = 0

    try {
      /** 权限预设的实际生效值（排障用，见下面 state.sessionPermission） */
      let permission = null
      let preset = null
      if (!rec.agent) {
        const created = await ensureAgent({
          ctx,
          sessionId: rec.sessionId,
          cwd: rec.cwd,
          permissionMode: cfg.permissionMode,
        })
        rec.agent = created.agent
        rec.sessionId = created.sessionId
        permission = created.permission ?? null
        preset = created.agentPreset ?? null
        persist()
        log('info', `agent 就绪 chat=${chatId} session=${created.sessionId}`)
      }
      const agent = rec.agent
      if (state) {
        // 排障用：会话日志里实际生效的权限预设（不是配置里写的那个）
        state.sessionPermission = permission
        state.sessionPreset = preset
      }

      const result = await runTurn({
        ctx,
        agent,
        text: message.content,
        chatId,
        timeoutMs: cfg.turnTimeoutMs,
        signal: controller.signal,
        onEvent: (event) => {
          // 上下文体积≈上一次请求的 inputTokens，桥用它判断要不要重置
          if (event.type === 'usage' && typeof event.inputTokens === 'number') {
            rec.lastInputTokens = Math.max(rec.lastInputTokens ?? 0, event.inputTokens)
            return
          }
          if (event.type !== 'tool_call') return
          steps += 1
          const now = Date.now()
          if (ackMessageId && now - lastProgressAt >= cfg.progressIntervalMs) {
            lastProgressAt = now
            channel
              .editMessage(ackMessageId, `⏳ 干活中（第 ${steps} 步）：${describeTool(event.tool, event.input)}`)
              .catch(() => {})
          }
        },
      })

      clearTimeout(ackTimer)
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0)
      if (result.aborted) {
        if (ackMessageId) await channel.editMessage(ackMessageId, '🛑 已停止').catch(() => {})
        await sendMarkdown(channel, chatId, '**🛑 这一轮已停止**', { maxChars: cfg.maxChars })
        return
      }

      const body = result.text?.trim()
      const failed = !body
      let text = body
      if (failed) {
        const reason = result.reason
        text =
          reason?.kind === 'error'
            ? `**❌ ${reason.error?.code ?? '错误'}**：${reason.error?.message ?? ''}`
            : '（这一轮没有产生文字输出）'
      }

      if (ackMessageId) {
        const head = failed ? '⚠️ 完成（有错误）' : '✅ 完成'
        const detail = [steps ? `${steps} 步` : '', `${elapsed}s`].filter(Boolean).join(' · ')
        await channel.editMessage(ackMessageId, `${head} · ${detail}`).catch(async () => {
          await sendText(channel, chatId, `${head} · ${detail}`).catch(() => {})
        })
      }
      await sendMarkdown(channel, chatId, text, {
        replyTo: ackMessageId ? undefined : message.messageId,
        maxChars: cfg.maxChars,
      })
      log('info', `done chat=${chatId} steps=${steps} chars=${text.length} elapsed=${elapsed}s`)
      // 记一轮：轮数和上下文体积都参与下一次重置判断
      rec.turns = (rec.turns ?? 0) + 1
      persist()
      if (state) {
        state.lastTurnAt = new Date().toISOString()
        state.lastError = null
        // 排障用的短摘要（配置页会显示），不是完整正文
        state.lastReplyPreview = text.replace(/\s+/g, ' ').slice(0, 160)
      }
    } catch (error) {
      clearTimeout(ackTimer)
      log('error', `处理失败：${String(error?.message || error)}`)
      if (state) state.lastError = String(error?.message || error)
      await sendMarkdown(channel, chatId, `**❌ 出错了**：${String(error?.message || error)}`, {
        maxChars: cfg.maxChars,
      }).catch(() => {})
    } finally {
      if (runners.get(chatId) === controller) runners.delete(chatId)
    }
  }

  return {
    /** 处理一条已归一化的飞书消息；3 秒内返回，重活进队列。 */
    onMessage(message) {
      const text = contentOf(message)
      if (!text) return
      log('info', `in chat=${message.chatId} from=${message.senderId} type=${message.chatType} len=${text.length}`)
      void enqueue(message.chatId, async () => {
        try {
          if (text.startsWith('/') && (await handleCommand({ ...message, content: text }))) return
          await handlePrompt({ ...message, content: text })
        } catch (error) {
          log('error', `队列任务异常：${String(error?.message || error)}`)
        }
      })
    },
    /** 等所有 chat 的队列跑空（自测/优雅退出用）。 */
    async waitIdle() {
      while (queues.size) {
        await Promise.allSettled([...queues.values()])
      }
    },
    /** 插件卸载：停掉在跑的轮次、释放 agent。 */
    async close() {
      for (const controller of runners.values()) {
        try {
          controller.abort()
        } catch {}
      }
      runners.clear()
      for (const rec of chats.values()) {
        if (rec.agent) {
          try {
            await rec.agent.dispose()
          } catch {}
          rec.agent = undefined
        }
      }
      // 不在卸载时回写：映射每次变更都已经落盘，卸载再写一遍只会把内存里的旧状态
      // 盖回磁盘（比如外面刚清空过 chats.json）。
    },
    chats,
  }
}
