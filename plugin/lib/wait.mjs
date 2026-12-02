/**
 * 等宿主服务出现。
 *
 * 插件自己 `inject` 的只有 agents/sessions；其余服务（permissionPresets、webServer、
 * agentPresets…）可能比本插件挂得晚——尤其是在插件 `apply` 里就跑一轮的自测模式，
 * 或者桌面宿主启动时插件排得比较靠前。拿不到就短暂等一下，别当成"没有"。
 *
 * @param {object} ctx - cordis context
 * @param {string} name - 服务名
 * @param {number} [timeoutMs] - 最多等多久
 * @returns {Promise<unknown>} 服务实例，超时返回 undefined
 */
export async function waitForService(ctx, name, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const service = ctx.get?.(name)
    if (service !== undefined) return service
    if (Date.now() > deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}
