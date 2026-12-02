/**
 * M1/M2 冒烟测试：不依赖 cordis，用一个假的 ctx 验证配置归一与加载路径。
 *
 *   node plugin/test/apply.smoke.mjs
 */
import assert from 'node:assert/strict'
import { apply, inject, name, normalizeConfig } from '../lib/index.js'

const silentWarn = () => {}

// 1) 配置归一：凭据回落、白名单字符串、数值兜底、沙箱校验
{
  const cfg = normalizeConfig({ appId: 'cli_x', appSecret: 's', dmAllow: 'ou_a, ou_b', turnTimeoutMs: 'abc' }, silentWarn)
  assert.equal(cfg.appId, 'cli_x')
  assert.deepEqual(cfg.dmAllow, ['ou_a', 'ou_b'])
  assert.equal(cfg.turnTimeoutMs, 3600000, '非法数字要回落到默认值')
  assert.equal(cfg.permissionMode, 'danger-full-access')
  assert.ok(cfg.stateFile.endsWith('chats.json'))
}

// 2) 非法沙箱模式：告警并回落
{
  const warned = []
  const cfg = normalizeConfig({ permissionMode: 'nonsense' }, (message) => warned.push(message))
  assert.equal(cfg.permissionMode, 'danger-full-access')
  assert.ok(warned.some((message) => message.includes('permissionMode')))
}

// 3) 缺凭据：加载成功、不连飞书、不抛异常
{
  const logs = []
  const disposers = []
  const ctx = {
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      error: (message) => logs.push(['error', message]),
    },
    effect: (factory) => {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    get: () => undefined,
    on: () => () => {},
  }
  apply(ctx, {})
  assert.ok(logs.some(([level, message]) => level === 'warn' && message.includes('缺少飞书应用凭据')))
  assert.ok(!JSON.stringify(logs).includes('appSecret='), '日志里不能出现明文 secret')
  assert.equal(disposers.length, 1, '应当注册一个卸载钩子')
}

// 4) enabled=false：明确跳过
{
  const logs = []
  const ctx = {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    effect: () => () => {},
    get: () => undefined,
    on: () => () => {},
  }
  apply(ctx, { enabled: false })
  assert.ok(logs.some((message) => message.includes('跳过长连接')))
}

assert.equal(name, 'feishu-bridge')
assert.deepEqual(inject, ['agents', 'sessions'])

console.log('feishu-bridge apply smoke: ok')
