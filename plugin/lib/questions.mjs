/**
 * 飞书侧的「人机问答」：把 agent 的提问发到飞书，等用户回复，再把答案交还给 DSH。
 *
 * 为什么需要它：agent 调用 `ask_user_question`（或任何 `ctx.userQuestions.ask()`）时会
 * 一直等一个人回答。桌面端有 UI 可以点，但飞书这边没有——不接管就是整轮卡死。
 *
 * 做法：注册一个 `user-questions/request` 瀑布监听（global），只认领属于飞书会话的提问，
 * 发一条消息出去并挂起；用户的下一条消息（或在超时后自动"跳过"）resolve 这个 Promise。
 *
 * 答案形状与 dsh-tool-ask-user 一致：
 *   { answers: [{ id, selected: string[], custom?: string }] }
 */

/** 把一条请求格式化成飞书里能看懂的样子。 */
export function formatQuestions(request, timeoutMs) {
  const lines = ['🤔 **需要你确认**', '']
  request.questions.forEach((question, index) => {
    const head = question.header ? `【${question.header}】` : ''
    lines.push(`${index + 1}. ${head}${question.question}`)
    if (question.options?.length) {
      for (const option of question.options) {
        const desc = option.description ? ` — ${option.description}` : ''
        lines.push(`   - ${option.label}${desc}`)
      }
    }
    lines.push('')
  })
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000))
  lines.push('直接回复序号或选项文字；发 `/skip` 跳过。')
  lines.push(`_${minutes} 分钟内没有回复，就按「跳过」继续，不会卡住。_`)
  return lines.join('\n')
}

/** 跳过时的答案：每道题都给一个空的 selected。 */
export function skippedAnswers(request) {
  return { answers: request.questions.map((question) => ({ id: question.id, selected: [] })) }
}

/**
 * 把用户的一句话解释成答案。
 *
 * 规则刻意简单，方便在手机上回：
 *   /skip 或空        → 全部跳过
 *   "2" / "b"         → 选中该题的第 2 个选项（有 options 时）
 *   选项文字           → 选中它
 *   其它文字           → 作为 custom 答复（每道题都带上）
 *
 * @param {object} request
 * @param {string} text
 */
export function parseAnswer(request, text) {
  const raw = String(text ?? '').trim()
  if (!raw || raw === '/skip' || raw === '跳过') return skippedAnswers(request)

  const index = /^\d+$/.test(raw) ? Number(raw) - 1 : -1
  const letter = /^[a-zA-Z]$/.test(raw) ? raw.toLowerCase().charCodeAt(0) - 97 : -1
  // 手机上打字常常漏空格，"方案A" 也该命中 "方案 A"
  const squash = (text) => text.replace(/\s+/g, '').toLowerCase()

  return {
    answers: request.questions.map((question) => {
      const options = question.options ?? []
      if (options.length) {
        const byIndex = index >= 0 ? options[index] : undefined
        if (byIndex) return { id: question.id, selected: [byIndex.label] }
        const byLetter = letter >= 0 ? options[letter] : undefined
        if (byLetter) return { id: question.id, selected: [byLetter.label] }
        const byLabel = options.find((option) => squash(option.label) === squash(raw))
        if (byLabel) return { id: question.id, selected: [byLabel.label] }
      }
      return { id: question.id, selected: [], custom: raw }
    }),
  }
}

/**
 * 挂起中的提问登记表（按 chat 分）。
 *
 * @param {object} options
 * @param {number} options.timeoutMs - 多久没回就自动跳过
 * @param {(chatId: string, text: string) => Promise<void>} options.send - 发飞书消息
 * @param {(message: string) => void} options.log
 */
export function createQuestionDesk({ timeoutMs, send, log }) {
  /** @type {Map<string, {request: object, resolve: (value: object) => void, timer: any}>} */
  const pending = new Map()

  /**
   * 接管一条提问：发到飞书并等回复/超时。
   *
   * @param {string} chatId
   * @param {object} request - userQuestions 的请求
   * @param {AbortSignal} [signal]
   */
  const ask = (chatId, request, signal) => {
    // 同一个 chat 上一条还没答完：先把它按跳过放掉，避免叠加
    const previous = pending.get(chatId)
    if (previous) previous.resolve(skippedAnswers(previous.request))

    return new Promise((resolve) => {
      const settle = (answer) => {
        const entry = pending.get(chatId)
        if (!entry || entry.resolve !== settle) return
        clearTimeout(entry.timer)
        pending.delete(chatId)
        resolve(answer)
      }

      const timer = setTimeout(() => {
        log(`提问超时（${Math.round(timeoutMs / 1000)}s），按跳过继续 chat=${chatId}`)
        void send(chatId, '⌛ 没等到回复，先按「跳过」继续。').catch(() => {})
        settle(skippedAnswers(request))
      }, timeoutMs)

      if (signal) {
        const onAbort = () => settle(skippedAnswers(request))
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }

      pending.set(chatId, { request, resolve: settle, timer })

      void send(chatId, formatQuestions(request, timeoutMs)).catch((error) => {
        log(`发送提问失败：${String(error?.message || error)}`)
        settle(skippedAnswers(request))
      })
    })
  }

  /**
   * 收到一条用户消息：如果有挂起的提问，就把它当答案，不进队列。
   * 注意这里不自己删表——settle 会负责清理，否则守卫会失效。
   *
   * @param {string} chatId
   * @param {string} text
   * @returns {boolean} 是否消费了这条消息
   */
  const answer = (chatId, text) => {
    const entry = pending.get(chatId)
    if (!entry) return false
    entry.resolve(parseAnswer(entry.request, text))
    return true
  }

  const has = (chatId) => pending.has(chatId)
  const size = () => pending.size

  const close = () => {
    for (const [chatId, entry] of pending) {
      clearTimeout(entry.timer)
      entry.resolve(skippedAnswers(entry.request))
      pending.delete(chatId)
    }
  }

  return { ask, answer, has, size, close }
}
