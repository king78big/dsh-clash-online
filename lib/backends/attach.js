/**
 * Mode 1 — attach to a Clash-family client that is already running.
 *
 * The plugin is a guest here: it reads state through the client's External
 * Controller, switches the selections the user asks for, and disconnects on
 * request. It never writes that client's configuration file, never restarts
 * it, and never changes a setting the user did not ask for in this UI.
 */

import { ClashApi } from '../clash-api.js'
import { discover } from '../discovery.js'

const BUILTIN_TYPES = new Set(['selector', 'urltest', 'fallback', 'loadbalance', 'relay', 'direct', 'reject', 'compatible', 'rejectdrop'])
const MODE_ALIASES = { rule: 'rule', global: 'global', direct: 'direct' }

export class AttachBackend {
  constructor(store) {
    this.store = store
    /** @type {ClashApi | null} */
    this.api = null
    this.connection = null
    this.lastError = null
    this.traffic = { up: 0, down: 0, upTotal: 0, downTotal: 0, at: 0, prevTotal: null }
    this.lastDiscovery = null
  }

  get connected() {
    return this.api !== null && !this.api.closed
  }

  endpointView() {
    const settings = this.store.get()
    return {
      ...settings.attach,
      endpoint: { ...settings.attach.endpoint },
      secret: '',
      secretSet: this.store.attachSecret() !== '',
    }
  }

  candidates(event) {
    return discover({
      extraSecrets: [this.store.attachSecret(), event && typeof event.secret === 'string' ? event.secret : ''],
    })
  }

  /**
   * Connect. Either a discovered candidate key, or a manual endpoint is used.
   * An explicit endpoint is retried with the stored secret and with an empty
   * one, because most local clients do not require a secret at all.
   */
  async connect(event = {}) {
    if (this.connected) await this.disconnect()
    const settings = this.store.get()
    let endpoint = null
    let secret = ''
    let client = ''
    let label = ''

    if (event.key && event.key !== '') {
      const found = await discover({ extraSecrets: [this.store.attachSecret()] })
      const match = found.candidates.find((item) => item.key === event.key)
      if (match === undefined) throw new Error('That endpoint is no longer available. Run the scan again.')
      if (!match.reachable) {
        throw new Error(`That endpoint did not answer: ${match.error || 'no response'}`)
      }
      endpoint = match.transport === 'pipe'
        ? { kind: 'pipe', pipe: match.pipe }
        : { kind: 'http', host: match.host, port: match.port }
      secret = match.secret || this.store.attachSecret()
      client = match.client
      label = match.label
      if (match.meta) this.store.update({ attach: { ...settings.attach, endpoint: { ...settings.attach.endpoint, ...endpoint } } })
    } else {
      endpoint = event.endpoint && typeof event.endpoint === 'object'
        ? { kind: event.endpoint.kind, host: event.endpoint.host, port: event.endpoint.port, pipe: event.endpoint.pipe }
        : { ...settings.attach.endpoint }
      if (endpoint.kind === 'pipe' && !endpoint.pipe) throw new Error('A named pipe path is required for a pipe endpoint.')
      if (endpoint.kind === 'http' && !Number.isInteger(Number(endpoint.port))) throw new Error('A controller port is required for an HTTP endpoint.')
      secret = typeof event.secret === 'string' && event.secret !== '' ? event.secret : this.store.attachSecret()
      const probes = [secret]
      if (secret !== '') probes.push('')
      let answered = null
      let lastError = null
      for (const candidate of probes) {
        const api = this.#makeApi(endpoint, candidate)
        try {
          await api.call('/version')
          answered = { api, secret: candidate }
          break
        } catch (error) {
          lastError = error
          api.close()
        }
      }
      if (answered === null) {
        throw new Error(lastError ? lastError.message : 'the controller did not answer')
      }
      this.api = answered.api
      if (answered.secret !== secret) this.store.update({ attach: { secret: answered.secret } })
      this.store.update({ attach: { ...this.store.get().attach, endpoint } })
      let version = ''
      try {
        const info = await this.api.call('/version')
        version = String((info && info.version) || '')
      } catch {
        version = ''
      }
      this.connection = {
        ...this.#describe(endpoint),
        version,
        label: describeLabel(endpoint),
        client: '',
        since: Date.now(),
      }
      this.lastError = null
      return this.status()
    }

    this.api = this.#makeApi(endpoint, secret)
    try {
      const info = await this.api.call('/version')
      this.connection = {
        ...this.#describe(endpoint),
        version: String((info && info.version) || ''),
        label,
        client,
        since: Date.now(),
      }
    } catch (error) {
      this.api = null
      throw error
    }
    this.lastError = null
    return this.status()
  }

  #makeApi(endpoint, secret) {
    return new ClashApi({
      transport: endpoint.kind === 'pipe' ? 'pipe' : 'http',
      host: endpoint.host,
      port: endpoint.port,
      pipe: endpoint.pipe,
      secret,
      timeout: 8000,
    })
  }

  #describe(endpoint) {
    return endpoint.kind === 'pipe'
      ? { transport: 'pipe', endpoint: endpoint.pipe, host: '', port: 0 }
      : { transport: 'http', endpoint: `${endpoint.host}:${endpoint.port}`, host: endpoint.host, port: endpoint.port }
  }

  async disconnect() {
    if (this.api) {
      this.api.close()
      this.api = null
    }
    this.connection = null
    this.traffic = { up: 0, down: 0, upTotal: 0, downTotal: 0, at: 0, prevTotal: null }
    return this.status()
  }

  #require() {
    if (!this.connected) throw new Error('Not attached to a proxy client. Attach first, in mode 1.')
    return this.api
  }

  /** Full state the console renders: connection, mode, groups, traffic. */
  async status() {
    if (!this.connected) {
      return {
        backend: 'attach',
        connected: false,
        connection: null,
        mode: '',
        modeOptions: ['rule', 'global', 'direct'],
        traffic: { up: 0, down: 0, upTotal: 0, downTotal: 0 },
        groups: [],
        nodeCount: 0,
        error: this.lastError,
      }
    }
    const api = this.api
    try {
      const [configs, proxies, traffic] = await Promise.all([
        api.configs(),
        api.proxies(),
        this.#trafficSample(api),
      ])
      const mode = String((configs && configs.mode) || '')
      const groups = summarizeGroups(proxies && proxies.proxies)
      return {
        backend: 'attach',
        connected: true,
        connection: this.connection,
        mode,
        modeOptions: ['rule', 'global', 'direct'],
        configs: {
          mixedPort: Number(configs && configs['mixed-port']) || 0,
          socksPort: Number(configs && configs['socks-port']) || 0,
          httpPort: Number(configs && configs.port) || 0,
          allowLan: Boolean(configs && configs['allow-lan']),
          tun: Boolean(configs && configs.tun && configs.tun.enable),
        },
        traffic,
        groups,
        nodeCount: groups.reduce((total, group) => total + group.nodes.length, 0),
        error: null,
      }
    } catch (error) {
      this.lastError = error.message
      if (error.code === 'unreachable') {
        this.api = null
        this.connection = null
      }
      return {
        backend: 'attach',
        connected: this.connected,
        connection: this.connection,
        mode: '',
        modeOptions: ['rule', 'global', 'direct'],
        traffic: { ...this.traffic },
        groups: [],
        nodeCount: 0,
        error: error.message,
      }
    }
  }

  /**
   * Groups and nodes for the node list. The payload can be large, so it is
   * returned separately from `status()` and paged by the caller's own filter.
   */
  async proxies(event = {}) {
    const api = this.#require()
    const payload = await api.proxies()
    const groups = summarizeGroups(payload && payload.proxies, event.group)
    const traffic = await this.#trafficSample(api)
    return { groups, traffic, at: Date.now() }
  }

  /** Rules the attached client is running, in its own order. */
  async rules(event = {}) {
    const api = this.#require()
    const payload = await api.rules()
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

  /** Proxy providers, when the attached client exposes them. */
  async providers() {
    const api = this.#require()
    const payload = await api.providers()
    const providers = payload && payload.providers ? payload.providers : {}
    return {
      providers: Object.values(providers).map((provider) => ({
        name: provider.name,
        type: provider.vehicleType || provider.type || '',
        count: Array.isArray(provider.proxies) ? provider.proxies.length : 0,
        updatedAt: provider.updatedAt || '',
        subscription: provider.subscriptionInfo ? provider.subscriptionInfo.total || 0 : 0,
      })),
    }
  }

  async #trafficSample(api) {
    const now = Date.now()
    try {
      const payload = await api.connections()
      const upTotal = Number(payload && payload.uploadTotal) || 0
      const downTotal = Number(payload && payload.downloadTotal) || 0
      const previous = this.traffic
      let upRate = 0
      let downRate = 0
      if (previous.prevTotal && now > previous.at) {
        const seconds = (now - previous.at) / 1000
        upRate = Math.max(0, Math.round((upTotal - previous.prevTotal.up) / seconds))
        downRate = Math.max(0, Math.round((downTotal - previous.prevTotal.down) / seconds))
      }
      const active = Array.isArray(payload && payload.connections) ? payload.connections.length : 0
      this.traffic = {
        up: upRate,
        down: downRate,
        upTotal,
        downTotal,
        active,
        at: now,
        prevTotal: { up: upTotal, down: downTotal },
      }
      return { ...this.traffic, prevTotal: undefined }
    } catch {
      return { ...this.traffic, prevTotal: undefined, stale: true }
    }
  }

  async traffic() {
    const api = this.#require()
    return this.#trafficSample(api)
  }

  /** Live connections, newest first, trimmed for the console. */
  async connections(event = {}) {
    const api = this.#require()
    const payload = await api.connections()
    const list = Array.isArray(payload && payload.connections) ? payload.connections : []
    const limit = Math.min(200, Math.max(1, Number(event.limit) || 60))
    return {
      total: list.length,
      connections: list.slice(0, limit).map((entry) => ({
        id: entry.id,
        host: entry.metadata ? entry.metadata.host || entry.metadata.destinationIP || '' : '',
        network: entry.metadata ? entry.metadata.network || '' : '',
        type: entry.metadata ? entry.metadata.type || '' : '',
        process: entry.metadata ? entry.metadata.process || '' : '',
        rule: entry.rule || '',
        rulePayload: entry.rulePayload || '',
        chains: Array.isArray(entry.chains) ? entry.chains : [],
        upload: Number(entry.upload) || 0,
        download: Number(entry.download) || 0,
        start: entry.start || '',
      })),
    }
  }

  /** Switch the attached client between rule, global, and direct. */
  async setMode(event = {}) {
    const api = this.#require()
    const mode = MODE_ALIASES[String(event.mode || '')]
    if (mode === undefined) throw new Error('Unknown proxy mode. Use rule, global, or direct.')
    await api.setMode(mode)
    return this.status()
  }

  /** Switch one group's selected node. */
  async select(event = {}) {
    const api = this.#require()
    const group = String(event.group || '')
    const name = String(event.name || '')
    if (group === '' || name === '') throw new Error('A group and a node name are required.')
    await api.select(group, name)
    return { group, name }
  }

  /** Latency of one node or every node in one group. */
  async delayTest(event = {}) {
    const api = this.#require()
    const url = typeof event.url === 'string' && event.url !== '' ? event.url : this.store.get().delayTestUrl
    const timeout = Math.min(10000, Math.max(1000, Number(event.timeout) || 5000))
    if (typeof event.name === 'string' && event.name !== '') {
      try {
        const result = await api.delay(event.name, { url, timeout })
        return { name: event.name, delay: Number(result && result.delay) || 0, ok: true }
      } catch (error) {
        return { name: event.name, delay: 0, ok: false, error: error.message }
      }
    }
    const group = String(event.group || '')
    if (group === '') throw new Error('A group or a node name is required for a latency test.')
    try {
      const result = await api.groupDelay(group, { url, timeout })
      const map = result && typeof result === 'object' ? result : {}
      return { group, delays: map, ok: true }
    } catch (error) {
      return { group, delays: {}, ok: false, error: error.message }
    }
  }

  async closeAllConnections() {
    const api = this.#require()
    await api.closeConnections()
    return { closed: true }
  }

  dispose() {
    if (this.api) {
      this.api.close()
      this.api = null
    }
    this.connection = null
  }
}

/** Turn the controller's proxy map into the group list the console shows. */
function summarizeGroups(proxies, only) {
  if (!proxies || typeof proxies !== 'object') return []
  const groups = []
  for (const [name, entry] of Object.entries(proxies)) {
    if (!entry || typeof entry !== 'object') continue
    const type = String(entry.type || '')
    if (!Array.isArray(entry.all)) continue
    if (BUILTIN_TYPES.has(type.toLowerCase()) && name !== 'GLOBAL' && !/selector|urltest|fallback|loadbalance/i.test(type)) continue
    if (only && only !== '' && name !== only) continue
    const nodes = []
    for (const nodeName of entry.all) {
      const node = proxies[nodeName]
      const nodeType = node && typeof node === 'object' ? String(node.type || '') : ''
      const history = node && Array.isArray(node.history) && node.history.length > 0 ? node.history[0] : null
      nodes.push({
        name: nodeName,
        type: nodeType,
        delay: history ? Number(history.delay) || 0 : 0,
        checkedAt: history ? history.time || '' : '',
        udp: Boolean(node && node.udp),
        region: regionOf(nodeName),
        group: isGroupType(nodeType),
        alive: node ? node.alive !== false : true,
      })
    }
    const history = Array.isArray(entry.history) && entry.history.length > 0 ? entry.history[0] : null
    groups.push({
      name,
      type,
      now: String(entry.now || ''),
      delay: history ? Number(history.delay) || 0 : 0,
      nodes,
      selectable: type.toLowerCase() !== 'urltest' ? true : false,
      icon: String(entry.icon || ''),
    })
  }
  // GLOBAL first, then the order the client keeps its own groups in.
  return groups.sort((left, right) => (left.name === 'GLOBAL' ? -1 : right.name === 'GLOBAL' ? 1 : 0))
}

function isGroupType(type) {
  return /selector|urltest|fallback|loadbalance|relay/i.test(type)
}

/**
 * A human-readable one-line label for a connection.
 *
 * A named pipe path is a 130-character hash, which is useless in a card, so the
 * pipe is reduced to the product that owns it ("verge-mihomo (named pipe)"). The
 * full path stays on the connection object and in the detail rows.
 */
function describeLabel(endpoint) {
  if (endpoint.kind !== 'pipe') return `${endpoint.host}:${endpoint.port}`
  const path = String(endpoint.pipe || '')
  const name = path.replace(/^\\\\\.\\pipe\\/i, '')
  const owner = /^([a-z][a-z0-9-]*?)-(?:production|sidecar|release|dev|alpha)/i.exec(name)
  const base = owner ? owner[1] : name
  return base === '' ? 'named pipe' : `${base} (named pipe)`
}

/** A short region label guessed from the node name's flag or prefix. */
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

export function regionOf(name) {
  const text = String(name || '')
  for (const [pattern, label] of REGIONS) if (pattern.test(text)) return label
  return ''
}
