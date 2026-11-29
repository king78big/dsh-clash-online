/**
 * 两个代理后端之上的一层门面，外加 harness 路由开关。
 *
 * 渲染层通过本包自己的 HTTP 路由跟它说话，从不直接 import 后端，
 * 所以 UI 不可能依赖内核内部。
 */

import { AttachBackend } from './backends/attach.js'
import { KernelBackend } from './backends/kernel.js'
import { DshRoute } from './dsh-route.js'

export class Facade {
  constructor(store) {
    this.store = store
    this.attach = new AttachBackend(store)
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
    const [attach, kernel] = await Promise.all([
      this.attach.status().catch((error) => ({ backend: 'attach', connected: false, error: error.message })),
      this.kernel.status().catch((error) => ({ backend: 'kernel', running: false, error: error.message })),
    ])
    // // 配置好的默认后端活着时就用它。它不活着时，
    // // 就显示真正在承载流量的那个后端，这样卡片不会
    // // 在背后有内核在跑的情况下声称「未连接」。
    const configured = settings.backend === 'builtin' ? 'kernel' : 'attach'
    const up = (name) => (name === 'kernel' ? kernel.running === true : attach.connected === true)
    const live = up(configured)
      ? configured
      : kernel.running === true
        ? 'kernel'
        : attach.connected === true
          ? 'attach'
          : configured
    return {
      settings,
      backend: settings.backend,
      active: live,
      mode: live,
      attach,
      kernel,
      dsh: this.dsh.snapshot(),
      capabilities: {
        pipes: process.platform === 'win32',
        localRoutes: true,
      },
      dataPath: this.store.paths.base,
      at: Date.now(),
    }
  }

  backend(name) {
    if (name === 'attach' || name === 'builtin') return name === 'attach' ? this.attach : this.kernel
    throw new Error('unknown backend')
  }

  /**
 * 规范化渲染层传来的后端提示。UI 说 `attach | kernel`，
 * 早先的载荷说 `attach | builtin`；两者指同样的两个后端，
 * 所以两种都接受，而不是默默退回默认。
 */
  static #backendName(value) {
    if (value === 'attach') return 'attach'
    if (value === 'builtin' || value === 'kernel') return 'builtin'
    return ''
  }

  /** 一个操作针对哪个后端。显式 `backend` 优先，否则用当前活着的那个。 */
  #target(event = {}) {
    const requested = Facade.#backendName(event && typeof event.backend === 'string' ? event.backend : '')
    const name = requested || this.store.get().backend
    return { name, backend: this.backend(name) }
  }

  async #require(name) {
    const backend = this.backend(name)
    if (name === 'attach' && !backend.connected) throw new Error('No client is attached. Pick a client on the 客户端 page first, then test again.')
    if (name === 'builtin' && !backend.running) throw new Error('The built-in kernel is not running. Start it, then test again.')
    return backend
  }

  async #refresh() {
    await this.dsh.reconcile()
  }

  /**
 * 纯读取优先用正在跑的后端，这样即使另一个后端是配置里的默认值，
 * UI 显示的也是活数据。
 */
  async #read(event = {}) {
    const requested = Facade.#backendName(event && typeof event.backend === 'string' ? event.backend : '')
    if (requested) return { name: requested, backend: await this.#require(requested) }
    const kernelRunning = this.kernel.running === true
    const attachReady = this.attach.connected === true
    if (kernelRunning) return { name: 'builtin', backend: this.kernel }
    if (attachReady) return { name: 'attach', backend: this.attach }
    const configured = this.store.get().backend
    return { name: configured, backend: await this.#require(configured) }
  }

  // // --- 发现与接入 -----------------------------------------------------------

  async attachScan() {
    const result = await this.attach.candidates()
    // // 密钥不出主机：渲染层只知道有没有密钥。
    return {
      ...result,
      candidates: (result.candidates || []).map((candidate) => ({
        ...candidate,
        secret: candidate.secret ? 'present' : '',
      })),
    }
  }

  async attachConnect(event = {}) {
    const result = await this.attach.connect(event)
    if (this.attach.connected === true) this.store.update({ backend: 'attach' })
    await this.#refresh()
    return result
  }

  async attachDisconnect() {
    const result = await this.attach.disconnect()
    await this.#refresh()
    return result
  }

  async setBackend(event = {}) {
    const name = Facade.#backendName(event.backend)
    if (!name) throw new Error('backend must be attach or builtin')
    const settings = this.store.get()
    this.store.update({ backend: name })
    await this.#refresh()
    return { backend: settings.backend, active: this.store.get().backend }
  }

  // // --- 内核生命周期 ---------------------------------------------------------

  async kernelStart(event = {}) {
    const result = await this.kernel.start(event)
    // // 启动内核是对后端的明确选择，所以记下来。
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

  // // --- 共用代理操作 ---------------------------------------------------------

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

  // // --- harness 路由 ---------------------------------------------------------

  async dshEnable(event = {}) {
    return this.dsh.enable(event)
  }

  async dshDisable() {
    // // 用户把开关关掉了，所以这个决定要记住。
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
    // // 只翻转浏览器开关也必须立刻生效，不能等重启。
    if (before.browser !== after.browser && after.enabled === true) await this.dsh.setBrowser(after.browser !== false)
    await this.#refresh()
    return this.store.view()
  }

  async dispose() {
    this.disposed = true
    // // teardown 发生在 harness 卸载本插件的时候，它抛出的任何东西
    // // 都会变成致命宿主错误，把整个进程带走。这些后端里
    // // 有的同步关闭（返回 `undefined`），有的
    // // 返回 promise，所以两种形状按同样方式结算，其中一步失败
    // // 也绝不会挡住下一步。
    for (const step of [this.dsh, this.kernel, this.attach]) {
      try {
        await step.dispose()
      } catch {
        // // 关不掉的后端不能中断 teardown 的其余部分。
      }
    }
    try {
      this.events.clear()
    } catch {
      // // 已经没有在监听的了。
    }
  }
}
