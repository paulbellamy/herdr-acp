# Security Policy

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting (Security → Report a vulnerability) on this repository. Do not open a public issue for anything that could expose users or their machines.

Include:
- the affected version or commit,
- what an attacker could do,
- steps to reproduce, and
- any logs with secrets and personal data removed.

## Scope and model

herdr-acp runs local agents with the permissions of the user who started it. It is a bridge, not a sandbox. The important boundaries are:

- **Credentials.** Environment variables are forwarded only when named by `--forward-env`. Values are passed to `hc` through `env(1)` in argv, so they can be briefly visible to other local users via process listings. Values are never logged by herdr-acp. MCP stdio servers use wrapper scripts so their environment stays out of argv and config files where practical.
- **Permissions.** ACP permission requests reflect the agent's own dialogs. Approving one sends keys to the terminal; it does not grant herdr-acp any additional authority. `--unanswered` controls what happens when an ACP client cannot answer.
- **Lifecycle.** `--on-exit close` kills terminals created by the shim, including via a detached watchdog if the shim's process group is killed. `--on-exit keep` deliberately leaves agents running.
- **Network.** herdr-acp does not open listening sockets or send telemetry. Network access is whatever the agent and `hc` already have.
- **Trust.** Anyone who can write to the shim's stdin, the agent's terminal, or the user's hc session can already act as that user. Treat `hc attach` access accordingly.

## Supported versions

Only the latest 0.x release is supported. This is pre-1.0 software; expect the CLI surface to change.