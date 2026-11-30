# dsh-clash-online

A Clash / Mihomo proxy console for [DeepSeek Harness](https://github.com/deepseek-ai/dsh): attach to a Clash-family client you already run, or let the plugin drive its own Mihomo kernel — and route **both** of the harness's network paths through it.

> 中文说明：[README.md](README.md)

## Why this plugin exists

DeepSeek Harness talks to the network through two completely independent channels, and taking over only one of them is not enough:

| Channel | What runs through it | Controlled by | How this plugin takes it over |
| --- | --- | --- | --- |
| Node / undici | every `fetch`, model requests, HTTP MCP servers, child processes | `@deepseek-ai/dsh-http-proxy` global dispatcher | reinstalls the dispatcher at runtime |
| Chromium | the built-in sidebar browser (`<webview>`) | a separate Electron session | writes the Windows system proxy |

The second channel is easy to miss, and it is the only reason "the proxy is on but the built-in browser still cannot load anything" happens. This plugin handles both.

## Features

- **Two backends.** *Attach* to a running Clash / Clash Verge / FlClash / mihomo / party instance (HTTP, HTTPS, or named-pipe controller), or *Kernel* — run a bundled mihomo you point at a config.
- **Node side routing.** Switches the harness onto the proxy without a restart, restores the original dispatcher on disable, and always keeps loopback direct.
- **Built-in browser routing.** Writes the WinINET `DefaultConnectionSettings` blob (the thing Chromium actually reads) and notifies Windows, with a full snapshot of your previous proxy taken first.
- **Subscriptions.** Import a Clash subscription URL, refresh one or all; a refresh never silently steals the profile you selected.
- **Configuration files.** Import YAML by file, by URL, or by pasting it; switching a profile really reloads the kernel rather than only relabelling the UI.
- **Proxies and groups.** Browse groups, switch the selected node, switch rule / global / direct mode, run delay tests.
- **Live state.** Traffic, active connections, kernel log tail, attach diagnostics.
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
2. Pick a backend.
   - **Attach** — the panel probes listening ports, the process table, named pipes, and each client's own `external-controller` / `secret`, then offers what it found.
   - **Kernel** — import a configuration (subscription, file, or pasted YAML), then start it. `Download core` fetches an official mihomo binary from GitHub if you do not have one.
3. Turn on **DSH routing** to send the harness itself through the proxy.
4. Turn on **built-in browser** to send the sidebar browser through it too. This writes the global Windows proxy, so other apps that follow the system proxy are affected while it is on. The panel shows the snapshot of what was there before, and a **Restore system proxy** button.

## How it works

See [docs/DETAIL.md](docs/DETAIL.md) for the full write-up, including the WinINET blob format, the three approaches that do *not* work for the Chromium channel, and why a profile switch has to issue `PUT /configs?force=true`.

Short version:

```
client.js  (browser half)  ──fetch /dsh-proxy/api──►  index.js  (host half)
                                                          │
                                    ┌─────────────────────┼─────────────────────┐
                                    │                     │                     │
                              AttachBackend         KernelBackend          DshRoute
                          (your Clash client)   (spawned mihomo)     (undici dispatcher)
                                                                              │
                                                                        SystemProxy
                                                                   (WinINET, Chromium)
```

## Fixed issues

### v1.0.3 — the route did not come back after a kernel restart

Stopping the kernel tears down the harness route, which is correct. But when the kernel came back, `reconcile()` returned on its first line because nothing was routed, so the switch read "on" while the harness was actually on the direct route. It now decides from state: the backend is back and the user's switch is on, so re-point; if the user turned the switch off, leave it off.

Two smaller fixes came along: `onlyHttp` let `new URL()` append a trailing slash to a bare address, so the "did the port change" comparison never matched and every reconcile re-installed the route; and a failed port precheck left the log stream open, leaking one file handle per failure.
### v1.0.2 — port race on kernel restart

When the old kernel process had not really exited yet (ports not handed back to the system), the new one was started anyway. Mihomo then dropped both listeners on 7890 and 9090: the process stayed alive, the UI said "running", and the proxy was completely dead.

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
