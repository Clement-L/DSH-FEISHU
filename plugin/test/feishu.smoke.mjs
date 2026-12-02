/**
 * 飞书格式化层的冒烟测试：markdown 清洗与分条。
 *
 *   node plugin/test/feishu.smoke.mjs
 *
 * 这几条规则是飞书侧的硬约束（表格/分隔线/HTML 渲染不了、代码围栏不能被劈开），
 * 所以值得用测试钉住：以后改桥的时候别把它们改回去。
 */
import assert from 'node:assert/strict'
import { chunkMarkdown, chunkText, describeTool, sanitizeMarkdown } from '../lib/feishu.mjs'

// 1) GFM 表格 → 列表
{
  const md = ['| 名字 | 作用 |', '|---|---|', '| a | 第一 |', '| b | 第二 |'].join('\n')
  const out = sanitizeMarkdown(md)
  assert.match(out, /- \*\*a\*\*：第一/)
  assert.match(out, /- \*\*b\*\*：第二/)
  assert.ok(!out.includes('|---|'), '分隔行应被吃掉')
}

// 2) 分隔线 → 全角横线；HTML 标签删掉，但 <at> 保留
{
  const out = sanitizeMarkdown('上\n\n---\n\n下 <br> 还有 <at user_id="ou_x">小明</at>')
  assert.ok(out.includes('————————'))
  assert.ok(!out.includes('<br>'))
  assert.ok(out.includes('<at user_id="ou_x">'), '飞书的 at 语法要留着')
}

// 3) 围栏里的内容不能被改写
{
  const md = ['看这段：', '', '```bash', 'a | b', '---', '```', '', '结束'].join('\n')
  const out = sanitizeMarkdown(md)
  assert.ok(out.includes('a | b'), '代码块里的竖线要原样保留')
  assert.ok(out.includes('---'), '代码块里的 --- 要原样保留')
}

// 4) 分条不能把围栏劈开
{
  const body = Array.from({ length: 40 }, (_, i) => `第 ${i} 行内容`).join('\n')
  const md = `开头\n\n\`\`\`js\n${body}\n\`\`\`\n\n结尾`
  const chunks = chunkMarkdown(md, 200)
  assert.ok(chunks.length > 1, '应当被切成多条')
  for (const chunk of chunks) {
    const fences = (chunk.match(/```/g) || []).length
    assert.equal(fences % 2, 0, `这一条里的围栏没有闭合：${chunk.slice(0, 40)}…`)
  }
}

// 5) 短文本不分条；纯文本按行切
{
  assert.deepEqual(chunkMarkdown('短', 100), ['短'])
  const chunks = chunkText('a\nb\nc', 3)
  assert.ok(chunks.every((chunk) => chunk.length <= 3))
  assert.equal(chunks.join('').replace(/\s/g, ''), 'abc')
}

// 6) 工具描述：优先用人类看得懂的字段
{
  assert.equal(describeTool('pwsh', { command: 'npm test' }), 'pwsh · npm test')
  assert.equal(describeTool('read', {}), 'read')
}

console.log('feishu formatting smoke: ok')
