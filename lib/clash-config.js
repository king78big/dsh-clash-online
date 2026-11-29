/**
 * Top-level surgery on a Clash / Mihomo YAML document.
 *
 * The plugin never rewrites a user's configuration: it keeps the file's own
 * text verbatim and replaces only the handful of top-level keys that must not
 * collide with the plugin's own ports and controller (mixed-port, mode,
 * secret, external-controller, …). Everything nested inside stays untouched,
 * which is what keeps unusual YAML — flow mappings, anchors, block scalars —
 * working without a full parser.
 */

const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]|$)/

/**
 * Split a document into its top-level keys while preserving the original text.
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
    // A key at column 0 that is not a comment or list item starts a new block.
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

/** Render one value as a YAML scalar / flow collection, always valid at top level. */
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
 * Return `text` with the given top-level keys replaced (or appended).
 * @param {string} text the original document
 * @param {Record<string, unknown>} overrides key → value; `undefined` removes the key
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
    // Drop the captured value lines: the following indented lines belonged to the old value.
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

/** A readable one-line summary of what a configuration contains, for the UI. */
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
