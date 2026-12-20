/**
 * 把一份 Clash 文档（或一串节点）渲染成 sing-box 的 JSON 配置。
 *
 * sing-box 的 `check` 能过而 `run` 当场 FATAL 的情况在这个文件里踩过三次，
 * 所以下面的形状都是照着 1.14 的实际行为写的，不是照文档抄的：
 *
 *   1. `dns.servers[]` 的旧写法（`{address: "https://..."}`）在 1.12 弃用、
 *      1.14 移除，只认 `{type, server}`。
 *   2. `route.default_domain_resolver` 是必填，缺了直接拒绝启动。
 *   3. DNS 服务器自己若是域名（DoH），必须有 `domain_resolver` 指向一个
 *      能解析它的服务器，否则报 "missing domain resolver for domain server address"。
 *   4. `detour: "direct"` 指向一个空的 direct 出站会报 "detour to an empty
 *      direct outbound makes no sense"，所以 detour 只在真有代理出站时才写。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { toSingboxOutbound } from './node-uri.js'
import { isPrivateGeoip, ruleSetTagFor, ruleSetSpec } from './rulesets.js'

/**
 * Clash 的内置出口名 → sing-box 的 tag。
 *
 * Clash 订阅里写的是大写的 `DIRECT`/`REJECT`，而 sing-box 的 tag 是小写的
 * `direct`/`block`。不做这个映射，`GEOIP,CN,DIRECT` 会因为「出口不存在」
 * 被整条丢掉 —— 国内流量于是全走代理，是用户立刻能感觉到的错误。
 */
const BUILTIN_OUTBOUNDS = {
  DIRECT: 'direct',
  REJECT: 'block',
  'REJECT-DROP': 'block',
  PASS: 'direct',
  COMPATIBLE: 'direct',
}

/** 把规则里写的出口名解析成真实存在的 tag；不存在时返回 ''。 */
function resolveOutbound(name, knownTags) {
  const text = String(name == null ? '' : name).trim()
  if (text === '') return ''
  if (knownTags.has(text)) return text
  const mapped = BUILTIN_OUTBOUNDS[text.toUpperCase()]
  if (mapped !== undefined && knownTags.has(mapped)) return mapped
  return ''
}

/**
 * Clash 的规则类型 → sing-box 的 route rule 片段。
 *
 * @param {string} rule Clash 规则原文
 * @param {Set<string>} available 本地真正存在、可以引用的规则集 tag
 * @param {Set<string>} knownTags 配置里真实存在的出口 tag
 */
function convertRule(rule, available, knownTags) {
  const text = String(rule || '').trim()
  if (text === '') return null
  const comma = text.indexOf(',')
  if (comma < 0) return null
  const type = text.slice(0, comma).trim().toUpperCase()
  const rest = text.slice(comma + 1)
  const parts = rest.split(',').map((item) => item.trim())
  const target = parts[parts.length - 1]
  const values = parts.slice(0, -1)

  if (type === 'MATCH' || type === 'FINAL') {
    return { final: target }
  }
  // 出口名先解析：解析不出来就整条丢掉，而不是把 Clash 的大写名原样写进
  // sing-box 配置（内核会因为 tag 不存在而拒绝启动）。
  const outbound = resolveOutbound(target, knownTags)
  if (outbound === '') return null
  const base = { outbound }
  switch (type) {
    case 'DOMAIN':
      return { ...base, domain: values }
    case 'DOMAIN-SUFFIX':
      return { ...base, domain_suffix: values }
    case 'DOMAIN-KEYWORD':
      return { ...base, domain_keyword: values }
    case 'DOMAIN-REGEX':
      return { ...base, domain_regex: values }
    case 'IP-CIDR':
    case 'IP-CIDR6':
      return { ...base, ip_cidr: values }
    case 'GEOIP': {
      // 1.12 移除了内置 geoip 字段，只能走 rule_set。
      //
      // 但「内网地址」不需要规则集：sing-box 自带 `ip_is_private`，而
      // sing-geoip 仓库里也确实没有 private 分类（只有国家码）。所以
      // `GEOIP,PRIVATE,DIRECT` 翻成一条内置规则，一个文件都不用下。
      const privateValues = values.filter((value) => isPrivateGeoip(value))
      if (privateValues.length > 0) return { ...base, ip_is_private: true }
      const tags = values.map((value) => ruleSetTagFor('geoip', value)).filter((tag) => tag !== '' && available.has(tag))
      if (tags.length === 0) return null
      return { ...base, rule_set: tags }
    }
    case 'GEOSITE': {
      const tags = values.map((value) => ruleSetTagFor('geosite', value)).filter((tag) => tag !== '' && available.has(tag))
      if (tags.length === 0) return null
      return { ...base, rule_set: tags }
    }
    case 'SRC-IP-CIDR':
      return { ...base, source_ip_cidr: values }
    case 'SRC-PORT':
      return { ...base, source_port: values.map((item) => Number.parseInt(item, 10)).filter(Number.isFinite) }
    case 'DST-PORT':
      return { ...base, port: values.map((item) => Number.parseInt(item, 10)).filter(Number.isFinite) }
    case 'PROCESS-NAME':
      return { ...base, process_name: values }
    case 'PROCESS-PATH':
      return { ...base, process_path: values }
    case 'NETWORK':
      return { ...base, network: values.map((item) => item.toLowerCase()) }
    case 'PROTOCOL':
      return { ...base, protocol: values.map((item) => item.toLowerCase()) }
    default:
      // RULE-SET / AND / OR / NOT 之类需要 provider 或嵌套表达式，
      // 这里跳过而不是翻译成一条错的规则 —— 一条错的规则会把流量
      // 送进错的出口，比没有这条规则更糟。
      return null
  }
}

/**
 * 由节点与组渲染 sing-box 配置。
 *
 * @param {object} options
 * @param {Array<object>} options.nodes 中间节点描述（node-uri 的产物）
 * @param {Array<object>} [options.groups] Clash 风格的组定义
 * @param {Array<string>} [options.rules] Clash 风格规则
 * @param {number} options.mixedPort 混合入站端口
 * @param {number} options.controllerPort clash_api 端口
 * @param {string} options.secret clash_api 密钥
 * @param {'rule'|'global'|'direct'} [options.mode]
 * @param {string} [options.logLevel]
 * @returns {object} 可直接 JSON.stringify 的 sing-box 配置
 */
export function renderSingboxConfig(options) {
  const nodes = Array.isArray(options.nodes) ? options.nodes.filter((node) => node && node.server) : []
  const groups = Array.isArray(options.groups) ? options.groups : []
  const rawRules = Array.isArray(options.rules) ? options.rules : []

  const outbounds = []
  const nodeTags = new Set()

  // 节点在前，这样组可以按名字引用它们。
  nodes.forEach((node, index) => {
    const outbound = toSingboxOutbound(node, index)
    // 重名的节点会让 sing-box 直接拒绝启动，所以去重时保留第一个。
    let tag = outbound.tag
    let suffix = 2
    while (nodeTags.has(tag)) {
      tag = `${outbound.tag} #${suffix}`
      suffix += 1
    }
    nodeTags.add(tag)
    outbounds.push({ ...outbound, tag })
  })

  const builtinTags = new Set(['direct', 'block'])
  outbounds.push({ type: 'direct', tag: 'direct' })
  outbounds.push({ type: 'block', tag: 'block' })

  // 组：Clash 的 select/url-test/fallback/load-balance 映射到 sing-box 的
  // selector/urltest。fallback 与 load-balance 在 sing-box 里没有同名类型，
  // 用 urltest 近似 —— 都是「在多条里挑」，只是策略不同。
  const knownTags = new Set([...nodeTags, ...builtinTags])
  const groupTags = new Set()
  const groupOutbounds = []
  for (const group of groups) {
    const name = String(group.name || '').trim()
    if (name === '' || knownTags.has(name)) continue
    const members = Array.isArray(group.proxies) ? group.proxies.map((item) => String(item)).filter((item) => knownTags.has(item)) : []
    if (members.length === 0) continue
    const type = String(group.type || 'select').toLowerCase()
    if (type === 'select') {
      groupOutbounds.push({
        type: 'selector',
        tag: name,
        outbounds: members,
        default: members[0],
      })
    } else {
      groupOutbounds.push({
        type: 'urltest',
        tag: name,
        outbounds: members,
        url: 'https://www.gstatic.com/generate_healthy',
        interval: '5m',
        tolerance: 50,
      })
    }
    groupTags.add(name)
    knownTags.add(name)
  }
  outbounds.push(...groupOutbounds)

  // 规则里的出口名必须是存在的 tag，否则 sing-box 拒绝启动。
  //
  // 规则集只引用本地已有的 .srs：sing-box 的 `type: "remote"` 会在启动阶段
  // 同步下载，下载失败就是整份配置 FATAL —— 国内网络下 GitHub 被重置，
  // 于是内核永远起不来。本地文件缺失时宁可丢掉那条 GEOIP/GEOSITE 规则。
  const ruleSetDir = String(options.ruleSetDir || '')
  // 只认「本地文件确实存在」的规则集。调用方传进来的名单可能是过期的
  // （用户删了缓存、或从没下载成功），而声明一个不存在的文件会让内核
  // 以 `initialize rule-set: open ...: The system cannot find the file` 拒绝启动。
  const availableRuleSets = new Set(
    (Array.isArray(options.ruleSetTags) ? options.ruleSetTags : []).filter((tag) => {
      const spec = ruleSetSpec(tag)
      if (spec === null || ruleSetDir === '') return false
      try {
        return existsSync(join(ruleSetDir, spec.file))
      } catch {
        return false
      }
    }),
  )
  const localPath = (tag) => {
    const spec = ruleSetSpec(tag)
    if (spec === null || ruleSetDir === '') return ''
    return join(ruleSetDir, spec.file)
  }

  const converted = []
  const usedRuleSets = new Set()
  const seenRules = new Set()
  let finalTag = ''
  let skippedRules = 0
  for (const rule of rawRules) {
    const result = convertRule(rule, availableRuleSets, knownTags)
    if (result === null) {
      skippedRules += 1
      continue
    }
    if (result.final !== undefined) {
      finalTag = resolveOutbound(result.final, knownTags)
      // MATCH 翻译成 final 而不是一条规则；解析不出出口才算丢掉。
      if (finalTag === '') skippedRules += 1
      continue
    }
    const { final, ...rest } = result
    // 订阅里常有 `GEOIP,PRIVATE` 与 `GEOIP,LAN` 这类等价写法，
    // 翻译后是同一条规则；去重免得配置里堆一串一模一样的分流条件。
    const key = JSON.stringify(rest)
    if (seenRules.has(key)) continue
    seenRules.add(key)
    if (Array.isArray(rest.rule_set)) {
      for (const tag of rest.rule_set) usedRuleSets.add(tag)
    }
    converted.push(rest)
  }

  // 只声明真正被规则引用到的规则集：多声明一个就等于让内核多校验一个文件，
  // 文件被用户删掉时那份配置又会起不来。
  const declaredRuleSets = []
  for (const tag of usedRuleSets) {
    const spec = ruleSetSpec(tag)
    const file = localPath(tag)
    if (spec === null || file === '') continue
    declaredRuleSets.push({ type: 'local', tag, format: 'binary', path: file })
  }

  // 没有可用规则时，最后一条出口优先选一个组，再退回 direct，
  // 这样内核永远有一个能走通的出口。
  if (finalTag === '') {
    const firstGroup = groupOutbounds.length > 0 ? groupOutbounds[0].tag : ''
    finalTag = firstGroup !== '' ? firstGroup : (nodeTags.size > 0 ? [...nodeTags][0] : 'direct')
  }

  // ---- 每端口固定出口 ------------------------------------------------------
  //
  // Clash 的 `listeners:` 是「一个入站端口绑一个固定出口」，muse2api 这类
  // 「每个账号一个机场节点」的用法就靠它。sing-box 没有 listeners 概念，
  // 等价物是：为每个 listener 起一个独立的 mixed 入站，再在路由最前面加一条
  // 「按入站 tag 匹配 → 指定 outbound」的规则。这条规则必须排在其他分流
  // 规则之前，否则端口上的流量会先被 MATCH 之类送走。
  //
  // 端口非法、撞了 mixedPort/controllerPort、或出口名不存在的 listener 直接
  // 跳过并记进报告 —— 一个坏 listener 不能拖垮整个内核。
  const mixedPort = Number(options.mixedPort) || 7890
  const controllerPort = Number(options.controllerPort) || 9090
  const usedPorts = new Set([mixedPort, controllerPort])
  const inboundTags = new Set(['mixed-in'])
  const egressInbounds = []
  const egressRules = []
  const listenerReport = []
  for (const raw of Array.isArray(options.listeners) ? options.listeners : []) {
    if (!raw || typeof raw !== 'object') continue
    const name = String(raw.name || '').trim() || `egress-${raw.port}`
    const port = Number.parseInt(String(raw.port == null ? '' : raw.port), 10)
    const skip = (reason) => listenerReport.push({ name, port: Number.isFinite(port) ? port : 0, reason })
    if (!Number.isFinite(port) || port <= 0 || port > 65535) { skip('端口无效'); continue }
    if (usedPorts.has(port)) { skip('端口与已有入站冲突'); continue }
    const target = resolveOutbound(raw.proxy, knownTags)
    if (target === '') { skip(`出口不存在：${String(raw.proxy || '')}`); continue }
    const rawType = String(raw.type || 'mixed').toLowerCase()
    const type = rawType === 'socks' || rawType === 'socks5' ? 'socks' : rawType === 'http' ? 'http' : rawType === 'mixed' ? 'mixed' : ''
    if (type === '') { skip(`不支持的入站类型：${rawType}`); continue }
    let tag = name
    let suffix = 2
    while (inboundTags.has(tag)) { tag = `${name} #${suffix}`; suffix += 1 }
    inboundTags.add(tag)
    usedPorts.add(port)
    egressInbounds.push({
      type,
      tag,
      listen: String(raw.listen || '127.0.0.1'),
      listen_port: port,
    })
    egressRules.push({ inbound: [tag], outbound: target })
  }

  const config = {
    log: {
      level: String(options.logLevel || 'info').toLowerCase(),
      timestamp: true,
    },
    dns: {
      servers: [
        // DoH 的域名要靠本地 UDP 解析，所以它必须指回 local。
        { type: 'https', tag: 'dns-remote', server: 'doh.pub', domain_resolver: 'dns-local' },
        { type: 'udp', tag: 'dns-local', server: '223.5.5.5' },
      ],
      final: 'dns-remote',
      strategy: 'prefer_ipv4',
    },
    inbounds: [
      {
        type: 'mixed',
        tag: 'mixed-in',
        listen: '127.0.0.1',
        listen_port: mixedPort,
      },
      ...egressInbounds,
    ],
    // 不再放 `dns` 出站：它在 1.11 弃用、1.13 移除，改由
    // `hijack-dns` 这个规则 action 接手，所以这里只有节点与组。
    outbounds,
    route: {
      rules: [
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        ...egressRules,
        ...converted,
      ],
      ...(declaredRuleSets.length > 0 ? { rule_set: declaredRuleSets } : {}),
      final: finalTag,
      auto_detect_interface: true,
      // 1.14 必填；缺了内核直接拒绝启动。
      default_domain_resolver: 'dns-local',
    },
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${controllerPort}`,
        secret: String(options.secret || ''),
        default_mode: 'rule',
      },
      cache_file: {
        enabled: true,
      },
    },
  }
  skippedCounts.set(config, skippedRules)
  listenerReports.set(config, listenerReport)
  return config
}

/**
 * 渲染结果里「被丢掉的规则条数」。
 *
 * 单独走一个 WeakMap 而不是塞进 config 里：config 会被原样
 * `JSON.stringify` 写进内核配置文件，多一个字段内核就会拒绝启动。
 */
const skippedCounts = new WeakMap()

/** 取某次渲染丢掉了多少条规则。 */
export function skippedRuleCount(config) {
  return skippedCounts.get(config) || 0
}

/**
 * 渲染结果里「被跳过的每端口出口 listener」。
 * 同样是 WeakMap：config 要原样写进内核配置文件，不能多字段。
 */
const listenerReports = new WeakMap()

/** 取某次渲染里被跳过的 listener 及原因。 */
export function skippedListeners(config) {
  return listenerReports.get(config) || []
}

/**
 * 从一份 Clash 文档直接渲染 sing-box 配置。
 * @param {object} clash parseClashDocument 的结果
 * @param {object} options 其余渲染参数
 */
export function renderFromClash(clash, options) {
  const nodes = []
  for (const proxy of clash.proxies) {
    const node = clashProxyToNode(proxy)
    if (node) nodes.push(node)
  }
  return {
    config: renderSingboxConfig({
      ...options,
      nodes,
      groups: clash.groups,
      rules: clash.rules,
    }),
    nodeCount: nodes.length,
    skipped: clash.proxies.length - nodes.length,
  }
}

/**
 * 一个 Clash proxy 字典 → 中间节点描述。
 *
 * 订阅里绝大多数节点本来就是 Clash 形状，所以这条路径要尽量无损：
 * 两个内核的字段差异全部在这里抹平，而不是让 sing-box 的渲染器去猜。
 */
export function clashProxyToNode(proxy) {
  if (!proxy || typeof proxy !== 'object') return null
  const type = String(proxy.type || '').toLowerCase()
  const server = String(proxy.server || '').trim()
  const port = Number.parseInt(String(proxy.port == null ? '' : proxy.port), 10)
  if (server === '' || !Number.isFinite(port)) return null
  const name = String(proxy.name || `${server}:${port}`)
  const network = String(proxy.network || 'tcp').toLowerCase()
  const wsOpts = proxy['ws-opts'] && typeof proxy['ws-opts'] === 'object' ? proxy['ws-opts'] : {}
  const grpcOpts = proxy['grpc-opts'] && typeof proxy['grpc-opts'] === 'object' ? proxy['grpc-opts'] : {}
  const h2Opts = proxy['h2-opts'] && typeof proxy['h2-opts'] === 'object' ? proxy['h2-opts'] : {}
  const httpOpts = proxy['http-opts'] && typeof proxy['http-opts'] === 'object' ? proxy['http-opts'] : {}
  const realityOpts = proxy['reality-opts'] && typeof proxy['reality-opts'] === 'object' ? proxy['reality-opts'] : {}
  const wsHeaders = wsOpts.headers && typeof wsOpts.headers === 'object' ? wsOpts.headers : {}
  const host = String(wsHeaders.Host || wsHeaders.host || (Array.isArray(h2Opts.host) ? h2Opts.host[0] : h2Opts.host) || '')
  const path = String(wsOpts.path || h2Opts.path || (Array.isArray(httpOpts.path) ? httpOpts.path[0] : httpOpts.path) || '')

  const base = {
    name,
    type,
    server,
    port,
    network,
    host,
    path,
    serviceName: String(grpcOpts['grpc-service-name'] || ''),
    tls: Boolean(proxy.tls),
    sni: String(proxy.servername || proxy.sni || ''),
    insecure: Boolean(proxy['skip-cert-verify']),
    alpn: Array.isArray(proxy.alpn) ? proxy.alpn.map((item) => String(item)) : [],
    fingerprint: String(proxy['client-fingerprint'] || ''),
    reality: Object.keys(realityOpts).length > 0,
    realityPublicKey: String(realityOpts['public-key'] || ''),
    realityShortId: String(realityOpts['short-id'] || ''),
    udp: proxy.udp !== false,
  }

  switch (type) {
    case 'vmess':
      return { ...base, uuid: String(proxy.uuid || ''), alterId: Number.parseInt(String(proxy.alterId == null ? 0 : proxy.alterId), 10) || 0, cipher: String(proxy.cipher || 'auto') }
    case 'vless':
      return { ...base, uuid: String(proxy.uuid || ''), flow: String(proxy.flow || '') }
    case 'trojan':
      return { ...base, password: String(proxy.password || ''), tls: true }
    case 'ss':
    case 'shadowsocks':
      return { ...base, type: 'ss', method: String(proxy.cipher || proxy.method || ''), password: String(proxy.password || '') }
    case 'hysteria2':
    case 'hy2': {
      const obfs = proxy.obfs
      return {
        ...base,
        type: 'hysteria2',
        password: String(proxy.password || proxy.auth || ''),
        tls: true,
        obfs: typeof obfs === 'string' ? obfs : String((obfs && obfs.type) || ''),
        obfsPassword: String((obfs && obfs.password) || proxy['obfs-password'] || ''),
        up: String(proxy.up || ''),
        down: String(proxy.down || ''),
      }
    }
    case 'tuic':
      return {
        ...base,
        uuid: String(proxy.uuid || ''),
        password: String(proxy.password || ''),
        tls: true,
        congestionControl: String(proxy['congestion-controller'] || 'bbr'),
        udpRelayMode: String(proxy['udp-relay-mode'] || ''),
      }
    case 'anytls':
      return {
        ...base,
        type: 'anytls',
        password: String(proxy.password || ''),
        tls: true,
        sni: String(proxy.sni || proxy.servername || ''),
      }
    case 'socks5':
    case 'socks':
      return { ...base, type: 'socks', username: String(proxy.username || ''), password: String(proxy.password || '') }
    case 'http':
      return { ...base, type: 'http', username: String(proxy.username || ''), password: String(proxy.password || '') }
    default:
      // 不认识的协议不硬塞：sing-box 会因为未知 outbound 类型拒绝整份配置，
      // 一个节点的问题会拖垮整个内核。
      return null
  }
}
