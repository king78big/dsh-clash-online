/**
 * 极简 Clash / Mihomo REST 客户端。
 *
 * Mihomo 的 External Controller 讲 HTTP。实际有三种方式能到它：
 * TCP 监听、HTTPS 监听，或者 —— 在 Windows 上，也是 Clash Verge Rev、
 * Mihomo Party、FlClash 真正的暴露方式 —— 把一个 HTTP 请求写进命名管道。
 * 三种最后都落到这里。
 *
 * 只暴露读取路径和 UI 用到的那几个改动。本模块里没有任何地方
 * 会写宿主客户端的配置文件。
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import net from 'node:net'

const DEFAULT_TIMEOUT = 6000

class Transport {
  constructor() {
    this.kind = 'http'
  }

  close() {}
}

class TcpTransport extends Transport {
  constructor({ host, port, secure = false }) {
    super()
    this.kind = secure ? 'https' : 'http'
    this.host = host
    this.port = port
    this.secure = secure
  }

  send({ path, method = 'GET', headers = {}, body, timeout = DEFAULT_TIMEOUT, signal }) {
    return new Promise((resolve, reject) => {
      const request = (this.secure ? httpsRequest : httpRequest)({
        host: this.host,
        port: this.port,
        path,
        method,
        timeout,
        headers: { Accept: 'application/json', ...headers },
        rejectUnauthorized: false,
        signal,
      }, (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => resolve({
          status: response.statusCode || 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        }))
        response.on('error', reject)
      })
      request.on('timeout', () => {
        request.destroy(new Error(`timeout after ${timeout} ms`))
      })
      request.on('error', reject)
      if (body !== undefined) request.write(body)
      request.end()
    })
  }
}

/** 命名管道上的 HTTP：请求行、头、正文直接写进套接字。 */
class PipeTransport extends Transport {
  constructor({ pipe, timeout = DEFAULT_TIMEOUT }) {
    super()
    this.kind = 'pipe'
    this.pipe = pipe
    this.timeout = timeout
  }

  send({ path, method = 'GET', headers = {}, body, timeout = this.timeout, signal }) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
      const lines = [
        `${method} ${path} HTTP/1.1`,
        'Host: localhost',
        'Accept: application/json',
        'Connection: close',
      ]
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
      if (payload) lines.push(`Content-Length: ${payload.length}`)
      const head = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8')

      const socket = net.connect(this.pipe)
      const timer = setTimeout(() => {
        socket.destroy(new Error(`timeout after ${timeout} ms`))
      }, timeout)
      const chunks = []
      let aborted = false
      const onAbort = () => {
        aborted = true
        socket.destroy(new Error('aborted'))
      }
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer)
          reject(new Error('aborted'))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      socket.on('connect', () => {
        socket.write(head)
        if (payload) socket.write(payload)
      })
      socket.on('data', (chunk) => chunks.push(chunk))
      socket.on('end', () => {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        const raw = Buffer.concat(chunks)
        const separator = raw.indexOf('\r\n\r\n')
        if (separator < 0) {
          reject(new Error(aborted ? 'aborted' : 'malformed response from the named pipe'))
          return
        }
        const headText = raw.subarray(0, separator).toString('utf8')
        let bodyBuffer = raw.subarray(separator + 4)
        const statusLine = headText.split('\r\n')[0] || ''
        const status = Number(statusLine.split(' ')[1] || 0)
        const responseHeaders = {}
        for (const line of headText.split('\r\n').slice(1)) {
          const colon = line.indexOf(':')
          if (colon < 0) continue
          responseHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
        }
        if (String(responseHeaders['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
          bodyBuffer = dechunk(bodyBuffer)
        }
        resolve({ status, headers: responseHeaders, body: bodyBuffer })
      })
      socket.on('error', (error) => {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        reject(error)
      })
    })
  }
}

function dechunk(buffer) {
  const parts = []
  let offset = 0
  while (offset < buffer.length) {
    const lineEnd = buffer.indexOf('\r\n', offset)
    if (lineEnd < 0) break
    const size = Number.parseInt(buffer.subarray(offset, lineEnd).toString('utf8').trim(), 16)
    if (!Number.isFinite(size) || size <= 0) break
    parts.push(buffer.subarray(lineEnd + 2, lineEnd + 2 + size))
    offset = lineEnd + 2 + size + 2
  }
  return Buffer.concat(parts)
}

export class ClashApiError extends Error {
  constructor(message, { status, code } = {}) {
    super(message)
    this.name = 'ClashApiError'
    this.status = status
    this.code = code
  }
}

export class ClashApi {
  /**
 * @param {object} options
 * @param {'http'|'https'|'pipe'} options.transport
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {string} [options.pipe]
 * @param {string} [options.secret] 接口密钥；只作为 bearer 头发送
 */
  constructor(options) {
    this.transport = options.transport === 'pipe'
      ? new PipeTransport({ pipe: options.pipe, timeout: options.timeout })
      : new TcpTransport({ host: options.host || '127.0.0.1', port: options.port, secure: options.transport === 'https' })
    this.secret = options.secret || ''
    this.describe = options.describe || ''
    this.closed = false
  }

  #headers(extra = {}) {
    const headers = { ...extra }
    // // 密钥只出现在这个头里，永远不进日志。
    if (this.secret) headers.Authorization = `Bearer ${this.secret}`
    return headers
  }

  async call(path, { method = 'GET', body, timeout = DEFAULT_TIMEOUT, signal } = {}) {
    if (this.closed) throw new ClashApiError('the connection is closed')
    const headers = this.#headers(body === undefined ? {} : { 'Content-Type': 'application/json' })
    let response
    try {
      response = await this.transport.send({
        path,
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeout,
        signal,
      })
    } catch (error) {
      const reason = error && error.message ? error.message : String(error)
      const how = this.transport.kind === 'pipe' ? `named pipe ${this.transport.pipe}` : `${this.transport.kind}://${this.transport.host}:${this.transport.port}`
      throw new ClashApiError(`cannot reach the controller over ${how}: ${reason}`, { code: 'unreachable' })
    }
    const text = response.body.toString('utf8')
    if (response.status === 401 || response.status === 403) {
      throw new ClashApiError('the controller rejected the API secret (HTTP 401)', { status: response.status, code: 'unauthorized' })
    }
    if (response.status >= 400) {
      throw new ClashApiError(`the controller answered HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`, {
        status: response.status,
        code: 'http',
      })
    }
    if (text.trim() === '') return null
    try {
      return JSON.parse(text)
    } catch {
      throw new ClashApiError('the controller answered something that is not JSON', { status: response.status, code: 'parse' })
    }
  }

  /**
 * 读一个 Server-Sent Events 端点，把每个 JSON 帧交给 `onFrame`。
 * `/traffic`、`/memory`、`/logs` 都是流：用普通 GET 读它们永远不会结束，
 * 所以实时控制台在这里读。
 * @returns {Promise<void>} 流结束时 resolve
 */
  stream(path, onFrame, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (this.transport.kind === 'pipe') {
        reject(new ClashApiError('live streams need an HTTP controller endpoint, not a named pipe', { code: 'unsupported' }))
        return
      }
      const target = this.transport
      const request = (target.secure ? httpsRequest : httpRequest)({
        host: target.host,
        port: target.port,
        path,
        method: 'GET',
        headers: this.#headers({ Accept: 'text/event-stream' }),
        rejectUnauthorized: false,
        signal,
      }, (response) => {
        if ((response.statusCode || 0) >= 400) {
          response.resume()
          reject(new ClashApiError(`the controller answered HTTP ${response.statusCode}`, { status: response.statusCode, code: 'http' }))
          return
        }
        response.setEncoding('utf8')
        let buffer = ''
        response.on('data', (chunk) => {
          buffer += chunk
          let index = buffer.indexOf('\n')
          while (index >= 0) {
            const line = buffer.slice(0, index).trim()
            buffer = buffer.slice(index + 1)
            if (line.startsWith('data:')) {
              const payload = line.slice(5).trim()
              if (payload !== '') {
                try {
                  onFrame(JSON.parse(payload))
                } catch {
                  // // 控制台读不懂的帧直接跳过，而不是关掉整条流。
                }
              }
            }
            index = buffer.indexOf('\n')
          }
        })
        response.on('end', resolve)
        response.on('error', reject)
      })
      request.on('error', reject)
      request.end()
    })
  }

  close() {
    this.closed = true
    this.transport.close()
  }

  version() {
    return this.call('/version')
  }

  configs() {
    return this.call('/configs')
  }

  proxies() {
    return this.call('/proxies')
  }

  providers() {
    return this.call('/providers/proxies')
  }

  rules() {
    return this.call('/rules')
  }

  connections() {
    return this.call('/connections')
  }

  /** 切换一个代理组的选中项。 */
  select(group, name) {
    return this.call(`/proxies/${encodeURIComponent(group)}`, {
      method: 'PUT',
      body: { name },
    })
  }

  /** 把整个控制器在规则、全局、直连之间切换。 */
  setMode(mode) {
    return this.call('/configs', { method: 'PATCH', body: { mode } })
  }

  /** 测一个节点或一个组的延迟；控制器回的是测出来的毫秒数。 */
  delay(name, { url, timeout = 5000 } = {}) {
    const target = url || 'https://www.gstatic.com/generate_healthy'
    return this.call(`/proxies/${encodeURIComponent(name)}/delay?timeout=${timeout}&url=${encodeURIComponent(target)}`, {
      timeout: timeout + 4000,
    })
  }

  /** 测一个 provider 下的全部节点；返回 名称 → 延迟 的映射。 */
  groupDelay(group, { url, timeout = 5000 } = {}) {
    const target = url || 'https://www.gstatic.com/generate_healthy'
    return this.call(`/group/${encodeURIComponent(group)}/delay?timeout=${timeout}&url=${encodeURIComponent(target)}`, {
      timeout: timeout + 15000,
    })
  }

  /**
 * 让控制器从磁盘加载一份配置文件。
 *
 * 路径是必需的：空路径会让内核退回它的启动文件，从而悄悄保留旧配置。
 * 这里只用来把内核指向本插件已经写好的文件，从不用来写文件。
 */
  reload(path) {
    const target = typeof path === 'string' ? path : ''
    if (target === '') throw new Error('reload needs the configuration file to load')
    return this.call('/configs?force=true', { method: 'PUT', body: { path: target } })
  }

  /** 关掉控制器正在代理的所有活动连接。 */
  closeConnections() {
    return this.call('/connections', { method: 'DELETE' })
  }
}

/**
 * 探测一个候选端点，并描述是谁回答的。
 * @returns {Promise<{ok: true, version: string, meta: boolean} | {ok: false, error: string, code: string}>}
 */
export async function probeEndpoint(candidate, { secret = '', timeout = 3500 } = {}) {
  const api = new ClashApi({
    transport: candidate.transport || (candidate.pipe ? 'pipe' : candidate.secure ? 'https' : 'http'),
    host: candidate.host,
    port: candidate.port,
    pipe: candidate.pipe,
    secret,
    timeout,
  })
  try {
    const version = await api.call('/version', { timeout })
    const text = version && typeof version === 'object' ? String(version.version || '') : ''
    return { ok: true, version: text, meta: Boolean(version && version.meta), premium: Boolean(version && version.premium) }
  } catch (error) {
    return {
      ok: false,
      error: error && error.message ? error.message : String(error),
      code: (error && error.code) || 'unknown',
    }
  }
}
