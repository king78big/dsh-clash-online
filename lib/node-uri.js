/**
 * 单节点 URI 解析。
 *
 * 一个节点被解析成统一结构：Clash 订阅里的 proxy 字典只作为输入格式，sing-box 吃
 * 它自己的 outbound 对象。两者字段名、嵌套形状、协议别名都不同（`alterId`
 * 对 `alter_id`、`servername` 对 `tls.server_name`、`ws-opts` 对
 * `transport`）。所以这里只解析一次，产出内核无关的中间描述，再由两个
 * `to*` 函数各自翻译 —— 而不是给每个内核写一套解析器，那样任何一处漏字段
 * 都会让两个内核在同一个节点上表现不一致。
 */

const BASE64_ALPHABET = /^[A-Za-z0-9+/\-_=\s]+$/

/** 宽容的 base64 解码：URL-safe、缺 padding、夹杂空白都收。 */
export function decodeBase64(value) {
  const raw = String(value == null ? '' : value).replace(/\s+/g, '')
  if (raw === '' || !BASE64_ALPHABET.test(raw)) return ''
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  try {
    return Buffer.from(padded, 'base64').toString('utf8')
  } catch {
    return ''
  }
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

function clampPort(value, fallback = 443) {
  const port = Number.parseInt(String(value == null ? '' : value), 10)
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return fallback
  return port
}

/** 去掉 `#name`，名字单独返回，因为 fragment 里可能有中文。 */
function splitFragment(text) {
  const hash = text.indexOf('#')
  if (hash < 0) return { body: text, name: '' }
  return { body: text.slice(0, hash), name: safeDecode(text.slice(hash + 1)).trim() }
}

function splitQuery(text) {
  const mark = text.indexOf('?')
  if (mark < 0) return { body: text, query: {} }
  const search = text.slice(mark + 1)
  const query = {}
  for (const pair of search.split('&')) {
    if (pair === '') continue
    const eq = pair.indexOf('=')
    const key = eq < 0 ? pair : pair.slice(0, eq)
    const value = eq < 0 ? '' : pair.slice(eq + 1)
    query[safeDecode(key).toLowerCase()] = safeDecode(value)
  }
  return { body: text.slice(0, mark), query }
}

/** 把 `user@host:port` 拆开；IPv6 字面量在方括号里。 */
function splitAuthority(authority) {
  const at = authority.lastIndexOf('@')
  const userinfo = at < 0 ? '' : authority.slice(0, at)
  const hostPart = at < 0 ? authority : authority.slice(at + 1)
  let host = hostPart
  let port = ''
  if (hostPart.startsWith('[')) {
    const close = hostPart.indexOf(']')
    if (close > 0) {
      host = hostPart.slice(0, close + 1)
      const rest = hostPart.slice(close + 1)
      if (rest.startsWith(':')) port = rest.slice(1)
    }
  } else {
    const colon = hostPart.lastIndexOf(':')
    if (colon > 0) {
      host = hostPart.slice(0, colon)
      port = hostPart.slice(colon + 1)
    }
  }
  return { userinfo, host: host.replace(/^\[|\]$/g, ''), port }
}

function truthy(value) {
  const text = String(value == null ? '' : value).toLowerCase()
  return text === '1' || text === 'true' || text === 'yes' || text === 'on'
}

function firstValue(query, keys) {
  for (const key of keys) {
    const value = query[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

function splitList(value) {
  const text = String(value == null ? '' : value).trim()
  if (text === '') return []
  return text.split(',').map((item) => item.trim()).filter((item) => item !== '')
}

/**
 * 解析一个节点 URI。
 * @returns {{ok: true, node: object} | {ok: false, error: string}}
 */
export function parseNodeUri(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (text === '') return { ok: false, error: '空 URI' }
  const schemeEnd = text.indexOf('://')
  if (schemeEnd <= 0) return { ok: false, error: '缺少 scheme://' }
  const scheme = text.slice(0, schemeEnd).toLowerCase()
  const rest = text.slice(schemeEnd + 3)
  try {
    switch (scheme) {
      case 'vmess': return parseVmess(rest)
      case 'vless': return parseVless(rest)
      case 'trojan': return parseTrojan(rest)
      case 'ss': return parseShadowsocks(rest)
      case 'hysteria2':
      case 'hy2': return parseHysteria2(rest)
      case 'tuic': return parseTuic(rest)
      case 'anytls': return parseAnytls(rest)
      case 'socks':
      case 'socks5': return parseSocks(rest)
      case 'http':
      case 'https': return parseHttp(rest, scheme === 'https')
      default:
        return { ok: false, error: `不支持的协议 ${scheme}://` }
    }
  } catch (failure) {
    return { ok: false, error: failure instanceof Error ? failure.message : String(failure) }
  }
}

/** vmess:// 的载荷是 base64 的 JSON，不是 URL，所以单独处理。 */
function parseVmess(rest) {
  const { body, name: fragmentName } = splitFragment(rest)
  const json = decodeBase64(body)
  if (json === '') return { ok: false, error: 'vmess 载荷不是合法 base64' }
  let payload
  try {
    payload = JSON.parse(json)
  } catch {
    return { ok: false, error: 'vmess 载荷不是合法 JSON' }
  }
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'vmess 载荷为空' }
  const server = String(payload.add || '').trim()
  if (server === '') return { ok: false, error: 'vmess 缺少服务器地址' }
  const network = String(payload.net || 'tcp').toLowerCase()
  const headerType = String(payload.type || 'none').toLowerCase()
  const tls = String(payload.tls || '').toLowerCase()
  const node = {
    name: String(payload.ps || fragmentName || server).trim(),
    type: 'vmess',
    server,
    port: clampPort(payload.port, 443),
    uuid: String(payload.id || '').trim(),
    alterId: Number.parseInt(String(payload.aid == null ? 0 : payload.aid), 10) || 0,
    cipher: String(payload.scy || 'auto').trim() || 'auto',
    tls: tls === 'tls' || tls === 'reality' || tls === '1' || tls === 'true',
    sni: String(payload.sni || payload.host || '').trim(),
    insecure: truthy(payload.verify_cert === false ? '1' : payload.allowinsecure),
    alpn: splitList(payload.alpn),
    fingerprint: String(payload.fp || '').trim(),
    network,
    path: String(payload.path || '').trim(),
    host: String(payload.host || '').trim(),
    serviceName: String(payload.path || '').trim(),
    headerType,
    udp: true,
  }
  if (node.uuid === '') return { ok: false, error: 'vmess 缺少 uuid' }
  if (network === 'ws' && node.path === '') node.path = '/'
  return { ok: true, node }
}

function parseVless(rest) {
  const { body, name } = splitFragment(rest)
  const { body: noQuery, query } = splitQuery(body)
  const authority = splitAuthority(noQuery)
  if (authority.host === '') return { ok: false, error: 'vless 缺少服务器地址' }
  const security = firstValue(query, ['security']).toLowerCase()
  const network = (firstValue(query, ['type']) || 'tcp').toLowerCase()
  const node = {
    name: name || `${authority.host}:${authority.port}`,
    type: 'vless',
    server: authority.host,
    port: clampPort(authority.port, 443),
    uuid: safeDecode(authority.userinfo).trim(),
    flow: firstValue(query, ['flow']),
    tls: security === 'tls' || security === 'reality' || security === 'xtls',
    reality: security === 'reality',
    sni: firstValue(query, ['sni', 'peer', 'servername']),
    insecure: truthy(firstValue(query, ['allowinsecure', 'insecure', 'skip-cert-verify'])),
    alpn: splitList(firstValue(query, ['alpn'])),
    fingerprint: firstValue(query, ['fp', 'fingerprint']),
    realityPublicKey: firstValue(query, ['pbk', 'publickey', 'public_key']),
    realityShortId: firstValue(query, ['sid', 'shortid', 'short_id']),
    network,
    path: firstValue(query, ['path']),
    host: firstValue(query, ['host']),
    serviceName: firstValue(query, ['servicename', 'service_name']),
    headerType: (firstValue(query, ['headertype']) || 'none').toLowerCase(),
    udp: true,
  }
  if (node.uuid === '') return { ok: false, error: 'vless 缺少 uuid' }
  if (node.network === 'ws' && node.path === '') node.path = '/'
  return { ok: true, node }
}

function parseTrojan(rest) {
  const { body, name } = splitFragment(rest)
  const { body: noQuery, query } = splitQuery(body)
  const authority = splitAuthority(noQuery)
  if (authority.host === '') return { ok: false, error: 'trojan 缺少服务器地址' }
  const network = (firstValue(query, ['type']) || 'tcp').toLowerCase()
  const node = {
    name: name || `${authority.host}:${authority.port}`,
    type: 'trojan',
    server: authority.host,
    port: clampPort(authority.port, 443),
    password: safeDecode(authority.userinfo),
    tls: true,
    sni: firstValue(query, ['sni', 'peer', 'servername']),
    insecure: truthy(firstValue(query, ['allowinsecure', 'insecure', 'skip-cert-verify'])),
    alpn: splitList(firstValue(query, ['alpn'])),
    fingerprint: firstValue(query, ['fp', 'fingerprint']),
    network,
    path: firstValue(query, ['path']),
    host: firstValue(query, ['host']),
    serviceName: firstValue(query, ['servicename', 'service_name']),
    headerType: (firstValue(query, ['headertype']) || 'none').toLowerCase(),
    udp: true,
  }
  if (node.password === '') return { ok: false, error: 'trojan 缺少密码' }
  if (node.network === 'ws' && node.path === '') node.path = '/'
  return { ok: true, node }
}

/**
 * ss:// 有三种历史写法，全部收下：
 *   ss://base64(method:password)@host:port#tag   （SIP002）
 *   ss://base64(method:password@host:port)#tag   （旧式，整段编码）
 *   ss://method:password@host:port#tag           （明文）
 */
function parseShadowsocks(rest) {
  const { body, name } = splitFragment(rest)
  const { body: noQuery, query } = splitQuery(body)
  let method = ''
  let password = ''
  let host = ''
  let port = ''

  if (noQuery.includes('@')) {
    const authority = splitAuthority(noQuery)
    host = authority.host
    port = authority.port
    const credentials = authority.userinfo
    const decoded = credentials.includes(':') ? safeDecode(credentials) : decodeBase64(credentials)
    if (decoded === '') return { ok: false, error: 'ss 凭证无法解码' }
    const colon = decoded.indexOf(':')
    if (colon < 0) return { ok: false, error: 'ss 凭证缺少方法或密码' }
    method = decoded.slice(0, colon).trim()
    password = decoded.slice(colon + 1)
  } else {
    const decoded = decodeBase64(noQuery)
    if (decoded === '') return { ok: false, error: 'ss 载荷不是合法 base64' }
    const at = decoded.lastIndexOf('@')
    if (at < 0) return { ok: false, error: 'ss 载荷缺少服务器' }
    const credentials = decoded.slice(0, at)
    const colon = credentials.indexOf(':')
    if (colon < 0) return { ok: false, error: 'ss 凭证缺少方法或密码' }
    method = credentials.slice(0, colon).trim()
    password = credentials.slice(colon + 1)
    const authority = splitAuthority(decoded.slice(at + 1))
    host = authority.host
    port = authority.port
  }

  if (host === '') return { ok: false, error: 'ss 缺少服务器地址' }
  if (method === '') return { ok: false, error: 'ss 缺少加密方法' }
  const plugin = firstValue(query, ['plugin'])
  const node = {
    name: name || `${host}:${port}`,
    type: 'ss',
    server: host,
    port: clampPort(port, 8388),
    method,
    password,
    plugin: plugin === '' ? '' : plugin,
    pluginOpts: firstValue(query, ['plugin-opts', 'pluginopts']),
    udp: true,
  }
  return { ok: true, node }
}

function parseHysteria2(rest) {
  const { body, name } = splitFragment(rest)
  const { body: noQuery, query } = splitQuery(body)
  const authority = splitAuthority(noQuery)
  if (authority.host === '') return { ok: false, error: 'hysteria2 缺少服务器地址' }
  const obfs = firstValue(query, ['obfs'])
  const node = {
    name: name || `${authority.host}:${authority.port}`,
    type: 'hysteria2',
    server: authority.host,
    port: clampPort(authority.port, 443),
    password: safeDecode(authority.userinfo),
    tls: true,
    sni: firstValue(query, ['sni', 'peer']),
    insecure: truthy(firstValue(query, ['insecure', 'allowinsecure', 'skip-cert-verify'])),
    alpn: splitList(firstValue(query, ['alpn'])),
    obfs: obfs === '' || obfs === 'none' ? '' : obfs,
    obfsPassword: firstValue(query, ['obfs-password', 'obfspassword', 'obfs_password']),
    up: firstValue(query, ['up', 'upmbps']),
    down: firstValue(query, ['down', 'downmbps']),
    udp: true,
  }
  if (node.password === '') return { ok: false, error: 'hysteria2 缺少密码' }
  return { ok: true, node }
}

function parseTuic(rest) {
  const { body, name } = splitFragment(rest)
  const { body: noQuery, query } = splitQuery(body)
  const authority = splitAuthority(noQuery)
  if (authority.host === '') return { ok: false, error: 'tuic 缺少服务器地址' }
  const credentials = safeDecode(authority.userinfo)
  const colon = credentials.indexOf(':')
  const uuid = colon < 0 ? credentials : credentials.slice(0, colon)
  const password = colon < 0 ? '' : credentials.slice(colon + 1)
  const node = {
    name: name || `${authority.host}:${authority.port}`,
    type: 'tuic',
    server: authority.host,
    port: clampPort(authority.port, 443),
    uuid,
    password,
    tls: true,
    sni: firstValue(query, ['sni', 'peer']),
    insecure: truthy(firstValue(query, ['allow_insecure', 'insecure', 'skip-cert-verify'])),
    alpn: splitList(firstValue(query, ['alpn'])),
    congestionControl: firstValue(query, ['congestion_control', 'congestion-control']) || 'bbr',
    udpRelayMode: firstValue(query, ['udp_relay_mode', 'udp-relay-mode']),
    udp: true,
  }
  if (node.uuid === '') return { ok: false, error: 'tuic 缺少 uuid' }
  return { ok: true, node }
}

function parseAnytls(rest) {
  const { body, name } = splitFragment(rest)
  const { body: noQuery, query } = splitQuery(body)
  const authority = splitAuthority(noQuery)
  if (authority.host === '') return { ok: false, error: 'anytls 缺少服务器地址' }
  const node = {
    name: name || `${authority.host}:${authority.port}`,
    type: 'anytls',
    server: authority.host,
    port: clampPort(authority.port, 443),
    password: safeDecode(authority.userinfo),
    tls: true,
    sni: firstValue(query, ['sni', 'peer', 'servername']),
    insecure: truthy(firstValue(query, ['insecure', 'allowinsecure', 'skip-cert-verify'])),
    alpn: splitList(firstValue(query, ['alpn'])),
    fingerprint: firstValue(query, ['fp', 'fingerprint']),
    udp: true,
  }
  if (node.password === '') return { ok: false, error: 'anytls 缺少密码' }
  return { ok: true, node }
}

function parseSocks(rest) {  const { body, name } = splitFragment(rest)
  const { body: noQuery } = splitQuery(body)
  const authority = splitAuthority(noQuery)
  if (authority.host === '') return { ok: false, error: 'socks 缺少服务器地址' }
  const credentials = safeDecode(authority.userinfo)
  const colon = credentials.indexOf(':')
  return {
    ok: true,
    node: {
      name: name || `${authority.host}:${authority.port}`,
      type: 'socks',
      server: authority.host,
      port: clampPort(authority.port, 1080),
      username: colon < 0 ? credentials : credentials.slice(0, colon),
      password: colon < 0 ? '' : credentials.slice(colon + 1),
      udp: true,
    },
  }
}

function parseHttp(rest, secure) {
  const { body, name } = splitFragment(rest)
  const { body: noQuery } = splitQuery(body)
  const authority = splitAuthority(noQuery)
  if (authority.host === '') return { ok: false, error: 'http 缺少服务器地址' }
  const credentials = safeDecode(authority.userinfo)
  const colon = credentials.indexOf(':')
  return {
    ok: true,
    node: {
      name: name || `${authority.host}:${authority.port}`,
      type: 'http',
      server: authority.host,
      port: clampPort(authority.port, secure ? 443 : 80),
      username: colon < 0 ? credentials : credentials.slice(0, colon),
      password: colon < 0 ? '' : credentials.slice(colon + 1),
      tls: secure,
      sni: secure ? authority.host : '',
      udp: false,
    },
  }
}

/* ------------------------------------------------------------ 内核表示 */

/**
 * 这个节点的传输层。
 *
 * 三种网络形态在 sing-box 里各有一套结构，且字段名和 URI 里的完全不一样：
 * ws 的 host 要走 headers.Host，grpc 的服务名要放 service_name，http 的
 * 伪装主机和路径又各是一套。URI 里缺省是 tcp，此时不该输出 transport ——
 * sing-box 见到空的 transport 对象会报错，而不是当成默认值。
 */
function singboxTransport(node) {
  const network = String(node.network || 'tcp').toLowerCase()
  if (network === 'ws' || network === 'websocket') {
    const transport = { type: 'ws' }
    if (node.path) transport.path = node.path
    if (node.host) transport.headers = { Host: node.host }
    // ws 默认走 80/443，早先的客户端还会带 max_early_data 提速；
    // 订阅里没写就不编造，交给内核用默认值。
    if (node.maxEarlyData) transport.max_early_data = Number(node.maxEarlyData) || 0
    if (node.earlyDataHeaderName) transport.early_data_header_name = node.earlyDataHeaderName
    return transport
  }
  if (network === 'grpc') {
    const transport = { type: 'grpc' }
    if (node.serviceName) transport.service_name = node.serviceName
    return transport
  }
  if (network === 'h2' || network === 'http') {
    const transport = { type: 'http' }
    if (node.host) transport.host = [node.host]
    if (node.path) transport.path = node.path
    return transport
  }
  if (network === 'httpupgrade') {
    const transport = { type: 'httpupgrade' }
    if (node.host) transport.host = node.host
    if (node.path) transport.path = node.path
    return transport
  }
  return undefined
}

/**
 * 这个节点的 TLS 配置。
 *
 * reality 是 tls 的子对象而不是平级字段 —— 写成平级会被内核忽略，症状是
 * 「握手看起来成功、实际连不上」。utls 同理，fingerprint 必须嵌在 utls 里。
 */
function singboxTls(node) {
  if (!node.tls) return undefined
  const tls = { enabled: true }
  if (node.sni) tls.server_name = node.sni
  if (node.insecure) tls.insecure = true
  if (Array.isArray(node.alpn) && node.alpn.length > 0) tls.alpn = node.alpn.slice()
  if (node.fingerprint) tls.utls = { enabled: true, fingerprint: node.fingerprint }
  if (node.reality && node.realityPublicKey) {
    tls.reality = { enabled: true, public_key: node.realityPublicKey }
    if (node.realityShortId) tls.reality.short_id = node.realityShortId
  }
  return tls
}

/** 中间描述 → sing-box 的 outbound 对象。 */
export function toSingboxOutbound(node, index = 0) {
  const tag = node.name || `${node.type}-${index + 1}`
  const base = { tag, server: node.server, server_port: node.port }
  const transport = singboxTransport(node)
  const tls = singboxTls(node)
  switch (node.type) {
    case 'vmess': {
      const outbound = {
        type: 'vmess',
        ...base,
        uuid: node.uuid,
        security: node.cipher || 'auto',
        alter_id: node.alterId || 0,
      }
      if (transport) outbound.transport = transport
      if (tls) outbound.tls = tls
      return outbound
    }
    case 'vless': {
      const outbound = { type: 'vless', ...base, uuid: node.uuid }
      if (node.flow) outbound.flow = node.flow
      if (transport) outbound.transport = transport
      if (tls) outbound.tls = tls
      return outbound
    }
    case 'trojan': {
      const outbound = { type: 'trojan', ...base, password: node.password }
      if (transport) outbound.transport = transport
      outbound.tls = tls || { enabled: true }
      return outbound
    }
    case 'ss': {
      const outbound = { type: 'shadowsocks', ...base, method: node.method, password: node.password }
      if (node.plugin) {
        const parts = String(node.pluginOpts || '').split(';').filter((item) => item !== '')
        const options = {}
        for (const part of parts) {
          const eq = part.indexOf('=')
          if (eq < 0) options[part] = true
          else options[part.slice(0, eq)] = part.slice(eq + 1)
        }
        outbound.plugin = node.plugin
        if (Object.keys(options).length > 0) outbound.plugin_opts = options
      }
      return outbound
    }
    case 'hysteria2': {
      const outbound = { type: 'hysteria2', ...base, password: node.password }
      outbound.tls = tls || { enabled: true }
      if (node.obfs) outbound.obfs = { type: node.obfs, password: node.obfsPassword || '' }
      if (node.up) outbound.up_mbps = Number.parseInt(node.up, 10) || undefined
      if (node.down) outbound.down_mbps = Number.parseInt(node.down, 10) || undefined
      return outbound
    }
    case 'tuic': {
      const outbound = {
        type: 'tuic',
        ...base,
        uuid: node.uuid,
        password: node.password,
        congestion_control: node.congestionControl || 'bbr',
      }
      if (node.udpRelayMode) outbound.udp_relay_mode = node.udpRelayMode
      outbound.tls = tls || { enabled: true }
      return outbound
    }
    case 'anytls': {
      const outbound = { type: 'anytls', ...base, password: node.password }
      outbound.tls = tls || { enabled: true }
      return outbound
    }
    case 'socks':
      return {
        type: 'socks',
        ...base,
        version: '5',
        ...(node.username ? { username: node.username } : {}),
        ...(node.password ? { password: node.password } : {}),
      }
    case 'http': {
      const outbound = {
        type: 'http',
        ...base,
        ...(node.username ? { username: node.username } : {}),
        ...(node.password ? { password: node.password } : {}),
      }
      if (tls) outbound.tls = tls
      return outbound
    }
    default:
      return { type: 'direct', tag }
  }
}

/**
 * 一段文本里可能是：每行一个 URI、一个 base64 包着多行 URI、
 * 或者带注释的节点列表。全部展开成节点数组。
 * @returns {{nodes: object[], skipped: Array<{line: string, error: string}>}}
 */
export function parseNodeList(text) {
  const raw = String(text == null ? '' : text)
  const lines = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    lines.push(trimmed)
  }
  // 整段是一个 base64 块（订阅常见形态）：解开后再走一遍。
  if (lines.length === 1 && !lines[0].includes('://')) {
    const decoded = decodeBase64(lines[0])
    if (decoded.includes('://')) {
      return parseNodeList(decoded)
    }
  }
  const nodes = []
  const skipped = []
  for (const line of lines) {
    if (!line.includes('://')) {
      // 单行 base64 也可能包着多个节点。
      const decoded = decodeBase64(line)
      if (decoded.includes('://')) {
        const nested = parseNodeList(decoded)
        nodes.push(...nested.nodes)
        skipped.push(...nested.skipped)
        continue
      }
      skipped.push({ line: line.slice(0, 120), error: '不是节点 URI' })
      continue
    }
    const result = parseNodeUri(line)
    if (result.ok) nodes.push(result.node)
    else skipped.push({ line: line.slice(0, 120), error: result.error })
  }
  return { nodes, skipped }
}

/** UI 上显示的一行摘要。 */
export function describeNode(node) {
  return {
    name: node.name,
    type: node.type,
    server: node.server,
    port: node.port,
    tls: Boolean(node.tls),
    network: node.network || 'tcp',
  }
}
