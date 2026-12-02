/**
 * 客户端半边：在侧栏挂一个「飞书」页，里面用 iframe 装宿主提供的 /feishu 配置页。
 *
 * 为什么是 iframe 而不是用 React 重写整个页面：
 *   1. 侧栏项只需要一个 panel id + 图标 + 标题，真正的界面复用同源的 /feishu；
 *   2. 那边是纯 HTML/JS，改样式和字段不用重新走客户端模块图；
 *   3. 少一层 React 状态，就少一处会和宿主 UI 版本绑死的地方。
 *
 * 这个文件是手写的 Lazy-CJS 模块（宿主只认这个格式：window.__ModuleLoader__.load），
 * 没有构建步骤——改完存盘，改一下 profile 的 cordis.patch.yml 就会热加载。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-feishu',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')

    /** 侧栏项与主面板共用的面板 id。 */
    const PANEL_ID = 'feishu'

    /** 只需要插槽服务；页面数据由 iframe 自己去 /feishu/api/state 取。 */
    const inject = ['slots']

    /** 主面板：整块区域交给同源的配置页。 */
    function FeishuPanel() {
      // 宿主给的面板容器高度是 auto 时，iframe 的 height:100% 会塌成默认高度，
      // 所以再兜一个 minHeight——页面本身是 100% 高度的两栏布局。
      return react.createElement(
        'div',
        { style: { height: '100%', minHeight: '72vh', display: 'flex' } },
        react.createElement('iframe', {
          src: '/feishu',
          title: '飞书机器人',
          style: { flex: '1 1 auto', width: '100%', height: '100%', border: '0', display: 'block', background: 'transparent' },
        }),
      )
    }

    /** 侧栏图标：一个「飞」字，够用且不需要额外资源。 */
    function FeishuIcon() {
      return react.createElement(
        'span',
        { 'aria-hidden': 'true', style: { fontSize: '15px', lineHeight: 1 } },
        '飞',
      )
    }

    /** @param {object} ctx - 客户端根 context */
    function apply(ctx) {
      ctx.slots.inject('main', function* () {
        yield ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({}) }, FeishuPanel)
      })
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 60, label: () => '飞书' }, FeishuIcon),
      )
    }

    exports.PANEL_ID = PANEL_ID
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
