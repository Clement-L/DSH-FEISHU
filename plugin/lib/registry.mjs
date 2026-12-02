/**
 * 进程内的机器人登记表。
 *
 * 每个 `@local/dsh-feishu` 行（一个飞书应用）都会在加载时把自己登记进来；
 * 配置页只由第一个挂上的实例提供 HTTP 路由，但它要能列出/操作所有机器人，
 * 所以路由处理函数从这里取数据，而不是只认自己那一份。
 *
 * 用模块级 Map 而不是 cordis 服务：同一进程里所有实例 import 的是同一个模块，
 * 这是最省事、也最容易在热重载后自愈的做法（重载会重新登记）。
 */

/** @type {Map<string, object>} botName -> handle */
const bots = new Map()

/** 谁挂上了 HTTP 路由（null 表示还没人挂）。 */
export const httpOwner = { botName: null }

/**
 * @param {string} botName
 * @param {object} handle - { status, configPath, logs(), chats(), reconnect(), channel }
 */
export function registerBot(botName, handle) {
  bots.set(botName, handle)
}

/**
 * @param {string} botName
 * @param {object} handle - 只有还是同一个 handle 时才移除，避免旧实例把新实例删掉
 */
export function unregisterBot(botName, handle) {
  if (bots.get(botName) === handle) bots.delete(botName)
  if (httpOwner.botName === botName) httpOwner.botName = null
}

/** 所有已加载的机器人，按名字排序。 */
export function listBots() {
  return [...bots.entries()]
    .sort(([a], [b]) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)))
    .map(([botName, handle]) => ({ botName, handle }))
}

/** 取一个机器人；配置页里几乎每次都先做这件事。 */
export function getBot(botName) {
  return bots.get(botName) ?? null
}
