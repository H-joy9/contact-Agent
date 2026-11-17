# Agent Gateway 实施计划（可执行版）

> **状态：已全部执行完毕**（M0–M5 + 双协议北向 P0–P5）。本文件保留作为
> v1 阶段的任务定义与测试用例档案；双协议阶段的任务与测试矩阵见
> `docs/plan-openai-a2a.md`，实际进度见 `progress.md`。
>
> 依据：`docs/design.md` v1（2026-11-12）
> 原始范围：单用户、单机、人工审批、Windows + Linux（单会话限制已在后续版本放开为多会话并行）

---

## 0. 为什么重写这一版

上一版是里程碑骨架，存在四个不足，无法直接指导编码：

| 缺口 | 后果 | 本版补法 |
|---|---|---|
| 没有接口契约 | 各模块边界靠猜，集成时返工 | 第 3 节给出 TypeScript 接口 |
| 没有状态转换表 | 非法转换散落在 if 里 | 第 4 节给出完整转换矩阵 |
| 没有测试用例 | "验收"无法判定 | 第 8 节给出 T-xxx 用例清单 |
| 任务不够细 | 一天的任务写成一句话 | 第 7 节每个任务含输入/输出/验收/边界 |

可执行性的判定标准：**任意一个任务，交给另一个人，不需要再问设计问题就能写出来并验证。**

---

## 1. 工程基线

| 项 | 选择 |
|---|---|
| 运行时 | Node.js 22+ |
| 语言 | TypeScript（strict） |
| HTTP | Fastify |
| ACP | `@agentclientprotocol/sdk@2.6.0` |
| 进程 | `cross-spawn` |
| 校验 | `zod` |
| 日志 | `pino` |
| 测试 | `vitest`（单元/集成）+ mock agent（e2e） |
| 前端 | Vite + React 19 + TS + Tailwind + shadcn/ui |
| 包管理 | npm（提交 `package-lock.json`） |

### 1.1 不可违反的约定

1. 只有 `src/core/acp-host.ts` 可以 import ACP SDK。
2. 所有路由字符串来自 `src/http/routes.ts`。
3. 所有 PATH / 可执行解析走 `src/platform/paths.ts`。
4. 所有子进程经 `src/agents/launcher.ts`。
5. 所有时间戳为 ISO 8601 UTC。
6. 所有错误返回统一结构，禁止裸字符串。

### 1.2 每个任务的 DoD

- `npm run typecheck` 通过
- `npm run lint` 通过
- 对应测试用例通过
- 新增配置写入 `config.ts` 与附录 B
- 该任务完成后，`npm run dev` 仍可启动

---

## 2. 设计 → 任务 → 测试 追踪矩阵

| 设计节 | 内容 | 任务 | 测试 |
|---|---|---|---|
| §3.2 | detect / launch 分离 | M1-2 | T-CAT-001 |
| §5.2 | catalog schema | M1-2 | T-CAT-001/002 |
| §5.3 | integrated/discovered 状态 | M1-3 | T-DISC-001..004 |
| §6.2–6.5 | 跨平台路径 | M0-2 | T-PATH-001..007 |
| §6.6 | 浅/深探测 | M1-3 / M2-7 | T-DISC-005 / T-DEEP-001 |
| §7 | 状态机 | M1-7 / M2-1 | T-STATE-001..006 |
| §8.2 | agents API | M1-10 | T-API-001 |
| §8.3 | sessions API | M1-10 | T-API-002..005 |
| §8.4 | messages SSE | M1-8 | T-SSE-001..004 |
| §8.5 | approvals | M1-9 | T-APP-001..006 |
| §8.6 | 其他端点 | M1-10 / M3-3 | T-API-006..009 |
| §8.7 | 错误码 | M1-10 | T-ERR-001..003 |
| §9 | SSE 事件模型 | M1-6/8 | T-SSE-001..006 |
| §10 | 审批机制 | M1-9 / M2-2 | T-APP-001..006 |
| §11 | 进程生命周期 | M1-4 / M2-3/4 | T-PROC-001..006 |
| §12 | 持久化与回放 | M3-1..6 | T-EVT-001..005 |
| §13 | Web UI | M5-1..9 | T-UI-001..008 |
| §14 | Agent 展示页 | M5-6 | T-UI-005..007 |
| §15 | 安全 | M2-6 | T-SEC-001..005 |
| §19 | hearth 经验 | M0-3 / M2-3/4 / M3-5 | T-PROC-003/004, T-EVT-005 |

---

## 3. 核心接口契约

### 3.1 Catalog

```ts
// src/agents/types.ts

export type AgentSource = "native" | "adapter";
export type AgentStatus = "tested" | "listed";
export type LaunchKind = "bundled" | "npx" | "binary" | "path";

export interface AgentLaunch {
  kind: LaunchKind;
  bin?: string;              // bundled/path
  package?: string;          // npx
  version?: string;          // npx/binary
  args?: string[];
  env?: Record<string, string>;
}

export interface AgentCapabilities {
  loadSession?: boolean;
  sessionList?: boolean;
  sessionFork?: boolean;
  sessionResume?: boolean;
  sessionStop?: boolean;
  setModel?: boolean;
  authMethods?: string[];
  modes?: string[];
}

export interface AgentEntry {
  id: string;
  name: string;
  source: AgentSource;
  status: AgentStatus;
  detect: string[];
  launch: AgentLaunch;
  requires?: string[];
  capabilities?: AgentCapabilities;
  profiles?: AgentProfile[];
}

export interface AgentProfile {
  name: string;
  bin: string;
  envFile?: string;
  keys?: string[];
  healthUrl?: string;
}
```

### 3.2 发现与启动

```ts
// src/platform/paths.ts
export function searchPath(env?: NodeJS.ProcessEnv): string;
export function findExecutable(bin: string, env?: NodeJS.ProcessEnv): string | null;
export function isExecutable(p: string): boolean;

// src/agents/discovery.ts
export interface DiscoveredAgent {
  entry: AgentEntry;
  integrated: boolean;
  discovered: boolean;
  path?: string;
  state: "ready" | "not_installed" | "unsupported" | "unknown";
  lastError?: GatewayError;
  lastCheckedAt: string;
}
export function discover(entries: AgentEntry[], opts?: { deep?: boolean }): Promise<DiscoveredAgent[]>;

// src/agents/launcher.ts
export interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}
export function resolveLaunch(entry: AgentEntry, workspace: string): Promise<LaunchSpec>;
export function spawnAgent(spec: LaunchSpec): {
  child: ChildProcess;
  stderrTail: string[];
  killTree(): Promise<void>;
};
```

### 3.3 ACP 宿主

```ts
// src/core/acp-host.ts
export interface AcpHostOptions {
  launch: LaunchSpec;
  approval: ApprovalBroker;
  events: EventBus;
  onExit: (info: { code: number | null; signal: string | null; stderrTail: string[] }) => void;
}

export interface AcpHost {
  start(timeoutMs: number): Promise<void>;
  newSession(opts: {
    cwd: string;
    mcpServers?: unknown[];
    additionalDirectories?: string[];
  }): Promise<{ agentSessionId: string; modes?: { currentModeId: string; availableModes: { id: string; name: string }[] } }>;
  prompt(content: ContentBlock[]): Promise<{ stopReason: string }>;
  cancel(): Promise<void>;
  loadSession(agentSessionId: string, cwd: string): Promise<void>;
  setMode(modeId: string): Promise<void>;
  close(): Promise<void>;
  readonly alive: boolean;
  readonly stderrTail: string[];
}
```

### 3.4 会话与事件

```ts
// src/core/types.ts
export type SessionState =
  | "starting" | "ready" | "busy" | "waiting_approval" | "dead" | "closed";

export type TurnState =
  | "queued" | "running" | "waiting_approval" | "finished" | "cancelled" | "failed";

export interface GatewayEvent {
  seq: number;
  ts: string;
  turnId?: string;
  type:
    | "turn_started" | "message_delta" | "thought_delta"
    | "tool_call" | "tool_call_update" | "plan"
    | "permission_request" | "permission_resolved"
    | "usage" | "turn_finished" | "error" | "session_closed";
  data: Record<string, unknown>;
}

// src/core/event-bus.ts
export interface EventBus {
  emit(e: Omit<GatewayEvent, "seq" | "ts">): number; // returns seq
  subscribe(sessionId: string, afterSeq: number, cb: (e: GatewayEvent) => void): () => void;
  transcript(sessionId: string, afterSeq?: number, limit?: number): Promise<GatewayEvent[]>;
}
```

### 3.5 审批

```ts
// src/core/approval-broker.ts
export interface Approval {
  id: string;
  sessionId: string;
  turnId: string;
  toolCall: unknown;
  options: { optionId: string; name: string; kind: string }[];
  createdAt: string;
  expiresAt: string;
  state: "pending" | "resolved" | "expired";
}

export interface ApprovalBroker {
  request(sessionId: string, turnId: string, params: unknown): Promise<RequestPermissionResponse>;
  resolve(approvalId: string, optionId: string | null): void;
  listPending(sessionId: string): Approval[];
  cancelAll(reason: string): void;
}
```

### 3.6 存储

```ts
// src/store/sessions.ts
export interface SessionMeta {
  id: string;
  agentId: string;
  cwd: string;
  agentSessionId?: string;
  title: string;
  createdAt: string;
  lastActivity: string;
  state: "starting" | "ready" | "busy" | "waiting_approval" | "dead" | "closed";
  seq: number;
  settings?: Record<string, unknown>;
  seeded?: boolean;
}

export interface SessionStore {
  create(meta: SessionMeta): void;
  get(id: string): SessionMeta | null;
  list(): SessionMeta[];
  patch(id: string, p: Partial<SessionMeta>): void; // 节流 2s
  append(id: string, e: GatewayEvent): void;        // 立即
  transcript(id: string, afterSeq?: number, limit?: number): GatewayEvent[];
  delete(id: string): void;
}
```

---

## 4. 状态机转换表

### 4.1 Session

| 当前 | 事件 | 下一个 | 非法时 |
|---|---|---|---|
| `starting` | start ok | `ready` | — |
| `starting` | start failed | `dead` | — |
| `ready` | prompt | `busy` | `TURN_IN_PROGRESS` |
| `ready` | close | `closed` | — |
| `busy` | permission | `waiting_approval` | — |
| `busy` | turn end | `ready` | — |
| `busy` | agent exit | `dead` | — |
| `waiting_approval` | approve/reject | `busy` | `APPROVAL_ALREADY_RESOLVED` |
| `waiting_approval` | timeout | `busy` | — |
| `waiting_approval` | agent exit | `dead` | — |
| `dead` | close | `closed` | — |
| `dead` | resume ok | `ready` | `SESSION_DEAD` |

### 4.2 Turn

| 当前 | 事件 | 下一个 |
|---|---|---|
| `queued` | start | `running` |
| `running` | permission | `waiting_approval` |
| `running` | stop | `finished` |
| `running` | cancel | `cancelled` |
| `running` | error | `failed` |
| `waiting_approval` | resolved | `running` |
| `waiting_approval` | cancel | `cancelled` |

所有非法转换：记录 `warn` 日志，返回 `INVALID_STATE`（HTTP 409）。

---

## 5. API 契约（精确）

### 5.1 通用

- 监听 `127.0.0.1:8787`
- `Content-Type: application/json`
- 可选 `Authorization: Bearer <token>`
- 写操作要求 `X-Requested-With: agent-gateway`
- 校验 `Origin` / `Host`

错误体：

```json
{
  "error": {
    "code": "ADAPTER_START_FAILED",
    "message": "agent failed to initialize",
    "details": { "stage": "initialize", "stderrTail": ["..."] }
  }
}
```

### 5.2 端点与状态码

| 方法 | 路径 | 成功 | 主要错误 |
|---|---|---|---|
| GET | `/v1/agents` | 200 | — |
| GET | `/v1/agents/{id}` | 200 | 404 |
| POST | `/v1/sessions` | 201 | 400/404/409/502 |
| GET | `/v1/sessions` | 200 | — |
| GET | `/v1/sessions/{id}` | 200 | 404 |
| POST | `/v1/sessions/{id}/messages` | 200 (SSE) | 404/409/410 |
| GET | `/v1/sessions/{id}/events` | 200 (SSE) | 404 |
| GET | `/v1/sessions/{id}/transcript` | 200 | 404 |
| GET | `/v1/sessions/{id}/approvals` | 200 | 404 |
| POST | `/v1/sessions/{id}/approvals/{aid}` | 204 | 404/409/410 |
| POST | `/v1/sessions/{id}/interrupt` | 202 | 404/409 |
| POST | `/v1/sessions/{id}/resume` | 200 | 404/409/501 |
| DELETE | `/v1/sessions/{id}` | 204 | 404 |
| GET | `/v1/doctor` | 200 | — |
| GET | `/v1/health` | 200 | — |

### 5.3 SSE 帧

```
id: 12
event: message_delta
data: {"seq":12,"ts":"...","turnId":"t_1","type":"message_delta","data":{"text":"..."}}

```

约束：

- `id` 必须等于 `seq`
- 每 15s 一行 `: ping`
- 结束时发送 `event: turn_finished`，然后关闭（单 turn 流）
- `GET /events` 是长连接，不自动关闭

---

## 6. 数据格式

### 6.1 `catalog/registry.snapshot.json`

```json
{
  "version": "2026-11-12",
  "agents": [
    {
      "id": "claude-acp",
      "name": "Claude Agent",
      "source": "adapter",
      "status": "listed",
      "detect": ["claude"],
      "launch": {
        "kind": "npx",
        "package": "@agentclientprotocol/claude-agent-acp",
        "version": "0.106.0",
        "args": []
      },
      "requires": ["claude"]
    }
  ]
}
```

### 6.2 `data/sessions/<id>/meta.json`

见设计文档 §12。

### 6.3 `data/sessions/<id>/transcript.jsonl`

```json
{"seq":1,"ts":"...","turnId":"t_1","type":"turn_started","data":{}}
```

### 6.4 `data/agents.pids.json`

```json
[{ "pid": 1234, "command": "npx -y @agentclientprotocol/...", "started": "..." }]
```

---

## 7. 分阶段任务

> 每个任务格式：**输入 → 输出 → 验收**。估时为单任务。

## 7.1 M0：协议与平台探针（约 1.5d）

### M0-1 工程初始化（0.25d）

- 输入：空目录
- 输出：`package.json`、`tsconfig.json`、`vitest.config.ts`、`src/`、`test/`、`npm run typecheck|lint|test|dev`
- 验收：`npm run typecheck` 通过；`npm run test` 跑空测试通过

### M0-2 跨平台路径模块（0.5d）

- 输入：设计 §6.2–6.5
- 输出：`src/platform/paths.ts` + `test/paths.test.ts`
- 必须实现：
  - `searchPath`：PATH + 平台已知目录，去重
  - `findExecutable`：绝对路径 / 含分隔符 / 裸名
  - `candidates`：Windows `PATHEXT`，已有扩展名不重复追加
  - `isExecutable`：POSIX `X_OK`
- 验收：T-PATH-001..007 全绿；Windows 与 Linux CI 各跑一次

### M0-3 ACP 探针（0.5d）

- 输入：catalog 中 1–2 个 agent
- 输出：`scripts/probe-acp.ts`
- 行为：
  - 参数：`--agent`、`--workspace`、`--prompt`
  - `initialize` 使用 `clientCapabilities: {}`
  - 打印每个 `session/update`、每个 `request_permission`、任何 `fs/*` / `terminal/*`
  - 事件写 `data/spike/<ts>.jsonl`
  - 支持 `--approve`（自动允许一次）与 `--cancel-after-ms`
- 验收：能完整跑完一轮；输出包含 turn 边界

### M0-4 假设验证（0.25d）

逐项记录到 `docs/spike-results.md`：

1. capabilities 是否与 matrix 一致
2. `cwd` 是否生效
3. 不上报 fs/terminal 是否仍能改文件
4. `request_permission` 是否触发、options 的 kind 集合
5. `modes` 列表
6. `cancel` 的 `stopReason`
7. 同进程多轮 prompt
8. `session/load` 是否可用
9. 杀网关后是否残留 agent 进程
10. adapter 是否需要底层 CLI

### M0-5 catalog 种子（0.25d）

- 输出：`catalog/registry.snapshot.json`（3–5 条）、`catalog/overrides.json`
- 验收：每条都有 `detect`、`launch`、`requires`（实测得出）

### G0 准出

- [ ] Claude 全链路跑通
- [ ] paths 测试双平台通过
- [ ] 10 个假设全部有结论
- [ ] 若"必须实现 fs/terminal"或"审批不触发" → 回改 design.md

---

## 7.2 M1：最小可用服务（约 2.5d）

### M1-1 配置与目录（0.25d）

- 输出：`src/config.ts`、`src/platform/dirs.ts`
- 验收：Windows `%APPDATA%`、Linux XDG、macOS 路径正确；env 覆盖生效

### M1-2 Catalog 加载（0.25d）

- 输出：`src/agents/catalog.ts`、`test/catalog.test.ts`
- 行为：snapshot + overrides 合并；overrides 优先；zod 校验；重复 id 报错
- 验收：T-CAT-001/002

### M1-3 发现（0.25d）

- 输出：`src/agents/discovery.ts`
- 行为：`integrated` / `discovered` / `state`；bundled 不扫 PATH；路径记入缓存
- 验收：T-DISC-001..004

### M1-4 启动器（0.5d）

- 输出：`src/agents/launcher.ts`
- 行为：`resolveLaunch`、cross-spawn、stderr 环形缓冲、`killTree`、启动超时
- 验收：T-LAUNCH-001..004；Windows `.cmd` 可启动

### M1-5 ACP 宿主（0.5d）

- 输出：`src/core/acp-host.ts`
- 行为：initialize（空 capabilities）、newSession、prompt、cancel、close；`onRequest("*")` 兜底
- 验收：T-ACP-001..006

### M1-6 事件归一化（0.25d）

- 输出：`src/core/normalize.ts`
- 行为：ACP `session/update` → `GatewayEvent`；`tool_call` / `tool_call_update` / `plan` / `usage`
- 验收：T-SSE-005/006（快照测试）

### M1-7 SessionManager（0.25d）

- 输出：`src/core/session-manager.ts`
- 行为：单会话锁、状态机、创建/关闭/中断
- 验收：T-STATE-001..003；T-API-002..005

### M1-8 SSE（0.25d）

- 输出：`src/http/sse.ts`、`src/core/event-bus.ts`（内存版）
- 行为：seq、50ms 合并、心跳、断开清理
- 验收：T-SSE-001..004

### M1-9 审批桥（0.25d）

- 输出：`src/core/approval-broker.ts`
- 行为：pending map、超时、resolve、cancelAll
- 验收：T-APP-001..003

### M1-10 路由与错误（0.25d）

- 输出：`src/http/routes.ts`、`src/http/server.ts`、`src/core/errors.ts`
- 行为：所有端点、统一错误体、401/403
- 验收：T-API-001..009、T-ERR-001..003

### M1-11 冒烟 e2e（0.25d）

- 输出：`test/e2e.mjs` + `test/mock-agent.mjs`
- 验收：创建 → 两轮消息 → 审批允许 → 审批拒绝 → 关闭

### G1 准出

- [ ] 一条真实链路完成带审批的文件修改
- [ ] 第二个会话返回 `SESSION_BUSY`
- [ ] 所有错误码稳定

---

## 7.3 M2：健壮性（约 1.5d）

### M2-1 状态机约束（0.25d）

- 输出：`src/core/state.ts` + 转换表
- 验收：T-STATE-001..006

### M2-2 审批边界（0.25d）

- 输出：approval-broker 扩展
- 验收：T-APP-004..006（超时、重复、关闭批量取消）

### M2-3 进程生命周期（0.5d）

- 输出：launcher / session-manager 扩展
- 验收：T-PROC-001..003（崩溃、半启动清理、进程树）

### M2-4 孤儿进程（0.25d）

- 输出：`src/agents/pids.ts`
- 行为：写 `agents.pids.json`；启动时校验 pid + command 后清理
- 验收：T-PROC-004/005

### M2-5 流量控制（0.25d）

- 输出：event-bus 有界缓冲、delta 合并
- 验收：T-PROC-006（慢客户端不 OOM）

### M2-6 安全（0.25d）

- 输出：`src/http/security.ts`
- 行为：Host/Origin、`X-Requested-With`、Bearer token、workspace 校验
- 验收：T-SEC-001..005

### M2-7 深探测（0.25d）

- 输出：`src/agents/probe.ts`
- 验收：T-DEEP-001（自动取消权限、20s 超时、不执行工具）

### G2 准出

- [ ] kill -9 agent：会话 dead、审批 cancelled、无悬挂
- [ ] kill -9 网关：重启后无孤儿
- [ ] 断线、超时、慢客户端均通过

---

## 7.4 M3：持久化与回放（约 1.5d）

### M3-1 Store（0.5d）

- 输出：`src/store/sessions.ts`、`transcript.ts`
- 行为：原子写、追加、读取 afterSeq
- 验收：T-EVT-001/002

### M3-2 懒写 meta（0.25d）

- 验收：流式 1000 条事件时，meta 写入次数 < 事件数/100

### M3-3 回放端点（0.25d）

- 输出：`GET /transcript`、`GET /events?afterSeq`
- 验收：T-EVT-003/004

### M3-4 Resume（0.25d）

- 输出：`POST /resume`
- 行为：换新进程 → `session/load`；能力不足 501
- 验收：T-RES-001/002

### M3-5 去重防御（0.25d）

- 输出：normalize 中的 dedupe
- 验收：T-EVT-005（重复投递 3 次只显示 1 次）

### M3-6 会话列表与恢复（0.25d）

- 输出：`GET /sessions`、启动加载 meta
- 验收：T-EVT-006（重启后列表正确、状态标 dead/resumable）

### G3 准出

- [ ] 断线重连从正确 seq 继续，无重复
- [ ] 重启后可查看历史；支持的 agent 可 resume

---

## 7.5 M4：第二个 Agent（约 0.5d）

### M4-1 catalog 条目（0.1d）
### M4-2 能力分支（0.15d）：`resume` / `fork` / `set_mode` 按 capability
### M4-3 认证错误（0.1d）：`auth_required` → `AGENT_AUTH_REQUIRED` + `lastError`
### M4-4 回归（0.15d）：同一 e2e 跑两家

### G4 准出

- [ ] 切换 agent 只改 catalog，不改代码
- [ ] 两家错误码与事件结构一致

---

## 7.6 M5：Web UI（约 2.5d）

### M5-1 脚手架（0.25d）：React 19 + TS + esbuild，原生 CSS 设计令牌，Phosphor 图标
### M5-2 数据层（0.5d）：fetch + ReadableStream SSE、首屏 transcript、重连
### M5-3 会话流（0.5d）：消息、thinking、工具卡片、plan、usage
### M5-4 Diff（0.25d）
### M5-5 审批抽屉（0.25d）：倒计时、选项、恢复
### M5-6 Agent 页（0.5d）：列表、详情、能力、调用片段、复制
### M5-7 会话管理（0.25d）：列表、新建、删除、中断
### M5-8 构建与托管（0.25d）：Fastify 静态托管，同源
### M5-9 安全与体验（0.25d）：sanitize、虚拟列表、断线提示

### G5 准出

- [ ] 空环境启动，UI 完成一次带审批的修改
- [ ] 关浏览器重开，会话仍可继续
- [ ] Agent 页状态与调用片段正确

---

## 8. 测试用例清单

> 每条都必须可自动化（UI 除外）。`Given / When / Then` 简写。

### 8.1 路径与 catalog

| ID | Given | When | Then |
|---|---|---|---|
| T-PATH-001 | Windows，PATH 目录含 `claude.cmd` | `findExecutable("claude")` | 返回 `.cmd` 绝对路径 |
| T-PATH-002 | Linux，文件存在但无执行位 | `findExecutable` | 返回 null |
| T-PATH-003 | 路径含空格与中文 | 解析并 spawn | 正常 |
| T-PATH-004 | 两个目录软链到同一文件 | `findExecutable` | 返回 realpath |
| T-PATH-005 | `bin` 已含 `.cmd` | `candidates` | 不再追加扩展名 |
| T-PATH-006 | PATH 为空 | `searchPath` | 返回已知目录 |
| T-PATH-007 | 大小写不同的 `.EXE` | Windows 解析 | 命中 |
| T-CAT-001 | snapshot + overrides | 加载 | overrides 覆盖同 id |
| T-CAT-002 | 重复 id | 加载 | 抛错 |
| T-DISC-001 | bundled 且 node_modules 存在 | discover | ready |
| T-DISC-002 | native 且 PATH 命中 | discover | ready |
| T-DISC-003 | catalog 有、PATH 无 | discover | not_installed |
| T-DISC-004 | PATH 有、catalog 无 | discover | unsupported |
| T-DISC-005 | deep=true | discover | 发起 initialize 且权限自动取消 |
| T-DEEP-001 | 深探测 | 20s 未响应 | 超时并杀进程 |

### 8.2 会话与 API

| ID | Given | When | Then |
|---|---|---|---|
| T-API-001 | 已有 catalog | GET /agents | 返回状态字段齐全 |
| T-API-002 | 无会话 | POST /sessions | 201 + sessionId |
| T-API-003 | 已有活动会话 | POST /sessions | 409 SESSION_BUSY |
| T-API-004 | workspace 不存在 | POST /sessions | 400 INVALID_WORKSPACE |
| T-API-005 | agent 未安装 | POST /sessions | 409 AGENT_NOT_READY |
| T-API-006 | 未知 session | GET /sessions/x | 404 |
| T-API-007 | 运行中 | POST /interrupt | 202，turn 以 cancelled 结束 |
| T-API-008 | 已关闭 | DELETE | 404 或幂等 204 |
| T-API-009 | 支持 load | POST /resume | 200，新进程 |
| T-ERR-001 | 任意错误 | 响应 | 统一 `{error:{code,...}}` |
| T-ERR-002 | 启动失败 | 响应 | details.stage 正确 |
| T-ERR-003 | 未带 CSRF 头 | 写请求 | 403 |

### 8.3 事件与 SSE

| ID | Given | When | Then |
|---|---|---|---|
| T-SSE-001 | 一轮对话 | POST /messages | 帧含 id/event/data，data 为 JSON |
| T-SSE-002 | 多轮事件 | 读取 | seq 严格递增 |
| T-SSE-003 | 100 个 token | 读取 | 合并为少量帧（<20） |
| T-SSE-004 | 客户端断开 | 断线 | turn 继续，不取消 |
| T-SSE-005 | tool_call 更新 | 归一化 | status/content 正确 |
| T-SSE-006 | plan/usage | 归一化 | 字段完整 |
| T-EVT-001 | 已写 100 条 | GET transcript | 返回 100 条 |
| T-EVT-002 | afterSeq=50 | GET events | 从 51 开始 |
| T-EVT-003 | Last-Event-ID=50 | 重连 | 从 51 开始 |
| T-EVT-004 | 重启后 | 读取 | 内容完整 |
| T-EVT-005 | agent 重复投递 3 次 | 读取 | 去重为 1 条 |
| T-EVT-006 | 重启 | GET /sessions | dead/resumable 正确 |

### 8.4 审批

| ID | Given | When | Then |
|---|---|---|---|
| T-APP-001 | permission_request | 允许 | agent 继续，tool_call_update |
| T-APP-002 | permission_request | 拒绝 | 返回 rejected option |
| T-APP-003 | 超时 | 未响应 | 自动 cancelled，turn 结束 |
| T-APP-004 | 已 resolved | 再次提交 | 409 |
| T-APP-005 | 两个 pending | 关闭会话 | 全部 cancelled |
| T-APP-006 | 断线 | 重连 | GET /approvals 仍有 pending |

### 8.5 进程

| ID | Given | When | Then |
|---|---|---|---|
| T-PROC-001 | agent 运行中 | kill -9 | 会话 dead，session_closed，无悬挂 |
| T-PROC-002 | 启动超时 | 超时 | 进程被 SIGTERM/SIGKILL，无残留 |
| T-PROC-003 | 有子进程 | killTree | Windows `/T` 全杀；Linux 进程组全杀 |
| T-PROC-004 | 网关崩溃 | 重启 | 清理上次 pid 记录 |
| T-PROC-005 | pid 被复用 | 启动清理 | 校验 command 不匹配则跳过 |
| T-PROC-006 | 慢客户端 | 持续输出 | 内存不超上限 |

### 8.6 安全

| ID | 场景 | 期望 |
|---|---|---|
| T-SEC-001 | Origin 非法 | 403 |
| T-SEC-002 | Host 非法 | 403 |
| T-SEC-003 | token 缺失且已启用 | 401 |
| T-SEC-004 | workspace 为根目录 | 400 |
| T-SEC-005 | agent 输出含 `<script>` | UI 不执行 |

### 8.7 UI

| ID | 场景 | 期望 |
|---|---|---|
| T-UI-001 | 收到 permission_request | 抽屉出现、倒计时 |
| T-UI-002 | 点击允许 | 请求发出、抽屉关闭 |
| T-UI-003 | 断线重连 | 事件补齐、无重复 |
| T-UI-004 | 长会话 | 列表虚拟化、滚动流畅 |
| T-UI-005 | Agent 页 | 状态徽标正确 |
| T-UI-006 | 未登录 agent | 显示 AUTH_REQUIRED 与提示 |
| T-UI-007 | 复制调用片段 | 可直接运行 |
| T-UI-008 | 关闭浏览器再开 | 会话仍可继续 |

---

## 9. 跨平台验收矩阵

| 项 | Windows | Linux | macOS |
|---|---|---|---|
| PATH 解析 | 必测 | 必测 | 抽测 |
| `.cmd` 启动 | 必测 | — | — |
| `X_OK` | — | 必测 | 必测 |
| 进程树回收 | 必测 | 必测 | 抽测 |
| 中文路径 | 必测 | 抽测 | 抽测 |
| 符号链接 | 抽测 | 必测 | 必测 |
| 数据目录 | 必测 | 必测 | 抽测 |
| WSL 提示 | 必测 | — | — |

CI：`windows-latest` + `ubuntu-latest` 各跑一次单元与 e2e（mock agent）。

---

## 10. 可选增强（不阻塞主线）

| 项 | 前置 | 估时 |
|---|---|---|
| `doctor` CLI | M2 | 0.25d |
| 服务安装（systemd / Task Scheduler） | M2 | 0.5d |
| 会话导入（session/list） | M3 | 0.5d |
| OpenAI 兼容外壳 | M1 | 1d |
| A2A 暴露 | M3 | 1d |
| 自动更新（sha256 + 回滚） | 分发时 | 1d |

---

## 11. 风险与决策点

| 决策点 | 时机 | 问题 | 影响 |
|---|---|---|---|
| D1 | G0 | 是否必须实现 fs/terminal？ | 是 → 设计需扩，+2d |
| D2 | G0 | 审批是否默认触发？ | 否 → 需 `set_mode` 或换 adapter |
| D3 | G1 | SSE 单 turn 流是否够用？ | 否 → 增加 `GET /events` 常连 |
| D4 | G2 | agent 崩溃后是否自动重启？ | 是 → 增加退避策略 |
| D5 | G3 | 哪些 agent 支持 `session/load`？ | 否 → resume 返回 501 |
| D6 | G4 | catalog 扩到多少家？ | 影响维护成本 |

---

## 12. 关键路径与排期

```
Day 1     M0-1 → M0-2 → M0-3
Day 2     M0-4 → M0-5 → G0
Day 3-4   M1-1..M1-6
Day 4-5   M1-7..M1-11 → G1
Day 6     M2-1..M2-4
Day 7     M2-5..M2-7 → G2
Day 8     M3-1..M3-6 → G3
Day 9     M4-1..M4-4 → G4
Day 10-11 M5-1..M5-9 → G5
```

关键路径：`M0-2 → M0-3 → M1-5 → M1-7 → M2-3 → M3-1 → M5-2`。
M4 与 M5 可并行；只有一个人时先 M4（半天）。

---

## 13. 范围守卫

以下需求出现时，先回 `design.md` §1.2 确认，不在本计划内：

- 多用户 / 认证体系 / 远程访问
- 容器隔离
- OpenAI 兼容（M10 可选）
- 长轮询 / WebSocket
- 虚拟文件系统 / 客户端终端
- 自动批准 / 自动安装 / 自动登录
- PTY 抓屏
- 提示队列
- 文件浏览器 / 上传

---

## 附录 A：命令

```bash
npm install
npm run typecheck
npm run lint
npm run test
npm run test:e2e
npm run dev
npm run probe -- --agent claude-acp --workspace . --prompt "读取 README"
npm run build:web
```

## 附录 B：环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_GATEWAY_PORT` | `8787` | 端口 |
| `AGENT_GATEWAY_TOKEN` | 随机 | Bearer token（空 = 关闭） |
| `AGENT_GATEWAY_DATA_DIR` | 平台默认 | 数据目录 |
| `AGENT_GATEWAY_WORKSPACE_ROOTS` | 空 | 允许的 workspace 根 |
| `AGENT_GATEWAY_APPROVAL_TIMEOUT_MS` | `600000` | 审批超时 |
| `AGENT_GATEWAY_START_TIMEOUT_MS` | `20000` | 启动超时 |
| `AGENT_GATEWAY_ALLOW_PROBE` | `false` | 允许主动探测 |
| `AGENT_GATEWAY_MAX_BUFFER_EVENTS` | `10000` | 事件缓冲上限 |
| `AGENT_GATEWAY_MAX_BUFFER_BYTES` | `8388608` | 事件缓冲字节上限 |
| `AGENT_GATEWAY_LOG_LEVEL` | `info` | pino 级别 |

## 附录 C：提交粒度

每个任务 1–2 次提交，提交后必须保持：

- `typecheck` / `lint` / `test` 通过
- `npm run dev` 可启动
- 不提交 `data/`、`node_modules/`、构建产物
