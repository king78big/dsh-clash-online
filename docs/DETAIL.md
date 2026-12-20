# dsh-proxy — 技术实现细节

## 目的

DSH 的所有出站流量分两条完全独立的通道。插件的价值就是把两条都接管：

| 通道 | 实体 | 由谁控制 | 接管方式 |
| --- | --- | --- | --- |
| Node / undici | DSH 内部所有 `fetch`、模型请求、HTTP MCP | `@deepseek-ai/dsh-http-proxy` 的全局 dispatcher | 运行期重装 dispatcher |
| Chromium | 右侧栏内置浏览器（`<webview>`） | Electron 主进程的独立 session | 改 Windows 系统代理 |

第二条容易被忽略，但它是「明明开了代理，浏览器还是打不开」的唯一原因。

## 架构

```
┌──────────────────────────── DeepSeek Harness ────────────────────────────┐
│ 浏览器半 client.js                                                        │
│   ├─ sidebar.panellist 入口 + main 面板 (key='dsh-proxy')                  │
│   └─ fetch('/dsh-proxy/api/...') 同源 JSON RPC                            │
│                                    │ webServer prefix 路由                │
│ 主机半 index.js → facade ──────────┴──────────────                        │
│   ├─ KernelBackend ── spawn sing-box ── ClashApi(127.0.0.1:9090)          │
│   ├─ convert / node-uri ── 任意订阅格式 → sing-box JSON（本机）           │
│   ├─ DshRoute      ── undici dispatcher 热切换                            │
│   ├─ SystemProxy   ── WinINET 注册表 blob + InternetSetOption             │
│   └─ Store         ── JSON 持久化 (settings.json / secrets.json 0600)     │
└───────────────────────────────────────────────────────────────────────────┘
```

## 通信机制

- 浏览器半 ↔ 主机半：`ctx.webServer.register({ kind:'prefix', path:'/dsh-proxy/api', handler })`，client 用 `fetch('/dsh-proxy/api/...')`。prefix 路径不能带尾斜杠。
- 变更类请求（非 GET/HEAD）必须带 `x-dsh-proxy:1` 头，且 `Origin`（若有）的 host 必须等于 `Host`，防 CSRF。
- 不用 `harness.handle`（该通道仅 cordis host-runner 沙箱可用），统一走 webServer。

## 数据持久化

目录 `${DSH_HOME || ~/.dsh}/dsh-proxy/`：

- `settings.json` — 非敏感配置（backend、端口、proxyMode、dsh.enabled、dsh.browser、delayTestUrl）
- `secrets.json`（0600）— kernel secret
- `runtime.json` — 内核恢复标记
- `system-proxy.json` — 接管浏览器前用户自己的 Windows 代理快照
- `profiles/` — 导入的订阅原文（Clash YAML 存 `.yaml`，节点列表存 `.txt`）
- `providers/` — 抓回来的 `proxy-providers` 原文，抓取失败时从这里回退
- `core/` — sing-box 内核二进制
- `kernel/` — 内核实际加载的 config.json + rule-set 文件
- `logs/kernel.log`

秘密永不进 `settings.json`；`view()` 只返回脱敏视图。

## 内置内核

- 只有 sing-box。检测 `CORE_NAMES`（`sing-box.exe` / `sing-box`），支持 `download-core` 从 GitHub 拉官方 release zip 并**自己解压**（`lib/unzip.js` 读中央目录 + `inflateRawSync`，不引第三方包），取出可执行文件后把 `corePath` 直接指过去。
- `spawn(core, ['run', '-c', configPath])`。配置不再是对用户 YAML 做「顶层键外科手术」，而是**整份重新渲染**：`convert.js` 把任意订阅格式归一化成中间表示（节点 / 组 / 规则），`singbox-config.js` 再输出 sing-box 的 JSON。
- 就绪轮询 `/version`（15s）；`recover()` 据 `runtime.json` 自动恢复。

### 订阅格式全部在本机转换

| 进来的形态 | 判据 | 处理 |
| --- | --- | --- |
| Clash YAML | 顶层有 `proxies:` / `proxy-providers:` / `proxy-groups:` | `clash-parse.js` 拆出三块，节点走 `clashProxyToNode` |
| 节点 URI 列表 | 含 `vmess://` `vless://` `ss://` 等 | `parseNodeUri` 逐个解析 |
| base64 打包 | 整段不含 `://` 但解出来有 | 解开后递归走上一行 |

**没有任何云端订阅转换服务参与**：节点密码与 UUID 不因为「转一下格式」而离开这台机器。唯一的外发请求是抓订阅本身和它自带的 provider —— 那是用户本来就在连的服务器。

### proxy-providers 必须自己抓

sing-box 没有 provider 概念。带 `proxy-providers` 的订阅自身往往零节点，不抓下来直接转就是空配置。`KernelBackend.#resolveProviders()`：

1. `providerRequests(text)` 拿到要抓的 URL 与 UA；
2. 逐个 `fetch`，20 秒超时，成功则解析并把**原文**缓存到 `providers/<name>.txt`；
3. 失败则退回缓存重新解析 —— 缓存存原文而非解析结果，解析器升级后旧缓存自动用新逻辑读；
4. 缓存也读不出才记一条 warn 跳过。

所以断网时内核仍能用上一次的节点起来，而不是零节点。provider 抓回来的内容两种形态都支持（Clash YAML 与节点 URI 列表），且**直接归一化成节点对象**，不绕道 Clash 字典 —— 绕那一圈会让 URI 里的特有字段在中转时丢掉。

### 切配置必须真正重新加载

`selectProfile()` 早期只写 settings 就返回，内核完全不知道 —— 面板显示「使用中」，节点列表却还是旧配置的。sing-box 内核只有收到 `PUT /configs?force=true {path}` 才会换配置（它沿用同一套 clash_api），所以：

```js
// kernel.js
async #applyProfile() {
  const configPath = await this.writeConfig()   // 先渲染，内核没跑也算渲染成功
  if (!this.running) return { applied: false, error: '', rendered: true }
  await this.api().reload(configPath)   // 空 path 会让内核回退到启动文件，等于没换
  this.groups = []                      // 丢弃缓存，强制重新拉分组
  return { applied: true, error: '' }
}
```

`clash-api.js` 的 `reload(path)` 拒绝空路径并只发 `{ path }`，不再发空 `payload`。

### 刷新订阅不得偷走用户的选择

`importSubscription()` 原本无论「新增」还是「刷新」都会切 profile，于是点「更新全部」会静默换掉用户手选的配置，订阅页和配置页永远互相打架。现在加 `activate` 开关：`updateSubscriptions()` 与订阅页的「更新」按钮都传 `activate:false`，只写文件不动选中项。

## DSH 路由（Node 通道）

- 目标模块 `@deepseek-ai/dsh-http-proxy/lib/index.js`，用 `importFirst()` 在多处候选路径里找（打包版在 `app.asar` 内，`existsSync` 看不见，所以逐条 `import()` 并保留失败原因作为诊断）。
- 调 `installProxyFromEnvironment(env, log)`，它返回 disposer；装不上时回退到 `undici.ProxyAgent` + `setGlobalDispatcher`。
- 只支持 HTTP 代理：DSH 会跳过 SOCKS URL 并回落到直连，与其静默失效不如明确拒绝。内核的 mixed-port 是 HTTP，符合要求。
- 回环地址始终直连，避免把 DSH 自己的本地服务绕进代理。

## 内置浏览器路由（Chromium 通道）

这条路的探索过程值得记下来，因为几乎所有直觉答案都是错的：

1. **`session.setProxy()`** — 最直接的方案，但内置浏览器由 Electron 主进程的 `DesktopBrowserGuests` 管理，partition 名是 `dsh-sidebar-browser-${randomUUID()}`，`configureSession()` 只挂 permission / download / webRequest 三个 handler，**没有任何代理接口**，也没暴露 IPC 给插件。主进程和 Host 半之间只有 `child_process` IPC，插件拿不到 `electron` 对象（`require('electron')` 直接 MODULE_NOT_FOUND）。
2. **启动参数 `--proxy-server`** — `app.asar/lib/main.js` 里 grep `appendSwitch` / `commandLine` / `proxy-server` 全部零命中，没有可注入的入口。
3. **WinINET 注册表** — 可行，但**只改顶层 `ProxyServer` 无效**。Chromium 只解析 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\Connections\DefaultConnectionSettings` 这个二进制 blob，顶层值它根本不看。

blob 格式（小端）：

```
u32 version (70) · u32 change counter · u32 flags
u32 len + ASCII  proxy server ("host:port")
u32 len + ASCII  bypass list
u32 len + ASCII  PAC URL
补零到 260 字节
```

flags 位：`0x1` 启用代理、`0x2` 绕过本地、`0x4` PAC、`0x8` 自动检测。写 blob 后必须调 `InternetSetOption(NULL, 39, ...)` + `InternetSetOption(NULL, 37, ...)` 通知系统刷新，否则要等下次登录。

`lib/system-proxy.js` 实现：
- `parseBlob()` / `buildBlob()` — 编解码，测试里已往返验证字节一致
- `readSystemProxy()` / `writeSystemProxy()` — 走一次 `powershell.exe`，读写 + 刷新
- `class SystemProxy` — `apply(url)` 首次写前把用户配置快照到 `system-proxy.json`；`restore()` 按快照字节写回；`verify()` 检查当前值是否仍是我们写的（别的客户端可能抢回去）

副作用必须讲清楚：改的是**全局** Windows 代理，会影响 Edge 等所有跟随系统代理的程序。所以：

- 只在 `dsh.browser !== false` 且 DSH 已路由时才写
- 关闭开关、关闭 DSH 路由、卸载插件、Host 启动时发现残留快照 → 一律还原
- 面板里明确显示快照内容（原值 + 时间），并单独给一个「还原系统代理」按钮

## 状态同步

- 单一 `Facade` 持有 kernel 一个后端 + `DshRoute`，`state()` 聚合。原来的「接入已有 Clash 客户端」后端与 `discovery.js` 已移除；`state.attach` 只保留恒为 `connected:false` 的兼容占位。
- 变更后 `#refresh()` → `dsh.reconcile()`：后端端口变了就重新指向，端口没变但 Windows 代理被别的软件抢走就重新抢占。

## 内核启动的端口竞态（v1.0.2）

内核的监听器是在 `Initial configuration` 阶段绑定的。如果那一刻 7890 或 9090 还被别的进程占着，它不一定退出 —— 内核只在日志里写两行就继续活着（下列日志为历史 Clash 系样例）：

```
level=error msg="Start Mixed(http+socks) server error: listen tcp 127.0.0.1:7890: bind: Only one usage of each socket address ..."
level=error msg="External controller listen error: listen tcp 127.0.0.1:9090: bind: ..."
```

sing-box 的报错文案不同（`start inbound: listen tcp ...: bind: ...`），但行为一样：进程活着，`running` 仍是 true，UI 显示运行中，两个端口都没有监听器，代理等于全断。历史上出现过 3 次，都发生在「旧内核刚被杀、端口还没交还」的窗口里：`stop()` 原来 `SIGKILL` 之后立刻返回，`restart()` 只固定等 400ms。

现在两侧都加了端口闸门：

| 位置 | 做法 |
| --- | --- |
| `start()` | spawn 之前 `waitPortsFree([mixedPort, controllerPort], 8000)`；抢不到就逐个确认哪些忙，`stop()` 清场，抛中文错误点名端口 |
| `stop()` | `SIGKILL` 后每 100ms 轮询 `child.exitCode`（硬上限 3s），Promise 结算后再 `waitPortsFree(..., 5000)` |

探测用 `node:net` 的 `createServer().listen({ port, host: '127.0.0.1', exclusive: true })` —— 能绑上就是空闲，`EADDRINUSE` 就是被占。不复用内核自己的检查，因为那要求内核已经在跑。

代价：正常重启多花不到 100ms（端口本来就是空的，第一次探测就过）。端口被真占时等满 8 秒再报错 —— 这个等待是故意的，因为上一代内核退出后端口通常 1 秒内就释放。
## 内核重启后的路由恢复（v1.0.3）

`reconcile()` 原来以 `if (this.restore === null) return` 开头 —— 意思是「本来没接管就别管」。这条提前返回在两种情况下都是错的：内核停掉时路由被拆、`restore` 变 null，内核再起来就再也接不回去了，开关显示开着而 Harness 实际直连。

现在按状态判定，不再看自己当前的接管标志：

| 后端状态 | 用户开关 | 行为 |
| --- | --- | --- |
| 没有可用端口 | 任意 | 本来在接管 → 报错误、拆路由；本来没接管 → 什么都不做（避免把「从未接管」标成故障） |
| 端口没变 | 任意 | 只检查 Windows 代理是否被别人抢回去，抢了就重新抢占 |
| 端口变了 | `enabled: true` | 重新指向 |
| 端口变了 | `enabled: false` | 保持关着 —— 后端起来不等于要重新接管 |

同时 `onlyHttp()` 不再给裸地址保留结尾斜杠。`new URL('http://127.0.0.1:7890').toString()` 会得到带 `/` 的形式，而 `proxyUrlFromState()` 拼出来不带，两边一比较永远不相等，于是每次调和都重装一遍路由（`enabledAt` 不断刷新、环境变量反复改写）。归一化收口到一条规则：只有路径为纯斜杠、且没有 query/fragment 时才剥掉。

最后一处：端口预检失败时进程还没 spawn，`stop()` 里 `if (child === null) return` 会跳过收尾，而日志流在预检之前已经打开 —— 每失败一次漏一个文件句柄。现在这条分支也会 `this.logStream?.end()`。
## 崩溃修复（v1.0.1）

此前每次「禁用插件」都会把 DSH 主进程打死，7 份崩溃日志里 5 次都是同一行：

```
dsh: fatal load failure: TypeError: Cannot read properties of undefined (reading 'catch')
    at Facade.dispose (lib/facade.js)
```

原因是 `KernelBackend.dispose()` / `AttachBackend.dispose()` 是**同步函数返回 `undefined`**，而 `Facade.dispose()` 写的是 `this.kernel.dispose().catch(...)`。只有 `DshRoute.dispose()` 是 async，所以前两行不炸、第三行必炸，DSH 判为 fatal。

修复：

```js
async dispose() {
  for (const step of [this.dsh, this.kernel]) {
    try { await step.dispose() } catch { /* 一个后端关不掉不能中断其余 teardown */ }
  }
  try { this.events.clear() } catch {}
}
```

同类隐患一并处理：路由 handler 的 `.catch` 里 `sendJson` 再包 try/catch（客户端已断开时不能变成未处理 rejection，Node 24 会当致命错误）；启动恢复的 IIFE 整体 try/catch。

回归脚本 `_disposetest.mjs` 覆盖三种后端签名：同步（返回 undefined）、async、抛异常。

## 开关的语义

`dsh.enabled` 有两种「关」：用户主动关（要记住，重载后仍关）和插件被卸载（不能记住，重载后要自己回来）。早期 `disable()` 无条件写 `false`，导致每次重载都要手动再点一次 —— 也是「重启后不自动恢复」的真正原因。现在 `disable({ persist })` 区分：`facade.dshDisable()` 与 `updateSettings` 传 `persist:true`，`reconcile()` 与 `dispose()` 不传。

## 安全要点

- secret 只进 `secrets.json`(0600)，不进日志、返回体、设置视图。
- 固定路由白名单，无文件透传，无路径遍历面。
- 系统代理写入只在本插件确认持有快照时进行，且任何异常路径都尝试还原。
