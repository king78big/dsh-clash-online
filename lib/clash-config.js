/**
 * 对 Clash / Mihomo YAML 文档做顶层手术。
 *
 * 插件从不重写用户的配置：它把文件自身的文本原样保留，只替换那几个
 * 绝不能和插件自己端口与控制器冲突的顶层键（mixed-port、mode、
 * secret、external-controller 等）。里面嵌套的一切都不动，
 * 这正是奇特 YAML —— 流式映射、锚点、块标量 —— 不上完整解析器
 * 也能继续工作的原因。
 */

const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]|$)/

/**
 * 把文档拆成顶层键，同时保留原始文本。
 * @returns {{preamble: string[], entries: Array<{key: string, lines: string[]}>}}
 */
export function splitTopLevel(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
  const preamble = []
  const entries = []
  let current = null
  for (const line of lines) {
    if (line.startsWith('---') || line.startsWith('...')) {
      if (current === null) preamble.push(line)
      else current.lines.push(line)
      continue
    }
    const match = line.match(KEY_LINE)
    // // 第 0 列开始、既不是注释也不是列表项的键，开启一个新的块。
    if (match && !/^\s/.test(line)) {
      current = { key: match[1], lines: [line] }
      entries.push(current)
      continue
    }
    if (current === null) preamble.push(line)
    else current.lines.push(line)
  }
  return { preamble, entries }
}

export function hasKey(text, key) {
  return splitTopLevel(text).entries.some((entry) => entry.key === key)
}

/** 把一个值渲染成 YAML 标量 / 流式集合，在顶层永远合法。 */
export function renderValue(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => renderValue(item)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const body = Object.entries(value)
      .map(([key, item]) => `${key}: ${renderValue(item)}`)
      .join(', ')
    return `{${body}}`
  }
  const text = String(value)
  if (text === '' || /^[\s]|[\s]$|^[-?:,[\]{}#&*!|>'"%@`]|: |\s#|^(true|false|null|~|[-+]?\d+(\.\d+)?)$/i.test(text)) {
    return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return text
}

/**
 * 返回把指定顶层键替换（或追加）之后的 `text`。
 * @param {string} text 原始文档
 * @param {Record<string, unknown>} overrides 键 → 值；`undefined` 表示删掉这个键
 */
export function applyOverrides(text, overrides) {
  const { preamble, entries } = splitTopLevel(text)
  const output = []
  for (const line of preamble) output.push(line)
  const keys = new Set(Object.keys(overrides))
  for (const entry of entries) {
    if (!keys.has(entry.key)) {
      output.push(...entry.lines)
      continue
    }
    const value = overrides[entry.key]
    if (value === undefined) continue
    output.push(`${entry.key}: ${renderValue(value)}`)
    // // 丢掉捕获到的值行：后面那些缩进行属于旧值。
    for (const line of entry.lines.slice(1)) {
      if (line.trim() === '' || /^\s/.test(line) || line.trimStart().startsWith('#')) continue
      output.push(line)
    }
  }
  const present = new Set(entries.map((entry) => entry.key))
  const missing = []
  for (const [key, value] of Object.entries(overrides)) {
    if (present.has(key) || value === undefined) continue
    missing.push(`${key}: ${renderValue(value)}`)
  }
  if (missing.length > 0) {
    if (output.length > 0 && output[output.length - 1].trim() !== '') output.push('')
    output.push('# --- managed by dsh-proxy ---')
    output.push(...missing)
  }
  return `${output.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}

/** 给 UI 看的、一份配置里有什么的一行摘要。 */
export function describeConfig(text) {
  const { entries } = splitTopLevel(text)
  const keys = new Set(entries.map((entry) => entry.key))
  const count = (key) => {
    const entry = entries.find((item) => item.key === key)
    if (!entry) return 0
    return entry.lines.filter((line) => /^\s*-\s/.test(line)).length
  }
  const providers = () => {
    const entry = entries.find((item) => item.key === 'proxy-providers')
    return entry ? entry.lines.filter((line) => /^\s{2}[A-Za-z0-9_.-]+:[ \t]*$/.test(line)).length : 0
  }
  return {
    proxies: count('proxies'),
    proxyGroups: count('proxy-groups'),
    rules: count('rules'),
    providers: providers(),
    hasTun: keys.has('tun'),
    mode: (() => {
      const entry = entries.find((item) => item.key === 'mode')
      return entry ? entry.lines[0].split(':')[1].trim() : ''
    })(),
  }
}
