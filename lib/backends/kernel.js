/**
 * 模式 2 —— 跑一个由本插件拥有的独立 Mihomo 内核。
 *
 * 内核是一个子进程，有自己的 home、配置、控制器端口和日志。它绝不和用户
 * 自己的 Clash 客户端共用端口或文件，所以两者可以同时跑。这里每个路径都在
 * 插件数据目录下，停止内核就是停掉这个进程。
 */

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { createServer } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { ClashApi } from '../clash-api.js'
import { applyOverrides, describeConfig } from '../clash-config.js'

const CORE_NAMES = ['mihomo.exe', 'mihomo', 'clash-meta.exe', 'clash.exe', 'verge-mihomo.exe', 'mihomo-alpha.exe']
const CORE_SEARCH_PATHS = [
  'D:\\app\\Clash Verge',
  'C:\\Program Files\\Mihomo',
  'C:\\Program Files\\Clash',
  '/usr/local/bin',
  '/usr/bin',
  '/opt/homebrew/bin',
]

/**
 * 内核启动完成之前需要的 Geo 数据库。
 *
 * 没有它们，mihomo 首次运行会去下载 MMDB，既慢，在还没有代理可用时还会
 * 直接失败 —— 控制器于是永远不回答，启动看起来像卡住了。复用机器上已有的
 * 副本能让首次启动确定且离线。
 */
const GEO_ASSETS = [
  'Country.mmdb',
  'country.mmdb',
  'geoip.metadb',
  'geoip.dat',
  'geosite.dat',
  'ASN.mmdb',
  'asn.mmdb',
]

/** 这台机器上可能已经存在 GeoIP/GeoSite 数据库的位置。 */
const GEO_SEARCH_PATHS = [
  join(homedir(), 'AppData', 'Roaming', 'io.github.clash-verge-rev.clash-verge-rev'),
  join(homedir(), 'AppData', 'Roaming', 'io.github.clash-verge-rev.clash-verge-rev-alpha'),
  join(homedir(), 'AppData', 'Local', 'mihomo-party'),
  join(homedir(), 'AppData', 'Roaming', 'mihomo-party'),
  join(homedir(), 'AppData', 'Roaming', 'Clash for Windows'),
  ...CORE_SEARCH_PATHS,
  '/usr/share/mihomo',
  '/etc/mihomo',
  join(homedir(), '.config', 'mihomo'),
  join(homedir(), 'Library', 'Application Support', 'io.github.clash-verge-rev.clash-verge-rev'),
]

/**
 * 探测某个本机端口是否还能被绑定。
 *
 * 内核退出与被系统真正回收之间存在时间差：`child.kill()` 返回时旧进程
 * 可能还握着 7890/9090，此时拉起新内核，它会因为端口被占而**静默**丢掉
 * Mixed 与 controller 两个监听器 —— 进程活着、日志里只有两行 error，
 * 代理却完全不通。所以在启动之前先确认端口能绑定，抢不到就等，
 * 而不是起一个假的"运行中"。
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

  /** 候选内核二进制：配置的那个、下载的那个，然后几个安装位置。 */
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
    const downloaded = join(this.paths.core, process.platform === 'win32' ? 'mihomo.exe' : 'mihomo')
    if (existsSync(downloaded)) return { path: downloaded, origin: 'downloaded', size: safeSize(downloaded) }
    // 退回第一个可用的系统安装（自动探测）。这样当某个 Clash 系客户端
    // 已经自带独立 mihomo 二进制时，内置模式可以立刻跑起来。
    // 我们从不改动那个二进制，只是用它执行我们自己的
    // 配置、端口和数据目录，所以它保持独立。
    for (const candidate of this.coreCandidates()) {
      if (candidate.origin === 'system') return candidate
    }
    return null
  }

  /** 内核的数据目录当前有哪些 geo 数据库。 */
  geoState() {
    const home = dirname(this.paths.kernelYaml)
    const present = []
    for (const name of GEO_ASSETS) {
      if (existsSync(join(home, name))) present.push(name)
    }
    return {
      present,
      ready: present.includes('Country.mmdb') || present.includes('country.mmdb') || present.includes('geoip.metadb'),
    }
  }

  /** 内核页在启动之前渲染的全部内容。 */
  async status() {
    const settings = this.store.get().kernel
    const core = this.core()
    const base = {
      backend: 'kernel',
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
      configPath: this.paths.kernelYaml,
      logPath: this.logPath,
      geo: this.geoState(),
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
          socksPort: Number(configs && configs['socks-port']) || 0,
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

  profiles() {
    const list = []
    try {
      for (const name of readdirSync(this.paths.profiles)) {
        if (extname(name) !== '.yaml' && extname(name) !== '.yml') continue
        const file = join(this.paths.profiles, name)
        let summary = null
        try {
          summary = describeConfig(readFileSync(file, 'utf8'))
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

  /**
 * 用选中的配置渲染出内核自己的配置。
 *
 * 配置的文本原样保留，只替换那几个会和本插件端口与控制器冲突的顶层键，
 * 所以 proxies、groups、rules、providers，以及订阅定义的其它一切，
 * 都按原样保留。
 */
  buildConfig() {
    const settings = this.store.get().kernel
    const source = this.resolveProfile(settings.profile)
    const text = source === '' ? '' : readFileSync(source, 'utf8')
    const overrides = {
      'mixed-port': settings.mixedPort,
      // 配置里通常还带着 provider 给的 "port:" 和 "socks-port:"。
      // 留在原地会让同样的端口被第二次绑定，内核于是报
      // "Only one usage of each socket address" 起不来。把它们丢掉，
      // 这个混合端口就成了内核唯一打开的监听。
      port: undefined,
      'socks-port': undefined,
      'redir-port': undefined,
      'tproxy-port': undefined,
      // 内核只为 DeepSeek Harness 存在，所以它绝不打开局域网
      // 监听：混合端口和控制器都留在回环上。
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      mode: settings.proxyMode,
      'log-level': settings.logLevel,
      'external-controller': `127.0.0.1:${settings.controllerPort}`,
      // 内核自己的控制器密钥，只生成一次，不给 UI 看。
      secret: this.store.kernelSecret(),
      'external-controller-pipe': undefined,
      'external-controller-tls': undefined,
      'unified-delay': true,
      'tcp-concurrent': true,
      profile: { 'store-selected': true, 'store-fake-ip': true },
    }
    return applyOverrides(text, overrides)
  }

  resolveProfile(name) {
    if (!name) return ''
    const safe = basename(String(name))
    const file = join(this.paths.profiles, safe)
    return existsSync(file) ? file : ''
  }

  writeConfig() {
    mkdirSync(dirname(this.paths.kernelYaml), { recursive: true })
    writeFileSync(this.paths.kernelYaml, this.buildConfig(), 'utf8')
    return this.paths.kernelYaml
  }

  /**
 * 把内核需要的 geo 数据库复制进它自己的数据目录。
 *
 * 只复制不存在的文件，所以内核自己已经抓过的数据库绝不会被覆盖。
 * 返回复用了哪些、缺了哪些，内核页会把它们显示出来，这样首次启动慢
 * 的原因看得见，而不是埋在日志里。
 */
  syncGeoAssets() {
    const home = dirname(this.paths.kernelYaml)
    const reused = []
    const missing = []
    const sources = [home, ...GEO_SEARCH_PATHS]
    for (const name of GEO_ASSETS) {
      const target = join(home, name)
      if (existsSync(target)) {
        reused.push({ name, source: 'kernel' })
        continue
      }
      const source = sources.map((directory) => join(directory, name)).find((candidate) => existsSync(candidate))
      if (!source) continue
      try {
        copyFileSync(source, target)
        reused.push({ name, source })
      } catch {
        // 复制失败不致命：内核自己还能下载。
      }
    }
    for (const name of ['Country.mmdb', 'geoip.metadb', 'geoip.dat', 'geosite.dat']) {
      if (!existsSync(join(home, name))) missing.push(name)
    }
    return { reused, missing }
  }

  /** 启动一次内核。启动中或已在运行时再次调用会被拒绝，而不是排队。 */
  async start(event = {}) {
    if (this.running) return { already: true, ...(await this.status()) }
    if (this.starting) throw new Error('The kernel is already starting.')
    const core = this.core()
    if (core === null) {
      throw new Error('No Mihomo kernel is available. Download it from the kernel tab, or point the plugin at an existing mihomo.exe.')
    }
    const settings = this.store.get().kernel
    if (settings.controllerPort === settings.mixedPort) {
      throw new Error('The controller port and the proxy port must differ.')
    }
    this.starting = true
    this.lastError = null
    this.exited = null
    try {
      const configPath = this.writeConfig()
      const geo = this.syncGeoAssets()
      mkdirSync(this.paths.logs, { recursive: true })
      this.logStream = createWriteStream(this.logPath, { flags: 'a' })
      this.logStream.write(`\n--- start ${new Date().toISOString()} core=${core.path} ---\n`)
      if (geo.reused.length > 0) {
        this.logStream.write(`geo assets reused: ${geo.reused.map((item) => item.name).join(', ')}\n`)
      }
      if (geo.missing.length > 0) {
        this.logStream.write(`geo assets missing, the kernel may fetch them: ${geo.missing.join(', ')}\n`)
      }
      const args = ['-d', this.paths.kernelYaml.replace(/[\\/][^\\/]+$/, ''), '-f', configPath]
      if (event.test) args.push('-t')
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
          + ' 可能是上一个内核还没退出，或者本机另有一个 Clash 客户端在用同样的端口。'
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
      // 首次启动要建 GeoIP 数据库，慢是正常的，
      // 所以期限给得宽，失败时把最后几行日志报出来。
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
          ? `The kernel exited with code ${this.exited.code}.`
          : `The kernel did not answer on port ${settings.controllerPort} within ${Math.round(budget / 1000)} s.`
        const hint = geo.missing.length > 0
          ? ' Its geo databases are missing, so a first start may need to download them.'
          : ''
        throw new Error(`${reason}${hint}${tail === '' ? '' : ` Last log lines: ${tail}`}`)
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
      // 提前返回会让紧接着的启动撞上一个还占着 7890/9090 的僵尸。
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

  /* ---------------------------------------------------------------- 配置 */

  /** 导入用户选中的 YAML 文件，或粘贴它的文本。 */
  async importProfile(event = {}) {
    const text = typeof event.content === 'string' ? event.content : ''
    const sourceName = String(event.name || '').trim()
    if (text.trim() === '') throw new Error('The configuration file is empty.')
    if (!fileLooksLikeClash(text)) {
      throw new Error('That YAML has neither a proxies list nor a proxy-providers block, so it is not a Clash or Mihomo configuration.')
    }
    const name = sanitizeProfileName(sourceName || `profile-${Date.now()}`)
    const file = join(this.paths.profiles, name.endsWith('.yaml') ? name : `${name}.yaml`)
    writeFileSync(file, text, 'utf8')
    this.store.update({ kernel: { ...this.store.get().kernel, profile: basename(file) } })
    // 导入文件同时也是选中它，所以正在跑的内核当场切过去，
    // 而不是把上一个配置的节点留到下次重启。
    const { applied, error } = await this.#applyProfile()
    return { file, name: basename(file), applied, error, profiles: this.profiles() }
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

  /**
   * Make the running kernel actually load the selected profile.
   *
   * Storing the name alone is not enough: the kernel keeps serving the config it
   * was started with, so the panel claimed "使用中" while traffic still went
   * through the previous profile's nodes and rules. The config file is rendered
   * first, then the kernel is told to load exactly that file — a live reload, so
   * the controller port and the running process stay untouched.
   */
  async #applyProfile() {
    if (!this.running) return { applied: false, error: '' }
    try {
      const configPath = this.writeConfig()
      await this.api().reload(configPath)
      // 内核还没把每个组都换完就先回答了，所以
      // 缓存的摘要直接丢掉，而不是当成新的报出去。
      this.groups = []
      return { applied: true, error: '' }
    } catch (failure) {
      return { applied: false, error: failure instanceof Error ? failure.message : String(failure) }
    }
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
 * `activate` 决定刚写好的文件是否同时成为正在跑的配置。添加订阅就是用户
 * 在要这份配置，所以默认激活。刷新则不能：刷新只负责更新文件，让它悄悄
 * 接管会换掉用户选好的配置 —— 订阅于是和配置页争「内核真正在跑的是哪份
 * 文件」。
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
    if (!fileLooksLikeClash(text)) {
      throw new Error('The subscription did not return a Clash configuration. Check the link in a browser; some providers require a client-specific user agent.')
    }
    const file = join(this.paths.profiles, `${name}.yaml`)
    writeFileSync(file, text, 'utf8')
    if (event.save !== false) {
      this.store.upsertSubscription({
        id: String(event.id || ''),
        name: String(event.name || name),
        url: url.toString(),
        updatedAt: Date.now(),
        interval: Number(event.interval) || 3600,
        enabled: true,
      })
    }
    if (!activate) {
      // 就地刷新：文件更新了，选中的配置
      // 不动，所以后台刷新永远偷不走用户的选择。
      return { file, name: `${name}.yaml`, applied: false, error: '', profiles: this.profiles(), subscriptions: this.store.subscriptions() }
    }
    this.store.update({ kernel: { ...this.store.get().kernel, profile: `${name}.yaml` } })
    // 订阅下载会替换当前生效的文件，所以内核必须
    // 现在加载它：否则面板会显示没有任何流量在用的新节点名。
    const { applied, error } = await this.#applyProfile()
    return { file, name: `${name}.yaml`, applied, error, profiles: this.profiles(), subscriptions: this.store.subscriptions() }
  }

  /** 重新抓取全部已存订阅；其中一个失败不影响其余。 */
  async updateSubscriptions() {
    const list = this.store.subscriptions().slice()
    const results = []
    for (const entry of list) {
      try {
        // 刷新只更新文件。用户选中的配置保持
        // 选中，这样订阅列表和配置列表就不会再
        // 对「内核在跑哪份文件」各说各话。
        await this.importSubscription({ url: entry.url, name: entry.name, id: entry.id, activate: false })
        this.store.upsertSubscription({ ...entry, updatedAt: Date.now() })
        results.push({ id: entry.id, name: entry.name, ok: true })
      } catch (error) {
        results.push({ id: entry.id, name: entry.name, ok: false, error: error.message })
      }
    }
    return { results, profiles: this.profiles(), subscriptions: this.store.subscriptions() }
  }

  /* ------------------------------------------------------------------ 内核 */

  async setMode(event = {}) {
    const mode = ['rule', 'global', 'direct'].includes(String(event.mode)) ? String(event.mode) : null
    if (mode === null) throw new Error('Unknown proxy mode. Use rule, global, or direct.')
    this.store.update({ kernel: { ...this.store.get().kernel, proxyMode: mode } })
    if (this.running) await this.api().setMode(mode)
    return { mode }
  }

  async select(event = {}) {
    if (!this.running) throw new Error('Start the kernel before choosing a node.')
    const group = String(event.group || '')
    const name = String(event.name || '')
    if (group === '' || name === '') throw new Error('A group and a node name are required.')
    await this.api().select(group, name)
    return { group, name }
  }

  async delayTest(event = {}) {
    if (!this.running) throw new Error('Start the kernel before testing latency.')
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
      rules: filtered.slice(offset, offset + limit).map((rule) => ({
        index: rule.index,
        type: rule.type,
        payload: rule.payload,
        proxy: rule.proxy,
        hits: rule.extra ? Number(rule.extra.hitCount) || 0 : 0,
      })),
    }
  }

  /* ------------------------------------------------------------------- 日志 */

  #logBuffer = []
  #logSubscribers = new Set()

  #pushLog(text) {
    for (const line of text.split('\n')) {
      const trimmed = line.trimEnd()
      if (trimmed === '') continue
      this.#logBuffer.push(trimmed)
    }
    if (this.#logBuffer.length > 800) this.#logBuffer = this.#logBuffer.slice(-800)
    for (const listener of this.#logSubscribers) listener()
  }

  onLog(listener) {
    this.#logSubscribers.add(listener)
    return () => this.#logSubscribers.delete(listener)
  }

  /** 最后几行日志，用来在启动失败的报错里解释原因。 */
  #logTail(count) {
    const lines = this.#logBuffer.filter((line) => !line.startsWith('--- ') && !line.startsWith('geo assets '))
    return lines.slice(-count).map((line) => line.replace(/^time="[^"]*"\s*/, '')).join(' / ')
  }

  /** 内核日志的尾部；运行时从内存读，停止后从磁盘读。 */
  logs(event = {}) {
    const limit = Math.min(800, Math.max(20, Number(event.limit) || 200))
    if (this.#logBuffer.length > 0) return { lines: this.#logBuffer.slice(-limit), source: 'memory' }
    try {
      const text = readFileSync(this.logPath, 'utf8')
      const lines = text.split('\n').filter((line) => line.trim() !== '')
      return { lines: lines.slice(-limit), source: 'file' }
    } catch {
      return { lines: [], source: 'none' }
    }
  }

  clearLogs() {
    this.#logBuffer = []
    try {
      writeFileSync(this.logPath, '', 'utf8')
    } catch {
      // 文件还不存在时没什么可清的。
    }
    return { cleared: true }
  }

  /* ------------------------------------------------------------- 下载内核 */

  /**
 * 下载一个 Mihomo 发行版到插件自己的 core 目录。压缩包用
 * tar/Expand-Archive 解开，绝不在下载目录里执行。
 */
  async downloadCore(event = {}) {
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? '386' : 'amd64'
    const asset = platform === 'windows'
      ? `mihomo-${platform}-${arch}-compatible-v${event.version || '1.19.34'}.zip`
      : `mihomo-${platform}-${arch}-v${event.version || '1.19.34'}.zip`
    const url = `https://github.com/MetaCubeX/mihomo/releases/download/v${event.version || '1.19.34'}/${asset}`
    mkdirSync(this.paths.core, { recursive: true })
    const archive = join(this.paths.core, asset)
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180000) })
    if (!response.ok || !response.body) throw new Error(`The release download failed with HTTP ${response.status}.`)
    await pipeline(response.body, createWriteStream(archive))
    const target = join(this.paths.core, platform === 'windows' ? 'mihomo.exe' : 'mihomo')
    await unpack(archive, this.paths.core, target, platform)
    this.store.update({ kernel: { ...this.store.get().kernel, corePath: target } })
    return { path: target, size: safeSize(target), url }
  }

  /* ------------------------------------------------------------------- 状态 */

  /** 宿主重启后恢复：如果内核本来应该在跑的话。 */
  async recover() {
    const runtime = this.store.readRuntime()
    if (runtime.kernelAutoStarted !== true) return { recovered: false }
    if (this.running) return { recovered: true }
    try {
      await this.start()
      return { recovered: true, started: true }
    } catch (error) {
      this.lastError = error.message
      return { recovered: false, error: error.message }
    }
  }

  dispose() {
    this.#logSubscribers.clear()
    this.disposing = true
    const child = this.child
    this.child = null
    if (child) {
      try {
        child.kill()
      } catch {
        // 已经没了。
      }
    }
    this.proxy?.close()
    this.proxy = null
    this.logStream?.end()
    this.logStream = null
  }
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

function sanitizeProfileName(name) {
  const base = basename(String(name)).replace(/[^\w\u4e00-\u9fa5.-]+/g, '-').replace(/^-+|-+$/g, '')
  return (base || 'profile').slice(0, 64)
}

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/** 解压一个 zip，把内核二进制放到 `target`。 */
async function unpack(archive, directory, target, platform) {
  const { execFile } = await import('node:child_process')
  const run = (command, args) => new Promise((done, fail) => {
    execFile(command, args, { cwd: directory, windowsHide: true, timeout: 120000 }, (error, _stdout, stderr) => {
      if (error) fail(new Error(`${command} failed: ${stderr || error.message}`))
      else done()
    })
  })
  const scratch = join(directory, `unpack-${Date.now()}`)
  mkdirSync(scratch, { recursive: true })
  try {
    if (platform === 'windows') {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${scratch}' -Force`])
    } else {
      await run('unzip', ['-o', archive, '-d', scratch])
    }
    const found = []
    const walk = (current) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/^mihomo(\.exe)?$/i.test(entry.name)) found.push(full)
      }
    }
    walk(scratch)
    if (found.length === 0) throw new Error('The archive did not contain a mihomo binary.')
    writeFileSync(target, readFileSync(found[0]))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    rmSync(archive, { force: true })
  }
}

export { summarize }

/**
 * 可用的 Clash 文档至少要有两个带节点的顶层键之一。
 * 这里只检查结构；内核才是最终权威。
 */
export function fileLooksLikeClash(text) {
  return /^proxies\s*:/m.test(text) || /^proxy-providers\s*:/m.test(text)
}

/** 和接入后端的组摘要同样的形状。 */
function summarize(proxies) {
  const groups = []
  for (const [name, entry] of Object.entries(proxies || {})) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.all)) continue
    const type = String(entry.type || '')
    if (!/selector|urltest|fallback|loadbalance|relay/i.test(type) && name !== 'GLOBAL') continue
    const nodes = entry.all.map((nodeName) => {
      const node = proxies[nodeName] || {}
      const history = Array.isArray(node.history) && node.history.length > 0 ? node.history[0] : null
      return {
        name: nodeName,
        type: String(node.type || ''),
        delay: history ? Number(history.delay) || 0 : 0,
        checkedAt: history ? history.time || '' : '',
        udp: Boolean(node.udp),
        alive: node.alive !== false,
        group: /selector|urltest|fallback|loadbalance|relay/i.test(String(node.type || '')),
      }
    })
    const history = Array.isArray(entry.history) && entry.history.length > 0 ? entry.history[0] : null
    groups.push({
      name,
      type,
      now: String(entry.now || ''),
      delay: history ? Number(history.delay) || 0 : 0,
      nodes,
      selectable: !/urltest/i.test(type),
    })
  }
  return groups.sort((left, right) => (left.name === 'GLOBAL' ? -1 : right.name === 'GLOBAL' ? 1 : 0))
}
