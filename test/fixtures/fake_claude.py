#!/usr/bin/env python3
"""A stand-in for Claude Code for hc-based e2e tests.

It appends its conversation to $CLAUDE_CONFIG_DIR/projects/<cwd slug>/<--session-id>.jsonl,
one content block per line, and reports OSC 7501 status so hc can track the turn.

Each turn: a text block, a TodoWrite, a Bash tool call (approval dialog first if the prompt
contains "approve"), its result, and a final text block. --mcp-config is copied to
$HOME/fake-claude-mcp.json so tests can see what was passed.
"""

import json
import os
import re
import select
import shutil
import sys
import termios
import time
import tty
import uuid

args = sys.argv[1:]
session_id = args[args.index("--session-id") + 1] if "--session-id" in args else str(uuid.uuid4())
if "--mcp-config" in args:
    shutil.copy(args[args.index("--mcp-config") + 1], os.path.join(os.environ["HOME"], "fake-claude-mcp.json"))
config = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.environ["HOME"], ".claude")
project = os.path.join(config, "projects", re.sub(r"[^A-Za-z0-9]", "-", os.getcwd()))
transcript = os.path.join(project, f"{session_id}.jsonl")
n = 0


def log(entry_type, content, **extra):
    global n
    n += 1
    os.makedirs(project, exist_ok=True)
    entry = {"type": entry_type, "sessionId": session_id, "uuid": f"u{n}", "isSidechain": False,
             "message": {"role": entry_type, "content": content, "id": f"msg{n}"}, **extra}
    with open(transcript, "a") as f:
        f.write(json.dumps(entry) + "\n")


def out(s):
    sys.stdout.write(s)
    sys.stdout.flush()


def title(t):
    out(f"\x1b]0;{t}\x07")


def status(state, kind=None):
    seq = f"\x1b]7501;state={state}"
    if kind:
        seq += f":kind={kind}"
    out(seq + ":app=claude\x07")


def read_key(timeout=None):
    r, _, _ = select.select([sys.stdin], [], [], timeout)
    return os.read(sys.stdin.fileno(), 4096).decode(errors="replace") if r else None


def approve():
    box = ["Bash command", "", "  echo hi", "  Say hi", "", "Do you want to proceed?", "❯ 1. Yes", "  2. No", "", "Esc to cancel"]
    title("✳ Claude Code")
    status("blocked", "permission")
    out("\r\n".join(box) + "\r\n")
    while True:
        k = read_key()
        if k and ("\r" in k or "\n" in k):
            ok = True
            break
        if k and k.startswith("\x1b"):
            ok = False
            break
    out(f"\x1b[{len(box)}A\r\x1b[J")
    title("⠂ Claude Code")
    status("working")
    return ok


def run_turn(prompt):
    title("⠂ Claude Code")
    status("working")
    log("user", prompt)
    time.sleep(0.3)
    out("⏺ Let me check.\r\n")
    log("assistant", [{"type": "text", "text": "Let me check."}])
    time.sleep(0.3)
    log("assistant", [{"type": "tool_use", "id": "toolu_todo", "name": "TodoWrite",
                       "input": {"todos": [{"content": "Say hi", "status": "in_progress", "activeForm": "Saying hi"}]}}])
    log("user", [{"type": "tool_result", "tool_use_id": "toolu_todo", "content": "ok"}])
    tool_id = f"toolu_{n}"
    log("assistant", [{"type": "tool_use", "id": tool_id, "name": "Bash", "input": {"command": "echo hi", "description": "Say hi"}}])
    ok = approve() if "approve" in prompt else True
    if ok:
        out("⏺ Bash(echo hi)\r\n  ⎿  hi\r\n")
        log("user", [{"type": "tool_result", "tool_use_id": tool_id, "content": "hi", "is_error": False}])
    else:
        log("user", [{"type": "tool_result", "tool_use_id": tool_id, "content": "The user doesn't want to proceed with this tool use.", "is_error": True}])
    time.sleep(0.3)
    final = f"done: {prompt}"
    out(f"⏺ {final}\r\n")
    log("assistant", [{"type": "text", "text": final}])
    title("✳ Claude Code")
    status("done")
    status("idle")


def main():
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd)
    tty.setraw(fd)
    out("\x1b[?2004h")
    title("✳ Claude Code")
    status("idle")
    try:
        out("✻ Welcome to fake Claude Code\r\n> ")
        buf, pasting = "", False
        while True:
            k = read_key()
            if k is None:
                continue
            i = 0
            while i < len(k):
                if k.startswith("\x1b[200~", i):
                    pasting, i = True, i + 6
                    continue
                if k.startswith("\x1b[201~", i):
                    pasting, i = False, i + 6
                    continue
                c = k[i]
                i += 1
                if c in "\x03\x04":
                    return
                if c in "\r\n" and not pasting:
                    prompt, buf = buf, ""
                    out("\r\n")
                    if prompt.strip():
                        run_turn(prompt)
                    out("> ")
                elif c != "\x1b":
                    buf += c
                    out(c.replace("\n", "\r\n"))
    finally:
        out("\x1b[?2004l")
        termios.tcsetattr(fd, termios.TCSADRAIN, old)


if __name__ == "__main__":
    main()