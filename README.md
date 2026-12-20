# herdr-acp

An [ACP](https://agentclientprotocol.com) agent server whose sessions are coding agents running in
[herdr-core](https://herdr.dev/core/) (`hc`). Point any ACP client (Zed, JetBrains, neovim
plugins, the ACP SDK) at it and every new thread starts a real coding agent — Claude Code, Codex,
opencode, Gemini, anything `hc` can run — in its own persistent terminal. The agent stays a normal
hc terminal: attach to it with `hc attach`, watch it work, answer its dialogs there, or pick it up
from another ACP client later.

```
ACP client ──stdio JSON-RPC──▶ herdr-acp ──hc CLI──▶ hc core ──pty──▶ claude / codex / …
```

> **hc, not the old herdr TUI.** This targets the current `hc` terminal runtime and its OSC 7501
> status protocol. It does not drive the deprecated herdr multiplexer.

Plain TypeScript, no runtime dependencies. Runs on Node ≥ 22.18 (native type stripping) or Bun.
Needs `hc` on `PATH` (or `--hc-bin`) and a reachable hc core; `initialize` fails with the reason
when there isn't one, so a client that checks its agent at setup says so.

## Use it

```sh
npx herdr-acp --kind claude                    # speaks ACP on stdin/stdout
npx herdr-acp --kind codex -- -m gpt-5.4        # args after -- go to the agent
```

Zed (`settings.json`):

```json
{
  "agent_servers": {
    "claude (hc)": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "herdr-acp", "--kind", "claude"],
      "env": {}
    }
  }
}
```

For a checkout instead:

```sh
node herdr-acp/src/main.ts --kind claude
```

`herdr-acp --help` lists every option. The ones that matter most:

| option | default | |
| --- | --- | --- |
| `--kind KIND` | `claude` | program to start in hc; a client can override per session with `_meta: {herdr: {kind, args}}` on `session/new` |
| `--session NAME` / `--machine LABEL` | | an hc session (`$HC_SESSION`), or a saved hc machine to run the agent on |
| `--on-exit keep\|close` | `keep` | when the client goes away, leave started agents running (resumable) or kill them. With `close`, a detached watchdog kills them even if the client kills the shim's process group, SIGKILL included |
| `--unanswered cancel\|reject\|hc` | `cancel` | when the client answers a permission request `cancelled` without cancelling the turn (a client that can't ask anyone): end the turn, reject just that dialog, or leave the dialog for someone to answer in hc |
| `--forward-env LIST` | `GIT_CONFIG_*,GH_TOKEN,GITHUB_TOKEN` | which of the shim's environment variables started agents inherit (names, or `NAME*` prefixes; empty for none) |
| `--allow-keys` / `--reject-keys` / `--cancel-keys` | `enter` / `esc` / `esc` | how dialog answers and interrupts are typed |
| `--no-live-view` / `--no-transcript` | | turn off the live terminal mirror, or force screen-scraping instead of the claude transcript |

## Model access on a Sprite

The package doesn't care which model provider the agent uses. On a Sprite, the org's connectors keep credentials out of the VM:

- **Claude Code (primary)** — the Claude linked-billing connector exposes an Anthropic-compatible gateway. Put this in the shim's environment (or pass it with `--forward-env +ANTHROPIC_BASE_URL,ANTHROPIC_API_KEY`):

  ```sh
  export ANTHROPIC_BASE_URL="http://sprite.internal/v1/gateway/claude/<connection-id>"
  export ANTHROPIC_API_KEY="sprites"   # placeholder; the gateway attaches the credential
  ```

- **Pi via OpenRouter (fallback)** — point Pi's `models.json` at the managed OpenRouter gateway (`http://sprite.internal/v1/gateway/openrouter/<connection-id>/v1`) and run it as its own kind:

  ```sh
  herdr-acp --kind pi-openrouter
  ```

  The `pi-openrouter` launcher used in this repo is `pi --provider openrouter --model moonshotai/kimi-k3.1-pro`. Override the model with `PI_OPENROUTER_MODEL` or args after `--`.

`herdr-acp` forwards only the variables named by `--forward-env`. Add the connector variables to that list when the agent needs them.

## How ACP maps onto hc

| ACP | hc |
| --- | --- |
| `session/new` | `hc run --bg --name acp-xxxxxxxx [--on MACHINE] -- KIND …`. The session id is the terminal name. |
| `session/prompt` | `hc send --wait NAME TEXT`, then follow OSC 7501 status until the turn ends |
| status `blocked` | `session/request_permission` showing the dialog as the terminal renders it; Allow/Reject are sent as keys. If someone answers in hc first, the request is withdrawn with `$/cancel_request`. A `cancelled` answer outside `session/cancel` follows `--unanswered` |
| `session/cancel` | kind's cancel keys (usually `esc`), then wait for the agent to settle; stop reason `cancelled` |
| `session/list` | `hc ls`: terminals this shim started plus any other terminal reporting agent status, including ones a human launched |
| `session/resume` | attach to any of those; no history replay (`loadSession` is not offered) |
| `session/close` | kills the terminal this shim created; terminals it only attached to are left alone |

`hc` starts agents from its core, so they don't inherit the shim's environment. The variables
`--forward-env` names are set on the terminal herdr-acp creates (through `env(1)` in its argv),
and the agent inherits them. Their values pass through the command line, briefly visible to `ps`
on the machine, and are never logged. Attaching to an existing agent (`session/resume`) cannot
change its environment.

Prompt content: text is typed as-is, `resource_link`s become paths, embedded resources are inlined
up to 8KB and otherwise written to a temp file the agent is pointed at, images go to temp files too.

### MCP servers

ACP's MCP servers are handed over at launch, in whatever config the kind reads:

| kind | how | servers |
| --- | --- | --- |
| claude | `--mcp-config <file>` | stdio, http, sse |
| codex | `-c mcp_servers.<name>.command=<wrapper>` | stdio |
| opencode | `OPENCODE_CONFIG=<file>` (merged over your own config) | stdio |
| gemini | `GEMINI_CLI_SYSTEM_SETTINGS_PATH=<file>` | stdio |
| copilot | `--additional-mcp-config @<file>` | stdio |

Other kinds start without them (logged). For the stdio-only kinds each server is a wrapper script
that exports its environment and execs it, so tokens stay out of argv and the config files.
These files live in a private (0700) directory under `$XDG_RUNTIME_DIR`, else the system temp dir,
and are removed with the session.

gemini needs two things before it will start them: the settings file must not sit under a
directory others can write to (so on Linux without `XDG_RUNTIME_DIR`, point `TMPDIR` at a private
directory; herdr-acp logs a warning), and the working folder must be trusted in gemini.

### Output

Agents are TUIs, so where the answer comes from depends on the kind:

- **claude** — herdr-acp pins the conversation with `--session-id` and tails Claude Code's own
  transcript (`~/.claude/projects/*/<id>.jsonl`). That gives real structure: streamed text and
  thinking, tool calls with kinds/locations/diffs and their results, `TodoWrite` as an ACP plan,
  and permission requests linked to the tool call that triggered them.
- **everything else** — while the agent works, the visible terminal is mirrored into a single
  tool call (turn off with `--no-live-view`); when it settles, the scrollback from before and after
  the turn is diffed and the new lines (minus the echoed prompt, box borders and status-bar churn)
  become the reply. Good for most inline TUIs; it is a screen scrape, so expect the odd stray line.
  For full-screen TUIs hc recovers history by scrolling the app, which you may see flicker.

Turn completion is driven by OSC 7501 where the agent reports it (Claude Code ≥ 2.1.295, and
anything else that speaks the protocol); agents that don't fall back to waiting for the screen to
go quiet.

## Tests

```sh
bun install
bun test         # unit tests; e2e tests too when an hc binary is found (HC_BIN or PATH)
npx tsc --noEmit
npm run build   # dist/main.js + dist/watchdog.js
```

The e2e suites start an isolated hc core and drive herdr-acp (under node) with the official
`@agentclientprotocol/sdk` client. The agents are fakes in `test/fixtures/` that report OSC 7501
status; the claude fake also writes a Claude Code–format transcript. Covered: start, list, prompt,
approve/reject, a dialog answered inside hc, cancel, resume from a second client, close.

## Limits

- E2E is against fake agents, plus smoke tests against real `claude` in an hc terminal. Not yet
  exercised across long real-world sessions in every kind.
- No transcript adapter for codex/opencode yet (both keep session files; the source interface in
  `src/sources/types.ts` is where one would go). With `--machine`, transcripts are off since the
  files live on the other host.
- Approval dialogs are answered with one allow and one reject key sequence. Multi-option
  questions get the highlighted option on Allow.
- `--turn-timeout` bounds each wait, not the whole turn.

## License

MIT