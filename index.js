/**
 * dsh-proxy — host half.
 *
 * The plugin exists for one purpose: keep DeepSeek Harness connected when the
 * direct route to the internet does not work. It reaches that goal in two ways
 * and then routes the harness through whichever one is up:
 *
 *   1. attach to a Clash-family client the user already runs, read-only,
 *   2. run a private Mihomo kernel owned by this plugin,
 *   3. send the harness' own outbound requests through the chosen proxy.
 *
 * The Host half owns every process, file, and socket. The browser half renders
 * the desktop panel and talks to this half over same-origin routes under
 * `/dsh-proxy/api`, which the harness web server already serves to the page.
 */

import { Facade } from './lib/facade.js'
import { Store } from './lib/store.js'

export const name = 'dsh-proxy'

/** The one place the API routes live; the browser half imports nothing, it just uses this prefix. */
const API_PREFIX = '/dsh-proxy/api/'

const MAX_BODY = 1024 * 1024

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 *
 * `webServer` is an optional service (a headless run has none), so it is
 * acquired with a runtime `ctx.inject` — the same pattern the theme, engram and
 * market plugins use — rather than declared as a hard dependency. Every route,
 * process, and file this plugin owns lives inside that injected context, so it
 * is torn down together with the server's own lifetime.
 */
export function apply(ctx, config = {}) {
  if (typeof ctx.inject !== 'function') return

  ctx.inject(['webServer'], (hostCtx) => {
    const store = new Store(config.dataDir ? String(config.dataDir) : undefined)
    const facade = new Facade(store)
    hostCtx.logger?.info?.('dsh-proxy: data directory %s', store.paths.base)

    // The kernel may have been running when the host last closed. Recover it
    // only when the user had it started, never optimistically.
    hostCtx.effect(() => {
      let cancelled = false
      void (async () => {
        try {
          await new Promise((done) => setTimeout(done, 1200))
          if (cancelled) return
          const recovered = await facade.kernel.recover().catch(() => ({ recovered: false }))
          if (recovered.recovered) hostCtx.logger?.info?.('dsh-proxy: kernel restored')
          // The routing switch is only restored when the kernel it pointed at is
          // back up; `reconcile` refuses to install a route to a dead port.
          if (cancelled) return
          if (store.get().dsh.enabled === true) {
            await facade.dsh.enable({}).catch((error) => {
              hostCtx.logger?.warn?.('dsh-proxy: could not restore the harness route: %s', error.message)
              // The harness could not be routed, so the Windows setting this
              // plugin wrote would otherwise keep pointing the sidebar browser at
              // a port that is no longer listening.
              try {
                facade.dshRestoreBrowser()
              } catch {
                // Restoring the user's own setting is best effort.
              }
            })
          } else {
            // Nothing was routed, so a leftover snapshot means the last run ended
            // without restoring it; put the user's own setting back.
            facade.dshRestoreBrowser()
          }
        } catch (error) {
          // Startup recovery runs on its own; an unhandled rejection here would
          // end the host process, so everything it can raise is contained.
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

    // One effect owns every route and every process, so a failing registration
    // cannot leave half of them behind. The prefix is registered without a
    // trailing slash, exactly like the theme plugin's `/theme-font` route.
    hostCtx.effect(() => {
      register({
        kind: 'prefix',
        path: '/dsh-proxy/api',
        handler: (request, response) => {
          handleApi(request, response, facade).catch((error) => {
            // A response that is already gone must not become an unhandled
            // rejection, which would take the host process down.
            try {
              sendJson(response, 500, { error: error && error.message ? error.message : 'internal error' })
            } catch {
              // The client disconnected before the error could be reported.
            }
          })
        },
      })
      return () => {
        for (const dispose of routes.splice(0)) {
          try {
            dispose()
          } catch {
            // The route is already gone.
          }
        }
        // Unloading this plugin must never take the host down with it, so the
        // teardown promise is settled here instead of being left to reject.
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

  // A state change must come from the page this harness serves: the custom
  // header cannot be set cross-origin without a preflight, and the Origin,
  // when present, must match Host.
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

      // Routing the harness' own traffic. This is the switch the panel exists for.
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
