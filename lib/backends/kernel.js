/**
 * Mode 2 — run an independent Mihomo kernel owned by this plugin.
 *
 * The kernel is a child process with its own home, configuration, controller
 * port, and log. It never shares a port or a file with the user's own Clash
 * client, so the two can run at the same time. Every path here is under the
 * plugin data directory, and stopping the kernel stops the process.
 */

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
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
 * Geo databases a kernel needs before it finishes start-up.
 *
 * Without them mihomo downloads an MMDB on first run, which is slow and fails
 * outright when no proxy is up yet — the controller then never answers and the
 * start looks hung. Reusing a copy that already exists on the machine makes the
 * first start deterministic and offline.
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

/** Where a GeoIP/GeoSite database may already exist on this machine. */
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

/** A subscription URL may only be fetched over http(s). */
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

  /** Candidate kernel binaries: the configured one, a downloaded one, then a few install locations. */
  coreCandidates() {
    const settings = this.store.get().kernel
    const found = []
    const push = (path, origin) => {
      if (!path) return
      try {
        const stat = statSync(path)
        if (stat.isFile()) found.push({ path, origin, size: stat.size })
      } catch {
        // A missing candidate is normal; it is not an error.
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
    // Fall back to the first usable system install (auto-detect). This lets the
    // built-in mode run right away when a Clash-family client already ships a
    // standalone mihomo binary. We never touch that binary; we only execute it
    // with our own config, ports and data directory, so it stays independent.
    for (const candidate of this.coreCandidates()) {
      if (candidate.origin === 'system') return candidate
    }
    return null
  }

  /** Which geo databases the kernel's data directory currently holds. */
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

  /** Everything the kernel tab renders before it is started. */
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
      // A sample that fails leaves the previous value in place.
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
   * Render the kernel's own config from the selected profile.
   *
   * The profile's text is kept verbatim and only the top-level keys that would
   * collide with this plugin's ports and controller are replaced, so proxies,
   * groups, rules, providers, and anything else the subscription defines are
   * preserved exactly as delivered.
   */
  buildConfig() {
    const settings = this.store.get().kernel
    const source = this.resolveProfile(settings.profile)
    const text = source === '' ? '' : readFileSync(source, 'utf8')
    const overrides = {
      'mixed-port': settings.mixedPort,
      // A profile usually still carries "port:" and "socks-port:" from the
      // provider. Left in place they bind the same ports a second time and the
      // kernel fails with "Only one usage of each socket address". Dropping them
      // makes the single mixed port the only listener the kernel opens.
      port: undefined,
      'socks-port': undefined,
      'redir-port': undefined,
      'tproxy-port': undefined,
      // The kernel exists for DeepSeek Harness only, so it never opens a LAN
      // listener: the mixed port and the controller stay on loopback.
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      mode: settings.proxyMode,
      'log-level': settings.logLevel,
      'external-controller': `127.0.0.1:${settings.controllerPort}`,
      // The kernel's own controller secret, generated once and kept out of the UI.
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
   * Copy geo databases the kernel needs into its own data directory.
   *
   * Only files that are absent are copied, so a database the kernel already
   * fetched for itself is never overwritten. Returns what was reused and what
   * was missing, which the kernel tab shows so the reason for a slow first
   * start is visible instead of buried in the log.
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
        // A copy that fails is not fatal: the kernel can still download it.
      }
    }
    for (const name of ['Country.mmdb', 'geoip.metadb', 'geoip.dat', 'geosite.dat']) {
      if (!existsSync(join(home, name))) missing.push(name)
    }
    return { reused, missing }
  }

  /** Start the kernel once. A second call while starting or running is refused, not queued. */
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
        // A deliberate stop clears the flag first; an exit caused by the host
        // shutting down keeps it, so the next start can bring the kernel back.
        if (!this.disposing) this.store.writeRuntime({ kernelAutoStarted: false })
      })
      child.on('error', (error) => {
        this.lastError = error.message
        this.#pushLog(`error: ${error.message}\n`)
      })
      // Wait for the controller to answer instead of reporting a false success.
      // A first start that has to build its GeoIP database is legitimately slow,
      // so the deadline is generous and the last log lines are reported on failure.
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

  /** Stop the kernel and wait for the process to be gone. */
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
    if (child === null) return { running: false }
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
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // The process is already gone.
        }
        finish()
      }, 4000)
    })
    return { running: this.running }
  }

  async restart() {
    await this.stop()
    await delay(400)
    return this.start()
  }

  /* ---------------------------------------------------------------- profiles */

  /** Import a YAML file the user picked, or paste its text. */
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
    // Importing a file is also choosing it, so a running kernel switches over now
    // instead of keeping the previous profile's nodes until the next restart.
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
      // The kernel answers before it has finished swapping every group, so the
      // cached summary is dropped instead of being reported as the new one.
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
   * Fetch a subscription and store it as this plugin's own profile.
   *
   * `activate` decides whether the freshly written file also becomes the running
   * configuration. Adding a subscription is the user asking for that profile, so
   * it activates by default. Refreshing one must not: a refresh is only meant to
   * update the file, and letting it take over silently swapped the profile the
   * user had chosen — the subscription then fought the configuration page for
   * which file the kernel was really running.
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
      // Refresh in place: the file is updated, the selected profile is not
      // touched, so a background refresh can never steal the user's choice.
      return { file, name: `${name}.yaml`, applied: false, error: '', profiles: this.profiles(), subscriptions: this.store.subscriptions() }
    }
    this.store.update({ kernel: { ...this.store.get().kernel, profile: `${name}.yaml` } })
    // A subscription download replaces the active file, so the kernel has to load
    // it now: otherwise the panel shows fresh node names that no traffic uses.
    const { applied, error } = await this.#applyProfile()
    return { file, name: `${name}.yaml`, applied, error, profiles: this.profiles(), subscriptions: this.store.subscriptions() }
  }

  /** Re-fetch every stored subscription; one failure does not stop the rest. */
  async updateSubscriptions() {
    const list = this.store.subscriptions().slice()
    const results = []
    for (const entry of list) {
      try {
        // Refreshing updates the file only. The profile the user selected stays
        // selected, so the subscription list and the configuration list stop
        // disagreeing about which file the kernel is running.
        await this.importSubscription({ url: entry.url, name: entry.name, id: entry.id, activate: false })
        this.store.upsertSubscription({ ...entry, updatedAt: Date.now() })
        results.push({ id: entry.id, name: entry.name, ok: true })
      } catch (error) {
        results.push({ id: entry.id, name: entry.name, ok: false, error: error.message })
      }
    }
    return { results, profiles: this.profiles(), subscriptions: this.store.subscriptions() }
  }

  /* ------------------------------------------------------------------ kernel */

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

  /* --------------------------------------------------------------------- log */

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

  /** The last few log lines, used to explain a failed start in its own error. */
  #logTail(count) {
    const lines = this.#logBuffer.filter((line) => !line.startsWith('--- ') && !line.startsWith('geo assets '))
    return lines.slice(-count).map((line) => line.replace(/^time="[^"]*"\s*/, '')).join(' / ')
  }

  /** The tail of the kernel log, read from memory while running and from disk after. */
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
      // Nothing to clear when the file does not exist yet.
    }
    return { cleared: true }
  }

  /* ------------------------------------------------------------------ kernel download */

  /**
   * Download a Mihomo release into the plugin's own core directory. The
   * archive is unpacked with tar/Expand-Archive, never executed from the
   * download directory.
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

  /* --------------------------------------------------------------------- state */

  /** Recover after the host restarted while the kernel was expected to run. */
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
        // Already gone.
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

/** Unpack a zip and place the kernel binary at `target`. */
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
 * A usable Clash document has at least one of the two node-bearing top-level
 * keys. This checks structure only; the kernel is the final authority.
 */
export function fileLooksLikeClash(text) {
  return /^proxies\s*:/m.test(text) || /^proxy-providers\s*:/m.test(text)
}

/** Same shape as the attach backend's group summary. */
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
