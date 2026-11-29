/**
 * Sends DeepSeek Harness' own outbound traffic through the proxy this plugin manages.
 *
 * This is the point of the plugin: the harness keeps its model calls, web fetches
 * and HTTP MCP connections working on networks where the direct route is blocked.
 *
 * The harness routes every outbound request through one global undici dispatcher,
 * installed by `@deepseek-ai/dsh-http-proxy` at startup. Re-installing that policy
 * at runtime swaps the dispatcher without restarting, and the returned disposer
 * puts the original one back when the user turns the switch off.
 *
 * Only HTTP proxies are supported: the harness skips SOCKS URLs and falls back to
 * a direct connection, so this module refuses the switch rather than silently
 * doing nothing. The kernel's mixed port speaks HTTP, so it qualifies.
 *
 * The sidebar browser is a separate network stack and is routed through the
 * Windows system proxy instead, with the user's previous setting snapshotted and
 * restored; see `system-proxy.js`.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { SystemProxy } from './system-proxy.js'

const POLICY_MODULE = join('@deepseek-ai', 'dsh-http-proxy', 'lib', 'index.js')

/**
 * Candidate locations for the harness' own modules. The plugin is loaded from the
 * harness process, so the harness bundle is either next to the executable
 * (packaged desktop app) or in the install directory the host exports.
 */
export function harnessModuleCandidates(relative) {
  const roots = []
  const execDir = dirname(process.execPath)
  roots.push(join(execDir, 'resources', 'app.asar', 'dsh', 'node_modules'))
  roots.push(join(execDir, 'resources', 'app.asar', 'node_modules'))
  roots.push(join(execDir, 'resources', 'app', 'dsh', 'node_modules'))
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir && installDir.trim() !== '') {
    // `DSH_INSTALL_DIR` points at the `@deepseek-ai/dsh` package itself, so its
    // siblings live one `@scope` level and one `node_modules` level up.
    roots.push(join(installDir, 'node_modules'))
    roots.push(join(installDir, '..', '..'))
    roots.push(join(installDir, '..', '..', '..'))
  }
  roots.push(join(execDir, 'node_modules'))
  return roots.map((root) => join(root, relative))
}

/** Bases used when falling back to ordinary module resolution. */
function resolveBases() {
  const bases = []
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir && installDir.trim() !== '') bases.push(join(installDir, 'noop.cjs'))
  bases.push(join(dirname(process.execPath), 'noop.cjs'))
  bases.push(join(process.cwd(), 'noop.cjs'))
  return bases
}

async function importFirst(relative) {
  const tried = []
  const bare = relative.replace(/\/lib\/index\.js$/, '')
  // Ordinary resolution first: it honours the package's `exports` map and any
  // host-specific loader (the desktop build resolves straight into `app.asar`).
  for (const base of resolveBases()) {
    try {
      const require = createRequire(base)
      const resolved = require.resolve(bare)
      return { module: await import(pathToFileURL(resolved).href), path: resolved }
    } catch (error) {
      tried.push(`${base}: ${error.message}`)
    }
  }
  // Paths inside `app.asar` are invisible to a plain `existsSync` when the plugin
  // runs outside Electron, so every candidate is imported and failures are kept
  // as diagnostics instead of being filtered out up front.
  for (const candidate of harnessModuleCandidates(relative)) {
    if (candidate.includes('.asar') || existsSync(candidate)) {
      try {
        return { module: await import(pathToFileURL(candidate).href), path: candidate }
      } catch (error) {
        tried.push(`${candidate}: ${error.message}`)
        continue
      }
    }
    tried.push(`${candidate}: not found`)
  }
  // Fall back to ordinary module resolution from a base that sits beside the
  // harness packages, which resolves relative `require`s the bundle needs.
  const error = new Error(
    'This build of DeepSeek Harness does not expose its outbound-proxy module, so the switch cannot be applied. ' +
      'Everything else in this plugin still works.',
  )
  error.tried = tried
  throw error
}

function onlyHttp(url) {
  if (typeof url !== 'string' || url === '') return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

export class DshRoute {
  constructor(store, facade) {
    this.store = store
    this.facade = facade
    this.restore = null
    this.modulePath = ''
    this.applied = ''
    this.enabledAt = 0
    this.error = ''
    this.lastProbe = null
    // The sidebar browser is a separate Chromium network stack; this owns the
    // Windows setting that reaches it, and the snapshot that puts it back.
    this.system = new SystemProxy(store.paths)
    this.browserError = ''
  }

  /** Synchronous summary for `state`, safe to call on every poll. */
  snapshot() {
    const settings = this.store.get().dsh || {}
    return {
      enabled: this.restore !== null,
      wanted: settings.enabled === true,
      proxyUrl: this.applied,
      available: this.restore !== null,
      modulePath: this.modulePath,
      enabledAt: this.enabledAt,
      error: this.error,
      lastProbe: this.lastProbe,
      probeUrl: settings.probeUrl,
      browser: {
        wanted: settings.browser !== false,
        supported: this.system.supported,
        applied: this.system.active,
        proxyUrl: this.system.active ? `http://${this.system.applied}` : '',
        snapshot: this.system.snapshotInfo(),
        error: this.browserError || this.system.error,
      },
    }
  }

  /**
   * The proxy URL to hand the harness. The built-in kernel wins when it runs,
   * because it is the plugin's own process and always has an HTTP port; an
   * attached client's HTTP or mixed port is used otherwise.
   */
  proxyUrlFromState(state) {
    if (state && state.kernel && state.kernel.running) {
      const port = Number(state.kernel.mixedPort) || 0
      if (port > 0) return `http://127.0.0.1:${port}`
    }
    if (state && state.attach && state.attach.connected) {
      const configs = state.attach.configs || {}
      const port = Number(configs.httpPort) || Number(configs.mixedPort) || 0
      if (port > 0) return `http://127.0.0.1:${port}`
    }
    return ''
  }

  async enable(event = {}) {
    if (this.restore !== null && this.applied === (event.proxyUrl ? onlyHttp(event.proxyUrl) : this.applied)) {
      // The Node route is already right, but the browser switch may have been
      // turned on after it, so it is reconciled here instead of being skipped.
      this.#applyBrowser(this.applied)
      return { ...this.snapshot(), already: true }
    }
    const state = await this.facade.state()
    const url = onlyHttp(event.proxyUrl) || this.proxyUrlFromState(state)
    if (!url) {
      throw new Error('Start the built-in kernel or attach to a running client first; there is no proxy port to route DeepSeek Harness through.')
    }
    // Only the Node route is torn down here; the Windows setting is left alone
    // and re-pointed below, so the browser never falls back to a direct route
    // in the middle of a switch.
    await this.#unroute()
    const notes = []
    try {
      const { module, path } = await importFirst(POLICY_MODULE)
      this.modulePath = path
      const env = {
        get(name) {
          if (name === 'http_proxy' || name === 'https_proxy') return { value: url }
          return undefined
        },
      }
      const restore = await module.installProxyFromEnvironment(env, (message) => {
        if (typeof message === 'string' && message !== '') notes.push(message)
      })
      this.restore = typeof restore === 'function' ? restore : null
      if (this.restore === null) throw new Error('The harness proxy module did not return a restore handle.')
    } catch (error) {
      // Fall back to installing an undici dispatcher directly. This keeps the
      // feature working when the policy module is missing but undici is present.
      try {
        const { module: undici } = await importFirst('undici/index.js')
        const previous = undici.getGlobalDispatcher()
        const agent = new undici.ProxyAgent(url)
        undici.setGlobalDispatcher(agent)
        this.modulePath = 'undici'
        this.restore = () => {
          undici.setGlobalDispatcher(previous)
        }
        notes.push(`policy module unavailable (${error.message}); installed an undici ProxyAgent instead`)
      } catch (fallbackError) {
        this.error = `${error.message} ${fallbackError.message}`.trim()
        throw error
      }
    }
    this.applied = url
    this.enabledAt = Date.now()
    this.error = ''
    const settings = this.store.get()
    this.store.update({ dsh: { ...settings.dsh, enabled: true } })
    this.#applyBrowser(url)
    return { ...this.snapshot(), notes }
  }

  /**
   * Point the Windows proxy at `url` so the sidebar browser follows, or put the
   * user's own setting back. Failure here never undoes the Node route: the
   * harness itself keeps working, and the panel reports what went wrong.
   */
  #applyBrowser(url) {
    const settings = this.store.get().dsh || {}
    this.browserError = ''
    if (!this.system.supported) {
      this.browserError = 'The sidebar browser can only be routed on Windows.'
      return
    }
    if (settings.browser === false) {
      const restored = this.system.restore()
      if (restored.error) this.browserError = restored.error
      return
    }
    const result = this.system.apply(url)
    if (!result.applied) this.browserError = result.error
  }

  /** Drop the Node route without touching the Windows proxy setting. */
  async #unroute() {
    if (this.restore === null) return
    try {
      await this.restore()
    } catch (error) {
      this.error = `restoring the previous route failed: ${error.message}`
    }
    this.restore = null
    this.applied = ''
    this.enabledAt = 0
  }

  /**
   * Stop routing. `persist` separates the two meanings of "off": the user
   * turning the switch off (remember that, so it stays off), and this plugin
   * being unloaded (do not remember it, the switch must come back on reload).
   */
  async disable(options = {}) {
    const had = this.restore !== null
    await this.#unroute()
    // Whatever the switch was set to, the user's own Windows proxy setting goes
    // back the moment the harness stops being routed.
    const restored = this.system.restore()
    this.browserError = restored.error || ''
    if (options.persist === true) {
      const settings = this.store.get()
      if (settings.dsh && settings.dsh.enabled === true) this.store.update({ dsh: { ...settings.dsh, enabled: false } })
    }
    return { ...this.snapshot(), changed: had }
  }

  /** Turn the sidebar-browser switch on or off without touching the Node route. */
  async setBrowser(on) {
    const settings = this.store.get()
    this.store.update({ dsh: { ...settings.dsh, browser: on === true } })
    if (this.restore === null) {
      // Nothing is routed yet, so there is nothing to point at.
      this.browserError = ''
      if (on !== true) this.system.restore()
      return this.snapshot()
    }
    if (on === true) this.#applyBrowser(this.applied)
    else this.system.restore()
    return this.snapshot()
  }

  /** Put the user's Windows proxy back; used by the panel's restore action. */
  restoreBrowser() {
    const result = this.system.restore()
    this.browserError = result.error || ''
    return { ...this.snapshot(), restored: result.restored === true }
  }

  /**
   * Re-point or drop the route after a backend started, stopped or disconnected.
   * Called by the facade; never throws into the caller's operation.
   */
  async reconcile() {
    if (this.restore === null) return
    let state = null
    try {
      state = await this.facade.state()
    } catch {
      return
    }
    const next = this.proxyUrlFromState(state)
    if (!next) {
      this.error = 'the proxy backend went away, so DeepSeek Harness is back on the direct route'
      await this.disable()
      return
    }
    if (next === this.applied) {
      // The port is unchanged, but another client may have taken the Windows
      // proxy setting back over; re-assert it so the browser stays routed.
      const owned = this.system.verify()
      if (this.system.active && owned.owned === false) this.#applyBrowser(next)
      return
    }
    try {
      await this.enable({ proxyUrl: next })
    } catch (error) {
      this.error = `re-pointing the route failed: ${error.message}`
    }
  }

  /** Ask the harness, now that it is routed, whether a real request gets through. */
  async probe() {
    const settings = this.store.get().dsh || {}
    const url = typeof settings.probeUrl === 'string' && settings.probeUrl !== '' ? settings.probeUrl : 'https://www.gstatic.com/generate_healthy'
    const started = Date.now()
    if (this.restore === null) {
      this.lastProbe = { ok: false, ms: 0, url, error: 'DeepSeek Harness is not routed through the proxy', at: Date.now() }
      return this.lastProbe
    }
    try {
      const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(15000), redirect: 'follow' })
      this.lastProbe = { ok: response.status < 500, status: response.status, ms: Date.now() - started, url, at: Date.now() }
    } catch (error) {
      this.lastProbe = { ok: false, ms: Date.now() - started, url, error: error.message, at: Date.now() }
    }
    return this.lastProbe
  }

  async dispose() {
    await this.disable()
  }}
