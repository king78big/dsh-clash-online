/**
 * DSH 代理插件的持久化状态。
 *
 * 插件拥有的所有东西都放在同一个目录下，卸载就是一次删除：
 * 设置、订阅、内核配置、provider 缓存、日志，以及下载下来的
 * sing-box 二进制。这里从不读写用户自己的其他代理客户端配置。
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_SETTINGS = {
  backend: 'builtin',
  attach: {
    endpoint: { kind: 'auto', host: '127.0.0.1', port: 9090, pipe: '' },
    secret: '',
    managedBy: '',
    selectedGroup: '',
    autoReconnect: true,
  },
  kernel: {
    // 只有一个内核：sing-box。所有订阅与节点格式（Clash YAML、节点 URI、
    // base64 打包）都在本机转成 sing-box 的 JSON 再交给它 —— 它读不了
    // 别的东西，而云端转换会把节点密码送出去。
    corePath: '',
    mixedPort: 7890,
    controllerPort: 9090,
    secret: '',
    proxyMode: 'rule',
    profile: '',
    logLevel: 'info',
    autoStart: false,
  },
  // DeepSeek Harness 本身是否走本地代理。这是
  // 插件的全部意义所在，所以它是一等设置，
  // 而不是「哪个后端恰好活着」的副作用。
  dsh: {
    enabled: false,
    probeUrl: 'https://api.deepseek.com/',
    // 侧边栏浏览器是另一套 Chromium 网络栈，所以它需要
    // 自己的开关：这个开关把 Windows 系统代理指向内核，
    // 那是 Windows 上 Chromium 唯一会读的代理设置。
    browser: true,
  },
  subscriptions: [],
  delayTestUrl: 'https://www.gstatic.com/generate_healthy',
}

/** 写设置时只接受这些键，所以客户端无法注入任意状态。 */
const ALLOWED = {
  backend: ['string'],
  attach: ['object'],
  kernel: ['object'],
  dsh: ['object'],
  subscriptions: ['object'],
  delayTestUrl: ['string'],
}

function merge(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return target
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in target)) continue
    const current = target[key]
    if (current !== null && typeof current === 'object' && !Array.isArray(current) && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      merge(current, value)
    } else if (Array.isArray(current) && Array.isArray(value)) {
      target[key] = value.slice(0, 200)
    } else if (typeof value === typeof current && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
      target[key] = value
    }
  }
  return target
}

function readJson(file, fallback) {
  try {
    const text = readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed === null || typeof parsed !== 'object' ? fallback : parsed
  } catch {
    return fallback
  }
}

function writeJson(file, value, { secret = false } = {}) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    if (secret && process.platform !== 'win32') chmodSync(temporary, 0o600)
  } catch {
    // 没有 POSIX 权限位的文件系统保留默认值；文件里装的仍然只有本插件的状态。
  }
  renameSync(temporary, file)
}

/**
 * 解析插件自己的数据目录。宿主设了 `DSH_HOME` 时把它留在
 * harness home 里面；否则用用户目录。
 */
export function dataDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'dsh-proxy')
}

export function paths(base = dataDir()) {
  return {
    base,
    settings: join(base, 'settings.json'),
    secrets: join(base, 'secrets.json'),
    runtime: join(base, 'runtime.json'),
    profiles: join(base, 'profiles'),
    providers: join(base, 'providers'),
    core: join(base, 'core'),
    logs: join(base, 'logs'),
    // 规则集（.srs）的本地缓存。内核启动不联网，所以这些文件必须先在
    // 本地；`kernelConfig` 是渲染出来的 sing-box JSON。
    ruleSets: join(base, 'rulesets'),
    kernelConfig: join(base, 'kernel', 'config.json'),
    // 用户自己那份 Windows 代理设置的快照，拍摄于插件
    // 把内置浏览器指向它的内核之前。
    systemProxy: join(base, 'system-proxy.json'),
  }
}

export class Store {
  constructor(base = dataDir()) {
    this.paths = paths(base)
    mkdirSync(this.paths.base, { recursive: true })
    mkdirSync(this.paths.profiles, { recursive: true })
    mkdirSync(this.paths.providers, { recursive: true })
    mkdirSync(this.paths.core, { recursive: true })
    mkdirSync(this.paths.logs, { recursive: true })
    mkdirSync(this.paths.ruleSets, { recursive: true })
    mkdirSync(dirname(this.paths.kernelConfig), { recursive: true })
    this.state = merge(structuredClone(DEFAULT_SETTINGS), readJson(this.paths.settings, {}))
    this.secrets = readJson(this.paths.secrets, {})
    this.#normalize()
  }

  #normalize() {
    const attach = this.state.attach
    if (!attach.endpoint || typeof attach.endpoint !== 'object') {
      attach.endpoint = structuredClone(DEFAULT_SETTINGS.attach.endpoint)
    }
    attach.endpoint.kind = attach.endpoint.kind === 'pipe' || attach.endpoint.kind === 'http' ? attach.endpoint.kind : 'auto'
    attach.endpoint.host = String(attach.endpoint.host || '127.0.0.1')
    attach.endpoint.port = clampPort(attach.endpoint.port, 9090)
    attach.endpoint.pipe = String(attach.endpoint.pipe || '')
    if (this.state.backend !== 'builtin') this.state.backend = 'builtin'
    const kernel = this.state.kernel
    kernel.mixedPort = clampPort(kernel.mixedPort, 7890)
    kernel.controllerPort = clampPort(kernel.controllerPort, 9090)
    if (!['rule', 'global', 'direct'].includes(kernel.proxyMode)) kernel.proxyMode = 'rule'
    if (!['debug', 'info', 'warning', 'error', 'silent'].includes(kernel.logLevel)) kernel.logLevel = 'info'
    const dsh = this.state.dsh
    dsh.enabled = dsh.enabled === true
    dsh.browser = dsh.browser !== false
    dsh.probeUrl = String(dsh.probeUrl || DEFAULT_SETTINGS.dsh.probeUrl)
    if (!Array.isArray(this.state.subscriptions)) this.state.subscriptions = []
    this.state.subscriptions = this.state.subscriptions
      .filter((item) => item && typeof item === 'object' && typeof item.url === 'string')
      .slice(0, 50)
      .map((item) => ({
        id: String(item.id || cryptoRandom()),
        name: String(item.name || 'subscription').slice(0, 80),
        url: item.url,
        updatedAt: Number(item.updatedAt) || 0,
        interval: Number(item.interval) || 3600,
        enabled: item.enabled !== false,
      }))
  }

  get() {
    // 返回一份移除了带密钥字段的副本。内部代码经常写
    // `...this.store.get().X` 再把结果喂回 `update()`；如果这些
    // 展开里还带着那个空的 `secret` 占位符，
    // `update()` 就会把它当成「清空这个密钥」，于是每次这种往返
    // 都会把 secrets.json 抹掉。去掉这个键，状态读取就能
    // 安全地往返。
    return stripSecrets(this.state)
  }

  /** 来自密钥文件的接入密钥，绝不取自返回出去的设置视图。 */
  attachSecret() {
    return typeof this.secrets.attachSecret === 'string' ? this.secrets.attachSecret : ''
  }

  kernelSecret() {
    if (typeof this.secrets.kernelSecret === 'string' && this.secrets.kernelSecret !== '') return this.secrets.kernelSecret
    this.secrets.kernelSecret = cryptoRandom(32)
    writeJson(this.paths.secrets, this.secrets, { secret: true })
    return this.secrets.kernelSecret
  }

  /**
 * 应用客户端补丁。密钥单独传送，这样读设置永远不会
 * 带上密钥，写也读不回密钥。
 */
  update(patch) {
    if (patch === null || typeof patch !== 'object') return this.state
    const safe = {}
    for (const [key, types] of Object.entries(ALLOWED)) {
      if (!(key in patch)) continue
      if (!types.includes(typeof patch[key])) continue
      if (key === 'subscriptions' && !Array.isArray(patch[key])) continue
      safe[key] = patch[key]
    }
    merge(this.state, safe)
    // 密钥只住在 secrets.json 里。无论客户端用什么键送进来，
    // 都不许让合并后的值落进明文设置文件。
    if (safe.attach && typeof safe.attach.secret === 'string') this.state.attach.secret = ''
    if (safe.kernel && typeof safe.kernel.secret === 'string') this.state.kernel.secret = ''
    if (patch.attach && typeof patch.attach === 'object' && typeof patch.attach.secret === 'string') {
      const value = patch.attach.secret
      if (value === '') delete this.secrets.attachSecret
      else this.secrets.attachSecret = value
      writeJson(this.paths.secrets, this.secrets, { secret: true })
    }
    if (patch.kernel && typeof patch.kernel === 'object' && typeof patch.kernel.secret === 'string') {
      const value = patch.kernel.secret
      if (value === '') delete this.secrets.kernelSecret
      else this.secrets.kernelSecret = value
      writeJson(this.paths.secrets, this.secrets, { secret: true })
    }
    this.#normalize()
    this.save()
    return this.state
  }

  save() {
    writeJson(this.paths.settings, this.state)
  }

  /** 设置加上派生标志，可以安全地发给浏览器页面。 */
  view() {
    return {
      ...structuredClone(this.state),
      attach: {
        ...structuredClone(this.state.attach),
        secret: '',
        secretSet: this.attachSecret() !== '',
      },
      kernel: {
        ...structuredClone(this.state.kernel),
        secret: '',
        secretSet: true,
      },
    }
  }

  readRuntime() {
    return readJson(this.paths.runtime, {})
  }

  writeRuntime(value) {
    writeJson(this.paths.runtime, value)
  }

  subscriptions() {
    return this.state.subscriptions
  }

  upsertSubscription(entry) {
    const list = this.state.subscriptions
    const index = list.findIndex((item) => item.id === entry.id)
    if (index >= 0) list[index] = { ...list[index], ...entry }
    else list.unshift(entry)
    this.state.subscriptions = list.slice(0, 50)
    this.save()
    return this.state.subscriptions
  }

  removeSubscription(id) {
    this.state.subscriptions = this.state.subscriptions.filter((item) => item.id !== id)
    this.save()
  }
}

export function clampPort(value, fallback) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) return fallback
  return port
}

function cryptoRandom(bytes = 16) {
  return randomBytes(bytes).toString('hex')
}

/** 把占位用的密钥字段浅层剥掉，让状态读取不会把它再带进 `update()`。 */
function stripSecrets(state) {
  const copy = structuredClone(state)
  if (copy.attach && typeof copy.attach === 'object') delete copy.attach.secret
  if (copy.kernel && typeof copy.kernel === 'object') delete copy.kernel.secret
  return copy
}

export { writeJson, readJson, existsSync }
