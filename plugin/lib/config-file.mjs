/**
 * 读写 profile 的 cordis.patch.yml 里 `@local/dsh-feishu` 的条目。
 *
 * 支持多个机器人。关键是两种 YAML 形状（loader 的语义完全不同）：
 *
 *   1) 覆盖已有行（默认机器人来自 bundle 的 insert，这里只能覆盖它的 config）：
 *        - id: feishu-bridge
 *          name: "@local/dsh-feishu"
 *          config: {...}
 *
 *   2) 新增一行（必须放进 insert 列表，顶层裸 id 会被 loader 当成
 *      "patch: entry ... not found" 忽略掉）：
 *        - insert:
 *            - id: feishu-bridge-work
 *              name: "@local/dsh-feishu"
 *              config: {...}
 *
 * 行 id 与机器人名一一对应：
 *   feishu-bridge            → default
 *   feishu-bridge-<botName>  → 其它机器人
 *
 * 没引 YAML 库：这些行是我们自己生成的，格式简单，手写解析比拉依赖可控，
 * 也不会碰到文件里带 `!!js` 的其它行。每次写之前备份成 `.bak-<时间戳>`。
 */
import fs from 'node:fs'

const PLUGIN = '@local/dsh-feishu'

const KEY_ORDER = [
  'botName',
  'appId',
  'appSecret',
  'domain',
  'dmAllow',
  'groupAllow',
  'workdir',
  'permissionMode',
  'turnTimeoutMs',
  'ackDelayMs',
  'progressIntervalMs',
  'maxChars',
  'maxTurns',
  'maxContextTokens',
  'proxy',
  'enabled',
  'stateFile',
  'statusFile',
  'devPrompt',
  'devOut',
  'devHttp',
]

/** 机器人名 → 行 id。 */
export function rowIdFor(botName) {
  return botName === 'default' ? 'feishu-bridge' : `feishu-bridge-${botName}`
}

/** 行 id → 机器人名。 */
export function botNameFor(rowId) {
  return rowId === 'feishu-bridge' ? 'default' : rowId.replace(/^feishu-bridge-/, '')
}

function unquote(value) {
  const text = value.trim()
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1)
  }
  return text
}

function parseScalar(raw) {
  const text = raw.trim()
  if (text === '') return ''
  if (text === '[]') return []
  if (text === 'true') return true
  if (text === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text)
  return unquote(text)
}

/**
 * 扫描文件，找出本插件的所有条目以及它们的缩进。
 *
 * @param {string[]} lines
 * @returns {Array<{rowId: string, base: number, start: number, end: number}>}
 *          base：行 id 的缩进（0 = 顶层覆盖，4 = insert 列表项）
 */
function scanEntries(lines) {
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)- id: (feishu-bridge(?:-[\w-]+)?)\s*$/)
    if (!match) continue
    const base = match[1].length
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]
      if (next.trim() === '') continue
      const indent = next.match(/^(\s*)/)[1].length
      // 同层或更外层出现新的列表项，说明本条结束
      if (indent <= base) {
        end = j
        break
      }
    }
    out.push({ rowId: match[2], base, start: i, end })
    i = end - 1
  }
  return out
}

function parseEntry(lines, range) {
  const config = {}
  let name = ''
  let listKey = null
  const keyIndent = range.base + 4
  const itemIndent = range.base + 6
  for (let i = range.start + 1; i < range.end; i++) {
    const line = lines[i]
    if (new RegExp(`^\\s{${range.base + 2}}name:`).test(line)) {
      name = unquote(line.replace(/^\s+name:/, ''))
      listKey = null
      continue
    }
    if (new RegExp(`^\\s{${range.base + 2}}config:\\s*$`).test(line)) {
      listKey = null
      continue
    }
    const item = new RegExp(`^\\s{${itemIndent}}-\\s?(.*)$`).exec(line)
    if (item && listKey) {
      config[listKey].push(parseScalar(item[1]))
      continue
    }
    const kv = new RegExp(`^\\s{${keyIndent}}([A-Za-z_][A-Za-z0-9_]*):\\s*(.*)$`).exec(line)
    if (kv) {
      const key = kv[1]
      const raw = kv[2]
      if (raw.trim() === '') {
        config[key] = []
        listKey = key
      } else {
        config[key] = parseScalar(raw)
        listKey = null
      }
      continue
    }
    listKey = null
  }
  return { name: name || PLUGIN, config }
}

function quote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * @param {unknown} value
 * @param {number} itemPad - 数组项的缩进（顶层条目 6，insert 列表项 10）
 */
function renderValue(value, itemPad) {
  if (Array.isArray(value)) {
    if (value.length === 0) return ' []'
    const pad = ' '.repeat(itemPad)
    return `\n${value.map((item) => `${pad}- ${quote(item)}`).join('\n')}`
  }
  if (typeof value === 'boolean' || typeof value === 'number') return ` ${value}`
  return ` ${quote(value ?? '')}`
}

/**
 * 渲染一条条目。
 *
 * @param {string} rowId
 * @param {Record<string, unknown>} config
 * @param {number} [base] - 0 = 顶层覆盖；4 = insert 列表项
 */
export function renderEntry(rowId, config, base = 0) {
  const pad = ' '.repeat(base)
  const fieldPad = ' '.repeat(base + 2)
  const keyPad = ' '.repeat(base + 4)
  const known = KEY_ORDER.filter((key) => key in config)
  const extra = Object.keys(config)
    .filter((key) => !KEY_ORDER.includes(key))
    .sort()

  const lines = [`${pad}- id: ${rowId}`, `${fieldPad}name: ${quote(PLUGIN)}`, `${fieldPad}config:`]
  for (const key of [...known, ...extra]) {
    lines.push(`${keyPad}${key}:${renderValue(config[key], base + 6)}`)
  }
  return `${lines.join('\n')}\n`
}

/** 渲染一个只含一条的 insert 块。 */
export function renderInsert(rowId, config) {
  return `- insert:\n${renderEntry(rowId, config, 4)}`
}

/**
 * 列出文件里所有本插件的条目。
 *
 * @param {string} file
 */
export function listEntries(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return []
  }
  const lines = text.split('\n')
  const out = []
  for (const range of scanEntries(lines)) {
    const entry = parseEntry(lines, range)
    if (entry.name !== PLUGIN) continue
    out.push({
      rowId: range.rowId,
      botName: String(entry.config.botName || botNameFor(range.rowId)),
      base: range.base,
      config: entry.config,
    })
  }
  return out
}

/**
 * 读某个机器人对应的条目。
 *
 * @param {string} file
 * @param {string} botName
 */
export function readEntry(file, botName) {
  const rowId = rowIdFor(botName)
  return listEntries(file).find((item) => item.rowId === rowId) ?? null
}

function backup(file) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const target = `${file}.bak-${stamp}`
  fs.copyFileSync(file, target)
  return target
}

/**
 * 合并补丁并写回某个机器人的行（保留它原来的缩进形状）；行不存在时抛错。
 *
 * @param {string} file
 * @param {string} botName
 * @param {Record<string, unknown>} patch
 */
export function writeEntry(file, botName, patch) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const lines = text.split('\n')
  const rowId = rowIdFor(botName)
  const range = scanEntries(lines).find((item) => item.rowId === rowId)
  if (!range) throw new Error(`profile 里找不到 "- id: ${rowId}" 这一行`)

  const current = parseEntry(lines, range)
  const config = { ...current.config }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    config[key] = value
  }

  const rendered = renderEntry(rowId, config, range.base).split('\n').slice(0, -1)
  const next = [...lines.slice(0, range.start), ...rendered, ...lines.slice(range.end)].join('\n')

  const saved = backup(file)
  fs.writeFileSync(file, next.endsWith('\n') ? next : `${next}\n`, 'utf8')
  return { backup: saved, config }
}

/**
 * 追加一个新机器人：写成 insert 块（顶层裸 id 会被 loader 忽略）。
 *
 * @param {string} file
 * @param {string} botName
 * @param {Record<string, unknown>} config
 */
export function appendEntry(file, botName, config) {
  const text = fs.readFileSync(file, 'utf8').replace(/\uFEFF/g, '')
  const rowId = rowIdFor(botName)
  if (scanEntries(text.split('\n')).some((item) => item.rowId === rowId)) {
    throw new Error(`机器人 "${botName}" 已经存在`)
  }
  const saved = backup(file)
  const block = `\n# 飞书机器人：${botName}（由配置页创建）\n${renderInsert(rowId, { botName, ...config })}`
  fs.writeFileSync(file, `${text.replace(/\s*$/, '\n')}${block}`, 'utf8')
  return { backup: saved }
}

/**
 * 删掉某个机器人的条目；如果它在 insert 块里且删完就空了，整块一起清掉。
 *
 * @param {string} file
 * @param {string} botName
 */
export function removeEntry(file, botName) {
  if (botName === 'default') throw new Error('default 不能删除')
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const lines = text.split('\n')
  const rowId = rowIdFor(botName)
  const all = scanEntries(lines)
  const range = all.find((item) => item.rowId === rowId)
  if (!range) throw new Error(`profile 里找不到 "- id: ${rowId}" 这一行`)

  let start = range.start
  let end = range.end

  if (range.base > 0) {
    // 找它所属的 insert 块
    let blockStart = start
    while (blockStart > 0 && !/^-\s+insert:\s*$|^\s*-\s+insert:\s*$/.test(lines[blockStart])) blockStart--
    const siblings = all.filter((item) => item.start > blockStart && item.start < range.end)
    if (siblings.length <= 1) {
      start = blockStart
      while (end < lines.length && lines[end].trim() === '') end++
    }
  }

  if (/^# 飞书机器人：/.test(lines[start - 1] ?? '')) start -= 1

  const saved = backup(file)
  fs.writeFileSync(file, [...lines.slice(0, start), ...lines.slice(end)].join('\n'), 'utf8')
  return { backup: saved }
}

/** 把「逗号/换行分隔」的输入归一成字符串数组。 */
export function toList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean)
  return String(value ?? '')
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export { PLUGIN, KEY_ORDER }
