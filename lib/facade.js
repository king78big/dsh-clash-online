/**
 * One facade over the two proxy backends, plus the harness routing switch.
 *
 * The renderer talks to this through the package's own HTTP routes. It never
 * imports the backends directly, so the UI cannot depend on kernel internals.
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
    // The configured default wins while it is up. When it is not, the backend
    // that is actually carrying traffic is shown instead, so the cards never
    // claim "disconnected" while a kernel is running behind them.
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
   * Normalise a backend hint coming from the renderer. The UI speaks
   * `attach | kernel`, older payloads speak `attach | builtin`; both mean the
   * same two backends, so accept either instead of silently falling back.
   */
  static #backendName(value) {
    if (value === 'attach') return 'attach'
    if (value === 'builtin' || value === 'kernel') return 'builtin'
    return ''
  }

  /** Which backend an operation targets. An explicit `backend` wins, else the active one. */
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
   * Plain reads prefer the running backend so the UI shows live data even while
   * the other backend is the configured default.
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

  // --- discovery and attachment -------------------------------------------

  async attachScan() {
    const result = await this.attach.candidates()
    // The secret never leaves the host: the renderer only learns whether one exists.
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

  // --- kernel lifecycle ----------------------------------------------------

  async kernelStart(event = {}) {
    const result = await this.kernel.start(event)
    // Starting the kernel is an explicit choice of backend, so remember it.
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

  // --- shared proxy operations ---------------------------------------------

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

  // --- harness routing -----------------------------------------------------

  async dshEnable(event = {}) {
    return this.dsh.enable(event)
  }

  async dshDisable() {
    // The user turned the switch off, so that decision is remembered.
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
    // Flipping the browser switch alone must take effect without a restart.
    if (before.browser !== after.browser && after.enabled === true) await this.dsh.setBrowser(after.browser !== false)
    await this.#refresh()
    return this.store.view()
  }

  async dispose() {
    this.disposed = true
    // Teardown runs while the harness is unloading this plugin, and anything it
    // throws becomes a fatal host error that takes the whole process down. Some
    // of these backends close synchronously (returning `undefined`) while others
    // return a promise, so both shapes are settled the same way, and a failure in
    // one step never stops the next.
    for (const step of [this.dsh, this.kernel, this.attach]) {
      try {
        await step.dispose()
      } catch {
        // A backend that fails to close must not abort the rest of teardown.
      }
    }
    try {
      this.events.clear()
    } catch {
      // Nothing is listening any more.
    }
  }
}
