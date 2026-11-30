/**
 * 把 DeepSeek Harness 自己的出站流量送进本插件管理的代理。
 *
 * 这就是插件的要点：在直连被封锁的网络上，让 harness 的模型调用、web 抓取
 * 和 HTTP MCP 连接继续工作。
 *
 * harness 把所有出站请求都走一个全局 undici dispatcher，它由
 * `@deepseek-ai/dsh-http-proxy` 在启动时安装。运行期重新装一次这套策略就能
 * 换掉 dispatcher 而不用重启，返回的 disposer 在用户关掉开关时把原来那个
 * 放回去。
 *
 * 只支持 HTTP 代理：harness 会跳过 SOCKS URL 退回直连，所以本模块宁可拒绝
 * 开启，也不默默什么都不做。内核的混合端口说的是 HTTP，所以它合格。
 *
 * 侧边栏浏览器是另一套网络栈，改走 Windows 系统代理，用户原来的设置会被
 * 快照并还原；见 `system-proxy.js`。
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { SystemProxy } from './system-proxy.js'

const POLICY_MODULE = join('@deepseek-ai', 'dsh-http-proxy', 'lib', 'index.js')

/**
 * harness 自身模块的候选位置。插件是从 harness 进程里加载的，所以 harness
 * 的 bundle 要么在可执行文件旁边（打包好的桌面版），要么在宿主导出的安装目录里。
 */
export function harnessModuleCandidates(relative) {
  const roots = []
  const execDir = dirname(process.execPath)
  roots.push(join(execDir, 'resources', 'app.asar', 'dsh', 'node_modules'))
  roots.push(join(execDir, 'resources', 'app.asar', 'node_modules'))
  roots.push(join(execDir, 'resources', 'app', 'dsh', 'node_modules'))
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir && installDir.trim() !== '') {
    // `DSH_INSTALL_DIR` 直接指向 `@deepseek-ai/dsh` 包本身，所以它的
    // 同级兄弟要往上走一层 `@scope` 和一层 `node_modules`。
    roots.push(join(installDir, 'node_modules'))
    roots.push(join(installDir, '..', '..'))
    roots.push(join(installDir, '..', '..', '..'))
  }
  roots.push(join(execDir, 'node_modules'))
  return roots.map((root) => join(root, relative))
}

/** 退回普通模块解析时使用的基准目录。 */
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
  // 先走普通解析：它会遵守包的 `exports` 映射和宿主的
  // 专用加载器（桌面版会直接解析进 `app.asar`）。
  for (const base of resolveBases()) {
    try {
      const require = createRequire(base)
      const resolved = require.resolve(bare)
      return { module: await import(pathToFileURL(resolved).href), path: resolved }
    } catch (error) {
      tried.push(`${base}: ${error.message}`)
    }
  }
  // 插件在 Electron 之外运行时，`app.asar` 里面的路径对
  // 普通 `existsSync` 是不可见的，所以每个候选都直接 import，
  // 失败则作为诊断信息保留下来，而不是提前过滤掉。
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
  // 退回从与 harness 各包并列的基准目录做普通模块解析，
  // 这样 bundle 需要的相对 `require` 也能解析。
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
    // 裸地址不保留结尾斜杠：界面直接显示它，而 URL 归一化会补一个，
    // 两边写法不一致会让「端口变没变」的比较失效。
    if (/^\/+$/.test(parsed.pathname) && parsed.search === '' && parsed.hash === '') {
      return `${parsed.protocol}//${parsed.host}`
    }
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
    // 侧边栏浏览器是另一套 Chromium 网络栈；这里掌管能触达它的
    // 那个 Windows 设置，以及把它还原回去的快照。
    this.system = new SystemProxy(store.paths)
    this.browserError = ''
  }

  /** 给 `state` 用的同步摘要，每次轮询都可以安全调用。 */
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
 * 交给 harness 的代理 URL。内置内核在跑就用它，
 * 因为那是插件自己的进程，永远有 HTTP 端口；否则用
 * 接入客户端的 HTTP 或混合端口。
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
      // Node 路由已经对了，但浏览器开关可能是
      // 之后才打开的，所以在这里调和，而不是跳过。
      this.#applyBrowser(this.applied)
      return { ...this.snapshot(), already: true }
    }
    const state = await this.facade.state()
    const url = onlyHttp(event.proxyUrl) || this.proxyUrlFromState(state)
    if (!url) {
      throw new Error('Start the built-in kernel or attach to a running client first; there is no proxy port to route DeepSeek Harness through.')
    }
    // 这里只拆掉 Node 路由；Windows 设置不动，
    // 紧接着在下面重新指向，这样浏览器不会在切换
    // 中途掉回直连。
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
      // 退回直接装一个 undici dispatcher。这样在策略模块
      // 缺失但 undici 存在时，这个功能依然能用。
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
 * 把 Windows 代理指向 `url` 好让侧边栏浏览器跟上，或者把
 * 用户自己的设置放回去。这里失败绝不会撤销 Node 路由：
 * harness 本身继续工作，面板会报告哪里出了问题。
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

  /** 拆掉 Node 路由，不动 Windows 代理设置。 */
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
 * 停止接管。`persist` 区分了「关掉」的两种含义：用户
 * 把开关关掉（要记住，它就保持关着），和本插件
 * 被卸载（不要记住，重载后开关必须自己回来）。
 */
  async disable(options = {}) {
    const had = this.restore !== null
    await this.#unroute()
    // 不管开关当初设成什么，harness 一旦不再被接管，
    // 用户自己的 Windows 代理设置就立刻回去。
    const restored = this.system.restore()
    this.browserError = restored.error || ''
    if (options.persist === true) {
      const settings = this.store.get()
      if (settings.dsh && settings.dsh.enabled === true) this.store.update({ dsh: { ...settings.dsh, enabled: false } })
    }
    return { ...this.snapshot(), changed: had }
  }

  /** 开或关侧边栏浏览器这个开关，不动 Node 路由。 */
  async setBrowser(on) {
    const settings = this.store.get()
    this.store.update({ dsh: { ...settings.dsh, browser: on === true } })
    if (this.restore === null) {
      // 还没接管任何东西，所以没有可以指向的目标。
      this.browserError = ''
      if (on !== true) this.system.restore()
      return this.snapshot()
    }
    if (on === true) this.#applyBrowser(this.applied)
    else this.system.restore()
    return this.snapshot()
  }

  /** 把用户自己的 Windows 代理放回去；面板的还原动作会调它。 */
  restoreBrowser() {
    const result = this.system.restore()
    this.browserError = result.error || ''
    return { ...this.snapshot(), restored: result.restored === true }
  }

  /**
 * 后端启动、停止或断开之后，重新指向或拆掉路由。
 * 由门面调用；绝不把异常抛回调用方的操作里。
 */
  async reconcile() {
    let state = null
    try {
      state = await this.facade.state()
    } catch {
      return
    }
    // 两边都要过一遍 onlyHttp 才能比得准：URL 归一化会给裸地址补上结尾斜杠，
    // 不归一化的话每次调和都会误判成「端口变了」。
    const next = onlyHttp(this.proxyUrlFromState(state))
    if (!next) {
      // 后端没了。只有本来就在接管的时候才需要报这句错并拆掉，
      // 否则「从未接管过」会被误标成一次故障。
      if (this.restore === null) return
      this.error = 'the proxy backend went away, so DeepSeek Harness is back on the direct route'
      await this.disable()
      return
    }
    if (next === this.applied) {
      // 端口没变，但别的客户端可能已经把 Windows
      // 代理设置抢回去了；重新抢占一次，浏览器才能保持被接管。
      const owned = this.system.verify()
      if (this.system.active && owned.owned === false) this.#applyBrowser(next)
      return
    }
    // 用户把开关关掉了，就保持关着：后端重新起来不等于要重新接管。
    const settings = this.store.get().dsh || {}
    if (settings.enabled !== true) return
    try {
      await this.enable({ proxyUrl: next })
    } catch (error) {
      this.error = `re-pointing the route failed: ${error.message}`
    }
  }

  /** 已经接管之后，问一下 harness 真实请求能不能通。 */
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
