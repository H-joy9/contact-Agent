# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-10

### Added

- ACP southbound gateway for local CLI agents, with OpenAI-compatible
  (`POST /v1/chat/completions`) and A2A (`/agents/{id}/a2a`) northbound APIs.
- Session lifecycle: create / attach / resume (`session/load`), transcript
  replay, interrupts, approvals, and per-session model/config options.
- Agent process multiplexing: `codex-acp` and `qoder` share one process across
  sessions; idle processes are reaped after a configurable TTL.
- Agent discovery and path overrides (`PUT /v1/agents/{id}/path`) with an ACP
  handshake before saving.
- React workbench: API console, agent explorer, session history, and approvals.
- Deterministic mock agent for tests and first-run experimentation.
- Release workflow producing a self-contained package (compiled server,
  prebuilt web UI, production dependencies) plus `SHA256SUMS`.

[Unreleased]: https://github.com/H-joy9/contact-Agent/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/H-joy9/contact-Agent/releases/tag/v0.1.0
