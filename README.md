# At-Pet 桌宠接入（DeepSeek Harness 插件）

[![npm](https://img.shields.io/npm/v/dsh-atpet.svg)](https://www.npmjs.com/package/dsh-atpet)

把 [At-Pet](https://github.com/At-PetAdmin/At-Pet) 桌宠接到 DeepSeek Harness 上：桌宠跟着回合思考、挖土、庆祝，权限询问和 `ask_user_question` 直接弹到桌宠窗口，在桌宠上点完就回到 Harness。

适配 At-Pet 1.3.4 起的本地 API 契约：除 `GET /health` 外全部接口要求 `Authorization: Bearer`，服务端没有免鉴权的兼容模式；`/event` 带 `runId` / `sequence` / `eventId` / `occurredAt` / `turnStart` / `toolCallId` 排序字段。

与上游 `integrations/agent-plugins/deepseek-harness/` 的 hook 方案相比，本插件是**进程内**实现：

| | hook 方案（上游） | 本插件 |
| --- | --- | --- |
| 运行方式 | 每次事件 `spawn node bridge.mjs` | 无子进程，Host 内直接发包 |
| 事件来源 | 5 个 Codex hook 点 | `session/event` 持久日志 + 原生拦截点 |
| 权限回传 | 随附配置未订阅 `PermissionRequest` | 原生 `approval/request` 水位，失败自动回退 |
| 提问转发 | 不支持 | `user-questions/request` → `/question` |
| 需要改配置的 | `hooks.json` + `dsh-hooks.yml` + 绝对路径 | 只有本补丁行 |

## 前提

- Windows 10/11，At-Pet 已启动（默认监听 `127.0.0.1:8765`）。At-Pet 1.3.4+ 首次启动会生成凭证库，插件自动发现自己的 token；找不到凭证或凭证失配时的表现见「凭证与鉴权」。
- DeepSeek Harness（`dsh`）0.2.x 或 0.3.x（包内 `engines.dsh` 声明 `>=0.2.0 <0.4.0-0`，已在 0.2.2-rc.5、0.3.0-rc.4 和 0.3.0-rc.5 上实测）。0.3.x 需要本插件 `1.2.0` 或更高版本。插件只用 Host 侧公开的 Cordis 事件，无第三方依赖，也没有安装期构建脚本。

## 安装

已发布到 npm：**`dsh-atpet`**（<https://www.npmjs.com/package/dsh-atpet>）。At-Pet 1.3.4+ 需要 `1.1.0` 或更高版本，DeepSeek Harness 0.3.x 需要 `1.2.0` 或更高版本。

### Harness 内（推荐）

```js
// Agent 工具 / 会话里安装最新版
plugin_manager({ action: 'install_bundle', target: 'dsh-atpet' })
```

也可以打开 Web 侧边栏的**插件**页，点「添加插件」，输入 `dsh-atpet`（或固定版本，例如 `dsh-atpet@1.2.0`），再点「安装」。装好后点「立即启用」；用 `plugin_manager` 安装会自动启用。

两种方式都无需重启 Harness。`desktop` profile 由桌面端持有，用上面两条（Agent 工具 / Web 插件页）即可；用 npm 安装的 `dsh` 不能管理它。

### 命令行 profile（web / headless / sdk 等）

```bash
dsh plugin --profile web add dsh-atpet
```

`dsh plugin` 会把参数转给 profile 目录里的 pnpm；安装成功后自动把 `dsh-atpet` 加进 `dsh.profile.bundles`。

新版本发布后的 24 小时内，pnpm 11 默认仍安装上一版。想立即更新，请写明版本，例如 `dsh-atpet@1.2.0`。

### 不经过 npm

想用仓库里还没发布的改动，或访问不了 npm 时，用下面两种方式：

```js
plugin_manager({ action: 'install_bundle', target: 'github:At-PetAdmin/dsh_at-pet' })  // 直接从 GitHub 装
plugin_manager({ action: 'install_bundle', target: '<本仓库克隆路径>' })              // 本地克隆目录（dev 链接）
```

从 `< 1.0.0` 的旧本地链接安装（包名 `@local/dsh-atpet`）迁移时，先卸掉旧的再装新的——两者是同一个 bundle 行，不能并存：

```js
plugin_manager({ action: 'remove_bundle', target: '@local/dsh-atpet' })
```

卸载：`plugin_manager({ action: 'remove_bundle', target: 'dsh-atpet' })`。

At-Pet 没开也不会报错：插件先探测 `/health`，不可达就静默跳过，权限与提问回退到 Harness 原生界面。

## 凭证与鉴权

At-Pet 1.3.4 起，本地 API 除 `GET /health` 外全部要求 `Authorization: Bearer <token>`，没有免鉴权的兼容模式。插件在进程内自己找凭证，不 spawn 子进程。

### 凭证来源（按优先级）

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | 环境变量 `AT_PET_API_TOKEN` | 进程级显式 token，整个 Harness 进程共用一个 |
| 2 | 环境变量 `AT_PET_API_TOKEN_<AGENTKEY>` | 例如 `deepseek-harness` → `AT_PET_API_TOKEN_DEEPSEEKHARNESS`；`<AGENTKEY>` 是 `agentApp` 去掉非字母数字后大写 |
| 3 | 凭证库 JSON | 按 `agentKey` 自动挑本插件自己的 token，见下 |

凭证库路径优先级：配置键 `credentialsPath` → 环境变量 `AT_PET_CREDENTIALS` → 平台默认：

| 平台 | 默认路径 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\Ni-ShuWu\At-Pet\api-security\clients.json` |
| macOS | `~/Library/Application Support/Ni-ShuWu/At-Pet/api-security/clients.json` |
| Linux | `$XDG_DATA_HOME/Ni-ShuWu/At-Pet/api-security/clients.json`，缺省 `~/.local/share/...` |

凭证库由 At-Pet 维护，结构是：

```json
{ "clients": [ { "id": "deepseekharness", "agentKey": "deepseekharness", "token": "<至少 32 字符>", "administrator": false } ] }
```

选择规则：`agentKey` 归一化后等于本插件的注册键（`deepseek-harness` → `deepseekharness`）、`administrator !== true`、`token` 为字符串且长度 ≥ 32。**绝不自动选管理员凭证。** 文件不存在、不可读、JSON 损坏、顶层 `clients` 不是数组、没有匹配条目，一律当作「无 token」，不抛错。解析一次后缓存；收到 401/403 时丢弃缓存并暂停事件上报，等到 token 实际变化（凭证库更新或改环境变量）后下一次事件自动恢复。

手动加凭证（At-Pet 停止时改文件）：给 `clients` 加一条 `id` 唯一、`agentKey` 对上、`token` 至少 32 字符、`administrator: false` 的记录，再启动 At-Pet。改 token、删条目都等于吊销旧客户端。

### 安全边界

- 只有 `baseUrl` 主机是回环（`127.0.0.0/8`、`localhost`、`::1`）时才附 token；非回环直接禁用桥接——不探测 `/health`、不发事件、不接管权限/提问，一个请求都不发。
- 不跟随重定向。
- 日志不打印 token，只记录连接状态、缺凭证（一次）和凭证被拒（一次）。

### At-Pet 未升级或凭证缺失

| 情况 | 表现 |
| --- | --- |
| At-Pet < 1.3.4（`/health` 不含 `authenticationRequired`） | 旧服务端不校验 `Authorization`，插件不带 token 也能工作。上游 1.3.4 起没有免鉴权兼容模式，升级后必须让插件找到凭证 |
| At-Pet 要求鉴权但插件没找到 token | `/health` 探活因缺凭证判为不可用，权限/提问一律回退 Harness 原生界面；事件不预检，首次 `POST /event` 收到 401/403 后暂停上报，并只警告一次（避免每回合刷屏）；凭证更新后自动恢复 |
| token 已失效（401/403） | 事件端暂停上报直到 token 变化，权限/提问直接回退 `next()`；缓存的凭证被清掉，下次请求前重读凭证库 |
| 配额耗尽（429） | 事件静默丢弃（只警告一次），权限/提问回退 `next()`；不重试 |

权限与提问两条通路本来就有「失败就 `next()`」的兜底，所以升级 At-Pet 后即使凭证没配好，最坏也只是权限弹回 Harness 原生界面，不会把会话卡死。

## 行为

### 1. 活动镜像（`POST /event`）

| Harness 事件 | At-Pet 事件 | 桌宠表现 |
| --- | --- | --- |
| `turn/start` | `thinking` | 思考 |
| `user/message`（用户本人） | `user_prompt_submit` | 思考，气泡显示提问摘要 |
| `tool/call` | `tool_start` | 干活，气泡显示工具名 |
| `tool/result` | `tool_end` | 回到思考 |
| `turn/end` · `completed` / `max-tokens` | `done` | 庆祝（5 秒后收工） |
| `turn/end` · `aborted` / `blocked` / `interrupted` | `cancelled` | 中止 |
| `turn/end` · `error` | `error` | 报错，气泡显示失败原因 |
| `session/disposed` | `session_end` | 移除该会话桌宠 |

- 读的是**已提交的会话日志**，所以重试、重放、子代理都不会让桌宠错位；工具失败不算回合失败，桌宠不会因此提前退场。
- `agentApp` 默认 `deepseek-harness`，At-Pet 归一化成注册键 `deepseekharness`，显示为「DeepSeek Harness」。
- 模型名取自会话的请求上下文，子代理会话带 `parentSessionId` 单独开一只桌宠（`reportSubagents: false` 可关闭）。
- 会话是不是子代理，只看它的 `origin`。0.3 的侧边对话虽然也记录来源会话，但按普通会话显示。

### 2. 权限转接（`/permission`）

Harness 需要批准某个工具时，插件把请求发到桌宠窗口：标题是工具名，详情依次是要执行的命令、程序或要改动的文件，工作目录，以及 Harness 给出的理由。其他工具列出全部参数，看不见的字符显示为编码，例如 `[U+202E]`。桌宠上点「Allow once」→ 工具放行；点「Deny」或关窗 → 拒绝。

这条通路**只在 At-Pet 应答 `/health` 时**才接管，且以下情况一律 `next()` 交回 Harness 原生批准界面：

- At-Pet 未启动 / 端口不可达 / 请求发不出去；
- 内容太长，桌宠窗口无法完整显示，或找不到对应的工具调用（桌宠会提示去 DeepSeek Harness 中确认）；
- 超时（`approvalTimeoutMs`，默认 120 秒）没人点；
- 桌宠那边请求被取消（`DELETE`）。

所以「桌宠挂着没人管」不会把会话锁死，最多是晚一点在 Harness 里再问一次。

### 3. 提问转接（`/question`）

`ask_user_question` 只问**一个问题**时，插件把它发到桌宠：有选项就选一项，没有选项就填写回答。以下提问留在 Harness 里，避免把复杂的交互压扁成一个气泡：一次问多个问题、多选题、计划审阅等带 `intent` 的提示，以及带长说明（`detail`）的通知，例如 0.3 的电脑操作功能介绍。

Harness 撤回提问时（回合被中止，或计时问题到期），桌宠上的提问随之关闭，插件不会替用户作答；到期的计时问题仍可在 Harness 里回答。

## 事件有序性

At-Pet 1.3.4 的 `/event` 是有序流：只按「最后到达」渲染，重试、迟到和并发工具会让桌宠回到旧回合。插件给每个事件补排序字段：

| 字段 | 值 | 含义 |
| --- | --- | --- |
| `runId` | `dsh-<turn>` | 一个回合一个 run，`turn` 取自 `event.data.turn`，同一会话内唯一 |
| `sequence` | 从 `0` 开始，同一 run 内严格 +1 | 安全非负整数；插件按会话串行发送，不跳号、不乱序 |
| `eventId` | `<sessionId>:<runId>:<sequence>` | 确定性 ID，服务端用它去重重试 |
| `occurredAt` | `new Date().toISOString()` | 生成时间；带排序字段的事件都带（`session_end` 没有可排序的 run 时不带） |
| `turnStart` | 仅 run 的第一个事件为 `true` | 开始标记；其余事件不带该字段。插件中途加载时，首个观测事件也补上 |
| `toolCallId` | `tool_start` 取 `event.data.callId`；`tool_end` 取 `event.data.message.toolCallId` | 并发工具各自跟踪，A 结束不会误结束 B |

run 生命周期：

- `turn/start` 开新 run，`done` / `cancelled` / `error` 终止当前 run。
- 终止之后同一 run 的迟到工作事件（`thinking` / `tool_start` / `tool_end`）**本地直接丢弃**，不发出去——上游也会拒绝，白发只会多一次 401/403。
- 插件中途加载、首个观测事件不是 `turn/start` 时，用该事件的 `data.turn` 开 run，首个事件照样带 `turnStart: true`。
- `session/disposed`（`session_end`）沿用该会话最后一个 run 的 `runId` 和下一个 `sequence`；该会话从未有过 run 时不带排序字段（也不带 `occurredAt`）。
- 同一 run 收到重复终止事件时，插件用派生 run（`dsh-<turn>~1`、`~2`…）重新上报，而不是让桌宠卡在旧状态。

`occurredAt` 只是传输层兜底，不是原始顺序：桥接生成时间只能发现传输乱序，跨回合的强顺序来自 `runId` + `sequence`。

## 配置

全部可选，默认值写在本包的 `cordis.patch.yml`。要修改，请在 profile 的 `cordis.patch.yml` 里按 id 覆盖同一行；不要改已安装包里的文件，更新时会被覆盖：

```yaml
- id: dsh-atpet
  config:
    bridgeApprovals: false
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:8765` | At-Pet 本地 API 地址 |
| `agentApp` | `deepseek-harness` | 上报给桌宠的 Agent 标识 |
| `credentialsPath` | `''` | 凭证库 JSON 路径；空 = 环境变量 `AT_PET_CREDENTIALS` / 平台默认 |
| `reportEvents` | `true` | 是否镜像回合与工具活动 |
| `reportSubagents` | `true` | 子代理是否单独开窗 |
| `includePromptText` | `true` | 气泡里是否显示提问摘要 |
| `bridgeApprovals` | `true` | 是否把权限询问转给桌宠 |
| `bridgeQuestions` | `true` | 是否把单问题提问转给桌宠 |
| `requestTimeoutMs` | `1200` | 单次 HTTP 超时 |
| `healthTtlMs` | `5000` | `/health` 探测缓存时间 |
| `pollIntervalMs` | `250` | 等待用户在桌宠上作答的轮询间隔 |
| `approvalTimeoutMs` | `120000` | 权限等待上限（最大 `600000`），超时回退 Harness |
| `questionTimeoutMs` | `180000` | 提问等待上限（最大 `600000`），超时回退 Harness |
| `maxMessageChars` | `160` | 气泡文字截断长度 |

非法值按单键回退默认值，不会让插件或 Harness 起不来。两个等待上限都封顶 `600000`：At-Pet 10 分钟后会取消未决的权限/提问记录，等更久只会轮询一个已经不存在的记录。

## 设计要点

- **不写会话日志**：插件不 `append` 任何事件、不注入上下文，纯观察者，卸载即干净。
- **不阻塞工具**：镜像上报是 fire-and-forget，桌宠不可达只消耗一次本地连接。
- **事件不乱序**：同一会话的 `/event` 走一条串行队列（不同会话互不排队）。桌宠只认最后到达的事件，并发发送会让 `done` 抢在 `tool_end` 前面，或让终端事件被后到的 `tool_start` 复活。
- **凭证不出主机**：只对回环 `baseUrl` 附 token，非回环直接不工作；日志不含 token。
- **只接管能回退的东西**：权限与提问两条水位都在失败时 `next()`，绝不替用户做决定，也不静默吞掉询问。
- **上报不抛错**：桌宠是外设，任何网络异常都不会冒泡成 Harness 错误。

## 与旧 hook 桥接共存

如果 profile 里还留着 `atpet-hooks-codex`（`@deepseek-ai/dsh-hooks-codex` + `hooks.json` + `bridge.mjs`），两个发送端会同时往 `127.0.0.1:8765` 报同一批工具调用：桌宠状态会在两者之间来回跳，而且每个 hook 事件仍会 `spawn` 一个 node 进程。

本插件可以单独工作，确认它跑通后建议把旧行停掉：

```js
plugin_manager({ action: 'set_plugin', target: 'atpet-hooks-codex', enabled: false })
```

旧行的 patch 内容不会被删除，`enabled: true` 即可恢复。

## 排错

| 现象 | 检查 |
| --- | --- |
| 升级到 DeepSeek Harness 0.3 后桌宠不动了 | 日志里有 `skipping profile bundle "dsh-atpet"`：旧版插件不支持 0.3，会被跳过。在**插件**页更新它，或运行 `dsh plugin --profile web add dsh-atpet@1.2.0` |
| 桌宠完全不动 | At-Pet 是否在跑：`curl http://127.0.0.1:8765/health`；`/state` 里有没有 `DeepSeek Harness` 会话 |
| 桌宠动了但显示别的 agent | `agentApp` 被改成了别的值 |
| 权限弹在 Harness 而不是桌宠 | At-Pet 没启动，或 `bridgeApprovals: false`，或 120 秒超时已过，或没找到凭证（见「凭证与鉴权」） |
| 桌宠里选了答案但 Harness 仍弹窗 | 该提问是多问题 / plan-review / 超时，属于设计内回退 |
| 日志出现 `At-Pet requires authentication but no deepseekharness token was found` | 凭证库是否已生成：`%LOCALAPPDATA%\Ni-ShuWu\At-Pet\api-security\clients.json`；或设 `AT_PET_API_TOKEN` / `AT_PET_API_TOKEN_DEEPSEEKHARNESS` 后重启 Harness |
| 请求返回 `401 authentication required` / 日志出现 `At-Pet rejected the bridge credential` | token 缺失或已轮换（At-Pet 重启、删库会重发凭证）；事件会暂停到凭证变化为止，凭证库更新或改环境变量后自动恢复；仍失败就用环境变量显式指定 token |
| 日志出现 `refusing to bridge` | `baseUrl` 不是回环地址，插件按设计完全禁用；改回 `127.0.0.1` / `localhost` / `::1` |
| 凭证库缺失或损坏（JSON 解析失败 / `clients` 不是数组） | 视为无 token：权限/提问回退 Harness，事件首次 401 后暂停。At-Pet 运行中遇到损坏库会禁用 API；修复或删除后重启 At-Pet 重新生成，再确认 `/health` 返回 `authenticationRequired: true` |
| 事件停了但权限还能弹回 Harness | 大概率是凭证被拒后进入暂停：补齐/更新凭证即可，token 变化后自动恢复 |

## 测试

在仓库里零依赖，直接跑：

```bash
node --test "test/*.test.mjs"
node test/bridge.test.mjs        # 等价的单文件跑法
```

用例覆盖事件映射、子代理分窗与任务文本、侧边对话按普通会话显示、失败工具不误报、权限允许/拒绝/超时/离线回退、提问选项与自定义答案、复杂提问让位、提问被撤回时不代答、卸载后停止上报；鉴权与有序性用例覆盖 `/health` 与 `/event` 的 `Authorization` 有无、凭证库与 `AT_PET_API_TOKEN` 的优先级、`agentKey` 选择（跳过管理员与短 token）、非回环不发 token、`runId` / `sequence` / `eventId` / `occurredAt` / `turnStart`、`toolCallId`、终止后丢弃迟到事件、401 后不抛错/不刷屏并把权限回退给 Harness。测试用桩实现 At-Pet 的 `/health`、`/event`、`/permission`、`/question` 协议。
