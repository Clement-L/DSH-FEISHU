/**
 * 提问接管的单元测试：格式化、解析、超时放行、回复即答案。
 *
 *   node plugin/test/questions.smoke.mjs
 */
import assert from 'node:assert/strict'
import { createQuestionDesk, formatQuestions, parseAnswer, skippedAnswers } from '../lib/questions.mjs'

const request = {
  questions: [
    {
      id: 'q1',
      question: '用哪个方案？',
      header: '选择',
      options: [
        { label: '方案 A', description: '快但粗糙' },
        { label: '方案 B', description: '慢但稳' },
      ],
    },
  ],
}

// 1) 格式化：问题、选项、跳过提示、超时提示都在
{
  const text = formatQuestions(request, 300_000)
  assert.match(text, /用哪个方案/)
  assert.match(text, /方案 A/)
  assert.match(text, /方案 B/)
  assert.match(text, /\/skip/)
  assert.match(text, /跳过/)
}

// 2) 解析：序号、字母、选项文字、自定义、跳过
{
  assert.deepEqual(parseAnswer(request, '1').answers[0], { id: 'q1', selected: ['方案 A'] })
  assert.deepEqual(parseAnswer(request, '2').answers[0], { id: 'q1', selected: ['方案 B'] })
  assert.deepEqual(parseAnswer(request, 'b').answers[0], { id: 'q1', selected: ['方案 B'] })
  assert.deepEqual(parseAnswer(request, '方案A').answers[0], { id: 'q1', selected: ['方案 A'] })
  assert.deepEqual(parseAnswer(request, '两个都行，你定').answers[0], {
    id: 'q1',
    selected: [],
    custom: '两个都行，你定',
  })
  assert.deepEqual(parseAnswer(request, '/skip'), skippedAnswers(request))
  assert.deepEqual(parseAnswer(request, ''), skippedAnswers(request))
}

// 3) 无选项的自由问题：任意文字都算 custom
{
  const free = { questions: [{ id: 'q2', question: '项目叫什么？' }] }
  assert.deepEqual(parseAnswer(free, 'dsh-feishu').answers[0], {
    id: 'q2',
    selected: [],
    custom: 'dsh-feishu',
  })
}

// 4) 问答台：发出去、等回复、回复即答案
{
  const sent = []
  const desk = createQuestionDesk({
    timeoutMs: 5000,
    send: async (chatId, text) => sent.push({ chatId, text }),
    log: () => {},
  })

  const answerPromise = desk.ask('oc_1', request)
  assert.equal(desk.has('oc_1'), true, '应当有挂起提问')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(sent.length, 1, '应当把提问发出去')

  assert.equal(desk.answer('oc_1', '方案 B'), true, '这条消息应当被当成答案消费')
  const answer = await answerPromise
  assert.deepEqual(answer.answers[0], { id: 'q1', selected: ['方案 B'] })
  assert.equal(desk.has('oc_1'), false, '答完要清掉')

  // 没有挂起提问时，普通消息不该被消费
  assert.equal(desk.answer('oc_1', '随便说一句'), false)
  desk.close()
}

// 5) 超时自动跳过，不会永远挂着
{
  const sent = []
  const desk = createQuestionDesk({
    timeoutMs: 30,
    send: async (chatId, text) => sent.push(text),
    log: () => {},
  })
  const started = Date.now()
  const answer = await desk.ask('oc_2', request)
  assert.deepEqual(answer, skippedAnswers(request), '超时应当按跳过返回')
  assert.ok(Date.now() - started >= 20, '应当确实等了一会儿')
  assert.ok(sent.some((text) => text.includes('没等到回复')), '应当告诉用户超时了')
  assert.equal(desk.has('oc_2'), false)
  desk.close()
}

// 6) 同一 chat 再来一条提问时，旧的那条按跳过放掉
{
  const desk = createQuestionDesk({ timeoutMs: 5000, send: async () => {}, log: () => {} })
  const first = desk.ask('oc_3', request)
  const second = desk.ask('oc_3', request)
  assert.deepEqual(await first, skippedAnswers(request), '旧提问应当被跳过')
  desk.answer('oc_3', '1')
  assert.deepEqual((await second).answers[0], { id: 'q1', selected: ['方案 A'] })
  desk.close()
}

console.log('feishu questions smoke: ok')
