/**
 * 订阅 / 配置的本地转换。
 *
 * 一个订阅可能长成两种样子，而 sing-box 只认它自己的 JSON：
 *
 *   Clash YAML   —— 有 proxies / proxy-groups / rules 三块结构化内容
 *   节点 URI 列表 —— vmess:// vless:// ss:// 之类，或整段 base64 包着它们
 *
 * 所以「原始文档」是唯一的事实来源，配置在启动时才渲染成 sing-box JSON。
 * 同一份订阅因此只有一份副本，不会出现「导入后改了原文、配置却还是旧的」。
 *
 * 转换全部在本机内存里完成：不调用任何云端订阅转换服务，节点密码与 UUID
 * 不会因为「转一下格式」而离开这台机器。唯一的网络请求是抓订阅本身和它
 * 自带的 provider —— 那是用户本来就在连的服务器。
 */

import { parseClashDocument } from './clash-parse.js'
import { parseNodeList } from './node-uri.js'
import { renderSingboxConfig, clashProxyToNode, skippedRuleCount, skippedListeners } from './singbox-config.js'

/**
 * 判断一份文档是什么。
 * @returns {'clash'|'nodes'|'unknown'}
 */
export function detectProfileKind(text) {
  const raw = String(text == null ? '' : text).trim()
  if (raw === '') return 'unknown'
  // Clash 文档的判据是顶层键，而不是「有没有 proxies:」—— 只带
  // proxy-providers 的订阅同样是 Clash 文档，mihomo 能直接跑。
  if (/^proxies\s*:/m.test(raw) || /^proxy-providers\s*:/m.test(raw) || /^proxy-groups\s*:/m.test(raw)) {
    return 'clash'
  }
  if (raw.includes('://')) return 'nodes'
  // 整段 base64 包着节点列表，也是订阅的常见形态。
  const decoded = parseNodeList(raw)
  if (decoded.nodes.length > 0) return 'nodes'
  return 'unknown'
}

/**
 * 把一份文档读成中间表示：节点 + 组 + 规则。
 *
 * provider 交给调用方去抓 —— 这个函数是纯的，不联网，所以它可以在
 * 任何地方被调用而不会悄悄发出请求。
 */
export function profileToModel(text, { providers = {} } = {}) {
  const kind = detectProfileKind(text)
  if (kind === 'clash') {
    const clash = parseClashDocument(text)
    const nodes = []
    const skipped = []
    for (const proxy of clash.proxies) {
      const node = clashProxyToNode(proxy)
      if (node) nodes.push(node)
      else skipped.push({ name: String(proxy && proxy.name), error: '不支持的协议' })
    }
    // provider 里的节点同样要并进来，否则用 provider 的订阅转过去会空。
    for (const [name, list] of Object.entries(providers)) {
      for (const proxy of Array.isArray(list) ? list : []) {
        const node = clashProxyToNode(proxy)
        if (node) nodes.push(node)
        else skipped.push({ name: String(proxy && proxy.name), error: `provider ${name} 里有不支持的协议` })
      }
    }
    return {
      kind,
      nodes,
      groups: clash.groups,
      rules: clash.rules,
      listeners: clash.listeners,
      skipped,
      providerNames: Object.keys(providers),
    }
  }
  if (kind === 'nodes') {
    const parsed = parseNodeList(text)
    return {
      kind,
      nodes: parsed.nodes,
      groups: [],
      rules: [],
      listeners: [],
      skipped: parsed.skipped.map((item) => ({ name: item.line, error: item.error })),
      providerNames: [],
    }
  }
  return { kind: 'unknown', nodes: [], groups: [], rules: [], listeners: [], skipped: [], providerNames: [] }
}

/** 这份 Clash 文档里有哪些远程 provider 要抓。 */
export function providerRequests(text) {
  const kind = detectProfileKind(text)
  if (kind !== 'clash') return []
  const { document } = parseClashDocument(text)
  const providers = document['proxy-providers']
  if (!providers || typeof providers !== 'object') return []
  const requests = []
  for (const [name, spec] of Object.entries(providers)) {
    if (!spec || typeof spec !== 'object') continue
    const url = String(spec.url || '')
    if (!/^https?:\/\//i.test(url)) continue
    requests.push({
      name,
      url,
      // provider 常按 UA 给不同格式，所以要带上调用方指定的 UA。
      userAgent: String(spec.header && spec.header['User-Agent'] ? spec.header['User-Agent'] : ''),
      interval: Number(spec.interval) || 0,
    })
  }
  return requests
}

/**
 * 解析 provider 抓回来的内容：可能是 Clash YAML，也可能是节点列表。
 *
 * 两种形态都直接归一化成节点对象，不再绕道 Clash 字典 —— 绕那一圈只是为了
 * 让下游能复用 clashProxyToNode，代价是节点在中间态里丢字段（比如 URI 里的
 * 特有选项），而且解析器升级后旧缓存的行为会跟着变。
 *
 * @returns {{nodes: object[], skipped: Array<{name: string, error: string}>}}
 */
export function parseProviderBody(text) {
  const kind = detectProfileKind(text)
  if (kind === 'clash') {
    const clash = parseClashDocument(text)
    const nodes = []
    const skipped = []
    for (const proxy of clash.proxies) {
      const node = clashProxyToNode(proxy)
      if (node) nodes.push(node)
      else skipped.push({ name: String(proxy && proxy.name), error: '不支持的协议' })
    }
    return { nodes, skipped }
  }
  if (kind === 'nodes') {
    const parsed = parseNodeList(text)
    return {
      nodes: parsed.nodes,
      skipped: parsed.skipped.map((item) => ({ name: item.line, error: item.error })),
    }
  }
  return { nodes: [], skipped: [] }
}

/**
 * 中间表示 → sing-box 配置对象。
 *
 * 返回 `{config, skippedRules}`：被丢掉的规则数要报给 UI，否则用户无法
 * 知道「为什么某条分流没生效」—— 一条被静默丢掉的分流规则，症状是
 * 「流量走了错的地方」，极难反查。
 */
export function renderSingbox(model, options = {}) {
  const config = renderSingboxConfig({
    nodes: model.nodes,
    groups: model.groups,
    rules: model.rules,
    listeners: model.listeners,
    mixedPort: options.mixedPort,
    controllerPort: options.controllerPort,
    secret: options.secret,
    mode: options.mode,
    logLevel: options.logLevel,
    ruleSetDir: options.ruleSetDir,
    ruleSetTags: options.ruleSetTags,
  })
  // 渲染器自己在翻译时数，比「输入条数减输出条数」准：去重、合并、
  // 一条规则翻成多条都会让差值失真。
  return {
    config,
    skippedRules: skippedRuleCount(config),
    skippedListeners: skippedListeners(config),
  }
}

/** UI 用的一行摘要：这份文档能转出什么。 */
export function describeProfile(text) {
  const kind = detectProfileKind(text)
  if (kind === 'clash') {
    const clash = parseClashDocument(text)
    const requests = providerRequests(text)
    return {
      kind,
      proxies: clash.proxies.length,
      groups: clash.groups.length,
      rules: clash.rules.length,
      providers: requests.length,
      providerNames: requests.map((item) => item.name),
    }
  }
  if (kind === 'nodes') {
    const parsed = parseNodeList(text)
    const types = {}
    for (const node of parsed.nodes) types[node.type] = (types[node.type] || 0) + 1
    return {
      kind,
      proxies: parsed.nodes.length,
      groups: 0,
      rules: 0,
      providers: 0,
      types,
      skipped: parsed.skipped.length,
    }
  }
  return { kind: 'unknown', proxies: 0, groups: 0, rules: 0, providers: 0 }
}
