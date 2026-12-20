/**
 * 内核后端之上的门面，外加 harness 路由开关。
 *
 * 渲染层通过本包自己的 HTTP 路由跟它说话，从不直接 import 后端，
 * 所以 UI 不可能依赖内核内部。
 *
 * 只有一个后端：插件自己拉起的 sing-box 内核。原来的「接入已有
 * Clash 客户端」后端已经移除；state 里仍保留一个恒为
 * `{ backend: 'attach', connected: false }` 的占位字段，只为兼容
 * 旧版客户端或脚本读 `state.attach.connected` 时不报错。
 */

import { KernelBackend } from './backends/kernel.js'
import { DshRoute } from './dsh-route.js'

const DISCONNECTED_ATTACH = Object.freeze({
  backend: 'attach',
  connected: false,
  groups: [],
  configs: {},
  connection: null,
  error: '',
})

export class Facade {
  constructor(store) {
    this.store = store
    this.kernel = new KernelBackend(store)
    this.dsh = new DshRoute(store, this)
    this.events = new Set()
    this.disposed = false
  }

  onChange(listener) {
    this.events.add(listener)
    return () => this.events.delete(listener)
  }

  async state() {
    const settings = this.store.view()
    const kernel = await this.kernel
      .status()
      .catch((error) => ({ backend: 'kernel', running: false, error: error.message }))
    return {
      settings,
      backend: 'builtin',
      active: 'kernel',
      mode: 'kernel',
      attach: DISCONNECTED_ATTACH,
      kernel,
      dsh: this.dsh.snapshot(),
      capabilities: {
        pipes: false,
        localRoutes: true,
      },
      dataPath: this.store.paths.base,
      at: Date.now(),
    }
  }

  backend(name) {
    if (name === 'attach') return null
    if (name === 'builtin' || name === 'kernel') return this.kernel
    throw new Error('unknown backend')
  }

  /** 只接受内置内核；旧版载荷里的 `attach` 一律拒绝。 */
  static #backendName(value) {
    if (value === 'builtin' || value === 'kernel') return 'builtin'
    if (value === 'attach') throw new Error('the attach backend has been removed; use the built-in kernel')
    return ''
  }

  /** 一个操作针对哪个后端。显式 `backend` 优先，否则就是内置内核。 */
  #target(event = {}) {
    const requested = Facade.#backendName(event && typeof event.backend === 'string' ? event.backend : '')
    return { name: requested || 'builtin', backend: this.kernel }
  }

  async #require(name) {
    const backend = this.backend(name)
    if (!backend) throw new Error('the attach backend has been removed; use the built-in kernel')
    if (name === 'builtin' && !backend.running) {
      throw new Error('The built-in kernel is not running. Start it, then test again.')
    }
    return backend
  }

  async #refresh() {
    await this.dsh.reconcile()
  }

  async #read(event = {}) {
    const requested = Facade.#backendName(event && typeof event.backend === 'string' ? event.backend : '')
    const name = requested || 'builtin'
    return { name, backend: await this.#require(name) }
  }

  async setBackend(event = {}) {
    Facade.#backendName(event.backend)
    this.store.update({ backend: 'builtin' })
    await this.#refresh()
    return { backend: 'builtin', active: 'builtin' }
  }

  // --- 内核生命周期 ---------------------------------------------------------

  async kernelStart(event = {}) {
    const result = await this.kernel.start(event)
    if (this.kernel.running === true) this.store.update({ backend: 'builtin' })
    await this.#refresh()
    return result
  }

  async kernelStop() {
    const result = await this.kernel.stop()
    await this.#refresh()
    return result
  }

  async kernelRestart(event = {}) {
    const result = await this.kernel.restart(event)
    await this.#refresh()
    return result
  }

  // --- 代理操作 -------------------------------------------------------------

  async setMode(event = {}) {
    const { name, backend } = this.#target(event)
    await this.#require(name)
    const result = await backend.setMode(event)
    await this.#refresh()
    return result
  }

  async select(event = {}) {
    const { name, backend } = this.#target(event)
    await this.#require(name)
    return backend.select(event)
  }

  async delay(event = {}) {
    const { name, backend } = this.#target(event)
    await this.#require(name)
    return backend.delayTest(event)
  }

  async proxies(event = {}) {
    const { backend } = await this.#read(event)
    return backend.proxies(event)
  }

  async rules(event = {}) {
    const { backend } = await this.#read(event)
    return backend.rules(event)
  }

  async connections(event = {}) {
    const { backend } = await this.#read(event)
    return backend.connections(event)
  }

  async providers() {
    const { backend } = await this.#read({})
    return typeof backend.providers === 'function' ? backend.providers() : { providers: [] }
  }

  async logs(event = {}) {
    return this.kernel.logs(event)
  }

  async clearLogs() {
    return this.kernel.clearLogs()
  }

  // --- harness 路由 ---------------------------------------------------------

  async dshEnable(event = {}) {
    return this.dsh.enable(event)
  }

  async dshDisable() {
    // 用户把开关关掉了，所以这个决定要记住。
    return this.dsh.disable({ persist: true })
  }

  async dshProbe() {
    return this.dsh.probe()
  }

  async dshBrowser(on) {
    const result = await this.dsh.setBrowser(on === true)
    await this.#refresh()
    return result
  }

  async dshRestoreBrowser() {
    return this.dsh.restoreBrowser()
  }

  async updateSettings(patch = {}) {
    const before = this.store.get().dsh || {}
    this.store.update(patch)
    const after = this.store.get().dsh || {}
    if (patch && patch.dsh && patch.dsh.enabled === false) await this.dsh.disable({ persist: true })
    if (patch && patch.dsh && patch.dsh.enabled === true) await this.dsh.enable({})
    // 只翻转浏览器开关也必须立刻生效，不能等重启。
    if (before.browser !== after.browser && after.enabled === true) await this.dsh.setBrowser(after.browser !== false)
    await this.#refresh()
    return this.store.view()
  }

  async dispose() {
    this.disposed = true
    // teardown 发生在 harness 卸载本插件的时候，它抛出的任何东西
    // 都会变成致命宿主错误，把整个进程带走。这些后端里
    // 有的同步关闭（返回 `undefined`），有的
    // 返回 promise，所以两种形状按同样方式结算，其中一步失败
    // 也绝不会挡住下一步。
    for (const step of [this.dsh, this.kernel]) {
      try {
        await step.dispose()
      } catch {
        // 关不掉的后端不能中断 teardown 的其余部分。
      }
    }
    try {
      this.events.clear()
    } catch {
      // 已经没有在监听的了。
    }
  }
}
