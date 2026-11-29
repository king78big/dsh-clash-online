/**
 * 让 harness 自带的 Chromium 窗口（侧边栏浏览器）用上代理。
 *
 * DeepSeek Harness 内部有两套互不相干的网络栈。Node 那侧由
 * `dsh-route.js` 接管，它换掉全局 undici dispatcher。侧边栏浏览器是
 * Electron 主进程里的一个 `<webview>`，保留着自己那套 Chromium 网络栈，
 * 那个 dispatcher 根本碰不到它。
 *
 * Windows 上的 Chromium 只读 WinINET 的每连接代理配置，别的都不读：
 * 只写 `ProxyServer` 注册表值对它完全不可见，它真正解析的是
 * `Connections\DefaultConnectionSettings` 那个二进制块。该块是
 * 一个小端记录：
 *
 *     u32 版本 (70) · u32 变更计数 · u32 标志位
 *     然后是三个带长度前缀的 ASCII 字符串：
 *       代理服务器（"host:port" 或 "http=…;https=…"）、绕过列表、PAC URL
 *
 * 首次写入之前会把原块快照下来，开关关掉时逐字节还原成之前的设置。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const REGISTRY_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const CONNECTIONS_KEY = `${REGISTRY_KEY}\\Connections`
const BLOB_VERSION = 70
const BLOB_SIZE = 260
/** 第 0 位：配了代理。第 1 位：本地地址绕过。 */
const FLAG_PROXY = 0x1
const FLAG_BYPASS_LOCAL = 0x2
/** 第 2 位：PAC URL。第 3 位：自动检测。两者都会压过固定代理。 */
const FLAG_PAC = 0x4
const FLAG_AUTO_DETECT = 0x8

const DEFAULT_BYPASS = 'localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;*.local;<local>'

/** 把 WinINET 连接块解成各个字段。 */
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

/** 用给定的代理构造一个连接块。 */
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

/** 读取当前生效的 WinINET 配置。 */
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

/** 把配置写回去，并让 Windows 立刻察觉。 */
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
 * 掌管整个开关周期：只拍一次快照，开着的时候持续写入，
 * 关掉或插件被卸载时把用户自己的设置放回去。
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

  /** 有快照时为真，也就是 harness 代理当前正被写入。 */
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
      // // 损坏的快照视同不存在；重新抓取当前值。
    }
    return null
  }

  /** 把 Windows 代理指向 `proxyUrl`（http://host:port）。 */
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
      // // PAC 脚本和自动检测都会压过固定代理，所以开关开着时
      // // 两者都清掉；上面的快照会在事后把它们放回去。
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

  /** 把用户自己的 Windows 代理设置放回去。 */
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
 * 写进去的代理还是本插件放的那个吗？别的客户端
 * （Clash Verge、某个 VPN）可能已经把这设置抢回去了。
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
