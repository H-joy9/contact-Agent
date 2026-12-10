# Agent Gateway

[![CI](https://github.com/H-joy9/contact-Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/H-joy9/contact-Agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](package.json)

**One local gateway for your CLI coding agents.**  
Drive Claude Code, Codex, Qoder and other ACP agents over stdio, then call them through
**OpenAI-compatible** and **A2A** APIs — with sessions, approvals, and process reuse
handled for you.

[简体中文](README.zh-CN.md)

> **Status:** early-stage (0.1.x), single-user and local-only. The API surface may still
> change between minor releases.

![Workbench](docs/assets/workbench.png)

<sub>Workbench UI: build a request, run it, inspect the response. UI labels are Chinese;
the API, README and docs are English.</sub>

## Why

- **Two standard protocols, no proprietary format.** Any OpenAI SDK, LangChain, LiteLLM
  or A2A client can talk to your local agents.
- **Not just a model proxy.** The agent keeps its own tools, workspace and login; the
  gateway standardizes access without reimplementing the harness.
- **Sessions, not prompts.** Caller-chosen session ids, attach/resume via `session/load`,
  transcripts, interrupts, and per-session model/config options.
- **Human approvals.** ACP `session/request_permission` is surfaced instead of silently
  allowed; OpenAI callers pick a policy, A2A callers get `TASK_STATE_INPUT_REQUIRED`.
- **Process reuse.** `codex-acp` and `qoder` serve several sessions from one process;
  idle processes are reaped automatically.
- **Local-first.** Binds `127.0.0.1`, never stores agent credentials, and validates
  workspaces and browser origins.

## Quick start

### Option A — release package (no `npm install`)

Download `contact-agent-gateway-vX.Y.Z.zip` or `.tar.gz` from
[Releases](https://github.com/H-joy9/contact-Agent/releases), unzip it, and run with
**Node.js >= 22**:

```bash
# Windows
start.cmd
# or
node dist\index.js
```

```bash
# Linux / macOS
sh start.sh
# or, if the archive preserved the executable bit:
./start.sh
# or
node dist/index.js
```

Requires **Node.js >= 22** on Windows, Linux or macOS. The package already contains the
compiled server, the prebuilt web UI and production dependencies. It also ships a deterministic **mock agent**, so you can try the gateway
before installing Claude/Codex/Qoder.

### Option B — from source

```bash
npm install
npm run build:web
npm start
# open http://127.0.0.1:8787
```

### First request

Start a session with the built-in mock agent:

```bash
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "agentId": "mock",
    "sessionId": "demo-session-01",
    "agentWorkspace": "/absolute/path/to/any/directory",
    "agentApproval": "allow_once",
    "messages": [{"role": "user", "content": "hello"}]
  }'
```

Use any existing absolute directory as the workspace. With `agentApproval: "ask"`
(the default), the request parks until you resolve the approval through
`POST /v1/sessions/{id}/approvals/{approvalId}`.

## Supported agents

The catalog starts from the official ACP registry and can be extended locally. Agents
must be installed and authenticated with their own CLI first.

| Agent | Integration | Multiplex |
|---|---|---|
| `claude-acp` | ACP adapter | Off by default — each session still spawns a `claude` child |
| `codex-acp` | ACP adapter (`codex app-server`) | **Yes** |
| `qoder` | Native CLI (`qodercli --acp`) | **Yes** |
| `mock` | Bundled test agent | Yes (tests only) |

"Multiplex" means one agent process can host several sessions. The gateway only enables
it for agents whose catalog entry sets `multiplex: true`; `AGENT_GATEWAY_MULTIPLEX=off`
falls back to one process per session.

## How it works

```
OpenAI SDK / LangChain / LiteLLM / A2A clients
                      │
              Agent Gateway (Fastify)
        ┌─────────────┼──────────────┐
        │ session mgr │ approvals    │ process pool
        └─────────────┼──────────────┘
                      │ ACP (stdio JSON-RPC)
        claude-acp · codex-acp · qoder · your agent
```

- Sessions are keyed by a caller-generated id (`^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$`).
- A dead session resumes through `session/load` when the agent supports it; otherwise
  the gateway creates a new session and never mixes histories.
- A shared process crash closes every session bound to it, with one decoded exit reason
  per session; the records stay resumable.

## API at a glance

| Endpoint | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI-compatible chat, streaming or not |
| `GET /v1/models` | Models observed from real sessions |
| `POST /agents/{id}/a2a` | A2A JSON-RPC (`message/send`, `message/stream`, `tasks/*`) |
| `GET /agents/{id}/.well-known/agent-card.json` | A2A Agent Card |
| `GET /v1/agents` · `PUT /v1/agents/{id}/path` | Discovery and per-agent path override |
| `GET /v1/sessions` · `GET /v1/sessions/{id}` | Session list / state |
| `GET /v1/sessions/{id}/events` · `/transcript` | Live SSE / replay |
| `POST /v1/sessions/{id}/approvals/{aid}` | Resolve a pending approval |
| `POST /v1/sessions/{id}/interrupt` | Cancel the current turn |
| `GET/POST /v1/sessions/{id}/config` | Model / mode / reasoning effort |
| `GET /v1/health` · `GET /v1/doctor` | Probes and diagnostics |

`model` maps to the agent's ACP `configOptions`; omit it to use the agent's own default.
Full protocol details, session resolution rules and approval semantics are in the
[Chinese README](README.zh-CN.md).

## Configuration

| Variable | Default | Description |
|---|---|---|
| `AGENT_GATEWAY_PORT` | `8787` | Loopback port |
| `AGENT_GATEWAY_DATA_DIR` | platform default | Sessions, transcripts, pid records |
| `AGENT_GATEWAY_TOKEN` | empty | Optional Bearer token |
| `AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS` | `4` | Session cap; LRU idle eviction |
| `AGENT_GATEWAY_MULTIPLEX` | `auto` | `auto` / `on` / `off` process reuse |
| `AGENT_GATEWAY_AGENT_IDLE_MS` | `600000` | Reap a shared agent process after idle |
| `AGENT_GATEWAY_MAX_AGENT_PROCESSES` | `8` | Shared process cap |
| `AGENT_GATEWAY_APPROVAL_TIMEOUT_MS` | `600000` | Pending approval timeout |

The full table (workspace roots, catalog path, buffer limits, etc.) is in the
[Chinese README](README.zh-CN.md#配置).

## Development

```bash
npm run typecheck
npm run typecheck:web
npm test                 # 116 tests, Node's test runner via tsx
npm run test:e2e
npm run test:protocols
python scripts/e2e-ui.py # browser E2E, needs a running server
```

Project layout:

| Path | Contents |
|---|---|
| `src/core/acp-host.ts` | `AgentConnection` (process/stdio) and `AgentSession` (one ACP session) |
| `src/core/agent-pool.ts` | Process reuse, idle TTL, crash fan-out |
| `src/core/session-manager.ts` | Session lifecycle, capacity, resume |
| `src/compat/`, `src/a2a/` | OpenAI-compatible and A2A front ends |
| `src/agents/` | Catalog, command resolution, discovery |
| `web/` | React workbench |

## Release

Every `v*` tag runs tests, builds the server and UI, produces a self-contained archive,
and publishes it with `SHA256SUMS` via GitHub Actions. Maintainer steps are documented
in the [Chinese README](README.zh-CN.md#发布维护者).

## Security

Loopback-only by default, optional token, workspace validation, no automatic approval of
writes, and no storage of agent credentials. See [SECURITY.md](SECURITY.md) for the
threat model and private reporting.

## Contributing

Issues and pull requests are welcome. `main` is protected: changes go through a PR with
CI on Ubuntu and Windows. See [CONTRIBUTING.md](CONTRIBUTING.md) and
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)
