# DSH-FEISHU

在飞书里发一条消息，让你电脑上的 **DeepSeek Harness**（`dsh`）真正去干活——读写文件、跑命令、跑构建——
结果回到飞书同一个会话里。附带一个本地网页配置面板，可以同时管多个机器人。

```
手机飞书 ──发消息──▶ 飞书开放平台 ──长连接(WebSocket)──▶ bot.mjs（常驻）
                                                            │ spawn
                                                            ▼
                                              dsh headless --session-id … --json
                                                            │
手机飞书 ◀──回复/编辑消息────────────── 解析事件流（final / tool_call / status）
```

## 特点

- **不需要公网 IP**：飞书「长连接」模式只要求本机能出网，不用内网穿透。
- **3 秒 ack**：消息回调只做解析和入队，真正的活异步跑，不会被飞书判超时重推。
- **上下文连续**：`chat_id → session-id` 落盘，下一轮用 `dsh headless --session-id` 续上，重启 bot 也不丢。
- **富文本回复**：走飞书 post 的 `md` 元素，`**粗体**`、行内码、代码块、列表正常渲染；
  表格 / HTML / `---` 会先转成飞书吃得下的写法，不露符号。
- **状态条**：`⏳ 收到` → `⏳ 干活中（第 N 步）` → `✅ 完成 · 3 步 · 12s`，正文单独一条。
- **多机器人**：一个机器人 = 一个飞书应用 = 一个 profile，配置/日志/锁/会话全隔离。
- **配置面板**：本地网页，点点鼠标就能建机器人、绑目录、开自启、看日志。

## 环境要求

- Node.js >= 20
- Windows（`run.cmd` / 隐藏启动 / 计划任务用到 `wscript`、`schtasks`；`bot.mjs` 本身的逻辑不依赖平台）
- 一个 DeepSeek API key
- 一个飞书**企业自建应用**（长连接只支持自建应用）

## 快速开始

```bash
git clone https://github.com/Clement-L/DSH-FEISHU.git
cd DSH-FEISHU
npm install
```

### 1. 飞书后台

1. 开发者后台 → 创建 **企业自建应用**，开启「机器人」能力。
2. 权限：`im:message`（接收消息）、`im:message:send_as_bot`（以应用身份发消息）。
3. 事件与回调 → 事件配置 → 订阅 `im.message.receive_v1`；
   **订阅方式选「使用长连接接收事件」**（需要本地客户端已连上才能保存成功）。
4. 凭证与基础信息里拿 **App ID / App Secret**。

### 2. 配置

```bash
cp .env.example .env
```

最少填三个：

```ini
LARK_APP_ID=cli_xxxxxxxx
LARK_APP_SECRET=xxxxxxxx
FEISHU_DM_ALLOW=ou_你的open_id
```

> 不知道自己的 `open_id`？先留空白名单启动，给机器人发一条消息，它会回你一句「你的 open_id 是 ou_…」。

### 3. 启动

```powershell
run.cmd                # 有窗口，能看实时日志（排障用）
node bot.mjs           # 同上，命令行版
panel.cmd              # 打开网页配置面板（推荐）
```

看到这行就通了：

```
✅ 已连接：<机器人名>，在飞书里给它发消息即可
```

## 配置项

| 变量 | 默认 | 说明 |
|---|---|---|
| `LARK_APP_ID` / `LARK_APP_SECRET` | — | 飞书自建应用凭据（必填） |
| `LARK_DOMAIN` | `open.feishu.cn` | Lark 国际版填 `open.larksuite.com` |
| `FEISHU_DM_ALLOW` | 读 `~/.claude/channels/lark/access.json` | 允许的 open_id，逗号分隔 |
| `FEISHU_GROUP_ALLOW` | 空 | 群聊白名单（chat_id），群里需 @机器人 |
| `DSH_WORKDIR` | 启动时所在目录 | 机器人干活的目录 |
| `DSH_PERMISSION_MODE` | `danger-full-access` | `danger-full-access` / `workspace-write` / `read-only` |
| `DEEPSEEK_API_KEY` | 读 `~/.dsh/.credentials.yaml` | dsh 用的模型 key |
| `DSH_EXE` / `DSH_CLI` | Windows 桌面版默认安装位置 | 指向自己的 `DeepSeek Harness.exe` 与 `dsh-desktop-host/lib/cli.js` |
| `DSH_TURN_TIMEOUT_MS` | `3600000` | 单轮最长运行时间，到点强杀 |
| `FEISHU_MAX_CHARS` | `3500` | 超过就分条；分条时保证代码围栏不被劈开 |
| `FEISHU_ACK_MS` | `2500` | 超过这么久没回就先发「收到」 |
| `FEISHU_PROGRESS_MS` | `8000` | 进度提示最小间隔 |
| `WS_PROXY` | 空 | 长连接走代理时填，如 `http://127.0.0.1:7897` |

> ⚠️ `workspace-write` 在某些 Windows 环境下起不了控制台子进程（`0xC0000142`），
> 这时机器人只能读写文件、跑不了命令。要真干活就用 `danger-full-access`。

## 在飞书里怎么用

私聊机器人直接说话。内置命令：

| 命令 | 作用 |
|---|---|
| `/new` | 开新会话（清上下文） |
| `/status` | 看当前 session-id、工作目录、是否在忙 |
| `/cwd <路径>` | 换工作目录（会重置会话） |
| `/stop` | 掐掉正在跑的这一轮 |
| `/help` | 说明 |

群聊里要把机器人拉进群并 **@它** 才会响应。

## 多机器人

一台机器可以同时跑多个机器人，互不干扰。一个机器人 = 一个飞书应用 = 一个 profile：

```
bots/<名字>/.env      ← 它自己的 LARK_APP_ID / SECRET / DSH_WORKDIR / 白名单
state/<名字>/         ← 它自己的 bot.log、state.json（chat→session 映射）、ws.lock
```

```powershell
node bot.mjs --list                  # 谁在跑、绑的哪个应用、哪个目录
node bot.mjs --start-all             # 全部拉起
node bot.mjs --stop-all
node bot.mjs --bot <名字> --print-config
```

**硬性规则：一个飞书应用只能绑一个机器人。** 飞书长连接是集群投递——同一个应用开两条连接，
每条消息只会随机给其中一条，表现就是「时不时没反应」。所以：

- 命名 profile **不会**继承根 `.env` 里的应用凭据（只继承公共默认值）；
- `--start-all` 会先做冲突预检，有冲突一个都不启动；
- 面板保存时也会拦一道。

## 配置面板

双击 `panel.cmd`，或 `node panel.mjs`，会自动打开浏览器（`http://127.0.0.1:8787/?token=…`）。

| 功能 | 说明 |
|---|---|
| 机器人列表 | 飞书应用（掩码）、工作目录、沙箱、会话数、运行状态 |
| 新建 / 编辑 | 填 App ID / Secret / 域名 / 工作目录 / 白名单 / 沙箱；目录输入框带 DSH 最近工作区 |
| 启动 / 停止 / 重启 | 隐藏窗口运行 |
| 开机自启 | 每个机器人一个开关，对应一个独立的计划任务 |
| 日志 | 看 `state/<名字>/bot.log` 最近 300 行 |
| 连一连自检 | 跑一次 `--check`（令牌 + 长连接） |
| 启动当前工作区 | 一键启动「工作目录 == 当前工作区」的那个机器人 |

面板只监听 `127.0.0.1`，用启动时的一次性 token 换 HttpOnly cookie；App Secret 只写不读，页面永远只显示掩码。

## 开机自启

面板上的开关等价于：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File autostart.ps1 -Action enable -Bot <名字>
powershell -NoProfile -ExecutionPolicy Bypass -File autostart.ps1 -Action disable -Bot <名字>
powershell -NoProfile -ExecutionPolicy Bypass -File autostart.ps1 -Action remove  -Bot <名字>
```

任务名：`feishu-dsh-bot`（default）或 `feishu-dsh-bot-<名字>`；登录触发、延迟 30 秒、隐藏窗口、无运行时长上限。

## 命令一览

```powershell
node bot.mjs [--bot 名字]     启动某个机器人（常驻）
node bot.mjs --check          飞书令牌 + 长连接自检（8 秒）
node bot.mjs --list           列出所有机器人与运行状态
node bot.mjs --start-all      拉起 bots/ 下所有机器人
node bot.mjs --stop-all       停掉所有机器人
node bot.mjs --print-config   打印当前机器人解析后的配置
node bot.mjs --dry-run "..."  不连飞书，直接跑一轮 dsh
node bot.mjs --simulate "..." 用假传输跑完整链路，打印「飞书会收到什么」
node bot.mjs --test-md        看 markdown 清洗/分块结果
node bot.mjs --demo           往飞书发新旧格式对比消息
```

## 安全须知

- **机器人 = 这台电脑的 owner 权限**。谁能给机器人发消息，谁就能让它跑命令。
  务必把 `FEISHU_DM_ALLOW` 收窄到你自己。
- `danger-full-access` 意味着命令不受文件沙箱限制；这是为了能真干活，别把应用公开给不信任的人。
- 不要把 `.env`、`bots/*/.env`、`state/` 提交进仓库（`.gitignore` 已覆盖）。
- 同一个飞书应用不要同时在别处再开一条长连接。

## 已知限制

- 只处理**文字**。图片/文件会回一句提示（要支持得先下载成本地路径再塞给 dsh）。
- 每轮都是新进程：`schedule` 定时提醒、后台 job 不跨轮存活。
- 无人值守，所以没有「等你批准」的交互，审批固定 `never`。
- 消息超过 `FEISHU_MAX_CHARS` 会自动分条。

## 目录结构

```
bot.mjs                 桥本体（长连接 → dsh headless → 回复）
panel.mjs               配置面板服务端（127.0.0.1:8787）
panel/index.html        面板前端（无构建）
autostart.ps1           计划任务管理（enable/disable/remove/status）
start-hidden.vbs        隐藏窗口启动（供计划任务调用）
run.cmd / stop.cmd      单机器人启停
start-all.cmd / stop-all.cmd   多机器人批量启停
panel.cmd               打开配置面板
bots/example/.env.example      多机器人 profile 模板
.env.example            配置模板
```
