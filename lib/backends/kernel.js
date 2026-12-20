/**
 * 内置内核 —— 跑一个由本插件拥有的 sing-box 子进程。
 *
 * ## 只有 sing-box
 *
 * 这个后端只驱动 sing-box。用户的订阅几乎都是 Clash YAML、节点 URI 或
 * base64 打包，这些格式 sing-box 一个都不读，所以每一种都在本机先转成
 * sing-box 的 JSON 再交给它 —— 转换全在本地做，节点密码与 UUID 不出本机。
 *
 * 换成单内核的理由：双内核意味着每个功能（配置渲染、规则、geo 资源、
 * 下载地址、错误提示）都要写两遍，而两份实现永远在细节上漂移。既然
 * 转换层本来就得写，那就让它成为唯一的入口。
 *
 * ## 启动不联网
 *
 * GEOIP/GEOSITE 规则要靠 rule-set 文件，而 sing-box 的 `type: "remote"`
 * 会在启动阶段同步下载，失败即 FATAL。国内网络下 GitHub 会被重置，内核
 * 于是永远起不来。所以规则集由插件预下到本地（`lib/rulesets.js`），
 * 配置里只写 `type: "local"`。
 */

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { createServer } from 'node:net'
import { ClashApi } from '../clash-api.js'
import { RuleSetCache, allRuleSetTags } from '../rulesets.js'
import { describeProfile, profileToModel, renderSingbox, detectProfileKind, providerRequests, parseProviderBody } from '../convert.js'
import { extractFirst } from '../unzip.js'

/** sing-box 二进制的候选文件名。 */
const CORE_NAMES = process.platform === 'win32'
  ? ['sing-box.exe']
  : ['sing-box']

/** 机器上可能已经装了 sing-box 的位置。 */
const CORE_SEARCH_PATHS = [
  'C:\\Program Files\\sing-box',
  'D:\\app\\sing-box',
  '/usr/local/bin',
  '/usr/bin',
  '/opt/homebrew/bin',
]

/** 配置文件的扩展名：订阅与节点列表都用这几个。 */
const PROFILE_EXTENSIONS = new Set(['.yaml', '.yml', '.json', '.txt', '.conf'])

/**
 * 探测某个本机端口是否还能被绑定。
 *
 * 内核退出与被系统真正回收之间存在时间差：`child.kill()` 返回时旧进程
 * 可能还握着端口，此时拉起新内核，它会因为端口被占而静默丢掉监听器 ——
 * 进程活着、代理却完全不通。所以启动之前先确认端口能绑定。
 */
function portFree(port) {
  return new Promise((done) => {
    const server = createServer()
    server.unref()
    server.once('error', () => done(false))
    server.once('listening', () => server.close(() => done(true)))
    try {
      server.listen({ port, host: '127.0.0.1', exclusive: true })
    } catch {
      done(false)
    }
  })
}

/** 等一组端口都空出来，超时返回 false。 */
async function waitPortsFree(ports, budget) {
  const deadline = Date.now() + budget
  for (;;) {
    const states = await Promise.all(ports.map((port) => portFree(port)))
    if (states.every(Boolean)) return true
    if (Date.now() >= deadline) return false
    await delay(200)
  }
}

/** 订阅 URL 只允许用 http(s) 抓取。 */
function assertHttpUrl(value) {
  let url
  try {
    url = new URL(String(value || ''))
  } catch {
    throw new Error('That subscription address is not a valid URL.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('A subscription must use http or https.')
  }
  return url
}

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

function safeSize(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

function safeMtime(file) {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

/** 把任意来源名收成一个安全的文件名。 */
function sanitizeProfileName(value) {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 80)
  return text === '' ? `profile-${Date.now()}` : text
}

export class KernelBackend {
  constructor(store) {
    this.store = store
    this.paths = store.paths
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null
    this.startedAt = 0
    this.exited = null
    this.logStream = null
    this.logPath = join(this.paths.logs, 'kernel.log')
    this.proxy = null
    this.groups = []
    this.lastError = null
    this.traffic = { up: 0, down: 0, upTotal: 0, downTotal: 0, at: 0, prevTotal: null }
    this.starting = false
    this.disposing = false
    this.logLines = []
    this.ruleSets = new RuleSetCache(this.paths.ruleSets)
    /** 最近一次渲染配置时的转换报告，内核页要显示跳过了什么。 */
    this.lastRender = null
  }

  get running() {
    return this.child !== null && this.child.exitCode === null && this.child.killed === false
  }

  api() {
    if (this.proxy) return this.proxy
    const settings = this.store.get().kernel
    this.proxy = new ClashApi({
      transport: 'http',
      host: '127.0.0.1',
      port: settings.controllerPort,
      secret: this.store.kernelSecret(),
      timeout: 8000,
    })
    return this.proxy
  }

  /* ------------------------------------------------------------- 内核二进制 */

  coreCandidates() {
    const settings = this.store.get().kernel
    const found = []
    const push = (path, origin) => {
      if (!path) return
      try {
        const stat = statSync(path)
        if (stat.isFile()) found.push({ path, origin, size: stat.size })
      } catch {
        // 候选缺失是正常情况，不是错误。
      }
    }
    push(settings.corePath, 'configured')
    for (const name of CORE_NAMES) push(join(this.paths.core, name), 'downloaded')
    for (const directory of CORE_SEARCH_PATHS) {
      for (const name of CORE_NAMES) push(join(directory, name), 'system')
    }
    return found
  }

  core() {
    const settings = this.store.get().kernel
    if (settings.corePath && existsSync(settings.corePath)) {
      return { path: settings.corePath, origin: 'configured', size: safeSize(settings.corePath) }
    }
    const downloaded = join(this.paths.core, CORE_NAMES[0])
    if (existsSync(downloaded)) return { path: downloaded, origin: 'downloaded', size: safeSize(downloaded) }
    for (const candidate of this.coreCandidates()) {
      if (candidate.origin === 'system') return candidate
    }
    return null
  }

  /* ------------------------------------------------------------------- 状态 */

  async status() {
    const settings = this.store.get().kernel
    const core = this.core()
    const base = {
      backend: 'kernel',
      coreName: 'sing-box',
      running: this.running,
      starting: this.starting,
      core,
      coreCandidates: this.coreCandidates(),
      controllerPort: settings.controllerPort,
      mixedPort: settings.mixedPort,
      proxyMode: settings.proxyMode,
      profile: settings.profile,
      profiles: this.profiles(),
      pid: this.running && this.child ? this.child.pid : 0,
      startedAt: this.startedAt,
      exited: this.exited,
      traffic: { ...this.traffic },
      configPath: this.paths.kernelConfig,
      logPath: this.logPath,
      ruleSets: this.ruleSets.status(),
      conversion: this.lastRender,
      error: this.lastError,
      apiReachable: false,
      version: '',
      mode: settings.proxyMode,
      groups: this.groups,
      nodeCount: this.groups.reduce((total, group) => total + group.nodes.length, 0),
    }
    if (!this.running) return base
    try {
      const [version, configs, proxies] = await Promise.all([
        this.api().version().catch(() => null),
        this.api().configs().catch(() => null),
        this.api().proxies().catch(() => null),
      ])
      const traffic = await this.#sampleTraffic()
      const groups = proxies && proxies.proxies ? summarize(proxies.proxies) : this.groups
      this.groups = groups
      const mode = String((configs && configs.mode) || settings.proxyMode)
      return {
        ...base,
        apiReachable: true,
        version: version ? String(version.version || '') : '',
        mode,
        groups,
        nodeCount: groups.reduce((total, group) => total + group.nodes.length, 0),
        configs: {
          mixedPort: Number(configs && configs['mixed-port']) || settings.mixedPort,
          allowLan: Boolean(configs && configs['allow-lan']),
          tun: Boolean(configs && configs.tun && configs.tun.enable),
        },
        traffic,
        error: null,
      }
    } catch (error) {
      return { ...base, apiReachable: false, error: error.message }
    }
  }

  async #sampleTraffic() {
    const now = Date.now()
    try {
      const payload = await this.api().connections()
      const upTotal = Number(payload && payload.uploadTotal) || 0
      const downTotal = Number(payload && payload.downloadTotal) || 0
      const previous = this.traffic
      let up = 0
      let down = 0
      if (previous.prevTotal && now > previous.at) {
        const seconds = (now - previous.at) / 1000
        up = Math.max(0, Math.round((upTotal - previous.prevTotal.up) / seconds))
        down = Math.max(0, Math.round((downTotal - previous.prevTotal.down) / seconds))
      }
      this.traffic = {
        up,
        down,
        upTotal,
        downTotal,
        active: Array.isArray(payload && payload.connections) ? payload.connections.length : 0,
        at: now,
        prevTotal: { up: upTotal, down: downTotal },
      }
    } catch {
      // 取不到样本就保留上一个值。
    }
    return { ...this.traffic, prevTotal: undefined }
  }

  /* ----------------------------------------------------------------- 配置列表 */

  profiles() {
    const list = []
    try {
      for (const name of readdirSync(this.paths.profiles)) {
        if (!PROFILE_EXTENSIONS.has(extname(name).toLowerCase())) continue
        const file = join(this.paths.profiles, name)
        let summary = null
        try {
          summary = describeProfile(readFileSync(file, 'utf8'))
        } catch {
          summary = null
        }
        list.push({ name, file, size: safeSize(file), updatedAt: safeMtime(file), summary })
      }
    } catch {
      return []
    }
    return list.sort((left, right) => right.updatedAt - left.updatedAt)
  }

  resolveProfile(name) {
    if (!name) return ''
    const safe = basename(String(name))
    const file = join(this.paths.profiles, safe)
    return existsSync(file) ? file : ''
  }

  /**
   * 抓取订阅里声明的 proxy-providers。
   *
   * 有些订阅本身一个节点都不写，只在 `proxy-providers` 里给出几个 URL，
   * 节点由内核在启动时去拉。sing-box 没有这个概念，所以必须在这里先
   * 抓下来并进模型 —— 否则这类订阅转出来是空的。
   *
   * 抓回来的内容按 provider 名字缓存到磁盘，抓失败就退回上次的缓存：
   * 断网时内核仍然能用上一次的节点起来，而不是一个节点都没有。
   */
  async #resolveProviders(text) {
    const requests = providerRequests(text)
    if (requests.length === 0) return {}
    const providers = {}
    for (const request of requests) {
      const cache = join(this.paths.providers, `${sanitizeProfileName(request.name)}.txt`)
      try {
        const response = await fetch(request.url, {
          headers: request.userAgent ? { 'User-Agent': request.userAgent } : { 'User-Agent': 'clash.meta/dsh-proxy' },
          redirect: 'follow',
          signal: AbortSignal.timeout(20000),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = await response.text()
        const parsed = parseProviderBody(body)
        if (parsed.nodes.length === 0) throw new Error('里面没有可用的节点')
        providers[request.name] = parsed.nodes
        writeFileSync(cache, body, 'utf8')
      } catch (failure) {
        // 缓存是上次成功抓到的原文，重新解析比缓存解析结果更稳 ——
        // 节点格式的解析器改过之后，旧缓存也会跟着用新逻辑读。
        if (existsSync(cache)) {
          try {
            const cached = parseProviderBody(readFileSync(cache, 'utf8'))
            if (cached.nodes.length > 0) {
              providers[request.name] = cached.nodes
              continue
            }
          } catch {
            // 缓存也读不出来，就当这个 provider 不存在。
          }
        }
        this.#pushLog(`warn: provider ${request.name} 抓取失败：${failure instanceof Error ? failure.message : String(failure)}\n`)
      }
    }
    return providers
  }

  /**
   * 用选中的配置渲染出 sing-box 的 JSON。
   *
   * 任何格式（Clash YAML、节点 URI 列表、base64 打包）都先转成内核无关的
   * 中间模型，再由 `renderSingbox` 产出配置。转换报告存在 `lastRender`，
   * 内核页会显示「跳过了几个节点/几条规则」，这样不支持的协议看得见，
   * 而不是静默消失。
   */
  async buildConfig() {
    const settings = this.store.get().kernel
    const source = this.resolveProfile(settings.profile)
    const text = source === '' ? '' : readFileSync(source, 'utf8')
    if (text.trim() === '') {
      // 没有配置也要能起内核：一个只有 direct 的空配置比「拒绝启动」有用，
      // 至少控制器能回答，用户能在面板里看到「还没导入订阅」。
      this.lastRender = { kind: 'empty', nodes: 0, groups: 0, rules: 0, listeners: 0, skippedNodes: 0, skippedRules: 0, skippedListeners: 0, providers: [] }
      return renderSingbox(
        { nodes: [], groups: [], rules: [] },
        {
          mixedPort: settings.mixedPort,
          controllerPort: settings.controllerPort,
          secret: this.store.kernelSecret(),
          mode: settings.proxyMode,
          logLevel: settings.logLevel,
          ruleSetDir: this.paths.ruleSets,
          ruleSetTags: this.ruleSets.status().filter((item) => item.present).map((item) => item.tag),
        },
      ).config
    }
    const providers = await this.#resolveProviders(text)
    const model = profileToModel(text, { providers })
    const report = renderSingbox(model, {
      mixedPort: settings.mixedPort,
      controllerPort: settings.controllerPort,
      secret: this.store.kernelSecret(),
      mode: settings.proxyMode,
      logLevel: settings.logLevel,
      ruleSetDir: this.paths.ruleSets,
      ruleSetTags: this.ruleSets.status().filter((item) => item.present).map((item) => item.tag),
    })
    this.lastRender = {
      kind: model.kind,
      nodes: model.nodes.length,
      groups: model.groups.length,
      rules: model.rules.length,
      listeners: Array.isArray(model.listeners) ? model.listeners.length : 0,
      // 这两个是「数目」；被跳过的具体节点名在 rules() 里能看到。
      skippedNodes: Array.isArray(model.skipped) ? model.skipped.length : 0,
      skippedRules: report.skippedRules,
      skippedListeners: Array.isArray(report.skippedListeners) ? report.skippedListeners.length : 0,
      providers: model.providerNames,
    }
    return report.config
  }

  async writeConfig() {
    mkdirSync(dirname(this.paths.kernelConfig), { recursive: true })
    const config = await this.buildConfig()
    writeFileSync(this.paths.kernelConfig, JSON.stringify(config, null, 2), 'utf8')
    return this.paths.kernelConfig
  }

  /**
   * 让正在跑的内核加载当前配置。
   *
   * 只改文件是不够的：内核仍在服务它启动时读到的那份配置，面板会显示
   * 「使用中」而流量还走旧节点。所以渲染文件之后必须让内核真正 reload。
   */
  async #applyProfile() {
    // 即便内核没在跑，也渲染一遍：转换报告要能立刻给用户看，
    // 否则「导入了但不知道转出几个节点」只能等下次启动。
    const configPath = await this.writeConfig()
    if (!this.running) return { applied: false, error: '', rendered: true }
    try {
      await this.api().reload(configPath)
      // 内核还没把每个组都换完就先回答了，所以缓存的摘要直接丢掉。
      this.groups = []
      return { applied: true, error: '', rendered: true }
    } catch (failure) {
      return { applied: false, error: failure instanceof Error ? failure.message : String(failure), rendered: true }
    }
  }

  /* ----------------------------------------------------------------- 规则集 */

  /** 内核页用：规则集的本地状态。 */
  ruleSetStatus() {
    return this.ruleSets.status()
  }

  /** 下载缺失的规则集；已存在的不动。 */
  async downloadRuleSets(event = {}) {
    const wanted = Array.isArray(event.tags) && event.tags.length > 0 ? event.tags : allRuleSetTags()
    const results = await this.ruleSets.ensure(wanted)
    const failed = results.filter((item) => !item.ok)
    return {
      results,
      ok: failed.length === 0,
      failed: failed.length,
      status: this.ruleSets.status(),
    }
  }

  /* ------------------------------------------------------------------- 启动 */

  async start(event = {}) {
    if (this.running) return { already: true, ...(await this.status()) }
    if (this.starting) throw new Error('The kernel is already starting.')
    const core = this.core()
    if (core === null) {
      throw new Error('没有找到 sing-box 内核。请在内核页下载它，或把插件指向已有的 sing-box 可执行文件。')
    }
    const settings = this.store.get().kernel
    if (settings.controllerPort === settings.mixedPort) {
      throw new Error('The controller port and the proxy port must differ.')
    }
    this.starting = true
    this.lastError = null
    this.exited = null
    try {
      const configPath = await this.writeConfig()
      mkdirSync(this.paths.logs, { recursive: true })
      this.logStream = createWriteStream(this.logPath, { flags: 'a' })
      this.logStream.write(`\n--- start ${new Date().toISOString()} core=${core.path} ---\n`)
      if (this.lastRender) {
        this.logStream.write(
          `converted: kind=${this.lastRender.kind} nodes=${this.lastRender.nodes} groups=${this.lastRender.groups}`
          + ` rules=${this.lastRender.rules} skippedNodes=${this.lastRender.skippedNodes}`
          + ` skippedRules=${this.lastRender.skippedRules}\n`,
        )
      }
      const args = ['run', '-c', configPath, '-D', dirname(configPath)]
      // 上一个内核可能还没把端口交还给系统。抢不到就先等一会儿；
      // 实在抢不到就明确报错，而不是拉起一个只活着、没有任何监听器的内核。
      const wanted = [settings.mixedPort, settings.controllerPort]
      if (!(await waitPortsFree(wanted, 8000))) {
        const busy = []
        for (const port of wanted) {
          if (!(await portFree(port))) busy.push(port)
        }
        await this.stop().catch(() => {})
        throw new Error(
          `端口 ${busy.join('、')} 已经被别的程序占用，内核无法启动。`
          + ' 可能是上一个内核还没退出，或者本机另有一个代理客户端在用同样的端口。'
          + ' 关掉占用的程序，或者在设置里换一个端口再试。',
        )
      }
      const child = spawn(core.path, args, {
        cwd: this.paths.base,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.child = child
      this.startedAt = Date.now()
      const forward = (chunk) => {
        const text = chunk.toString('utf8')
        this.logStream?.write(text)
        this.#pushLog(text)
      }
      child.stdout?.on('data', forward)
      child.stderr?.on('data', forward)
      child.on('exit', (code, signal) => {
        this.exited = { code, signal: signal || '', at: Date.now() }
        this.child = null
        this.startedAt = 0
        this.proxy?.close()
        this.proxy = null
        this.groups = []
        this.#pushLog(`\n--- kernel exited code=${code} signal=${signal || ''} ---\n`)
        this.logStream?.end()
        this.logStream = null
        // 主动停止会先清掉这个标志；由宿主退出引起的退出则保留它，
        // 好让下一次启动能把内核带回来。
        if (!this.disposing) this.store.writeRuntime({ kernelAutoStarted: false })
      })
      child.on('error', (error) => {
        this.lastError = error.message
        this.#pushLog(`error: ${error.message}\n`)
      })
      // 等控制器真的回答，而不是报一个假成功。
      const budget = event.timeout ? Math.max(3000, Math.min(120000, Number(event.timeout) || 30000)) : 45000
      const deadline = Date.now() + budget
      let reachable = false
      while (Date.now() < deadline) {
        await delay(350)
        try {
          await this.api().call('/version', { timeout: 1200 })
          reachable = true
          break
        } catch {
          if (!this.running) break
        }
      }
      if (!reachable) {
        const tail = this.#logTail(4)
        const reason = this.exited
          ? `内核以代码 ${this.exited.code} 退出了。`
          : `内核在 ${Math.round(budget / 1000)} 秒内没有在端口 ${settings.controllerPort} 上响应。`
        throw new Error(`${reason}${tail === '' ? '' : ` 最后几行日志：${tail}`}`)
      }
      await this.setMode({ mode: settings.proxyMode }).catch(() => {})
      this.store.writeRuntime({ kernelAutoStarted: true })
      return { started: true, ...(await this.status()) }
    } catch (error) {
      this.lastError = error.message
      await this.stop().catch(() => {})
      throw error
    } finally {
      this.starting = false
    }
  }

  /** 停掉内核，并等进程确实消失。 */
  async stop() {
    const child = this.child
    this.child = null
    this.startedAt = 0
    this.groups = []
    if (this.proxy) {
      this.proxy.close()
      this.proxy = null
    }
    this.store.writeRuntime({ kernelAutoStarted: false })
    if (child === null) {
      // 启动前的端口预检失败时进程还没起来，但日志流已经开了，得一并关掉，
      // 否则每失败一次就漏一个文件句柄。
      this.logStream?.end()
      this.logStream = null
      return { running: false }
    }
    await new Promise((done) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        done()
      }
      child.once('exit', finish)
      try {
        child.kill()
      } catch {
        finish()
      }
      // 温和的 kill 不管用就强杀，但强杀之后也必须等进程真的消失：
      // 提前返回会让紧接着的启动撞上一个还占着端口的僵尸。
      setTimeout(() => {
        if (settled) return
        try {
          child.kill('SIGKILL')
        } catch {
          finish()
          return
        }
        const hardDeadline = Date.now() + 3000
        const poll = setInterval(() => {
          if (child.exitCode !== null || Date.now() > hardDeadline) {
            clearInterval(poll)
            finish()
          }
        }, 100)
      }, 4000)
    })
    // 进程退出了不代表端口已经交还，再等它们真正空出来。
    await waitPortsFree(
      [this.store.get().kernel.mixedPort, this.store.get().kernel.controllerPort],
      5000,
    ).catch(() => false)
    return { running: this.running }
  }

  async restart() {
    await this.stop()
    await delay(400)
    return this.start()
  }

  /* ------------------------------------------------------------------ 配置管理 */

  /**
   * 导入用户选中的配置文件，或粘贴它的文本。
   *
   * 这里不再要求「必须是 Clash」：节点 URI 列表和 base64 打包也能用，
   * 反正最终都要转成 sing-box。只有一种情况拒绝 —— 文本解析不出任何
   * 节点、组、规则，那它就不是配置文件。
   */
  async importProfile(event = {}) {
    const text = typeof event.content === 'string' ? event.content : ''
    const sourceName = String(event.name || '').trim()
    if (text.trim() === '') throw new Error('The configuration is empty.')
    const kind = detectProfileKind(text)
    if (kind === 'unknown') {
      throw new Error('这份内容里既没有 Clash 的 proxies/代理组，也解析不出任何节点 URI，所以它不是一个配置。')
    }
    const name = sanitizeProfileName(sourceName || `profile-${Date.now()}`)
    const extension = kind === 'clash' ? '.yaml' : '.txt'
    const stem = name.replace(/\.(yaml|yml|json|txt|conf)$/i, '')
    const file = join(this.paths.profiles, `${stem}${extension}`)
    writeFileSync(file, text, 'utf8')
    this.store.update({ kernel: { ...this.store.get().kernel, profile: basename(file) } })
    // 导入文件同时也是选中它，所以正在跑的内核当场切过去。
    const { applied, error } = await this.#applyProfile()
    return { file, name: basename(file), kind, applied, error, profiles: this.profiles() }
  }

  deleteProfile(event = {}) {
    const name = basename(String(event.name || ''))
    if (name === '') throw new Error('A profile name is required.')
    const file = join(this.paths.profiles, name)
    if (existsSync(file)) rmSync(file, { force: true })
    const current = this.store.get().kernel.profile
    if (current === name) this.store.update({ kernel: { ...this.store.get().kernel, profile: '' } })
    return { profiles: this.profiles() }
  }

  async selectProfile(event = {}) {
    const name = basename(String(event.name || ''))
    const file = this.resolveProfile(name)
    if (file === '') throw new Error('That configuration file no longer exists.')
    this.store.update({ kernel: { ...this.store.get().kernel, profile: name } })
    const { applied, error } = await this.#applyProfile()
    return { profile: name, applied, error, profiles: this.profiles() }
  }

  /**
   * 抓取一个订阅并存成本插件自己的配置。
   *
   * 订阅可能是 Clash YAML、节点 URI 列表或 base64 打包，全部接受 ——
   * 转换在本机做，所以不需要向订阅服务要「sing-box 格式」，也就不必把
   * 转换交给云端。
   */
  async importSubscription(event = {}) {
    const url = assertHttpUrl(event.url)
    const activate = event.activate !== false
    const name = sanitizeProfileName(String(event.name || `sub-${url.hostname}-${Date.now()}`))
    const response = await fetch(url, {
      headers: { 'User-Agent': 'clash.meta/dsh-proxy' },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) throw new Error(`The subscription server answered HTTP ${response.status}.`)
    const text = await response.text()
    if (text.trim() === '') throw new Error('The subscription returned an empty document.')
    const kind = detectProfileKind(text)
    if (kind === 'unknown') {
      throw new Error('这份订阅里既没有 Clash 的 proxies，也解析不出任何节点 URI。请在浏览器里打开这个链接看看它到底返回了什么。')
    }
    const extension = kind === 'clash' ? '.yaml' : '.txt'
    const stem = name.replace(/\.(yaml|yml|json|txt|conf)$/i, '')
    const file = join(this.paths.profiles, `${stem}${extension}`)
    writeFileSync(file, text, 'utf8')
    if (event.save !== false) {
      this.store.upsertSubscription({
        id: String(event.id || ''),
        name: String(event.name || stem),
        url: url.toString(),
        updatedAt: Date.now(),
        interval: Number(event.interval) || 3600,
        enabled: true,
      })
    }
    if (!activate) {
      // 就地刷新：文件更新了，选中的配置不动，所以后台刷新永远偷不走
      // 用户的选择。
      return { file, name: basename(file), kind, applied: false, error: '', profiles: this.profiles(), subscriptions: this.store.subscriptions() }
    }
    this.store.update({ kernel: { ...this.store.get().kernel, profile: basename(file) } })
    const { applied, error } = await this.#applyProfile()
    return { file, name: basename(file), kind, applied, error, profiles: this.profiles(), subscriptions: this.store.subscriptions() }
  }

  /** 重新抓取全部已存订阅；其中一个失败不影响其余。 */
  async updateSubscriptions() {
    const list = this.store.subscriptions().slice()
    const results = []
    for (const entry of list) {
      try {
        // 刷新只更新文件。用户选中的配置保持选中。
        await this.importSubscription({ url: entry.url, name: entry.name, id: entry.id, activate: false })
        results.push({ id: entry.id, name: entry.name, ok: true, error: '' })
      } catch (error) {
        results.push({ id: entry.id, name: entry.name, ok: false, error: error.message })
      }
    }
    return { results, subscriptions: this.store.subscriptions(), profiles: this.profiles() }
  }

  /* --------------------------------------------------------------- 运行时操作 */

  async setMode(event = {}) {
    const mode = String(event.mode || '').toLowerCase()
    if (!['rule', 'global', 'direct'].includes(mode)) throw new Error('Unknown mode.')
    const capital = { rule: 'Rule', global: 'Global', direct: 'Direct' }[mode]
    if (this.running) await this.api().setMode(capital)
    this.store.update({ kernel: { ...this.store.get().kernel, proxyMode: mode } })
    return { mode }
  }

  async select(event = {}) {
    const group = String(event.group || '')
    const name = String(event.name || '')
    if (group === '' || name === '') throw new Error('Both a group and a node are required.')
    if (!this.running) throw new Error('The kernel is not running.')
    await this.api().select(group, name)
    this.groups = []
    return { group, name }
  }

  async delayTest(event = {}) {
    if (!this.running) throw new Error('The kernel is not running.')
    const url = typeof event.url === 'string' && event.url !== '' ? event.url : this.store.get().delayTestUrl
    const timeout = Math.min(10000, Math.max(1000, Number(event.timeout) || 5000))
    if (typeof event.name === 'string' && event.name !== '') {
      try {
        const result = await this.api().delay(event.name, { url, timeout })
        return { name: event.name, delay: Number(result && result.delay) || 0, ok: true }
      } catch (error) {
        return { name: event.name, delay: 0, ok: false, error: error.message }
      }
    }
    const group = String(event.group || '')
    if (group === '') throw new Error('A group or a node name is required.')
    try {
      const delays = await this.api().groupDelay(group, { url, timeout })
      return { group, delays: delays && typeof delays === 'object' ? delays : {}, ok: true }
    } catch (error) {
      return { group, delays: {}, ok: false, error: error.message }
    }
  }

  async proxies(event = {}) {
    if (!this.running) return { groups: [], traffic: null, at: Date.now() }
    const payload = await this.api().proxies()
    const only = typeof event.group === 'string' ? event.group : ''
    const groups = summarize(payload && payload.proxies, only)
    if (only === '') this.groups = groups
    const traffic = await this.#sampleTraffic()
    return { groups, traffic, at: Date.now() }
  }

  async connections(event = {}) {
    if (!this.running) return { total: 0, connections: [] }
    const payload = await this.api().connections()
    const list = Array.isArray(payload && payload.connections) ? payload.connections : []
    const limit = Math.min(200, Math.max(1, Number(event.limit) || 60))
    return {
      total: list.length,
      connections: list.slice(0, limit).map((entry) => ({
        id: entry.id,
        host: entry.metadata ? entry.metadata.host || entry.metadata.destinationIP || '' : '',
        network: entry.metadata ? entry.metadata.network || '' : '',
        type: entry.metadata ? entry.metadata.type || '' : '',
        process: entry.metadata ? entry.metadata.process || entry.metadata.processPath || '' : '',
        rule: entry.rule || '',
        rulePayload: entry.rulePayload || '',
        chains: Array.isArray(entry.chains) ? entry.chains : [],
        upload: Number(entry.upload) || 0,
        download: Number(entry.download) || 0,
        start: entry.start || '',
      })),
    }
  }

  async providers() {
    if (!this.running) return { providers: [] }
    try {
      const payload = await this.api().providers()
      const providers = payload && payload.providers ? payload.providers : {}
      return {
        providers: Object.values(providers).map((provider) => ({
          name: String(provider.name || ''),
          type: String(provider.vehicleType || provider.type || ''),
          count: Array.isArray(provider.proxies) ? provider.proxies.length : 0,
          updatedAt: String(provider.updatedAt || ''),
          subscription: provider.subscriptionInfo ? Number(provider.subscriptionInfo.total) || 0 : 0,
        })),
      }
    } catch {
      return { providers: [] }
    }
  }

  async rules(event = {}) {
    if (!this.running) return { total: 0, offset: 0, rules: [] }
    const payload = await this.api().rules()
    const list = Array.isArray(payload && payload.rules) ? payload.rules : []
    const offset = Math.max(0, Number(event.offset) || 0)
    const limit = Math.min(500, Math.max(1, Number(event.limit) || 100))
    const filter = typeof event.filter === 'string' ? event.filter.toLowerCase() : ''
    const filtered = filter === ''
      ? list
      : list.filter((rule) => `${rule.payload || ''} ${rule.proxy || ''} ${rule.type || ''}`.toLowerCase().includes(filter))
    return {
      total: filtered.length,
      offset,
      rules: filtered.slice(offset, offset + limit).map((rule, position) => ({
        index: Number.isInteger(rule.index) ? rule.index : offset + position,
        type: String(rule.type || ''),
        payload: String(rule.payload || ''),
        proxy: String(rule.proxy || ''),
        hits: rule.extra ? Number(rule.extra.hitCount) || 0 : 0,
      })),
    }
  }

  /* --------------------------------------------------------------------- 日志 */

  logs(event = {}) {
    const limit = Math.min(800, Math.max(20, Number(event.limit) || 200))
    if (this.logLines.length > 0) return { path: this.logPath, lines: this.logLines.slice(-limit), source: 'memory' }
    const lines = this.#readLogTail(limit)
    if (lines === null) return { path: this.logPath, lines: [], source: 'none' }
    return { path: this.logPath, lines, source: 'file' }
  }

  clearLogs() {
    this.logLines = []
    try {
      writeFileSync(this.logPath, '')
    } catch {
      // 日志文件不在就没什么可清的。
    }
    return { cleared: true, lines: [] }
  }

  #readLogTail(limit) {
    try {
      const size = statSync(this.logPath).size
      if (size === 0) return []
      const span = Math.min(size, Math.max(65536, limit * 1024))
      const fd = openSync(this.logPath, 'r')
      try {
        const buffer = Buffer.alloc(span)
        readSync(fd, buffer, 0, span, size - span)
        let text = buffer.toString('utf8')
        if (span < size) {
          const firstLine = text.indexOf('\n')
          if (firstLine >= 0) text = text.slice(firstLine + 1)
        }
        return text.split(/\r?\n/).map(stripAnsi).filter((line) => line.trim() !== '').slice(-limit)
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
  }

  #pushLog(text) {
    for (const line of stripAnsi(text).split(/\r?\n/)) {
      if (line.trim() === '') continue
      this.logLines.push(line)
    }
    if (this.logLines.length > 800) this.logLines = this.logLines.slice(-400)
  }

  #logTail(count) {
    return this.logLines.slice(-count).join(' | ')
  }

  /* ------------------------------------------------------------------- 下载内核 */

  /**
   * 下载 sing-box 到插件自己的 core 目录。
   *
   * 固定用官方 GitHub release。地址写死是故意的：内核二进制必须是
   * 可验证来源，从配置里读一个 URL 会把它变成任意文件写入。
   *
   * 下载完顺手解压。zip 里的二进制在 `<name>/` 子目录下，用户不该为了
   * 让插件跑起来自己去手动解一次 —— 那一步没人会想到要做。
   */
  async downloadCore(event = {}) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const version = String(event.version || '1.14.10').replace(/^v/, '')
    const asset = `sing-box-${version}-${platform}-${arch}.zip`
    const url = `https://github.com/SagerNet/sing-box/releases/download/v${version}/${asset}`
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180000) })
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}。`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const archive = join(this.paths.core, asset)
    writeFileSync(archive, bytes)

    const binaryName = platform === 'windows' ? 'sing-box.exe' : 'sing-box'
    let extracted = null
    let extractError = ''
    try {
      const found = extractFirst(bytes, (name) => name.toLowerCase().endsWith(binaryName.toLowerCase()))
      if (found) {
        const target = join(this.paths.core, binaryName)
        writeFileSync(target, found.data, { mode: 0o755 })
        extracted = target
      } else {
        extractError = `下载的包里没有 ${binaryName}。`
      }
    } catch (failure) {
      extractError = failure instanceof Error ? failure.message : String(failure)
    }

    // 解压成功就顺手把内核指过去，省得用户再点一次「选择内核」。
    if (extracted) {
      try {
        this.store.update({ corePath: extracted })
      } catch {
        // store 是只读或旧版本时忽略；路径仍然通过返回值给出去。
      }
    }
    return { url, archive, bytes: bytes.length, extracted, extractError, needsExtract: extracted === null }
  }

  /* ------------------------------------------------------------------- 生命周期 */

  async recover() {
    const runtime = this.store.runtime()
    if (!runtime.kernelAutoStarted) return { recovered: false }
    try {
      await this.start()
      return { recovered: true }
    } catch (error) {
      return { recovered: false, error: error.message }
    }
  }

  dispose() {
    this.disposing = true
    this.logStream?.end()
    this.logStream = null
    this.proxy?.close()
    this.proxy = null
    if (this.child) {
      try {
        this.child.kill()
      } catch {
        // 进程可能已经走了。
      }
      this.child = null
    }
  }
}

/**
 * clash_api 的 /proxies 摘要 → 面板用的组结构。
 *
 * sing-box 的组类型是 `Selector`/`URLTest`，与 mihomo 的 `Selector`/`URLTest`
 * 同名（大小写也一样），所以这个匹配器对两者都成立。
 *
 * `only` 非空时只返回那一个组：节点列表页一次只画一组，把 59 个组的
 * 全量摘要发过去纯属浪费。
 */
function summarize(proxies, only = '') {
  const groups = []
  for (const [name, entry] of Object.entries(proxies || {})) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.all)) continue
    const type = String(entry.type || '')
    if (!/selector|urltest|fallback|loadbalance|relay/i.test(type) && name !== 'GLOBAL') continue
    if (only !== '' && name !== only) continue
    const nodes = entry.all.map((nodeName) => {
      const node = proxies[nodeName] || {}
      const history = Array.isArray(node.history) && node.history.length > 0 ? node.history[0] : null
      const nodeType = String(node.type || '')
      return {
        name: nodeName,
        type: nodeType,
        delay: history ? Number(history.delay) || 0 : 0,
        checkedAt: history ? history.time || '' : '',
        udp: Boolean(node.udp),
        alive: node.alive !== false,
        region: regionOf(nodeName),
        group: /selector|urltest|fallback|loadbalance|relay/i.test(nodeType),
      }
    })
    const history = Array.isArray(entry.history) && entry.history.length > 0 ? entry.history[0] : null
    groups.push({
      name,
      type,
      now: String(entry.now || ''),
      delay: history ? Number(history.delay) || 0 : 0,
      nodes,
      // 只有 Selector 能被手动点选；Fallback（含 GLOBAL）和 URLTest 由内核自己决定，
      // 调 select 会被 sing-box 回 404/400，所以面板里一律置灰。
      selectable: /selector/i.test(type),
    })
  }
  return groups.sort((left, right) => (left.name === 'GLOBAL' ? -1 : right.name === 'GLOBAL' ? 1 : 0))
}

/** sing-box 日志带 ANSI 颜色，面板里显示成乱码，这里统一剥掉。 */
function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001b\[[0-9;]*m/g, '')
}

/** 从节点名的旗帜或前缀猜出来的简短地区标签。 */
const REGIONS = [
  [/🇭🇰|hk|hong ?kong/i, 'HK'],
  [/🇹🇼|tw|taiwan|台湾/i, 'TW'],
  [/🇯🇵|jp|japan|日本/i, 'JP'],
  [/🇸🇬|sg|singapore|新加坡|狮城/i, 'SG'],
  [/🇺🇸|us|united ?states|美国/i, 'US'],
  [/🇬🇧|uk|gb|britain|英国/i, 'UK'],
  [/🇰🇷|kr|korea|韩国/i, 'KR'],
  [/🇩🇪|de|german|德国/i, 'DE'],
  [/🇫🇷|fr|france|法国/i, 'FR'],
  [/🇳🇱|nl|netherland|荷兰/i, 'NL'],
  [/🇷🇺|ru|russia|俄罗斯/i, 'RU'],
  [/🇨🇦|ca|canada|加拿大/i, 'CA'],
  [/🇦🇺|au|australia|澳大利亚/i, 'AU'],
  [/🇮🇳|in|india|印度/i, 'IN'],
  [/🇹🇷|tr|turkey|土耳其/i, 'TR'],
  [/🇧🇷|br|brazil|巴西/i, 'BR'],
  [/🇦🇷|ar|argentina|阿根廷/i, 'AR'],
  [/🇨🇳|cn|china|中国/i, 'CN'],
]

function regionOf(name) {
  const text = String(name || '')
  for (const [pattern, label] of REGIONS) if (pattern.test(text)) return label
  return ''
}
