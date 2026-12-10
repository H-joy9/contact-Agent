# Agent Gateway

[English](README.md) · **简体中文**

[![CI](https://github.com/H-joy9/contact-Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/H-joy9/contact-Agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](package.json)

本机 Agent 服务：通过 **ACP（Agent Client Protocol）** 驱动本地已安装的编码 Agent，
对外暴露**两种标准协议**：

- **OpenAI 兼容**（`POST /v1/chat/completions`）——任何 OpenAI SDK / LangChain / LiteLLM 可直接调用
- **A2A**（`/agents/{id}/a2a` + Agent Card）——其它 Agent 可发现并委托任务

南向 ACP、北向标准协议，中间是网关的会话/审批/进程管理。
Web UI 是开发者控制台，默认页即 API 控制台（请求构建器 + 实际执行）。

![Workbench](docs/assets/workbench.png)

- 单用户、单机
- 对话面只暴露标准协议，不再提供自定义格式
- 人工审批（`session/request_permission`）；A2A 用 `INPUT_REQUIRED` 表达，OpenAI 用请求级策略/带外端点
- 工作区由 Agent 自己管理
- Windows / Linux
- 附带一个确定性的 mock agent 用于测试

## UI

- **API 控制台（默认页）**：可切换协议（OpenAI 兼容 / A2A），各有一套步骤构建器
  （OpenAI：发送消息 → 审批 → 中断 → 配置 → 历史 → 关闭；A2A：发送任务 → 查询 → 列出 → 取消 → 审批续跑 → 配置 → 历史 → 关闭），
  每步带方法徽标、请求体、响应示例、一键复制（URL / curl bash / curl PowerShell），
  以及「实际执行」面板向真实网关跑一次完整调用
- Agent 资源侧栏：`GET /v1/agents` 的可视化（已安装/未安装分组，可搜索），点击即选中为 `agent` 参数；
  顶部「检查更新」对照官方 registry，一键同步（成功静默，失败 toast）
- Agents 页：能力矩阵与启动命令
- 历史页：transcript 抽屉、恢复

---

## 快速开始

```bash
npm install
npm run build:web
npm start
# 打开 http://127.0.0.1:8787
```

默认使用平台数据目录：

- Windows：`%APPDATA%\contact-agent\data`
- Linux：`$XDG_DATA_HOME/contact-agent`（默认 `~/.local/share/contact-agent`）
- macOS：`~/Library/Application Support/contact-agent`

如果想使用项目内的 `data/`，设置 `AGENT_GATEWAY_DATA_DIR=./data`。
注意：E2E 截图写在项目内的 `data/e2e/`，而服务会话数据默认在平台目录。

开发模式：

```bash
npm run dev        # 后端（tsx watch）
npm run dev:web    # 前端（esbuild watch）
```

### 从 Release 包运行

从 [Releases](https://github.com/H-joy9/contact-Agent/releases) 下载
`contact-agent-gateway-vX.Y.Z.zip`（或 `.tar.gz`），解压后只需要 **Node.js >= 22**：

```bash
# Windows
start.cmd
# 或
node dist\index.js
```

```bash
# Linux / macOS
./start.sh
# 或
node dist/index.js
```

包内已经包含编译后的后端、预构建的前端和生产依赖，**不需要 npm install**。
也自带 mock agent，启动后可以用 `agentId=mock` 先跑通，不必先安装 claude/codex/qoder。
校验文件可在同一 Release 的 `SHA256SUMS` 中查看。

## UI

- Swiss 极简亮色默认（冷灰 + 靛蓝强调）+ 深色主题切换，JetBrains Mono + IBM Plex Sans
- 侧边导航：API 控制台 / Agents / 历史会话，workbench 分栏骨架（Agent 列表、
  请求/响应、控制台均可拖拽调宽，键盘可操作，双击复位）
- 控制台：协议切换、请求/响应上下分栏、控制台日志、审批自动处理、累积式流式渲染
- Agents 页：搜索/筛选、已安装分组、状态、能力矩阵、启动命令、调用片段、目录同步
- 历史页：状态筛选、transcript 抽屉、恢复/删除
- 图标使用 Phosphor SVG（无 emoji 图标）
- 支持键盘焦点、Escape 关闭抽屉、`prefers-reduced-motion`、移动端单列布局（侧栏折叠为顶栏）

---

## 目录归属

| 目录 | 归属 | 说明 |
|---|---|---|
| `web/` | **前端** | React + TypeScript，esbuild 构建到 `web/dist` |
| `src/` | 后端服务 | Fastify、ACP 宿主、会话、审批、存储 |
| `scripts/` | 后端工具 | 探针、catalog 生成、Web 构建、UI 测试 |
| `test/` | 后端测试 | Node 内置 test runner |
| `catalog/` | 后端数据 | Agent 注册表（快照 + 本地覆盖） |
| `data/` | 运行时数据 | 会话、transcript、日志（gitignore） |
| `docs/` | 文档 | 设计（design.md）、实施计划、双协议方案（plan-openai-a2a.md） |

生产模式只有一个进程、一个端口：Fastify 托管 `/v1/*` 与 `web/dist` 静态文件，同源，无 CORS。

---

## API

Base URL：`http://127.0.0.1:8787`

### 接口分层

**对话面（二选一，标准协议）**

| 端点 | 作用 |
|---|---|
| `POST /v1/chat/completions` | **OpenAI 兼容**，流式/非流式 |
| `GET /v1/models` | 已观测到的模型列表（`owned_by` = Agent） |
| `POST /agents/{id}/a2a` | **A2A** JSON-RPC：`message/send` · `message/stream` · `tasks/get` · `tasks/list` · `tasks/cancel` · `tasks/resubscribe` |
| `GET /agents/{id}/.well-known/agent-card.json` | A2A Agent Card（聚合卡在 `/.well-known/agent-card.json`） |

**核心（对话必经的辅助调用）**

| 端点 | 作用 |
|---|---|
| `POST /v1/sessions/{id}/approvals/{aid}` | 解除审批（审批是阻塞请求，必须独立调用；A2A 用 `INPUT_REQUIRED` 表达） |
| `POST /v1/sessions/{id}/interrupt` | 取消当前 turn |

**控制面（按需）**

| 端点 | 作用 |
|---|---|
| `GET /v1/agents` | Agent 发现与能力 |
| `GET /v1/agents/{id}` | Agent 详情 + invocation + 代码片段 |
| `GET /v1/sessions` | 会话列表（含 live 标记） |
| `GET /v1/sessions/{id}` | 会话状态 |
| `GET /v1/sessions/{id}/transcript` | 历史事件（回放/审计） |
| `GET /v1/sessions/{id}/events` | 实时订阅（旁听已有会话 / Last-Event-ID 重连） |
| `GET/POST /v1/sessions/{id}/config` | 会话配置（模型 / 模式 / 推理力度） |
| `POST /v1/agents/{id}/models/refresh` | 重新读取该 Agent 的模型清单（优先复用活跃会话，否则起一次临时 ACP 会话） |
| `PUT /v1/agents/{id}/path` | 指定该 Agent 的可执行文件**或目录**（`{"path":"..."}`，`null` 清除）；保存时即校验 |
| `GET /v1/sessions/{id}/approvals` | 查询未决审批 |
| `DELETE /v1/sessions/{id}` | 销毁会话（杀 Agent 进程树） |

**运维**

| 端点 | 作用 |
|---|---|
| `GET /v1/health` · `GET /v1/doctor` | 探针与排障 |

### 对话入口一：OpenAI 兼容

```bash
curl -N -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"agentId":"mock","sessionId":"my-session-01","agentWorkspace":"E:/dev/contact-Agent","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

**标准字段保持原义**：

| 字段 | 含义 |
|---|---|
| `model` | 选模型（映射 ACP `configOptions.model`）；未传用默认；未知返回 404 `model_not_found` |
| `messages` | 对话历史（每次重传完整历史） |
| `stream` | `true` → SSE chunk；`false` → 标准 `chat.completion` |

**扩展字段**（标准协议没有对应位置）：

| 字段 | 含义 |
|---|---|
| `agentId` | 选 Agent（也可用 `X-Agent-Id` 头） |
| `sessionId` | 续接会话（也可用 `X-Agent-Session-Id` 头） |
| `agentWorkspace` | 工作区，仅创建会话时有效 |
| `agentApproval` | `ask`（默认，挂起）/ `allow_once`（自动放行）/ `deny` |
| `agentConfig` | 其余 ACP `configOptions` 透传 |

响应头：`X-Agent-Session-Id`、`X-Agent-Session-Path`（created / attached / resumed）、
`X-Agent-Context-Mode`（full / degraded）、`X-Agent-Warning`。

`temperature` / `top_p` / `stop` / `seed` 等无害参数一律接受并忽略，不会报错。

### 对话入口二：A2A

```bash
curl -s -X POST http://127.0.0.1:8787/agents/mock/a2a \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":"1","method":"message/send","params":{"message":{"kind":"message","messageId":"m-1","role":"user","parts":[{"kind":"text","text":"你好"}],"metadata":{"workspace":"E:/dev/contact-Agent"}}}}'
```

- 需要审批时任务停在 `TASK_STATE_INPUT_REQUIRED`，`status.message` 带
  `DataPart{type:"approval_request", approvalId, options}`；
- 用同一 `taskId` 回发 `message/send`，`parts` 带
  `{"kind":"data","data":{"type":"approval_response","approvalId":"…","optionId":"allow_once"}}` 即可续跑；
- 流式用 `message/stream`；取消用 `tasks/cancel`；恢复订阅用 `tasks/resubscribe`；
  任务列表用 `tasks/list`（可按 `contextId` 过滤 + 分页）；
- 选模型用 `message.metadata.model`（A2A 标准没有模型字段，模型是 Agent 内部实现细节）。
  省略则用 Agent 自身默认；未知模型返回 JSON-RPC `-32602`，`data.code = MODEL_NOT_FOUND`。

**扩展声明**：Agent Card 的 `capabilities.extensions` 声明了审批约定
（`urn:agent-gateway:ext:approval:v1`），客户端可用 `A2A-Extensions` 请求头协商，
服务端在响应头回显已接受的扩展。未知扩展 URI 会返回 `-32004`。

### 模型选择（两种协议共用）

模型是 **ACP Agent 会话的属性**，网关不预置任何模型：

- 不传（OpenAI 省略 `model` / 传 `"default"`，或 A2A 不带 `metadata.model`）→ 网关不下发任何设置，
  Agent 用它自己的默认（claude-acp 的 `default` 项、codex-acp 的 `~/.codex/config.toml`、qoder 的 `auto` …）；
- 传具体值 → `session/set_config_option`，对该会话后续所有 turn 生效，直到再次切换；
- Agent 没有 `category: "model"` 配置项 → 400 `model_switch_unsupported`；
  值不在它声明的清单里 → 404 `model_not_found`；
- 会话恢复（`session/load`）会带回 `configOptions`，所以 resumed 会话上选模型同样有效；
- `GET /v1/models` 是**已观测**清单（来自真实会话并落盘 `models.json`），不是可配置项；
  默认只读缓存，控制台的「获取模型」按钮（或 `POST /v1/agents/{id}/models/refresh`）才会实时探测。
  真实会话建立/恢复、安装后的 ACP 探针、`GET /v1/agents?deep=true` 都会把当次观察写回该缓存。

### 会话解析（两种协议共用）

`sessionId` 由调用方生成（A2A 里是 `contextId`），格式 `^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$`：

| 调用方给的 id | 网关行为 | 上报 |
|---|---|---|
| 未知 | 创建（需 agent + workspace） | `created` |
| 活跃且历史匹配 | 直接续上（参数冲突 409 `PARAM_MISMATCH`） | `attached` |
| 已死且支持 `loadSession` | respawn + `session/load` | `resumed` |
| 历史不匹配 / 不支持 load | 新建会话 + 摘要注入（**绝不混历史**） | `created` + `degraded` |

### 控制面（网关自身的事件流）

```
GET    /v1/sessions/{id}/events        SSE 订阅（旁听 / Last-Event-ID 重连）
GET    /v1/sessions/{id}/transcript    历史事件（回放 / 审计）
```

事件类型：`turn_started` / `message_delta` / `thought_delta` / `tool_call` /
`tool_call_update` / `plan` / `permission_request` / `permission_resolved` /
`config_changed` / `session_resumed` / `usage` / `turn_finished` / `error` /
`session_closed`。

> 这是网关内部事件流，不是对话协议。OpenAI 与 A2A 都由它映射而来。

Agent 进程异常退出时，`session_closed` 会带 `exitKind` / `exitHex`（例如
`terminated` / `0x40010004`，表示被调试器、任务管理器或控制台关闭终止），
Agent 的 `lastError.message` 也会给出同样的可读原因。

### 审批

```bash
curl -s http://127.0.0.1:8787/v1/sessions/<sessionId>/approvals
curl -s -X POST http://127.0.0.1:8787/v1/sessions/<sessionId>/approvals/<approvalId> \
  -H 'content-type: application/json' \
  -d '{"decision":"allow_once"}'
```

`decision` 必须是 agent 返回的 `options[].optionId`；传 `"cancelled"` 表示拒绝。

### 并发模型

- **不同会话之间完全并行**；**同一会话内严格串行**——busy 时返回 409 `TURN_IN_PROGRESS`（ACP v1 单 turn 语义）
- 支持复用的 Agent（`multiplex`）**多个会话共享一个 Agent 进程**，会话仍按 ACP `sessionId` 隔离：
  通知、审批、模型/配置、关闭互不影响
- 全局会话上限默认 4（`AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS`）；
  Agent 进程上限默认 8（`AGENT_GATEWAY_MAX_AGENT_PROCESSES`），仅统计共享进程
- 达到会话上限时默认**淘汰最久未使用（LRU）的空闲会话**：只解绑该会话，
  共享进程留给其它会话；记录保留、状态变 `closed`，下次发消息走 `session/load` 自动恢复；
  忙碌中或等待审批的会话永远不会被淘汰
- 共享进程在所有会话关闭后进入空闲，默认 10 分钟后回收
  （`AGENT_GATEWAY_AGENT_IDLE_MS`，0 = 永不回收）；网关退出时统一销毁
- 被淘汰的会话会写入一条 `session_closed` 事件（`reason: "evicted"`）
- 关闭淘汰：`AGENT_GATEWAY_EVICT_IDLE=false`，此时满载直接返回 429 `CONCURRENCY_LIMIT`
- 关闭会话不等于杀进程：`AGENT_GATEWAY_MULTIPLEX=off` 可回到「一会话一进程」
- **爆炸半径**：一个共享进程退出，会关闭绑定它的所有会话（各自一条 `session_closed`，
  错误信息带退出码解码），会话记录保留、可按 `session/load` 恢复
- 审批按会话隔离，互不阻塞

### 会话配置（模型切换）

`GET/POST /v1/sessions/{id}/config` 基于 ACP `session/configOptions` 透传：
Agent 不支持时返回空数组。切换会广播 `config_changed` SSE 事件；
Qoder 已实测（model / mode / reasoning_effort）。

---

## Agent 发现与接入

`catalog/registry.snapshot.json` 由**官方 ACP registry** 同步而来
（`github.com/agentclientprotocol/registry`，Apache-2.0，当前收录 46 个 Agent）：

```bash
npm run catalog:sync    # 拉取官方 registry → 翻译 → 写入快照
```

同步脚本只做**元数据翻译**，不安装、不下载、不信任任何东西：

| 官方 `distribution` | 转成我们的 `launch` | 推导出的 `source` |
|---|---|---|
| `npx { package, args }` | `{ kind: "npx", package, version, args }` | `adapter`（包装包） |
| `binary { <os>-<arch>: { cmd, args } }` | `{ kind: "binary", bin, args }` | `native`（厂商自带 CLI） |

- **同步条目一律标 `status: "listed"`**（未验证），机器特定路径写在 `catalog/overrides.json` 里覆盖
- `mock` 等仓库本地条目在同步时会被保留
- 发现对象与启动对象分开存：`detect` 找 CLI，`launch` 起入口

发现结果状态：

| 状态 | 含义 |
|---|---|
| `ready` | 本机已安装，可直接建会话（claude-acp / qoder / mock） |
| `unknown` | `npx` 分发——首次启动才下载，尚未验证（22 个） |
| `not_installed` | 二进制分发但本机没有（20 个） |
| `unsupported` | PATH 上有同名 CLI，但 catalog 没适配（如 `claude`） |

> `npx` 条目之所以不算 `ready`：`npx` 只证明 npx 存在，不证明包已安装。把它们标成"可用"会误导调用方。

### 指定 Agent 路径

默认只从 `PATH`、平台默认目录和网关托管目录里找可执行文件。装在别处的 Agent，
可以单独指定它的位置——**exe 文件或包含它的目录都行**，服务端按实际类型判定：

| 填什么 | 行为 |
|---|---|
| 可执行文件 | 直接作为启动命令（支持 exe、npm 的 `.cmd`/无扩展名 shim） |
| 目录 | 在该目录里按 catalog 的入口名查找；再找一层同名子目录（覆盖 `~/.qoder/bin/qodercli/qodercli.exe` 这类布局） |

- 配置：`AGENT_GATEWAY_AGENT_PATHS`（`id=/abs/path,...`）或 `PUT /v1/agents/{id}/path`
- **保存时就会验证**：先解析可执行文件，再真实启动一次并完成 ACP `initialize` + `session/new`
  —— 解析不出或握手失败都直接返回 400，不会存一个"看起来配好了"的死路径
  （脚本场景可以传 `verify: false` 跳过握手，只做解析）
- 对 `npx` 类 Agent 指定本地路径后，不再追加 `-y package@version`，直接运行该文件
- adapter 类（如 claude-acp，命令是 `node` + 脚本参数）指定目录只会替换宿主 runtime；
  想换 adapter 位置仍应改 `catalog/overrides.json`

`GET /v1/agents` 会为每条返回 `resolvedVia`（`override` / `managed` / `path` / `npx` / `bundled`）
和 `resolvedDir`，便于判断"它到底是从哪找到的"。

**本地配置**：`catalog/overrides.json` 保持通用；本机专有的启动路径、环境变量写到
`catalog/overrides.local.json`（已 gitignore）：

```bash
cp catalog/overrides.example.json catalog/overrides.local.json
```

加载顺序为 registry 快照 → `overrides.json` → `overrides.local.json`，后者优先级最高。

### 进程复用

ACP 协议本身支持一条连接承载多个会话，因此同一 Agent 的多个会话可以共享一个进程：

| Agent | 复用 | 依据 |
|---|---|---|
| `qoder` | ✅ | `--acp` 单进程多会话；实测第二个会话内存基本不增 |
| `codex-acp` | ✅ | 一个 `codex app-server`，会话是 thread |
| `claude-acp` | ❌ 默认 | 适配器可复用，但每会话仍起 claude 子进程，收益有限 |
| `mock` | ✅（仅测试） | 按 `sessionId` 保存状态 |

- 能力位写在 `catalog/overrides.json` 的 `multiplex`（不要写进 `registry.snapshot.json`，
  同步脚本会重建 registry 条目）；本机专有路径放 `catalog/overrides.local.json`
- `AGENT_GATEWAY_MULTIPLEX=off` 可全局退回旧行为；`on` 用于实验性开启所有 Agent
- 共享进程使用中性 cwd，每个会话的 `cwd` 仍由 `session/new` 传入
- `GET /v1/health` 的 `limits` 会报告 `multiplex`、`agentProcesses`、`maxAgentProcesses`

---

## 配置

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_GATEWAY_PORT` | `8787` | 端口（仅 127.0.0.1） |
| `AGENT_GATEWAY_TOKEN` | 空 | 可选 Bearer token |
| `AGENT_GATEWAY_DATA_DIR` | 平台默认 | 数据目录 |
| `AGENT_GATEWAY_WORKSPACE_ROOTS` | 空 | 允许的工作区根目录（`path.delimiter` 分隔） |
| `AGENT_GATEWAY_APPROVAL_TIMEOUT_MS` | `600000` | 审批超时 |
| `AGENT_GATEWAY_START_TIMEOUT_MS` | `20000` | Agent 启动超时 |
| `AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS` | `4` | 并发会话上限（满载时淘汰 LRU 空闲会话） |
| `AGENT_GATEWAY_EVICT_IDLE` | `true` | 满载时是否淘汰最久未使用的空闲会话；关闭则返回 429 |
| `AGENT_GATEWAY_MULTIPLEX` | `auto` | `auto` 按 catalog 的 `multiplex` 标注复用进程；`on` 全部复用；`off` 一会话一进程 |
| `AGENT_GATEWAY_POOL_BY_WORKSPACE` | `false` | 复用时按 Agent+工作区分池（保守模式） |
| `AGENT_GATEWAY_AGENT_IDLE_MS` | `600000` | 共享进程空闲回收时间；`0` = 永不回收 |
| `AGENT_GATEWAY_MAX_AGENT_PROCESSES` | `8` | 共享 Agent 进程上限 |
| `AGENT_GATEWAY_AGENT_PATHS` | 空 | 指定 Agent 可执行文件或目录（`id=/abs/path,...`，优先级最高） |
| `AGENT_GATEWAY_ALLOW_PROBE` | `false` | 允许 `?deep=true` 主动探测 |
| `AGENT_GATEWAY_CATALOG` | 内置 | 自定义 catalog 快照路径 |
| `AGENT_GATEWAY_WEB_ROOT` | `web/dist` | 前端静态目录 |

---

## 测试

```bash
npm run typecheck
npm run typecheck:web
npm test                 # 116 个测试：路径、catalog、Agent 解析/发现、归一化、审批、状态机、进程池、e2e、双协议
npm run test:e2e         # 11 个端到端用例（OpenAI 兼容）
npm run test:protocols   # 22 个双协议用例（OpenAI + A2A，含扩展协商与 tasks/list）
```

浏览器端到端（需要先启动服务）：

```bash
python scripts/e2e-ui.py
```

脚本使用 Playwright + 已安装的 Edge，验证：建会话 → 发消息 → 审批 → 时间线 → Agents 页 → 历史页。

---

## 发布（维护者）

1. 更新 `package.json` 的 `version` 和 `CHANGELOG.md`
2. 通过 PR 合并到 `main`（`main` 受保护，必须过 CI）
3. 打 tag 并推送：

   ```bash
   git tag -a v0.1.0 -m "v0.1.0"
   git push origin v0.1.0
   ```

4. `.github/workflows/release.yml` 会自动执行测试、构建后端与前端、打包
   （含生产依赖）、生成 `SHA256SUMS`，并创建 GitHub Release

也可以本地预演打包：

```bash
npm run build && npm run build:web && npm run release:package
```

## 安全模型

- 仅监听 `127.0.0.1`
- 校验 `Host` / `Origin`
- 浏览器写操作要求 `X-Requested-With: agent-gateway`
- 可选 Bearer token
- 工作区必须是存在的绝对路径
- 不读取任何 Agent 凭据
- 不自动批准写操作
- Agent 输出在 UI 中按纯文本渲染，不执行 HTML

---

## 已知限制

- 对话面只有 OpenAI 兼容与 A2A；**不提供 MCP 层**，不接受客户端注入工具（`tools` 会被忽略并告警）
- OpenAI 兼容是有损投影：工具轨迹、会话三态、模型切换只能通过响应头 / 扩展字段 / 控制面端点表达
- A2A 不支持 push notification（`capabilities.pushNotifications: false`）
- 历史不匹配时只能降级为"新建会话 + 摘要注入"，工具结果与审批状态无法还原
- UI 尚未实现 token 登录流程（启用 token 时请用 API 调用）
- `codex-acp` 未在本机实测（未安装 `codex`）
- 由于本机 Windows 应用控制策略拦截 rollup 原生二进制，测试改用 Node 内置 test runner，
  前端改用 esbuild 构建（功能等价，减少对原生模块的依赖）

### Windows 上的 Claude adapter

Claude 的 ACP adapter 需要能直接执行的 `claude` 二进制。如果 PATH 上解析到的是 npm 的
shell shim，会出现 `spawn EFTYPE`。两种处理方式：

1. 设置环境变量指向原生可执行文件：

   ```bash
   CLAUDE_CODE_EXECUTABLE=C:/Users/<you>/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe
   ```

2. 把 adapter 安装到隔离目录（推荐，避免与网关依赖冲突）：

   ```bash
   mkdir -p vendor/claude-acp
   # vendor/claude-acp/package.json 中声明 @agentclientprotocol/claude-agent-acp
   cd vendor/claude-acp && npm install
   ```

   然后在 `catalog/overrides.local.json` 里把 `launch` 指向
   `vendor/claude-acp/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`
   （从 `catalog/overrides.example.json` 复制一份再改）。

本机已验证：设置 `CLAUDE_CODE_EXECUTABLE` 后，Claude adapter 能完成
`initialize` 与 `session/new`。完整的真实模型对话未执行（避免产生额外调用）。

---

## 贡献

欢迎提交 issue 与 PR。开发环境、测试命令、代码地图和 Agent 适配指南见
[CONTRIBUTING.md](CONTRIBUTING.md)；安全问题请按 [SECURITY.md](SECURITY.md) 私下报告；
社区行为规范见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 许可证

本项目采用 [MIT License](LICENSE)。
