# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | ✅ |

## Reporting a vulnerability

请**不要**在公开 issue 中披露安全问题。优先使用 GitHub 的私密漏洞报告：

- 打开 <https://github.com/H-joy9/contact-Agent/security/advisories/new>
- 或通过仓库 Security 标签页的 “Report a vulnerability”

请包含：受影响版本/commit、复现步骤、影响范围、以及你建议的修复方向。
我们会在确认后尽快回复，并在修复发布后致谢（如果你愿意）。

## Security model

这个网关按「单用户、单机」设计：

- 默认只监听 `127.0.0.1`
- 校验 `Host` / `Origin`；浏览器写操作要求 `X-Requested-With: agent-gateway`
- 可选 Bearer token（`AGENT_GATEWAY_TOKEN`）
- 工作区必须是存在的绝对路径，可用 `AGENT_GATEWAY_WORKSPACE_ROOTS` 限制根目录
- 不读取 Agent 凭据；不自动批准写操作
- Agent 输出在 UI 中按纯文本渲染，不执行 HTML

## Known limitations

- ACP Agent 本身拥有本机文件与命令执行能力；只应接入你信任的 Agent。
- 复用进程时，一个进程崩溃会影响绑定它的所有会话（会统一关闭并可 `session/load` 恢复）。
- `AGENT_GATEWAY_MULTIPLEX=on` 会强制所有 Agent 复用进程，仅建议用于实验。
- 本项目的 token 只用于本机 API 鉴权，不涉及上游模型凭据。

## Dependencies

依赖告警通过 Dependabot 跟踪；提交 PR 前请运行 `npm audit` 并评估影响。
