# Agent Gateway 设计文档

> 本机的 Agent 会话服务：通过 ACP（Agent Client Protocol）驱动本地已安装的编码 Agent，
> 对外暴露两种标准协议——**OpenAI 兼容**与 **A2A**（详见 §8.3）。
>
> **范围**：单用户、单机、人工审批、工作区由 Agent 自己管理、Windows 与 Linux 双平台。
>
> 版本：v2（2026-11-17，双协议北向落地后的修订）
> v1 时代的"原生 Session API / 单会话"描述已被本文相应章节取代；
> 历史决策记录见 `findings.md` 与 `progress.md`。

---

## 1. 目标与非目标

### 1.1 目标

1. 用一套代码驱动所有支持 ACP 的本地编码 Agent。
2. 对外暴露标准协议：**OpenAI 兼容**（SDK/脚本生态）与 **A2A**（Agent 间委托），不做自有对话格式。
3. 完整支持人工审批（agent 的 `session/request_permission`），并在两种协议上分别表达。
4. 提供 Web 界面：API 控制台（双协议切换）、对话流、工具调用、diff、审批、Agent 发现。
5. Windows 与 Linux 一致可用（macOS 顺带支持）。

### 1.2 非目标

- 多用户 / 多租户 / 远程访问
- 容器或虚拟化隔离
- MCP 层（不暴露工具、不接受客户端工具注入）
- A2A push notification
- 长轮询、WebSocket、异步任务队列
- 虚拟文件系统、客户端终端实现
- 自动批准、自动安装、自动登录
- PTY 抓屏兜底

---

## 2. 核心结论

1. **统一发生在 ACP 层**：spawn、事件映射、审批桥、生命周期只有一套实现。
2. **catalog 存的是「ACP 入口」，不是「CLI」**：入口分 `native` 与 `adapter` 两类。
3. **发现对象 ≠ 启动对象**：`detect`（找什么）与 `launch`（启动什么）必须分开存。
4. **SDK 不是 adapter**：协议库只负责管道，Agent 引擎与工具由 CLI 原生提供或 adapter 桥接。
5. **Claude / Codex 的 CLI 不原生支持 ACP**，必须通过官方 wrapper。
6. **北向只暴露标准协议**（OpenAI 兼容 + A2A），不做自有对话格式；不做长轮询。

---

## 3. 概念模型

### 3.1 两类入口

| 类型 | 含义 | 示例 | 需要发现底层 CLI |
|---|---|---|---|
| `native` | CLI 自己说 ACP | `gemini --acp`、`cursor-agent acp`、`qodercli --acp` | 需要 |
| `adapter` | 独立可执行文件提供 ACP | `claude-agent-acp`、`codex-acp`、`pi-acp` | 视 adapter 而定 |

adapter 内部还可以再分：

- **自带引擎**：依赖里包含引擎（如 `codex-acp` 依赖 `@openai/codex`）。
- **包装 CLI**：内部 spawn 已安装的 CLI（如 `amp-acp` 包装 `amp`）。

> **待实测**：adapter 是否需要底层 CLI 取决于版本与实现。hearth `0.8.1` 使用的
> `claude-agent-acp@0.93.0` / `codex-acp` 标注仍需 `claude` / `codex` 在 PATH 上。
> 本项目必须在 M0 实测后填写 `requires`，不要写死假设。

### 3.2 `detect` 与 `launch` 分离

```json
{
  "detect": ["claude"],
  "launch": { "kind": "npx", "package": "@agentclientprotocol/claude-agent-acp@0.106.0" }
}
```

- `detect`：在 PATH 上找什么，用于"本机有没有这个 Agent"。
- `launch`：实际启动什么，可能是 npx 拉起的 adapter。

### 3.3 SDK 与 adapter 的区别

| 角色 | 提供方 | 说明 |
|---|---|---|
| `@agentclientprotocol/sdk` | 官方 | JSON-RPC 分帧、类型、会话辅助；两侧都用 |
| ACP **client** | 本项目 | 一套代码 |
| ACP **agent** | CLI 或 adapter | 必须包含 Agent 循环、工具、模型调用 |

类比：有 LSP client 库，不会让 `tsc` 变成 language server；还需要 language server 本身。

### 3.4 关键事实（2026-11-12 核实）

| Agent | ACP 来源 | 包 / 命令 | 许可证 |
|---|---|---|---|
| Claude | adapter | `@agentclientprotocol/claude-agent-acp@0.106.0` | proprietary |
| Codex | adapter | `@agentclientprotocol/codex-acp@2.6.0` | Apache-2.0 |
| Gemini CLI | native | `gemini --acp` | — |
| Qoder CLI | native | `qodercli --acp` | — |
| Cursor | native | `cursor-agent acp` | — |
| GitHub Copilot | native | `copilot --acp --stdio` | — |
| Goose / Kimi / Cline / OpenCode / Qwen | native | 各自 CLI | — |

`@zed-industries/claude-code-acp` 已废弃，改用 `@agentclientprotocol/claude-agent-acp`。

### 3.5 能力差异（官方 protocol matrix，2026-11-11）

| 项 | claude-acp | codex-acp |
|---|---|---|
| protocolVersion | 1 | 1 |
| authMethods | `terminal` | `agent` |
| loadSession / list / fork / resume | ✅ | ✅ |
| sessionStop | ❌ | ❌ |
| setModel | ❌ | ❌ |
| `session/new` 未登录 | success | `auth_required` |

结论：**协议统一 ≠ 行为统一**。能力必须按 catalog 数据分支；登录态只能在建会话时暴露。

---

## 4. 系统架构

```
调用方（OpenAI SDK / LangChain / 其它 Agent / Web UI）
        │  HTTP（OpenAI 兼容 / A2A JSON-RPC+SSE）
        ▼
┌────────────────────────────────────────────────┐
│ Gateway (Node + TypeScript + Fastify)          │
│                                                │
│  对话面: /v1/chat/completions (OpenAI 兼容)     │
│         /agents/{id}/a2a     (A2A JSON-RPC)    │
│  控制面: /v1/agents /v1/sessions /config …     │
│                                                │
│  compat/turn.ts ── 协议无关 turn runner         │
│  SessionManager  ── 多会话 Map（全局并发上限）   │
│      └── AcpHost                               │
│            ├─ spawn(launch)                    │
│            ├─ ndJsonStream(stdin, stdout)      │
│            ├─ ClientApp                        │
│            │    ├ session/update → EventBus    │
│            │    └ session/request_permission   │
│            │         → ApprovalBroker          │
│            └─ stderr → 日志                    │
│                                                │
│  Catalog（registry 快照 + 本地覆盖）             │
│  Store（meta.json / transcript.jsonl / a2a/tasks.json）│
└────────────────────────────────────────────────┘
        │ stdio (ACP JSON-RPC v1)
        ▼
  claude-agent-acp / codex-acp / gemini --acp / ...
```

### 4.1 三条不可动摇的约束

1. **不上报 `fs/*`、`terminal/*` client capability**
   Agent 用自己本地工具操作工作区，网关不实现虚拟文件系统。
2. **审批是阻塞的 JSON-RPC 请求**
   必须由独立调用解除（OpenAI 带外端点 / A2A `INPUT_REQUIRED` 续跑）。
3. **同一会话严格串行，跨会话并行**
   busy 时 409 `TURN_IN_PROGRESS`；全局并发上限 `AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS`（默认 4）。

---

## 5. Agent Catalog

### 5.1 数据来源

1. **内置快照**：由官方 ACP Registry 的 `agent.json` 生成，离线可用。
2. **本地覆盖**：`catalog/overrides.json`，优先级最高。
3. **能力矩阵**：可选消费官方 `.protocol-matrix/snapshots/<date>.json`。

### 5.2 Schema

```json
{
  "id": "claude-acp",
  "name": "Claude Agent",
  "source": "adapter",
  "status": "tested",
  "detect": ["claude"],
  "launch": {
    "kind": "npx",
    "package": "@agentclientprotocol/claude-agent-acp",
    "version": "0.106.0",
    "args": []
  },
  "requires": [],
  "capabilities": {
    "loadSession": true,
    "sessionResume": true,
    "sessionFork": true,
    "sessionStop": false,
    "setModel": false,
    "authMethods": ["terminal"]
  }
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `status` | `tested`（本项目实测） / `listed`（仅官方列表收录） |
| `detect` | 用于发现的可执行文件名；支持 `~/` 展开 |
| `launch.kind` | `bundled` / `npx` / `binary` / `path` |
| `requires` | 额外依赖的底层 CLI 或安装条件 |
| `profiles` | 同一二进制的不同配置（如本地模型），作为独立条目展示 |
| `capabilities` | 来自 protocol matrix 或实测 |

`launch.kind` 的启动方式：

| kind | 启动 |
|---|---|
| `bundled` | `node_modules/.bin/<bin>` |
| `npx` | `npx -y <package>@<version>` |
| `binary` | `data/agents/<id>/<cmd>` |
| `path` | `findExecutable(bin) + args` |

### 5.3 状态模型

| 字段 | 含义 | 来源 |
|---|---|---|
| `integrated` | catalog 有启动描述 | catalog |
| `discovered` | 本机找到可执行文件 | 发现 |
| `lastError` | 最近一次建会话失败的结构化错误 | 运行时 |

组合展示：

| integrated | discovered | status | UI |
|---|---|---|---|
| ✅ | ✅ | `ready` | 绿色 · 已适配 · 可用 |
| ✅ | ❌ | `not_installed` | 灰色 · 已适配 · 未安装 |
| ❌ | ✅ | `unsupported` | 黄色 · 已发现 · 未适配 |
| — | — | `unknown` | 探测失败 |

"已发现未适配"依赖 catalog 的 `candidateNames`（`claude`、`codex`、`gemini`、`cursor-agent`、`qodercli`、`goose`、`kimi`…）。

### 5.4 能力矩阵

能力字段统一从 protocol matrix 或该 agent 的 `initialize` 响应填充：

`loadSession`、`sessionList`、`sessionFork`、`sessionResume`、`sessionStop`、`setModel`、`authMethods`、`modes`。

UI 与调用方都必须先读能力，再决定是否使用 `resume` / `fork` / `set_mode`。

---

## 6. 跨平台发现与启动

> 结论：**必须同时支持 Windows 与 Linux**，且不能只依赖 PATH 字符串拼接。
> 差异集中在路径分隔符、可执行判定、`.cmd` shim、进程树回收、目录约定五处。

### 6.1 总体原则

1. 用 `path.delimiter` 分隔 PATH，绝不硬编码 `:` 或 `;`。
2. 用 `path.join` / `path.resolve` 拼路径，避免混用分隔符。
3. 用 `realpathSync` 解析符号链接/junction，并去重。
4. 只用 `fs` 检查，不调用 `where.exe` / `which` 子进程（慢、不可移植、有注入风险）。
5. 统一封装 `findExecutable(bin)`，业务层不直接碰 PATH。
6. `spawn` 统一走 `cross-spawn`，它正确处理 Windows `.cmd` 与 POSIX shebang。

### 6.2 Windows

| 项 | 规则 |
|---|---|
| PATH 分隔符 | `;`（`path.delimiter`） |
| 可执行判定 | 文件存在 + 扩展名命中 `PATHEXT`（默认 `.COM;.EXE;.BAT;.CMD`），大小写不敏感 |
| 已知目录 | `%APPDATA%\npm`（npm 全局 shim）、`%LOCALAPPDATA%\pnpm`、`%USERPROFILE%\.local\bin`、`%USERPROFILE%\.bun\bin`、`%USERPROFILE%\.cargo\bin`、`%USERPROFILE%\scoop\shims`、`%LOCALAPPDATA%\Volta\bin`、`%APPDATA%\fnm`、`%APPDATA%\nvm` |
| `.cmd` 启动 | 必须 `shell: true` 或 `cmd.exe /d /s /c`；`shell: false` 会 `ENOENT` |
| 进程树回收 | `taskkill /PID <pid> /T /F`；`shell: true` 时 pid 是 `cmd.exe`，必须 `/T` |
| 路径 | 大小写不敏感；支持中文用户名路径；必要时用 `\\?\` 长路径前缀 |
| 配置 / 数据 | `%APPDATA%\contact-agent\config` 与 `...\data` |

> 推荐用 `cross-spawn` 代替 `shell: true`：避免参数引号问题与 shell 注入。

### 6.3 Linux

| 项 | 规则 |
|---|---|
| PATH 分隔符 | `:` |
| 可执行判定 | 文件存在 + `fs.accessSync(p, X_OK)`；无执行位的文件跳过 |
| 已知目录 | `~/.local/bin`、`~/.npm-global/bin`、`~/.bun/bin`、`~/.cargo/bin`、`~/.volta/bin`、`~/.local/share/pnpm`、`~/.nvm/versions/node/*/bin`、`~/.fnm/node-versions/*/installation/bin`、`/usr/local/bin`、`/usr/bin`、`/bin`、`/snap/bin` |
| 进程组 | `spawn(..., { detached: true })` 后 kill `-pgid` |
| 配置 / 数据 | `$XDG_CONFIG_HOME/contact-agent`、`$XDG_DATA_HOME/contact-agent` |

### 6.4 macOS（顺带支持）

| 项 | 规则 |
|---|---|
| 额外目录 | `/opt/homebrew/bin`、`/usr/local/bin`、`/opt/local/bin` |
| 隐私授权 | 首次访问 Desktop/Documents 可能触发 TCC；启动前先检查目录可访问 |
| 配置 / 数据 | `~/Library/Application Support/contact-agent` |

### 6.5 解析算法

```ts
function findExecutable(bin: string, env = process.env): string | null {
  if (path.isAbsolute(bin) || bin.includes(path.sep) || (win && bin.includes("/"))) {
    return isExecutable(bin) ? realpathSync(bin) : null;
  }
  const dirs = searchPath(env).split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of candidates(bin)) {
      const p = path.join(dir, name);
      if (isExecutable(p)) return realpathSync(p);
    }
  }
  return null;
}

function candidates(bin: string): string[] {
  if (!win) return [bin];
  if (path.extname(bin)) return [bin];
  const exts = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";");
  return [bin, ...exts.map((e) => bin + e.toLowerCase())];
}

function isExecutable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (!win) accessSync(p, constants.X_OK);
    return true;
  } catch { return false; }
}
```

`searchPath` = `process.env.PATH` + 平台已知目录，去重（Windows 大小写不敏感），保持顺序。

### 6.6 浅探测与深探测

| 级别 | 做法 | 用途 |
|---|---|---|
| 浅（默认） | `findExecutable` + `stat` | 页面打开、状态展示 |
| 深（`?deep=true`） | spawn → ACP `initialize` → `session/new`，**权限请求一律自动取消** | 验证 catalog 条目真的可用，且不执行任何工具 |

深探测必须有超时（20s）并在结束后杀进程树。

### 6.7 WSL / 容器

- **WSL**：Linux 进程不能直接运行 Windows 的 `.cmd`。在 WSL 内应安装 Linux 原生 Agent；不要把 `/mnt/c/...` 下的 Windows shim 当成可执行。
- **容器**：`PATH` 通常极简，需要把 Agent 安装进镜像或在启动时挂载。
- 启动时可用 `/proc/version` 含 `Microsoft` 判断 WSL，并在 UI 中提示。

### 6.8 已验证的启动命令

> 来源：hearth `0.8.1` 的 `BUILTIN_AGENTS`。标志位随版本变化，接入前仍需实测。

| Agent | detect | 启动命令 |
|---|---|---|
| Claude Code | `claude` | `npx -y @agentclientprotocol/claude-agent-acp@0.106.0` |
| Codex | `codex` | `npx -y @agentclientprotocol/codex-acp@2.6.0` |
| Grok Build | `grok` | `grok agent stdio` |
| Gemini CLI | `gemini` | `gemini --acp` |
| Cursor | `cursor-agent` | `cursor-agent acp` |
| Devin | `devin` | `devin acp` |
| GitHub Copilot | `copilot` | `copilot --acp --stdio` |
| OpenCode | `opencode` | `opencode acp` |
| Qwen Code | `qwen` | `qwen --acp` |
| Kimi CLI | `kimi` | `kimi acp` |
| Goose | `goose` | `goose acp` |
| Junie | `junie` | `junie --acp=true` |
| Kiro CLI | `kiro-cli-chat` | `kiro-cli-chat acp` |
| Factory Droid | `droid` | `droid exec --output-format acp` |
| Qoder CLI | `qodercli` | `qodercli --acp` |
| Pi | `pi` | `npx -y pi-acp` |
| OpenClaw | `openclaw` | `openclaw acp` |
| Kilo Code | `kilocode` | `npx -y @kilocode/cli acp` |
| fast-agent | `fast-agent` | `uvx fast-agent-mcp acp` |

注意 Qoder 是 `qodercli --acp`，不是 `qoder acp`。

---

## 7. 会话模型与状态机

```
Session:
  starting ──▶ ready ──▶ busy ⇄ waiting_approval ──▶ ready
                 │         │            │
                 │         └────────────┴──▶ dead ──▶ resumable
                 └──────────────────────────▶ closed

Turn:
  queued ──▶ running ⇄ waiting_approval ──▶ finished(stopReason)
                                │
                                ├──▶ cancelled
                                └──▶ failed(code)
```

- `busy` / `waiting_approval` 期间再次发消息 → `TURN_IN_PROGRESS`，不排队。
- `dead` 表示进程退出；记录保留，允许显式 resume。
- 每个会话持有 `agentSessionId`（用于 `session/load`）、`cwd`、`seq`、`settings`。

---

## 8. 对外 API

### 8.1 通用约定

- Base URL：`http://127.0.0.1:8787`
- 仅监听 loopback；可选 `Authorization: Bearer <token>`
- 请求体一律 JSON
- 错误统一：

```json
{ "error": { "code": "AGENT_AUTH_REQUIRED", "message": "...", "details": { } } }
```

### 8.2 `GET /v1/agents`

```json
{
  "agents": [
    {
      "id": "claude-acp",
      "name": "Claude Agent",
      "source": "adapter",
      "status": "ready",
      "integrated": true,
      "discovered": true,
      "version": "0.106.0",
      "path": "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd",
      "capabilities": { "loadSession": true, "sessionResume": true },
      "lastError": null,
      "lastCheckedAt": "2026-11-12T11:00:00Z"
    }
  ]
}
```

- `GET /v1/agents?refresh=true`：重新扫描（浅探测）。
- `GET /v1/agents?deep=true`：执行 ACP initialize 验证。
- `GET /v1/agents/{id}`：详情 + `invocation` + `snippets`（见第 14 节）。

### 8.3 对话面：双标准协议

对话面只暴露两种标准协议，**不再提供自定义格式**。二者共享同一套内核
（`compat/turn.ts` → `resolveForSend` / `beginPrompt` / `event-bus`）。

| 协议 | 端点 | 面向 |
|---|---|---|
| **OpenAI 兼容** | `POST /v1/chat/completions`、`GET /v1/models` | OpenAI SDK / LangChain / LiteLLM |
| **A2A** | `POST /agents/{id}/a2a`、`GET /agents/{id}/.well-known/agent-card.json` | 其它 Agent（跨框架 / 跨组织） |

#### 8.3.1 字段约定

**标准字段保持原义，扩展只走自定义字段。**

| 需求 | OpenAI 兼容 | A2A |
|---|---|---|
| 选 harness | `agentId`（自定义） | 路径 `/agents/{id}/a2a` |
| 选模型 | `model`（标准 → ACP `configOptions.model`） | `metadata.model` |
| 会话键 | `sessionId`（自定义） | `contextId`（原生，调用方生成） |
| 工作区 | `agentWorkspace`（自定义，仅创建时有效） | `message.metadata.workspace` |
| 审批策略 | `agentApproval: ask \| allow_once \| deny` | `TASK_STATE_INPUT_REQUIRED` |
| 其它配置 | `agentConfig` / `reasoning_effort` | — |
| 会话路径 | 响应头 `X-Agent-Session-Path` | Task `metadata` |

三类字段的处理规则：

| 类别 | 例子 | 处理 |
|---|---|---|
| 无害 no-op | `temperature` `top_p` `stop` `seed` `logprobs` `response_format` | **接受并静默忽略** |
| 语义相关 | `model` `stream` `n` `tools` | 能支持就支持；不支持明确报错 |
| 必须支持 | `messages` | — |

#### 8.3.2 会话解析（四分支 + 降级）

`sessionId` 由调用方生成（`^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$`）。

| 分支 | 条件 | 行为 | 上报 |
|---|---|---|---|
| created | 未知 id | 创建（需 `agentId` + `agentWorkspace`） | `X-Agent-Session-Path: created` |
| attached | 会话活跃且历史指纹匹配 | 续上（参数冲突 409 `PARAM_MISMATCH`） | `attached` |
| resumed | 会话已死且支持 `loadSession` | respawn + `session/load` | `resumed` |
| degraded | 历史指纹不匹配 / 不支持 load | **新建会话 + 摘要注入**，绝不混历史 | `created` + `X-Agent-Context-Mode: degraded` |
| 400 | 不存在且缺创建参数 | `INVALID_REQUEST` | — |

**历史调和**：OpenAI 客户端每次重传完整 `messages`。网关计算
`fingerprint(messages[0..n-2])`，与 `SessionMeta.prefixHash` 比对；
不匹配即新建会话（`contextMode: degraded`），避免带着错乱上下文继续。

#### 8.3.3 OpenAI 兼容请求/响应

```json
POST /v1/chat/completions
{
  "model": "qwen3-coder",
  "messages": [{ "role": "user", "content": "帮我修一下登录 bug" }],
  "stream": true,
  "agentId": "qoder",
  "sessionId": "my-session-01",
  "agentWorkspace": "E:/dev/contact-Agent",
  "agentApproval": "ask"
}
```

```
HTTP/1.1 200 OK
Content-Type: text/event-stream
X-Agent-Session-Id: my-session-01
X-Agent-Session-Path: created
X-Agent-Context-Mode: full

data: {"id":"chatcmpl-…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"}}]}
data: {"…","choices":[{"index":0,"delta":{"content":"我先看一下…"}}]}
data: {"…","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}
data: [DONE]
```

- `stream: false`（多数客户端的默认值）→ 缓冲后返回标准 `chat.completion` 对象。
- 未知 `model` → **404 `model_not_found`**；Agent 不支持切模型 → 400 `model_switch_unsupported`。
- `n > 1` → 400（ACP 一次 turn 只产出一个结果）。
- **绝不把 ACP `tool_call` 映射为 OpenAI `tool_calls`**：后者语义是"调用方去执行"，
  映射过去会导致客户端重复执行。

#### 8.3.4 A2A

```
GET  /agents/{id}/.well-known/agent-card.json     单 Agent 卡片
GET  /.well-known/agent-card.json                 聚合卡片（skills = 各 Agent）
POST /agents/{id}/a2a                             JSON-RPC：
     message/send · message/stream · tasks/get · tasks/list · tasks/cancel · tasks/resubscribe
```

**扩展协商**：Agent Card 的 `capabilities.extensions[]` 声明
`urn:agent-gateway:ext:approval:v1`（`required: false`），参数包含
`requestPartType` / `responsePartType` / `states`。客户端通过 `A2A-Extensions`
请求头声明，服务端在响应头回显；未知 URI 或未请求必需扩展 → `-32004`。

**任务列表**：`tasks/list` 支持 `contextId` 过滤与 `pageToken` 分页，
返回 `{ tasks, nextPageToken }`。这是 A2A 侧对"会话列表"的标准表达。

| 内部状态 | A2A |
|---|---|
| turn 开始 | `TASK_STATE_WORKING` |
| `permission_request` | `TASK_STATE_INPUT_REQUIRED` + `DataPart{type:"approval_request"}` |
| `turn_finished` | `TASK_STATE_COMPLETED` / `CANCELED` |
| `error` | `TASK_STATE_FAILED` |

续跑审批：用同一 `taskId` 回发 `message/send`，`parts` 带
`{"kind":"data","data":{"type":"approval_response","approvalId":"…","optionId":"allow_once"}}`。

工具轨迹不产出 artifact，仅作为 `status.message` 文本。

### 8.4 并发模型

| 层级 | 语义 |
|---|---|
| 跨会话 | **完全并行**；支持复用的 Agent（`multiplex`）默认共享一个进程，会话按 ACP `sessionId` 隔离 |
| 同会话 | **严格串行**——busy 时 409 `TURN_IN_PROGRESS`（ACP v1 单 turn 语义） |
| 会话上限 | `AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS`（默认 4），超出 429 `CONCURRENCY_LIMIT` |
| 进程上限 | `AGENT_GATEWAY_MAX_AGENT_PROCESSES`（默认 8），仅统计共享进程 |
| 空闲回收 | 共享进程在最后一个会话解绑后空闲 `AGENT_GATEWAY_AGENT_IDLE_MS`（默认 10 分钟）回收 |
| 崩溃 | 一个共享进程退出 → 绑定它的全部会话 `dead` + `session_closed`，可 `session/load` 恢复 |
| 审批 | 按会话隔离，互不阻塞 |

### 8.5 审批

**三种表达方式，同一份内核逻辑：**

| 协议 | 表达 |
|---|---|
| **A2A** | 原生：`TASK_STATE_INPUT_REQUIRED` + `DataPart{approvalId, options}`；回发 `approval_response` 续跑 |
| **OpenAI 兼容 · 带外** | 任务挂起，调用方轮询/读取 `/v1/sessions/{id}/approvals` 后 POST 解除 |
| **OpenAI 兼容 · 请求级策略** | `agentApproval: "ask"`（默认，挂起）/ `"allow_once"`（自动选 allow 选项）/ `"deny"`（一律拒绝） |

```
GET  /v1/sessions/{id}/approvals
POST /v1/sessions/{id}/approvals/{approvalId}
     { "decision": "<optionId>" }   → 204
```

- `decision` 必须是 agent 返回的 `options[].optionId`。
- 超时 / 断线 / 进程崩溃 / 会话关闭 → 一律回 `cancelled`。
- 默认不自动批准；只有调用方显式选择 `allow_once` 才自动放行。

### 8.6 控制面端点

```
POST   /v1/sessions/{id}/interrupt          → session/cancel，202
GET    /v1/sessions/{id}                    → 状态快照
GET    /v1/sessions/{id}/events?afterSeq=0  → SSE 订阅（旁听 / Last-Event-ID 重连）
GET    /v1/sessions/{id}/transcript?limit=200 → JSON 历史（回放 / 审计）
DELETE /v1/sessions/{id}                    → 销毁会话 + 杀 Agent 进程树
GET    /v1/sessions                         → 会话列表（含 live 标记）
GET    /v1/sessions/{id}/approvals          → 未决审批
GET    /v1/sessions/{id}/config             → 会话配置（configOptions 透传）
POST   /v1/sessions/{id}/config             → 切换（广播 config_changed）
GET    /v1/agents · /v1/agents/{id}         → Agent 发现（含 invocation / snippets）
GET    /v1/doctor                           → 环境自检
GET    /v1/health                           → { ok, version }
```

> 已删除：`POST /v1/messages`（旧自定义对话入口）、`POST /v1/sessions`、
> `POST /v1/sessions/{id}/resume`、`POST /v1/sessions/{id}/messages`。
> 对话请使用 `POST /v1/chat/completions` 或 `POST /agents/{id}/a2a`。
>
> 控制面端点之所以保留，是因为 OpenAI 与 A2A 都没有对应物——
> 会话列表、transcript、config、approvals 属于网关自身的运维/审计能力。

### 8.7 错误码

| code | HTTP | 含义 |
|---|---|---|
| `AGENT_NOT_FOUND` | 404 | catalog 无此 id |
| `AGENT_NOT_READY` | 409 | 未安装/不可用 |
| `SESSION_NOT_FOUND` | 404 | |
| `SESSION_BUSY` | 409 | 已有活动会话（兼容保留，现由 `TURN_IN_PROGRESS` 承担串行语义） |
| `SESSION_DEAD` | 410 | 进程已退出 |
| `TURN_IN_PROGRESS` | 409 | 当前 turn 未结束（同会话串行） |
| `CONCURRENCY_LIMIT` | 429 | 会话上限（默认 4）或共享进程上限（默认 8） |
| `PARAM_MISMATCH` | 409 | 续接参数与已有会话不匹配 |
| `INVALID_WORKSPACE` | 400 | 非绝对路径 / 不存在 |
| `APPROVAL_NOT_FOUND` | 404 | |
| `APPROVAL_ALREADY_RESOLVED` | 409 | |
| `APPROVAL_EXPIRED` | 410 | |
| `AGENT_AUTH_REQUIRED` | 409 | agent 未登录（附 CLI 登录提示） |
| `ADAPTER_START_FAILED` | 502 | 启动失败（分阶段 + stderr 尾部） |
| `AGENT_ERROR` | 502 | agent 返回错误 |
| `INTERNAL` | 500 | |

`ADAPTER_START_FAILED.details` 必须包含失败阶段：

`spawn` / `initialize` / `authenticate` / `session-new`

#### 协议信封映射

同一份内核错误，按协议翻译成对方的错误格式：

| 内核 code | OpenAI 兼容 | A2A |
|---|---|---|
| `INVALID_REQUEST` / `INVALID_WORKSPACE` | 400 `invalid_request_error` | `-32602` invalidParams |
| `AGENT_NOT_FOUND` / `SESSION_NOT_FOUND` | 400 `invalid_request_error` | `-32602` / `-32001` |
| `TURN_IN_PROGRESS` / `PARAM_MISMATCH` | 409 `conflict_error` | `-32602` |
| `CONCURRENCY_LIMIT` | 429 `rate_limit_error` | `-32603` |
| `ADAPTER_START_FAILED` / `AGENT_ERROR` | 502 `server_error` | `-32603` |
| 未知 model | 404 `model_not_found` | — |

---

## 9. SSE 事件模型

这是**控制面事件流**（`GET /v1/sessions/{id}/events`），也是两个北向协议的映射源。

| 内部事件 | OpenAI 兼容 | A2A |
|---|---|---|
| `message_delta` | `delta.content` | ArtifactUpdate（append） |
| `thought_delta` | `delta.reasoning_content` | `status.message` |
| `tool_call` | **丢弃** | `status.message` 文本 |
| `permission_request` | 带外端点 / `agentApproval` 策略 | `INPUT_REQUIRED` |
| `usage` | `usage{prompt_tokens,completion_tokens}` | Task metadata |
| `turn_finished` | `finish_reason` + `[DONE]` | `COMPLETED` |
| `error` | `{"error":{…}}` | `FAILED` |
| `session_path` | 响应头 `X-Agent-Session-Path` | Task metadata |

| event | 关键字段 |
|---|---|
| `turn_started` | `turnId`, `seq` |
| `message_delta` | `turnId`, `text` |
| `thought_delta` | `turnId`, `text` |
| `tool_call` | `toolCallId`, `title`, `kind`, `status`, `locations`, `rawInput` |
| `tool_call_update` | `toolCallId`, `status`, `content`（含 diff） |
| `plan` | `entries[]` |
| `permission_request` | `approvalId`, `toolCall`, `options[]`, `expiresAt` |
| `permission_resolved` | `approvalId`, `decision` |
| `usage` | `inputTokens`, `outputTokens` |
| `turn_finished` | `stopReason`, `durationMs` |
| `error` | `code`, `message`, `retryable` |
| `session_closed` | `exitCode`, `signal` |

规则：

1. 每条事件带单调 `seq`，同时写入 SSE 的 `id:`。
2. **断线 ≠ 取消 turn**；事件落盘，重连用 `afterSeq` 补齐。
3. 文本增量按 ~50ms 合并。
4. 每 15s 发送 `: ping`。
5. 有界缓冲（10k 条 / 8MB），超限丢 delta，保留结构事件。

---

## 10. 审批机制

```
Client                Gateway                 Agent (ACP)
  │ POST /messages       │                        │
  │─────────────────────▶│ session/prompt         │
  │                      │───────────────────────▶│
  │   SSE: tool_call     │◀── session/update ─────│
  │◀─────────────────────│                        │
  │                      │◀── request_permission ─│
  │ SSE: permission_request                      │
  │◀─────────────────────│                        │
  │ POST /approvals/{id} │                        │
  │─────────────────────▶│ respond selected ─────▶│
  │   SSE: tool_call_update                      │
  │◀─────────────────────│◀── session/update ─────│
  │   SSE: turn_finished │◀── prompt response ────│
  │◀─────────────────────│                        │
```

必须覆盖的异常路径：

- 审批超时 → `cancelled`
- 客户端断线 → 审批仍挂起，等待重连或超时
- 会话关闭 / 进程退出 → 全部 `cancelled`
- 重复提交 → 409

---

## 11. 进程与生命周期

| 项目 | 做法 |
|---|---|
| spawn | `cross-spawn`；独立模式 `cwd` = workspace，复用模式 `cwd` = `dataDir/agent-runtime/<agentId>`；`stdio: ['pipe','pipe','pipe']` |
| 会话 cwd | 始终由 `session/new` / `session/load` 传入，共享进程不强绑某个工作区 |
| `.cmd` | 用 `cross-spawn` 自动处理，不用 `shell: true` |
| 进程组 | POSIX `detached: true`；Windows 用 `taskkill /T` |
| stderr | 进程级尾部（末 50 行），日志按 agent id 归属 |
| 启动超时 | 20s；失败分阶段报错 |
| 失败清理 | 先 SIGTERM 再 SIGKILL，不留半启动进程；共享进程上单个 `session/new` 失败不杀进程 |
| 进程复用 | `AgentConnection` + `AgentSession` 拆分；连接按 `agentId`（可选 +workspace）复用，空闲 TTL 回收 |
| 进程退出 | 绑定到该进程的全部会话标 `dead`；未决审批 `cancelled`；各自推 `session_closed` |
| **孤儿进程** | 运行时写 `data/agents.pids.json`（每进程一条：pid / command / started）；启动时清理上次遗留的进程组 |
| **恢复** | 会话记录保留，下次发消息 spawn/复用进程后 `session/load` |
| 优雅退出 | SIGINT/SIGTERM/SIGHUP/SIGBREAK → 并行关闭会话 → 销毁进程池 → 8s 强退 |
| 重启恢复 | 读 `sessions.json`，标 `dead`，不自动重启 |

---

## 12. 持久化与回放

```
data/
  config.json
  agents.pids.json
  agents.cache.json
  agents/<id>/
  sessions.json
  sessions/<id>/meta.json
  sessions/<id>/transcript.jsonl
  logs/<id>.stderr.log
```

`meta.json`：

```json
{
  "id": "s_...",
  "agentId": "claude-acp",
  "cwd": "E:\\dev\\contact-Agent",
  "agentSessionId": "...",
  "createdAt": "...",
  "lastActivity": "...",
  "state": "idle",
  "seq": 42,
  "settings": { "modes": [], "models": [] }
}
```

`transcript.jsonl` 每行：

```json
{ "seq": 12, "ts": "...", "dir": "in", "turnId": "t_1", "event": "message_delta", "data": { } }
```

- `dir`：`in`（agent→daemon）/ `out`（daemon→agent）/ `sys`（daemon 事件）。
- 流式期间**懒写 meta**，只追加 transcript，避免每 token 一次 rename。
- 展示层做重复事件防御：同一 turn 内按 `(seq, hash)` 去重（某些 agent 会重复投递 2–3 次）。

---

## 13. Web 前端

### 13.1 三个职责

1. **API 优先**：产品核心是双标准协议（OpenAI 兼容 / A2A）；默认页是 API 控制台
   （协议切换 Tab，各自的步骤构建器 + 响应示例 + 复制片段 + 「实际执行」面板）。
2. **审批**：唯一的阻塞点，抽屉呈现。
3. **过程可见与回放**：执行过程聚合折叠；历史页 transcript 抽屉。

### 13.2 形态

自建轻量 SPA（React 19 + TypeScript，esbuild 构建），构建后由 Fastify 同源托管。
不采用现成 ACP UI，因为本项目是原生 API 而非 ACP-over-HTTP。

视觉系统（v4，亮色默认 + 深色切换，全部走语义 token）：

| 项 | 亮色（默认） | 深色 |
|---|---|---|
| 风格 | Swiss 极简 | Developer Console |
| 背景 | `#f5f6fa` | `#0b0d12` |
| 卡片 | `#ffffff` | `#14171f` |
| 侧栏 | `#eceef4` | `#0d0f15` |
| 强调 | 靛蓝 `#5b67e8`（4.9:1） | `#7c8cf8`（6.4:1） |
| 文本 | `#181c26`（15.4:1）5 级阶梯 | `#edf0f6` 5 级阶梯 |
| 语义色 | ok `#176d4c` · signal `#8f6412` · danger `#c44442`（按主题分别校对比度） | 同名提亮变体 |
| 字体 | 正文 IBM Plex Sans，代码 JetBrains Mono（两者全站统一） | 同左 |
| 圆角 | 10（控件）/ 14（面板），token `--radius` / `--radius-lg` | 同左 |
| 动效 | 160–240ms，`cubic-bezier(.2,.8,.24,1)`，尊重 reduced-motion | 同左 |

侧边导航（v4 重设计）：分「控制台 / 资源」两组，无英文小标、无悬挂指示条、
无图标线性/填充切换；激活态 = 白底卡片 + 微阴影 + 图标变强调色。
页脚仅剩主题切换图标按钮。移动端折叠为顶栏横向滚动。

### 13.3 页面

```
┌──────────────────────────────────────────────────────────┐
│ 顶栏: agent ▾ | workspace | ● 连接中 | 12.3s | [中断]     │
├──────────────┬───────────────────────────────────────────┤
│ 左栏         │ 会话流（按 turn 分组）                     │
│ Agents       │  你: 帮我修一下登录 bug                    │
│  ● Claude    │  Claude: 我先看一下相关代码…               │
│  ○ Codex     │   [工具] Read src/auth.ts        ✓        │
│  ○ Qoder     │   [工具] Edit src/auth.ts        ✓        │
│ 历史会话     │     ┌ diff ─────────────────────────┐     │
│  · 11-12     │     │ - if (!token) ...             │     │
│  · 11-11     │     │ + if (!token?.valid) ...      │     │
│              │     └───────────────────────────────┘     │
│              │   [计划] 1. 定位 2. 修改 3. 跑测试         │
│              │  完成 · 2m14s · 3.2k tokens               │
│              ├───────────────────────────────────────────┤
│              │ [输入框]                          [发送]  │
└──────────────┴───────────────────────────────────────────┘
```

审批以右侧抽屉呈现：`toolCall.title` + diff/命令 + `options[].name` 按钮 + 倒计时。

时间线按 turn 聚合：**最终回答直接可见**；思考、工具调用、计划、审批记录折叠进一个
「执行过程」组，默认收起。组内每一项仍可单独展开（嵌套折叠），失败的工具会自动展开。

### 13.4 选型

| 需求 | 实际实现 |
|---|---|
| 构建 | esbuild + React 19 + TypeScript |
| 样式 | 原生 CSS 设计令牌（亮色默认 + `[data-theme="dark"]` 切换） |
| 图标 | `@phosphor-icons/react` |
| 状态 | React hooks / 单页状态 |
| REST | fetch |
| SSE | fetch + `ReadableStream` 解析 |
| 文本 | 纯文本渲染（不做 HTML 注入） |
| Diff | 内置 diff 块（+/- 行渲染） |
| 长列表 | 浏览器原生滚动（暂未虚拟化） |

### 13.5 必须处理的坑

1. **`EventSource` 不支持 POST / 自定义 header** → 用 `fetch-event-source`。
2. **首屏不走 SSE** → 先 `GET /transcript`，再从 `afterSeq` 接 SSE。
3. **增量渲染合并**，避免每 token 一次 React 更新。
4. **审批卡片抢眼 + 倒计时 + 重连后恢复**（`GET /approvals`）。
5. **Agent 输出不可信**：按纯文本渲染，不使用 `dangerouslySetInnerHTML`。

### 13.6 数据归一化

```ts
type Item =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; id: string; title: string; toolKind: string;
      status: "pending" | "running" | "done" | "error";
      content?: Content[]; locations?: string[] }
  | { kind: "plan"; entries: PlanEntry[] }
  | { kind: "approval"; approvalId: string; toolId: string;
      options: PermissionOption[]; expiresAt: string; resolved?: string }
  | { kind: "turn_end"; stopReason: string; durationMs: number };
```

按 `turnId` 分组、按 `seq` 排序。

---

## 14. Agent 展示页与调用路径

### 14.1 两个维度

`GET /v1/agents` 返回 `integrated` 与 `discovered`，组合出第 5.3 节的状态。

### 14.2 详情面板

| Tab | 内容 |
|---|---|
| 概览 | 名称、版本、source、status、path、lastCheckedAt、lastError |
| 能力 | loadSession / resume / fork / authMethods / modes |
| 调用方式 | 可复制的 curl（bash / PowerShell 两种引号风格） |
| 启动命令 | `launch`（仅排障） |
| 最近错误 | 错误码 + 登录提示 |

### 14.3 调用路径

**对话面统一为两种标准协议，Agent 只是参数**：

```
POST /v1/chat/completions                OpenAI 兼容（stream true/false）
POST /agents/{id}/a2a                    A2A JSON-RPC（message/send · stream · tasks/*）
GET  /agents/{id}/.well-known/agent-card.json
POST /v1/sessions/{id}/approvals/{aid}   { "decision": "<optionId>" }
POST /v1/sessions/{id}/interrupt
DELETE /v1/sessions/{id}
```

必须区分：

| 展示项 | 用途 | 是否对外 API |
|---|---|---|
| HTTP 路由 + 请求体 | 调用本服务 | ✅ |
| `launch`（bin/args） | 本机启动 Agent | ❌ |

### 14.4 `GET /v1/agents/{id}` 返回调用描述

```json
{
  "id": "claude-acp",
  "invocation": {
    "chatCompletion":  { "method": "POST", "path": "/v1/chat/completions",
                         "body": { "agentId": "claude-acp", "sessionId": "<caller-generated-id>",
                                   "agentWorkspace": "<absolute-path>",
                                   "messages": [{ "role": "user", "content": "<text>" }],
                                   "stream": true },
                         "response": "text/event-stream (or JSON when stream=false)" },
    "a2aSend":         { "method": "POST", "path": "/agents/claude-acp/a2a",
                         "body": { "jsonrpc": "2.0", "id": "1", "method": "message/send",
                                   "params": { "message": { "kind": "message", "role": "user",
                                             "parts": [{ "kind": "text", "text": "<text>" }] } } } },
    "agentCard":       { "method": "GET",  "path": "/agents/claude-acp/.well-known/agent-card.json" },
    "listModels":      { "method": "GET",  "path": "/v1/models" },
    "listApprovals":   { "method": "GET",  "path": "/v1/sessions/{sessionId}/approvals" },
    "resolveApproval": { "method": "POST", "path": "/v1/sessions/{sessionId}/approvals/{approvalId}",
                         "body": { "decision": "<optionId>" } },
    "interrupt":       { "method": "POST", "path": "/v1/sessions/{sessionId}/interrupt" },
    "deleteSession":   { "method": "DELETE", "path": "/v1/sessions/{sessionId}" }
  },
  "snippets": { "openai": "...", "a2a": "...", "typescript": "..." }
}
```

实现约束：路由字符串来自单一 `src/http/routes.ts`，服务端注册与描述共用，避免漂移。

### 14.5 per-agent 路由

A2A 天然是 per-agent 的（`/agents/{id}/a2a` + 每 Agent 一张卡）。
OpenAI 兼容面则通过 `agentId` 字段区分——因为 `model` 必须保持"选模型"的原义，
不能挪用为 Agent 选择器。

---

## 15. 安全模型

1. 仅监听 `127.0.0.1`。
2. 可选 Bearer token（`data/config.json` 随机生成）。
3. **Host / Origin 校验** + 写操作要求 `X-Requested-With: agent-gateway`，防 DNS rebinding 与 CSRF。
4. workspace 必须是存在的绝对路径，拒绝根目录。
5. 不读取任何 CLI 凭据文件。
6. 不自动批准写操作。
7. 不自动安装 / 下载二进制（`binary` 模式需显式确认）。
8. Agent 输出按不可信内容处理（Markdown sanitize）。
9. `claude-agent-acp` 许可证为 proprietary，商用/分发前单独评估。

---

## 16. 测试策略

| 测试 | 目的 |
|---|---|
| **mock agent** | 一个假的 ACP agent，模拟正常、超时、崩溃、重复事件、权限请求 |
| 启动失败 | 命令不存在 / 未登录 / `session/new` 报错，错误分阶段 |
| 审批 | 允许、拒绝、超时、重复提交、断线重连 |
| 流式 | 断线后 `afterSeq` 补齐 |
| 进程 | 崩溃后清理、孤儿进程回收、Windows `taskkill /T` |
| 跨平台 | Windows 与 Linux 各跑一遍发现与启动路径 |

测试不依赖真实 CLI，避免登录态与网络影响。

---

## 17. 实施计划

> 原始 M0–M5 里程碑已全部完成并验证。当前状态见下表。

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| **M0** | `scripts/probe-acp.ts`：spawn → initialize → newSession → prompt | 确认权限回调、无 fs/terminal 回调、turn 边界 | ✅ |
| **M1** | agents / sessions / approvals / interrupt / delete | 端到端跑通一次带审批的修改 | ✅ |
| **M2** | 状态机、错误码、审批清理、进程退出、孤儿进程、跨平台路径 | 杀进程/断线/超时都不悬挂 | ✅ |
| **M3** | transcript、回放、resume | 断线重连完整补齐 | ✅ |
| **M4** | 多 Agent 接入，处理能力差异与 `auth_required` | 同一套 API 驱动多家 | ✅（codex 未实测） |
| **M5** | Web UI：API 控制台、会话流、审批、Agent 展示页 | 可日常使用 | ✅ |
| **P（双协议）** | 北向改为 OpenAI 兼容 + A2A，删除自定义 `/v1/messages` | 58 测试 + 浏览器 E2E | ✅ |

双协议阶段详情见 `docs/plan-openai-a2a.md`。

M0 必须最先做。检查清单：

- [ ] `initialize` 返回的 capabilities 与矩阵一致
- [ ] `cwd` 生效
- [ ] 不注册 fs/terminal 时仍能改文件
- [ ] `request_permission` 默认触发；`modes` 有哪些
- [ ] `session/cancel` 的 `stopReason`
- [ ] 同一进程连续多轮 prompt
- [ ] `session/load` 是否可用
- [ ] Windows 与 Linux 的启动路径、`.cmd` 处理、进程树回收

---

## 18. 现有开源项目与定位

### 18.1 对比

| 项目 | 版本/许可 | 发现 | 统一 API | 审批 | Web UI | 回放 |
|---|---|---|---|---|---|---|
| **hearth-acp** | 0.8.1 / MIT | ✅ `hearth probe` | HTTP/WS | ✅ | ✅ PWA | ✅ JSONL + seq |
| **acp-webui** | 0.1.0 / **无许可** | ✅ PATH + 手动 | Express + WS | ✅ | ✅ 四栏 | 部分 |
| `@prplkane/agentlink` | 0.3.0-beta / Apache-2.0 | ✅ | ✅ | 未验证 | ❌ | 未验证 |
| `@open-agent-connect/gateway` | 0.0.6 / MIT | — | ✅ | — | ❌ | 实验性 |
| `@4onstudios/iris-agent` | 0.6.1 / MIT | — | ✅ `/api/agent` | ✅ | ❌ | ✅ |
| `@alint-js/model-adapter-acp` | 0.8.0 / MIT | — | ✅ **OpenAI 兼容** | ✅ | ❌ | 部分 |
| `AHP-ACP Gateway` | — | — | ✅ WS | ✅ | ❌ | ✅ |

### 18.2 差异化空间

现有项目普遍没有：

1. 每个 Agent 的 **API 调用路径展示**；
2. **跨会话并行 + 同会话严格串行**的并发模型（409 `TURN_IN_PROGRESS`，不排队）；
3. 面向自有产品嵌入的**稳定标准协议契约**（OpenAI 兼容 + A2A 双面）。

### 18.3 定位

项目价值应明确落在以下之一，否则建议直接采用 hearth：

- **A. 产品内嵌**：作为 contact-Agent 的内部 Agent 运行时。
- **B. 差异化 UI**：Agent 能力目录 + 调用路径自描述。
- **C. 学习/验证**：按 M0–M5 实现，不追求与现有项目竞争。

---

## 19. 借鉴 hearth 的工程实践

### 19.1 P0（直接影响正确性）

| 模式 | 做法 |
|---|---|
| **两级探测** | 浅探测查二进制；深探测跑 `initialize` + `session/new`，权限自动取消 |
| **启动时重新解析** | 启动那一刻重新检查命令、profile、healthUrl，不满足就带原因失败 |
| **SDK 单点隔离** | 只有 `core/acp-host.ts` import SDK，包一层稳定接口 |
| **孤儿进程登记** | `agents.pids.json` + 启动清理 |
| **恢复换新进程** | 不在原进程上 resume，避免重复订阅 |
| **重复事件防御** | 展示层按 `(turnId, seq, hash)` 去重 |
| **失败不留半启动进程** | SIGTERM → SIGKILL，错误附本次 stderr |
| **流式期间懒写 meta** | 只追加 transcript |
| **Host/Origin/CSRF** | 防 DNS rebinding 与 CSRF |

### 19.2 P1

`status: tested/listed`、profiles/variants、env 白名单、healthUrl 仅本机、启动前检查工作区、
会话导入（`session/list` → `load`/`resume`）、设置快照、`doctor`、Windows PATH 扩展、mock agent。

### 19.3 不抄

多身份、密码解锁、Cloudflare Tunnel、推送、语音、macOS TCC 稳定启动器、提示队列、容器隔离、文件浏览器。

---

## 20. 风险清单

| 风险 | 影响 | 对策 |
|---|---|---|
| adapter 版本漂移 | 启动参数/行为变化 | 锁版本 + 契约探针 |
| adapter 是否需要底层 CLI | 启动失败 | M0 实测，填 `requires` |
| 登录态未知 | 首次会话失败 | `AGENT_AUTH_REQUIRED` + CLI 登录提示 |
| 审批不触发 | 无法人工确认 | M0 验证；必要时 `set_mode` |
| 客户端断线 | 事件丢失 | seq + transcript + `afterSeq` 回放 |
| 孤儿进程 | 会话锁被占 | pids 登记 + 启动清理 |
| Windows `.cmd` | spawn 失败 | cross-spawn / PATHEXT |
| Windows 进程树残留 | 资源泄漏 | `taskkill /T /F` |
| WSL 路径混用 | 找不到 Agent | 明确提示，只认 Linux 原生安装 |
| SSE 背压 | 内存膨胀 | 有界缓冲 + delta 合并 |
| `session/load` 不支持 | 无法恢复 | `resume` 返回 501 |
| claude-acp 许可证 | 商用限制 | 分发前评估 |

---

## 附录 A：目录结构

```
contact-Agent/
├─ package.json                    # 脚本、依赖、workspaces
├─ package-lock.json
├─ tsconfig.json
├─ .gitignore                      # data/、dist/、node_modules/
├─ README.md
├─ task_plan.md                    # 规划文件（planning-with-files）
├─ findings.md
├─ progress.md
│
├─ docs/
│  ├─ design.md
│  ├─ implementation-plan.md
│  └─ plan-openai-a2a.md           # 双协议北向实施计划
│
├─ catalog/
│  ├─ registry.snapshot.json       # 官方 registry 快照
│  └─ overrides.json               # 本地覆盖（优先级最高）
│
├─ src/
│  ├─ index.ts                     # 启动入口：config → server → 信号处理
│  ├─ config.ts                    # 环境变量、默认值、校验
│  ├─ logger.ts                    # pino
│  │
│  ├─ platform/                    # M0-2：平台差异唯一出口
│  │  ├─ paths.ts                  # searchPath / findExecutable / PATHEXT / X_OK
│  │  └─ dirs.ts                   # Windows / XDG / macOS 数据目录
│  │
│  ├─ agents/
│  │  ├─ types.ts                  # AgentEntry / LaunchSpec / Capabilities
│  │  ├─ catalog.ts                # M1-2：快照 + 覆盖合并、校验
│  │  ├─ discovery.ts              # M1-3：integrated / discovered / state
│  │  ├─ probe.ts                  # M2-7：浅探测与深探测
│  │  ├─ profile.ts                # envFile / healthUrl / 变体
│  │  ├─ launcher.ts               # M1-4：cross-spawn、stderr、killTree
│  │  └─ pids.ts                   # M2-4：孤儿进程登记与清理
│  │
│  ├─ core/
│  │  ├─ types.ts                  # SessionState / TurnState / GatewayEvent / ContextMode
│  │  ├─ acp-host.ts               # 唯一 import ACP SDK 的地方
│  │  ├─ session-manager.ts        # 多会话 Map、get-or-create、生命周期
│  │  ├─ event-bus.ts              # seq、有界缓冲、订阅
│  │  ├─ normalize.ts              # ACP update → GatewayEvent
│  │  ├─ approval-broker.ts        # pending、超时、cancelAll
│  │  ├─ state.ts                  # 状态转换表
│  │  └─ errors.ts                 # 错误码与统一错误体
│  │
│  ├─ compat/                      # 北向协议适配层（协议无关内核 + OpenAI 面）
│  │  ├─ turn.ts                   # openTurn：解析会话 → 订阅 bus → beginPrompt
│  │  ├─ models.ts                 # /v1/models 数据源（观测 + 落盘）
│  │  └─ openai/
│  │     ├─ routes.ts              # POST /v1/chat/completions、GET /v1/models
│  │     ├─ schema.ts              # 标准/扩展/忽略 三分组 zod schema
│  │     ├─ history.ts             # 指纹、摘要注入、buildPrompt
│  │     └─ mapper.ts              # chunk / completion / usage / error 信封
│  │
│  ├─ a2a/                         # A2A 面
│  │  ├─ types.ts                  # Task / Message / Part / 状态机 / JSON-RPC 错误码
│  │  ├─ routes.ts                 # JSON-RPC 端点 + SSE + A2A-Extensions 协商
│  │  ├─ executor.ts               # TaskRuntime：后台消费 turn、广播事件
│  │  ├─ task-store.ts             # tasks 持久化（重启后 tasks/get 可用）
│  │  ├─ agent-card.ts             # 单卡 + 聚合卡
│  │  ├─ extensions.ts             # 审批扩展声明（urn:agent-gateway:ext:approval:v1）
│  │  └─ mapper.ts                 # 状态事件、审批 DataPart、artifact
│  │
│  ├─ store/
│  │  ├─ sessions.ts               # meta.json、索引
│  │  └─ transcript.ts             # JSONL 追加、afterSeq 读取
│  │
│  ├─ http/
│  │  ├─ server.ts                 # Fastify 实例、静态托管、路由注册
│  │  ├─ routes.ts                 # 单一路由常量（服务端与 invocation 共用）
│  │  ├─ security.ts               # Host/Origin/CSRF/token
│  │  ├─ sse.ts                    # SSE 帧、心跳、断线清理
│  │  ├─ routes.agents.ts          # GET /agents、/agents/:id
│  │  ├─ routes.sessions.ts        # sessions 列表、interrupt、delete
│  │  ├─ routes.messages.ts        # 控制面事件流（events / transcript）
│  │  ├─ routes.approvals.ts       # 查询与解除审批
│  │  └─ routes.system.ts          # /health、/doctor
│  │
│  └─ util/
│     ├─ id.ts                     # session/turn/approval id
│     ├─ time.ts                   # ISO 8601
│     └─ ring-buffer.ts            # stderr 尾部保留
│
├─ web/                            # 独立 workspace（React 19 + esbuild）
│  ├─ package.json
│  ├─ index.html
│  └─ src/
│     ├─ main.tsx
│     ├─ App.tsx                   # 分组侧边导航 + 主题切换
│     ├─ theme.ts                  # loadTheme / applyTheme / toggleTheme
│     ├─ types.ts
│     ├─ api/
│     │  ├─ client.ts              # 控制面 REST
│     │  └─ sse.ts                 # OpenAI 流式调用 + 控制面事件订阅
│     ├─ pages/
│     │  ├─ ApiConsolePage.tsx     # 默认页：双协议切换构建器 + 实际执行
│     │  ├─ AgentsPage.tsx
│     │  └─ SessionsPage.tsx
│     ├─ components/
│     │  ├─ Timeline.tsx
│     │  ├─ ToolCallCard.tsx
│     │  ├─ DiffView.tsx
│     │  ├─ ApprovalDrawer.tsx
│     │  ├─ AgentStatusBadge.tsx
│     │  ├─ InvocationSnippet.tsx
│     │  ├─ Splitter.tsx
│     │  └─ Toast.tsx
│     ├─ lib/
│     │  └─ timeline.ts            # 事件 → UI Item
│     └─ styles.css                # 双主题语义 token
│
├─ scripts/
│  ├─ probe-acp.ts                 # M0-3：协议探针
│  ├─ build-catalog.ts             # registry → snapshot
│  └─ download-adapter.ts          # 可选：binary 模式
│
├─ test/
│  ├─ paths.test.ts                # T-PATH-*
│  ├─ catalog.test.ts              # T-CAT-*
│  ├─ discovery.test.ts            # T-DISC-*
│  ├─ launch.test.ts               # T-LAUNCH-*
│  ├─ state.test.ts                # T-STATE-*
│  ├─ approval.test.ts             # T-APP-*
│  ├─ sse.test.ts                  # T-SSE-*
│  ├─ api.test.ts                  # T-API-*/T-ERR-*
│  ├─ security.test.ts             # T-SEC-*
│  ├─ mock-agent.mjs               # 假 ACP agent
│  └─ e2e.test.ts                  # 完整链路、崩溃、回放
│
├─ data/                           # 运行时（gitignore）
│  ├─ config.json
│  ├─ agents.pids.json
│  ├─ agents.cache.json
│  ├─ agents/<id>/                 # binary 模式
│  ├─ sessions.json
│  ├─ sessions/<id>/meta.json
│  ├─ sessions/<id>/transcript.jsonl
│  ├─ logs/<id>.stderr.log
│  └─ spike/                       # M0 探针输出
│
└─ dist/                           # 构建产物（gitignore）
```

### 依赖方向

```
http  ──▶  core  ──▶  agents  ──▶  platform
  │          │
  └──────────┴──▶  store
```

- `http` 只做协议转换，不直接 spawn、不碰 PATH。
- `core` 不 import HTTP 框架。
- `agents` 不 import ACP SDK。
- `platform` 不依赖任何业务模块。
- **`core/acp-host.ts` 是唯一 import ACP SDK 的文件。**

### 目录归属

| 目录 / 文件 | 归属 | 说明 |
|---|---|---|
| `web/` | **前端** | 独立 npm workspace（Vite + React），构建产物 `web/dist` |
| `src/` | 后端服务 | Fastify、ACP 宿主、会话、审批、存储 |
| `scripts/` | 后端工具 | 探针、catalog 生成、二进制下载 |
| `test/` | 后端测试 | 单元 / 集成 / e2e；UI 目前为手工验收 |
| `catalog/` | 后端数据 | Agent 注册表 |
| `data/` | 后端运行时数据 | 会话、transcript、日志（gitignore） |
| `docs/` 与根目录 `*.md` | 文档与规划 | design、implementation-plan、task_plan 等 |
| 根目录配置 | 前后端共用 | `package.json` workspaces、tsconfig、gitignore |
| `dist/` | 后端构建产物 | 服务端编译结果；同时托管 `web/dist` |

> **规则：`web/` 是唯一的前端目录；其余全部属于后端服务、后端数据、测试或文档。**

### 运行拓扑

生产模式只有一个进程、一个端口：

```
Fastify (:8787)
  ├─ /v1/*   → 后端 API
  └─ /*      → web/dist 静态文件（同源，无 CORS）
```

开发模式两个进程：Vite `:5173` 将 `/v1` 代理到 `:8787`，仅用于本地开发，不参与部署。

```json
{
  "workspaces": ["web"],
  "scripts": {
    "dev": "tsx watch src/index.ts",
    "dev:web": "node scripts/build-web.mjs --watch",
    "start": "tsx src/index.ts",
    "build": "tsc -p tsconfig.build.json",
    "build:web": "node scripts/build-web.mjs",
    "typecheck": "tsc --noEmit",
    "typecheck:web": "tsc -p web/tsconfig.json",
    "test": "tsx --test test/*.test.ts",
    "test:e2e": "tsx --test test/e2e.test.ts",
    "test:protocols": "tsx --test test/protocols.test.ts",
    "probe": "tsx scripts/probe-acp.ts"
  }
}
```

## 附录 B：配置项

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_GATEWAY_PORT` | `8787` | 监听端口（仅 127.0.0.1） |
| `AGENT_GATEWAY_TOKEN` | 空 | 可选 Bearer token |
| `AGENT_GATEWAY_DATA_DIR` | 平台默认 | 数据目录 |
| `AGENT_GATEWAY_WORKSPACE_ROOTS` | 空 | 允许的 workspace 根目录（`path.delimiter` 分隔） |
| `AGENT_GATEWAY_APPROVAL_TIMEOUT_MS` | `600000` | 审批超时 |
| `AGENT_GATEWAY_START_TIMEOUT_MS` | `20000` | Agent 启动超时 |
| `AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS` | `4` | 并发会话上限（超出 429） |
| `AGENT_GATEWAY_EVICT_IDLE` | `true` | 满载时淘汰 LRU 空闲会话 |
| `AGENT_GATEWAY_MULTIPLEX` | `auto` | `auto` 按 catalog 复用；`on` 全部；`off` 一会话一进程 |
| `AGENT_GATEWAY_POOL_BY_WORKSPACE` | `false` | 复用时按 Agent+工作区分池 |
| `AGENT_GATEWAY_AGENT_IDLE_MS` | `600000` | 共享进程空闲回收；0 = 永不 |
| `AGENT_GATEWAY_MAX_AGENT_PROCESSES` | `8` | 共享 Agent 进程上限 |
| `AGENT_GATEWAY_ALLOW_PROBE` | `false` | 允许 `?deep=true` 主动探测 |
| `AGENT_GATEWAY_MAX_BUFFER_EVENTS` | `10000` | 每会话事件缓冲上限 |
| `AGENT_GATEWAY_MAX_BUFFER_BYTES` | `8MB` | 每会话缓冲字节上限 |
| `AGENT_GATEWAY_LOG_LEVEL` | `info` | pino 日志级别 |
| `AGENT_GATEWAY_CATALOG` | 内置 | 自定义 catalog 快照路径 |
| `AGENT_GATEWAY_WEB_ROOT` | `web/dist` | 前端静态目录 |

平台默认数据目录：

- Windows：`%APPDATA%\contact-agent\data`
- Linux：`$XDG_DATA_HOME/contact-agent` 或 `~/.local/share/contact-agent`
- macOS：`~/Library/Application Support/contact-agent`
