# Changelog

## [Unreleased]

## 0.3.2 — 2026-12-20

Fixes the version string printed by `herdr-acp --version` and reported in ACP `agentInfo`: it is now read from `package.json` at runtime instead of being hardcoded. The 0.3.1 package itself contains the same code as this release apart from the version metadata; its CLI reported 0.3.0.

### Fixed
- `herdr-acp --version` and ACP `agentInfo.version` now match the installed package version.

## 0.3.1 — 2026-12-20

Release verification. No runtime changes from 0.3.0.

### Added
- npm trusted-publishing workflow for tag releases (`.github/workflows/publish.yml`).
- Release runbook (`RELEASING.md`) and contributor/security docs.

## 0.3.0 — 2026-12-20

First release targeting the current `hc` (herdr-core) runtime. The old herdr TUI/multiplexer CLI is no longer supported.

### Changed
- Replaced the herdr workspace/tab/pane/agent backend with hc terminals: `hc run`, `send`, `wait`, `read`, `keys`, `kill`, `rm`, labels and OSC 7501 status.
- Sessions are now hc terminals, with turn completion driven by OSC 7501 where available and a screen-settle fallback for agents that don't report status.
- Environment forwarding now goes through `env(1)` in the spawned command because hc has no `--env` flag; values are never logged.
- `--unanswered herdr` is now `--unanswered hc`.
- Removed `--placement`, `--workspace`, `--pane`, `--direction` and `--herdr-bin` (replaced by `--hc-bin`).
- Removed all Chopin-specific documentation and default environment forwarding.
- Version bumped from 0.2.0 to 0.3.0.

### Added
- `dist/main.js` and `dist/watchdog.js` build, so the package installs and runs from npm/npx rather than requiring a TypeScript checkout.
- `HC_BIN`, `HC_SESSION`, `HC_BIN_PATH` support.
- End-to-end coverage for environment forwarding, MCP handoff, and the `--on-exit close` watchdog, plus unit/e2e CI and a packed-tarball smoke test.
- Sprite model-access documentation: Claude via the linked-billing connector, Pi via the managed OpenRouter gateway.

### Fixed
- Fixture launchers are POSIX `sh`, so they work under `dash` as well as `bash`.
- Test harness forwards `PATH` into hc terminals so fake agents win over any installed CLIs.
- `hc --json` is placed before the `--` separator (it is a global option).
- Session listing reads full terminal details, since `hc ls` is only a compact summary.

### Known limits
- E2E is against fake agents plus targeted real-Claude smoke tests, not long real-world sessions in every kind.
- No transcript adapter for codex/opencode yet.
- Approval dialogs are answered with one allow and one reject key sequence; multi-option questions get the highlighted option.
- `--turn-timeout` bounds each wait, not the whole turn.