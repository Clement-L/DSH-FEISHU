/**
 * profile 配置块的读写测试：解析 → 合并 → 回写 → 再解析，外加多机器人的增删。
 *
 *   node plugin/test/config-file.smoke.mjs
 *
 * 这块逻辑的危险点是"写坏别人的 YAML"：测试用真实格式的临时文件，覆盖
 * 未知键保留、数组、布尔、引号转义、备份文件、按 botName 定位、新增与删除。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendEntry,
  botNameFor,
  listEntries,
  readEntry,
  removeEntry,
  renderEntry,
  rowIdFor,
  toList,
  writeEntry,
} from '../lib/config-file.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-cfg-'))
const file = path.join(dir, 'cordis.patch.yml')

const original = `# 头部注释要保留
- id: ui-chat
  name: "@deepseek-ai/dsh-client-ui-chat"
  config:
    transcriptView: standard

# 飞书桥
- id: feishu-bridge
  name: "@local/dsh-feishu"
  config:
    botName: default
    appId: 'cli_aaa'
    appSecret: 'secret''with''quotes'
    domain: open.feishu.cn
    dmAllow:
      - ou_a
      - ou_b
    groupAllow: []
    workdir: 'E:\\buyu'
    permissionMode: danger-full-access
    turnTimeoutMs: 3600000
    ackDelayMs: 2500
    progressIntervalMs: 8000
    maxChars: 3500
    proxy: ''
    enabled: true
    stateFile: 'C:\\x\\chats.json'
    statusFile: 'C:\\x\\status.json'
    devPrompt: ''
    devOut: ''
    devHttp: false
    # 用户手写的键要保留
    customKey: 'keep-me'

- id: mcp-blender
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    serverName: blender
`

fs.writeFileSync(file, original, 'utf8')

// 0) 行 id ↔ 机器人名
assert.equal(rowIdFor('default'), 'feishu-bridge')
assert.equal(rowIdFor('work'), 'feishu-bridge-work')
assert.equal(botNameFor('feishu-bridge'), 'default')
assert.equal(botNameFor('feishu-bridge-work'), 'work')

// 1) 解析
const entry = readEntry(file, 'default')
assert.equal(entry.rowId, 'feishu-bridge')
assert.equal(entry.config.appId, 'cli_aaa')
assert.equal(entry.config.appSecret, "secret'with'quotes", '单引号转义要还原')
assert.deepEqual(entry.config.dmAllow, ['ou_a', 'ou_b'])
assert.deepEqual(entry.config.groupAllow, [])
assert.equal(entry.config.enabled, true)
assert.equal(entry.config.turnTimeoutMs, 3600000)
assert.equal(entry.config.customKey, 'keep-me', '未知键要读出来')
assert.equal(listEntries(file).length, 1, '只认本插件的行')

// 2) 合并写回
const { backup, config } = writeEntry(file, 'default', {
  dmAllow: ['ou_c'],
  enabled: false,
  customKey: 'keep-me',
  appSecret: "secret'with'quotes",
})
assert.ok(fs.existsSync(backup), '必须留备份')
assert.deepEqual(config.dmAllow, ['ou_c'])
assert.equal(config.enabled, false)

// 3) 回写后的文件仍然合法：其它行原样，头部注释在
const after = fs.readFileSync(file, 'utf8')
assert.ok(after.startsWith('# 头部注释要保留'), '前面的注释不能丢')
assert.ok(after.includes('- id: mcp-blender'), '后面的条目不能丢')
assert.ok(!after.includes('\uFEFF'), '不能写进 BOM')

const again = readEntry(file, 'default')
assert.deepEqual(again.config.dmAllow, ['ou_c'])
assert.equal(again.config.enabled, false)
assert.equal(again.config.appSecret, "secret'with'quotes")
assert.equal(again.config.customKey, 'keep-me')
assert.equal(again.config.appId, 'cli_aaa')

// 4) 新增第二个机器人，两个互不影响
appendEntry(file, 'work', { appId: 'cli_bbb', appSecret: 's2', dmAllow: ['ou_z'] })
const all = listEntries(file)
assert.deepEqual(all.map((item) => item.botName).sort(), ['default', 'work'])
const work = readEntry(file, 'work')
assert.equal(work.rowId, 'feishu-bridge-work')
assert.equal(work.config.appId, 'cli_bbb')
assert.deepEqual(work.config.dmAllow, ['ou_z'])
assert.equal(readEntry(file, 'default').config.appId, 'cli_aaa', '老机器人不能被带坏')

// 5) 删除非 default 机器人
removeEntry(file, 'work')
assert.equal(readEntry(file, 'work'), null)
assert.ok(readEntry(file, 'default'))
assert.throws(() => removeEntry(file, 'default'), /default 不能删除/)

// 6) renderEntry / toList
assert.match(renderEntry('feishu-bridge-x', { groupAllow: [], enabled: true }), /groupAllow: \[\]/)
assert.deepEqual(toList(' a, b\nc '), ['a', 'b', 'c'])
assert.deepEqual(toList([]), [])

fs.rmSync(dir, { recursive: true, force: true })
console.log('feishu config-file smoke: ok')
