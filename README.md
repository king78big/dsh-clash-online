# dsh-clash-online

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 用的 sing-box 代理控制台：插件自己拉起并管理一个私有的 sing-box 内核 —— 然后把 **DSH 的两条网络通道**都送进代理。

**任何格式的订阅都能直接导入。** Clash YAML、节点 URI 列表、base64 打包，进来自动转成 sing-box 的 JSON；转换全在本机完成，节点密码与 UUID 不出这台机器。Clash 只作为一种**订阅格式**被读取，内核只有 sing-box 一个；原来的「接入已有 Clash 客户端」后端已经移除。

> English: [README.en.md](README.en.md)

## 为什么需要这个插件

DeepSeek Harness 访问网络走的是两条**完全独立**的通道，只接管其中一条是不够的：

| 通道 | 走这条通道的东西 | 谁在控制 | 本插件的接管方式 |
| --- | --- | --- | --- |
| Node / undici | 所有 `fetch`、模型请求、HTTP MCP、子进程 | `@deepseek-ai/dsh-http-proxy` 的全局 dispatcher | 运行期换掉 dispatcher |
| Chromium | 右侧栏的内置浏览器（`<webview>`） | Electron 主进程另开的 session | 写 Windows 系统代理 |

第二条最容易被忽略，而它正是「明明开了代理，内置浏览器还是打不开任何网页」的唯一原因。本插件两条都管。

## 功能

- **单一后端：内置内核。** 插件自己拉一个 sing-box，用你指定的配置跑起来。原来的「接入已有 Clash 系客户端」（HTTP / HTTPS / 命名管道控制器）后端已移除。
- **订阅转换。** Clash YAML、节点 URI 列表、base64 打包，全部在本机转成 sing-box JSON。不需要任何云端订阅转换服务，节点密码与 UUID 不会因为「转一下格式」而离开这台机器。
- **Node 侧接管。** 不重启 DSH 就能把 harness 切到代理上，关闭时还原原来的 dispatcher；回环地址始终直连，不会把 DSH 自己的本地服务绕进代理。
- **内置浏览器接管。** 写 WinINET 的 `DefaultConnectionSettings` 二进制块（Chromium 真正读的是它，不是顶层 `ProxyServer`），写之前先把你的原配置完整快照下来。
- **订阅。** 导入订阅链接，单个刷新或全部更新；**刷新永远不会偷偷改掉你选中的配置**。带 `proxy-providers` 的订阅会先抓下来再并进配置 —— sing-box 没有 provider 概念，不抓就是空配置；抓失败退回上次的缓存，断网也能用旧节点起来。
- **配置文件。** 三种导入方式：选文件、填链接、直接粘贴；切换配置会真的让内核重新加载，而不只是把界面上的字换掉。
- **代理与策略组。** 浏览策略组、切换节点、切规则 / 全局 / 直连模式、测延迟。
- **实时状态。** 流量、活动连接、内核日志。
- **干净卸载。** 禁用插件会还原你的 Windows 代理和 DSH 的 dispatcher，不留残留、不会崩溃（见下面的 [dispose 崩溃](#dispose-崩溃v101-修好) —— 这是踩过坑之后才做到的）。

## 安装

还没发到 npm，用下面两种方式之一装。

**从 Release 的预构建包装**（不需要构建步骤）：

```sh
dsh plugin --profile web add -w "https://github.com/king78big/dsh-clash-online/releases/latest/download/dsh-clash-online.tgz"
```

**从源码装：**

```sh
dsh plugin --profile web add github:king78big/dsh-clash-online
```

把 `web` 换成你自己的 profile 名。桌面版 DSH 用界面里的 **插件 → 添加插件** 填上面同一个地址更省事。

本地开发时链接自己的源码目录：

```sh
dsh plugin --profile web add link:/绝对路径/dsh-clash-online
```

装好后侧边栏出现 **代理** 入口。

## 使用

1. 侧边栏点 **代理**。
2. 导入配置（订阅 / 文件 / 粘贴），然后启动内置 sing-box 内核。本机没有内核就点「下载内核」，会从 GitHub 拉官方 sing-box 二进制（自动从 zip 里取出可执行文件）。
3. 打开 **DSH 接管**，让 harness 本身走代理。
4. 打开 **内置浏览器**，让右侧栏浏览器也走代理。这一步写的是**全局** Windows 代理，所以期间其他跟随系统代理的程序也会走；面板会显示原配置的快照，并单独给一个 **还原系统代理** 按钮。

## 实现说明

完整的技术细节在 [docs/DETAIL.md](docs/DETAIL.md)，包括 WinINET blob 的字节格式、**三种对 Chromium 无效的做法**，以及订阅转换与 rule-set 的处理方式。

简版：

```
client.js（浏览器半）──fetch /dsh-proxy/api──► index.js（主机半）
                                                    │
                              ┌─────────────────────┼─────────────────────┐
                              │                     │                     │
                        KernelBackend          DshRoute             SystemProxy
                     （插件拉起的 sing-box）（undici dispatcher）（WinINET，管 Chromium）
```

## 已修的坑

### v2.0.0 —— 单一内核换成 sing-box，面板 API 全部接通

2.0 是一次内核替换：移除「接入已有 Clash 客户端」后端与 Mihomo，改为插件自己拉起 sing-box；订阅（Clash YAML / 节点 URI / base64）在本机转换后交给 sing-box 运行。随之修掉了切到 sing-box 后面板断掉的一整组问题：

- `proxies` / `connections` / `providers` 三个接口在内核后端里缺失（面板的节点页、连接页直接报 400）。已补齐并统一返回结构：节点带 `region`（按节点名识别地区）、组带 `selectable`。
- 只有 Selector 类型可以在面板里切换节点；`Fallback` / `URLTest` 组调 sing-box 的 selector 接口会被回 404 / 400，因此标为不可选、不在面板里暴露切换。
- `rules` 原来返回整份 profile 模型，现在分页返回 `{total, offset, rules}`（含 `index / type / payload / proxy / hits`），支持子串过滤。
- `delay` 重写：可测单节点或整组，返回 `{ok, delay|delays, error}`，超时和探测 URL 可调。
- 内核日志读取支持从文件尾部读并剥掉 ANSI 转义序列；`kernel/logs`、`kernel/clear-logs` 路由补上缺失的 `await`（此前返回空对象 `{}`）。
- 切模式改用 sing-box 的 `PUT /configs` 对应接口（`setMode`），不再调用不存在的 `patchConfigs`。

### v1.0.3 —— 内核重启后没有回到接管状态

停内核会把 DSH 路由拆掉，这是对的。但内核再起来时 `reconcile()` 第一行看到「当前没接管」就返回了，于是开关显示开着、Harness 其实已经回到直连。现在改成按状态判断：后端回来了、并且开关是用户打开的，就重新指向；用户把开关关掉了就保持关着。

顺带修了两处小的：`onlyHttp` 会给裸地址补上结尾斜杠，导致「端口变没变」的比较永远不相等、每次调和都重装一遍路由；端口预检失败时日志流没有关闭，每失败一次漏一个文件句柄。
### v1.0.2 —— 内核重启时的端口竞态

旧内核进程还没真正退出（端口没交还给系统）时拉起新内核，新进程会因为 7890 / 9090 被占而静默丢掉这两个监听器：进程活着、UI 显示「运行中」，代理却完全不通。

现在启动前先探测两个端口能否绑定，抢不到就等最多 8 秒；仍然抢不到就明确报错并告诉你哪个端口被占，而不是拉起一个假的内核。停止时也会等进程真正退出、端口真正交还后才返回。

### v1.0.1 —— 卸载插件时把宿主带崩

早期版本卸载时抛 `TypeError: Cannot read properties of undefined (reading 'catch')`，直接把 DeepSeek Harness 主进程打死。原因是几个后端（内核、attach）的 `dispose()` 是同步方法返回 `undefined`，而调用方按 async 处理了它的返回值。现在每个后端单独 try/catch 结算，一个关不掉不会中断其余 teardown。

1.0.1 修了一个崩溃：**每次禁用插件都会把整个 DSH 主进程打死**。原因是 `KernelBackend.dispose()` 和 `AttachBackend.dispose()` 是同步函数、返回 `undefined`，而 `Facade.dispose()` 里写的是 `this.kernel.dispose().catch(...)` —— `undefined.catch` 直接抛，DSH 把 teardown 期间的异常判为 fatal load failure。现在 `dispose()` 逐个后端 `await` 并各自 `try`/`catch`，回归测试覆盖了同步、异步、抛异常三种后端签名。

用 1.0.1 及以后版本的用户无需做任何事。

## 环境要求

- DeepSeek Harness 44.x
- 内置浏览器那条通道需要 **Windows**（要写 Windows 系统代理）。Node 侧接管与平台无关，但目前浏览器通道只在 Windows 上可用；其他平台上这个开关会明确报告「不支持」，而不是假装成功。
- 需要一个 **HTTP** 代理端点。只有 SOCKS 的地址会被明确拒绝，不会静默回落到直连。

## 许可证

MIT，见 [LICENSE](LICENSE)。
