/**
 * Find a Clash-family client that is already running on this machine.
 *
 * Discovery is read-only. It looks at listening sockets owned by known client
 * processes, at named pipes those clients publish, and at the configuration
 * files they write for themselves — reading the controller address and the
 * pipe name a client chose, never changing either.
 */

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { probeEndpoint } from './clash-api.js'

/** Client executables, matched case-insensitively against the process name. */
const KNOWN_CLIENTS = [
  { match: /^clash-verge/i, name: 'Clash Verge Rev' },
  { match: /^verge-mihomo/i, name: 'Mihomo (Clash Verge Rev core)' },
  { match: /^flclash/i, name: 'FlClash' },
  { match: /^mihomo-party|^mihomo_party/i, name: 'Mihomo Party' },
  { match: /^clash-meta|^clash\.meta/i, name: 'Clash Meta' },
  { match: /^clash-nyanpasu|^nyanpasu/i, name: 'Clash Nyanpasu' },
  { match: /^clashN/i, name: 'Clash Nyanpasu' },
  { match: /^mihomo$/i, name: 'Mihomo' },
  { match: /^clash$/i, name: 'Clash' },
  { match: /^hiddify/i, name: 'Hiddify' },
  { match: /^karing/i, name: 'Karing' },
]

/** Foreign controller ports worth trying when no candidate is found by other means. */
const COMMON_CONTROLLER_PORTS = [9090, 9097, 9091, 6170, 20172, 6756, 9099, 65353]

function clientName(processName) {
  for (const entry of KNOWN_CLIENTS) if (entry.match.test(processName)) return entry.name
  return ''
}

/** Run a command and resolve its stdout, or an empty string when it is unavailable. */
function run(command, args, timeout = 6000) {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        resolve(error ? '' : String(stdout || ''))
      })
    } catch {
      resolve('')
    }
  })
}

/** Listening TCP sockets with their owning process, per platform. */
async function listeningSockets() {
  const rows = []
  if (process.platform === 'win32') {
    const text = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command',
      'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ' +
        'Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress',
    ])
    if (text.trim() === '') return rows
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return rows
    }
    for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
      rows.push({
        address: String(row.LocalAddress || ''),
        port: Number(row.LocalPort) || 0,
        pid: Number(row.OwningProcess) || 0,
      })
    }
    return rows
  }
  const text = await run('sh', ['-c', 'netstat -an -p tcp 2>/dev/null | grep -i listen || true'])
  for (const line of text.split('\n')) {
    const match = line.match(/(\S+)[.:](\d+)\s/)
    if (!match) continue
    rows.push({ address: match[1], port: Number(match[2]) || 0, pid: 0 })
  }
  return rows
}

/** One process row per pid, with its executable name and path. */
async function processTable() {
  const table = new Map()
  if (process.platform === 'win32') {
    const text = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command',
      'Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path } | ' +
        'Select-Object Id,ProcessName,Path | ConvertTo-Json -Compress',
    ])
    if (text.trim() === '') return table
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return table
    }
    for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
      const pid = Number(row.Id) || 0
      if (pid === 0) continue
      table.set(pid, { pid, name: String(row.ProcessName || ''), path: String(row.Path || '') })
    }
    return table
  }
  const text = await run('sh', ['-c', 'ps -eo pid=,comm=,args= 2>/dev/null || true'])
  for (const line of text.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\S+)\s*(.*)$/)
    if (!match) continue
    table.set(Number(match[1]), { pid: Number(match[1]), name: match[2], path: match[3] })
  }
  return table
}

/** Named pipes that look like a Clash-family controller. Windows only. */
function pipeCandidates() {
  if (process.platform !== 'win32') return []
  let names = []
  try {
    names = readdirSync('\\\\.\\pipe\\')
  } catch {
    return []
  }
  return names
    .filter((name) => /mihomo|clash|verge|flclash|party/i.test(name) && !/service|lock|instance/i.test(name))
    .map((name) => ({ pipe: `\\\\.\\pipe\\${name}`, label: name }))
}

/** Configuration files a running client writes for itself, grouped per client. */
function configLocations() {
  const home = homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const locations = []
  const push = (client, file) => {
    if (file) locations.push({ client, file })
  }
  if (process.platform === 'win32') {
    const verge = join(appData, 'io.github.clash-verge-rev.clash-verge-rev')
    push('Clash Verge Rev', join(verge, 'config.yaml'))
    push('Clash Verge Rev', join(verge, 'clash-verge.yaml'))
    const vergeAlpha = join(appData, 'io.github.clash-verge-rev.clash-verge-rev-alpha')
    push('Clash Verge Rev', join(vergeAlpha, 'config.yaml'))
    push('Mihomo Party', join(appData, 'mihomo-party', 'config.yaml'))
    push('Mihomo Party', join(appData, 'io.github.mihomo-party.mihomo-party', 'config.yaml'))
    push('FlClash', join(appData, 'FlClash', 'config.yaml'))
    push('FlClash', join(localAppData, 'FlClash', 'config.yaml'))
    push('Clash Nyanpasu', join(appData, 'moe.elaina.clash.nyanpasu', 'config.yaml'))
    push('Hiddify', join(appData, 'hiddify', 'config.json'))
    push('Karing', join(appData, 'karing', 'config.json'))
    for (const name of ['clash-verge', 'mihomo-party', 'flclash']) {
      push(name, join(home, '.config', name, 'config.yaml'))
    }
  } else {
    push('Mihomo Party', join(home, '.config', 'mihomo-party', 'config.yaml'))
    push('Clash Verge Rev', join(home, '.config', 'clash-verge', 'config.yaml'))
    push('Clash Verge Rev', join(home, '.local', 'share', 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'))
    push('FlClash', join(home, '.config', 'FlClash', 'config.yaml'))
    push('mihomo', join(home, '.config', 'mihomo', 'config.yaml'))
  }
  return locations.filter((entry) => existsSync(entry.file))
}

/**
 * Read the controller address a client wrote for itself.
 * The secret is read to answer `secretFound` only; it is returned so a caller
 * can try it, never so it can be shown.
 */
function readControllerConfig(file) {
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const pick = (key) => {
    const match = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'))
    if (!match) return ''
    return match[1].trim().replace(/^['"]|['"]$/g, '')
  }
  const controller = pick('external-controller')
  const pipe = pick('external-controller-pipe')
  const secret = pick('secret')
  const mixedPort = Number(pick('mixed-port')) || 0
  const socksPort = Number(pick('socks-port')) || 0
  const httpPort = Number(pick('port')) || 0
  const mode = pick('mode')
  return { controller, pipe, secret, mixedPort, socksPort, httpPort, mode }
}

function parseControllerAddress(text) {
  if (!text) return null
  const trimmed = text.replace(/^https?:\/\//, '')
  const [host, portText] = trimmed.split(':')
  const port = Number(portText)
  if (!host || !Number.isInteger(port)) return null
  return { host: host === '0.0.0.0' || host === '*' ? '127.0.0.1' : host, port }
}

/**
 * Discover candidate controllers and verify each one.
 *
 * The candidates are ordered by how specific the evidence is: a controller
 * named in a client's own config file, then a pipe the client published, then
 * a listening port owned by a client process, then the common default ports.
 *
 * @returns {Promise<{clients: object[], candidates: object[], pipes: object[], configs: object[], notes: string[]}>}
 */
export async function discover({ extraSecrets = [], timeout = 2500 } = {}) {
  const notes = []
  const [sockets, processes] = await Promise.all([listeningSockets(), processTable()])
  const configs = configLocations().map((entry) => {
    const parsed = readControllerConfig(entry.file)
    return { ...entry, ...parsed }
  })

  const clientsByPid = new Map()
  for (const [pid, info] of processes) {
    if (clientName(info.name) === '') continue
    clientsByPid.set(pid, {
      pid,
      process: info.name,
      path: info.path,
      client: clientName(info.name),
      ports: [],
    })
  }
  for (const socket of sockets) {
    const client = clientsByPid.get(socket.pid)
    if (client === undefined) continue
    if (socket.port > 0) client.ports.push(socket.port)
  }
  const clients = [...clientsByPid.values()].map((client) => ({
    ...client,
    ports: [...new Set(client.ports)].sort((a, b) => a - b),
  }))

  /** @type {object[]} */
  const candidates = []
  const seen = new Set()
  const add = (candidate) => {
    const key = candidate.pipe ? `pipe:${candidate.pipe}` : `tcp:${candidate.host}:${candidate.port}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ ...candidate, key })
  }

  for (const config of configs) {
    if (config.controller) {
      const address = parseControllerAddress(config.controller)
      if (address) {
        add({
          transport: 'http',
          host: address.host,
          port: address.port,
          label: `${config.client} controller`,
          source: `config:${config.file}`,
          client: config.client,
          secrets: [config.secret].filter(Boolean),
          ports: { mixed: config.mixedPort, socks: config.socksPort, http: config.httpPort },
        })
      }
    }
    if (config.pipe) {
      add({
        transport: 'pipe',
        pipe: config.pipe,
        label: `${config.client} named pipe`,
        source: `config:${config.file}`,
        client: config.client,
        secrets: [config.secret].filter(Boolean),
        ports: { mixed: config.mixedPort, socks: config.socksPort, http: config.httpPort },
      })
    }
  }

  for (const pipe of pipeCandidates()) {
    add({
      transport: 'pipe',
      pipe: pipe.pipe,
      label: pipe.label,
      source: 'pipe-scan',
      client: '',
      secrets: [],
      ports: {},
    })
  }

  for (const client of clients) {
    for (const port of client.ports) {
      add({
        transport: 'http',
        host: '127.0.0.1',
        port,
        label: `${client.client} ${port}`,
        source: 'process-port',
        client: client.client,
        secrets: [],
        ports: {},
      })
    }
  }

  const knownPorts = new Set(candidates.filter((item) => item.transport === 'http').map((item) => item.port))
  const clientPorts = new Set(clients.flatMap((client) => client.ports))
  for (const port of COMMON_CONTROLLER_PORTS) {
    if (knownPorts.has(port) || clientPorts.has(port)) continue
    add({
      transport: 'http',
      host: '127.0.0.1',
      port,
      label: `127.0.0.1:${port}`,
      source: 'default-port',
      client: '',
      secrets: [],
      ports: {},
    })
  }

  const secrets = [...new Set([...extraSecrets.filter((item) => typeof item === 'string' && item !== '')])]
  const results = []
  for (const candidate of candidates.slice(0, 24)) {
    const attemptSecrets = [...new Set([...candidate.secrets, ...secrets, ''])]
    let answered = null
    let lastError = null
    for (const secret of attemptSecrets) {
      const probe = await probeEndpoint(candidate, { secret, timeout })
      if (probe.ok) {
        answered = { secret, probe }
        break
      }
      lastError = probe
      if (probe.code === 'unauthorized') continue
    }
    results.push({
      key: candidate.key,
      transport: candidate.transport,
      host: candidate.host || '',
      port: candidate.port || 0,
      pipe: candidate.pipe || '',
      label: candidate.label,
      source: candidate.source,
      client: candidate.client,
      ports: candidate.ports,
      reachable: answered !== null,
      version: answered ? answered.probe.version : '',
      meta: answered ? answered.probe.meta : false,
      // The secret that worked, so a one-click attach can use it. It is
      // returned to the plugin's own UI only, never rendered or logged.
      secret: answered ? answered.secret : '',
      error: answered === null && lastError ? lastError.error : '',
      errorCode: answered === null && lastError ? lastError.code : '',
    })
  }

  if (clients.length === 0) {
    notes.push('No running Clash-family client was found. Start one, or use the built-in kernel mode.')
  } else if (!results.some((item) => item.reachable)) {
    notes.push('A client is running but its External Controller does not answer. Enable the controller / API in that client, or attach manually.')
  }

  return {
    clients,
    candidates: results,
    pipes: pipeCandidates().map((item) => item.pipe),
    configs: configs.map((item) => ({
      client: item.client,
      file: item.file,
      controller: item.controller || '',
      pipe: item.pipe || '',
      mode: item.mode || '',
      mixedPort: item.mixedPort || 0,
    })),
    notes,
    scannedAt: Date.now(),
  }
}
