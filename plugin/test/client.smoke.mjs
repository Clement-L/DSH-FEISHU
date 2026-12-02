/**
 * 客户端半边的冒烟测试：不启动浏览器，直接按宿主的 Lazy-CJS 约定执行 lib/client.js。
 *
 *   node plugin/test/client.smoke.mjs
 *
 * 验证三件事：模块能被 __ModuleLoader__ 收下、apply 会往两个插槽各注册一次、
 * 面板组件渲染出来的确实是那个 iframe。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const code = fs.readFileSync(file, 'utf8')

let captured
const window = { __ModuleLoader__: { load: (entry) => (captured = entry) } }
new Function('window', code)(window)

assert.equal(captured.id, '@local/dsh-feishu')
assert.equal(typeof captured.factory, 'function')

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
}
const mod = captured.factory((name) => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected require: ${name}`)
})

assert.equal(typeof mod.apply, 'function')
assert.deepEqual(mod.inject, ['slots'])
assert.equal(mod.PANEL_ID, 'feishu')

const registered = []
const ctx = {
  slots: {
    inject: (name, factory) => {
      const result = factory()
      // main 面板用的是 function*，宿主要消费它才算注册；sidebar 那条直接返回 disposer
      if (result && typeof result[Symbol.iterator] === 'function') for (const _ of result) void _
    },
    register: (spec, component) => {
      registered.push({ spec, component })
      return () => {}
    },
  },
}

mod.apply(ctx)
assert.equal(registered.length, 2)

const page = registered.find((item) => item.spec.name === 'main')
const sidebar = registered.find((item) => item.spec.name === 'sidebar.panellist')
assert.ok(page && sidebar, '两个插槽都要注册')
assert.equal(page.spec.key, 'feishu')
assert.equal(sidebar.spec.id, 'feishu')
assert.equal(sidebar.spec.label(), '飞书')

const tree = page.component()
assert.equal(tree.type, 'div', '外层要有个撑高度的容器')
const frame = tree.children[0]
assert.equal(frame.type, 'iframe')
assert.equal(frame.props.src, '/feishu')
assert.ok(tree.props.style.minHeight, '容器要有最小高度，避免 iframe 塌陷')

console.log('feishu client smoke: ok')
