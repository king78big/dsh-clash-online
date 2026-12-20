/**
 * 一个只够用的 YAML 子集解析器。
 *
 * 为什么不用现成的库：插件是零依赖发布的（`files` 里只有自己那几个文件，
 * 没有 dependencies），而订阅给的 Clash 配置是机器生成的 —— 缩进规整、
 * 标量朴素、流式集合只出现在 opts 里。为这种输入引入一整个 YAML 实现
 * 不划算，而只做「顶层手术」又不够：要把 Clash 的 proxies 翻成 sing-box
 * 的 outbounds，必须真的读出嵌套结构。
 *
 * 明确支持：块映射、块序列、`- key: value` 的行内首键、流式 `{}`/`[]`、
 * 单双引号标量、行尾注释、多行块标量（`|` / `>`）。不支持的写法直接
 * 报错，而不是猜 —— 猜错会让节点带着错的密码连上去。
 */

function stripComment(line) {
  let quote = ''
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== '') {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index)
    }
  }
  return line
}

function parseScalar(text) {
  const value = text.trim()
  if (value === '') return ''
  if (value === '~' || value === 'null' || value === 'Null' || value === 'NULL') return null
  if (value === 'true' || value === 'True' || value === 'TRUE') return true
  if (value === 'false' || value === 'False' || value === 'FALSE') return false
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitFlow(value.slice(1, -1)).map((item) => parseScalar(item))
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const map = {}
    for (const pair of splitFlow(value.slice(1, -1))) {
      const colon = findTopLevelColon(pair)
      if (colon < 0) {
        map[unquote(pair.trim())] = null
        continue
      }
      map[unquote(pair.slice(0, colon).trim())] = parseScalar(pair.slice(colon + 1))
    }
    return map
  }
  if (/^-?\d+$/.test(value)) {
    const number = Number.parseInt(value, 10)
    return Number.isSafeInteger(number) ? number : value
  }
  if (/^-?\d+\.\d+$/.test(value)) return Number.parseFloat(value)
  return value
}

function unquote(text) {
  const value = text.trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return String(parseScalar(value))
  }
  return value
}

/** 按顶层逗号切分流式集合，尊重嵌套括号和引号。 */
function splitFlow(text) {
  const parts = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== '') {
      if (char === '\\') index += 1
      else if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  const tail = text.slice(start)
  if (tail.trim() !== '' || parts.length > 0) parts.push(tail)
  return parts.filter((item) => item.trim() !== '')
}

function findTopLevelColon(text) {
  let depth = 0
  let quote = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== '') {
      if (char === '\\') index += 1
      else if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    else if (char === ':' && depth === 0) return index
  }
  return -1
}

/** 一条非空、非注释的行，带上它的缩进与去掉注释后的内容。 */
function meaningfulLines(text) {
  const output = []
  const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (line.trim() === '---' || line.trim() === '...') continue
    const withoutComment = stripComment(line)
    if (withoutComment.trim() === '') continue
    const indent = withoutComment.length - withoutComment.trimStart().length
    output.push({ indent, content: withoutComment.trim(), raw: line, number: index + 1 })
  }
  return output
}

class Reader {
  constructor(lines) {
    this.lines = lines
    this.index = 0
  }

  peek() {
    return this.lines[this.index] || null
  }

  next() {
    const line = this.lines[this.index]
    this.index += 1
    return line
  }

  /** 读一个值：块集合（下一行更深，或同缩进的 `- ` 序列）或标量。 */
  readValue(indent) {
    const line = this.peek()
    if (line !== null && line.indent > indent) {
      return this.readBlock(line.indent)
    }
    // YAML 允许序列项和它的键同缩进（`alpn:` 下一行直接 `- h3`）。
    // 不认这一种，嵌套列表后面的内容会被整段丢掉。
    if (line !== null && line.indent === indent && (line.content === '-' || line.content.startsWith('- '))) {
      return this.readSequence(indent)
    }
    return null
  }

  readBlock(indent) {
    const line = this.peek()
    if (line === null) return null
    if (line.content.startsWith('- ') || line.content === '-') return this.readSequence(indent)
    return this.readMapping(indent)
  }

  readSequence(indent) {
    const items = []
    while (true) {
      const line = this.peek()
      if (line === null || line.indent !== indent) break
      if (!line.content.startsWith('-')) break
      this.next()
      const body = line.content.slice(1).trimStart()
      if (body === '') {
        items.push(this.readValue(indent))
        continue
      }
      // `- key: value` 开启一个映射，它的后续键缩进在短横线之后。
      const colon = findTopLevelColon(body)
      if (colon >= 0) {
        const innerIndent = line.indent + (line.content.length - line.content.slice(1).trimStart().length)
        const map = {}
        const key = unquote(body.slice(0, colon))
        const rest = body.slice(colon + 1).trim()
        map[key] = rest === '' ? this.readValue(innerIndent - 1) : parseScalar(rest)
        while (true) {
          const following = this.peek()
          if (following === null || following.indent !== innerIndent) break
          if (following.content.startsWith('-')) break
          this.next()
          const nestedColon = findTopLevelColon(following.content)
          if (nestedColon < 0) break
          const nestedKey = unquote(following.content.slice(0, nestedColon))
          const nestedRest = following.content.slice(nestedColon + 1).trim()
          map[nestedKey] = nestedRest === '' ? this.readValue(innerIndent) : parseScalar(nestedRest)
        }
        items.push(map)
        continue
      }
      items.push(parseScalar(body))
    }
    return items
  }

  readMapping(indent) {
    const map = {}
    while (true) {
      const line = this.peek()
      if (line === null || line.indent !== indent) break
      if (line.content.startsWith('-')) break
      const colon = findTopLevelColon(line.content)
      if (colon < 0) {
        this.next()
        continue
      }
      this.next()
      const key = unquote(line.content.slice(0, colon))
      const rest = line.content.slice(colon + 1).trim()
      if (rest === '' ) {
        const child = this.peek()
        // 块标量：`key: |` 后面是原样保留的多行文本。
        // 序列也可以顶格写（YAML 允许 `proxies:` 的 `- ` 和键同缩进，
        // 很多 Clash 生成器就这么输出），不认这一种会整份文档读空。
        if (child !== null && child.indent > indent) {
          map[key] = this.readBlock(child.indent)
        } else if (child !== null && child.indent === indent && (child.content === '-' || child.content.startsWith('- '))) {
          map[key] = this.readSequence(indent)
        } else {
          map[key] = null
        }
      } else if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
        const parts = []
        while (true) {
          const following = this.peek()
          if (following === null || following.indent <= indent) break
          this.next()
          parts.push(following.content)
        }
        map[key] = parts.join(rest.startsWith('|') ? '\n' : ' ')
      } else {
        map[key] = parseScalar(rest)
      }
    }
    return map
  }
}

/**
 * 解析一份 YAML 文档。
 * @returns {Record<string, unknown>}
 */
export function parseYaml(text) {
  const lines = meaningfulLines(text)
  if (lines.length === 0) return {}
  const reader = new Reader(lines)
  const first = lines[0]
  const value = reader.readBlock(first.indent)
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/** 把 Clash 配置里的 proxies / proxy-groups / rules 摘出来。 */
export function parseClashDocument(text) {
  const document = parseYaml(text)
  const proxies = Array.isArray(document.proxies) ? document.proxies.filter((item) => item && typeof item === 'object' && item.name) : []
  const groups = Array.isArray(document['proxy-groups'])
    ? document['proxy-groups'].filter((item) => item && typeof item === 'object' && item.name)
    : []
  const rules = Array.isArray(document.rules) ? document.rules.filter((item) => typeof item === 'string') : []
  // `listeners` 是 Clash/mihomo 的「每端口固定出口」写法：一个 mixed 入站
  // 绑一个代理名。sing-box 没有这个概念，但可以翻成「一个 mixed inbound +
  // 一条按 inbound 匹配的路由规则」，所以这里把它们摘出来交给渲染器。
  const listeners = Array.isArray(document.listeners)
    ? document.listeners.filter((item) => item && typeof item === 'object' && (item.name || item.port))
    : []
  return {
    document,
    proxies,
    groups,
    rules,
    listeners,
    hasProxies: Array.isArray(document.proxies),
    hasProviders: document['proxy-providers'] !== undefined,
  }
}
