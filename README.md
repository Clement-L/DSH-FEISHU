# @local/dsh-feishu

飞书 ⇄ **DeepSeek Harness** 的桥，以 **DSH 原生插件**的形式存在：
长连接跑在 DSH 宿主进程里，飞书消息直接驱动宿主内的 agent，飞书会话就是 DSH 里的一条真实
session——手机上发起的活，回到电脑打开 DSH 能接着看。

```
手机飞书 ──消息──▶ 飞书开放平台 ──长连接──▶ DSH 宿主进程（本插件）
                                              │ ctx.agents（进程内，无子进程）
                                              ▼
                                        DSH session（落盘）
手机飞书 ◀──回复────────────────────── 宿主里的同一条 session
```

## 现在只有插件

旧版的独立常驻进程（`bot.mjs` + 独立配置面板 + 计划任务 + `.env`）已经删除，
仓库里只剩 `plugin/` 这一个包。源码、配置项、安装步骤、验收记录、排障开关都在
**[plugin/README.md](plugin/README.md)**。

**支持多机器人**：一行配置 = 一个机器人 = 一个飞书应用，各自独立的白名单、工作目录、
会话映射与日志；配置页可以新建/编辑/删除，改完写回 profile 并热重载。

## 三行上手

```powershell
# 1. 装进 profile（会写 package.json 的 dsh.profile.bundles）
& "C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe" `
  --expose-internals "C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" `
  plugin --profile desktop add link:E:/DSH-FEISHU/plugin

# 2. 在 profile 的 cordis.patch.yml 里填 appId / appSecret / dmAllow（那一行 id 是 feishu-bridge）

# 3. 改一个真实配置值让宿主热重载；状态页 http://127.0.0.1:55038/feishu
```

## 目录

```
plugin/
├─ package.json        npm 包 + dsh.bundle / dsh.client 声明
├─ cordis.patch.yml    插进 profile 的默认行（default 机器人）
├─ lib/
│  ├─ index.js         入口：配置归一、装配、生命周期、登记实例、挂配置页
│  ├─ feishu.mjs       飞书协议：长连接、发送、markdown 清洗与分条
│  ├─ agent.mjs        进程内 agent：create/resume、preset、权限、事件映射
│  ├─ bridge.mjs       业务层：串行队列、命令、状态条、会话映射
│  ├─ http.mjs         配置页 + API（多机器人）
│  ├─ page.html        配置页本体（左栏机器人列表 + 右侧详情，无构建）
│  ├─ config-file.mjs  读写 profile 里本插件的 YAML 行（增删改）
│  ├─ registry.mjs     进程内机器人登记表
│  ├─ wait.mjs         等宿主服务就绪（webServer / permissionPresets / agentPresets）
│  └─ client.js        客户端半边（Lazy-CJS）：侧栏「飞书」项
├─ test/               6 个冒烟测试 + 真实连接预检
└─ README.md
```

## 测试

```powershell
node plugin/test/apply.smoke.mjs        # 配置归一、日志、卸载钩子
node plugin/test/feishu.smoke.mjs       # 飞书侧的 markdown 硬约束
node plugin/test/bridge.smoke.mjs       # 队列、命令、状态条、会话映射
node plugin/test/http.smoke.mjs         # 配置页路由、多机器人 state、增删改、secret 不外泄
node plugin/test/config-file.smoke.mjs  # YAML 行解析/合并/新增/删除
node plugin/test/client.smoke.mjs       # 客户端 bundle 契约
```
