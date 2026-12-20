#!/usr/bin/env python3
"""A stand-in coding agent for hc-based e2e tests.

It reports its lifecycle with OSC 7501, which is how hc knows working/blocked/done:
  startup -> idle
  each turn -> working, then done, then idle
  approval prompts -> blocked (kind=permission)

Behaviour is keyed off words in the prompt:
  approve  -> shows an approval dialog; enter approves, esc denies
  slow     -> works for ~4s; esc interrupts
  anything -> answers "echo: <prompt>"
"""

import json
import os
import select
import sys
import termios
import time
import tty

STATUS = "⠋ Thinking… (esc to cancel)"


def out(s):
    sys.stdout.write(s)
    sys.stdout.flush()


def status(state, kind=None):
    seq = f"\x1b]7501;state={state}"
    if kind:
        seq += f":kind={kind}"
    out(seq + ":app=fake-agent\x07")


def read_key(timeout=None):
    r, _, _ = select.select([sys.stdin], [], [], timeout)
    if not r:
        return None
    return os.read(sys.stdin.fileno(), 4096).decode(errors="replace")


def status_on():
    out(STATUS)


def status_off():
    out("\r\x1b[2K")


def say(line):
    status_off()
    out(line + "\r\n")
    status_on()


def ask_approval():
    status_off()
    status("blocked", "permission")
    box = ["╭──────────────────────────────────╮",
           "│ Allow execution of: fake_tool?   │",
           "│ enter = yes, esc = no            │",
           "╰──────────────────────────────────╯"]
    out("\r\n".join(box) + "\r\n")
    while True:
        k = read_key()
        if k is None:
            continue
        if "\r" in k or "\n" in k:
            ok = True
            break
        if k.startswith("\x1b"):
            ok = False
            break
    out(f"\x1b[{len(box)}A\r\x1b[J")  # the dialog goes away once answered
    status("working")
    status_on()
    return ok


def run_turn(prompt):
    status("working")
    status_on()
    time.sleep(0.4)
    if "approve" in prompt:
        say("tool approved" if ask_approval() else "tool denied")
        time.sleep(0.4)
    if "slow" in prompt:
        for _ in range(20):
            k = read_key(0.2)
            if k and k.startswith("\x1b"):
                status_off()
                out("interrupted\r\n")
                status("done")
                status("idle")
                return
    say(f"echo: {prompt}")
    time.sleep(0.3)
    status_off()
    out("all done\r\n")
    status("done")
    status("idle")


def record_launch():
    # what the agent was started with, for tests: $HOME/fake-agent-<terminal>.json
    term = os.environ.get("HC_TERMINAL_ID") or str(os.getpid())
    with open(os.path.join(os.environ["HOME"], f"fake-agent-{term}.json"), "w") as f:
        json.dump({"argv": sys.argv[1:], "env": dict(os.environ)}, f)


def main():
    record_launch()
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd)
    tty.setraw(fd)
    out("\x1b[?2004h")  # bracketed paste, like real TUIs
    status("idle")
    try:
        out("fake agent ready\r\n> ")
        buf = ""
        pasting = False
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
                    if prompt.strip() == "/quit":
                        return
                    if prompt.strip():
                        run_turn(prompt)
                    out("> ")
                elif c == "\x1b":
                    if k == "\x1b":  # a bare esc at the idle prompt: nothing should send one
                        out("(stray esc)\r\n> ")
                else:
                    buf += c
                    out(c.replace("\n", "\r\n"))
    finally:
        out("\x1b[?2004l")
        termios.tcsetattr(fd, termios.TCSADRAIN, old)


if __name__ == "__main__":
    main()