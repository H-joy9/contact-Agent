# 实施计划：双协议北向（OpenAI 兼容 + A2A）

> 版本：v1 · 2026-11-17
> 状态：**P0–P4 已全部实施并验证**（58 测试 + 浏览器 E2E 通过，`POST /v1/messages` 已删除）；
> P5 的真实 Agent 验收（Qoder / Claude 走新协议）待手动执行，协议层已用 mock 全量验证。
> 目标仓库：`E:\dev\contact-Agent`
> 前置文档：`docs/design.md`、`docs/implementation-plan.md`

---

## 1. 背景与目标

### 1.1 现状

网关当前只暴露一套**自定义**对话接口：

```
POST /v1/messages                     统一入口（get-or-create），SSE 自定义事件
GET  /v1/sessions/:id/events          旁听 / 重连
GET  /v1/sessions/:id/transcript      回放
GET/POST /v1/sessions/:id/config      会话配置
GET/POST /v1/sessions/:id/approvals   审批
POST /v1/sessions/:id/interrupt       中断
DELETE /v1/sessions/:id              销毁
```

事件类型：`session_path` / `turn_started` / `message_delta` / `thought_delta` /
`tool_call` / `tool_call_update` / `plan` / `permission_request` /
`permission_resolved` / `config_changed` / `session_resumed` / `usage` /
`turn_finished` / `error` / `session_closed`。

### 1.2 目标

把**对话面**替换为两种标准协议，删除自定义对话格式：

| 协议 | 用途 | 端点 |
|---|---|---|
| **OpenAI 兼容** | 任何 OpenAI SDK / LangChain / LiteLLM / OpenRouter 客户端可直接调用 | `POST /v1/chat/completions`、`GET /v1/models` |
| **A2A** | 其它 Agent 可发现并委托任务 | `GET /agents/{id}/.well-known/agent-card.json`、`POST /agents/{id}/a2a` |

**控制面端点保持不变**（会话列表、transcript、config、approvals、interrupt、delete）。
理由：这些是网关自身的运维/审计能力，两种标准协议都没有对应物，也不该硬塞。

### 1.3 不做（Scope Guard）

- ❌ MCP 层（不暴露工具、不接受客户端 tool 注入）
- ❌ A2A push notification（`capabilities.pushNotifications: false`）
- ❌ OpenAI `/v1/responses`（Open Responses 规范仍在演进，暂不押注）
- ❌ 多用户 / 远程访问 / 鉴权体系（沿用现有 127.0.0.1 + 可选 token）
- ❌ 重写 ACP 内核

---

## 2. 设计原则（贯穿全项目）

| # | 原则 | 说明 |
|---|---|---|
| **P1** | 标准字段保持原义 | `model` 就是模型，`temperature` 就是温度。绝不挪用 |
| **P2** | 扩展只走自定义字段 / header | `agentId`、`sessionId`、`agentWorkspace`、`agentApproval`、`agentConfig` |
| **P3** | 必须接受标准字段，哪怕是 no-op | 收到 `temperature` 不能 400，静默忽略 |
| **P4** | 语义相关的标准字段不能静默忽略 | `model` 不支持就报错，不能假装用了 |
| **P5** | 内核不动，只加翻译层 | `resolveForSend` / `beginPrompt` / `event-bus` 保持协议无关 |

> **P3 与 P4 的边界**：这个字段被忽略后，调用方会不会得到错误的结果？
> 会 → 报错（P4）；不会 → 忽略（P3）。

---

## 3. 接口契约

### 3.1 OpenAI 兼容：`POST /v1/chat/completions`

#### 请求

```jsonc
{
  // ── 标准字段（原义） ──────────────────────────
  "model": "qwen3-coder",        // → ACP configOptions(category=model)
  "messages": [{"role":"user","content":"..."}],
  "stream": true,                // true | false（false 为多数客户端默认）
  "temperature": 0.2,            // 接受但忽略
  "top_p": 1, "stop": null,      // 接受但忽略
  "reasoning_effort": "high",    // → configOptions(reasoning_effort)

  // ── 自定义字段（扩展） ────────────────────────
  "agentId": "qoder",            // 选 harness；缺省用默认 agent
  "sessionId": "my-session-01",  // 会话键；缺省则新建
  "agentWorkspace": "E:/dev/x",  // 仅创建会话时有效
  "agentApproval": "ask",        // ask | allow_once | deny
  "agentConfig": {"mode":"code"} // 其余 ACP configOptions 透传
}
```

**Header 回落**（供严格 schema 的客户端使用）：

```
X-Agent-Id / X-Agent-Session-Id / X-Agent-Workspace
```

body 优先，header 兜底。两者同时存在时以 body 为准。

#### 字段处理规则

| 字段 | 类别 | 处理 |
|---|---|---|
| `messages` | 必须 | 解析 + 历史调和 |
| `stream` | 必须 | true → SSE chunk；false → 缓冲后返回完整对象 |
| `model` | 语义相关 | 未传用默认；存在→`set_config_option`；不存在→**404 `model_not_found`**；Agent 不支持切换→**400 `invalid_request_error`** |
| `reasoning_effort` | 语义相关 | 支持则透传，不支持→忽略并 `X-Agent-Warning` |
| `n > 1` | 语义相关 | **400**（ACP 一次 turn 只产出一个结果） |
| `tools` / `tool_choice` | 语义相关 | **接受但忽略** + `X-Agent-Warning: tools-not-supported` |
| `response_format` | 无害 | 忽略 + warning |
| `temperature` `top_p` `frequency_penalty` `presence_penalty` `stop` `seed` `logprobs` `user` `metadata` | 无害 | **静默忽略** |
| `agentId` 与已存在会话不匹配 | — | **409 `conflict`**（复用 `PARAM_MISMATCH`） |

#### 响应（`stream: true`）

```
HTTP/1.1 200 OK
Content-Type: text/event-stream
X-Agent-Session-Id: my-session-01
X-Agent-Session-Path: created        // created | attached | resumed | degraded
X-Agent-Warning: tools-not-supported // 可选，可多条

data: {"id":"chatcmpl-01J...","object":"chat.completion.chunk","created":1731...,"model":"qwen3-coder",
       "choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"id":"chatcmpl-01J...","object":"chat.completion.chunk",...,
       "choices":[{"index":0,"delta":{"reasoning_content":"让我先看看目录…"},"finish_reason":null}]}

data: {"id":"chatcmpl-01J...","object":"chat.completion.chunk",...,
       "choices":[{"index":0,"delta":{"content":"这个仓库"},"finish_reason":null}]}

data: {"id":"chatcmpl-01J...","object":"chat.completion.chunk",...,
       "choices":[{"index":0,"delta":{},"finish_reason":"stop"}],
       "usage":{"prompt_tokens":1234,"completion_tokens":56,"total_tokens":1290}}

data: [DONE]
```

#### 响应（`stream: false`）

```json
{
  "id": "chatcmpl-01J...",
  "object": "chat.completion",
  "created": 1731...,
  "model": "qwen3-coder",
  "choices": [{
    "index": 0,
    "message": {"role": "assistant", "content": "这个仓库..."},
    "finish_reason": "stop"
  }],
  "usage": {"prompt_tokens": 1234, "completion_tokens": 56, "total_tokens": 1290}
}
```

#### 错误信封

```json
{"error":{"message":"model `gpt-4o` not found","type":"invalid_request_error","param":"model","code":"model_not_found"}}
```

| HTTP | type | code |
|---|---|---|
| 400 | `invalid_request_error` | `invalid_request` / `model_switch_unsupported` / `n_not_supported` |
| 404 | `invalid_request_error` | `model_not_found` |
| 409 | `conflict_error` | `param_mismatch` / `turn_in_progress` |
| 429 | `rate_limit_error` | `concurrency_limit` |
| 500 | `server_error` | `agent_error` |

#### `GET /v1/models`

```json
{"object":"list","data":[
  {"id":"qwen3-coder","object":"model","created":1731...,"owned_by":"qoder"},
  {"id":"mock-fast","object":"model","created":1731...,"owned_by":"mock"}
]}
```

`owned_by` = `agentId`。无 `configOptions` 的 Agent 不产出条目。

---

### 3.2 A2A

#### Agent Card（每 Agent 一张）

`GET /agents/{agentId}/.well-known/agent-card.json`

```json
{
  "protocolVersion": "1.0",
  "name": "Qoder CLI",
  "description": "本地 Qoder 编码 Agent，通过 ACP 驱动",
  "url": "http://127.0.0.1:8787/agents/qoder/a2a",
  "version": "1.0.0",
  "capabilities": {"streaming": true, "pushNotifications": false},
  "defaultInputModes": ["text/plain"],
  "defaultOutputModes": ["text/plain"],
  "skills": [{
    "id": "code",
    "name": "Coding Agent",
    "description": "在指定工作区内读写代码、执行命令",
    "tags": ["coding", "workspace"],
    "inputModes": ["text/plain"],
    "outputModes": ["text/plain"]
  }]
}
```

聚合卡：`GET /.well-known/agent-card.json` —— `skills[].id` 形如 `qoder/code`，
`url` 指向对应子路径；`capabilities.streaming: true`。

#### JSON-RPC：`POST /agents/{agentId}/a2a`

| 方法 | 映射到内核 |
|---|---|
| `message/send` | `resolveForSend` → `beginPrompt`，等待 `turn_finished`，返回 Task |
| `message/stream` | 同上，边跑边推 SSE |
| `tasks/get` | `manager.getMeta` + `store.transcript` |
| `tasks/cancel` | `manager.interrupt` |
| `tasks/resubscribe` | 等价现有 `GET /events` |

#### Task 状态映射

| 内部 | A2A |
|---|---|
| 解析完成、开始 prompt | `TASK_STATE_WORKING` |
| `permission_request` | **`TASK_STATE_INPUT_REQUIRED`** + `status.message` 带 `DataPart` |
| 审批解除 | 回到 `TASK_STATE_WORKING` |
| `turn_finished` | `TASK_STATE_COMPLETED` |
| `error` | `TASK_STATE_FAILED` |
| `interrupt` 成功 | `TASK_STATE_CANCELED` |

#### Artifact

- 主产物：`artifact-<taskId>-text`，`parts: [{kind:"text", text: <完整回复>}]`，`lastChunk: true`
- 流式期间：`ArtifactUpdateEvent` 逐块 `append: true`
- 工具轨迹：**不产出 artifact**，仅作为 `status.message` 的文本（"正在读取 src/app.ts"）
- 可选：`artifact-<taskId>-files`（若 ACP 给出 diff，则列出变更文件路径）

#### 审批约定（自定义扩展，但在 A2A 合法范围内）

```json
{
  "kind": "status-update",
  "taskId": "...", "contextId": "...",
  "status": {
    "state": "TASK_STATE_INPUT_REQUIRED",
    "message": {
      "role": "agent",
      "parts": [{
        "kind": "data",
        "data": {
          "type": "approval_request",
          "approvalId": "ap_01",
          "tool": "write_file",
          "path": "src/app.ts",
          "options": [{"optionId":"allow_once","name":"允许一次"},{"optionId":"cancelled","name":"拒绝"}]
        }
      }]
    }
  },
  "final": false
}
```

调用方用同一 `taskId` 再发一条 `message/send`：

```json
{"role":"user","parts":[{"kind":"data","data":{"type":"approval_response","approvalId":"ap_01","optionId":"allow_once"}}]}
```

→ 网关调用 `resolveApproval` → 任务继续。

> **为什么不用独立 RPC 方法**：A2A 的方法集是封闭的，新增方法会破坏标准客户端。
> `DataPart` 是规范内的扩展点，标准客户端至少不会崩，最坏是显示一段 JSON。

---

### 3.3 事件映射总表

| 内部事件 | OpenAI（`stream:true`） | A2A |
|---|---|---|
| `session_path` | 响应头 `X-Agent-Session-Path` | Task `metadata.sessionPath` |
| `turn_started` | 首 chunk `delta:{role:"assistant"}` | `WORKING` |
| `message_delta` | `delta.content` | Artifact append |
| `thought_delta` | `delta.reasoning_content` | `status.message` |
| `tool_call` / `tool_call_update` | **丢弃**（可选 `X-Agent-Warning`） | `status.message` 文本 |
| `plan` | 丢弃 | `status.message` 文本 |
| `permission_request` | 见 §3.4 | `INPUT_REQUIRED` |
| `permission_resolved` | — | 回 `WORKING` |
| `config_changed` | — | — |
| `session_resumed` | 响应头 `X-Agent-Session-Path: resumed` | Task metadata |
| `usage` | `usage{...}` | Task metadata |
| `turn_finished` | `finish_reason:"stop"` + `[DONE]` | `COMPLETED` |
| `error` | error 信封 / 流内 error 对象 | `FAILED` |
| `session_closed` | — | — |

> ⚠️ **绝不把 `tool_call` 映射成 OpenAI 的 `tool_calls`**。
> OpenAI 语义是"调用方去执行这个工具"，而 ACP 里工具由 Agent 自己执行。
> 映射过去会让客户端重复执行（包括删除操作）。

---

### 3.4 历史上下文调和

OpenAI 客户端**每次重传完整 messages**；ACP 会话**有状态**。必须定义调和规则。

```
fingerprint = sha256(messages[0..n-2] 规范化 JSON)
```

| 情况 | 行为 | `X-Agent-Session-Path` |
|---|---|---|
| 无 `sessionId` | 新建会话，messages 合成首轮 prompt | `created` |
| 有 `sessionId`，会话活着，fingerprint 匹配 | 只发最后一条 user message | `attached` |
| 有 `sessionId`，会话活着，fingerprint 不匹配 | **新建会话**（history 不混） | `created` |
| 有 `sessionId`，会话已死，Agent 支持 `loadSession` | respawn + `session/load` | `resumed` |
| 有 `sessionId`，会话已死，不支持 `loadSession` | 新建 + 摘要注入首轮 | `degraded` |

**`SessionMeta` 新增字段**：

```ts
prefixHash?: string;   // 上一次 client history 的指纹
contextMode?: "full" | "replayed" | "degraded";
```

⚠️ **已知边界**：Agent 内部会自动压缩上下文，压缩后客户端历史与 Agent 实际持有不再一致，
指纹会持续失配。此时**宁可新建会话**，也不要带着错乱上下文继续。

---

## 4. 代码改造

### 4.1 新增

| 文件 | 行数 | 职责 |
|---|---|---|
| `src/compat/turn.ts` | ~120 | 从 `routes.messages.ts` 抽出通用 turn runner：解析会话 → 订阅 bus → beginPrompt → 结束时释放 |
| `src/compat/openai/routes.ts` | ~180 | `/v1/chat/completions`、`/v1/models` |
| `src/compat/openai/schema.ts` | ~120 | 请求 zod schema（区分标准/扩展/忽略三组） |
| `src/compat/openai/mapper.ts` | ~250 | `GatewayEvent` → chunk / completion / error |
| `src/compat/openai/history.ts` | ~120 | fingerprint、messages 合成、摘要注入 |
| `src/a2a/agent-card.ts` | ~150 | 单卡 + 聚合卡生成 |
| `src/a2a/executor.ts` | ~300 | `AgentExecutor.execute/cancel` |
| `src/a2a/mapper.ts` | ~280 | `GatewayEvent` → Task/Status/Artifact |
| `src/a2a/task-store.ts` | ~150 | Task ↔ session 映射，复用 `store/transcript` 落盘 |
| `src/a2a/server.ts` | ~150 | JSON-RPC 路由 + SDK 接线 |
| `src/a2a/approval.ts` | ~120 | approval ↔ `input-required` 编解码 |
| `src/compat/idempotency.ts` | ~90 | `Idempotency-Key` / message hash 去重 |

**合计约 1830 行。**

### 4.2 修改

| 文件 | 改动 |
|---|---|
| `src/core/types.ts` | `SessionMeta` 加 `prefixHash`、`contextMode` |
| `src/core/session-manager.ts` | `resolveForSend` 返回 `contextMode`；新增 `applyConfig`（供 OpenAI `model` 用） |
| `src/http/routes.ts` | 新增路由常量，标 `messages` deprecated |
| `src/app.ts` | 注册新路由 |
| `src/http/security.ts` | A2A 客户端非浏览器：放开 `X-Requested-With`，保留 Host/Origin/token |
| `src/http/routes.messages.ts` | 抽取 turn runner 后变薄；标 `@deprecated` |
| `web/src/api/*` | 改调 `/v1/chat/completions` |
| `package.json` | 加 `@a2a-js/sdk`；Express 仅作为对等依赖 |

### 4.3 后续删除（P5）

- `POST /v1/messages`、`src/http/routes.messages.ts` 的 POST 分支
- `web` 里对自定义事件流的消费

---

## 5. 阶段与任务

### P0 — 内核抽取

| 任务 | 验收 |
|---|---|
| P0-1 抽 `compat/turn.ts` | `POST /v1/messages` 行为零变化，36 个测试全过 |
| P0-2 `SessionMeta` 加字段 | 类型检查通过 |
| P0-3 spike：`@a2a-js/sdk` + Fastify 接线 | 能用 Fastify 挂载 `DefaultRequestHandler`，或确定需自写 transport |

**Gate G0**：现网行为零回归。

### P1 — A2A

| 任务 | 验收 |
|---|---|
| P1-1 `task-store.ts` | 重启后 `tasks/get` 仍可取到历史 |
| P1-2 `agent-card.ts` | 卡片通过 A2A inspector 校验 |
| P1-3 `executor.ts` | `message/send` 同步返回 Task |
| P1-4 `mapper.ts` | `message/stream` 事件形状正确 |
| P1-5 `approval.ts` | 审批走 `input-required` → 续跑 |
| P1-6 `tasks/cancel` | 中断后状态 `CANCELED` |
| P1-7 `tasks/resubscribe` | 断线可续订阅 |
| P1-8 鉴权 | token 开启时 A2A 客户端 401 |

**Gate G1**：官方 A2A 客户端（或 `a2a-adapter` 的 inspector）能完成一次带审批的完整任务。

### P2 — OpenAI 兼容

| 任务 | 验收 |
|---|---|
| P2-1 schema 三分组 | `temperature` 不报错，`n=2` 报错 |
| P2-2 `stream:true` | OpenAI Python SDK 能正常解析 |
| P2-3 `stream:false` | 返回完整 `chat.completion` |
| P2-4 `history.ts` | 五种调和分支全部命中 |
| P2-5 `model` 语义 | 404 / 400 / 成功三态正确 |
| P2-6 `GET /v1/models` | 形状与 `owned_by` 正确 |
| P2-7 幂等 | 相同 `Idempotency-Key` 重放不重复 prompt |
| P2-8 审批策略 | `agentApproval` 三态生效；默认 `ask` |

**Gate G2**：`openai` 官方 Python 包 + `curl` 两条路径都能跑通多轮对话。

### P3 — UI 与 E2E 迁移

| 任务 | 验收 |
|---|---|
| P3-1 `web/src/api/client.ts` 改调新端点 | 连通性测试页可用 |
| P3-2 API 控制台改展示双协议 | 构建器可切换 OpenAI / A2A 两套片段 |
| P3-3 `scripts/e2e-ui.py` 更新 | 浏览器 E2E 通过 |

### P4 — 收敛与文档

| 任务 | 验收 |
|---|---|
| P4-1 删除 `POST /v1/messages` | 路由表无残留 |
| P4-2 更新 `README.md` / `docs/design.md` | 双协议章节完整 |
| P4-3 更新 `/v1/agents/:id` 的 invocation 片段 | 只给 OpenAI / A2A 两种 |

### P5 — 真实 Agent 验收

| 任务 | 验收 |
|---|---|
| P5-1 Qoder 走 OpenAI 兼容 | 模型切换 + 流式正常 |
| P5-2 Claude 走 A2A | 一次带审批的完整任务 |
| P5-3 并发 + 重启恢复 | 429 正确，`resumed` 生效 |

---

## 6. 测试矩阵

### OpenAI（T-OAI）

| ID | 用例 |
|---|---|
| 001 | `stream:true` 基础对话 |
| 002 | `stream:false` 返回完整对象 |
| 003 | 同 `sessionId` 二次调用 → `attached` |
| 004 | 历史指纹不匹配 → 新建会话 |
| 005 | 未知 `model` → 404 `model_not_found` |
| 006 | Agent 不支持切模型 → 400 |
| 007 | `temperature`/`top_p`/`stop` 不报错 |
| 008 | `tools` 被忽略且回 `X-Agent-Warning` |
| 009 | `n=2` → 400 |
| 010 | 审批走带外端点，流正确恢复 |
| 011 | `Idempotency-Key` 重放不重复执行 |
| 012 | 并发超限 → 429 |
| 013 | `GET /v1/models` 形状 |
| 014 | `agentId` 与已有会话冲突 → 409 |

### A2A（T-A2A）

| ID | 用例 |
|---|---|
| 001 | Agent Card 通过 schema 校验 |
| 002 | `message/send` 同步返回 Task |
| 003 | `message/stream` 事件序列正确 |
| 004 | `tasks/get` 取到历史 |
| 005 | `tasks/cancel` → `CANCELED` |
| 006 | 审批 → `INPUT_REQUIRED` → 续跑 → `COMPLETED` |
| 007 | 未知 taskId → JSON-RPC `-32001` |
| 008 | 同 `contextId` 多 task 归属正确 |
| 009 | 重启后 `tasks/get` 仍可用 |
| 010 | 参数非法 → `-32602` |
| 011 | 开启 token 时未授权 → 401 |
| 012 | 聚合卡列出全部 agent |

### 回归（T-REG）

| ID | 用例 |
|---|---|
| 001 | 原 36 个测试全过 |
| 002 | `typecheck` / `typecheck:web` / `build` / `build:web` |
| 003 | 浏览器 E2E |
| 004 | 控制面端点行为不变 |

---

## 7. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| `stream:false` 需要缓冲整个 turn | 长任务内存占用 | 设上限（如 200k 字符），超限回 400 |
| OpenAI 客户端自动重试 | 重复写文件 | `Idempotency-Key` + `(sessionId, hash)` 去重 |
| A2A SDK 与 Fastify 不匹配 | P0-3 阻塞 | spike 先行；必要时自写 JSON-RPC transport（约 200 行） |
| Agent 压缩导致指纹失配 | 频繁新建会话 | 失配即新建，绝不硬接；响应头标注 `degraded` |
| `model` 语义与 configOptions 不一致 | 切换不生效 | 切换后回读 `currentValue` 校验 |
| 双协议重复实现映射 | 维护成本 | 共用 `compat/turn.ts`，mapper 各自独立 |

---

## 8. 决策门

| ID | 时机 | 问题 | 默认 |
|---|---|---|---|
| D1 | P0 | A2A SDK 能否直挂 Fastify？ | 不能则自写 transport |
| D2 | P1 | 工具轨迹是否要作为 artifact？ | 否，只做 `status.message` |
| D3 | P2 | `agentWorkspace` 是每请求还是仅创建？ | 仅创建；后续请求忽略并校验一致 |
| D4 | P2 | 是否支持 `/v1/responses`？ | 否 |
| D5 | P4 | 旧 `/v1/messages` 保留多久？ | 保留一个版本，标 deprecated 后删除 |

---

## 9. 附录：为什么 A2A 先于 OpenAI

OpenAI 兼容是**有损投影**——它会主动丢掉审批、工具轨迹、会话三态。
如果先做它，很容易把这些能力当成"不需要"，从而把损失固化进抽象。

先做 A2A 建立**完整保真**的映射，再做 OpenAI 兼容时，每一处丢弃都是**有意识的减法**，
并且能在响应头 / warning 里明确告知调用方丢了什么。
