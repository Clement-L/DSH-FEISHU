# @local/dsh-feishu

把飞书 ⇄ DSH 的桥做成 **DSH 原生插件**：长连接跑在 DSH 宿主进程里，消息直接驱动宿主内的
agent，飞书会话就是 DSH 里的一条真实 session——手机上发起的活，回到电脑打开 DSH 能接着看。

## 为什么是插件而不是常驻进程

| | 常驻进程（旧做法） | 本插件 |
|---|---|---|
| 进程 | 独立进程 + 计划任务 | DSH 宿主里的一个插件行 |
| 干活方式 | 每条消息 `spawn dsh headless` | 进程内 `ctx.agents`，零冷启动 |
| 会话 | 自己维护 `state.json` | DSH 的 session，落盘、能在 UI 里打开 |
| 配置 | `.env` + 独立面板 | profile 的 `cordis.patch.yml` + `/feishu` 页 |
| 生命周期 | 自己管启停/自启 | 跟着 DSH 起落，HMR 热更新 |

**同一时间只能有一条长连接。** 同一个飞书应用开两条连接时，飞书是集群投递，
每条消息只会随机给其中一条——表现为「时不时没反应」。所以：一个飞书应用只绑一个
DSH 实例；别在别的机器/进程上再开同一套凭据。

## 多机器人

一行 = 一个机器人 = 一个飞书应用。行 id 和 `botName` 一一对应：

```yaml
- id: feishu-bridge            # botName: default
  name: "@local/dsh-feishu"
  config:
    botName: default
    appId: 'cli_aaa'
    appSecret: '...'
    dmAllow: ['ou_xxx']
    workdir: 'E:\buyu'

- id: feishu-bridge-work       # botName: work
  name: "@local/dsh-feishu"
  config:
    botName: work
    appId: 'cli_bbb'           # 必须是另一个飞书应用
    appSecret: '...'
    dmAllow: ['ou_xxx']
    workdir: 'E:\project'
```

各自独立的东西：长连接、白名单、工作目录、chat→session 映射、日志、状态文件、可用开关。
默认存储落在 `~/.dsh/storages/feishu-bridge/<botName>/`。

- **配置页可以新建/删除**：点「＋ 新建机器人」，填名字 + App ID/Secret，会往 profile 追加一行；
  同一个 App ID 绑第二个机器人会被拒绝（两条长连接会抢事件）。
- **新增的行必须写成 `- insert:` 列表项**。顶层裸 `- id: feishu-bridge-x` 会被 loader 当成
  "patch: entry ... not found" 静默忽略——这是「建了机器人、重启好几次还是未加载」的根因。
  配置页写的就是 insert 形状，几秒内宿主会自己把这一行加载起来，通常**不需要重启**。
- 代码（`lib/*.js`）改动才需要重启 DSH：宿主的热重载只重新执行已有插件的 `apply`，
  不会重新 import 模块。

## 安装

```powershell
# 装进当前 profile 的 bundles（会在 package.json 里加 link: 依赖）
& "C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe" `
  --expose-internals "C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" `
  plugin --profile desktop add link:E:/DSH-FEISHU/plugin
```

装完在 profile 的 `cordis.patch.yml` 里配这一行（默认机器人行 id 是 `feishu-bridge`）：

```yaml
- id: feishu-bridge
  name: "@local/dsh-feishu"
  config:
    botName: default
    appId: ''
    appSecret: ''
    domain: open.feishu.cn
    dmAllow: []
    groupAllow: []
    workdir: ''
    permissionMode: danger-full-access
    turnTimeoutMs: 3600000
    enabled: true
```

`appId` / `appSecret` 留空时会回落到环境变量 `LARK_APP_ID` / `LARK_APP_SECRET`。
`dmAllow` 为空是允许的——机器人会回你一句「你的 open_id 是 ou_…」，方便首次绑定。

新加的 bundle 需要 DSH 重启才会生效（模块根不在 HMR 的监听范围里）；之后改 config 才是热更。

## 目录

```
plugin/
├─ package.json        npm 包 + dsh.bundle / dsh.client 声明
├─ cordis.patch.yml    插进 profile 的默认行（default 机器人）
├─ lib/
│  ├─ index.js         入口：解析配置、装配、生命周期、登记实例、挂配置页
│  ├─ feishu.mjs       飞书协议：建长连接、发消息、markdown 清洗与分条
│  ├─ agent.mjs        进程内 agent：create/resume、preset、权限、事件映射
│  ├─ bridge.mjs       业务层：串行队列、命令、状态条、会话映射
│  ├─ http.mjs         配置页 + API（多机器人）
│  ├─ page.html        配置页本体（左栏机器人列表 + 右侧详情，无构建、无依赖）
│  ├─ config-file.mjs  读写 profile 里本插件的 YAML 行（多行增删改）
│  ├─ registry.mjs     进程内机器人登记表（谁在跑、各自状态）
│  ├─ wait.mjs         等宿主服务就绪（webServer / permissionPresets / agentPresets）
│  └─ client.js        客户端半边（Lazy-CJS）：侧栏「飞书」项 + iframe 面板
├─ test/               node plugin/test/*.smoke.mjs
└─ README.md
```

## 开发与验证

```powershell
node plugin/test/apply.smoke.mjs        # 配置归一、日志、卸载钩子
node plugin/test/feishu.smoke.mjs       # 表格/分隔线/围栏分条这些飞书侧的硬约束
node plugin/test/bridge.smoke.mjs       # 队列、命令、状态条、会话映射（假 agent + 假 channel）
node plugin/test/http.smoke.mjs         # 配置页路由、多机器人 state、增删改、secret 不外泄
node plugin/test/config-file.smoke.mjs  # YAML 行解析/合并/新增/删除，未知键与注释保留
node plugin/test/client.smoke.mjs       # 客户端 bundle 的 Lazy-CJS 契约与插槽注册
node plugin/test/feishu-connect.check.mjs   # 用真实凭据连一次长连接再断开（会占一条连接）
```

**热重载的边界**（实测）：

| 改了什么 | 需要重启 DSH？ |
|---|---|
| profile 里某个**已有行**的配置（真实值变化，例如 `progressIntervalMs` 8000 ↔ 9000） | 否，宿主重新执行这个插件的 `apply` |
| 新增/删除一个机器人行（写成 `- insert:`） | 否，下一次 recomposition 就会挂载/卸载 |
| 只加注释 | 不会触发（解析后的配置没变） |
| `lib/*.js` 代码 | **要**。热重载只重跑 `apply`，不会重新 import 模块 |
| `lib/client.js`（客户端 bundle） | **要**。模块图按包缓存 |

不想动到自己正在用的 DSH，可以开一个隔离的 home 跑组合验证：

```powershell
$env:DSH_HOME = "$env:TEMP\dsh-devhome"
node ... # dsh --profile htest --dump-config
```

`--dump-config` 会把 profile 组合出来的最终插件树打出来，能确认 `feishu-bridge` 这一行确实挂上了。

## 内置配置页

宿主提供的 webServer 上挂了这些路由，和 GUI 同源，所以不需要另起进程/端口：

```
/feishu                    配置页（左栏机器人列表 + 右侧详情）
/feishu/api/state          全部机器人：状态 + 配置（掩码）+ 会话 + 日志
/feishu/api/config         保存某个机器人的配置
/feishu/api/check          用给定凭据换 token（不开长连接）
/feishu/api/reconnect      重建某个机器人的长连接
/feishu/api/bots/create    新建机器人（追加一行）
/feishu/api/bots/delete    删除机器人（删掉那一行）
```

侧栏的「飞书」项（`lib/client.js`）用 iframe 把这页装进主面板；模块图按包缓存，
所以第一次出现侧栏项、以及改过 `client.js` 之后，都需要重启一次 DSH。
没有侧栏项时直接拼当前 GUI 的地址 + `/feishu` 也一样（端口每次启动会变）。

页面布局是照着「一个模块窗口」做的：

| 区域 | 作用 |
|---|---|
| 左栏 | 机器人列表：状态点（在线/离线/待加载）+ 名字；底部「＋ 新建机器人」 |
| 顶部 | 当前机器人名字、连接状态、App ID / 域名 / 工作目录 |
| 状态条 | 模型、沙箱、白名单人数、最近一轮时间、错误 |
| 配置表单 | App ID / Secret（留空不改）/ 域名 / 工作目录 / 白名单 / 沙箱 / 超时 / 分条阈值 / 代理 / 启用 |
| 操作 | 保存并重载（写回 YAML 并备份）、测凭据、重连、删除 |
| 会话映射 / 日志 | 每条 chat 对应的 session 与工作目录；最近 200 行插件日志 |

### 自测通道（devHttp）

`devHttp: true` 时会多一个 `POST /feishu/api/dev-message`，把一条消息按"飞书刚收到"的样子
喂进同一个 `bridge.onMessage`，用来验证「消息 → 进程内 agent → 回复发送」整条链路，
不必真的拿手机发（也不会带 `replyTo`，因为自测没有真实消息可回复）：

```powershell
curl.exe -X POST http://127.0.0.1:55038/feishu/api/dev-message `
  -H "content-type: application/json" `
  -d '{"chatId":"oc_xxx","content":"只回复一句话：插件链路已打通。"}'
```

生产保持 `devHttp: false`。

## 长会话与幻觉

同一会话里攒的上下文越多，模型越容易"记串"——尤其工具结果（一次 `pwsh` 输出几千字很常见）
会长期占据窗口，稀释真正重要的指令。DSH 自带一层缓解，本插件再加一层更硬的兜底。

**DSH 自己的压缩**（`dsh-base` 已挂 `compaction-basic`）：接近窗口 80% 时自动把旧历史摘要成
一条系统消息，保留最近约 16% 原文；也能在桌面端用 `/compact` 手动触发。代价是摘要仍是模型生的，
事实细节可能被压缩掉。

**本插件的兜底：按阈值直接丢会话**（适合"不介意重开"的场景）：

| 配置 | 含义 | 建议 |
|---|---|---|
| `maxTurns` | 连续多少轮后丢掉会话，下一条消息开新的 | `20`–`30` |
| `maxContextTokens` | 上一次请求的 `inputTokens` 达到多少就换新会话 | deepseek 128k 窗口填 `60000`–`80000` |

- 触发时机器人会先回一句「🔄 上下文已重置（原因）」，然后正常处理这一条消息；
- 轮数与 token 数都写进 `chats.json`，重启不丢，累计到了就会触发；
- `/status` 可以看到「已跑 N 轮 · 上次请求约 M tokens」和当前上限；
- `/new` 随时手动清空，不用等触发。

两层的分工：DSH 的压缩保证**不爆窗口**，插件的重置保证**不积累到失真**。两者可以同时开。

## 验收记录（2026-12-02）

| 环节 | 证据 |
|---|---|
| 宿主加载 | `已加载 v0.2.0（M2）… 模型=deepseek-official/deepseek-flash` |
| 长连接 | `✅ 长连接已建立：cli_****…****`；`api/state` 里 `connected: true` |
| 消息 → 会话 | 注入一条消息后 `chats` 出现 `oc_5b43… → session-90d91f3c…`，`cwd: E:\buyu` |
| 会话落盘 | `~/.dsh/sessions/--E-buyu--/session-90d91f3c…/session.v4.jsonl.zstd`（7.8KB） |
| 回合完成 | `done chat=oc_5b43… steps=0 chars=8 elapsed=1s`，`lastTurnAt=2026-12-02T03:43:24Z` |
| 回复回飞书 | 同一轮把 8 个字的正文发进该 chat，无 `lastError` |
| 上下文连续 | 第二轮复用了同一个 session（`agent 就绪 … session=session-90d91f3c…`），没有新建 |
| **真跑命令** | `preset=standard perm=danger-full-access`，`done … steps=1 chars=33`，回复正文是 `2026-12-02T11:52:18.4184457+08:00`（`Get-Date -Format o` 的原文） |

### 两个必须知道的集成点

1. **agent preset 要自己挂**。桌面宿主把工具集装在 agent preset 里、按会话挂载；
   不挂 preset 的 agent 只有 `working_directory` 和 `load_workspace_dependencies`，
   模型会老老实实回"我跑不了命令"。插件在 `setup` 里用
   `agentPresets.resolve(undefined)` + `agentPresets.mount(agentCtx, id)` 挂默认 preset（实测是 `standard`）。
2. **权限预设是会话级的，但要等服务就绪**。`permissionPresets` 可能比本插件挂得晚
   （尤其插件的 `apply` 里就跑一轮的自测模式），拿不到服务时 `set()` 静默不生效——
   现象就是命令以 `0xC0000142` 失败。现在会先等 5s 再设，并把读回的 preset/sandbox/approval 记进状态。

## 里程碑

- [x] **M1 骨架**：bundle 能装、能加载、能读配置、能写状态文件
- [x] **M2 打通**：长连接 + chat→session 路由 + 进程内 agent，回复回流飞书（已用隔离 profile 验证过真实模型回合；桌面宿主里已 connected）
- [x] **M3 配置页**：`/feishu` 页面 + `api/state`，替代独立面板；侧栏项随下次重启出现
- [x] **M4 多机器人 + 可写配置**：一行一个机器人、配置页可直接改/增/删（写回 YAML 并热重载）、凭据自检、重连

## 启用 / 停用

```powershell
# 启用：保证 profile 的 cordis.patch.yml 里有 feishu-bridge 那一行，且 enabled: true
# 让宿主加载：改一个真实的配置值就会热重载（只改注释不会）；首次装 bundle 后仍需重启一次 DSH
# 看状态：http://127.0.0.1:55038/feishu 或 E:\DSH-FEISHU\.dev\feishu-status.json

# 停用（二选一，推荐改配置，进程不用重启）
#   a) cordis.patch.yml 里把 enabled 改成 false，改一个真实配置值触发重载
#   b) 从 profile 的 bundles 里摘掉：
#      dsh plugin --profile desktop remove @local/dsh-feishu
```

停用后飞书那边会显示机器人离线——插件跑在 DSH 宿主里，DSH 退出即下线，这是插件化的取舍。

## 无飞书自测（devPrompt）

不想动到真机器人时，可以开一个 CLI 管的 profile（例如 `feishudev`），只配 `devPrompt`：

```yaml
- id: feishu-bridge
  name: "@local/dsh-feishu"
  config:
    devPrompt: "只回复两个字：好了。不要调用任何工具。"
    devOut: 'E:\DSH-FEISHU\.dev\dev-out.json'
    workdir: 'E:\DSH-FEISHU'
    turnTimeoutMs: 60000
```

然后 `dsh --profile feishudev "回复 ok"`：插件会用一个假 channel 走完整条链路，
把「本来会发到飞书的每一条消息」写进 `devOut`，不连飞书、不打扰任何人。

## 排障开关

`statusFile` 非空时，插件每次加载/卸载会把状态快照写进去，用来确认宿主里这一行真的起来了
（`connected`、`model`、`lastError` 都在里面）。

