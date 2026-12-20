# Contributing

Thanks for your interest. This is a small, sharp tool: keep changes focused and prove them.

## Setup

- Node >= 22.18 and [Bun](https://bun.sh).
- [hc (herdr-core)](https://herdr.dev/core/) on your `PATH`, or set `HC_BIN` to its path.
- `bun install`.

## Checks

```sh
bun run check       # TypeScript
bun test test/unit.test.ts
HC_BIN="$(command -v hc)" bun test test/e2e.test.ts
HC_BIN="$(command -v hc)" bun test test/e2e-claude.test.ts
HC_BIN="$(command -v hc)" bun test test/e2e-env.test.ts
bun run build       # dist/main.js + dist/watchdog.js
```

The e2e suites start an isolated hc core per suite and drive herdr-acp with the official ACP SDK client. The agents are fakes in `test/fixtures/` that report OSC 7501 status, so CI does not need API keys. If you add a kind, add or extend a fake rather than depending on a real provider.

Keep tests serial when running locally if your machine or shell runtime is constrained; the suites are quick.

## Pull requests

- Small, reviewable commits.
- Update the README and CHANGELOG when behavior changes.
- No secrets in code, tests, or fixtures. Use obviously fake values.
- No telemetry or analytics by default.
- Public behavior should be covered by a test. If you change the hc protocol usage, verify against a real hc core.

## Design notes

- `src/hc.ts` is the only place that shells out to `hc`.
- `src/agent.ts` maps ACP sessions to hc terminals and drives turns.
- `src/sources/` turns terminal output into ACP updates; `claude.ts` is the structured transcript adapter, `screen.ts` is the generic fallback.
- `src/jsonrpc.ts` is the ACP stdio transport; `src/mcp.ts` handles launch-time MCP wiring.
- The build emits `dist/main.js` and `dist/watchdog.js` as siblings because `--on-exit close` spawns the watchdog from `dist/`.