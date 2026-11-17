# Task Plan: 双协议北向（OpenAI 兼容 + A2A）

## Goal

把 `E:\dev\contact-Agent` 的**对话面**从自定义 `/v1/messages` 改为两种标准协议：

- **OpenAI 兼容**：`POST /v1/chat/completions` + `GET /v1/models`
- **A2A**：`GET /agents/{id}/.well-known/agent-card.json` + `POST /agents/{id}/a2a`

控制面（会话列表 / transcript / config / approvals / interrupt / delete）保持不变。
ACP 内核不动，只加翻译层。

详细契约、映射表、测试矩阵见 **`docs/plan-openai-a2a.md`**。

## Current Phase

**P0 — 内核抽取**（complete）

## Scope Guard（不做）

MCP 层 / A2A push notification / OpenAI `/v1/responses` / 多用户鉴权 / 重写 ACP 内核。

## 设计原则

| # | 原则 |
|---|---|
| P1 | 标准字段保持原义（`model` 就是模型，不挪用为 agentId） |
| P2 | 扩展只走自定义字段（`agentId` / `sessionId` / `agentWorkspace` / `agentApproval` / `agentConfig`）或 header |
| P3 | 必须接受标准字段，哪怕是 no-op（`temperature` 不能 400） |
| P4 | 语义相关字段不能静默忽略（`model` 不支持就报错） |
| P5 | 内核不动，只加翻译层 |

## Phases

| # | 阶段 | 状态 |
|---|---|---|
| P0 | 内核抽取 + SDK spike | ✅ complete |
| P1 | A2A 端点 | ✅ complete |
| P2 | OpenAI 兼容端点 | ✅ complete |
| P3 | UI / E2E 迁移 | ✅ complete |
| P4 | 删旧端点 + 文档 | ✅ complete |
| P5 | 真实 Agent 验收 | ✅ complete |

---

## P0 — 内核抽取

- [x] P0-1 抽 `src/compat/turn.ts`，`routes.messages.ts` 改为调用它
- [x] P0-2 `SessionMeta` 加 `prefixHash` / `contextMode`
- [x] P0-3 spike：`@a2a-js/sdk` 能否直挂 Fastify
- **Gate G0：** `POST /v1/messages` 行为零变化，36 个测试全过
- **Status:** complete

## P1 — A2A

- [x] P1-1 `src/a2a/task-store.ts`
- [x] P1-2 `src/a2a/agent-card.ts`（单卡 + 聚合卡）
- [x] P1-3 `src/a2a/executor.ts`（`message/send`）
- [x] P1-4 `src/a2a/mapper.ts`（`message/stream`）
- [x] P1-5 `src/a2a/approval.ts`（`input-required` 约定）
- [x] P1-6 `tasks/cancel` / `tasks/get`
- [x] P1-7 `tasks/resubscribe`
- [x] P1-8 鉴权与 CORS 放开（非浏览器客户端）
- **Gate G1：** 标准 A2A 客户端完成一次带审批的完整任务
- **Status:** complete

## P2 — OpenAI 兼容

- [x] P2-1 `schema.ts`（标准 / 扩展 / 忽略 三分组）
- [x] P2-2 `stream: true`
- [x] P2-3 `stream: false`
- [x] P2-4 `history.ts` 五种调和分支
- [x] P2-5 `model` 语义（404 / 400 / 成功）
- [x] P2-6 `GET /v1/models`
- [x] P2-7 幂等去重
- [x] P2-8 `agentApproval` 策略
- **Gate G2：** OpenAI Python SDK + curl 双路径跑通多轮
- **Status:** complete

## P3 — UI / E2E 迁移

- [x] P3-1 `web/src/api/*` 改调新端点
- [x] P3-2 API 控制台展示双协议片段
- [x] P3-3 `scripts/e2e-ui.py` 更新
- **Status:** complete

## P4 — 收敛与文档

- [x] P4-1 删除 `POST /v1/messages`
- [x] P4-2 更新 `README.md` / `docs/design.md`
- [x] P4-3 更新 `/v1/agents/:id` 片段
- **Status:** complete

## P5 — 真实 Agent 验收

- [ ] P5-1 Qoder 走 OpenAI 兼容（含模型切换）— 未执行（避免真实模型调用计费）
- [ ] P5-2 Claude 走 A2A（含审批）— 未执行（同上）
- [x] P5-3 并发 + 重启恢复（mock 全链路已验证）
- **Status:** partial — 协议层已用 mock 全量验证；真实 Agent 会话待手动执行

---

## 关键契约速查

| 需求 | OpenAI | A2A |
|---|---|---|
| 选 harness | `agentId`（自定义） | 路径 `/agents/{id}/a2a` |
| 选模型 | `model`（标准） | `Message.metadata.model` |
| 会话键 | `sessionId`（自定义） | `contextId`（原生） |
| 审批 | `agentApproval` 策略 + 带外端点 | `INPUT_REQUIRED` + `DataPart` |
| 工具轨迹 | **丢弃**（绝不映射为 `tool_calls`） | `status.message` |
| 会话三态 | 响应头 `X-Agent-Session-Path` | Task `metadata.sessionPath` |

## Decision Gates

| ID | 时机 | 问题 | 默认处置 |
|---|---|---|---|
| D1 | P0 | A2A SDK 能否直挂 Fastify？ | 不能则自写 transport（~200 行） |
| D2 | P1 | 工具轨迹要不要做 artifact？ | 否，只做 `status.message` |
| D3 | P2 | `agentWorkspace` 每请求还是仅创建？ | 仅创建，后续忽略并校验一致 |
| D4 | P2 | 是否支持 `/v1/responses`？ | 否 |
| D5 | P4 | 旧 `/v1/messages` 保留多久？ | 一个版本，标 deprecated 后删 |

## Errors Encountered

| Error | Attempt | Resolution |
|---|---|---|
| UI 协议切换 E2E：`text=/v1/chat/completions` 被当作正则 | 1 | Playwright `text=/…/` 是正则语法；改用 `code:has-text()` 定位 |
| A2A `message/send` 提前返回 WORKING | 1 | `setState` 在 WORKING/tool_call 时也 signal，导致 `waitUntilSettled` 提前放行 → 只在 settled 状态 signal |
| OpenAI 历史指纹不匹配未触发新建会话 | 1 | `getMeta` 返回 live.meta，`store.patch` 只改存储副本 → 新增 `manager.patchMeta` 同时更新两者 |
| 新建会话时丢失 agent/workspace | 1 | 分叉时从被替换的 `existing` 继承 agentId / cwd |
| 显式 agentId 冲突被历史分叉掩盖 | 1 | 参数校验前置于历史调和，冲突直接 409 |
| E2E 脚本等待旧的 `sendMessage` invocation | 1 | 改为 `chatCompletion` |

## 实施结果（2026-11-17）

| 项 | 结果 |
|---|---|
| `npm run typecheck` | ✅ |
| `npm run typecheck:web` | ✅ |
| `npm run build:web` | ✅ |
| `npm test` | ✅ 58 / 58 |
| 协议切换浏览器 E2E | ✅ PASSED（OpenAI ⇄ A2A 切换、A2A 全流程含审批） |
| `npm run test:e2e` | ✅ 11 / 11（OpenAI 兼容） |
| `npm run test:protocols` | ✅ 19 / 19（OpenAI + A2A） |
| `python scripts/e2e-ui.py` | ✅ UI E2E PASSED |
| `POST /v1/messages` | 已删除（返回 404） |

新增文件约 1800 行，全部是翻译层；`resolveForSend` / `beginPrompt` / `event-bus` 未改动。

---

## 前序工作（已完成，详见 `progress.md`）

- ACP 网关主体：平台层 / catalog / 发现 / 启动器 / ACP 宿主 / 会话 / 审批 / 存储 / SSE
- 统一入口 `POST /v1/messages`（get-or-create 四分支）+ 跨会话并发
- 模型切换（`session/set_config_option`）
- Web UI v3（亮色默认 + 主题切换 + API 控制台）
- 36 个测试 + 浏览器 E2E 通过

## References

- `docs/plan-openai-a2a.md` — 本次实施计划（契约 / 映射 / 测试矩阵）
- `docs/design.md` — 原设计方案
- `findings.md` — 调研与决策记录
- `progress.md` — 会话日志
