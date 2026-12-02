/**
 * 进程内的 agent 半边：把「一条用户消息」变成「一次 agent 回合」，再把回合里的事件
 * 翻译成飞书侧能用的东西（文本、工具调用、结束原因）。
 *
 * 这里刻意不 import 任何 `@deepseek-ai/*` 包：插件是第三方代码，宿主包不在 profile 的
 * node_modules 里解析不到。所有能力都从 ctx 上的服务取（agents / sessions /
 * permissionPresets / agentDefaultModel / subagents），消息对象按 Message 的形状自己构造。
 *
 * 对照关系（旧 bot.mjs 解析 `dsh headless --json` 的那一套）：
 *   status(turn_start/step_start/step_end/turn_end)  ← session 事件 turn/start、step/start、step/end、turn/end
 *   text / thinking                                   ← assistant/message 的 content block
 *   tool_call                                         ← tool/call（arguments 是 JSON 字符串）
 *   tool_result                                       ← tool/result（只取 surfaceOp=append 的）
 * 这套映射抄的是 dsh-headless 的 json-stream 投影，所以飞书那边看到的状态条和以前一致。
 */
import { randomUUID } from 'node:crypto'
import { waitForService } from './wait.mjs'

/** 新建一条 user 消息。等价于宿主里的 createUserMessage，但不依赖那个包。 */
export function createUserMessage({ text, chatId }) {
  return {
    id: `msg-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user', via: 'feishu', chatId },
  }
}

/** tool/call 的 arguments 是 JSON 字符串；解析不了就原样留着，别丢信息。 */
export function parseArguments(raw) {
  if (raw === '' || raw === undefined) return {}
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** 只取文本块；assistant/message 里可能夹着 reasoning。 */
export function textOfBlocks(content) {
  return (content ?? [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/**
 * 从会话事件里汇总「这一轮」的最终文本与结束原因。
 * 与 headless 的 summarize 同构：只看 turn/start 之后、取最后一条 assistant/message。
 *
 * @param {object} session - DSH session
 * @param {number} firstSeq - 本回合开始前的日志长度
 */
export function summarizeTurn(session, firstSeq) {
  let started = false
  let text = ''
  let reason
  const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents(firstSeq) : []
  for (const event of events) {
    if (event.type === 'turn/start') {
      started = true
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = textOfBlocks(event.data?.message?.content)
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = event.data?.reason
  }
  return { text, reason }
}

/**
 * 把 session 事件投影成状态回调（顺序、语义与 headless --json 一致）。
 *
 * @param {object} session - 只属于这一轮的那个 session
 * @param {(event: object) => void} emit
 * @returns {() => void} 取消订阅
 */
export function projectSessionEvent(session, emit) {
  const onEvent = (target, event) => {
    if (target !== session) return
    switch (event.type) {
      case 'turn/start':
        emit({ type: 'status', phase: 'turn_start', turn: event.data?.turn })
        return
      case 'step/start':
        emit({ type: 'status', phase: 'step_start', turn: event.data?.turn, step: event.data?.step })
        return
      case 'assistant/message': {
        for (const block of event.data?.message?.content ?? []) {
          if (block.type === 'text') emit({ type: 'text', text: block.text })
          else if (block.type === 'reasoning') emit({ type: 'thinking', text: block.text })
        }
        // 顺带把用量带出去：桥用 inputTokens 判断上下文是不是该重置了。
        const usage = event.data?.usage ?? event.data?.message?.usage
        if (usage && typeof usage.inputTokens === 'number') {
          emit({ type: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })
        }
        return
      }
      case 'step/end':
        emit({ type: 'status', phase: 'step_end', turn: event.data?.turn, step: event.data?.step })
        return
      case 'turn/end':
        emit({ type: 'status', phase: 'turn_end', turn: event.data?.turn, reason: event.data?.reason })
        return
      case 'tool/call':
        emit({
          type: 'tool_call',
          callId: event.data?.callId,
          tool: event.data?.name,
          input: parseArguments(event.data?.arguments),
        })
        return
      case 'tool/result':
        if (event.surfaceOp !== 'append') return
        emit({
          type: 'tool_result',
          callId: event.data?.message?.toolCallId,
          isError: Boolean(event.data?.message?.isError),
        })
        return
      default:
        return
    }
  }
  return onEvent
}

/** 等待 agent 完全停稳：自己 idle + 没有还在跑的子 agent + 日志不再增长。 */
async function settle(agent, subagents) {
  while (true) {
    await agent.whenIdle()
    const idleSeq = agent.session.seq
    const childrenRunning = subagents ? await subagents.waitForChildren(agent) : false
    if (!childrenRunning && agent.status === 'idle' && agent.session.seq === idleSeq) return
    if (!childrenRunning && agent.status === 'idle' && agent.session.seq !== idleSeq) continue
  }
}

/**
 * 一个 agent 回合：发消息 → 等停稳 → 汇总文本。
 *
 * @param {object} options
 * @param {object} options.ctx - 插件 context（要能取到 agents / permissionPresets / agentDefaultModel）
 * @param {object} options.agent - 已经创建/恢复好的 agent
 * @param {string} options.text - 用户输入
 * @param {string} options.chatId - 飞书 chat_id（写进消息 source）
 * @param {number} [options.timeoutMs] - 超时，到点 cancel
 * @param {object} [options.signal] - 外部取消（/stop）
 * @param {(event: object) => void} [options.onEvent] - 状态/文本/工具调用回调
 */
export async function runTurn({ ctx, agent, text, chatId, timeoutMs, signal, onEvent }) {
  const subagents = ctx.get?.('subagents')
  const firstSeq = agent.session.seq
  const disposeProjection = ctx.on('session/event', projectSessionEvent(agent.session, (event) => onEvent?.(event)))

  let timer
  let aborted = false
  const cancel = (cause) => {
    if (aborted) return
    aborted = true
    try {
      agent.cancel(cause)
    } catch {}
  }

  const onAbort = () => cancel({ kind: 'user' })
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => cancel({ kind: 'timeout' }), timeoutMs)
    timer.unref?.()
  }

  try {
    agent.followup(createUserMessage({ text, chatId }))
    // 收敛循环本身没有硬上限；再套一层兜底，避免 whenIdle 卡住时整条队列永不结束。
    let deadlineTimer
    const deadline = new Promise((resolve) => {
      deadlineTimer = setTimeout(resolve, (timeoutMs && timeoutMs > 0 ? timeoutMs : 3_600_000) + 5000)
      deadlineTimer.unref?.()
    })
    try {
      await Promise.race([settle(agent, subagents), deadline])
    } finally {
      clearTimeout(deadlineTimer)
    }
    // 与会话持久化对齐：先把这一轮刷盘，再读 summary，避免重启后读到半截。
    try {
      await ctx.sessions?.flush?.(agent.session)
    } catch {}
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener?.('abort', onAbort)
    disposeProjection?.()
  }

  const { text: finalText, reason } = summarizeTurn(agent.session, firstSeq)
  return { text: finalText, reason, aborted }
}

/**
 * 给一个 agent 的会话套上权限预设，并读回实际生效的值记一笔。
 * 只改这条会话日志里的 sandbox/mode + approval/policy，不动进程级默认值。
 */
function applyPermission(ctx, permissionPresets, agent, permissionMode) {
  if (!permissionMode) return { requested: permissionMode, applied: null, error: 'no mode' }
  if (!permissionPresets?.set) {
    return { requested: permissionMode, applied: null, error: 'permissionPresets service missing' }
  }
  try {
    permissionPresets.set(agent.session, permissionMode)
    const applied = permissionPresets.current?.(agent.session) ?? null
    const knobs = permissionPresets.permissionState?.(agent.session) ?? null
    if (applied !== permissionMode) {
      ctx.logger?.warn?.(
        `feishu-bridge: 权限预设读回 ${applied ?? '(空)'}，与期望的 ${permissionMode} 不一致（knobs=${JSON.stringify(knobs)}）`,
      )
    }
    return { requested: permissionMode, applied, knobs, error: null }
  } catch (error) {
    return { requested: permissionMode, applied: null, error: String(error?.message || error) }
  }
}

/**
 * 桌面宿主把工具集装在 agent preset 里，按会话挂载；不挂 preset 的 agent
 * 只有极少数"根上就有"的工具（实测只有 working_directory 与
 * load_workspace_dependencies），跑不了命令也读不了文件。
 *
 * 这里照抄 dsh-api-session-controller 的做法：解析默认 preset，在 setup 里挂上去。
 *
 * @param {object} ctx
 * @returns {Promise<{ agentPreset?: string, setup?: (agentCtx: object, agent: object) => Promise<void> }>}
 */
async function resolvePresetSetup(ctx) {
  const presets = await waitForService(ctx, 'agentPresets', 3000)
  if (!presets?.resolve || !presets?.mount) return {}
  try {
    const resolved = await presets.resolve(undefined)
    const agentPreset = resolved?.id
    if (!agentPreset) return {}
    return {
      agentPreset,
      setup: async (agentCtx) => {
        await presets.mount(agentCtx, agentPreset)
      },
    }
  } catch (error) {
    ctx.logger?.warn?.(`feishu-bridge: 解析 agent preset 失败，按根上工具集继续：${String(error?.message || error)}`)
    return {}
  }
}

/**
 * 拿到（必要时创建/恢复）某个飞书会话对应的 agent。
 *
 * @param {object} options
 * @param {object} options.ctx
 * @param {string} [options.sessionId] - 已存在的会话 id（恢复用）
 * @param {string} options.cwd - 新会话的工作目录
 * @param {string} [options.permissionMode] - 这个会话的权限预设
 * @returns {Promise<{ agent: object, sessionId: string }>}
 */
export async function ensureAgent({ ctx, sessionId, cwd, permissionMode, extraSetup }) {
  const agents = ctx.get('agents')
  const permissionPresets = await waitForService(ctx, 'permissionPresets')
  const defaultModel = ctx.get('agentDefaultModel')
  const { agentPreset, setup: presetSetup } = await resolvePresetSetup(ctx)

  // 把「挂 preset」和调用方给的额外 setup 合成一个：
  // extraSetup 用来在 agent 自己的作用域里注册 user-questions 监听（飞书接管提问）。
  const setup =
    presetSetup || extraSetup
      ? async (agentCtx, agent) => {
          if (presetSetup) await presetSetup(agentCtx, agent)
          if (extraSetup) await extraSetup(agentCtx, agent)
        }
      : undefined
  const presetFields = {
    ...(agentPreset ? { agentPreset } : {}),
    ...(setup ? { setup } : {}),
  }

  const selection = defaultModel?.currentSelection?.()
  const agentOptions = selection ? { provider: selection.provider, model: selection.model } : undefined

  // 1) 进程里已经有同一条会话的 agent：直接复用
  if (sessionId) {
    const live = agents.get(sessionId)
    if (live) return { agent: live, sessionId }
  }

  // 2) 有历史会话：恢复它（上下文接上）
  if (sessionId) {
    try {
      const resumed = await agents.resume({
        resumeSessionId: sessionId,
        ...(agentOptions ? { agentOptions } : {}),
        ...presetFields,
      })
      const permission = applyPermission(ctx, permissionPresets, resumed.agent, permissionMode)
      return { agent: resumed.agent, sessionId, permission }
    } catch (error) {
      // 会话不在磁盘上（被删/换了 home）就退回新建；换个新 id，别复用可能已存在的旧 id。
      ctx.logger?.warn?.(`feishu-bridge: 恢复会话 ${sessionId} 失败，改为新建：${String(error?.message || error)}`)
      sessionId = undefined
    }
  }

  // 3) 新建
  const id = sessionId || `session-${randomUUID()}`
  const created = await createWithFactoryRetry(agents, {
    sessionId: id,
    meta: { cwd, ...(agentPreset ? { agentPreset } : {}) },
    ...(agentOptions ? { agentOptions } : {}),
    ...(setup ? { setup } : {}),
  }, ctx)
  const permission = applyPermission(ctx, permissionPresets, created.agent, permissionMode)
  return { agent: created.agent, sessionId: id, permission, agentPreset }
}

/**
 * 宿主刚启动时 `agents` 服务可能已经在了、但 agent 工厂（agent-loop）还没挂上，
 * 此时 create 会抛 "no agent factory registered"。插件又不能 await loader（会自锁，
 * 因为 loader 正等着本插件加载完），所以这里对这一个错误做短暂重试。
 *
 * @param {object} agents - ctx.get('agents')
 * @param {object} options - agents.create 的参数
 * @param {object} ctx - 用来打日志和睡眠
 * @param {number} [timeoutMs] - 最多等多久
 */
async function createWithFactoryRetry(agents, options, ctx, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try {
      return await agents.create(options)
    } catch (error) {
      lastError = error
      const message = String(error?.message || error)
      if (!message.includes('no agent factory registered') || Date.now() > deadline) throw error
      ctx.logger?.info?.('feishu-bridge: agent 工厂还没挂好，200ms 后重试')
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  throw lastError
}
