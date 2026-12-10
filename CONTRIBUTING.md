# Contributing

感谢你愿意参与。这个项目是「本机 Agent 网关」：南向用 ACP 驱动本地 CLI Agent，
北向暴露 OpenAI 兼容接口与 A2A。任何改进——代码、文档、Agent 适配、测试用例——都欢迎。

## 环境

- Node.js **>= 22**
- npm（仓库使用 npm workspaces）
- Windows 或 Linux / macOS

```bash
npm install
npm run build:web
npm start          # http://127.0.0.1:8787
```

开发模式：

```bash
npm run dev        # 后端（tsx watch）
npm run dev:web    # 前端（esbuild watch）
```

## 本机配置不要提交

`catalog/overrides.json` 是**通用**配置；本机专有的启动路径、环境变量请放到
`catalog/overrides.local.json`（已在 `.gitignore` 中）：

```bash
cp catalog/overrides.example.json catalog/overrides.local.json
# 然后按你的机器修改 claude / qoder 的路径
```

加载顺序：registry 快照 → `overrides.json` → `overrides.local.json`（后者优先级最高）。

## 测试

提交前请至少跑完：

```bash
npm run typecheck
npm run typecheck:web
npm test                 # 116 个用例
```

可选的端到端验证：

```bash
npm run test:e2e
npm run test:protocols
python scripts/e2e-ui.py # 需要服务已启动
```

新增行为请配套测试。测试使用确定性的 `test/mock-agent.mjs`，它支持同一进程内的多会话。

## 代码地图

| 路径 | 作用 |
|---|---|
| `src/core/acp-host.ts` | `AgentConnection`（进程/stdio/initialize）与 `AgentSession`（单个 ACP 会话） |
| `src/core/agent-pool.ts` | Agent 进程复用、空闲 TTL、崩溃扇出 |
| `src/core/session-manager.ts` | 网关会话生命周期、容量、恢复 |
| `src/compat/openai/` | OpenAI 兼容映射 |
| `src/a2a/` | A2A JSON-RPC 与任务状态机 |
| `src/agents/` | catalog、命令解析、发现、安装 |
| `web/` | React workbench |

## 新增/调整 Agent

1. 优先改 `catalog/overrides.json` 或 `catalog/overrides.local.json`，不要手改 registry 快照。
2. 如果该 Agent 支持一条 ACP 连接承载多个会话，标注 `"multiplex": true`；
   不确定就保持关闭，并在 PR 中说明验证方式。
3. 用 `npm run probe -- <agent-id>` 做一次 ACP 握手探针。
4. Windows 上的 claude adapter 需要能直接执行的 `claude` 二进制，参见 README。

## 提交与 PR

- 一个 PR 聚焦一件事；行为变化附带测试。
- 不要提交 `data/`、`vendor/`、`web/dist/`、本机 overrides、token 或任何凭据。
- 描述里写清楚动机、验证方式和兼容性影响。
- 安全问题不要开公开 issue，见 [SECURITY.md](SECURITY.md)。
