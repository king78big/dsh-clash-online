# dsh-clash-online

A sing-box proxy console for [DeepSeek Harness](https://github.com/deepseek-ai/dsh): the plugin spawns and manages its own private sing-box kernel — and routes **both** of the harness's network paths through it.

**Any subscription format works.** Clash YAML, node URI lists and base64 blobs are all converted to sing-box JSON on this machine; node passwords and UUIDs never leave it. Clash is read only as a *subscription format* — the kernel is sing-box, and only sing-box; the old "attach to an existing Clash-family client" backend has been removed.

> 中文说明：[README.md](README.md)

## Why this plugin exists

DeepSeek Harness talks to the network through two completely independent channels, and taking over only one of them is not enough:

| Channel | What runs through it | Controlled by | How this plugin takes it over |
| --- | --- | --- | --- |
| Node / undici | every `fetch`, model requests, HTTP MCP servers, child processes | `@deepseek-ai/dsh-http-proxy` global dispatcher | reinstalls the dispatcher at runtime |
| Chromium | the built-in sidebar browser (`<webview>`) | a separate Electron session | writes the Windows system proxy |

The second channel is easy to miss, and it is the only reason "the proxy is on but the built-in browser still cannot load anything" happens. This plugin handles both.

## Features

- **One backend: the built-in kernel.** The plugin runs a private sing-box you point at a config. The old *Attach* backend (a running Clash / Clash Verge / FlClash / mihomo / party instance over HTTP, HTTPS or named-pipe controller) has been removed.
- **Subscription conversion.** Clash YAML, node URI lists and base64 blobs are all converted to sing-box JSON locally. No cloud conversion service is involved, so node passwords and UUIDs do not leave this machine just to change format.
- **Node side routing.** Switches the harness onto the proxy without a restart, restores the original dispatcher on disable, and always keeps loopback direct.
- **Built-in browser routing.** Writes the WinINET `DefaultConnectionSettings` blob (the thing Chromium actually reads) and notifies Windows, with a full snapshot of your previous proxy taken first.
- **Subscriptions.** Import a subscription URL, refresh one or all; a refresh never silently steals the profile you selected. Subscriptions carrying `proxy-providers` are fetched and merged first — sing-box has no provider concept, so skipping that step yields an empty config; a failed fetch falls back to the last cache, so the kernel still starts with the previous nodes while offline.
- **Configuration files.** Import by file, by URL, or by pasting it; switching a profile really reloads the kernel rather than only relabelling the UI.
- **Proxies and groups.** Browse groups, switch the selected node, switch rule / global / direct mode, run delay tests.
- **Live state.** Traffic, active connections, kernel log tail.
- **Clean uninstall.** Disabling the plugin restores your Windows proxy and your DSH dispatcher; no residue, no crash. (See [the dispose bug](#the-dispose-bug) — this was not free.)

## Install

Not on npm yet. Either of these works.

**Prebuilt tarball from the Release** (no build step):

```sh
dsh plugin --profile web add -w "https://github.com/king78big/dsh-clash-online/releases/latest/download/dsh-clash-online.tgz"
```

**From source:**

```sh
dsh plugin --profile web add github:king78big/dsh-clash-online
```

Substitute your own profile name for `web`. On DSH Desktop it is easier to use **Plugins → Add plugin** with the same address.

Local development against a checkout:

```sh
dsh plugin --profile web add link:/absolute/path/to/dsh-clash-online
```

The sidebar entry appears under **代理 / Proxy** once it loads.

## Usage

1. Open **代理** in the sidebar.
2. Import a configuration (subscription, file, or pasted text), then start the built-in sing-box kernel. `Download core` fetches an official sing-box binary from GitHub if you do not have one, unpacking the executable out of the release zip.
3. Turn on **DSH routing** to send the harness itself through the proxy.
4. Turn on **built-in browser** to send the sidebar browser through it too. This writes the global Windows proxy, so other apps that follow the system proxy are affected while it is on. The panel shows the snapshot of what was there before, and a **Restore system proxy** button.

## How it works

See [docs/DETAIL.md](docs/DETAIL.md) for the full write-up, including the WinINET blob format, the three approaches that do *not* work for the Chromium channel, and how subscription conversion and rule-sets are handled.

Short version:

```
client.js  (browser half)  ──fetch /dsh-proxy/api──►  index.js  (host half)
                                                          │
                                    ┌─────────────────────┼─────────────────────┐
                                    │                     │                     │
                              KernelBackend           DshRoute             SystemProxy
                          (spawned sing-box)   (undici dispatcher)   (WinINET, Chromium)
```

## Fixed issues

### v2.0.0 — one kernel: sing-box, and the panel API wired end to end

2.0 replaces the kernel: the "attach to an existing Clash client" backend and Mihomo are gone, and the plugin now spawns its own sing-box; subscriptions (Clash YAML / node URIs / base64) are converted locally before sing-box runs them. Along with that switch, a whole group of panel breakages was fixed:

- `proxies`, `connections` and `providers` were missing from the kernel backend (the nodes and connections pages failed with HTTP 400). They now exist and share one shape: nodes carry `region` (recognised from the node name), groups carry `selectable`.
- Only `Selector` groups can switch nodes from the panel; `Fallback` / `URLTest` groups get 404 / 400 from sing-box's selector endpoint, so they are marked non-selectable and hidden from switching.
- `rules` used to return the whole profile model; it now pages `{total, offset, rules}` (with `index / type / payload / proxy / hits`) and supports substring filtering.
- `delay` was rewritten: test one node or a whole group, returning `{ok, delay|delays, error}`, with adjustable timeout and probe URL.
- Kernel logs can be read from the tail of the log file with ANSI escape sequences stripped; the `kernel/logs` and `kernel/clear-logs` routes got the missing `await` (they used to answer with a bare `{}`).
- Mode switching now calls sing-box's own `setMode` endpoint instead of the non-existent `patchConfigs`.

### v1.0.3 — the route did not come back after a kernel restart

Stopping the kernel tears down the harness route, which is correct. But when the kernel came back, `reconcile()` returned on its first line because nothing was routed, so the switch read "on" while the harness was actually on the direct route. It now decides from state: the backend is back and the user's switch is on, so re-point; if the user turned the switch off, leave it off.

Two smaller fixes came along: `onlyHttp` let `new URL()` append a trailing slash to a bare address, so the "did the port change" comparison never matched and every reconcile re-installed the route; and a failed port precheck left the log stream open, leaking one file handle per failure.
### v1.0.2 — port race on kernel restart

When the old kernel process had not really exited yet (ports not handed back to the system), the new one was started anyway. The kernel then dropped both listeners on 7890 and 9090: the process stayed alive, the UI said "running", and the proxy was completely dead.

Start now probes both ports first and waits up to 8 seconds; if they are still taken it fails with an explicit message naming the busy port instead of leaving a hollow kernel behind. Stop waits for the process to truly exit and the ports to be released before returning.

### v1.0.1 — uninstalling the plugin killed the host

Earlier versions threw `TypeError: Cannot read properties of undefined (reading ''catch'')` during unload and took the whole DeepSeek Harness main process with it. The backends' `dispose()` methods are synchronous and return `undefined`, while the caller treated the result as async. Each backend now settles inside its own try/catch, so one failing teardown cannot abort the rest.

Version 1.0.1 fixes a crash where *disabling the plugin killed the whole harness*. `KernelBackend.dispose()` and `AttachBackend.dispose()` are synchronous and return `undefined`, while `Facade.dispose()` called `this.kernel.dispose().catch(...)` — so `undefined.catch` threw, and DSH treated the throw during teardown as a fatal load failure. `dispose()` now awaits each backend inside its own `try`/`catch`, and the regression test covers synchronous, asynchronous, and throwing backends.

Nothing to do on your side if you are on 1.0.1 or later.

## Requirements

- DeepSeek Harness 44.x
- Windows, for the built-in-browser channel (it writes the Windows system proxy). Node-side routing is platform independent, but the browser channel is Windows-only today; on other platforms the switch is reported as unsupported rather than silently doing nothing.
- An HTTP proxy endpoint. SOCKS-only URLs are rejected explicitly instead of quietly falling back to direct.

## License

MIT — see [LICENSE](LICENSE).
