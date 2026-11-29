/**
 * dsh-proxy —— 主机侧。
 *
 * 这个插件只为一件事存在：当直连网络不通时，让 DeepSeek Harness 依然连得上。
 * 它用两条路达到这个目的，再把 harness 接到当下活着的那一条上：
 *
 *   1. 接入用户已经在跑的 Clash 系客户端（只读），
 *   2. 由插件自己拉起一个私有的 Mihomo 内核，
 *   3. 把 harness 自己的出站请求送进选中的代理。
 *
 * 主机侧掌管所有进程、文件和套接字。浏览器侧只负责渲染面板，并通过
 * `/dsh-proxy/api` 下的同源路由与这一侧通信 —— 这条前缀 harness 的 web
 * 服务器本来就会提供给页面。
 */

import { Facade } from './lib/facade.js'
import { Store } from './lib/store.js'

export const name = 'dsh-proxy'

/** API 路由只在这一个地方声明；浏览器侧不 import 任何东西，只用这条前缀。 */
const API_PREFIX = '/dsh-proxy/api/'

const MAX_BODY = 1024 * 1024

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 *
 * `webServer` 是可选服务（无头运行时没有），所以用运行期 `ctx.inject` 取得
 * —— 主题、engram、市场这几个插件都是这么做的 —— 而不是把它声明成硬依赖。
 * 本插件占用的每条路由、每个进程、每个文件都活在这个注入上下文里，因此会
 * 随服务器自身的生命周期一起拆除。
 */
export function apply(ctx, config = {}) {
  if (typeof ctx.inject !== 'function') return

  ctx.inject(['webServer'], (hostCtx) => {
    const store = new Store(config.dataDir ? String(config.dataDir) : undefined)
    const facade = new Facade(store)
    hostCtx.logger?.info?.('dsh-proxy: data directory %s', store.paths.base)

    // // 上次关宿主时内核可能还开着。只在用户确实启动过时才恢复，
    // // 绝不做乐观恢复。
    hostCtx.effect(() => {
      let cancelled = false
      void (async () => {
        try {
          await new Promise((done) => setTimeout(done, 1200))
          if (cancelled) return
          const recovered = await facade.kernel.recover().catch(() => ({ recovered: false }))
          if (recovered.recovered) hostCtx.logger?.info?.('dsh-proxy: kernel restored')
          // // 只有当它指向的内核重新活过来之后，才恢复路由开关；
          // // `reconcile` 拒绝把路由装到一个已经死掉的端口上。
          if (cancelled) return
          if (store.get().dsh.enabled === true) {
            await facade.dsh.enable({}).catch((error) => {
              hostCtx.logger?.warn?.('dsh-proxy: could not restore the harness route: %s', error.message)
              // // harness 没能接管成功，否则本插件写下的那个 Windows 设置
              // // 会让侧边栏浏览器一直指着一个
              // // 已经没人监听的端口。
              try {
                facade.dshRestoreBrowser()
              } catch {
                // // 还原用户自己的设置是尽力而为。
              }
            })
          } else {
            // // 什么都没接管成功，却还留着快照，说明上次运行没能把它还原；
            // // 这里把用户自己的设置放回去。
            facade.dshRestoreBrowser()
          }
        } catch (error) {
          // // 启动恢复是独立跑的，这里冒出的未处理 rejection 会把宿主
          // // 进程带走，所以它可能抛出的东西全部被兜住。
          hostCtx.logger?.warn?.('dsh-proxy: startup recovery stopped: %s', error && error.message ? error.message : error)
        }
      })()
      return () => {
        cancelled = true
      }
    }, 'dsh-proxy: restore state')

    const routes = []
    const register = (route) => {
      const dispose = hostCtx.webServer.register(route)
      routes.push(dispose)
      return dispose
    }

    // // 一个 effect 掌管全部路由和全部进程，所以注册失败时
    // // 不会只留下其中一半。前缀注册时不带结尾斜杠，
    // // 和主题插件那条 `/theme-font` 路由完全一样。
    hostCtx.effect(() => {
      register({
        kind: 'prefix',
        path: '/dsh-proxy/api',
        handler: (request, response) => {
          handleApi(request, response, facade).catch((error) => {
            // // 已经发不出去的响应不能变成未处理的
            // // rejection，那会把宿主进程带走。
            try {
              sendJson(response, 500, { error: error && error.message ? error.message : 'internal error' })
            } catch {
              // // 客户端在错误能报出去之前就断开了。
            }
          })
        },
      })
      return () => {
        for (const dispose of routes.splice(0)) {
          try {
            dispose()
          } catch {
            // // 路由已经不在了。
          }
        }
        // // 卸载本插件绝不能把宿主一起带走，所以这里把 teardown 的
        // // promise 就地结算掉，而不是留着它 reject。
        Promise.resolve()
          .then(() => facade.dispose())
          .catch(() => {})
      }
    }, 'dsh-proxy: routes')
  })
}

async function handleApi(request, response, facade) {
  const url = new URL(request.url || '/', 'http://localhost')
  const route = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : ''
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')

  if (route === 'health') return sendJson(response, 200, { ok: true, plugin: 'dsh-proxy' })

  // // 状态变更必须来自本 harness 提供的那个页面：自定义头
  // // 跨源是设不上去的（会触发预检），而且 Origin 存在时
  // // 必须和 Host 一致。
  const mutating = request.method !== 'GET' && request.method !== 'HEAD'
  if (mutating) {
    if (String(request.headers['x-dsh-proxy'] || '') !== '1') {
      return sendJson(response, 403, { error: 'missing request signature' })
    }
    const origin = String(request.headers.origin || '')
    if (origin !== '') {
      try {
        if (new URL(origin).host !== String(request.headers.host || '')) {
          return sendJson(response, 403, { error: 'cross-origin request refused' })
        }
      } catch {
        return sendJson(response, 403, { error: 'bad origin' })
      }
    }
  }

  const query = Object.fromEntries(url.searchParams.entries())
  const body = mutating ? await readJson(request) : {}
  const input = mutating ? { ...query, ...body } : query

  try {
    switch (route) {
      case 'state':
        return sendJson(response, 200, await facade.state())
      case 'settings':
        if (!mutating) return sendJson(response, 200, facade.store.view())
        return sendJson(response, 200, await facade.updateSettings(body))
      case 'backend':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.setBackend(input))

      case 'attach/scan':
        return sendJson(response, 200, await facade.attachScan())
      case 'attach/connect':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.attachConnect(input))
      case 'attach/disconnect':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.attachDisconnect())
      case 'attach/close-connections':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.attach.closeAllConnections())
      case 'attach/connections':
        return sendJson(response, 200, await facade.attach.connections(input))
      case 'attach/providers':
        return sendJson(response, 200, await facade.attach.providers())

      case 'proxies':
        return sendJson(response, 200, await facade.proxies(input))
      case 'rules':
        return sendJson(response, 200, await facade.rules(input))
      case 'connections':
        return sendJson(response, 200, await facade.connections(input))
      case 'providers':
        return sendJson(response, 200, await facade.providers())
      case 'mode':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.setMode(input))
      case 'select':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.select(input))
      case 'delay':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.delay(input))

      case 'kernel/start':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernelStart(input))
      case 'kernel/stop':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernelStop())
      case 'kernel/restart':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernelRestart(input))
      case 'kernel/profiles':
        return sendJson(response, 200, { profiles: facade.kernel.profiles(), profile: facade.store.get().kernel.profile })
      case 'kernel/import-profile':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernel.importProfile(input))
      case 'kernel/delete-profile':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, facade.kernel.deleteProfile(input))
      case 'kernel/select-profile':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernel.selectProfile(input))
      case 'kernel/import-subscription':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernel.importSubscription(input))
      case 'kernel/update-subscriptions':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernel.updateSubscriptions())
      case 'kernel/download-core':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.kernel.downloadCore(input))
      case 'kernel/logs':
        return sendJson(response, 200, facade.logs(input))
      case 'kernel/clear-logs':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, facade.clearLogs())
      case 'kernel/status':
        return sendJson(response, 200, await facade.kernel.status())

      // // 接管 harness 自己的流量。面板存在的意义就是这个开关。
      case 'dsh/enable':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.dshEnable(input))
      case 'dsh/disable':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.dshDisable())
      case 'dsh/probe':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.dshProbe())
      case 'dsh/browser':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.dshBrowser(input.on !== false && input.on !== 'false'))
      case 'dsh/restore-browser':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        return sendJson(response, 200, await facade.dshRestoreBrowser())

      case 'subscriptions':
        return sendJson(response, 200, { subscriptions: facade.store.subscriptions() })
      case 'subscriptions/remove':
        if (!mutating) return sendJson(response, 405, { error: 'use POST' })
        facade.store.removeSubscription(String(body.id || ''))
        return sendJson(response, 200, { subscriptions: facade.store.subscriptions() })
      default:
        return sendJson(response, 404, { error: 'unknown route' })
    }
  } catch (error) {
    return sendJson(response, 400, { error: error && error.message ? error.message : 'request failed' })
  }
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new Error('request body is not JSON'))
      }
    })
    request.on('error', reject)
  })
}

function sendJson(response, status, value) {
  if (response.writableEnded) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  response.end(body)
}
