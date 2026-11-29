/**
 * Minimal Clash / Mihomo REST client.
 *
 * Mihomo's External Controller speaks HTTP. Three transports reach it in
 * practice: a TCP listener, an HTTPS listener, or — on Windows, and the way
 * Clash Verge Rev, Mihomo Party, and FlClash actually expose it — an HTTP
 * request written over a named pipe. All three end up here.
 *
 * Only read paths and the small set of mutations the UI offers are exposed.
 * Nothing in this module writes the host client's configuration file.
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

/** HTTP over a named pipe: the request line, headers, and body go straight down the socket. */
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
   * @param {string} [options.secret] the API secret; sent only as a bearer header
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
    // The secret never appears outside this header, and is never logged.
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
   * Read a Server-Sent Events endpoint and hand each JSON frame to `onFrame`.
   * `/traffic`, `/memory`, and `/logs` are streams: reading them with a plain
   * GET never completes, so a live console reads them here.
   * @returns {Promise<void>} resolves when the stream ends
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
                  // A frame the console cannot read is skipped rather than closing the stream.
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

  /** Switch one proxy group's selection. */
  select(group, name) {
    return this.call(`/proxies/${encodeURIComponent(group)}`, {
      method: 'PUT',
      body: { name },
    })
  }

  /** Switch the whole controller between rule, global, and direct. */
  setMode(mode) {
    return this.call('/configs', { method: 'PATCH', body: { mode } })
  }

  /** Latency test of one node or group; the controller answers with the measured delay. */
  delay(name, { url, timeout = 5000 } = {}) {
    const target = url || 'https://www.gstatic.com/generate_healthy'
    return this.call(`/proxies/${encodeURIComponent(name)}/delay?timeout=${timeout}&url=${encodeURIComponent(target)}`, {
      timeout: timeout + 4000,
    })
  }

  /** Test every node in one provider; returned as a name → delay map. */
  groupDelay(group, { url, timeout = 5000 } = {}) {
    const target = url || 'https://www.gstatic.com/generate_healthy'
    return this.call(`/group/${encodeURIComponent(group)}/delay?timeout=${timeout}&url=${encodeURIComponent(target)}`, {
      timeout: timeout + 15000,
    })
  }

  /**
   * Ask the controller to load a configuration file from disk.
   *
   * The path is required: an empty path makes the kernel fall back to its
   * startup file, which silently keeps the old profile. Never used to write
   * the file, only to point the kernel at what this plugin already wrote.
   */
  reload(path) {
    const target = typeof path === 'string' ? path : ''
    if (target === '') throw new Error('reload needs the configuration file to load')
    return this.call('/configs?force=true', { method: 'PUT', body: { path: target } })
  }

  /** Close every live connection the controller is proxying. */
  closeConnections() {
    return this.call('/connections', { method: 'DELETE' })
  }
}

/**
 * Probe one candidate endpoint and describe what answered.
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
