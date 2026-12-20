/**
 * 规则集（rule-set）的本地缓存，以及 Clash 的 GEOIP/GEOSITE 取值到
 * sing-box 规则的映射。
 *
 * ## 为什么不用 sing-box 的 `type: "remote"`
 *
 * 实测过：它在**启动阶段**同步下载，下载失败就是
 * `FATAL start service: start router: initialize rule-set[0]`，内核直接起不来。
 * 国内网络下 `raw.githubusercontent.com` 会被重置连接，于是「装好插件却永远
 * 启动失败」，而错误埋在日志里，用户只会看到「内核没起来」。
 *
 * 所以：插件自己把 .srs 下到本地，配置里写 `type: "local"`。启动完全不联网
 * （断网也能跑）、失败可以重试而不阻塞、镜像可以换。
 *
 * ## 为什么没有 geoip-private
 *
 * sing-geoip 仓库里只有国家码（`geoip-cn.srs`、`geoip-us.srs`……），没有
 * private/lan 分类。但 sing-box 自己就有 `ip_is_private` 规则字段，所以
 * `GEOIP,PRIVATE,DIRECT` 直接翻译成它，一个文件都不用下。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** .srs 的魔数：`SRS` + 版本字节。用来确认下回来的是规则集而不是错误页。 */
const SRS_MAGIC = Buffer.from('SRS', 'ascii')

/**
 * sing-box 官方规则集仓库的镜像前缀。
 *
 * 顺序即优先级。实测（国内网络）：
 * - jsDelivr：通，但偶尔 `fetch failed`（其边缘节点回源 GitHub 失败）
 * - gh-proxy：通，稳定
 * - 官方源：部分网络下被 RST
 * 所以三者都试，任一成功即止。
 */
const MIRRORS = [
  (repo, path) => `https://gh-proxy.com/https://raw.githubusercontent.com/SagerNet/${repo}/rule-set/${path}`,
  (repo, path) => `https://cdn.jsdelivr.net/gh/SagerNet/${repo}@rule-set/${path}`,
  (repo, path) => `https://raw.githubusercontent.com/SagerNet/${repo}/rule-set/${path}`,
]

/**
 * 规则集注册表：tag → 官方 .srs 文件。
 *
 * 只收录常见且确认存在的文件（文件名按 jsDelivr 目录清单核对过）。
 * 收录一个不存在的文件名，等于让那条规则永远被丢掉。
 */
const RULESETS = {
  'geoip-cn': { repo: 'sing-geoip', file: 'geoip-cn.srs' },
  'geosite-cn': { repo: 'sing-geosite', file: 'geosite-cn.srs' },
  'geosite-geolocation-cn': { repo: 'sing-geosite', file: 'geosite-geolocation-cn.srs' },
  'geosite-geolocation-!cn': { repo: 'sing-geosite', file: 'geosite-geolocation-!cn.srs' },
  'geosite-apple': { repo: 'sing-geosite', file: 'geosite-apple.srs' },
  'geosite-google': { repo: 'sing-geosite', file: 'geosite-google.srs' },
  'geosite-microsoft': { repo: 'sing-geosite', file: 'geosite-microsoft.srs' },
  'geosite-github': { repo: 'sing-geosite', file: 'geosite-github.srs' },
  'geosite-category-ads-all': { repo: 'sing-geosite', file: 'geosite-category-ads-all.srs' },
  'geosite-openai': { repo: 'sing-geosite', file: 'geosite-openai.srs' },
  'geosite-anthropic': { repo: 'sing-geosite', file: 'geosite-anthropic.srs' },
  'geosite-spotify': { repo: 'sing-geosite', file: 'geosite-spotify.srs' },
  'geosite-netflix': { repo: 'sing-geosite', file: 'geosite-netflix.srs' },
  'geosite-disney': { repo: 'sing-geosite', file: 'geosite-disney.srs' },
  'geosite-youtube': { repo: 'sing-geosite', file: 'geosite-youtube.srs' },
  'geosite-telegram': { repo: 'sing-geosite', file: 'geosite-telegram.srs' },
  'geosite-twitter': { repo: 'sing-geosite', file: 'geosite-twitter.srs' },
  'geosite-facebook': { repo: 'sing-geosite', file: 'geosite-facebook.srs' },
  'geosite-instagram': { repo: 'sing-geosite', file: 'geosite-instagram.srs' },
  'geosite-whatsapp': { repo: 'sing-geosite', file: 'geosite-whatsapp.srs' },
  'geosite-private': { repo: 'sing-geosite', file: 'geosite-private.srs' },
}

/**
 * Clash 的 GEOIP 取值 → 规则集 tag。
 *
 * `private`/`lan` 不在这里：它们走 sing-box 内置的 `ip_is_private`，
 * 见 `privateIpRule()`。只有国家码需要下载文件。
 */
const GEOIP_MAP = {
  cn: 'geoip-cn',
}

/** Clash 的 GEOSITE 取值 → 规则集 tag。 */
const GEOSITE_MAP = {
  cn: 'geosite-cn',
  'geolocation-cn': 'geosite-geolocation-cn',
  'geolocation-!cn': 'geosite-geolocation-!cn',
  apple: 'geosite-apple',
  google: 'geosite-google',
  microsoft: 'geosite-microsoft',
  github: 'geosite-github',
  'category-ads-all': 'geosite-category-ads-all',
  category_ads_all: 'geosite-category-ads-all',
  openai: 'geosite-openai',
  anthropic: 'geosite-anthropic',
  spotify: 'geosite-spotify',
  netflix: 'geosite-netflix',
  disney: 'geosite-disney',
  youtube: 'geosite-youtube',
  telegram: 'geosite-telegram',
  twitter: 'geosite-twitter',
  facebook: 'geosite-facebook',
  instagram: 'geosite-instagram',
  whatsapp: 'geosite-whatsapp',
  private: 'geosite-private',
}

/**
 * 这个 GEOIP 取值是不是「内网/私有地址」—— 用内置 `ip_is_private` 表达，
 * 不需要任何规则集文件。
 */
export function isPrivateGeoip(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase()
  return key === 'private' || key === 'lan' || key === 'local'
}

/**
 * 一个 Clash 的 GEOIP/GEOSITE 取值对应哪个规则集 tag。
 * @returns {string} tag，或 '' 表示没有对应（调用方应丢掉这条规则）。
 */
export function ruleSetTagFor(kind, value) {
  const key = String(value == null ? '' : value).trim().toLowerCase()
  if (key === '') return ''
  const table = kind === 'geoip' ? GEOIP_MAP : GEOSITE_MAP
  return table[key] || ''
}

/** 这个 tag 的 .srs 在哪、叫什么。 */
export function ruleSetSpec(tag) {
  return RULESETS[tag] || null
}

/** 全部已知 tag，供 UI 展示与预热。 */
export function allRuleSetTags() {
  return Object.keys(RULESETS)
}

/** 校验下回来的字节确实是 .srs（防止把 404 页面当成规则集缓存下来）。 */
function looksLikeSrs(bytes) {
  return bytes.length > 16 && bytes.subarray(0, 3).equals(SRS_MAGIC)
}

/**
 * 规则集的本地缓存目录管理。
 */
export class RuleSetCache {
  constructor(directory) {
    this.directory = directory
    this.memory = new Map()
  }

  path(tag) {
    const spec = RULESETS[tag]
    if (!spec) return ''
    return join(this.directory, spec.file)
  }

  /** 本地是否已经有这个规则集（且看起来是有效的 .srs）。 */
  present(tag) {
    const file = this.path(tag)
    if (file === '' || !existsSync(file)) return false
    try {
      return statSync(file).size > 16
    } catch {
      return false
    }
  }

  /**
   * 读本地文件。返回 Buffer 或 null。
   *
   * 进程内缓存一份：同一份 .srs 在每次渲染配置时都会被读，而它们是
   * 几百 KB 的二进制，反复从磁盘读没有意义。
   */
  read(tag) {
    if (this.memory.has(tag)) return this.memory.get(tag)
    const file = this.path(tag)
    if (file === '' || !existsSync(file)) return null
    try {
      const bytes = readFileSync(file)
      if (!looksLikeSrs(bytes)) return null
      this.memory.set(tag, bytes)
      return bytes
    } catch {
      return null
    }
  }

  /**
   * 下载一个规则集到本地。按镜像顺序试，第一个成功的赢。
   *
   * @returns {Promise<{tag: string, ok: boolean, path: string, bytes: number, mirror: string, error: string}>}
   */
  async download(tag, { timeout = 45000 } = {}) {
    const spec = RULESETS[tag]
    if (!spec) return { tag, ok: false, path: '', bytes: 0, mirror: '', error: '未知规则集' }
    mkdirSync(this.directory, { recursive: true })
    const errors = []
    for (const build of MIRRORS) {
      const url = build(spec.repo, spec.file)
      try {
        const response = await fetch(url, {
          redirect: 'follow',
          signal: AbortSignal.timeout(timeout),
          headers: { 'User-Agent': 'dsh-proxy' },
        })
        if (!response.ok) {
          errors.push(`${url} -> HTTP ${response.status}`)
          continue
        }
        const bytes = Buffer.from(await response.arrayBuffer())
        if (!looksLikeSrs(bytes)) {
          errors.push(`${url} -> 不是 .srs（${bytes.length} 字节）`)
          continue
        }
        const file = this.path(tag)
        writeFileSync(file, bytes)
        this.memory.set(tag, bytes)
        return { tag, ok: true, path: file, bytes: bytes.length, mirror: url, error: '' }
      } catch (failure) {
        errors.push(`${url} -> ${failure instanceof Error ? failure.message : String(failure)}`)
      }
    }
    return { tag, ok: false, path: '', bytes: 0, mirror: '', error: errors.join(' | ') }
  }

  /** 确保一批 tag 都在本地；缺的才下载。 */
  async ensure(tags, options = {}) {
    const wanted = [...new Set(tags)].filter((tag) => RULESETS[tag])
    const results = []
    for (const tag of wanted) {
      if (this.present(tag)) {
        results.push({ tag, ok: true, path: this.path(tag), bytes: 0, mirror: 'local', error: '' })
        continue
      }
      results.push(await this.download(tag, options))
    }
    return results
  }

  /** UI 用：每个已知规则集的本地状态。 */
  status() {
    return Object.keys(RULESETS).map((tag) => ({
      tag,
      file: RULESETS[tag].file,
      present: this.present(tag),
      bytes: this.present(tag) ? statSync(this.path(tag)).size : 0,
    }))
  }
}
