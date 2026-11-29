/**
 * Persistent state for the DSH proxy plugin.
 *
 * Everything the plugin owns lives under one directory so uninstalling is a
 * single delete: settings, subscriptions, kernel profiles, provider caches,
 * logs, and the downloaded Mihomo binary. Nothing here reads or writes the
 * user's own Clash client configuration.
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_SETTINGS = {
  backend: 'attach',
  attach: {
    endpoint: { kind: 'auto', host: '127.0.0.1', port: 9090, pipe: '' },
    secret: '',
    managedBy: '',
    selectedGroup: '',
    autoReconnect: true,
  },
  kernel: {
    corePath: '',
    mixedPort: 7890,
    controllerPort: 9090,
    secret: '',
    proxyMode: 'rule',
    profile: '',
    logLevel: 'info',
    autoStart: false,
  },
  // Whether DeepSeek Harness itself is sent through the local proxy. This is the
  // whole point of the plugin, so it is a first-class setting rather than a
  // side effect of whichever backend happens to be up.
  dsh: {
    enabled: false,
    probeUrl: 'https://api.deepseek.com/',
    // The sidebar browser is a separate Chromium network stack, so it needs its
    // own switch: this one points the Windows system proxy at the kernel, which
    // is the only proxy setting Chromium on Windows reads.
    browser: true,
  },
  subscriptions: [],
  delayTestUrl: 'https://www.gstatic.com/generate_healthy',
}

/** Only these keys are accepted from a settings write, so a client cannot inject arbitrary state. */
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
    // A filesystem without POSIX modes keeps the default; the file still holds nothing but this plugin's state.
  }
  renameSync(temporary, file)
}

/**
 * Resolve the plugin's own data directory. `DSH_HOME` keeps it inside the
 * harness home when the host sets it; otherwise the user profile is used.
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
    kernelYaml: join(base, 'kernel', 'config.yaml'),
    // Snapshot of the user's own Windows proxy setting, taken before the plugin
    // points the built-in browser at its kernel.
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
    mkdirSync(dirname(this.paths.kernelYaml), { recursive: true })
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
    if (this.state.backend !== 'builtin') this.state.backend = 'attach'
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
    // Return a copy with the secret-bearing keys removed. Internal code
    // frequently does `...this.store.get().X` and feeds the result back to
    // `update()`; if those spreads still carried the empty `secret`
    // placeholder, `update()` would treat it as "clear this secret" and wipe
    // secrets.json on every such round-trip. Removing the key keeps state reads
    // safe to round-trip.
    return stripSecrets(this.state)
  }

  /** The attach secret from the secret file, never from the returned settings view. */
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
   * Apply a client patch. Secrets travel separately so a settings read never
   * carries one, and a write cannot read one back.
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
    // Secrets live only in secrets.json. Never let a merged value persist into
    // the plaintext settings file, whatever key the client sent it under.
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

  /** Settings plus derived flags, safe to send to a browser page. */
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

/** Shallow-strip the placeholder secret fields so a state read never round-trips one back into `update()`. */
function stripSecrets(state) {
  const copy = structuredClone(state)
  if (copy.attach && typeof copy.attach === 'object') delete copy.attach.secret
  if (copy.kernel && typeof copy.kernel === 'object') delete copy.kernel.secret
  return copy
}

export { writeJson, readJson, existsSync }
