/**
 * dsh-proxy — browser half.
 *
 * Renders the sidebar entry and the full console. All state and every action go
 * over same-origin routes under `/dsh-proxy/api`, which the harness web server
 * already serves to this page, so the desktop console and the optional browser
 * console drive exactly the same Host state.
 *
 * Layout follows the shape a Clash-family user already knows: a section rail on
 * the left, proxy groups as a chip row, nodes as a card grid with latency, and
 * separate pages for subscriptions, configuration files, logs and settings.
 *
 * No JSX and no dependency on the host's UI primitives: plain
 * React.createElement plus one scoped stylesheet. Everything shown is real
 * state read from the Host; there is no placeholder data.
 */

/* eslint-disable */
window.__ModuleLoader__.load({
  id: 'dsh-clash-online',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useCallback } = React

    const NS = 'dsh-proxy.ui'
    const PANEL_ID = 'dsh-proxy'

    /* ------------------------------------------------------------------ text */

    const zh = {
      'nav.panel': '代理',
      'nav.back': '返回会话',
      'nav.title': '代理控制台',
      'nav.subtitle': '让 DSH 的每一次出站请求都走这里选中的代理',

      'page.overview': '概览',
      'page.proxies': '代理',
      'page.rules': '规则',
      'page.subs': '订阅',
      'page.profiles': '配置',
      'page.logs': '日志',
      'page.attach': '客户端',
      'page.dsh': 'DSH 接管',
      'page.settings': '设置',

      'status.connected': '已连接',
      'status.disconnected': '未连接',
      'status.running': '运行中',
      'status.stopped': '已停止',

      'backend.attach': '现有客户端',
      'backend.kernel': '内置内核',

      'mode.rule': '规则',
      'mode.global': '全局',
      'mode.direct': '直连',

      'card.backend': '后端',
      'card.mode': '代理模式',
      'card.node': '当前节点',
      'card.nodes': '{count} 个节点',
      'card.traffic': '流量',
      'card.rate': '{down}/s ↓ · {up}/s ↑',
      'card.total': '累计 {down} ↓ · {up} ↑',
      'card.active': '{count} 个活动连接',
      'card.ports': '端口',

      'quick.title': '快捷操作',
      'quick.start': '启动内核',
      'quick.stop': '停止内核',
      'quick.restart': '重启内核',
      'quick.scan': '扫描客户端',
      'quick.settings': '打开设置',

      'node.search': '搜索节点',
      'node.testAll': '测延迟',
      'node.testing': '测试中…',
      'node.empty': '暂无节点',
      'node.current': '当前',
      'node.notSelectable': '自动选择组，由内核决定',
      'node.urltestHint': '自动选择组由内核在成员中挑选，可以直接测速，但无法手动固定其中一个。',
      'node.testFailed': '延迟测试失败：{reason}',
      'node.testNoAnswer': '所选测试地址没有节点应答，换一组节点或换一个测试地址再试。',

      'attach.title': '接入正在运行的客户端',
      'attach.hint': '只读取客户端的管理接口，不修改它的配置，也不会关闭它。',
      'attach.scan': '扫描客户端',
      'attach.scanning': '扫描中…',
      'attach.scanAgain': '重新扫描',
      'attach.none': '未发现正在运行的 Clash 系客户端。请先启动一个，或改用内置内核。',
      'attach.unreachable': '发现客户端，但控制接口没有响应。请在该客户端里开启 External Controller / API。',
      'attach.connect': '接入',
      'attach.disconnect': '断开',
      'attach.connectedTo': '已接入',
      'attach.manual': '手动接入',
      'attach.transport': '传输方式',
      'attach.host': '控制器地址',
      'attach.port': '控制器端口',
      'attach.pipe': '命名管道',
      'attach.secret': 'API 密钥（可选）',
      'attach.manualConnect': '手动连接',
      'attach.http': 'HTTP',
      'attach.pipeName': '命名管道',
      'attach.version': '版本',
      'attach.ports': '端口',
      'attach.mixed': '混合',
      'attach.socks': 'Socks',
      'attach.httpPort': 'HTTP',
      'attach.closeConnections': '关闭全部连接',
      'attach.closeConnectionsConfirm': '关闭已接入客户端上的全部活动连接？',
      'kernel.stopConfirm': '确认停止',
      'kernel.core': '内核二进制',
      'kernel.coreNone': '未找到内核二进制，点击「下载内核」获取。',
      'kernel.download': '下载内核',
      'kernel.downloading': '下载中（可能需要几分钟）…',
      'kernel.mixed': '混合端口',
      'kernel.controller': '控制器端口',
      'kernel.logLevel': '日志级别',
      'kernel.delayUrl': '延迟测试地址',
      'kernel.save': '保存',
      'kernel.portsHint': '修改端口后需要重启内核才会生效；控制器端口只在 127.0.0.1 上提供。',
      'kernel.geo': 'GeoIP 数据库',
      'kernel.geoReady': '已就绪',
      'kernel.geoMissing': '缺失 {list}，首次启动会联网下载',

      'profile.title': '配置文件',
      'profile.dropHint': '把 .yaml / .yml 文件拖到这里，或点击选择文件',
      'profile.name': '配置名称',
      'profile.import': '导入',
      'profile.use': '启用',
      'profile.using': '使用中',
      'profile.delete': '删除',
      'profile.deleteConfirm': '删除这个配置文件？',
      'profile.none': '还没有配置文件。导入订阅、本地文件或粘贴 YAML 都会出现在这里。',
      'profile.summary': '{proxies} 个节点 · {groups} 个组 · {rules} 条规则',
      'profile.fromUrl': '从链接导入',

      'sub.title': '订阅',
      'sub.url': '订阅链接',
      'sub.name': '名称',
      'sub.add': '添加订阅',
      'sub.updateAll': '全部更新',
      'sub.remove': '移除',
      'sub.removeConfirm': '移除这个订阅？已下载的配置文件会保留。',
      'sub.none': '还没有订阅。填入机场提供的 Clash 订阅链接即可开始。',
      'sub.updated': '更新于 {when}',
      'sub.never': '从未更新',
      'sub.update': '更新',
      'sub.updating': '更新中…',

      'logs.title': '运行日志',
      'logs.clear': '清空',
      'logs.empty': '暂无日志。',
      'logs.refresh': '刷新',
      'logs.filter': '过滤',
      'logs.auto': '自动刷新',
      'logs.source.memory': '内存',
      'logs.source.file': '文件',

      'rules.search': '搜索规则',
      'rules.hint': '共 {total} 条，显示 {from}–{to}。规则由当前后端按顺序匹配，这里是只读视图。',
      'rules.type': '类型',
      'rules.payload': '匹配内容',
      'rules.target': '策略',
      'rules.hits': '命中',
      'rules.empty': '没有匹配的规则',
      'rules.prev': '上一页',
      'rules.next': '下一页',
      'logs.hint': '显示内核进程的标准输出与错误输出，最多保留 800 行。',

      'dsh.title': '让 DSH 走这个代理',
      'dsh.hint': '打开后，DeepSeek Harness 自己的模型请求、联网搜索和网页抓取都会走这里选中的代理；关闭后立即恢复直连，不需要重启。',
      'dsh.on': 'DSH 正在走代理',
      'dsh.off': 'DSH 当前直连',
      'dsh.enable': '让 DSH 走代理',
      'dsh.disable': '恢复直连',
      'dsh.route': '出口',
      'dsh.routeHint': '这是 DSH 出站请求实际使用的代理地址，由当前运行的后端决定。',
      'dsh.needBackend': '先启动内置内核，或接入一个正在运行的客户端，才有可用的代理端口。',
      'dsh.probe': '测试连通性',
      'dsh.probing': '测试中…',
      'dsh.probeOk': '连通正常 · {ms} ms · HTTP {status}',
      'dsh.probeFail': '连通失败：{error}',
      'dsh.probeIdle': '还没有测试过。改完设置后点一次「测试连通性」即可确认 DSH 真的能出去。',
      'dsh.offWarn': '关闭后 DSH 会回到直连。如果当前网络本身无法直连，模型请求会失败。',
      'dsh.loopback': '回环地址（127.0.0.1、localhost）始终直连，避免把 DSH 自己的本地服务绕进代理。',
      'dsh.browserTitle': '内置浏览器',
      'dsh.browserOn': '已走代理',
      'dsh.browserOff': '未接管',
      'dsh.browserHint': '右侧栏的浏览器是独立的 Chromium 网络栈，不受上面那条路由影响。开启后插件会把 Windows 系统代理指向内核端口，内置浏览器就会跟随；关闭或退出时按快照还原成你原来的设置。',
      'dsh.browserTurnOn': '让浏览器也走代理',
      'dsh.browserTurnOff': '停止接管浏览器',
      'dsh.browserRestore': '还原系统代理',
      'dsh.browserUnsupported': '内置浏览器接管目前只在 Windows 上可用。',
      'dsh.browserNeedsRoute': '先让 DSH 走代理，浏览器才有可用的端口。',
      'dsh.browserSnapshot': '已保存原设置：{proxy}（{time}）',
      'dsh.browserNone': '直连',
      'notify.browserOn': '内置浏览器已走代理',
      'notify.browserOff': '已停止接管内置浏览器',
      'notify.browserRestored': '系统代理已还原',
      'settings.dataPath': '数据目录',
      'settings.dataPathHint': '插件自身的数据都放在这个目录，卸载时删除它即可清理干净。',
      'settings.core': '内核与端口',

      'notify.saved': '已保存',
      'notify.savedRestart': '已保存，重启内核后生效',
      'notify.connected': '已接入',
      'notify.disconnected': '已断开',
      'notify.started': '内核已启动',
      'notify.stopped': '内核已停止',
      'notify.restarted': '内核已重启',
      'notify.modeChanged': '模式已切换',
      'notify.selected': '已切换节点',
      'notify.dshOn': 'DSH 已开始走代理',
      'notify.dshOff': 'DSH 已恢复直连',
      'notify.dshProbe': '连通性测试完成',
      'notify.imported': '已导入',
      'notify.deleted': '已删除',
      'notify.updated': '已更新',
      'notify.closedConnections': '连接已关闭',
      'notify.downloaded': '内核已下载',
      'notify.profileUsed': '已切换到该配置',
      'profile.reloadFailed': '配置已保存，但内核没能加载它：{error}',
      'notify.subAdded': '订阅已添加',

      'loading': '加载中…',
      'error.retry': '重试',
      'confirm.ok': '确认',
      'common.cancel': '取消',
    }

    const en = {
      'nav.panel': 'Proxy',
      'nav.back': 'Back to chat',
      'nav.title': 'Proxy console',
      'nav.subtitle': 'Send every outbound request from DeepSeek Harness through the proxy chosen here.',

      'page.overview': 'Overview',
      'page.proxies': 'Proxies',
      'page.rules': 'Rules',
      'page.subs': 'Subscriptions',
      'page.profiles': 'Profiles',
      'page.logs': 'Logs',
      'page.attach': 'Client',
      'page.dsh': 'DSH routing',
      'page.settings': 'Settings',

      'status.connected': 'Connected',
      'status.disconnected': 'Disconnected',
      'status.running': 'Running',
      'status.stopped': 'Stopped',

      'backend.attach': 'Existing client',
      'backend.kernel': 'Built-in kernel',

      'mode.rule': 'Rule',
      'mode.global': 'Global',
      'mode.direct': 'Direct',

      'card.backend': 'Backend',
      'card.mode': 'Proxy mode',
      'card.node': 'Current node',
      'card.nodes': '{count} nodes',
      'card.traffic': 'Traffic',
      'card.rate': '{down}/s down · {up}/s up',
      'card.total': '{down} down · {up} up total',
      'card.active': '{count} active connections',
      'card.ports': 'Ports',

      'quick.title': 'Quick actions',
      'quick.start': 'Start kernel',
      'quick.stop': 'Stop kernel',
      'quick.restart': 'Restart kernel',
      'quick.scan': 'Scan clients',
      'quick.settings': 'Open settings',

      'node.search': 'Search nodes',
      'node.testAll': 'Test latency',
      'node.testing': 'Testing…',
      'node.empty': 'No nodes',
      'node.current': 'Current',
      'node.notSelectable': 'Automatic group, chosen by the kernel',
      'node.urltestHint': 'This group is picked by the kernel; you can test its members but not pin one.',
      'node.testFailed': 'Latency test failed: {reason}',
      'node.testNoAnswer': 'no member answered the test URL; try another group or another test address.',

      'attach.title': 'Attach to a running client',
      'attach.hint': 'Reads that client’s controller API only. It never edits the client’s configuration and never closes it.',
      'attach.scan': 'Scan for clients',
      'attach.scanning': 'Scanning…',
      'attach.scanAgain': 'Scan again',
      'attach.none': 'No running Clash-family client was found. Start one, or use the built-in kernel.',
      'attach.unreachable': 'A client is running but its controller does not answer. Enable External Controller / API in that client.',
      'attach.connect': 'Attach',
      'attach.disconnect': 'Disconnect',
      'attach.connectedTo': 'Attached to',
      'attach.manual': 'Attach manually',
      'attach.transport': 'Transport',
      'attach.host': 'Controller host',
      'attach.port': 'Controller port',
      'attach.pipe': 'Named pipe',
      'attach.secret': 'API secret (optional)',
      'attach.manualConnect': 'Connect',
      'attach.http': 'HTTP',
      'attach.pipeName': 'Named pipe',
      'attach.version': 'Version',
      'attach.ports': 'Ports',
      'attach.mixed': 'Mixed',
      'attach.socks': 'SOCKS',
      'attach.httpPort': 'HTTP',
      'attach.closeConnections': 'Close all connections',
      'attach.closeConnectionsConfirm': 'Close every active connection on the attached client?',
      'kernel.stopConfirm': 'Confirm stop',
      'kernel.core': 'Kernel binary',
      'kernel.coreNone': 'No kernel binary found. Use “Download kernel” to fetch one.',
      'kernel.download': 'Download kernel',
      'kernel.downloading': 'Downloading (this can take minutes)…',
      'kernel.mixed': 'Mixed port',
      'kernel.controller': 'Controller port',
      'kernel.logLevel': 'Log level',
      'kernel.delayUrl': 'Latency test URL',
      'kernel.save': 'Save',
      'kernel.portsHint': 'A port change takes effect after the next kernel restart. The controller listens on 127.0.0.1 only.',
      'kernel.geo': 'GeoIP databases',
      'kernel.geoReady': 'Ready',
      'kernel.geoMissing': 'Missing {list}; a first start fetches them from the network',

      'profile.title': 'Configuration files',
      'profile.dropHint': 'Drop a .yaml / .yml file here, or click to choose one',
      'profile.name': 'Profile name',
      'profile.import': 'Import',
      'profile.use': 'Use',
      'profile.using': 'In use',
      'profile.delete': 'Delete',
      'profile.deleteConfirm': 'Delete this configuration file?',
      'profile.none': 'No configuration file yet. A subscription, a local file or pasted YAML all appear here.',
      'profile.summary': '{proxies} proxies · {groups} groups · {rules} rules',
      'profile.fromUrl': 'Import from a URL',

      'sub.title': 'Subscriptions',
      'sub.url': 'Subscription URL',
      'sub.name': 'Name',
      'sub.add': 'Add subscription',
      'sub.updateAll': 'Update all',
      'sub.remove': 'Remove',
      'sub.removeConfirm': 'Remove this subscription? Its downloaded configuration file stays.',
      'sub.none': 'No subscription yet. Paste the Clash subscription link from your provider to begin.',
      'sub.updated': 'Updated {when}',
      'sub.never': 'Never updated',
      'sub.update': 'Update',
      'sub.updating': 'Updating…',

      'logs.title': 'Kernel log',
      'logs.clear': 'Clear',
      'logs.empty': 'No log lines yet.',
      'logs.refresh': 'Refresh',
      'logs.filter': 'Filter',
      'logs.auto': 'Auto refresh',
      'logs.source.memory': 'memory',
      'logs.source.file': 'file',
      'logs.hint': 'Standard output and error of the kernel process, up to 800 lines.',

      'rules.search': 'Search rules',
      'rules.hint': '{total} rules in total, showing {from}–{to}. Rules are matched in order by the current backend; this view is read-only.',
      'rules.type': 'Type',
      'rules.payload': 'Payload',
      'rules.target': 'Target',
      'rules.hits': 'Hits',
      'rules.empty': 'No rule matches the filter',
      'rules.prev': 'Previous',
      'rules.next': 'Next',

      'dsh.title': 'Send DSH through this proxy',
      'dsh.hint': 'When on, DeepSeek Harness sends its own model calls, web searches and page fetches through the proxy selected here. Turning it off restores a direct connection immediately, with no restart.',
      'dsh.on': 'DSH is going through the proxy',
      'dsh.off': 'DSH is connecting directly',
      'dsh.enable': 'Route DSH through the proxy',
      'dsh.disable': 'Restore direct connection',
      'dsh.route': 'Exit',
      'dsh.routeHint': 'This is the proxy address DSH outbound requests actually use, decided by whichever backend is running.',
      'dsh.needBackend': 'Start the built-in kernel or attach to a running client first; there is no proxy port to route through yet.',
      'dsh.probe': 'Test connectivity',
      'dsh.probing': 'Testing…',
      'dsh.probeOk': 'Reachable · {ms} ms · HTTP {status}',
      'dsh.probeFail': 'Unreachable: {error}',
      'dsh.probeIdle': 'Not tested yet. After changing settings, run one connectivity test to confirm DSH really gets out.',
      'dsh.offWarn': 'Turning this off returns DSH to a direct connection. If this network cannot reach the internet directly, model calls will fail.',
      'dsh.loopback': 'Loopback addresses (127.0.0.1, localhost) always stay direct, so DSH never routes its own local services through the proxy.',
      'dsh.browserTitle': 'Sidebar browser',
      'dsh.browserOn': 'proxied',
      'dsh.browserOff': 'direct',
      'dsh.browserHint': 'The sidebar browser runs its own Chromium network stack, which the route above never touches. Turning this on points the Windows system proxy at the kernel port so the browser follows, and puts your previous setting back when you turn it off or quit.',
      'dsh.browserTurnOn': 'Route the browser too',
      'dsh.browserTurnOff': 'Stop routing the browser',
      'dsh.browserRestore': 'Restore the system proxy',
      'dsh.browserUnsupported': 'Routing the sidebar browser is only available on Windows.',
      'dsh.browserNeedsRoute': 'Route DSH first; the browser needs a port to point at.',
      'dsh.browserSnapshot': 'Saved your own setting: {proxy} ({time})',
      'dsh.browserNone': 'direct',
      'notify.browserOn': 'The sidebar browser now uses the proxy',
      'notify.browserOff': 'The sidebar browser is no longer routed',
      'notify.browserRestored': 'System proxy restored',
      'settings.dataPath': 'Data directory',
      'settings.dataPathHint': 'Everything this plugin owns lives here; deleting this directory removes it completely.',
      'settings.core': 'Kernel and ports',

      'notify.saved': 'Saved',
      'notify.savedRestart': 'Saved; restart the kernel to apply',
      'notify.connected': 'Attached',
      'notify.disconnected': 'Disconnected',
      'notify.started': 'Kernel started',
      'notify.stopped': 'Kernel stopped',
      'notify.restarted': 'Kernel restarted',
      'notify.modeChanged': 'Mode changed',
      'notify.selected': 'Node selected',
      'notify.dshOn': 'DSH now goes through the proxy',
      'notify.dshOff': 'DSH is back on the direct connection',
      'notify.dshProbe': 'Connectivity test finished',
      'notify.imported': 'Imported',
      'notify.deleted': 'Deleted',
      'notify.updated': 'Updated',
      'notify.closedConnections': 'Connections closed',
      'notify.downloaded': 'Kernel downloaded',
      'notify.profileUsed': 'Profile switched',
      'profile.reloadFailed': 'The profile is saved, but the kernel could not load it: {error}',
      'notify.subAdded': 'Subscription added',

      'loading': 'Loading…',
      'error.retry': 'Retry',
      'confirm.ok': 'Confirm',
      'common.cancel': 'Cancel',
    }

    /* ------------------------------------------------------------------- css */

    const CSS = `
      .dsp-root{--dsp-ease:cubic-bezier(.32,.72,0,1);--dsp-ease-out:cubic-bezier(.16,1,.3,1);--dsp-soft:0 1px 2px rgba(16,24,40,.04),0 8px 24px -12px rgba(16,24,40,.16);
        display:flex;flex-direction:column;gap:16px;padding:20px 24px 28px;max-width:1100px;margin:14px auto;width:calc(100% - 24px);box-sizing:border-box;
        background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 88%,transparent);
        -webkit-backdrop-filter:blur(26px) saturate(1.2);backdrop-filter:blur(26px) saturate(1.2);
        border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,rgba(16,24,40,.09)) 80%,transparent);border-radius:18px;
        box-shadow:0 1px 2px rgba(16,24,40,.04),0 18px 48px -28px rgba(16,24,40,.35);
        color:var(--dsw-alias-label-primary,#1f2329);font-size:13px;line-height:1.55;
        font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI Variable Text","Segoe UI",system-ui,"PingFang SC","Microsoft YaHei",
          "Apple Color Emoji","Segoe UI Emoji","Segoe UI Symbol","Noto Color Emoji",sans-serif;
        -webkit-font-smoothing:antialiased}
      /* Monospaced blocks listed below repeat the emoji fallbacks for the same reason. */
      .dsp-root *{box-sizing:border-box}
      .dsp-root ::selection{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 22%,transparent)}

      /* ---- header ---- */
      .dsp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;animation:dsp-fade .34s var(--dsp-ease-out) both}
      .dsp-head h1{margin:0;font-size:20px;font-weight:680;letter-spacing:-.022em;line-height:1.25}
      .dsp-head .sub{margin:3px 0 0;color:var(--dsw-alias-label-tertiary,#8a919c);font-size:12px;letter-spacing:-.005em}
      .dsp-head .side{display:flex;align-items:center;gap:8px}
      .dsp-back{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.09));
        background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#4b5563);border-radius:9px;padding:6px 12px;font-size:12px;
        cursor:pointer;white-space:nowrap;font-family:inherit;letter-spacing:-.005em;
        transition:background .18s var(--dsp-ease),transform .12s var(--dsp-ease),box-shadow .18s var(--dsp-ease)}
      .dsp-back:hover{background:var(--dsw-alias-bg-layer-2,#f4f6f8);box-shadow:var(--dsp-soft)}
      .dsp-back:active{transform:scale(.97)}

      /* ---- shell ---- */
      .dsp-body{display:grid;grid-template-columns:184px minmax(0,1fr);gap:16px;align-items:start}
      .dsp-rail{display:flex;flex-direction:column;gap:1px;padding:6px;position:sticky;top:10px;
        background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 82%,transparent);
        -webkit-backdrop-filter:blur(18px) saturate(1.5);backdrop-filter:blur(18px) saturate(1.5);
        border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.07));border-radius:14px;box-shadow:var(--dsp-soft);
        animation:dsp-fade .4s var(--dsp-ease-out) both}
      .dsp-rail button{display:flex;align-items:center;gap:9px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#4b5563);
        padding:8px 10px;border-radius:9px;font-size:12.5px;cursor:pointer;text-align:left;font-family:inherit;white-space:nowrap;letter-spacing:-.005em;
        transition:background .18s var(--dsp-ease),color .18s var(--dsp-ease),transform .14s var(--dsp-ease)}
      .dsp-rail button:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1f2329) 6%,transparent);color:var(--dsw-alias-label-primary,#1f2329)}
      .dsp-rail button:active{transform:scale(.985)}
      .dsp-rail button.on{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 13%,transparent);color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600}
      .dsp-rail .ico{width:15px;height:15px;flex:0 0 auto;display:block;opacity:.9}
      .dsp-rail .dot{margin-left:auto;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#22c55e);
        box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 18%,transparent);animation:dsp-pulse 2.6s ease-in-out infinite}
      .dsp-main{display:flex;flex-direction:column;gap:13px;min-width:0}
      .dsp-page{display:flex;flex-direction:column;gap:13px;min-width:0;animation:dsp-in .3s var(--dsp-ease-out) both}

      /* ---- panels & cards ---- */
      .dsp-panel{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.07));border-radius:14px;
        padding:16px 18px;box-shadow:var(--dsp-soft);transition:box-shadow .22s var(--dsp-ease),transform .22s var(--dsp-ease)}
      .dsp-panel>h2{margin:0 0 13px;font-size:13.5px;font-weight:660;letter-spacing:-.012em;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .dsp-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(172px,1fr));gap:11px}
      .dsp-card{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.07));border-radius:14px;
        padding:13px 15px;min-width:0;box-shadow:var(--dsp-soft);
        transition:transform .24s var(--dsp-ease),box-shadow .24s var(--dsp-ease),border-color .24s var(--dsp-ease)}
      .dsp-card:hover{transform:translateY(-1px);box-shadow:0 1px 2px rgba(16,24,40,.05),0 14px 32px -16px rgba(16,24,40,.24)}
      .dsp-card h3{margin:0 0 7px;font-size:10.5px;font-weight:640;text-transform:uppercase;letter-spacing:.055em;color:var(--dsw-alias-label-tertiary,#8a919c)}
      .dsp-card .v{font-size:14.5px;font-weight:640;letter-spacing:-.012em;word-break:break-word;line-height:1.35}
      .dsp-card .m{color:var(--dsw-alias-label-tertiary,#8a919c);font-size:11.5px;margin-top:4px;word-break:break-word}

      /* ---- controls ---- */
      .dsp-pill{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;padding:2px 9px;border-radius:999px;letter-spacing:-.003em;
        background:color-mix(in srgb,var(--dsw-alias-label-primary,#1f2329) 7%,transparent);color:var(--dsw-alias-label-secondary,#4b5563);
        transition:background .18s var(--dsp-ease),color .18s var(--dsp-ease)}
      .dsp-pill.ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 16%,transparent);color:var(--dsw-alias-state-success-primary,#15803d)}
      .dsp-pill.err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 16%,transparent);color:var(--dsw-alias-state-error-primary,#b91c1c)}
      .dsp-seg{display:inline-flex;padding:2px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#1f2329) 7%,transparent);position:relative}
      .dsp-seg button{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#4b5563);padding:5px 13px;font-size:12px;cursor:pointer;
        font-family:inherit;white-space:nowrap;border-radius:8px;letter-spacing:-.005em;
        transition:background .22s var(--dsp-ease),color .22s var(--dsp-ease),box-shadow .22s var(--dsp-ease),transform .14s var(--dsp-ease)}
      .dsp-seg button:hover:not(:disabled):not(.on){color:var(--dsw-alias-label-primary,#1f2329)}
      .dsp-seg button.on{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2329);font-weight:620;
        box-shadow:0 1px 2px rgba(16,24,40,.10),0 2px 6px -2px rgba(16,24,40,.14)}
      .dsp-seg button:active:not(:disabled){transform:scale(.97)}
      .dsp-seg button:disabled{opacity:.45;cursor:default}
      .dsp-row{display:flex;flex-wrap:wrap;gap:9px;align-items:center}
      .dsp-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.11));
        background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2329);border-radius:9px;padding:7px 14px;font-size:12.5px;
        cursor:pointer;white-space:nowrap;font-family:inherit;letter-spacing:-.005em;text-decoration:none;
        transition:background .18s var(--dsp-ease),border-color .18s var(--dsp-ease),transform .12s var(--dsp-ease),box-shadow .18s var(--dsp-ease)}
      .dsp-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,#f4f6f8);box-shadow:0 1px 2px rgba(16,24,40,.06)}
      .dsp-btn:active:not(:disabled){transform:scale(.97)}
      .dsp-btn.primary{background:var(--dsw-alias-brand-primary,#2563eb);border-color:transparent;color:#fff;font-weight:600;
        box-shadow:0 1px 2px rgba(37,99,235,.24),0 6px 16px -8px rgba(37,99,235,.6)}
      .dsp-btn.primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 88%,#000)}
      .dsp-btn.danger{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 34%,transparent)}
      .dsp-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 9%,transparent)}
      .dsp-btn.ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary,#4b5563)}
      .dsp-btn:disabled{opacity:.45;cursor:default}
      .dsp-input{width:100%;border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.12));background:var(--dsw-alias-bg-layer-1,#fff);
        color:var(--dsw-alias-label-primary,#1f2329);border-radius:9px;padding:7px 11px;font-size:12.5px;font-family:inherit;letter-spacing:-.005em;
        transition:border-color .18s var(--dsp-ease),box-shadow .18s var(--dsp-ease),background .18s var(--dsp-ease)}
      .dsp-input::placeholder{color:var(--dsw-alias-label-tertiary,#a3a9b3)}
      .dsp-input:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary,#1f2329) 20%,transparent)}
      .dsp-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#2563eb);
        box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 18%,transparent)}
      .dsp-select{width:auto;min-width:120px;border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.12));background:var(--dsw-alias-bg-layer-1,#fff);
        color:var(--dsw-alias-label-primary,#1f2329);border-radius:9px;padding:7px 11px;font-size:12.5px;font-family:inherit;
        transition:border-color .18s var(--dsp-ease),box-shadow .18s var(--dsp-ease)}
      .dsp-select:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#2563eb);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 18%,transparent)}
      .dsp-field{display:flex;flex-direction:column;gap:5px;min-width:150px;flex:1}
      .dsp-field>label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,#4b5563);letter-spacing:-.003em}
      .dsp-plain{border:none;background:transparent;padding:0;font-size:12.5px;word-break:break-all;color:var(--dsw-alias-label-primary,#1f2329)}
      .dsp-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a919c);margin-top:8px;line-height:1.5}
      .dsp-warn{font-size:11.5px;color:var(--dsw-alias-state-warn-primary,#b45309);margin-top:8px;padding:7px 10px;border-radius:8px;
        background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 12%,transparent)}
      .dsp-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 12%,transparent);color:var(--dsw-alias-state-error-primary,#b91c1c);
        border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 26%,transparent);border-radius:10px;padding:9px 12px;font-size:12px;
        margin-top:10px;word-break:break-word;animation:dsp-in .24s var(--dsp-ease-out) both}
      .dsp-empty{color:var(--dsw-alias-label-tertiary,#8a919c);font-size:12.5px;text-align:center;padding:26px 10px}

      /* ---- tables, lists ---- */
      .dsp-table{width:100%;border-collapse:collapse;font-size:12px;margin-top:10px;table-layout:fixed}
      .dsp-table th{text-align:left;font-weight:640;font-size:10.5px;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#8a919c);
        padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.08));white-space:nowrap}
      .dsp-table th:nth-child(1){width:56px}
      .dsp-table th:nth-child(2){width:124px}
      .dsp-table th:nth-child(4){width:150px}
      .dsp-table th:nth-child(5){width:64px}
      .dsp-table td{padding:7px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.05));vertical-align:top;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:background .15s var(--dsp-ease)}
      .dsp-table td.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji";font-size:11.5px}
      .dsp-table td.num{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#8a919c)}
      .dsp-table tr:hover td{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1f2329) 3.5%,transparent)}
      .dsp-list{display:flex;flex-direction:column;gap:8px;margin-top:10px}
      .dsp-item{display:flex;align-items:center;gap:10px;border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.08));border-radius:11px;
        padding:11px 13px;flex-wrap:wrap;background:var(--dsw-alias-bg-layer-1,#fff);
        transition:border-color .2s var(--dsp-ease),box-shadow .2s var(--dsp-ease),transform .2s var(--dsp-ease)}
      .dsp-item:hover{box-shadow:0 1px 2px rgba(16,24,40,.04),0 10px 22px -16px rgba(16,24,40,.3)}
      .dsp-item.on{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 55%,transparent);
        box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 40%,transparent)}
      .dsp-item .grow{flex:1 1 200px;min-width:0}
      .dsp-item .nm{font-weight:620;font-size:12.5px;word-break:break-all;letter-spacing:-.005em}
      .dsp-item .det{color:var(--dsw-alias-label-tertiary,#8a919c);font-size:11px;margin-top:2px;word-break:break-all}
      .dsp-item .why{flex:1 1 100%;order:9;color:var(--dsw-alias-label-tertiary,#8a919c);font-size:11px;word-break:break-word}

      /* ---- proxy groups & node grid ---- */
      .dsp-chips{display:flex;gap:7px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:thin}
      .dsp-chips::-webkit-scrollbar{height:6px}
      .dsp-chips::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1f2329) 16%,transparent);border-radius:99px}
      .dsp-chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.1));
        background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#4b5563);border-radius:999px;padding:5px 13px;font-size:12px;
        cursor:pointer;white-space:nowrap;font-family:inherit;flex:0 0 auto;letter-spacing:-.005em;
        transition:background .2s var(--dsp-ease),color .2s var(--dsp-ease),border-color .2s var(--dsp-ease),transform .12s var(--dsp-ease),box-shadow .2s var(--dsp-ease)}
      .dsp-chip:hover{background:var(--dsw-alias-bg-layer-2,#f4f6f8);box-shadow:0 1px 2px rgba(16,24,40,.06)}
      .dsp-chip:active{transform:scale(.97)}
      .dsp-chip.on{background:var(--dsw-alias-label-primary,#1f2329);border-color:transparent;color:var(--dsw-alias-bg-layer-1,#fff);font-weight:600}
      .dsp-chip .cnt{font-size:10.5px;opacity:.7;font-variant-numeric:tabular-nums}
      .dsp-nodes{display:grid;grid-template-columns:repeat(auto-fill,minmax(202px,1fr));gap:9px;margin-top:6px}
      .dsp-node{display:flex;align-items:center;gap:9px;border:1px solid var(--dsw-alias-border-l1,rgba(16,24,40,.08));
        background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;border-radius:11px;padding:10px 11px;cursor:pointer;text-align:left;font-family:inherit;
        font-size:12.5px;min-width:0;letter-spacing:-.005em;
        transition:background .18s var(--dsp-ease),border-color .18s var(--dsp-ease),transform .16s var(--dsp-ease),box-shadow .2s var(--dsp-ease)}
      .dsp-node:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,#f6f8fa);transform:translateY(-1px);
        box-shadow:0 1px 2px rgba(16,24,40,.05),0 10px 22px -16px rgba(16,24,40,.34)}
      .dsp-node:active:not(:disabled){transform:scale(.985)}
      .dsp-node.on{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 60%,transparent);
        box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 45%,transparent);
        background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 7%,transparent)}
      .dsp-node:disabled{opacity:.5;cursor:default}
      .dsp-node .nm{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsp-node .dl{flex:0 0 auto;font-variant-numeric:tabular-nums;font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8a919c);
        transition:color .2s var(--dsp-ease)}
      .dsp-node .dl.ok{color:var(--dsw-alias-state-success-primary,#15803d)}
      .dsp-node .dl.mid{color:var(--dsw-alias-state-warn-primary,#b45309)}
      .dsp-node .dl.bad{color:var(--dsw-alias-state-error-primary,#dc2626)}
      .dsp-node .reg{flex:0 0 auto;font-size:10px;color:var(--dsw-alias-label-tertiary,#8a919c)}

      /* ---- logs, dropzone, toasts ---- */
      .dsp-log{background:#0f1115;color:#d5dae2;border-radius:11px;padding:11px 13px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji";
        font-size:11.5px;line-height:1.6;max-height:360px;overflow:auto;white-space:pre-wrap;word-break:break-all;margin:0;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.04)}
      .dsp-log::-webkit-scrollbar{width:8px;height:8px}
      .dsp-log::-webkit-scrollbar-thumb{background:rgba(255,255,255,.16);border-radius:99px}
      .dsp-drop{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;
        border:1px dashed var(--dsw-alias-border-l2,rgba(16,24,40,.18));border-radius:12px;padding:20px 14px;
        color:var(--dsw-alias-label-tertiary,#8a919c);font-size:12px;cursor:pointer;text-align:center;
        transition:border-color .2s var(--dsp-ease),background .2s var(--dsp-ease),color .2s var(--dsp-ease),transform .18s var(--dsp-ease)}
      .dsp-drop:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 45%,transparent);
        background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 4%,transparent);color:var(--dsw-alias-label-secondary,#4b5563)}
      .dsp-drop.hot{border-color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 8%,transparent);
        color:var(--dsw-alias-brand-primary,#2563eb);transform:scale(1.005)}
      .dsp-toasts{position:fixed;right:20px;bottom:20px;display:flex;flex-direction:column;gap:8px;z-index:9999;pointer-events:none}
      .dsp-toast{background:color-mix(in srgb,var(--dsw-alias-bg-overlay,#1f2329) 92%,transparent);color:#fff;border-radius:11px;padding:10px 15px;
        font-size:12.5px;letter-spacing:-.005em;max-width:340px;word-break:break-word;
        box-shadow:0 8px 32px -8px rgba(0,0,0,.4),0 2px 8px rgba(0,0,0,.2);
        -webkit-backdrop-filter:blur(20px) saturate(1.4);backdrop-filter:blur(20px) saturate(1.4);
        animation:dsp-toast-in .34s var(--dsp-ease-out) both}
      .dsp-toast.err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 94%,transparent)}
      .dsp-spin{display:inline-block;width:12px;height:12px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;
        animation:dsp-rot .7s linear infinite;vertical-align:-1px}
      .dsp-spin.dark{border-color:color-mix(in srgb,var(--dsw-alias-label-primary,#1f2329) 18%,transparent);
        border-top-color:var(--dsw-alias-label-secondary,#4b5563)}

      @keyframes dsp-rot{to{transform:rotate(360deg)}}
      @keyframes dsp-fade{from{opacity:0}to{opacity:1}}
      @keyframes dsp-in{from{opacity:0;transform:translateY(6px) scale(.996)}to{opacity:1;transform:none}}
      @keyframes dsp-toast-in{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:none}}
      @keyframes dsp-pulse{0%,100%{opacity:1}50%{opacity:.55}}

      @media (prefers-reduced-motion:reduce){
        .dsp-root *{animation:none!important;transition:none!important}
      }
      @media (max-width:760px){
        .dsp-body{grid-template-columns:1fr}
        .dsp-rail{flex-direction:row;overflow-x:auto;position:static}
        .dsp-rail .dot{display:none}
        .dsp-nodes{grid-template-columns:1fr}
      }
    `

    function injectCss() {
      if (typeof document === 'undefined') return
      const cssId = 'dsh-proxy/client.css'
      const existing = document.querySelector('style[data-plugin-css="' + cssId + '"]')
      // A reloaded plugin keeps the page it is already running in, so the old
      // stylesheet is still in the document with stale rules. Overwriting its
      // text keeps the panel correct without asking the user to refresh.
      if (existing) {
        if (existing.textContent !== CSS) existing.textContent = CSS
        return
      }
      const tag = document.createElement('style')
      tag.setAttribute('data-plugin', 'dsh-proxy')
      tag.setAttribute('data-plugin-css', cssId)
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /* ------------------------------------------------------------------- api */

    const API = '/dsh-proxy/api/'

    async function apiGet(route, query) {
      const url = new URL(API + route, window.location.origin)
      if (query) {
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
        }
      }
      const res = await fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data && data.error ? data.error : 'request failed')
      return data
    }

    async function apiPost(route, body) {
      const res = await fetch(API + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-proxy': '1', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body || {}),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data && data.error ? data.error : 'request failed')
      return data
    }

    /* ------------------------------------------------------------ formatting */

    function fmtBytes(n) {
      const value = Number(n) || 0
      if (value < 1024) return value + ' B'
      const units = ['KB', 'MB', 'GB', 'TB']
      let v = value
      let u = -1
      while (v >= 1024 && u < units.length - 1) {
        v /= 1024
        u += 1
      }
      return v.toFixed(v >= 100 ? 0 : 1) + ' ' + units[u]
    }

    function fmtDelay(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return '—'
      return value + ' ms'
    }

    function delayClass(ms) {    /* A latency answer carries its own verdict: mihomo replies 200 with an
     empty map when nothing answered, and the host adds `ok:false` plus the
     reason when the controller refused the request outright. */
    function delayFailure(t, result) {
      if (!result) return t('node.testFailed', { reason: t('node.testNoAnswer') })
      if (result.ok === false) {
        return t('node.testFailed', { reason: String(result.error || t('node.testNoAnswer')) })
      }
      const count = result.delays && typeof result.delays === 'object' ? Object.keys(result.delays).length : 0
      if (count === 0) return t('node.testNoAnswer')
      return ''
    }


      const value = Number(ms) || 0
      if (value <= 0) return 'bad'
      if (value < 150) return 'ok'
      if (value < 400) return 'mid'
      return 'bad'
    }

    function fmtAge(stamp) {
      const value = Number(stamp) || 0
      if (value <= 0) return ''
      const seconds = Math.max(0, Math.round((Date.now() - value) / 1000))
      if (seconds < 60) return Math.round(seconds) + 's'
      if (seconds < 3600) return Math.round(seconds / 60) + 'm'
      if (seconds < 86400) return Math.round(seconds / 3600) + 'h'
      return Math.round(seconds / 86400) + 'd'
    }

    /**
     * Names a subscription delivered as UTF-8 bytes decoded as Windows-1252
     * arrive as "ä¸´æ—¶" instead of "临时". The bytes land in the C1/C2 range and
     * 0x80-0x9F come through as punctuation (0x97 becomes an em dash), so the
     * repair reverses the full CP1252 table instead of assuming Latin-1.
     *
     * This only changes what the UI shows. The proxy keeps the exact string it
     * was handed, so selecting a node still sends the original name.
     */
    const CP1252_HIGH = [
      0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
      0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f,
      0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
      0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
    ]

    const CP1252_BYTES = new Map()
    CP1252_HIGH.forEach((code, index) => {
      if (code >= 0x80 && code <= 0x9f) return
      CP1252_BYTES.set(code, 0x80 + index)
    })
    for (let byte = 0xa0; byte <= 0xff; byte += 1) CP1252_BYTES.set(byte, byte)

    const CJK_TEXT = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/

    function cp1252Byte(char) {
      return CP1252_BYTES.get(char.codePointAt(0))
    }

    function decodeStrictUtf8(bytes) {
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        return null
      }
    }

    /** Read a run of mojibake characters back as UTF-8, or leave it alone. */
    function repairMojibakeRun(run) {
      const bytes = new Uint8Array(run.length)
      for (let index = 0; index < run.length; index += 1) {
        const byte = cp1252Byte(run[index])
        if (byte === undefined) return run
        bytes[index] = byte
      }
      const whole = decodeStrictUtf8(bytes)
      if (whole !== null && CJK_TEXT.test(whole)) return whole
      // Mixed names exist (a CJK prefix followed by ASCII): keep the longest clean prefix
      // that turns into CJK text and leave the damaged remainder untouched.
      for (let size = bytes.length - 1; size >= 2; size -= 1) {
        const part = decodeStrictUtf8(bytes.subarray(0, size))
        if (part !== null && CJK_TEXT.test(part)) return part + run.slice(size)
      }
      return run
    }

    function displayName(name) {
      const raw = String(name == null ? '' : name)
      if (raw === '') return ''
      let out = ''
      let run = ''
      for (const char of raw) {
        if (char.codePointAt(0) >= 0x80 && cp1252Byte(char) !== undefined) {
          run += char
          continue
        }
        if (run !== '') {
          out += repairMojibakeRun(run)
          run = ''
        }
        out += char
      }
      return run === '' ? out : out + repairMojibakeRun(run)
    }

    function modeLabel(t, mode) {
      return mode === 'global' ? t('mode.global') : mode === 'direct' ? t('mode.direct') : t('mode.rule')
    }

    /** The group a user actually reaches the network through, in listing order. */
    function primaryGroup(groups) {
      const usable = groups.filter((group) => group.now && group.type !== 'Direct' && group.type !== 'Reject')
      return usable.find((group) => group.selectable) || usable[0] || null
    }

    /* --------------------------------------------------------------- reasons */

    function icon(kind) {
      const common = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', className: 'ico', 'aria-hidden': true }
      const stroke = { stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }
      if (kind === 'proxies') {
        return h('svg', common, h('path', Object.assign({ d: 'M4 7h16M4 12h16M4 17h10' }, stroke)))
      }
      if (kind === 'subs') {
        return h('svg', common, h('path', Object.assign({ d: 'M4 6h16v12H4zM4 10h16' }, stroke)))
      }
      if (kind === 'profiles') {
        return h('svg', common, h('path', Object.assign({ d: 'M6 3h8l4 4v14H6zM14 3v4h4' }, stroke)))
      }
      if (kind === 'logs') {
        return h('svg', common, h('path', Object.assign({ d: 'M5 5h14v14H5zM8 9h8M8 13h6' }, stroke)))
      }
      if (kind === 'rules') {
        return h('svg', common, h('path', Object.assign({ d: 'M4 6h16M4 12h10M4 18h7M17 15l3 3-3 3M20 18h-5' }, stroke)))
      }
      if (kind === 'attach') {
        return h('svg', common, h('path', Object.assign({ d: 'M9 15l6-6M8 7l1-1a3 3 0 014 4l-1 1M16 17l-1 1a3 3 0 01-4-4l1-1' }, stroke)))
      }
      if (kind === 'dsh') {
        return h('svg', common, h('path', Object.assign({ d: 'M5 12a7 7 0 0112-4.9M19 12a7 7 0 01-12 4.9M17 3v4h-4M7 21v-4h4' }, stroke)))
      }
      if (kind === 'settings') {
        return h('svg', common, h('path', Object.assign({ d: 'M12 9a3 3 0 100 6 3 3 0 000-6zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4' }, stroke)))
      }
      return h('svg', common, h('path', Object.assign({ d: 'M4 13h6l2 4h2l2-4h4M12 3l7 4v5c0 4.4-2.9 8.2-7 9-4.1-.8-7-4.6-7-9V7l7-4z' }, stroke)))
    }

    function PanelIcon({ size }) {
      const edge = typeof size === 'number' && size > 0 ? size : 16
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': true, style: { display: 'block', color: 'currentColor' },
      },
        h('path', { d: 'M12 3l7 4v5c0 4.4-2.9 8.2-7 9-4.1-.8-7-4.6-7-9V7l7-4z', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round' }),
        h('path', { d: 'M8.6 9.3h6.8M8.6 13.1h4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
      )
    }

    /* -------------------------------------------------------------- controls */

    function useConfirm() {
      const [armed, setArmed] = useState(false)
      useEffect(() => {
        if (!armed) return
        const id = setTimeout(() => setArmed(false), 4000)
        return () => clearTimeout(id)
      }, [armed])
      return { armed, arm: () => setArmed(true), disarm: () => setArmed(false) }
    }

    function useToasts() {
      const [toasts, setToasts] = useState([])
      const idRef = useRef(0)
      const push = useCallback((text, kind) => {
        const id = ++idRef.current
        setToasts((list) => list.concat([{ id, text, kind }]))
        setTimeout(() => setToasts((list) => list.filter((item) => item.id !== id)), 4200)
      }, [])
      return { toasts, push }
    }

    function ToastStack({ toasts }) {
      return h('div', { className: 'dsp-toasts' },
        toasts.map((toast) => h('div', { key: toast.id, className: 'dsp-toast' + (toast.kind === 'error' ? ' err' : '') }, toast.text)),
      )
    }

    function Card({ title, value, note, children }) {
      return h('div', { className: 'dsp-card' },
        h('h3', null, title),
        h('div', { className: 'v' }, value),
        note ? h('div', { className: 'm' }, note) : null,
        children || null,
      )
    }

    function StatusLine({ t, backend, running }) {
      return h('span', { className: 'dsp-pill' + (running ? ' ok' : '') },
        running ? t('status.' + (backend === 'kernel' ? 'running' : 'connected')) : t('status.' + (backend === 'kernel' ? 'stopped' : 'disconnected')),
      )
    }

    function ModeSwitch({ t, mode, disabled, onChange }) {
      return h('div', { className: 'dsp-seg', role: 'group' },
        ['rule', 'global', 'direct'].map((item) => h('button', {
          key: item,
          className: mode === item ? 'on' : '',
          disabled: disabled === true,
          onClick: () => onChange(item),
        }, modeLabel(t, item))),
      )
    }

    /* ------------------------------------------------------------------ rail */

    const SECTIONS = [
      { key: 'overview', label: 'page.overview', icon: 'overview' },
      { key: 'proxies', label: 'page.proxies', icon: 'proxies' },
      { key: 'rules', label: 'page.rules', icon: 'rules' },
      { key: 'profiles', label: 'page.profiles', icon: 'profiles' },
      { key: 'subs', label: 'page.subs', icon: 'subs' },
      { key: 'logs', label: 'page.logs', icon: 'logs' },
      { key: 'attach', label: 'page.attach', icon: 'attach' },
      { key: 'dsh', label: 'page.dsh', icon: 'dsh' },
      { key: 'settings', label: 'page.settings', icon: 'settings' },
    ]

    function Rail({ t, page, onPick, kernelRunning, attachConnected }) {
      return h('nav', { className: 'dsp-rail' },
        SECTIONS.map((section) => h('button', {
          key: section.key,
          className: page === section.key ? 'on' : '',
          onClick: () => onPick(section.key),
        },
          icon(section.icon),
          h('span', null, t(section.label)),
          section.key === 'proxies' && (kernelRunning || attachConnected) ? h('span', { className: 'dot' }) : null,
        )),
      )
    }

    /* -------------------------------------------------------------- overview */

    function OverviewPage({ t, state, active, groups, mode, traffic, goSection, run, busy, backToConversation }) {
      const kernel = state.kernel || {}
      const attach = state.attach || {}
      const primary = primaryGroup(groups || [])
      const primaryNode = primary ? (primary.nodes || []).find((node) => node.name === primary.now) : null
      const connected = active === 'kernel' ? kernel.running : attach.connected
      const confirm = useConfirm()
      const configs = (active === 'kernel' ? kernel.configs : attach.configs) || {}
      const totalNodes = (groups || []).reduce((sum, group) => sum + (group.nodes || []).length, 0)

      // A short preview of the group the user actually reaches the network through,
      // so the landing page answers "what am I going out through" without a click.
      const preview = primary ? (primary.nodes || []).filter((node) => node.type !== 'Direct' && node.type !== 'Reject').slice(0, 12) : []

      return h(React.Fragment, null,
        h('div', { className: 'dsp-cards' },
          h(Card, {
            title: t('card.backend'),
            value: active === 'kernel' ? t('backend.kernel') : t('backend.attach'),
            note: connected
              ? active === 'kernel'
                ? (kernel.version ? 'mihomo ' + kernel.version + (kernel.pid ? ' · PID ' + kernel.pid : '') : t('status.running'))
                : (attach.connection ? String(attach.connection.label || attach.connection.endpoint || '') : '')
              : t('status.disconnected'),
          }),
          h(Card, {
            title: t('card.mode'),
            value: modeLabel(t, mode),
            note: t('card.ports') + ' ' + (configs.mixedPort || '—'),
          }),
          h(Card, {
            title: primary ? primary.name : t('card.node'),
            value: primary ? displayName(primary.now) : '—',
            note: connected
              ? fmtDelay(primaryNode ? primaryNode.delay : primary ? primary.delay : 0) + ' · ' + t('card.nodes', { count: totalNodes })
              : t('status.disconnected'),
          }),
          h(Card, {
            title: t('card.traffic'),
            value: traffic ? t('card.rate', { down: fmtBytes(traffic.down), up: fmtBytes(traffic.up) }) : '—',
            note: traffic
              ? t('card.total', { down: fmtBytes(traffic.downTotal), up: fmtBytes(traffic.upTotal) }) + (traffic.active ? ' · ' + t('card.active', { count: traffic.active }) : '')
              : '',
          }),
        ),

        h('div', { className: 'dsp-panel' },
          h('div', { className: 'dsp-row', style: { justifyContent: 'space-between' } },
            h('h2', { style: { margin: 0 } }, t('quick.title')),
            connected ? h(StatusLine, { t, backend: active, running: true }) : null,
          ),
          h('div', { className: 'dsp-row', style: { marginTop: 10 } },
            active === 'kernel'
              ? (kernel.running
                ? h(React.Fragment, null,
                    h('button', { className: 'dsp-btn', disabled: busy, onClick: () => void run(() => apiPost('kernel/restart'), t('notify.restarted')) }, t('quick.restart')),
                    h('button', {
                      className: 'dsp-btn danger',
                      disabled: busy,
                      onClick: () => {
                        if (!confirm.armed) { confirm.arm(); return }
                        confirm.disarm()
                        void run(() => apiPost('kernel/stop'), t('notify.stopped'))
                      },
                    }, confirm.armed ? t('kernel.stopConfirm') : t('quick.stop')),
                  )
                : h('button', { className: 'dsp-btn primary', disabled: busy || kernel.starting, onClick: () => void run(() => apiPost('kernel/start'), t('notify.started')) }, t('quick.start')))
              : h('button', { className: 'dsp-btn primary', disabled: busy, onClick: () => goSection('attach') }, t('quick.scan')),
            h('button', { className: 'dsp-btn', onClick: () => goSection('proxies') }, t('page.proxies')),
            h('button', { className: 'dsp-btn', onClick: () => goSection('profiles') }, t('page.profiles')),
            h('button', { className: 'dsp-btn', onClick: () => goSection('subs') }, t('page.subs')),
            h('button', { className: 'dsp-btn', onClick: () => goSection('logs') }, t('page.logs')),
            h('button', { className: 'dsp-btn', onClick: () => goSection('settings') }, t('quick.settings')),
            h('button', {
              className: state.dsh && state.dsh.enabled ? 'dsp-btn' : 'dsp-btn primary',
              disabled: busy,
              onClick: () => void run(
                () => apiPost(state.dsh && state.dsh.enabled ? 'dsh/disable' : 'dsh/enable', {}),
                state.dsh && state.dsh.enabled ? t('notify.dshOff') : t('notify.dshOn'),
              ),
            }, state.dsh && state.dsh.enabled ? t('dsh.disable') : t('dsh.enable')),
            h('button', { className: 'dsp-btn ghost', onClick: () => goSection('dsh') }, t('page.dsh') + ' →'),
          ),
          kernel.error ? h('div', { className: 'dsp-error' }, kernel.error) : null,
        ),

        primary && h('div', { className: 'dsp-panel' },
          h('div', { className: 'dsp-row', style: { justifyContent: 'space-between' } },
            h('h2', { style: { margin: 0 } }, displayName(primary.name)),
            h('button', { className: 'dsp-btn ghost', onClick: () => goSection('proxies') }, t('page.proxies') + ' →'),
          ),
          h('div', { className: 'dsp-hint', style: { marginTop: 2 } }, t('node.current') + ': ' + (displayName(primary.now) || '—')),
          h('div', { className: 'dsp-nodes' },
            preview.map((node) => h('button', {
              key: node.name,
              className: 'dsp-node' + (node.name === primary.now ? ' on' : ''),
              disabled: busy || !primary.selectable,
              title: node.name,
              onClick: () => void run(() => apiPost('select', { group: primary.name, name: node.name, backend: active }), t('notify.selected')),
            },
              h('span', { className: 'nm' }, displayName(node.name)),
              h('span', { className: 'dl ' + delayClass(node.delay) }, fmtDelay(node.delay)),
            )),
          ),
        ),
      )
    }

    /* --------------------------------------------------------------- proxies */

    function ProxiesPage({ t, state, active, groups, mode, run, busy }) {
      const connected = active === 'kernel' ? (state.kernel && state.kernel.running) : (state.attach && state.attach.connected)
      const [filter, setFilter] = useState('')
      const [picked, setPicked] = useState('')
      const [testing, setTesting] = useState(false)

      // Keep the picked group valid as groups come and go; default to the first
      // selectable one so the node grid is never empty on arrival.
      const current = groups.some((group) => group.name === picked)
        ? picked
        : (groups.find((group) => group.selectable) || groups[0] || { name: '' }).name
      const group = groups.find((item) => item.name === current) || null
      const query = filter.trim().toLowerCase()
      const nodes = group
        ? (query === '' ? group.nodes || [] : (group.nodes || []).filter((node) => node.name.toLowerCase().includes(query)))
        : []

      // Testing a whole group is one round trip; the refresh inside `run` pulls
      // the fresh latency values back into the cards.
      const testGroup = () => {
        if (!group || group.nodes.length === 0) return
        setTesting(true)
        void run(async () => {
          const result = await apiPost('delay', { group: group.name, timeout: 3000, backend: active })
          const reason = delayFailure(t, result)
          if (reason !== '') throw new Error(reason)
        }, null).finally(() => setTesting(false))
      }

      if (!connected) {
        return h('div', { className: 'dsp-panel' },
          h('h2', null, t('page.proxies')),
          h('div', { className: 'dsp-empty' }, active === 'kernel' ? t('kernel.coreNone') : t('attach.none')),
        )
      }

      return h(React.Fragment, null,
        h('div', { className: 'dsp-panel' },
          h('div', { className: 'dsp-row', style: { justifyContent: 'space-between' } },
            h('div', { className: 'dsp-row' },
              h(ModeSwitch, {
                t,
                mode,
                disabled: busy,
                onChange: (next) => void run(() => apiPost('mode', { mode: next, backend: active }), t('notify.modeChanged')),
              }),
            ),
            h('div', { className: 'dsp-row' },
              h('input', {
                className: 'dsp-input',
                style: { width: 190 },
                placeholder: t('node.search'),
                value: filter,
                onChange: (event) => setFilter(event.target.value),
              }),
              h('button', { className: 'dsp-btn', disabled: busy || testing || !group, onClick: () => void testGroup() },
                testing ? h('span', { className: 'dsp-spin dark' }) : null,
                testing ? t('node.testing') : t('node.testAll')),
            ),
          ),
          h('div', { className: 'dsp-chips' },
            groups.map((item) => h('button', {
              key: item.name,
              className: 'dsp-chip' + (item.name === current ? ' on' : ''),
              onClick: () => setPicked(item.name),
            },
              h('span', null, displayName(item.name)),
              h('span', { className: 'cnt' }, String((item.nodes || []).length)),
            )),
          ),
          group && h('div', { className: 'dsp-row', style: { justifyContent: 'space-between', marginTop: 2 } },
            h('span', { className: 'dsp-hint', style: { marginTop: 0 } },
              group.selectable ? t('node.current') + ': ' + (displayName(group.now) || '—') + (group.delay ? ' · ' + fmtDelay(group.delay) : '') : t('node.notSelectable')),
            group.type ? h('span', { className: 'dsp-pill' }, group.type) : null,
          ),
          h('div', { className: 'dsp-nodes' },
            nodes.length === 0
              ? h('div', { className: 'dsp-empty', style: { gridColumn: '1/-1' } }, t('node.empty'))
              : nodes.map((node) => h('button', {
                  key: node.name,
                  className: 'dsp-node' + (group && node.name === group.now ? ' on' : ''),
                  disabled: busy || !group || !group.selectable,
                  title: group && group.selectable ? node.name : t('node.urltestHint'),
                  onClick: () => void run(() => apiPost('select', { group: group.name, name: node.name, backend: active }), t('notify.selected')),
                },
                  h('span', { className: 'nm' }, displayName(node.name)),
                  node.region ? h('span', { className: 'reg' }, node.region) : null,
                  h('span', { className: 'dl ' + delayClass(node.delay) }, fmtDelay(node.delay)),
                )),
          ),
        ),
      )
    }

    /* -------------------------------------------------------------- profiles */

    function ProfilesPage({ t, state, run, busy }) {
      const kernel = state.kernel || {}
      const profiles = kernel.profiles || []
      const [form, setForm] = useState({ name: '', content: '' })
      const [urlForm, setUrlForm] = useState({ url: '', name: '' })
      const [dragging, setDragging] = useState(false)
      const [reading, setReading] = useState(false)
      const fileRef = useRef(null)

      const readFile = async (file) => {
        if (!file) return
        setReading(true)
        try {
          const text = await file.text()
          const base = String(file.name || 'profile').replace(/\.(ya?ml)$/i, '')
          setForm({ name: base, content: text })
        } catch (error) {
          await run(async () => { throw new Error('Could not read the file: ' + error.message) }, null)
        } finally {
          setReading(false)
        }
      }

      return h(React.Fragment, null,
        h('div', { className: 'dsp-panel' },
          h('h2', null, t('profile.title')),
          h('div', {
            className: 'dsp-drop' + (dragging ? ' hot' : ''),
            onClick: () => fileRef.current && fileRef.current.click(),
            onDragOver: (event) => { event.preventDefault(); setDragging(true) },
            onDragLeave: () => setDragging(false),
            onDrop: (event) => {
              event.preventDefault()
              setDragging(false)
              const file = event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null
              void readFile(file)
            },
          },
            reading ? h('span', { className: 'dsp-spin dark' }) : null,
            h('span', null, t('profile.dropHint')),
          ),
          h('input', {
            ref: fileRef,
            type: 'file',
            accept: '.yaml,.yml,text/yaml',
            style: { display: 'none' },
            onChange: (event) => void readFile(event.target.files ? event.target.files[0] : null),
          }),
          form.content !== '' && h(React.Fragment, null,
            h('div', { className: 'dsp-row', style: { marginTop: 12 } },
              h('div', { className: 'dsp-field' },
                h('label', null, t('profile.name')),
                h('input', { className: 'dsp-input', value: form.name, placeholder: 'profile-name', onChange: (event) => setForm({ ...form, name: event.target.value }) }),
              ),
              h('button', {
                className: 'dsp-btn primary',
                disabled: busy || form.name.trim() === '',
                onClick: () => void run(async () => {
                  const result = await apiPost('kernel/import-profile', { name: form.name, content: form.content })
                  if (result && result.error) throw new Error(t('profile.reloadFailed', { error: result.error }))
                  setForm({ name: '', content: '' })
                }, t('notify.imported')),
              }, t('profile.import')),
              h('button', { className: 'dsp-btn ghost', onClick: () => setForm({ name: '', content: '' }) }, t('common.cancel')),
            ),
            h('div', { className: 'dsp-hint' }, form.content.split('\n').length + ' 行 · ' + fmtBytes(form.content.length)),
          ),
        ),

        h('div', { className: 'dsp-panel' },
          h('h2', null, t('profile.fromUrl')),
          h('div', { className: 'dsp-row' },
            h('div', { className: 'dsp-field', style: { flex: 3 } },
              h('label', null, t('sub.url')),
              h('input', { className: 'dsp-input', value: urlForm.url, placeholder: 'https://…', onChange: (event) => setUrlForm({ ...urlForm, url: event.target.value }) }),
            ),
            h('div', { className: 'dsp-field' },
              h('label', null, t('sub.name')),
              h('input', { className: 'dsp-input', value: urlForm.name, placeholder: 'name', onChange: (event) => setUrlForm({ ...urlForm, name: event.target.value }) }),
            ),
            h('button', {
              className: 'dsp-btn primary',
              disabled: busy || urlForm.url.trim() === '',
              onClick: () => void run(async () => {
                const result = await apiPost('kernel/import-subscription', { url: urlForm.url, name: urlForm.name })
                if (result && result.error) throw new Error(t('profile.reloadFailed', { error: result.error }))
                setUrlForm({ url: '', name: '' })
              }, t('notify.imported')),
            }, t('profile.import')),
          ),
        ),

        h('div', { className: 'dsp-panel' },
          h('h2', null, t('page.profiles')),
          profiles.length === 0
            ? h('div', { className: 'dsp-empty' }, t('profile.none'))
            : h('div', { className: 'dsp-list', style: { marginTop: 0 } },
                profiles.map((profile) => h('div', {
                  key: profile.name,
                  className: 'dsp-item' + (profile.name === kernel.profile ? ' on' : ''),
                },
                  h('div', { className: 'grow' },
                    h('div', { className: 'nm' }, profile.name),
                    h('div', { className: 'det' },
                      fmtBytes(profile.size),
                      profile.updatedAt ? ' · ' + fmtAge(profile.updatedAt) : '',
                      profile.summary ? ' · ' + t('profile.summary', { proxies: profile.summary.proxies, groups: profile.summary.proxyGroups, rules: profile.summary.rules }) : '',
                    ),
                  ),
                  profile.name === kernel.profile
                    ? h('span', { className: 'dsp-pill ok' }, t('profile.using'))
                    : h('button', {
                        className: 'dsp-btn',
                        disabled: busy,
                        // Switching the file is not enough: a running kernel keeps
                        // serving the profile it started with until it is told to
                        // load the new one, so a refusal here is reported instead
                        // of showing "已切换" while traffic uses the old nodes.
                        onClick: () => void run(async () => {
                          const result = await apiPost('kernel/select-profile', { name: profile.name })
                          if (result && result.error) {
                            throw new Error(t('profile.reloadFailed', { error: result.error }))
                          }
                        }, t('notify.profileUsed')),
                      }, t('profile.use')),
                  h('button', {
                    className: 'dsp-btn danger',
                    disabled: busy,
                    onClick: () => {
                      if (!window.confirm(t('profile.deleteConfirm'))) return
                      void run(() => apiPost('kernel/delete-profile', { name: profile.name }), t('notify.deleted'))
                    },
                  }, t('profile.delete')),
                )),
              ),
        ),
      )
    }

    /* --------------------------------------------------------- subscriptions */

    function SubsPage({ t, state, run, busy }) {
      const subscriptions = (state.settings && state.settings.subscriptions) || []
      const [form, setForm] = useState({ url: '', name: '' })
      const [updating, setUpdating] = useState('')

      return h('div', { className: 'dsp-panel' },
        h('h2', null, t('sub.title')),
        h('div', { className: 'dsp-row' },
          h('div', { className: 'dsp-field', style: { flex: 3 } },
            h('label', null, t('sub.url')),
            h('input', { className: 'dsp-input', value: form.url, placeholder: 'https://…', onChange: (event) => setForm({ ...form, url: event.target.value }) }),
          ),
          h('div', { className: 'dsp-field' },
            h('label', null, t('sub.name')),
            h('input', { className: 'dsp-input', value: form.name, placeholder: 'name', onChange: (event) => setForm({ ...form, name: event.target.value }) }),
          ),
          h('button', {
            className: 'dsp-btn primary',
            disabled: busy || form.url.trim() === '',
            onClick: () => void run(async () => {
              await apiPost('kernel/import-subscription', { url: form.url, name: form.name })
              setForm({ url: '', name: '' })
            }, t('notify.subAdded')),
          }, t('sub.add')),
          h('button', {
            className: 'dsp-btn',
            disabled: busy || subscriptions.length === 0,
            onClick: () => {
              setUpdating('all')
              void run(() => apiPost('kernel/update-subscriptions'), t('notify.updated')).finally(() => setUpdating(''))
            },
          }, updating === 'all' ? h('span', { className: 'dsp-spin dark' }) : null, updating === 'all' ? t('sub.updating') : t('sub.updateAll')),
        ),
        subscriptions.length === 0
          ? h('div', { className: 'dsp-empty' }, t('sub.none'))
          : h('div', { className: 'dsp-list' },
              subscriptions.map((entry) => h('div', { key: entry.id, className: 'dsp-item' },
                h('div', { className: 'grow' },
                  h('div', { className: 'nm' }, entry.name),
                  h('div', { className: 'det' }, entry.url),
                  h('div', { className: 'det' },
                    entry.updatedAt ? t('sub.updated', { when: fmtAge(entry.updatedAt) + ' ago' }) : t('sub.never'),
                  ),
                ),
                h('button', {
                  className: 'dsp-btn',
                  disabled: busy || updating !== '',
                  onClick: () => {
                    setUpdating(entry.id)
                    void run(async () => {
                      // Refresh only re-downloads the file; the profile the user
                      // selected on the configuration page stays selected.
                      await apiPost('kernel/import-subscription', { url: entry.url, name: entry.name, activate: false })
                    }, t('notify.updated')).finally(() => setUpdating(''))
                  },
                }, updating === entry.id ? h('span', { className: 'dsp-spin dark' }) : null, updating === entry.id ? t('sub.updating') : t('sub.update')),
                h('button', {
                  className: 'dsp-btn danger',
                  disabled: busy,
                  onClick: () => {
                    if (!window.confirm(t('sub.removeConfirm'))) return
                    void run(() => apiPost('subscriptions/remove', { id: entry.id }), t('notify.deleted'))
                  },
                }, t('sub.remove')),
              )),
            ),
      )
    }

    /* ----------------------------------------------------------------- rules */

    function RulesPage({ t, active, state }) {
      const connected = active === 'kernel' ? (state.kernel && state.kernel.running) : (state.attach && state.attach.connected)
      const [filter, setFilter] = useState('')
      const [offset, setOffset] = useState(0)
      const [data, setData] = useState({ total: 0, rules: [] })
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const limit = 100

      const load = useCallback(async () => {
        if (!connected) { setData({ total: 0, rules: [] }); return }
        setLoading(true)
        try {
          const next = await apiGet('rules', { offset, limit, filter: filter.trim(), backend: active })
          setData({ total: next.total || 0, rules: next.rules || [] })
          setError('')
        } catch (problem) {
          setError(problem && problem.message ? problem.message : String(problem))
        } finally {
          setLoading(false)
        }
      }, [active, connected, filter, offset])

      useEffect(() => { void load() }, [load])

      if (!connected) {
        return h('div', { className: 'dsp-panel' },
          h('h2', null, t('page.rules')),
          h('div', { className: 'dsp-empty' }, active === 'kernel' ? t('kernel.coreNone') : t('attach.none')),
        )
      }

      const from = data.total === 0 ? 0 : offset + 1
      const to = Math.min(offset + limit, data.total)

      return h('div', { className: 'dsp-panel' },
        h('div', { className: 'dsp-row', style: { justifyContent: 'space-between' } },
          h('h2', { style: { margin: 0 } }, t('page.rules')),
          h('div', { className: 'dsp-row' },
            h('input', {
              className: 'dsp-input', style: { width: 200 }, placeholder: t('rules.search'), value: filter,
              onChange: (event) => { setOffset(0); setFilter(event.target.value) },
            }),
            h('button', { className: 'dsp-btn', disabled: loading, onClick: () => void load() },
              loading ? h('span', { className: 'dsp-spin dark' }) : null, t('logs.refresh')),
          ),
        ),
        h('div', { className: 'dsp-hint' }, t('rules.hint', { from, to, total: data.total })),
        error ? h('div', { className: 'dsp-error' }, error) : null,
        h('table', { className: 'dsp-table' },
          h('thead', null, h('tr', null,
            h('th', null, '#'), h('th', null, t('rules.type')), h('th', null, t('rules.payload')),
            h('th', null, t('rules.target')), h('th', null, t('rules.hits')),
          )),
          h('tbody', null,
            data.rules.length === 0
              ? h('tr', null, h('td', { colSpan: 5, className: 'dsp-empty' }, t('rules.empty')))
              : data.rules.map((rule) => h('tr', { key: String(rule.index) },
                  h('td', { className: 'num' }, String(rule.index + 1)),
                  h('td', null, h('span', { className: 'dsp-pill' }, rule.type || '—')),
                  h('td', { className: 'mono' }, rule.payload || '—'),
                  h('td', { className: 'mono' }, rule.proxy || '—'),
                  h('td', { className: 'num' }, rule.hits ? String(rule.hits) : ''),
                )),
          ),
        ),
        data.total > limit ? h('div', { className: 'dsp-row', style: { justifyContent: 'center', marginTop: 10 } },
          h('button', { className: 'dsp-btn', disabled: offset === 0, onClick: () => setOffset(Math.max(0, offset - limit)) }, t('rules.prev')),
          h('span', { className: 'dsp-hint', style: { margin: 0 } }, String(Math.floor(offset / limit) + 1) + ' / ' + String(Math.ceil(data.total / limit))),
          h('button', { className: 'dsp-btn', disabled: offset + limit >= data.total, onClick: () => setOffset(offset + limit) }, t('rules.next')),
        ) : null,
      )
    }

    /* ------------------------------------------------------------------ logs */

    function LogsPage({ t, kernel }) {
      const [logs, setLogs] = useState([])
      const [source, setSource] = useState('none')
      const [filter, setFilter] = useState('')
      const [auto, setAuto] = useState(true)
      const [loading, setLoading] = useState(false)

      const load = useCallback(async () => {
        setLoading(true)
        try {
          const data = await apiGet('kernel/logs', { limit: 400 })
          setLogs(data.lines || [])
          setSource(data.source || 'none')
        } catch {
          setLogs([])
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => { void load() }, [load, kernel.running])

      useEffect(() => {
        if (!auto) return
        const id = setInterval(() => { void load() }, 2500)
        return () => clearInterval(id)
      }, [auto, load])

      const query = filter.trim().toLowerCase()
      const visible = query === '' ? logs : logs.filter((line) => line.toLowerCase().includes(query))

      return h('div', { className: 'dsp-panel' },
        h('div', { className: 'dsp-row', style: { justifyContent: 'space-between' } },
          h('h2', { style: { margin: 0 } }, t('logs.title')),
          h('div', { className: 'dsp-row' },
            h('input', { className: 'dsp-input', style: { width: 160 }, placeholder: t('logs.filter'), value: filter, onChange: (event) => setFilter(event.target.value) }),
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: auto, onChange: (event) => setAuto(event.target.checked) }),
              t('logs.auto'),
            ),
            h('button', { className: 'dsp-btn', disabled: loading, onClick: () => void load() }, loading ? h('span', { className: 'dsp-spin dark' }) : null, t('logs.refresh')),
            h('button', {
              className: 'dsp-btn danger',
              onClick: () => void apiPost('kernel/clear-logs').then(() => { setLogs([]); setSource('none') }).catch(() => {}),
            }, t('logs.clear')),
          ),
        ),
        h('div', { className: 'dsp-hint' }, t('logs.hint') + ' · ' + t('logs.source.' + (source === 'file' ? 'file' : 'memory'))),
        visible.length > 0
          ? h('pre', { className: 'dsp-log' }, visible.join('\n'))
          : h('div', { className: 'dsp-empty' }, t('logs.empty')),
      )
    }

    /* ---------------------------------------------------------------- attach */

    function AttachPage({ t, attach, run, busy }) {
      const [scan, setScan] = useState(null)
      const [scanning, setScanning] = useState(false)
      const [manual, setManual] = useState({ transport: 'http', host: '127.0.0.1', port: '9090', pipe: '', secret: '' })
      const confirm = useConfirm()

      const doScan = useCallback(async () => {
        setScanning(true)
        try {
          setScan({
            ...(await apiGet('attach/scan')),
            // A built-in kernel on 127.0.0.1 would otherwise look like a
            // client, which is confusing in the one place that means "attach".
            attachSecret: '',
          })
        } catch (error) {
          setScan({ error: error.message })
        } finally {
          setScanning(false)
        }
      }, [])

      useEffect(() => { void doScan() }, [doScan])

      if (attach.connected && attach.connection) {
        const connection = attach.connection
        const configs = attach.configs || {}
        return h('div', { className: 'dsp-panel' },
          h('h2', null, t('attach.connectedTo'), h('span', { className: 'dsp-pill ok' }, t('status.connected'))),
          h('div', { className: 'dsp-row' },
            h('div', { className: 'dsp-field', style: { flex: 2 } },
              h('label', null, t('attach.version')),
              h('div', { className: 'dsp-plain' }, (connection.version || '—') + ' · ' + String(connection.label || connection.endpoint || '')),
            ),
            h('div', { className: 'dsp-field', style: { flex: 2 } },
              h('label', null, t('attach.ports')),
              h('div', { className: 'dsp-plain' },
                t('attach.mixed') + ' ' + (configs.mixedPort || '—') + ' · ' +
                t('attach.socks') + ' ' + (configs.socksPort || '—') + ' · ' +
                t('attach.httpPort') + ' ' + (configs.httpPort || '—')),
            ),
          ),
          h('div', { className: 'dsp-row', style: { marginTop: 12 } },
            h('button', {
              className: 'dsp-btn danger',
              disabled: busy,
              onClick: () => {
                if (!confirm.armed) { confirm.arm(); return }
                confirm.disarm()
                void run(() => apiPost('attach/disconnect'), t('notify.disconnected'))
              },
            }, confirm.armed ? t('confirm.ok') : t('attach.disconnect')),
            h('button', {
              className: 'dsp-btn',
              disabled: busy,
              onClick: () => {
                if (!window.confirm(t('attach.closeConnectionsConfirm'))) return
                void run(() => apiPost('attach/close-connections'), t('notify.closedConnections'))
              },
            }, t('attach.closeConnections')),
          ),
          h('div', { className: 'dsp-hint' }, t('attach.hint')),
        )
      }

      const candidates = (scan && scan.candidates) || []
      const reachable = candidates.filter((candidate) => candidate.reachable)

      return h(React.Fragment, null,
        h('div', { className: 'dsp-panel' },
          h('h2', null, t('attach.title')),
          h('div', { className: 'dsp-row' },
            h('button', { className: 'dsp-btn primary', disabled: scanning || busy, onClick: () => void doScan() },
              scanning ? h('span', { className: 'dsp-spin' }) : null,
              scanning ? t('attach.scanning') : (scan ? t('attach.scanAgain') : t('attach.scan'))),
            reachable.length > 0 ? h('span', { className: 'dsp-pill ok' }, reachable.length + ' ✓') : null,
          ),
          h('div', { className: 'dsp-hint' }, t('attach.hint')),
          scan && scan.error && h('div', { className: 'dsp-error' }, scan.error),
          scan && !scan.error && candidates.length === 0 && h('div', { className: 'dsp-empty' }, t('attach.none')),
          scan && !scan.error && candidates.length > 0 && reachable.length === 0 && h('div', { className: 'dsp-warn' }, t('attach.unreachable')),
          candidates.length > 0 && h('div', { className: 'dsp-list' },
            candidates.map((candidate) => h('div', { key: candidate.key, className: 'dsp-item' + (candidate.reachable ? ' on' : '') },
              h('div', { className: 'grow' },
                h('div', { className: 'nm' }, candidate.label || candidate.endpoint || candidate.key),
                h('div', { className: 'det' },
                  candidate.client ? candidate.client + ' · ' : '',
                  candidate.version ? 'v' + candidate.version : '',
                  candidate.transport === 'pipe' ? ' · ' + t('attach.pipeName') : ' · ' + candidate.host + ':' + candidate.port),
              ),
              candidate.reachable
                ? h('button', {
                    className: 'dsp-btn primary',
                    disabled: busy,
                    onClick: () => void run(() => apiPost('attach/connect', { key: candidate.key }), t('notify.connected')),
                  }, t('attach.connect'))
                : h('span', { className: 'dsp-pill' }, t('status.disconnected')),
              !candidate.reachable && candidate.error ? h('div', { className: 'why' }, candidate.error) : null,
            )),
          ),
        ),

        h('div', { className: 'dsp-panel' },
          h('h2', null, t('attach.manual')),
          h('div', { className: 'dsp-row' },
            h('div', { className: 'dsp-field' },
              h('label', null, t('attach.transport')),
              h('select', {
                className: 'dsp-select',
                value: manual.transport,
                onChange: (event) => setManual({ ...manual, transport: event.target.value }),
              },
                h('option', { value: 'http' }, t('attach.http')),
                h('option', { value: 'pipe' }, t('attach.pipeName')),
              ),
            ),
            manual.transport === 'http'
              ? h(React.Fragment, null,
                  h('div', { className: 'dsp-field' },
                    h('label', null, t('attach.host')),
                    h('input', { className: 'dsp-input', value: manual.host, onChange: (event) => setManual({ ...manual, host: event.target.value }) }),
                  ),
                  h('div', { className: 'dsp-field' },
                    h('label', null, t('attach.port')),
                    h('input', { className: 'dsp-input', inputMode: 'numeric', value: manual.port, onChange: (event) => setManual({ ...manual, port: event.target.value }) }),
                  ),
                )
              : h('div', { className: 'dsp-field', style: { flex: 3 } },
                  h('label', null, t('attach.pipe')),
                  h('input', { className: 'dsp-input', value: manual.pipe, placeholder: '\\\\.\\pipe\\…', onChange: (event) => setManual({ ...manual, pipe: event.target.value }) }),
                ),
            h('div', { className: 'dsp-field', style: { flex: 2 } },
              h('label', null, t('attach.secret')),
              h('input', { className: 'dsp-input', type: 'password', autoComplete: 'off', value: manual.secret, onChange: (event) => setManual({ ...manual, secret: event.target.value }) }),
            ),
            h('button', {
              className: 'dsp-btn primary',
              disabled: busy || (manual.transport === 'pipe' ? manual.pipe.trim() === '' : manual.port.trim() === ''),
              onClick: () => {
                const endpoint = manual.transport === 'pipe'
                  ? { kind: 'pipe', pipe: manual.pipe }
                  : { kind: 'http', host: manual.host, port: Number(manual.port) }
                void run(() => apiPost('attach/connect', { endpoint, secret: manual.secret }), t('notify.connected'))
              },
            }, t('attach.manualConnect')),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ dsh */

    /**
     * The switch the plugin exists for: send the harness' own traffic through
     * the proxy. Everything else on this panel exists to make this work.
     */
    function DshPage({ t, state, run, busy }) {
      const dsh = state.dsh || {}
      const kernel = state.kernel || {}
      const attach = state.attach || {}
      const probe = dsh.lastProbe || null
      const browser = dsh.browser || { wanted: true, supported: false, applied: false, error: '' }
      const backendReady = kernel.running === true || attach.connected === true
      const [probing, setProbing] = useState(false)

      const probeLine = (() => {
        if (!probe) return h('div', { className: 'dsp-hint', style: { marginTop: 0 } }, t('dsh.probeIdle'))
        if (probe.ok) return h('div', { className: 'dsp-pill ok' }, t('dsh.probeOk', { ms: String(probe.ms || 0), status: String(probe.status || '—') }))
        return h('div', { className: 'dsp-warn' }, t('dsh.probeFail', { error: String(probe.error || probe.status || 'unknown') }))
      })()

      return h(React.Fragment, null,
        h('div', { className: 'dsp-panel' },
          h('h2', null, t('dsh.title'),
            h('span', { className: 'dsp-pill' + (dsh.enabled ? ' ok' : '') }, dsh.enabled ? t('dsh.on') : t('dsh.off')),
          ),
          h('div', { className: 'dsp-hint' }, t('dsh.hint')),
          h('div', { className: 'dsp-row', style: { marginTop: 12 } },
            dsh.enabled
              ? h('button', {
                  className: 'dsp-btn danger',
                  disabled: busy,
                  onClick: () => void run(() => apiPost('dsh/disable', {}), t('notify.dshOff')),
                }, t('dsh.disable'))
              : h('button', {
                  className: 'dsp-btn primary',
                  disabled: busy || !backendReady,
                  onClick: () => void run(() => apiPost('dsh/enable', {}), t('notify.dshOn')),
                }, t('dsh.enable')),
            h('button', {
              className: 'dsp-btn',
              disabled: busy || probing || !dsh.enabled,
              onClick: () => {
                setProbing(true)
                void run(() => apiPost('dsh/probe', {}), t('notify.dshProbe')).finally(() => setProbing(false))
              },
            }, probing ? h('span', { className: 'dsp-spin dark' }) : null, probing ? t('dsh.probing') : t('dsh.probe')),
          ),
          !backendReady ? h('div', { className: 'dsp-hint' }, t('dsh.needBackend')) : null,
          dsh.enabled ? null : h('div', { className: 'dsp-hint' }, t('dsh.offWarn')),
          dsh.error ? h('div', { className: 'dsp-error' }, dsh.error) : null,
        ),

        h('div', { className: 'dsp-panel' },
          h('h2', null, t('dsh.route')),
          h('div', { className: 'dsp-plain' }, dsh.proxyUrl ? dsh.proxyUrl : '—'),
          h('div', { className: 'dsp-hint' }, t('dsh.routeHint')),
          h('div', { className: 'dsp-row', style: { marginTop: 12 } }, probeLine),
          h('div', { className: 'dsp-hint' }, t('dsh.loopback')),
        ),

        // The sidebar browser keeps its own Chromium network stack, so it needs
        // its own switch and its own explanation of what that switch changes.
        h('div', { className: 'dsp-panel' },
          h('h2', null, t('dsh.browserTitle'),
            h('span', { className: 'dsp-pill' + (browser.applied ? ' ok' : '') },
              browser.applied ? t('dsh.browserOn') : t('dsh.browserOff')),
          ),
          h('div', { className: 'dsp-hint' }, t('dsh.browserHint')),
          browser.supported
            ? h('div', { className: 'dsp-row', style: { marginTop: 12 } },
                h('button', {
                  className: 'dsp-btn' + (browser.wanted ? '' : ' primary'),
                  disabled: busy || !dsh.enabled,
                  onClick: () => void run(
                    () => apiPost('dsh/browser', { on: !browser.wanted }),
                    browser.wanted ? t('notify.browserOff') : t('notify.browserOn'),
                  ),
                }, browser.wanted ? t('dsh.browserTurnOff') : t('dsh.browserTurnOn')),
                browser.applied
                  ? h('button', {
                      className: 'dsp-btn',
                      disabled: busy,
                      onClick: () => void run(() => apiPost('dsh/restore-browser', {}), t('notify.browserRestored')),
                    }, t('dsh.browserRestore'))
                  : null,
              )
            : h('div', { className: 'dsp-warn' }, t('dsh.browserUnsupported')),
          !dsh.enabled ? h('div', { className: 'dsp-hint' }, t('dsh.browserNeedsRoute')) : null,
          browser.applied ? h('div', { className: 'dsp-plain' }, browser.proxyUrl) : null,
          browser.snapshot
            ? h('div', { className: 'dsp-hint' },
                t('dsh.browserSnapshot', {
                  proxy: browser.snapshot.proxy || t('dsh.browserNone'),
                  time: new Date(browser.snapshot.takenAt || Date.now()).toLocaleString(),
                }))
            : null,
          browser.error ? h('div', { className: 'dsp-error' }, browser.error) : null,
        ),
      )
    }

    /* -------------------------------------------------------------- settings */

    function SettingsPage({ t, state, run, busy }) {
      const kernel = state.kernel || {}
      const settings = state.settings || {}
      const kernelSettings = settings.kernel || {}
      const [tune, setTune] = useState({ mixedPort: '', controllerPort: '', logLevel: 'info', delayTestUrl: '' })
      const [ready, setReady] = useState(false)
      const [downloading, setDownloading] = useState(false)

      useEffect(() => {
        if (ready) return
        if (!kernelSettings.controllerPort) return
        setTune({
          mixedPort: String(kernelSettings.mixedPort || ''),
          controllerPort: String(kernelSettings.controllerPort || ''),
          logLevel: kernelSettings.logLevel || 'info',
          delayTestUrl: settings.delayTestUrl || '',
        })
        setReady(true)
      }, [ready, kernelSettings, settings])

      const core = kernel.core
      const geo = kernel.geo || { present: [], missing: [] }

      return h(React.Fragment, null,
        h('div', { className: 'dsp-panel' },
          h('h2', null, t('settings.core')),
          h('div', { className: 'dsp-row' },
            h('div', { className: 'dsp-field' },
              h('label', null, t('kernel.mixed')),
              h('input', { className: 'dsp-input', inputMode: 'numeric', value: tune.mixedPort, onChange: (event) => setTune({ ...tune, mixedPort: event.target.value }) }),
            ),
            h('div', { className: 'dsp-field' },
              h('label', null, t('kernel.controller')),
              h('input', { className: 'dsp-input', inputMode: 'numeric', value: tune.controllerPort, onChange: (event) => setTune({ ...tune, controllerPort: event.target.value }) }),
            ),
            h('div', { className: 'dsp-field' },
              h('label', null, t('kernel.logLevel')),
              h('select', {
                className: 'dsp-select',
                value: tune.logLevel,
                onChange: (event) => setTune({ ...tune, logLevel: event.target.value }),
              }, ['debug', 'info', 'warning', 'error', 'silent'].map((level) => h('option', { key: level, value: level }, level))),
            ),
          ),
          h('div', { className: 'dsp-row', style: { marginTop: 10 } },
            h('div', { className: 'dsp-field', style: { flex: 3 } },
              h('label', null, t('kernel.delayUrl')),
              h('input', { className: 'dsp-input', value: tune.delayTestUrl, onChange: (event) => setTune({ ...tune, delayTestUrl: event.target.value }) }),
            ),
            h('button', {
              className: 'dsp-btn primary',
              disabled: busy,
              onClick: () => void run(async () => {
                await apiPost('settings', {
                  kernel: {
                    ...kernelSettings,
                    mixedPort: Number(tune.mixedPort),
                    controllerPort: Number(tune.controllerPort),
                    logLevel: tune.logLevel,
                  },
                  delayTestUrl: tune.delayTestUrl,
                })
                setReady(false)
              }, kernel.running ? t('notify.savedRestart') : t('notify.saved')),
            }, t('kernel.save')),
          ),
          h('div', { className: 'dsp-hint' }, t('kernel.portsHint')),
        ),

        h('div', { className: 'dsp-panel' },
          h('h2', null, t('kernel.core')),
          h('div', { className: 'dsp-row', style: { justifyContent: 'space-between' } },
            h('div', { className: 'grow', style: { minWidth: 0 } },
              h('div', { className: 'dsp-plain' }, core ? core.path + ' (' + fmtBytes(core.size) + ')' : t('kernel.coreNone')),
              core ? h('div', { className: 'dsp-hint', style: { marginTop: 4 } }, core.origin) : null,
            ),
            h('button', {
              className: 'dsp-btn',
              disabled: busy || downloading,
              onClick: () => {
                setDownloading(true)
                void run(() => apiPost('kernel/download-core', {}), t('notify.downloaded')).finally(() => setDownloading(false))
              },
            }, downloading ? h('span', { className: 'dsp-spin dark' }) : null, downloading ? t('kernel.downloading') : t('kernel.download')),
          ),
          h('div', { className: 'dsp-row', style: { marginTop: 10 } },
            h('span', { className: 'dsp-pill' + (geo.missing && geo.missing.length === 0 ? ' ok' : '') }, t('kernel.geo')),
            h('span', { className: 'dsp-hint', style: { marginTop: 0 } },
              geo.missing && geo.missing.length > 0
                ? t('kernel.geoMissing', { list: geo.missing.join(', ') })
                : t('kernel.geoReady') + ' · ' + (geo.present || []).length),
          ),
        ),

        h('div', { className: 'dsp-panel' },
          h('h2', null, t('settings.dataPath')),
          h('div', { className: 'dsp-plain' }, String(state.dataPath || '')),
          h('div', { className: 'dsp-hint' }, t('settings.dataPathHint')),
        ),
      )
    }

    /* ------------------------------------------------------------------ page */

    function ProxyPage({ t, backToConversation }) {
      const [state, setState] = useState(null)
      const [loadError, setLoadError] = useState('')
      const [page, setPage] = useState('overview')
      const [busy, setBusy] = useState(false)
      const { toasts, push } = useToasts()

      const load = useCallback(async () => {
        try {
          const data = await apiGet('state')
          setState(data)
          setLoadError('')
        } catch (error) {
          setLoadError(error.message || String(error))
        }
      }, [])

      useEffect(() => {
        void load()
        const id = setInterval(() => { void load() }, 3000)
        return () => clearInterval(id)
      }, [load])

      const run = useCallback(async (fn, okText) => {
        setBusy(true)
        try {
          await fn()
          if (okText) push(okText)
          await load()
        } catch (error) {
          push(error && error.message ? error.message : String(error), 'error')
        } finally {
          setBusy(false)
        }
      }, [load, push])

      if (state === null) {
        return h('div', { className: 'dsp-root' },
          h('div', { className: 'dsp-panel' }, loadError
            ? h('div', { className: 'dsp-error' }, loadError, ' ',
                h('button', { className: 'dsp-btn', onClick: () => void load() }, t('error.retry')))
            : h('div', { className: 'dsp-empty' },
                h('span', { className: 'dsp-spin dark' }), ' ', t('loading'))),
          h(ToastStack, { toasts }),
        )
      }

      const attach = state.attach || {}
      const kernel = state.kernel || {}
      // `active` comes from the host: it is the backend that is actually up,
      // falling back to the configured one, so both backends are never mixed.
      const active = state.active === 'kernel' ? 'kernel' : 'attach'
      const attached = active === 'kernel' ? kernel.groups || [] : attach.groups || []
      const mode = active === 'kernel' ? kernel.mode : attach.mode
      const traffic = active === 'kernel' ? kernel.traffic : attach.traffic
      const connected = active === 'kernel' ? kernel.running === true : attach.connected === true

      const backendSwitch = h('div', { className: 'dsp-seg', role: 'group' },
        [['attach', t('backend.attach')], ['kernel', t('backend.kernel')]].map(([key, label]) => h('button', {
          key,
          className: active === key ? 'on' : '',
          disabled: busy,
          onClick: () => {
            if (active === key) return
            // Picking a backend also brings it up, so the click always changes
            // what the console is showing instead of silently doing nothing.
            if (key === 'kernel') {
              void run(async () => {
                if (kernel.running !== true) await apiPost('kernel/start', {})
                await apiPost('backend', { backend: 'kernel' })
              }, null)
              return
            }
            if (attach.connected !== true) {
              setPage('attach')
              return
            }
            void run(() => apiPost('backend', { backend: 'attach' }), null)
          },
        }, label)),
      )

      return h('div', { className: 'dsp-root' },
        h('div', { className: 'dsp-head' },
          h('div', null,
            h('h1', null, t('nav.title')),
            h('p', { className: 'sub' }, t('nav.subtitle')),
          ),
          h('div', { className: 'side' },
            backendSwitch,
            h(StatusLine, { t, backend: active, running: connected }),
            state.dsh && state.dsh.enabled ? h('span', { className: 'dsp-pill ok' }, t('dsh.on')) : null,
            h('button', { className: 'dsp-back', onClick: backToConversation }, '←', t('nav.back')),
          ),
        ),
        h('div', { className: 'dsp-body' },
          h(Rail, {
            t,
            page,
            onPick: setPage,
            kernelRunning: kernel.running === true,
            attachConnected: attach.connected === true,
          }),
          h('div', { className: 'dsp-main' },
            h('div', { className: 'dsp-page', key: page },
              page === 'overview' && h(OverviewPage, {
                t, state, active, groups: attached, mode, traffic, run, busy,
                goSection: setPage,
                backToConversation,
              }),
              page === 'proxies' && h(ProxiesPage, { t, state, active, groups: attached, mode, run, busy }),
              page === 'rules' && h(RulesPage, { t, state, active }),
              page === 'profiles' && h(ProfilesPage, { t, state, run, busy }),
              page === 'subs' && h(SubsPage, { t, state, run, busy }),
              page === 'logs' && h(LogsPage, { t, kernel }),
              page === 'attach' && h(AttachPage, { t, attach, run, busy }),
              page === 'dsh' && h(DshPage, { t, state, run, busy }),
              page === 'settings' && h(SettingsPage, { t, state, run, busy }),
              kernel.error && page !== 'settings' ? h('div', { className: 'dsp-error' }, kernel.error) : null,
              // The attach backend keeps probing its last endpoint in the
              // background. While the built-in kernel is the one carrying
              // traffic, that failure is not this page's problem: showing it
              // everywhere painted a red banner over a perfectly healthy setup.
              attach.error && (active === 'attach' || page === 'attach')
                ? h('div', { className: 'dsp-error' }, attach.error)
                : null,
            ),
          ),
        ),
        h(ToastStack, { toasts }),
      )
    }

    /* -------------------------------------------------------------- register */

    function apply(ctx) {
      injectCss()
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-proxy: ui dictionaries')
      const t = ctx.locale.bind(NS)

      const backToConversation = () => {
        try {
          const layout = ctx.get('layout')
          if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(null)
        } catch {
          // A host without the layout service simply has no back navigation.
        }
      }

      const disposers = []

      try {
        disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ t, backToConversation }),
        }, ProxyPage)))
      } catch (error) {
        console.error('[dsh-proxy] main page failed to register:', error)
      }

      try {
        disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 5,
          locale: NS,
          label: () => t('nav.panel'),
        }, PanelIcon)))
      } catch (error) {
        console.error('[dsh-proxy] sidebar panel row failed to register:', error)
      }

      return () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* already gone */ }
        }
      }
    }

    return { apply, inject: ['slots', 'locale'], name: 'dsh-proxy-client' }
  },
})
