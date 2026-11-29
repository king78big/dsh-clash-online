/**
 * Makes the harness' own Chromium window (the sidebar browser) use the proxy.
 *
 * Two separate network stacks sit inside DeepSeek Harness. The Node side is
 * routed by `dsh-route.js`, which swaps the global undici dispatcher. The
 * sidebar browser is a `<webview>` in the Electron main process and keeps its
 * own Chromium network stack, which that dispatcher never touches.
 *
 * Chromium on Windows reads the WinINET per-connection proxy configuration and
 * nothing else: writing the plain `ProxyServer` registry value is invisible to
 * it, while the `Connections\DefaultConnectionSettings` blob is what it
 * actually parses. That blob is a little-endian record:
 *
 *     u32 version (70) · u32 change counter · u32 flags
 *     then three length-prefixed ASCII strings:
 *       proxy server ("host:port" or "http=…;https=…"), bypass list, PAC URL
 *
 * The original blob is snapshotted before the first write so the previous
 * setting is restored byte for byte when the switch is turned off.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const REGISTRY_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const CONNECTIONS_KEY = `${REGISTRY_KEY}\\Connections`
const BLOB_VERSION = 70
const BLOB_SIZE = 260
/** Bit 0: a proxy is configured. Bit 1: bypass local addresses. */
const FLAG_PROXY = 0x1
const FLAG_BYPASS_LOCAL = 0x2
/** Bit 2: PAC URL. Bit 3: auto-detect. Both would win over a fixed proxy. */
const FLAG_PAC = 0x4
const FLAG_AUTO_DETECT = 0x8

const DEFAULT_BYPASS = 'localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;*.local;<local>'

/** Decode the WinINET connection blob into its fields. */
export function parseBlob(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null
  const version = buffer.readUInt32LE(0)
  const counter = buffer.readUInt32LE(4)
  const flags = buffer.readUInt32LE(8)
  const strings = []
  let offset = 12
  for (let index = 0; index < 3; index += 1) {
    if (offset + 4 > buffer.length) return null
    const length = buffer.readUInt32LE(offset)
    offset += 4
    if (length < 0 || offset + length > buffer.length) return null
    strings.push(buffer.subarray(offset, offset + length).toString('latin1'))
    offset += length
  }
  return { version, counter, flags, proxy: strings[0], bypass: strings[1], autoConfig: strings[2], bytes: buffer.length }
}

/** Build a connection blob with the given proxy. */
export function buildBlob({ proxy, bypass, autoConfig, flags, counter }) {
  const parts = []
  const header = Buffer.alloc(12)
  header.writeUInt32LE(BLOB_VERSION, 0)
  header.writeUInt32LE(Number.isFinite(counter) ? counter >>> 0 : 1, 4)
  header.writeUInt32LE(flags >>> 0, 8)
  parts.push(header)
  for (const text of [proxy, bypass, autoConfig]) {
    const body = Buffer.from(String(text || ''), 'latin1')
    const length = Buffer.alloc(4)
    length.writeUInt32LE(body.length, 0)
    parts.push(length, body)
  }
  const joined = Buffer.concat(parts)
  const padded = Buffer.alloc(Math.max(BLOB_SIZE, joined.length))
  joined.copy(padded, 0)
  return padded
}

function runPowerShell(script) {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 },
  )
  if (result.error) throw new Error(`could not run powershell: ${result.error.message}`)
  if (result.status !== 0) {
    const message = (result.stderr || result.stdout || '').trim()
    throw new Error(message === '' ? `powershell exited with ${result.status}` : message)
  }
  return (result.stdout || '').trim()
}

/** Read the live WinINET configuration. */
export function readSystemProxy() {
  if (process.platform !== 'win32') throw new Error('The built-in browser only needs this on Windows.')
  const script = [
    `$key='${REGISTRY_KEY}'`,
    `$conn='${CONNECTIONS_KEY}'`,
    "$item=Get-ItemProperty -Path $conn -ErrorAction SilentlyContinue",
    'if (-not $item -or -not $item.DefaultConnectionSettings) { Write-Output "NOBLOB"; exit 0 }',
    '$blob=$item.DefaultConnectionSettings',
    '$props=Get-ItemProperty -Path $key -ErrorAction SilentlyContinue',
    'Write-Output ("BLOB=" + [Convert]::ToBase64String($blob))',
    'Write-Output ("ENABLE=" + $props.ProxyEnable)',
    'Write-Output ("SERVER=" + $props.ProxyServer)',
    'Write-Output ("OVERRIDE=" + $props.ProxyOverride)',
    'Write-Output ("PAC=" + $props.AutoConfigURL)',
  ].join('; ')
  const output = runPowerShell(script)
  if (output.includes('NOBLOB')) return { available: false }
  const field = (name) => {
    const match = output.match(new RegExp(`^${name}=(.*)$`, 'm'))
    return match ? match[1] : ''
  }
  const blob = Buffer.from(field('BLOB'), 'base64')
  const parsed = parseBlob(blob)
  return {
    available: parsed !== null,
    blob,
    parsed,
    enable: field('ENABLE') === '1',
    server: field('SERVER'),
    override: field('OVERRIDE'),
    pac: field('PAC'),
  }
}

/** Write a configuration back and make Windows notice immediately. */
export function writeSystemProxy({ blob, proxy, bypass, autoConfig, flags }) {
  const payload = Buffer.from(blob)
  const base64 = payload.toString('base64')
  const enable = (flags & FLAG_PROXY) !== 0 ? 1 : 0
  const script = [
    `$key='${REGISTRY_KEY}'`,
    `$conn='${CONNECTIONS_KEY}'`,
    `$blob=[Convert]::FromBase64String('${base64}')`,
    'New-Item -Path $conn -Force | Out-Null',
    'Set-ItemProperty -Path $conn -Name DefaultConnectionSettings -Value $blob -Type Binary',
    'Set-ItemProperty -Path $conn -Name SavedLegacySettings -Value $blob -Type Binary',
    `Set-ItemProperty -Path $key -Name ProxyEnable -Value ${enable} -Type DWord`,
    `Set-ItemProperty -Path $key -Name ProxyServer -Value '${String(proxy || '').replace(/'/g, "''")}' -Type String`,
    `Set-ItemProperty -Path $key -Name ProxyOverride -Value '${String(bypass || '').replace(/'/g, "''")}' -Type String`,
    autoConfig
      ? `Set-ItemProperty -Path $key -Name AutoConfigURL -Value '${String(autoConfig).replace(/'/g, "''")}' -Type String`
      : 'Remove-ItemProperty -Path $key -Name AutoConfigURL -ErrorAction SilentlyContinue',
    'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public class Wi{ [DllImport("wininet.dll",SetLastError=true)] public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int l); }\'',
    '[void][Wi]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)',
    '[void][Wi]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)',
    "Write-Output 'OK'",
  ].join('; ')
  const output = runPowerShell(script)
  if (!output.includes('OK')) throw new Error('writing the Windows proxy settings did not confirm')
}

/**
 * Owns the on/off cycle: snapshot once, write while the switch is on, put the
 * user's own setting back when it is turned off or the plugin is disposed.
 */
export class SystemProxy {
  constructor(paths) {
    this.paths = paths
    this.snapshotPath = paths.systemProxy || join(paths.base, 'system-proxy.json')
    this.snapshot = null
    this.applied = ''
    this.error = ''
    this.supported = process.platform === 'win32'
  }

  get file() {
    return this.snapshotPath
  }

  /** True when a snapshot exists, i.e. the harness proxy is currently written. */
  get active() {
    return this.applied !== ''
  }

  snapshotInfo() {
    const snap = this.snapshot || this.#readSnapshot()
    if (!snap) return null
    const parsed = parseBlob(Buffer.from(snap.blob, 'base64'))
    return parsed
      ? { enable: snap.enable, proxy: parsed.proxy, bypass: parsed.bypass, autoConfig: parsed.autoConfig, takenAt: snap.takenAt }
      : null
  }

  #readSnapshot() {
    if (!existsSync(this.snapshotPath)) return null
    try {
      const value = JSON.parse(readFileSync(this.snapshotPath, 'utf8'))
      if (value && typeof value.blob === 'string') {
        this.snapshot = value
        return value
      }
    } catch {
      // A corrupt snapshot is treated as absent; the live value is captured again.
    }
    return null
  }

  /** Point the Windows proxy at `proxyUrl` (http://host:port). */
  apply(proxyUrl) {
    if (!this.supported) return { applied: false, error: 'Windows only' }
    const server = String(proxyUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '')
    if (server === '') {
      this.error = 'no proxy address to write'
      return { applied: false, error: this.error }
    }
    try {
      if (this.snapshot === null) this.snapshot = this.#readSnapshot()
      if (this.snapshot === null) {
        const live = readSystemProxy()
        if (!live.available) throw new Error('Windows returned no proxy configuration to snapshot')
        this.snapshot = {
          blob: live.blob.toString('base64'),
          enable: live.enable,
          server: live.server,
          override: live.override,
          pac: live.pac,
          takenAt: Date.now(),
        }
        mkdirSync(dirname(this.snapshotPath), { recursive: true })
        writeFileSync(this.snapshotPath, `${JSON.stringify(this.snapshot, null, 2)}\n`, 'utf8')
      }
      const original = parseBlob(Buffer.from(this.snapshot.blob, 'base64'))
      // A PAC script or auto-detect wins over a fixed proxy, so both are cleared
      // while the switch is on; the snapshot above puts them back afterwards.
      const flags = FLAG_PROXY | FLAG_BYPASS_LOCAL | ((original && original.flags & FLAG_AUTO_DETECT) || 0)
      const bypass = (original && original.bypass) || DEFAULT_BYPASS
      const blob = buildBlob({
        proxy: server,
        bypass,
        autoConfig: '',
        flags,
        counter: ((original && original.counter) || 0) + 1,
      })
      writeSystemProxy({ blob, proxy: server, bypass, autoConfig: '', flags })
      this.applied = server
      this.error = ''
      return { applied: true, error: '' }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
      return { applied: false, error: this.error }
    }
  }

  /** Put the user's own Windows proxy setting back. */
  restore() {
    if (!this.supported) return { restored: false }
    const snap = this.snapshot || this.#readSnapshot()
    if (snap === null) {
      this.applied = ''
      return { restored: false }
    }
    try {
      const original = parseBlob(Buffer.from(snap.blob, 'base64'))
      if (original === null) throw new Error('the saved Windows proxy snapshot cannot be read')
      const blob = buildBlob({
        proxy: original.proxy,
        bypass: original.bypass,
        autoConfig: original.autoConfig,
        flags: original.flags,
        counter: original.counter + 1,
      })
      writeSystemProxy({
        blob,
        proxy: original.proxy,
        bypass: original.bypass,
        autoConfig: original.autoConfig,
        flags: original.flags,
      })
      this.applied = ''
      this.error = ''
      return { restored: true }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
      return { restored: false, error: this.error }
    }
  }

  /**
   * Is the written proxy still the one this plugin put there? Another client
   * (Clash Verge, a VPN) may have taken the setting back over.
   */
  verify() {
    if (!this.supported || this.applied === '') return { owned: false }
    try {
      const live = readSystemProxy()
      if (!live.available) return { owned: false, error: 'Windows reports no proxy configuration' }
      const server = live.parsed ? live.parsed.proxy : live.server
      return { owned: server === this.applied, live: server, want: this.applied }
    } catch (error) {
      return { owned: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
