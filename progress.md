# Progress Log

## Session: 2026-11-12

### Phase 0: 方案基线与调研

- **Status:** complete
- **Started:** 2026-11-12
- **Completed:** 2026-11-12

#### Actions taken

1. 明确问题：直接调用 LLM API 缺少 harness，决定通过 ACP 驱动本地 Agent CLI。
2. 调研 ACP 生态：
   - 确认官方 TS SDK `@agentclientprotocol/sdk@2.6.0` 与 Python SDK `agent-client-protocol@1.0.0`。
   - 确认 Claude / Codex 的 CLI 不原生支持 ACP，必须使用官方 adapter。
   - 确认 `@zed-industries/claude-code-acp` 已废弃，迁移到 `@agentclientprotocol/claude-agent-acp`。
3. 调研官方 registry：
   - 每 agent 一个 `agent.json`，含 `distribution.npx` / `binary`。
   - `.protocol-matrix` 提供每日协议能力快照。
4. 调研现有开源项目：
   - `hearth-acp`（MIT）与本方案高度重合；`acp-webui` 无许可证，仅可参考设计。
   - 通过 jsDelivr 读取 hearth 源码，提炼出 P0/P1 工程实践。
5. 确定接口方向：
   - 原生 Session API + 仅 SSE；不做长轮询、不做 OpenAI 兼容。
   - 单会话锁；审批用独立 HTTP 请求解除。
6. 确定 catalog 模型：`detect` 与 `launch` 分离；`integrated` / `discovered` 双维度。
7. 确定跨平台策略：Windows + Linux，PATH/PATHEXT/X_OK/进程树分别处理。
8. 评审实施计划：第一版过粗，重写为含接口契约、状态转换、测试用例的可执行版本。

#### Files created / modified

| File | Action |
|---|---|
| `docs/design.md` | created，后重写为 v1 |
| `docs/implementation-plan.md` | created，后重写为可执行版 |
| `task_plan.md` | created |
| `findings.md` | created |
| `progress.md` | created |

#### Key decisions recorded

- 对外只提供原生 Session API + SSE。
- 不上报 fs/terminal capability。
- `resume` 必须换新进程。
- 审批超时/断线/崩溃一律 `cancelled`。
- adapter 作为网关依赖或 npx 启动，版本锁定。

---

### Phase 1: M0 协议与平台探针

- **Status:** pending
- **Planned tasks:** M0-1 ~ M0-5
- **Gate:** G0

#### 下一步（按顺序）

1. M0-1 初始化 TS 工程与依赖。
2. M0-2 实现 `src/platform/paths.ts` + 单测（Windows / Linux）。
3. M0-3 实现 `scripts/probe-acp.ts`，先接 Claude。
4. M0-4 逐项验证 8 个开放问题，写 `docs/spike-results.md`。
5. M0-5 生成 catalog 种子。

---

## Session: 2026-11-12（实现）

### 已完成

- 工程初始化：package.json、tsconfig、esbuild 构建、Node test runner
- 平台层：`src/platform/paths.ts`、`dirs.ts`（Windows PATHEXT / Linux X_OK）
- Agent 层：catalog、discovery、launcher、pids
- 核心层：acp-host、session-manager、event-bus、approval-broker、normalize、state、errors
- 存储层：sessions、transcript
- HTTP：agents / sessions / messages(SSE) / approvals / events / transcript / interrupt / resume / doctor / health
- 前端：ChatPage、AgentsPage、SessionsPage、Timeline、ApprovalDrawer、Composer、InvocationSnippet
- mock agent：`test/mock-agent.mjs`
- 浏览器 E2E：`scripts/e2e-ui.py`（Playwright + Edge）

### 测试结果

| Test | Result |
|---|---|
| `npm run typecheck` | pass |
| `npm run typecheck:web` | pass |
| `npm test`（31 tests） | 31 pass / 0 fail |
| `npm run build` | pass |
| `npm run build:web` | pass |
| `python scripts/e2e-ui.py` | UI E2E PASSED |

### 环境变更

- Windows Application Control 拦截 rollup 原生二进制：
  - Vitest → Node 内置 test runner + tsx
  - Vite → esbuild
- 这些变更不影响功能与设计契约，仅替换构建/测试工具。

### UI 重构（2026-11-12）

- 设计方向：Dark OLED + Developer Console（JetBrains Mono + IBM Plex Sans，翡翠绿强调色）
- 全部页面重构：侧边导航、会话时间线、工具卡片、diff、审批抽屉、Agents 主从视图、历史表格与 transcript 抽屉
- 图标：`@phosphor-icons/react`（无 emoji）
- 可访问性：焦点环、跳过链接、Escape 关闭抽屉、状态图标+文字、reduced-motion
- 对比度：辅助文字 `#7f8ea6`（5.4:1），控件边框 `#5f7089`（3.56:1）
- 响应式：390px 无横向滚动；移动端顶栏与单列布局
- 工具调用可折叠：`<details>` + summary，运行中默认展开、回放默认收起、失败自动展开；折叠时显示文件名/首行摘要
- 思考过程与工具调用使用一致的折叠 chevron 与键盘焦点样式
- 验证：`python scripts/e2e-ui.py` 通过；移动端截图与 transcript 抽屉已检查
- 折叠验证：回放默认收起、点击展开；截图 `10-replay-collapsed.png` / `11-replay-expanded.png`
- 执行过程聚合：每个 turn 的思考/工具/计划/审批折叠为一个「执行过程」组，默认收起；组内每项仍可独立折叠；最终回答保持可见
- 聚合验证：组默认关闭、最终回答可见、组内工具默认关闭、点击后 diff 可见；截图 `10-process-collapsed.png` / `11-process-expanded.png` / `12-tool-expanded.png`

### UI 重定位：API 优先（2026-11-12）

- 用户澄清：产品核心是暴露的统一 API，页面会话是附带
- 新增默认页「API 控制台」（`#/api`）：
  - 五步请求构建器（创建会话 / 发消息 SSE / 解除审批 / 中断 / 关闭会话）
  - 每步：方法徽标、路径、可编辑参数、请求体、响应示例、一键复制 curl / TypeScript
  - 「实际执行」面板：用构建器参数向真实网关跑一次完整流程，日志式输出
  - 右侧 Agent 资源列表（GET /v1/agents 可视化）+ 协议要点卡
- 导航：API 控制台（PRIMARY）→ 会话 / Agents / 历史（次级）
- 会话页等保留为次级页面，功能不变
- 验证：typecheck:web、build:web、E2E（含新默认路由）、移动端 390px 无溢出；截图 `00-api-console.png` / `13-api-approval-step.png` / `14-api-mobile.png`

### 复制修复（2026-11-12）

- curl 改为单行（反斜杠续行在 cmd/PowerShell 下失效），双引号体 + 转义
- 路径按钮只复制完整 URL（origin + path），不再复制整个 curl
- 片段区新增「复制 URL」；服务端 snippetsFor 同步改为单行 curl
- 剪贴板实测：路径 → `http://127.0.0.1:8787/v1/sessions`；curl 单行无续行符；后端 32 测试通过

### curl 引号修复（2026-11-12）

- 用户反馈：PowerShell 中粘贴复制的 curl 报 "Body is not valid JSON" + "unmatched close brace"
- 根因：双引号体 + `\"` 转义是 POSIX 语法；PowerShell 的 `\"` 会提前结束字符串，body 被切碎
- 实测矩阵（cmd.exe 真实执行）：
  - 单引号体 `'{"a":"b"}'` → ❌ curl 把 JSON 撕成 form 字段（Content-Type 变 x-www-form-urlencoded）
  - 双引号体 + `\"` 转义 → ✅ 201 创建成功
- 最终采用：curl 单行 + 双引号体 + `\"` 转义（cmd/PowerShell/POSIX 通用）
- 新增「复制 powershell」：`Invoke-RestMethod` 原生命令（PS 引号规则与 curl.exe 不同，最稳妥）
- 服务端 `snippetsFor` 同步加 PowerShell 写法
- 验证：剪贴板 curl 在 cmd.exe 真实执行返回 201；32 测试 + E2E 通过

### 换行彻底修复（2026-11-12）

- 用户反馈换行问题仍在 → 实测发现「复制 powershell」仍含 `` ` `` 续行（PowerShell 换行符），粘贴时可能被拆行
- 修复：三种片段全部单行化 —— curl（1 行）、powershell（1 行，无反引号续行）、typescript（多行代码，属正常）
- 剪贴板实测：curl=1 行、powershell=1 行
- 双端执行实测：curl 在 cmd.exe 返回 201；Invoke-RestMethod 在 PowerShell 返回 201
- 后端 32 测试 + E2E 通过

### 模型切换实现（2026-11-13）

- 复用 :8787 端口（会话子资源，与 approvals 同构），无新端口
- 后端：AcpHost.newSession 保存 configOptions；setConfigOption 走
  `session/set_config_option`（SDK 2.6.0 stable 已含）；20s 超时
- API：`GET/POST /v1/sessions/{id}/config`；切换广播 `config_changed` SSE 事件
- mock agent 增加 model configOption（mock-fast/mock-pro）便于测试
- 前端：会话页 ConfigBar 下拉（只渲染多值 select 项），SSE 同步 currentValue
- 实测：
  - mock：GET 列出 model → POST 切 mock-pro → 服务端 currentValue 生效；错误 configId 返回 AGENT_ERROR
  - 真实 Qoder：model（13+ 值）/ mode / reasoning_effort 全部透传，切到 fast 成功
  - 浏览器：下拉切换 → 服务端确认 currentValue=mock-pro；截图 15-config-bar.png
- 注意：不用 `session/set_model`（claude-acp method_not_found，非标方法）
- typecheck / typecheck:web / 32 tests / E2E 全部通过

### 导航重定位（2026-11-13）

- 用户澄清：会话页的定位是"测试 API 连通性"，不是主要聊天产品
- 导航项「会话 / Chat」→「连通性测试 / LIVE TEST」（Plug 图标）
- 页面文案：标题改为"连通性测试"，说明改为"用真实 Agent 走一遍完整 API 链路…日常使用请通过 API 调用"；「结束会话」→「结束测试」
- 功能不变（流式时间线 / 审批 / 模型切换保留，作为连通性验证手段）
- e2e-ui.py 选择器同步更新（连通性测试 / 结束测试）；E2E 通过

### UI v3：亮色默认 + 主题切换（2026-11-13）

- 用户反馈：不要深色，希望明亮配色；建议加主题切换按钮
- 新增 `web/src/theme.ts`：loadTheme / applyTheme / toggleTheme，localStorage 持久化（key: agent-gateway-theme）
- CSS 改为双主题语义 token：`:root`（亮色默认，Swiss 极简白）+ `[data-theme="dark"]`（沿用 v2 暗色）
- 亮色配色：背景 #f5f6fa / 卡片纯白 / 靛蓝 #5b67e8 主强调 / 文字 5 级全部 ≥4.66:1
- 语义色按主题分开取值：ok #176d4c（6.3:1）、signal #8f6412（5.25:1）等深色墨水用于亮色文字
- 归一化硬编码颜色：白色叠加层 → surface token、蓝/信号色 color-mix → 主题变量、danger/signal 文字 → var()
- 侧栏底部新增「深色主题 / 浅色主题」切换按钮（Moon/Sun 图标）
- 验证：默认 light → toggle dark → 刷新持久 dark → 切回 light；4 路由 390px 无溢出
- 完整聊天链路亮色通过（审批抽屉/时间线截图 v3/06、07）
- typecheck / typecheck:web / 32 tests / E2E 全部通过

### 统一对话入口（2026-11-13）

- 用户决策：①死会话 resume 失败返回错误（不静默新建）②废弃 POST /v1/sessions 与 /resume ③放开跨会话并发
- 分析确认：并发限制来自 ACP v1 单 turn 语义（同会话必须串行）；跨会话 = 多进程，天然可并行
- `POST /v1/messages` 成为唯一对话入口（sessionId 调用方生成，格式 ^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$）
  - 四分支：created / attached / resumed / 400（未知 id 缺创建参数）
  - 首 SSE 事件 `session_path` 标明路径
  - resumed = respawn + session/load；attach 时 agent/workspace 不匹配 → 409 PARAM_MISMATCH
- SessionManager 重写为 Map 多会话；全局并发上限 `AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS`（默认 4，超出 429 CONCURRENCY_LIMIT）
- 废弃端点：POST /v1/sessions、POST /v1/sessions/{id}/resume、POST /v1/sessions/{id}/messages（路由已删）
- UI 迁移：ChatPage 本地生成 ui-test-* id + streamMessage 统一入口；ApiConsolePage runFlow 单调用 + 六步构建器重排；SessionsPage 去掉 resume 按钮（"发消息即恢复"）
- 实测：created/attached/resumed 三分支、PARAM_MISMATCH 409、两会话真并发（同时 created+finished）、审批按会话隔离
- 回归：36 tests 全过（新增 attach/resume/concurrency/无效 id/mismatch 用例）、浏览器 E2E、typecheck×2
- 文档：README API 层三层表、design.md 8.3/8.4/8.6/8.7 重写、错误码新增 CONCURRENCY_LIMIT/PARAM_MISMATCH

- 用户反馈：不要深色，希望明亮配色；建议加主题切换按钮
- 新增 `web/src/theme.ts`：loadTheme / applyTheme / toggleTheme，localStorage 持久化（key: agent-gateway-theme）
- CSS 改为双主题语义 token：`:root`（亮色默认，Swiss 极简白）+ `[data-theme="dark"]`（沿用 v2 暗色）
- 亮色配色：背景 #f5f6fa / 卡片纯白 / 靛蓝 #5b67e8 主强调 / 文字 5 级全部 ≥4.66:1
- 语义色按主题分开取值：ok #176d4c（6.3:1）、signal #8f6412（5.25:1）等深色墨水用于亮色文字
- 归一化硬编码颜色：白色叠加层 → surface token、蓝/信号色 color-mix → 主题变量、danger/signal 文字 → var()
- 侧栏底部新增「深色主题 / 浅色主题」切换按钮（Moon/Sun 图标）
- 验证：默认 light → toggle dark → 刷新持久 dark → 切回 light；4 路由 390px 无溢出
- 完整聊天链路亮色通过（审批抽屉/时间线截图 v3/06、07）
- typecheck / typecheck:web / 32 tests / E2E 全部通过

- 用户反馈：绿色主题"丑、不协调"
- 依据 ui-ux-pro-max：Dark OLED + 平衡方差（5）/低动效（3）/中密度（6）
- 色彩系统重做：
  - 荧光绿 #22c55e → 靛蓝 #7c8cf8（主强调，6.4:1）；琥珀 #e2b25c（运行/警告）；去饱和绿 #58b98c（成功）
  - 严格的 4 级明度阶梯：#0b0d12 → #10131a → #14171f → #191d27
  - 文字 5 级（17.0/12.0/7.5/5.3/3.0:1），全部满足 WCAG
  - border-strong 提到 #3c4456（3.2:1 非文字对比）
- 层级重构：page-header 加底部分隔线；panel 去渐变改纯色；nav 活跃项改左侧 2px 指示条
- 细节：diff 行背景柔化、徽标改描边式、shadow 减淡、状态 pill 统一描边风格
- 修复移动端 390px 顶栏溢出（nav 横向滚动 + label 截断）
- 验证：typecheck:web / build / 32 tests / E2E / 4 路由 390px 无溢出
- 截图：data/e2e/v2/01..07

- 用户澄清：会话页的定位是"测试 API 连通性"，不是主要聊天产品
- 导航项「会话 / Chat」→「连通性测试 / LIVE TEST」（Plug 图标）
- 页面文案：标题改为"连通性测试"，说明改为"用真实 Agent 走一遍完整 API 链路…日常使用请通过 API 调用"；「结束会话」→「结束测试」
- 功能不变（流式时间线 / 审批 / 模型切换保留，作为连通性验证手段）
- e2e-ui.py 选择器同步更新（连通性测试 / 结束测试）；E2E 通过

- 用户在 PowerShell 7 实测发现：无任何单一 curl 写法能同时兼容 cmd 与 PS
- 实测矩阵（pwsh 7.6）：
  - curl 单引号体 → ✅（PS7）
  - curl 双引号体 + `\"` → ❌（PS7）/ ✅（cmd.exe）
  - Invoke-RestMethod 单引号体 → ✅
- 结论：引号规则无法统一，**按 shell 分片段**
- 复制按钮改为：URL / curl (cmd/GitBash) / curl (PowerShell) / PowerShell / TypeScript
- 全部单行；三个命令片段分别在 cmd.exe、pwsh、pwsh 实测 201 创建成功
- 路径分隔符：Windows 下 `/` 与 `\` 网关均接受（path.resolve 归一化），workspace 输入 `/` 即可

### 真实 Agent 验证

| Agent | 方式 | 结果 |
|---|---|---|
| Qoder CLI | `qodercli --acp` 原生 | probe 通过（initialize + session/new） |
| Claude | vendor 安装 adapter + `CLAUDE_CODE_EXECUTABLE` | probe 通过；经网关创建真实会话成功 |
| Mock | `test/mock-agent.mjs` | 完整 UI E2E 通过 |

- Claude adapter 在 Windows 上需指向原生 `claude.exe`，否则 npm shim 触发 `spawn EFTYPE`。
- 本地 override 已固定 vendor 路径与 `CLAUDE_CODE_EXECUTABLE`。
- `data/agents.pids.json` 在会话关闭后为空。

### 未验证

- codex-acp 未接入（本机未安装 codex）
- 真实 Claude 的完整模型对话未执行（避免额外调用）
- 深探测 HTTP 端点、kill -9 混沌测试未手工执行
- UI 未实现 token 登录

---

## Test Results

| Test | Expected | Actual | Status |
|---|---|---|---|
| unit + e2e | 31 pass | 31 pass | pass |
| browser e2e | PASSED | PASSED | pass |

## Errors Encountered

| Error | Attempt | Resolution |
|---|---|---|
| WebSearch 不可用 | 1 | 改用 curl 访问 registry / 文档 |
| GitHub API 403 | 1 | 改用 jsDelivr data API |
| raw.githubusercontent 被拦截 | 1 | 改用 jsDelivr CDN |

## Session Notes

- 当前仓库尚无源码，仅文档与规划文件。
- 项目根目录保持干净；调研 JSON 已移出至系统临时目录。
- 开始实现前必须先完成 M0-2，否则后续所有模块的路径处理都会返工。
- 2026-11-12：目录归属（前端 / 后端 / 文档）与运行拓扑已写入 `docs/design.md` 附录 A。
  - 规则：`web/` 是唯一前端目录；`src/`、`scripts/`、`test/`、`catalog/`、`data/` 均属后端。
  - 生产：Fastify 单进程同源托管 `web/dist`；开发：Vite `:5173` 代理 `/v1` 到 `:8787`。

---

## Session: 2026-11-16 ~ 17（协议路线讨论 → 双协议北向规划）

### 讨论结论（未改代码）

- ACP = 本地 stdio / A2A = 网络 HTTP，两者是分层而非替代；CLI 只会 ACP，A2A 不能下沉
- 现存 A2A 桥（a2a-adapter / A2A-ACP / a2a-bridge）都是「套壳的套壳」，依然依赖 ACP
- agentgateway（LF/AAIF）是数据面网关：有 `/ui/` 面板，但只管流量/成本，不拉起进程、不做 ACP→A2A
- 厂商不做 CLI 的 A2A 端点：席位 vs token 的商业冲突、凭据边界、粒度不匹配
- 社区不做统一封装：语义碎片化 + 维护跑步机（对比 MCP gateway 有基金会支持）

### 协议选型

- 新项目暴露接口：**OpenAI 兼容 = 模型层**，**MCP = 工具层**，**A2A = 协作层**，三者互补
- 本项目决定：**OpenAI 兼容 + A2A 双协议**，不做 MCP

### 关键设计校正（用户提出，已采纳）

- ❌ 原方案 `model` = agentId → **违反标准字段原义**
- ✅ `model` 保持原义（映射 ACP `configOptions` category=model），`agentId` 走自定义字段
- ✅ 同理修正：`user` 不当 sessionId 用，改用自定义 `sessionId`
- ✅ 补充原则：**必须接受标准 no-op 字段**（`temperature` 等不能 400）

### 产出

| 文件 | 说明 |
|---|---|
| `docs/plan-openai-a2a.md` | 完整实施计划：契约 / 事件映射 / 历史调和 / 测试矩阵 / 风险 |
| `task_plan.md` | 重写为 P0–P5 双协议阶段计划 |

### 计划要点

- A2A 先于 OpenAI 兼容：后者是有损投影，先建立完整保真映射再做减法
- 新增约 1830 行，全部是翻译层；`resolveForSend` / `beginPrompt` / `event-bus` 不动
- 控制面端点保留（OpenAI 与 A2A 均无对应物）
- 总工期约 12 天（P0 0.5 / P1 4.5 / P2 3 / P3 2 / P4 1 / P5 1）

### 状态

- 计划完成，**未开始实施**
- 下一步：P0-1 抽 `src/compat/turn.ts`（行为零变化）

---

## Session: 2026-11-17（双协议实施）

### 已完成（P0–P5 全部）

**P0 内核抽取**

- 新增 `src/compat/turn.ts`：`openTurn()` 返回事件流 + `done`，协议无关
- `SessionMeta` 增加 `prefixHash` / `contextMode`
- 决策 D1：**不使用 `@a2a-js/sdk`**，自写 JSON-RPC + SSE transport（~250 行），避免 Express 对等依赖
- 回归：原 36 个测试全过，`/v1/messages` 行为零变化

**P1 A2A**

- `src/a2a/types.ts`（Task / Message / Part / StatusUpdate / ArtifactUpdate，v1.0 状态名）
- `src/a2a/task-store.ts`：`data/a2a/tasks.json` 持久化，重启后 `tasks/get` 可用
- `src/a2a/agent-card.ts`：单 Agent 卡 + 聚合卡
- `src/a2a/mapper.ts`：审批 `DataPart`、状态事件、artifact
- `src/a2a/executor.ts`：`TaskRuntime` 后台消费 turn、广播事件、`waitUntilSettled`
- `src/a2a/routes.ts`：`message/send` · `message/stream` · `tasks/get` · `tasks/cancel` · `tasks/resubscribe`

**P2 OpenAI 兼容**

- `src/compat/openai/{schema,history,mapper,routes}.ts`
- `model` 保持原义 → `set_config_option`；未知 → 404 `model_not_found`
- `stream: false` 支持（多数客户端默认值）
- 历史指纹调和五分支；不匹配 → 新建 + `X-Agent-Context-Mode: degraded`
- `agentApproval` 三态；`temperature` 等 no-op 字段全部接受
- `src/compat/models.ts`：`/v1/models` 来源（会话启动时记录 + 落盘）

**P3 UI**

- `web/src/api/sse.ts`：`streamMessage` 改走 `/v1/chat/completions`，界面渲染仍用控制面事件流
- ChatPage 增加 `lastSeqRef`，避免重连时重复渲染
- API 控制台改为 7 步，新增 A2A 步骤，执行面板按新端点

**P4 收敛**

- 删除 `POST /v1/messages` 与 `ROUTES.messages`
- `invocationFor` / `snippetsFor` 改为 openai + a2a
- README / design.md §8.3–8.7、§9、§14.4–14.5 重写

**P5 验收**

- 真实服务上 curl 验证：`/v1/models`、`/v1/chat/completions`（非流式）、A2A card + `message/send` → `INPUT_REQUIRED`
- 浏览器 E2E：建会话 → 发消息 → 审批 → 结束，全部通过

### 测试结果

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | pass |
| `npm run typecheck:web` | pass |
| `npm run build:web` | pass |
| `npm test` | 55 pass / 0 fail |
| `npm run test:protocols` | 19 pass / 0 fail |
| `python scripts/e2e-ui.py` | PASSED |

### 踩坑与修复

| 问题 | 原因 | 修复 |
|---|---|---|
| A2A 提前返回 WORKING | `setState` 在 tool_call 时也唤醒 waiter | 只在 settled 状态 signal |
| 历史不匹配未分叉 | `getMeta` 读 live.meta，`store.patch` 只改存储 | 新增 `manager.patchMeta` |
| 分叉丢失 agent/workspace | 新 id 未继承原会话参数 | 从 `existing` 继承 |
| agentId 冲突返回 200 | 历史分叉优先于参数校验 | 参数校验前置 → 409 |

### 未验证

- 真实 Claude / Qoder 走新协议（仅 mock + 本机 curl 验证）
- A2A 与第三方客户端（`a2a-adapter` inspector 等）的互操作
- `tasks/resubscribe` 在网关重启后的行为

### 补充：A2A 互操作补齐 + UI 协议切换（2026-11-17 下午）

**后端（A2A 控制面标准化）**

- `src/a2a/extensions.ts`：审批约定声明为 A2A 扩展
  （`urn:agent-gateway:ext:approval:v1`，含 requestPartType / responsePartType / states 参数）
- Agent Card（单卡 + 聚合卡）的 `capabilities.extensions` 携带声明
- `A2A-Extensions` 头协商：未知扩展 `-32004` 拒绝，接受则回显响应头（含 SSE 流）
- `tasks/list`：`contextId` 过滤 + `pageSize` / `pageToken` 分页，持久化数据可用
- 实测：卡片含 extensions；协商回显；未知扩展被拒；tasks/list 返回历史任务

**前端（API 控制台协议切换）**

- `protocol-switch` 双 Tab（OpenAI 兼容 ⇄ A2A），切换时步骤组、参数标签、
  协议要点卡、说明摘要全部联动
- OpenAI 组：发送消息 / 审批（带外）/ 中断 / 配置 / 历史 / 关闭
- A2A 组：发送任务 / 查询任务 / 列出任务 / 取消任务 / 审批续跑 / 配置 / 历史 / 关闭
- runFlow 的 A2A 分支：message/send → INPUT_REQUIRED 自动提交审批 → tasks/get 轮询到终态，
  携带 `a2a-extensions` 头
- 「实际执行」面板两种协议各自跑通真实网关

**验证**

| 项 | 结果 |
|---|---|
| typecheck / typecheck:web / build:web | pass |
| `npm test` | 58 / 58 |
| 浏览器 E2E（基础） | PASSED |
| 浏览器 E2E（协议切换 + A2A 全流程） | PASSED（截图 20–22） |


### 侧边导航栏重设计（2026-11-17）

- 用户反馈：中间部分可以，侧边栏“一看就是 AI 制作的”
- 识别的模板化痕迹：每项挂等宽全大写英文小标（Primary/Live Test/Catalog）、激活时图标线性→填充切换、
  左侧悬挂 2px 指示条、品牌区“图标盒子+字距标语”、底部三个堆叠小部件
- 重设计（依据 ui-ux-pro-max 导航规则：nav-state-active / nav-label-icon / nav-hierarchy / adaptive-navigation）：
  - 导航分两组：「控制台」（API 控制台 / 连通性测试）与「资源」（Agents / 历史会话），中文分组标题 10.5px
  - 删除全部英文小标、悬挂指示条、图标填充切换；激活态 = 白底卡片 + 阴影 + 图标变强调色
  - 品牌区收缩为“图标 + 名称”单行；底部改为单行：状态点 + 地址（左）、主题切换图标按钮（右）
  - 删除 "v0.1.0 · loopback only" 冗余行
- 修复 390px 溢出：侧栏 min-width:0 + label max-width 改 em 单位，横向滚动归零
- 验证：typecheck:web / build:web / 侧栏专项 E2E（结构断言+亮暗+移动端）/ e2e-ui / 58 tests 全过；截图 v4/01–04


### 视觉体系 v5：暖纸底 + 深青强调（2026-11-17）

- **已被用户否决并回滚**：v5 暖纸白 + 深青方案用户认为更丑，整体回滚到 v4 配色（Swiss 冷灰 + 靛蓝）
- 保留的改动（用户未否定，属于修复性质）：
  - `--radius` / `--radius-lg` token 定义（此前未定义导致圆角失效）
  - `::selection` / btn.secondary hover 的硬编码颜色归一到 token
  - index.html 的 color-scheme 改为 light dark
  - 侧栏页脚仅剩主题切换按钮（“已连接”按用户要求移除）
- 回滚验证：accent=#5b67e8（亮）/ #7c8cf8（暗），bg=#f5f6fa，e2e-ui 通过；截图 v6-rollback/01–02
- **教训**：整体换配色方向前先给用户看单页预览确认，不要直接全量替换
