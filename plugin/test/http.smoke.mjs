/**
 * 内置配置页的冒烟测试：假 webServer 收集路由，用假 req/res 打接口。
 *
 *   node plugin/test/http.smoke.mjs
 *
 * 盯住：路由集合、state 里不能有明文 secret、配置写回、新建/删除机器人、凭据自检。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { attachHttp } from '../lib/http.mjs'
import { registerBot, unregisterBot } from '../lib/registry.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-http-'))
const cfgFile = path.join(dir, 'cordis.patch.yml')

fs.writeFileSync(
  cfgFile,
  [
    '- id: feishu-bridge',
    '  name: "@local/dsh-feishu"',
    '  config:',
    '    botName: default',
    "    appId: 'cli_test'",
    "    appSecret: 'super-secret'",
    '    domain: open.feishu.cn',
    '    dmAllow:',
    "      - ou_a",
    '    enabled: true',
    '',
    '- id: feishu-bridge-work',
    '  name: "@local/dsh-feishu"',
    '  config:',
    '    botName: work',
    "    appId: 'cli_work'",
    "    appSecret: 'work-secret'",
    '    enabled: true',
    '',
  ].join('\n'),
  'utf8',
)

const routes = new Map()
const ctx = {
  logger: { info() {}, warn() {} },
  get: (name) =>
    name === 'webServer'
      ? {
          register(route) {
            if (routes.has(route.path)) throw new Error(`duplicate ${route.path}`)
            routes.set(route.path, route)
            return () => routes.delete(route.path)
          },
        }
      : undefined,
}

// 让 default 在登记表里"活着"，验证 state 会把实例状态并进去
const fakeHandle = {
  botName: 'default',
  rowId: 'feishu-bridge',
  status: { connected: true, version: '0.3.0', appId: 'cli_aa…test' },
  chats: () => [{ chatId: 'oc_x', sessionId: 'session-1', cwd: 'E:\\buyu' }],
  logs: () => ['2026-12-02T03:00:00.000Z info 已加载'],
  reconnect: async () => {},
  check: async () => ({ ok: true, message: 'stub ok' }),
}
registerBot('default', fakeHandle)

const http = await attachHttp({ ctx, configPath: cfgFile, dev: true, onMessage: () => {} })

assert.deepEqual([...routes.keys()].sort(), [
  '/feishu',
  '/feishu/',
  '/feishu/api/bots/create',
  '/feishu/api/bots/delete',
  '/feishu/api/check',
  '/feishu/api/config',
  '/feishu/api/dev-message',
  '/feishu/api/reconnect',
  '/feishu/api/state',
])

function fakeRes() {
  const out = { code: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(code, headers) {
      out.code = code
      out.headers = headers
    },
    end(body) {
      out.body = body
    },
  }
}

function fakeReq(body, method = 'POST') {
  return {
    method,
    on(event, handler) {
      if (event === 'data' && body !== undefined) handler(Buffer.from(JSON.stringify(body)))
      if (event === 'end') handler()
    },
  }
}

// 页面
{
  const res = fakeRes()
  routes.get('/feishu').handler({}, res)
  assert.equal(res.out.code, 200)
  assert.match(res.out.body, /飞书机器人/)
  assert.match(res.out.body, /新建机器人/)
}

// state：两个机器人、secret 只给 hasSecret、活实例的状态并进来
{
  const res = fakeRes()
  routes.get('/feishu/api/state').handler({}, res)
  const body = JSON.parse(res.out.body)
  assert.equal(res.out.code, 200)
  assert.deepEqual(body.bots.map((b) => b.botName).sort(), ['default', 'work'])
  const def = body.bots.find((b) => b.botName === 'default')
  assert.equal(def.loaded, true)
  assert.equal(def.status.connected, true)
  assert.equal(def.chats[0].sessionId, 'session-1')
  assert.equal(def.config.hasSecret, true)
  assert.equal(def.config.appSecret, undefined, 'HTTP 里不能出现 secret 字段')
  assert.ok(!res.out.body.includes('super-secret'), 'JSON 里不能出现明文 secret')
  assert.ok(!res.out.body.includes('work-secret'), '也不能出现别的机器人的 secret')
}

// 保存 work 的配置：只动它自己
{
  const res = fakeRes()
  await routes.get('/feishu/api/config').handler(
    fakeReq({ botName: 'work', appId: 'cli_work', dmAllow: 'ou_b', workdir: 'E:\\x', permissionMode: 'danger-full-access' }),
    res,
  )
  assert.equal(res.out.code, 200, res.out.body)
  const text = fs.readFileSync(cfgFile, 'utf8')
  assert.ok(text.includes("appId: 'cli_work'"))
  assert.match(text, /- id: feishu-bridge-work/)
  assert.ok(text.includes("appSecret: 'work-secret'"), 'secret 没填时要保留原值')
}

// 非法沙箱模式要 400
{
  const res = fakeRes()
  await routes.get('/feishu/api/config').handler(fakeReq({ botName: 'work', permissionMode: 'nope' }), res)
  assert.equal(res.out.code, 400)
}

// 新建机器人：同一应用不能绑两次
{
  const res = fakeRes()
  await routes.get('/feishu/api/bots/create').handler(
    fakeReq({ botName: 'third', appId: 'cli_work', appSecret: 'x' }),
    res,
  )
  assert.equal(res.out.code, 400)
  assert.match(res.out.body, /已经绑在机器人/)
}

{
  const res = fakeRes()
  await routes.get('/feishu/api/bots/create').handler(
    fakeReq({ botName: 'third', appId: 'cli_third', appSecret: 'x', dmAllow: 'ou_c' }),
    res,
  )
  assert.equal(res.out.code, 200, res.out.body)
  assert.match(fs.readFileSync(cfgFile, 'utf8'), /- id: feishu-bridge-third/)
}

// 删除
{
  const res = fakeRes()
  await routes.get('/feishu/api/bots/delete').handler(fakeReq({ botName: 'third' }), res)
  assert.equal(res.out.code, 200, res.out.body)
  assert.ok(!fs.readFileSync(cfgFile, 'utf8').includes('feishu-bridge-third'))
}

// default 不能删
{
  const res = fakeRes()
  await routes.get('/feishu/api/bots/delete').handler(fakeReq({ botName: 'default' }), res)
  assert.equal(res.out.code, 400)
}

// 凭据自检走实例的 check（不打真实网络）
{
  const res = fakeRes()
  await routes.get('/feishu/api/check').handler(fakeReq({ botName: 'default' }), res)
  assert.equal(res.out.code, 200, res.out.body)
  assert.match(res.out.body, /stub ok/)
}

// 重连走实例
{
  const res = fakeRes()
  await routes.get('/feishu/api/reconnect').handler(fakeReq({ botName: 'default' }), res)
  assert.equal(res.out.code, 200, res.out.body)
}

http.dispose()
assert.equal(routes.size, 0)
unregisterBot('default', fakeHandle)
fs.rmSync(dir, { recursive: true, force: true })

console.log('feishu http smoke: ok')
