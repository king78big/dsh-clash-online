/**
 * 模式 1 —— 接入一个已经在跑的 Clash 系客户端。
 *
 * 在这里插件是客人：它通过客户端的 External Controller 读状态、切换用户
 * 要求的选择、按请求断开。它绝不写那个客户端的配置文件、绝不重启它，
 * 也绝不改动用户没有在这个 UI 里要求过的设置。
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
 * 连接。要么用发现到的候选 key，要么用人工填的端点。
 * 人工端点会先用存着的密钥、再用空密钥各试一次，
 * 因为大多数本地客户端根本不要求密钥。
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

  /** 控制台渲染的完整状态：连接、模式、组、流量。 */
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
 * 节点列表用的组和节点。载荷可能很大，所以和 `status()` 分开返回，
 * 由调用方自己的过滤条件分页。
 */
  async proxies(event = {}) {
    const api = this.#require()
    const payload = await api.proxies()
    const groups = summarizeGroups(payload && payload.proxies, event.group)
    const traffic = await this.#trafficSample(api)
    return { groups, traffic, at: Date.now() }
  }

  /** 接入客户端正在跑的规则，按它自己的顺序。 */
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

  /** 代理 provider，前提是接入的客户端暴露了它们。 */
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

  /** 活动连接，最新的在前，为控制台裁剪过。 */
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

  /** 把接入的客户端在规则、全局、直连之间切换。 */
  async setMode(event = {}) {
    const api = this.#require()
    const mode = MODE_ALIASES[String(event.mode || '')]
    if (mode === undefined) throw new Error('Unknown proxy mode. Use rule, global, or direct.')
    await api.setMode(mode)
    return this.status()
  }

  /** 切换一个组的选中节点。 */
  async select(event = {}) {
    const api = this.#require()
    const group = String(event.group || '')
    const name = String(event.name || '')
    if (group === '' || name === '') throw new Error('A group and a node name are required.')
    await api.select(group, name)
    return { group, name }
  }

  /** 一个节点或一个组里全部节点的延迟。 */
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

/** 把控制器的代理映射转成控制台显示的组列表。 */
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
  // // GLOBAL 排最前，然后按客户端自己保持的组顺序。
  return groups.sort((left, right) => (left.name === 'GLOBAL' ? -1 : right.name === 'GLOBAL' ? 1 : 0))
}

function isGroupType(type) {
  return /selector|urltest|fallback|loadbalance|relay/i.test(type)
}

/**
 * 给一条连接起一个人能读的一行标签。
 *
 * 命名管道路径是一个 130 字符的哈希，卡片里完全没法用，所以把管道简化成
 * 拥有它的产品（"verge-mihomo (named pipe)"）。完整路径留在连接对象和
 * 详情行里。
 */
function describeLabel(endpoint) {
  if (endpoint.kind !== 'pipe') return `${endpoint.host}:${endpoint.port}`
  const path = String(endpoint.pipe || '')
  const name = path.replace(/^\\\\\.\\pipe\\/i, '')
  const owner = /^([a-z][a-z0-9-]*?)-(?:production|sidecar|release|dev|alpha)/i.exec(name)
  const base = owner ? owner[1] : name
  return base === '' ? 'named pipe' : `${base} (named pipe)`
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

export function regionOf(name) {
  const text = String(name || '')
  for (const [pattern, label] of REGIONS) if (pattern.test(text)) return label
  return ''
}
