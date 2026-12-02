/**
 * 桥的业务层测试：用假 channel + 假 agent 跑「消息进 → 状态条 → 正文出」的整条链路。
 *
 *   node plugin/test/bridge.smoke.mjs
 *
 * 真的 agent（进程内 agents.create/followup）另由 DSH 里的 devPrompt 验证；
 * 这里钉住的是队列、命令分流、状态条文案、会话映射落盘这些纯业务行为。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBridge } from '../lib/bridge.mjs'

/** 一个会按脚本吐事件的假 agent：一轮里一次工具调用 + 一句回复。 */
function fakeAgent(reply = '好了。') {
  const events = []
  let handler
  const session = {
    get seq() {
      return events.length
    },
    snapshotEvents: (from = 0) => events.slice(from),
  }
  const push = (event) => {
    events.push({ seq: events.length, ...event })
    handler?.(session, events[events.length - 1])
  }
  const agent = {
    session,
    status: 'idle',
    followup() {
      setTimeout(() => {
        push({ type: 'turn/start', data: { turn: 1 } })
        push({ type: 'step/start', data: { turn: 1, step: 1 } })
        push({ type: 'tool/call', data: { callId: 'c1', name: 'pwsh', arguments: '{"command":"echo hi"}' } })
        push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] } } })
        push({ type: 'step/end', data: { turn: 1, step: 1 } })
        push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }, 5)
    },
    async whenIdle() {
      await new Promise((resolve) => setTimeout(resolve, 30))
    },
    cancel() {},
    async dispose() {},
  }
  return {
    agent,
    bind(fn) {
      handler = fn
    },
  }
}

function fakeContext(agentFactory) {
  const handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: (factory) => factory(),
    on: (event, fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((item) => item !== fn))
      }
    },
    get: (name) => {
      if (name === 'agents') {
        return {
          get: () => undefined,
          create: async () => ({ agent: agentFactory().agent }),
          resume: async () => {
            throw new Error('no session')
          },
        }
      }
      if (name === 'sessions') return { flush: async () => {} }
      if (name === 'permissionPresets') return { set() {} }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
      return undefined
    },
  }
  // 把 session/event 的订阅接到假 agent 的 push 上
  ctx.bindAgent = (fake) => {
    ctx.on = (event, fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      if (event === 'session/event') fake.bind((session, evt) => list.forEach((h) => h(session, evt)))
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((item) => item !== fn))
      }
    }
  }
  return ctx
}

function fakeChannel() {
  const log = []
  let n = 0
  return {
    log,
    send: async (chatId, input, options) => {
      const messageId = `m${++n}`
      log.push({ kind: input.markdown ? 'markdown' : 'text', chatId, body: input.markdown ?? input.text, options, messageId })
      return { messageId }
    },
    editMessage: async (messageId, text) => {
      log.push({ kind: 'edit', messageId, body: text })
    },
  }
}

const stateFile = path.join(os.tmpdir(), `dsh-feishu-test-${process.pid}`, 'chats.json')
fs.rmSync(path.dirname(stateFile), { recursive: true, force: true })

const fake = fakeAgent('好了。')
const ctx = fakeContext(() => fake)
ctx.bindAgent(fake)
const channel = fakeChannel()
const cfg = {
  workdir: 'E:\\DSH-FEISHU',
  permissionMode: 'danger-full-access',
  turnTimeoutMs: 5000,
  ackDelayMs: 5,
  progressIntervalMs: 0,
  maxChars: 3500,
  stateFile,
}
const bridge = createBridge({ ctx, cfg, channel, log: () => {}, state: {} })

bridge.onMessage({ chatId: 'oc_test', senderId: 'ou_me', chatType: 'p2p', messageId: 'msg1', content: '跑一下看看' })
await bridge.waitIdle()

const bodies = channel.log.map((entry) => entry.body)
assert.ok(bodies.some((body) => body.includes('好了。')), `正文没发出去：${JSON.stringify(bodies)}`)
assert.ok(bodies.some((body) => body.includes('✅ 完成')), '状态条没有收口')
assert.ok(bodies.some((body) => body.includes('⏳')), '应该有「收到」或「干活中」')
assert.ok(!channel.log.some((entry) => entry.kind === 'text' && entry.body.includes('undefined')), '不能把 undefined 发出去')

// 会话映射落盘了
const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
assert.ok(persisted.chats.oc_test.sessionId, 'chat→session 映射没有落盘')

// /status 能报出会话
channel.log.length = 0
bridge.onMessage({ chatId: 'oc_test', senderId: 'ou_me', chatType: 'p2p', messageId: 'msg2', content: '/status' })
await bridge.waitIdle()
assert.ok(channel.log.some((entry) => entry.body.includes(persisted.chats.oc_test.sessionId)), '/status 没有报出 session')

// /new 会清掉会话映射
channel.log.length = 0
bridge.onMessage({ chatId: 'oc_test', senderId: 'ou_me', chatType: 'p2p', messageId: 'msg3', content: '/new' })
await bridge.waitIdle()
const afterNew = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
assert.equal(afterNew.chats.oc_test.sessionId, null, '/new 之后 sessionId 应被清掉')

await bridge.close()

// ── 上下文止损：轮数到上限就丢掉旧会话重开 ──
{
  const rotateFile = path.join(path.dirname(stateFile), 'rotate', 'chats.json')
  const fake2 = fakeAgent('收到。')
  const ctx2 = fakeContext(() => fake2)
  ctx2.bindAgent(fake2)
  const channel2 = fakeChannel()
  const bridge2 = createBridge({
    ctx: ctx2,
    cfg: { ...cfg, maxTurns: 2, stateFile: rotateFile },
    channel: channel2,
    log: () => {},
    state: {},
  })

  const send = async (id, text) => {
    channel2.log.length = 0
    bridge2.onMessage({ chatId: 'oc_rot', senderId: 'ou_me', chatType: 'p2p', messageId: id, content: text })
    await bridge2.waitIdle()
    return channel2.log.map((entry) => entry.body).join('\n')
  }

  await send('m1', '第一轮')
  await send('m2', '第二轮')
  const before = JSON.parse(fs.readFileSync(rotateFile, 'utf8')).chats.oc_rot
  assert.equal(before.turns, 2, '应当累计了两轮')

  const third = await send('m3', '第三轮')
  assert.ok(third.includes('上下文已重置'), `第三轮应当重置会话，实际：${third.slice(0, 120)}`)
  assert.ok(third.includes('收到。'), '重置后这条消息仍要正常跑')

  const after = JSON.parse(fs.readFileSync(rotateFile, 'utf8')).chats.oc_rot
  assert.notEqual(after.sessionId, before.sessionId, '重置后应当是新 session')
  assert.equal(after.turns, 1, '重置后轮数重新计数')

  await bridge2.close()
}

fs.rmSync(path.dirname(stateFile), { recursive: true, force: true })

console.log('feishu bridge smoke: ok')
