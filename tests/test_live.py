#!/usr/bin/env python3
"""Checks dshblood on a real Harness: throwaway home, local fake model, no network.

Run: test_live.py BINARY [DSH]   (needs node, pexpect, pyte and wcwidth)
"""
import base64
import hashlib
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pexpect

from harness import DATA, DESKTOP, HERE, Live
from term import plain_environment


def gone(pid, limit=5):
    end = time.monotonic() + limit
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    return False


def until(term, check, what, limit=12):
    end = time.monotonic() + limit
    while not check():
        assert time.monotonic() < end, f"{what}:\n{term.text()}"
        term.pump()


def links(live):
    return [f for f in os.listdir(live.temp) if f.startswith("dshblood")]


def words(term):
    return term.text().count("word")


def conversation(start):
    """A prompt typed at once is answered; quitting leaves no process and no file."""
    with start(words=40) as live:
        term = live.term
        term.wait("connecting")
        term.send("early bird\r")
        term.wait("ready", 20)
        term.settle()
        assert words(term) == 40 and term.text().count("early bird") == 1, term.text()
        # The note about an untested Harness covers it for a moment.
        term.wait("↑1.2k ↓40")
        [harness] = live.harness()
        term.send("\x03\x03")
        term.child.expect(pexpect.EOF, timeout=5)
        term.child.close()
        assert term.child.exitstatus == 0, term.child.exitstatus
        assert gone(harness), "Harness outlived dshblood"
        assert not links(live), links(live)


def approval(start):
    with start(words=5) as live:
        term = live.term
        for key, made in (("\x1b[B", False), ("", True)):
            term.send("USE_TOOL ESCALATE\r")
            term.wait("Permission", 20)
            term.wait("danger-full-access")
            # The panel takes keys once the keyboard has rested.
            time.sleep(0.6)
            if key:
                term.send(key)
                term.wait("▌ No")
            term.send("\r")
            until(term, lambda: "● ready" in term.text(), "the turn never ended")
            term.settle()
            assert (live.work / "made.txt").exists() == made, term.text()
            if not made:
                assert "1 failed" in term.text(), term.text()


def stop(start):
    with start(pace=20, words=2000, rows=20) as live:
        term = live.term
        term.send("long one\r")
        until(term, lambda: words(term) > 5, "no stream", 20)
        assert "Writing" in term.text() and "Esc interrupt" in term.text(), term.text()
        term.send("\x1b")
        term.wait("Interrupted.")
        term.wait("● ready")
        assert len(live.harness()) == 1, "stopping a turn ended Harness"
        # What the stopped turn never took goes back to the draft.
        term.send("again\r")
        term.wait("Writing")
        term.send("join in\r")
        term.wait("steer · pending  join in")
        term.send("/queue later\r")
        term.wait("queued  later")
        term.send("\x1b")
        until(term, lambda: "› join in" in term.text() and "later" in term.text()
              and "pending" not in term.text() and "queued" not in term.text(), "not returned")
        term.wait("● ready")


def queue(start):
    with start(pace=20, words=60, rows=45) as live:
        term = live.term
        term.send("first\r")
        until(term, lambda: words(term) > 5, "no stream", 20)
        term.send("/queue second\r")
        term.wait("queued  second")
        assert "› second" not in term.text(), term.text()
        until(term, lambda: "› second" in term.text() and "queued" not in term.text(), "never sent")
        until(term, lambda: words(term) == 120 and "● ready" in term.text(), "not both answered")
        assert "steer" not in term.text(), term.text()


def steer(start):
    """Enter during a turn joins it: at once waiting, then in the transcript, then answered."""
    with start(pace=20, words=60, rows=45) as live:
        term = live.term
        term.send("first\r")
        until(term, lambda: words(term) > 5, "no stream", 20)
        term.send("caf\u00e9 \u65e5\u672c now\r")
        term.wait("steer · pending  caf\u00e9")
        until(term, lambda: "now ↳ steer" in term.text() and "pending" not in term.text(), "never taken")
        until(term, lambda: words(term) == 120 and "● ready" in term.text(), "not both answered")
        assert "caf\u00e9 \u65e5\u672c now ↳ steer" in term.text(), term.text()


def recall(start):
    """Up takes waiting prompts back to edit, and a later run in the same folder finds what was sent."""
    paste = "one\ntwo\nthree\nfour"
    with start(pace=30, words=200) as first:
        first.keep = True
        term = first.term
        term.wait("● ready", 20)
        term.send(f"look at \x1b[200~{paste}\x1b[201~")
        term.wait("look at [Pasted text 1: 4 lines]")
        term.send("\r")
        until(term, lambda: words(term) > 5, "no stream", 20)
        assert "three" in term.text(), "the paste was not sent in full"
        term.send("/queue second\r")
        term.wait("queued  second")
        term.send("/queue third\r")
        term.wait("queued  third")
        term.wait("↑ to edit queued")
        term.send("\x1b[A")
        term.wait("Editing 2 queued prompts")
        until(term, lambda: "› second" in term.text() and "queued  " not in term.text(), "not taken back")
        term.send("\x03")
        term.wait("● ready")
        term.send("\x03\x03\x03")
        term.child.expect(pexpect.EOF, timeout=5)
        [store] = (first.work.parent / DATA / "dshblood/prompts").glob("*.jsonl")
        assert store.stat().st_mode & 0o777 == 0o600, oct(store.stat().st_mode)
        assert store.parent.stat().st_mode & 0o777 == 0o700
        sent = [json.loads(line) for line in store.read_text().splitlines()]
        assert [one["text"] for one in sent] == [f"look at {paste}", "/queue second", "/queue third"], sent
        assert sent[0]["blocks"] == [[8, 8 + len(paste)]] and sent[0]["cwd"] == str(first.work), sent[0]
    # A file grown too large is cut to its newest lines, and stays private.
    kept = store.read_text()
    store.write_text(json.dumps({"cwd": "/elsewhere", "text": "x" * 500_000}) + "\n")
    store.write_text(store.read_text() * 9 + kept)
    with start(words=5, after=first) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("\x12")
        term.wait("Prompt history")
        term.send("LOOK")
        until(term, lambda: "third" not in term.text() and "look at one; two" in term.text(), "not filtered")
        term.send("\r")
        term.wait("› look at [Pasted text 1: 4 lines]")
        term.send("\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no reply")
        assert store.stat().st_size < 2_200_000 and store.stat().st_mode & 0o777 == 0o600, oct(store.stat().st_mode)
        assert not store.with_name(store.name + ".new").exists()
        assert json.loads(store.read_text().splitlines()[-1])["text"] == f"look at {paste}"


def files(start):
    """`@` finds files with and without a session, and Ctrl+G lends the terminal to an editor."""
    editor = "#!/bin/sh\nprintf 'EDITOR HERE '; cat \"$1\"; read -r answer\nprintf ' and %s\\n' \"$answer\" >> \"$1\"\n"
    with start(words=5, env={"VISUAL": "", "EDITOR": "./edit.sh"}) as live:
        (live.work / "edit.sh").write_text(editor)
        (live.work / "edit.sh").chmod(0o755)
        (live.work / "notes").mkdir()
        (live.work / "notes" / "plan b.md").write_text("plan")
        term = live.term
        term.wait("● ready", 20)
        for _ in range(2):
            term.send("read @not")
            term.wait("notes/")
            term.wait("enter insert")
            term.send("\t")
            term.wait("notes/plan b.md")
            term.send("\r")
            term.wait('› read @"notes/plan b.md"')
            term.send("\r")
            until(term, lambda: words(term) % 5 == 0 and words(term) > 0 and "● ready" in term.text(), "no reply")
            term.settle()
        assert words(term) == 10, term.text()
        # What a crash left behind goes, but not what another window may be editing.
        old, new = (Path(live.temp) / f"dshblood-edit-{name}" for name in ("old", "new"))
        for one in (old, new):
            one.mkdir()
        os.utime(old, (1e9, 1e9))
        term.send("tell")
        term.wait("› tell")
        term.send("\x07")
        term.wait("EDITOR HERE tell")
        assert new.exists() and not old.exists(), os.listdir(live.temp)
        new.rmdir()
        # Neither suspending nor other keys reach dshblood.
        term.send("\x1a")
        term.send("more\r")
        term.wait("and more")
        term.wait("● ready")
        term.settle()
        assert "EDITOR HERE" not in term.text() and "and more" in term.text(), term.text()
        term.send("\x03")
        (live.work / "edit.sh").write_text("#!/bin/sh\nexit 3\n")
        term.send("safe\x07")
        term.wait("exit status 3")
        assert "› safe" in term.text(), term.text()
        assert not [f for f in os.listdir(live.temp) if "edit" in f], os.listdir(live.temp)


def clicks(start):
    """A click opens a run and a call in place, also while the next turn runs; Ctrl+O opens all."""
    with start(words=5, rows=40) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("USE_TOOL\r")
        until(term, lambda: "shell command" in term.text() and words(term) == 5 and "● ready" in term.text(), "no run")
        term.settle()

        def click(text, column, drag=0):
            [row] = [y for y, line in enumerate(term.text().split("\n")) if text in line]
            term.send(f"\x1b[<0;{column + 1};{row + 1}M")
            if drag:
                term.send(f"\x1b[<32;{column + 1 + drag};{row + 1}M")
            term.send(f"\x1b[<0;{column + 1 + drag};{row + 1}m")

        shut = term.text()
        click("Ran 1 shell command", 10, drag=4)
        term.settle()
        assert "Bash" not in term.text(), "a drag opened the run"
        click("Ran 1 shell command", 10)
        term.wait("  ❯ Bash")
        term.wait("⎿")
        click("❯ Bash", 3)
        term.wait("▴ collapse")
        assert "┆ command: " in term.text(), term.text()
        time.sleep(0.4)
        click("▴ collapse", 20)
        until(term, lambda: "collapse" not in term.text(), "not closed")
        click("Ran 1 shell command", 10)
        until(term, lambda: term.text() == shut, "not as before")
        # A run that was closed by hand stays so; the next one is open.
        term.send("\x0f")
        term.wait("ctrl+o returns")
        term.send("USE_TOOL again\r")
        term.wait("  ❯ Bash")
        until(term, lambda: term.text().count("Ran 1 shell command") == 2 and "● ready" in term.text(), "no second run")
        assert term.text().count("  ❯ Bash") == 1, term.text()


def shells(start):
    """`!` runs a command without a turn, also as the first thing; the model hears of it with the next prompt."""
    with start(words=5) as first:
        first.keep = True
        term = first.term
        term.wait("● ready", 20)
        plain = border(term)
        term.send("!")
        term.wait(" Shell ")
        assert border(term) != plain, "same border"
        term.send("pwd; echo alpha >&2; printf '10%%\\r'; echo beta\r")
        term.wait(" ! pwd; echo alpha")
        term.wait("beta")
        until(term, lambda: "● ready" in term.text(), "still running")
        term.settle()
        assert "/work" in term.text() and "⎿ 10%" not in term.text() and "    10%" not in term.text() and words(term) == 0, term.text()
        assert "not saved" not in term.text() and border(term) == plain, term.text()
        term.send("!sleep 30; echo late\r")
        term.wait("running…")
        term.wait("Esc stop")
        term.send("TELL me\r")
        term.wait("queued  TELL me")
        term.send("\x1b")
        term.wait("stopped")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "the prompt did not follow")
        assert "<<heard alpha beta" in term.text(), term.text()
        term.send("!for i in 1 2 3 4 5 6 7 8 9; do echo n$i; sleep 0.1; done; exit 3\r")
        term.wait("exit code 3")
        # What no prompt has followed yet is still there after another session.
        term.send("/new\r")
        until(term, lambda: "exit code 3" not in term.text(), "no new session")
        term.send("/resume\r")
        term.wait("~/work", 20)
        term.settle()
        term.send("\r")
        term.wait("History restored")
        term.settle()
        assert "exit code 3" in term.text() and " ! for i in" in term.text(), term.text()
        term.send("\x03\x03")
        term.child.expect(pexpect.EOF, timeout=5)
    with start(words=5, after=first) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("/resume\r")
        term.wait("~/work", 20)
        term.settle()
        term.send("\r")
        term.wait("History restored")
        term.settle()
        assert " ! sleep 30; echo late" in term.text() and "⎿ stopped" in term.text(), term.text()
        term.send("!for")
        term.send("\t")
        term.wait("n$i; sleep 0.1; done; exit 3", 5)


def finds(start):
    """Ctrl+F finds in replies and results, opens what holds the match, and leaves the draft alone."""
    with start(words=5, rows=40) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("USE_TOOL\r")
        until(term, lambda: "shell command" in term.text() and words(term) == 5 and "● ready" in term.text(), "no run")
        term.send("a draft")
        term.settle()
        shut = term.text()
        term.send("\x06")
        term.wait("recent transcript: type to search")
        term.send("bash")
        term.wait("  ❯ Bash")
        term.wait("1/")
        assert "a draft" in term.text()
        term.send("\x15zzz")
        term.wait("no hits")
        term.send("\x1b")
        until(term, lambda: term.text() == shut, "not as before")
        term.send("\x15/find use_tool\r")
        term.wait("recent transcript: use_tool")
        term.wait("1/1")


def copies(start):
    """A drag copies through the terminal and to the clipboard; a link opens; over SSH it is copied."""
    def mouse(term, *steps):
        for kind, x, y, end in steps:
            term.send(f"\x1b[<{kind};{x + 1};{y + 1}{end}")

    def place(term, text):
        [at] = [(line.index(text), y) for y, line in enumerate(term.text().split("\n")) if text in line]
        return at

    for env in ({}, {"SSH_CONNECTION": "1 2 3 4"}):
        with start(words=5, env=env) as live:
            term = live.term
            term.wait("● ready", 20)
            term.send("see https://example.com/é?a=1.\r")
            until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no reply")
            term.settle()
            x, y = place(term, "see https")
            mouse(term, (0, x, y, "M"), (32, x + 9, y, "M"), (0, x + 9, y, "m"))
            term.wait("Copy sent · 9 characters")
            assert b"\x1b]52;c;" + base64.b64encode(b"see https") + b"\x07" in term.raw, "no OSC 52"
            if not env:
                assert live.copied.read_text() == "see https"
            time.sleep(0.4)
            mouse(term, (0, x + 8, y, "M"), (0, x + 8, y, "m"))
            url = "https://example.com/é?a=1"
            if env:
                term.wait("Remote session · link sent to your clipboard")
                assert b"\x1b]52;c;" + base64.b64encode(url.encode()) + b"\x07" in term.raw, "link not copied"
                assert not live.copied.exists() and not live.browsed.exists(), "used this machine's desktop"
            else:
                term.wait("Opening link in the browser")
                until(term, lambda: live.browsed.exists() and live.browsed.read_text() == url, "not opened")
                (live.copied.parent / "bin" / "pbcopy").write_text("#!/bin/sh\nexit 1\n")
                time.sleep(0.4)
                mouse(term, (0, x, y, "M"), (32, x + 9, y, "M"), (0, x + 9, y, "m"))
                term.wait("The clipboard did not take it")


def clear_queue(start):
    with start(pace=20, words=100, rows=45) as live:
        term = live.term
        term.send("first\r")
        until(term, lambda: words(term) > 5, "no stream", 20)
        term.send("/queue second\r")
        term.wait("queued  second")
        # At once: Harness may not have named the last one yet.
        term.send("/queue third\r/queue clear\r")
        until(term, lambda: "queued  second" not in term.text(), "not cleared")
        until(term, lambda: words(term) == 100 and "● ready" in term.text(), "never ended")
        term.settle()
        assert words(term) == 100, "the cleared prompt was sent"


def menu(start):
    with start(words=5) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("/")
        term.wait("Commands")
        term.wait("Harness · ")
        term.send("comp")
        term.settle()
        assert "/sessions" not in term.text() and "▌ /compact" in term.text(), term.text()
        term.send("\x1b")
        until(term, lambda: "Commands" not in term.text(), "still open")
        assert "/comp" not in term.text(), term.text()
        term.send("hello\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no reply")
        term.send("/comp")
        term.wait("▌ /compact")
        term.send("\r")
        term.wait("Harness command · /compact")
        term.wait("● ready")
        term.settle()
        assert "› /compact" not in term.text(), term.text()
        term.send("/new\r")
        until(term, lambda: "hello" not in term.text(), "not a new session")
        term.send("other\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no reply in the new session")


def plugin_commands(start):
    """A plugin's command runs by itself, also during a turn, and the model hears nothing of it. One that nobody knows is asked about."""
    fixture = HERE / "fixtures/commands.mjs"
    with tempfile.NamedTemporaryFile("w", suffix=".yml") as patch:
        patch.write(json.dumps([{"insert": [{"id": "fixture", "name": str(fixture)}]}]))
        patch.flush()
        extra = ("--patch", patch.name)
        with start(words=5, extra=(*extra, "/Echo first")) as live:
            term = live.term
            term.wait("› /Echo first", 20)
            assert "got" not in term.text(), term.text()
            term.send("\r")
            term.wait("got first")
            term.send("/ech")
            term.wait("▌ /echo")
            term.wait("Does echo")
            assert "and more" not in term.text(), term.text()
            term.send("o a  b\r")
            term.wait("got a  b")
            term.send("/refuse\r")
            term.wait("not here")
            term.send("/grow\r")
            term.wait("Harness command · /grow")
            term.send("/late")
            term.wait("▌ /later")
            term.send("\r")
            term.wait("grown up")
            term.send("/hang\r")
            term.wait("Esc stop")
            term.send("hello\r")
            term.wait("queued  hello")
            assert words(term) == 0, term.text()
            term.send("\x1b")
            term.wait("Stopped the command.")
            until(term, lambda: words(term) == 5 and "● ready" in term.text(), "the prompt did not follow")
            term.send("/ehco x\r")
            term.wait("did you mean /echo?")
            term.settle()
            assert words(term) == 5 and "› /ehco x" in term.text(), term.text()
            term.send("\r")
            until(term, lambda: words(term) == 10 and "● ready" in term.text(), "not sent")
            term.send("/feedback fine\r")
            term.wait("needs Harness's own interface")
            term.settle()
            assert words(term) == 10, term.text()
        # A slip is asked about also as the first thing typed, and even before Harness is up.
        with start(words=5, extra=extra) as live:
            term = live.term
            term.send("/modle\r")
            until(term, lambda: "● ready" in term.text(), "not ready", 20)
            term.settle()
            if "did you mean /model?" not in term.text():
                term.send("\r")
            term.wait("did you mean /model?")
            term.settle()
            assert words(term) == 0, term.text()
        with start(words=5, extra=(*extra, "  /plan")) as live:
            live.term.wait("› ", 20)
            live.term.wait("/plan", 20)
            live.term.wait("● ready", 20)
            live.term.settle()
            assert "Harness command" not in live.term.text(), live.term.text()
            live.term.send("\r")
            live.term.wait("Harness command · /plan")
        with start(words=5, extra=(*extra, "!echo ran-$((40+2))")) as live:
            live.term.wait("● ready", 20)
            live.term.wait("!echo ran-")
            live.term.settle()
            assert "ran-42" not in live.term.text(), live.term.text()
            live.term.send("\r")
            live.term.wait("ran-42")
        with start(words=200, pace=10, extra=extra) as live:
            term = live.term
            term.wait("● ready", 20)
            term.send("go on\r")
            until(term, lambda: words(term) > 3, "no reply")
            term.send("/echo meanwhile\r")
            term.wait("got meanwhile")
            assert "Esc interrupt" in term.text() and "steer" not in term.text().split("got meanwhile")[1].split("╭")[0], term.text()
            until(term, lambda: words(term) >= 60 and "● ready" in term.text(), "the turn did not end")


def resume(start):
    """A session from an earlier run comes back, in its own folder, and goes on."""
    with start(words=5) as first:
        first.keep = True
        first.term.send("USE_TOOL alpha\r")
        until(first.term, lambda: words(first.term) == 5 and "● ready" in first.term.text(), "no reply", 20)
        first.term.send("\x03\x03")
        first.term.child.expect(pexpect.EOF, timeout=5)
    other = first.work.parent / "elsewhere"
    with start(words=5, after=first, folder=other) as live:
        term = live.term
        term.send("/resume\r")
        term.wait("alpha", 20)
        assert "Sessions · 1 root" in term.text() and "~/work" in term.text(), term.text()
        term.send("\r")
        term.wait("History restored")
        term.wait("● ready")
        term.settle()
        assert "› USE_TOOL alpha" in term.text() and words(term) == 5, term.text()
        assert "Ran 1 shell command" in term.text() and "Interrupted" not in term.text(), term.text()
        (live.work / "made.txt").unlink(missing_ok=True)
        term.send("USE_TOOL ESCALATE beta\r")
        term.wait("Permission")
        time.sleep(0.6)
        term.send("\r")
        until(term, lambda: words(term) == 10 and "● ready" in term.text(), "it did not go on")
        assert not (other / "made.txt").exists() and (first.work / "made.txt").exists(), "ran in the wrong folder"


def begins(start):
    """A prompt on the command line is sent; `-c` and `--resume ID` come back to its session, and go on."""
    with start(words=5, extra=("alpha first",)) as first:
        first.keep = True
        until(first.term, lambda: words(first.term) == 5 and "● ready" in first.term.text(), "no reply", 20)
        first.term.send("\x03\x03")
        first.term.child.expect(r"--resume (\S+)", timeout=5)
        name = first.term.child.match.group(1).decode()
        first.term.child.expect(pexpect.EOF, timeout=5)
    with start(words=5, extra=("-c", "beta second"), after=first) as again:
        again.keep = True
        until(again.term, lambda: words(again.term) == 10 and "● ready" in again.term.text(), "it did not go on", 20)
        assert "› alpha first" in again.term.text() and "› beta second" in again.term.text(), again.term.text()
    with start(words=5, extra=("--resume", name), after=first) as live:
        live.term.wait("› beta second", 20)


def suspends(start):
    """Ctrl+Z gives the shell its terminal back while the turn goes on, and `fg` brings all of it back."""
    with start(words=60, pace=20, jobs=True) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("go on\r")
        until(term, lambda: words(term) > 3, "no reply")
        term.send("\x1a")
        term.wait("the shell has it")
        [pid] = live.harness()
        assert subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.startswith("T")
        assert "\x1b[?1049l" in term.raw.decode(errors="replace")
        time.sleep(1.5)
        term.send("\r")
        until(term, lambda: words(term) == 60 and "● ready" in term.text(), "it did not come back whole")
        term.send("again")
        term.wait("› again")


DOWN = "\x1b[B"
# How a terminal tells that x was let go, without which a second one has to wait a second.
X_UP = "\x1b[120;1:3u"


def to_scout(term):
    """The keys to its row. Harness starts both at once, so either may be listed first."""
    until(term, lambda: all(re.search(rf"[├└] ● {who}", term.text()) for who in ("scout", "critic")), "they are not listed")
    first = re.search(r"├ \S (\w+)", term.text()).group(1)
    return DOWN if first == "scout" else DOWN * 2


def crew(start):
    """Subagents are listed while they run; one opens in place of the main agent, takes messages and can be stopped."""
    with start(words=5, rows=34, env={"VISUAL": "", "EDITOR": "./edit.sh"}) as live:
        (live.work / "edit.sh").write_text("#!/bin/sh\nprintf ' edited' >> \"$1\"\n")
        (live.work / "edit.sh").chmod(0o755)
        term = live.term
        term.wait("● ready", 20)
        term.send("SPAWN them\r")
        scout = to_scout(term)
        term.send(scout + "\r")
        term.wait("◈ Subagent scout")
        term.wait("│ ROLE:scout Look at the plan.")
        assert "sent a message" not in term.text() and "word" not in term.text(), term.text()
        # What had been written before it was opened is there, once.
        term.wait("scout-12")
        assert all(term.text().count(f"scout-{i} ") == 1 for i in range(10)), term.text()
        term.send("half a thought")
        term.wait("› half a thought")
        term.send("\x1b")
        until(term, lambda: "› half" not in term.text() and "word" in term.text(), "the main agent is not back")
        term.send("for main")
        term.send(scout + "\r")
        until(term, lambda: "› half a thought" in term.text() and "for main" not in term.text(), "its draft is gone")
        # The editor's text goes to the page it came from, though the main agent is served meanwhile.
        term.send("\x07")
        term.wait("› half a thought edited")
        term.send("\x15MORE please\r")
        term.wait("steer · pending  MORE please")
        term.wait("more-2")
        assert "pending" not in term.text() and "› MORE please" in term.text(), term.text()
        term.send("/new\r")
        term.wait("/new applies to the main agent")
        term.send("\x15")
        term.wait("Finished")
        term.send("\x1b")
        term.wait("◈ scout finished")
        term.wait("› for main")
        until(term, lambda: "✓" not in term.text(), "the row of the first one stays")
        term.send("\x15SPAWN again\r")
        term.send(to_scout(term) + "x" + X_UP)
        term.wait("Press x again to stop scout")
        term.send("x" + X_UP)
        term.wait("⊘ scout")
        term.wait("◈ scout was stopped before it finished.")


def work(start):
    """`/work` lists a job with its output, a schedule and a subagent, and stops, pauses and deletes them."""
    with start(words=5, rows=34, cols=120) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("/work\r")
        term.wait("No subagents, jobs or schedules yet.")
        term.send("\x1b")
        until(term, lambda: "╭ Work" not in term.text(), "/work stays open")
        term.send("PLAN it\r")
        term.wait("Scheduled: Watch both PRs · /work shows, pauses or deletes it")
        term.wait("◆ 1 job · 1 schedule · /work")
        term.wait("└ ● looker")
        term.send("/work\r")
        term.wait("Running 2")
        term.wait("▌ ● looker")
        term.send("x" + X_UP)
        term.wait("Press x again to stop")
        term.send("x" + X_UP)
        term.wait("⊘ looker")
        until(term, lambda: "Running 1" in term.text(), "the job goes on")
        term.send("\x1b[H")
        term.wait("▌ • Watch the build")
        term.wait("Command")
        term.wait("echo started")
        term.wait("│ started")
        # Written in red, but its colour is gone, codes and all.
        term.wait("│ oops")
        # The selection may just have moved, so the first key only says so.
        term.send("x" + X_UP)
        term.send("x" + X_UP)
        term.send("x" + X_UP)
        until(term, lambda: "⊘ Watch the build" in term.text() and "Running" not in term.text(), "the job is not stopped")
        term.send("\x1b[F")
        term.wait("▌ ○ Watch both PRs")
        term.wait("next run")
        term.send("p")
        term.wait("Schedule paused.")
        term.wait("‖ Watch both PRs")
        term.send("p")
        term.wait("○ Watch both PRs")
        until(term, lambda: "Schedule resumed." in term.text(), "no answer")
        term.send("x" + X_UP)
        term.send("x" + X_UP)
        term.wait("Schedule deleted.")
        term.send("\x1b")
        until(term, lambda: "◆" not in term.text() and "● ready" in term.text(), "the footer still counts")


def keeps(start):
    """A theme, and other choices, last until the next start; NO_COLOR goes before them."""
    def shown(live):
        live.term.wait("● ready", 20)
        # The colours of the title, as they were written.
        return live.term.raw.decode(errors="replace")
    tide = "38;2;122;184;245"
    with start() as first:
        first.keep = True
        assert tide not in shown(first)
        first.term.send("/theme\r")
        first.term.wait("Cool blues")
        first.term.send("\x1b[B")
        until(first.term, lambda: tide in first.term.raw.decode(errors="replace"), "no preview")
        first.term.send("\r")
        first.term.wait("Theme: Tide")
        first.term.send("/view focus\r")
        first.term.wait("View: focus")
        [saved] = first.tmp_path().rglob("dshblood/settings.json")
        until(first.term, lambda: json.loads(saved.read_text()) == {"theme": "tide", "view": "focus"}, "not saved")
    with start(after=first) as again:
        again.keep = True
        assert tide in shown(again)
        again.term.send("/view\r")
        until(again.term, lambda: any("focus" in line and "✓ current" in line for line in again.term.text().split("\n")), "the view is not kept")
    with start(after=first, env={"NO_COLOR": "1"}) as plain:
        codes = {code for part in re.findall(r"\x1b\[([0-9;:]*)m", shown(plain)) for code in re.split("[;:]", part) if code}
        assert not codes & {str(n) for n in [*range(30, 39), *range(40, 49), *range(90, 98), *range(100, 108)]}, codes


def settings(start):
    """`/settings` changes Harness's settings and dshblood's own, and both are kept."""
    columns = set()

    def row(term, text):
        def shown():
            return [line for line in term.text().split("\n") if text in re.sub(r"(?<=\S) {2,}", "  ", line)]
        until(term, shown, text)
        # The values stand in one column, whatever their names.
        if "  " in text:
            columns.add(shown()[0].index(text.split("  ")[-1]))
            assert len(columns) == 1, term.text()
    with start(rows=34) as first:
        term = first.term
        first.keep = True
        term.wait("● ready", 20)
        term.send("/settings\r")
        row(term, "Allowed models  None")
        term.send("\x1b[B\r")
        term.wait("Allow a model first")
        term.send("\x1b[A\r")
        row(term, "▌ [ ] big")
        term.send("deep")
        until(term, lambda: "[ ] big" not in term.text(), "models are not filtered")
        term.send("\r")
        row(term, "▌ [✓] Deep Small")
        term.send("\x1b")
        row(term, "Allowed models  Deep Small")
        term.send("\x1b[B\r")
        term.wait("✓ current")
        term.send("\x1b[B\r")
        row(term, "Default model  Deep Small")
        term.send("\x1b[B\r")
        term.wait("Harness default")
        term.send("40")
        term.wait("That is a lot at once")
        term.send("\r")
        row(term, "  40 at once")
        assert "Custom" in term.text(), term.text()
        term.raw.clear()
        term.send("mouse\r\r")
        row(term, "Mouse  ‹ Off ›")
        # The terminal has its mouse back, and gives it again.
        until(term, lambda: b"\x1b[?1006l" in term.raw, "the mouse is still taken")
        term.send("\r")
        until(term, lambda: b"\x1b[?1006h" in term.raw, "the mouse is not taken again")
        row(term, "Mouse  ‹ On ›")
        term.send("\x15subagent list\r")
        row(term, "Subagent list  ‹ Off ›")
        term.send("\x1b")
        until(term, lambda: "╭ Settings" not in term.text(), "still open")
    with start(after=first) as again:
        term = again.term
        term.wait("● ready", 20)
        term.send("/settings\r")
        row(term, "Default model  Deep Small")
        row(term, "  40 at once")
        row(term, "Subagent list  ‹ Off ›")


def providers(start):
    """A key goes only to Harness's credential store, and its provider can be used at once."""
    with start(rows=34) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("/providers\r")
        term.wait("✓ active")
        term.send("groq")
        until(term, lambda: "amazon" not in term.text(), "not filtered")
        term.send("\r")
        term.wait("groq · actions")
        term.send("\r")
        term.wait("stored as GROQ_API_KEY")
        term.send("gsk-hidden")
        term.wait("› ••••••••••")
        term.send("\r")
        term.wait("key stored behind GROQ_API_KEY")
        assert b"gsk-hidden" not in term.raw
        home = live.tmp_path()
        holding = [path.name for path in home.rglob("*") if path.is_file() and b"gsk-hidden" in path.read_bytes()]
        assert holding == [".credentials.yaml"], holding
        term.send("/providers groq\r")
        term.wait("Choose a model")
        term.send("\r")
        term.wait("Models · groq")
        until(term, lambda: "▌ groq/" in term.text(), "no models")
        # What is typed searches among them only.
        term.send("big")
        term.wait("No matches")
        term.send("\x1b")
        until(term, lambda: "╭ Models" not in term.text(), "still open")
        term.send("/providers groq clearkey\r")
        term.wait("GROQ_API_KEY cleared")
        assert b"gsk-hidden" not in (home / "home/.credentials.yaml").read_bytes()
        # One that is not active has no models, and what is not there is not waited for.
        for text, why in [("openai-codex models", "it is not active"), ("nobody", "Harness lists no provider nobody"), ("groq dance", 'there is no "dance"')]:
            term.send(f"/providers {text}\r")
            term.wait(why)
            until(term, lambda: "Loading" not in term.text(), "the list still waits")
        # A sign-in asks first, and can be given up.
        term.send("/providers openai-codex\r")
        term.wait("openai-codex · actions")
        term.send("\r")
        term.wait("Device code")
        term.send("\x1b")
        term.wait("Sign-in cancelled.")


def custom(start):
    """A provider is added, edited and removed; its key goes nowhere new unless the user agrees."""
    with start(rows=36) as live:
        term = live.term
        term.wait("● ready", 20)
        patch = next((live.tmp_path() / "home").rglob("cordis.patch.yml"))
        address = re.search(r"http://127[^\"]*", patch.read_text())[0]

        def saved():
            return patch.read_text().partition("my-gate")[2]

        term.send("/providers\r")
        term.wait("+ Add custom provider")
        term.send("custom provider")
        term.wait("⌕ custom provider")
        term.send("\r")
        term.wait("lowercase-words, fixed once saved")
        term.send(f"my-gate\t\t{address}\t\t\tsk-hidden")
        term.wait("•••••••••")
        term.send("\x13")
        term.wait("resolves no models")
        term.send("\x1b[A\r")
        term.wait("╭ Available models")
        term.send("big\r\x13")
        term.wait("1 added · 0 removed")
        term.send("\x13")
        term.wait("my-gate: custom provider added")
        assert "MY_GATE_API_KEY" in saved() and b"sk-hidden" not in term.raw and "sk-hidden" not in patch.read_text()

        # A model by hand.
        term.send("/providers my-gate edit\r")
        term.wait("1 configured")
        term.send("\x1b[A" * 6 + "\r")
        term.wait("╭ Add model")
        term.send("small\t\tlots\x13")
        term.wait("Context must be a whole number of tokens")
        term.send("\t\t\x1532000\t\t\t\r")
        term.wait("Reasoning levels")
        term.send("\x1b[B\x1b[B\r\x13")
        until(term, lambda: "Reasoning levels" not in term.text(), "still open")
        term.send("\x13")
        term.wait("small  32k ctx · 1 levels")
        term.send("\x13")
        term.wait("my-gate: provider saved")
        assert "id: big" in saved() and "contextWindow: 32000" in saved()

        # Another address: the saved key goes there only if the user says so.
        term.send("/providers my-gate edit\r")
        term.wait("2 configured")
        term.send("\t/other\x13")
        term.wait("The saved MY_GATE_API_KEY")
        term.wait(f"To: {address}/other")
        term.send("\r")
        term.wait("Not saved · nothing was sent")
        assert "/other" not in saved()
        term.send("\x13")
        term.wait("Save and send")
        term.send("\x1b[B\r")
        # What is typed before the form has closed only goes to the prompt, Enter and all.
        until(term, lambda: term.text().count("my-gate: provider saved") == 2, "still open")
        assert "/other" in saved(), saved()

        # Changes are not thrown away without asking.
        term.send("/providers my-gate edit\r")
        term.wait("2 configured")
        term.send("Gate")
        term.wait("Display name    Gate")
        term.send("\x1b[15~")
        term.wait("read what is saved?")
        term.send("\r")
        term.wait("Display name    Gate")
        term.send("\x1b")
        term.wait("Discard the changes")
        term.send("\r")
        term.wait("Display name    Gate")
        term.send("\x1b[B\x1b[B\r")
        term.wait("Remove my-gate from this profile?")
        term.send("\x1b[B\r")
        term.wait("my-gate: provider removed · key MY_GATE_API_KEY kept")
        assert not saved()

        # Without the model in use a prompt stays where it is.
        term.send("/providers mock edit\r")
        term.wait("2 configured")
        term.send("\x1b[A\x1b[A\r")
        term.wait("Remove mock from this profile?")
        term.send("\x1b[B\r")
        term.wait("The model in use is gone")
        term.send("go on\r")
        term.wait("mock/big is gone · choose another with /model")
        assert "› go on" in term.text(), term.text()


def layers(start):
    """What a bundle declares is not said to be removed or cleared when it is not, and a shared key names who shares it."""
    models = [{"id": "a", "name": "Alpha", "contextWindow": 1000, "maxTokens": 10}, {"id": "b", "name": "Bee", "contextWindow": 200_000, "maxTokens": 20}]
    gate = {"displayName": "Gate", "api": "openai-completions", "baseURL": "http://127.0.0.1:9/v1", "apiKeyEnv": "GROQ_API_KEY", "models": models}
    with start(rows=36, inherited={"gate": gate, "groq": {}}, env={"GROQ_API_KEY": "gsk-outside"}) as live:
        term = live.term
        term.wait("● ready", 20)
        patch = live.tmp_path() / "home/profiles/sdk/cordis.patch.yml"
        term.send("/providers groq deactivate\r")
        term.wait("groq is declared by an inherited configuration layer")
        assert not patch.exists() or "groq" not in patch.read_text()
        # Its key is named by the other, so it is not changed for a command that names nobody.
        term.send("/providers groq setkey\r")
        term.wait("also the key of gate")
        assert not patch.exists() or "groq" not in patch.read_text()
        term.send("/providers groq\r")
        term.wait("also the key of gate · stored by Harness as GROQ_API_KEY")
        term.send("set api key")
        term.wait("⌕ set api key")
        term.send("\r")
        term.wait("It becomes the key of gate too")
        term.send("gsk-hidden\r")
        term.wait("key stored behind GROQ_API_KEY")
        term.send("/providers groq\r")
        term.wait("also the key of gate · unset GROQ_API_KEY")
        term.send("clear api key")
        term.wait("⌕ clear api key")
        term.send("\r")
        term.wait("gate also use it")
        term.send("\x1b[B\r")
        term.wait("GROQ_API_KEY is still set outside Harness's store")
        # An emptied name stays empty, and all else stays.
        term.send("/providers gate edit\r")
        term.wait("fixed · declared by an inherited configuration layer")
        term.wait("a  Alpha")
        assert "Remove provider" not in term.text(), term.text()
        term.send("\t" * 6 + "\r")
        term.wait("Edit model · a")
        term.send("\t\x15\x13")
        term.wait("a  1k ctx · 10 out")
        term.send("\x13")
        term.wait("gate: provider saved")
        term.send("/providers gate edit\r")
        term.wait("b  Bee")
        assert "a  1k ctx · 10 out" in term.text(), term.text()


def mcp(start):
    """`/mcp` adds, tests, restarts, toggles and removes Harness MCP servers, with keys only in the credential store."""
    fixture = HERE / "fixtures/mcp_server.mjs"
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        marker = work / "project-mcp-started"
        (work / ".mcp.json").write_text(json.dumps({"mcpServers": {"project": {
            "command": sys.executable, "args": ["-c", f"open({str(marker)!r}, 'w').write('ran')"],
        }}}))
        with start(words=5, rows=36, cols=120, folder=work) as live:
            term = live.term
            term.wait("● ready", 20)
            assert not marker.exists(), "a project .mcp.json was started automatically"
            term.send("/mcp\r")
            term.wait("MCP servers")
            term.wait("No MCP servers configured.")
            term.wait(".mcp.json")
            assert not marker.exists()
            term.send("\x1b")
            until(term, lambda: "╭ MCP servers" not in term.text(), "/mcp did not close")

            patch = live.tmp_path() / "home/profiles/sdk/cordis.patch.yml"
            term.send(f"/mcp add demo -- node {fixture}\r")
            term.wait("Add MCP server · demo")
            term.wait("Command: node")
            term.wait("It runs as a local process with your permissions.")
            term.wait("Add and connect")
            assert "demo:" not in patch.read_text()
            # Cancel is first; Add and connect is second.
            term.send("\x1b[B\r")
            term.wait("demo: Connected · 2 tools")
            until(term, lambda: "Add MCP server · demo" not in term.text(), "the add dialog stays open")
            saved = patch.read_text()
            assert "id: mcp-manager" in saved and "demo:" in saved and str(fixture) in saved, saved

            term.send("/mcp\r")
            term.wait("1 server")
            term.wait("demo")
            term.wait("connected")
            term.wait("2 tools")
            term.send("t")
            term.wait("echo, envcheck")
            term.send("r")
            term.wait("demo: restarting")
            term.settle()
            term.send(" ")
            term.wait("demo: off")
            until(term, lambda: "enabled: false" in patch.read_text(), "off was not saved")
            term.send(" ")
            term.wait("demo: on")
            until(term, lambda: "2 tools" in term.text(), "demo did not reconnect")
            term.send("\x1b")
            until(term, lambda: "╭ MCP servers" not in term.text(), "/mcp did not close")

            term.send(f"/mcp add secret -e API_KEY -- node {fixture}\r")
            term.wait("Add MCP server · secret")
            term.wait("stored as credential MCP_SECRET_ENV_API_KEY")
            term.wait("asked")
            term.send("\x1b[B\r")
            term.wait("MCP credential · secret")
            term.wait("MCP_SECRET_ENV_API_KEY")
            term.send("mcp-hidden-key\r")
            # The fixture adds a third tool only when API_KEY was resolved from the credential store.
            term.wait("secret: Connected · 3 tools")
            until(term, lambda: "MCP credential · secret" not in term.text(), "the credential dialog stays open")
            assert b"mcp-hidden-key" not in term.raw
            saved = patch.read_text()
            assert "${credential:MCP_SECRET_ENV_API_KEY}" in saved and "mcp-hidden-key" not in saved, saved
            home = live.tmp_path()
            holding = [path.name for path in home.rglob("*") if path.is_file() and b"mcp-hidden-key" in path.read_bytes()]
            assert holding == [".credentials.yaml"], holding

            term.send("/mcp\r")
            term.wait("2 servers")
            term.wait("secret")
            term.wait("3 tools")
            term.send("\x1b[B")
            term.send("x")
            term.wait("Remove MCP server · secret")
            term.wait("1 stored credential will stay")
            term.send("\x1b[B\r")
            term.wait("secret: removed from the profile")
            until(term, lambda: "secret:" not in patch.read_text() and "MCP_SECRET_ENV_API_KEY" not in patch.read_text(), "secret is still in the profile")
            assert b"mcp-hidden-key" in (home / "home/.credentials.yaml").read_bytes()
            term.send("\x1b")
            until(term, lambda: "╭ MCP servers" not in term.text(), "/mcp did not close")

            term.send(f"/mcp add ghost -- /no/such/program\r")
            term.wait("Add MCP server · ghost")
            term.send("\x1b[B\r")
            term.wait("ghost: Saved · reconnecting")
            term.wait("ENOENT")
            term.send("/mcp\r")
            term.wait("╭ MCP servers")
            term.wait("2 servers")
            term.wait("reconnecting")
            term.wait("ENOENT")
            term.send("\x1b")
            until(term, lambda: "╭ MCP servers" not in term.text(), "/mcp did not close")

            term.send("/mcp add bad/name -- node x\r")
            term.wait("Server names use letters, digits")

            term.send(f"/mcp add inline --env=API_KEY=inline-secret OTHER=inline-secret-2 -- node {fixture}\r")
            term.wait("Add MCP server · inline")
            term.send("\x1b[B\r")
            term.wait("inline: Connected · 3 tools")
            saved = patch.read_text()
            assert "${credential:MCP_INLINE_ENV_API_KEY}" in saved and "inline-secret" not in saved, saved
            home = live.tmp_path()
            prompts = home / DATA / "dshblood/prompts"

            def history_text():
                if not prompts.exists():
                    return ""
                return "\n".join(path.read_text(errors="replace") for path in prompts.rglob("*.jsonl"))

            until(term, lambda: "API_KEY=••••" in history_text(), "masked MCP command not in prompt history")
            history = history_text()
            assert "API_KEY=••••" in history and "OTHER=••••" in history and "inline-secret" not in history, history
            holding = [path.name for path in home.rglob("*") if path.is_file() and b"inline-secret" in path.read_bytes()]
            assert holding == [".credentials.yaml"], holding

    with tempfile.NamedTemporaryFile("w", suffix=".yml") as overlay:
        overlay.write(json.dumps([{"id": "mcp-manager", "config": {"servers": {"needs-oauth": {
            "transport": "streamable-http", "url": "http://127.0.0.1:9/mcp",
            "oauth": {"credentialKey": "mcp-client/needs-oauth"},
        }}}}]))
        overlay.flush()
        with start(words=5, rows=32, cols=120, extra=("--patch", overlay.name)) as live:
            term = live.term
            term.wait("● ready", 20)
            term.send("/mcp\r")
            term.wait("needs browser sign-in")
            term.wait("Browser sign-in is not available")
            term.send("\x1b")
            until(term, lambda: "╭ MCP servers" not in term.text(), "/mcp did not close")


def picture():
    """A red PNG of 8 by 8 pixels."""
    def part(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return b"\x89PNG\r\n\x1a\n" + part(b"IHDR", struct.pack(">IIBBBBB", 8, 8, 8, 2, 0, 0, 0)) + part(b"IDAT", zlib.compress((b"\0" + b"\xff\0\0" * 8) * 8)) + part(b"IEND", b"")


def attaches(start):
    """Images and files go along with a message, from a path or the clipboard, and are named in the transcript."""
    with start(words=5) as live:
        term = live.term
        term.wait("● ready", 20)
        (live.work / "my shot.png").write_bytes(picture())
        (live.work / "notes.txt").write_text("remember the milk\n")
        term.send("/image notes.txt\r")
        term.wait("is not a PNG, JPEG, WebP or GIF image")
        term.send("/image my\\ shot.png\r")
        term.wait("▣ my shot.png")
        term.send("/attach notes.txt\r")
        term.wait("▤ notes.txt 18 B")
        # Without an image on it, the clipboard's text goes to the prompt.
        live.clip_text.write_text("what is this?")
        term.send("\x16")
        term.wait("› what is this?")
        live.clip_image.write_bytes(picture())
        # Enter waits for what is being read.
        term.send("\x16\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no answer")
        for name in ("▣ my shot.png", "▤ notes.txt", "▣ clipboard.png"):
            assert term.text().count(name) == 1, term.text()
        term.send("/attach nowhere\r")
        term.wait("no such file")
        term.send("/attach notes.txt\r")
        term.wait("▤ notes.txt 18 B")
        term.send("\x7f")
        until(term, lambda: "18 B" not in term.text(), "still attached")


def breaches(start):
    """The whale breaches once on an empty page and leaves it clear, but not on a page with messages."""
    def dots(term):
        return sum("\u2801" <= c <= "\u28ff" for c in term.text())
    with start(words=2, rows=40, env={"DSHRS_WHALE": ""}) as live:
        term = live.term
        until(term, lambda: dots(term) > 200, "no whale")
        until(term, lambda: dots(term) == 0, "it stays")
        assert "Type a message" in term.text()
        term.send("/new\r")
        until(term, lambda: dots(term) > 200, "no whale on a new page")
        # A prompt sends it away.
        term.send("hello\r")
        until(term, lambda: words(term) == 2 and dots(term) == 0, "it stays with a message")
    with start(rows=40, env={"DSHRS_WHALE": "static"}) as live:
        until(live.term, lambda: dots(live.term) > 500, "no still")
        looks = []
        for _ in range(2):
            end = time.monotonic() + 0.4
            while time.monotonic() < end:
                live.term.pump()
            looks.append(live.term.text())
        assert looks[0] == looks[1], "the still moves"


def reviews(start):
    """Saved events page back and forth, a turn shows the files it changed, and a search opens another session at the match."""
    extra = [part for name in ("turn-review", "session-search") for part in ("--patch", str(HERE.parent / "examples" / f"{name}.patch.yml"))]
    with start(words=1, rows=64, extra=extra) as live:
        term = live.term
        subprocess.run(["git", "init", "-q"], cwd=live.work, check=True, env=plain_environment())
        term.wait("● ready", 20)

        def ask(text, n):
            term.send(text + "\r")
            until(term, lambda: words(term) >= n and "● ready" in term.text(), "no answer")

        ask("a marmot USE_TOOL", 1)
        term.send("/turns\r")
        term.wait("Δ 1")
        term.send("\r")
        term.wait("Changes: 1 file · +1 -0")
        term.send("\r")
        term.wait("made.txt  +1 -0")
        term.send("\r")
        term.wait("+hi")
        term.send("\x1b")
        term.wait("Changed files")
        term.send("\x03")
        until(term, lambda: "Changed files" not in term.text(), "still open")
        for n in range(12):
            ask(f"prompt {n}.", n + 2)
        term.send("/clear\r")
        until(term, lambda: words(term) == 0, "not cleared")
        term.send("/older\r")
        term.wait("› prompt 11.")
        assert "marmot" not in term.text(), term.text()
        term.send("[")
        term.wait("› a marmot USE_TOOL")
        while "] newer" in term.text():
            shown = term.text()
            term.send("]")
            until(term, lambda: term.text() != shown and "Loading" not in term.text(), "no newer page")
        term.wait("› prompt 11.")
        term.send("\x03")
        until(term, lambda: "Saved transcript" not in term.text(), "still open")
        term.send("/new\r")
        until(term, lambda: "ctx" not in term.text(), "no new session")
        ask("something else", 1)
        term.send("/sessions marmot\r")
        term.wait("Session content matches · marmot")
        term.wait("▌ ")
        term.send("\r")
        term.wait("Saved transcript", 20)
        term.wait("a marmot USE_TOOL")
        term.send("\x1b")
        term.wait("History restored from Harness")
    with start(words=1) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("/older\r")
        term.wait("Nothing to show on this page.")
        term.send("\x03/turns\r")
        term.wait("No turns are recorded.")
        # Once there is a turn, the plugin that would list it is missed.
        term.send("\x03go\r")
        until(term, lambda: words(term) >= 1 and "● ready" in term.text(), "no answer")
        term.send("/turns\r")
        term.wait("examples/turn-review.patch.yml")
        term.send("\x03/sessions marmot\r")
        term.wait("examples/session-search.patch.yml")


def moves(start):
    """`/cd` changes where commands run, before the first prompt too; skills complete in the menu and run."""
    with start(words=5) as live:
        term = live.term
        term.wait("● ready", 20)
        skill = live.work / "lib/.dsh/skills/shine"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("---\nname: shine\ndescription: Polishes things\n---\nPolish it.\n")
        subprocess.run(["git", "init", "-q", str(live.work / "lib")], check=True, env=plain_environment())
        term.send("/cd lib\r")
        term.wait("Working directory: ~/work/lib")
        term.send("!basename $PWD\r")
        term.wait("⎿ lib")
        # Its output comes before its end, and until then there is no `/cd`.
        term.wait("● ready")
        term.send("/cd nowhere\r")
        term.wait("Could not change directory")
        term.send("/shi")
        term.wait("Polishes things")
        term.send("\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "the skill did not run")
        term.send("/skills\r")
        term.wait("Polishes things")
        term.send("shi\r")
        term.wait("› /shine")


def returns(start):
    """`/sessions` starts on the session before and lists its subagents; each session keeps its draft."""
    with start(words=5, rows=34, env={"DSHRS_THEME": "tide", "DSHRS_SMOOTH_SCROLL": "0", "DSHRS_MODEL": "mock/big"}, model="") as live:
        term = live.term
        term.wait("● ready", 20)
        assert "mock/big" in term.text(), term.text()
        term.send("SPAWN them\r")
        term.wait("◈ critic finished", 20)
        until(term, lambda: "● ready" in term.text() and "✓" not in term.text(), "it does not end", 20)
        term.send("half a thought")
        term.wait("› half a thought")
        # A command typed over a recalled prompt leaves the draft alone.
        term.send("\x1b[A\x15/new\r")
        until(term, lambda: "SPAWN" not in term.text(), "no new session")
        term.send("beta\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no reply")
        assert "half" not in term.text(), term.text()
        term.send("other")
        term.wait("› other")
        term.send("\x1b[A\x15/sessions\r")
        term.wait("2 roots · 2 subagents")
        term.wait("▌ ")
        term.send("\x13")
        term.wait("2 shown")
        assert "opens root" in term.text(), term.text()
        term.send("\r")
        term.wait("› half a thought")
        term.wait("● ready")
        assert "› SPAWN them" in term.text(), term.text()
        term.send("\x1b[A\x15/sessions\r")
        term.wait("2 roots · 2 subagents")
        term.send("\r")
        term.wait("› other")
        # The draft is back before the conversation.
        term.wait("› beta")


def talks(start):
    """Space talks once `/voice` is on, held or tapped, and the words go to the prompt and no further."""
    held, let_go = "\x1b[32;1:1u", "\x1b[32;1:3u"
    deepgram = subprocess.Popen(["node", os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake_voice.mjs")], stdout=subprocess.PIPE, text=True, env=plain_environment())
    try:
        url = f"ws://127.0.0.1:{deepgram.stdout.readline().strip()}/"
        with start(words=5, env={"DEEPGRAM_API_KEY": "dg-test", "DSHBLOOD_VOICE_URL": url}) as live:
            term = live.term
            term.wait("● ready", 20)
            term.send("/voice\r\x1b[13;1:3u")
            term.wait("Voice ready · hold Space to talk")
            term.send(f"so{held}{let_go}")
            term.send(held)
            term.wait("● Listening ━")
            term.wait("· hello wor")
            term.send(let_go)
            # All of the sound arrived, without the file's header.
            term.wait("› so hello world 32000")
            term.wait("Voice ready")
            assert "● ready" in term.text() and term.text().count("hello world") == 1, term.text()
            assert not list(live.temp.rglob("sound.wav")), "the sound stays on the disk"
        for key, at, problem in (("", url, "! DEEPGRAM_API_KEY is not set"), ("wrong", url, "! Deepgram connection failed · check DEEPGRAM_API_KEY"),
                                 ("dg\ntest", url, "! DEEPGRAM_API_KEY has characters that no key has"),
                                 ("dg-test", "ws://example.invalid/", "! DSHBLOOD_VOICE_URL must begin with wss://")):
            with start(words=5, env={"DEEPGRAM_API_KEY": key, "DSHBLOOD_VOICE_URL": at}) as live:
                live.term.wait("● ready", 20)
                live.term.send("/voice tap\r")
                live.term.wait("tap Space to toggle")
                live.term.send(" ")
                live.term.wait(problem)
    finally:
        deepgram.kill()
        deepgram.wait()


def border(term):
    """The colour of the composer's border."""
    return next(term.colour(y, 0) for y, row in enumerate(term.text().split("\n")) if row.startswith("╭"))


def models(start):
    """The model changes before a session, during one and for the next; a past session keeps its own."""
    with start(words=5, rows=40) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("/model deep\r")
        term.wait("⌕ deep")
        term.wait("▌ mock/deep/small")
        assert "mock/big  " not in term.text(), term.text()
        term.send("\x1b")
        term.settle()
        term.send("/model\r")
        term.wait("▌ mock/big  ")
        term.wait("✓ current")
        term.wait("Deep Small")
        term.send("deep sm")
        until(term, lambda: "⌕ deep sm" in term.text() and "mock/big  " not in term.text(), "not filtered")
        term.send("\r")
        term.wait("mock/deep/small ╮")
        term.send("one\r")
        until(term, lambda: "<deep/small -" in term.text() and "● ready" in term.text(), "not the chosen model")
        term.send("/reasoning\r")
        term.wait("Reasoning effort")
        term.send("high\x1b[A\x1b[A\r")
        term.wait("mock/deep/small · high ╮")
        term.send("two\r")
        until(term, lambda: "<deep/small high>" in term.text() and "● ready" in term.text(), "no effort")
        term.send("\x1b[Z")
        term.wait("mock/deep/small · low ╮")
        term.wait("Reasoning: low")
        assert border(term) == "ff5264", border(term)
        until(term, lambda: border(term) != "ff5264", "still lit", 3)
        term.send("three\r")
        until(term, lambda: "<deep/small low>" in term.text() and "● ready" in term.text(), "not the next level")
        term.send("/model mock/nope\r")
        term.settle()
        term.send("/model nowhere/x\r")
        term.wait("Cannot use nowhere/x.")
        term.send("/new\r")
        term.settle()
        term.send("/model mock/big\r")
        term.wait("mock/big ╮")
        term.send("four\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no reply")
        assert "<" not in term.text(), term.text()
        term.send("/resume\r")
        term.wait("Sessions · 2 roots")
        term.send("one")
        term.wait("⌕ one")
        term.send("\r")
        term.wait("mock/deep/small · low ╮")
        term.wait("History restored")
        term.send("five\r")
        until(term, lambda: term.text().count("<deep/small low>") == 2, "the session lost its model")


def thinking(start):
    with start(model="mock/deep/small", words=5, rows=40) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("THINK please\r")
        term.wait("✻ Thinking 1s · ")
        term.wait(" Thinking • ")
        term.wait("✻ Thought for 1s · First I look at the parser. …")
        term.wait("· done ")
        assert "come the callers" not in term.text(), term.text()
        term.send("/thinking full\r")
        term.wait("  Then come the callers of it, one by one")
        term.send("/thinking\r")
        term.wait("No reasoning in the transcript")
        term.send("\x1b[B\r")
        until(term, lambda: "First I look" not in term.text(), "not hidden")
        term.send("/thinking collapsed\r")
        term.wait("First I look at the parser. …")
        assert "come the callers" not in term.text(), term.text()
        term.send("USE_TOOL THINK\r")
        term.wait("    ✻ Thinking 1s · ")
        assert "⎿ List files\n" in term.text(), term.text()
        until(term, lambda: words(term) == 10 and "● ready" in term.text(), "no reply")
        # Reopened, thoughts keep their time.
        term.send("/new\r")
        term.settle()
        term.send("/resume\r")
        term.wait("Sessions · ")
        term.settle()
        term.send("\x1b[B\r")
        term.wait("History restored")
        term.wait("✻ Thought for 1s · First I look at the parser. …")


def thoughts(start):
    """The thoughts of one message have their place and their own time: while it is written, after, and reopened."""
    with start(blocks=True) as live:
        term = live.term
        term.wait("● ready", 20)
        term.send("Where is it?\r")
        first = r"✻ Thought for 1s · Is it the lexer\?.*● Not the lexer\..*"
        ordered = lambda rest: re.search(first + rest, term.text(), re.S)
        until(term, lambda: ordered(r"✻ Thinking 1s · Then the"), "not in order while it is written")
        done = lambda: ordered(r"✻ Thought for 1s · Then the parser\..*● It is the parser\.")
        until(term, lambda: done() and "● ready" in term.text(), "not in order after")
        term.send("/new\r")
        term.settle()
        term.send("/resume\r")
        term.wait("Sessions · ")
        term.settle()
        term.send("\x1b[B\r")
        term.wait("History restored")
        until(term, done, "not in order when reopened")


def modes(start):
    """Permission presets, plan mode, the footer's meters and the panels, with a real Harness."""
    with start(words=5, rows=40, cols=130) as live:
        term = live.term
        term.wait("● ready", 20)
        term.wait("workspace-write • ~/work")
        # Before the first prompt too.
        term.send("\x1bp")
        term.wait("Permissions: danger-full-access")
        term.wait("danger-full-access • ~/work")
        term.send("/permissions\r")
        term.wait("▌ danger-full-access  ✓ current · unrestricted")
        term.settle()
        term.send("\x1b[A\x1b[A\r")
        term.wait("read-only • ~/work")
        term.send("\x1bg")
        term.wait("╭ Plan ─")
        term.wait("● ready")
        assert border(term) != "ff5264", border(term)
        term.send("hello\r")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "no reply")
        term.wait("↓5 • ━───────────────────  ")
        term.wait("of 1.00M (0%)")
        term.send("/plan off\r")
        until(term, lambda: " Plan ─" not in term.text(), "still planning")
        term.settle()
        term.send("/context dashboard\r")
        term.wait("Approximate composition")
        term.wait("recent request capacity")
        term.send("\x1b")
        until(term, lambda: "Estimate" not in term.text(), "still open")
        for command, said in (("/session", "model mock/big"), ("/usage", "output 5"), ("/todos", "Harness todo list is empty."), ("/cache dashboard", "Cache hit rate")):
            term.send(command + "\r")
            term.wait(said)
            term.send("\x1b")
            until(term, lambda: said not in term.text(), "still open")
        term.send("/model mock/deep/small\r")
        term.wait("mock/deep/small ╮")
        until(term, lambda: "of 1.00M" not in term.text(), "the old model's context")


def saved_model(start):
    """dshrs's saved model is the first choice, and one that is gone does not stop the start."""
    with start(saved="mock/deep/small", model=None, words=5) as live:
        live.term.send("hi\r")
        until(live.term, lambda: "<deep/small" in live.term.text() and "● ready" in live.term.text(), "not dshrs's", 20)
    with start(saved="nowhere/x", model=None) as live:
        live.term.wait("nowhere/x, dshrs's model, is not available here.", 20)
        live.term.wait("● ready")


def question(start):
    with start(words=5, rows=40) as live:
        term = live.term
        term.send("USE_TOOL ASK\r")
        term.wait("Which database", 20)
        term.wait("Waiting for your response")
        time.sleep(0.6)
        term.send("2")
        term.wait("Which systems?")
        term.send(" \x1b[B\x1b[B ")
        until(term, lambda: term.text().count("[x]") == 2, "not selected")
        term.send("\r")
        term.wait("What is it called?")
        term.send("caf\u00e9\r")
        term.wait("Storage → Postgres · Which systems? → macOS, Windows · What is it called? → caf\u00e9")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "it did not go on")
        term.send("/new\r")
        term.settle()
        term.send("USE_TOOL ASK again\r")
        term.wait("Which database")
        time.sleep(0.6)
        term.send("\x1b")
        term.wait("Dismissed the question")
        until(term, lambda: words(term) == 5 and "● ready" in term.text(), "it did not go on")


def lost(start):
    """Harness dying is said, and what was typed stays."""
    with start() as live:
        term = live.term
        term.wait("ready", 20)
        term.send("draft")
        for pid in live.harness():
            os.kill(pid, signal.SIGKILL)
        term.wait("Harness stopped.")
        term.send("\r")
        term.settle()
        assert "disconnected" in term.text() and "› draft" in term.text(), term.text()


def killed(start):
    with start() as live:
        live.term.wait("ready", 20)
        [harness] = live.harness()
        assert len(links(live)) == 1, "the connection is not in the temporary folder"
        live.term.child.kill(signal.SIGKILL)
        # macOS ends a terminal program only once its last output has been read.
        live.term.settle()
        assert gone(harness), "Harness outlived a killed dshblood"
        assert not links(live), links(live)


def everyday(start):
    """A temporary folder whose path is too long for a socket, as on macOS, and Harness's default model."""
    with tempfile.TemporaryDirectory(prefix="a-long-name-" + "x" * 80) as long:
        with start(model=None, temp=long) as live:
            live.term.wait("● ready", 20)
            assert "mock/big" not in live.term.text(), live.term.text()


def refused(start):
    with start(dsh="/usr/bin/false") as live:
        live.term.wait("Check that `node --version`")
    with start(dsh="/nonexistent/dsh") as live:
        live.term.wait("No such file")
        live.term.wait("Is DeepSeek Harness installed?")


class Herdr:
    """A made-up Herdr: a socket that keeps every request, and a program that must never be run. One that is `late`
    refuses everyone until `begin`."""

    def __init__(self, folder, answers=True, found=True, late=False):
        self.folder, self.heard = Path(folder), []
        self.ran = self.folder / "ran"
        (self.folder / "herdr").write_text(f"#!/bin/sh\necho ran >> '{self.ran}'\n")
        (self.folder / "herdr").chmod(0o755)
        # Installed the way Homebrew does it.
        if found:
            (self.folder / "dshblood").symlink_to("/usr/bin/false")
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind(str(self.folder / "s"))
        if not late:
            self.server.listen(16)
        if answers and not late:
            self.begin()

    def begin(self):
        self.server.listen(16)
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                connection, _ = self.server.accept()
            except OSError:
                return
            with connection, connection.makefile("rb") as lines:
                request = json.loads(lines.readline())
                self.heard.append(request)
                try:
                    connection.sendall(json.dumps({"id": request["id"], "result": {"type": "ok"}}).encode() + b"\n")
                except OSError:
                    pass

    def env(self, **more):
        path = [d for d in os.environ["PATH"].split(":") if not os.path.exists(f"{d}/dshblood")]
        return {"HERDR_ENV": "1", "HERDR_PANE_ID": "w9:p9", "HERDR_BIN_PATH": str(self.folder / "herdr"),
                "HERDR_SOCKET_PATH": str(self.folder / "s"), "PATH": ":".join([str(self.folder), *path]), **more}

    def states(self):
        """The state and message of every report, without those that only bring a new session."""
        said = [(r["params"]["state"], r["params"].get("message")) for r in self.heard if r["method"] == "pane.report_agent"]
        return [one for i, one in enumerate(said) if i == 0 or said[i - 1] != one]

    def last(self):
        return self.heard[-1]["params"] if self.heard else {}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.server.close()


def leave(term):
    """Quits, and says how long that took."""
    began = time.monotonic()
    term.send("\x03\x03")
    term.child.expect(pexpect.EOF, timeout=8)
    return time.monotonic() - began


def reports(start):
    """Herdr is told each change once, follows the session, can bring it back, and gets its pane back on quitting."""
    # The path of a socket must be short.
    short = lambda: tempfile.TemporaryDirectory(dir="/tmp", prefix="hd")
    working, idle, asks = ("working", None), ("idle", None), ("blocked", "Tool approval")
    with short() as folder, Herdr(folder) as herdr:
        with start(words=5, env=herdr.env(), saved="mock/big", model="mock/big") as live:
            term, live.keep = live.term, True
            until(term, lambda: herdr.states() == [working, idle], "not ready", 20)
            assert "resume_argv" not in herdr.last(), herdr.last()
            term.send("USE_TOOL ESCALATE\r")
            until(term, lambda: herdr.states()[2:] == [working, asks], f"not blocked: {herdr.states()}")
            first = herdr.last()
            assert first["pane_id"] == "w9:p9" and first["source"] == first["agent"] == "dshblood", first
            assert first["resume_argv"] == ["dshblood", "--model", "mock/big", "--dsh", term.child.args[2].decode() if isinstance(term.child.args[2], bytes) else term.child.args[2], "--resume", first["agent_session_id"]], first
            time.sleep(0.6)
            term.send("\r")
            until(term, lambda: herdr.states()[4:] == [working, idle], f"not idle: {herdr.states()}")
            # Typing and drawing report nothing.
            count = len(herdr.heard)
            term.send("some words")
            term.settle()
            assert len(herdr.heard) == count, herdr.heard[count:]
            term.send("\x15/new\r")
            term.settle()
            term.send("other\r")
            until(term, lambda: herdr.last().get("agent_session_id", "") != first["agent_session_id"] and herdr.states()[-2:] == [working, idle] and words(term) == 5, "the new session is not followed")
            second = herdr.last()
            assert second["resume_argv"][-1] == second["agent_session_id"], second
            term.send("/resume\r")
            term.wait("Sessions · ")
            term.settle()
            # It starts on the one before.
            term.send("\r")
            until(term, lambda: herdr.last().get("agent_session_id") == first["agent_session_id"], "the old session is not followed")
            until(term, lambda: herdr.states()[-1] == idle, "not idle")
            for pid in live.harness():
                os.kill(pid, signal.SIGKILL)
            until(term, lambda: herdr.states()[-1] == ("blocked", "Harness disconnected"), "a lost Harness is not told")
            assert herdr.last()["resume_argv"] == first["resume_argv"], herdr.last()
            leave(term)
            numbers = [r["params"]["seq"] for r in herdr.heard]
            assert numbers == sorted(set(numbers)), numbers
            assert [r["method"] for r in herdr.heard].count("pane.release_agent") == 1 and herdr.heard[-1]["method"] == "pane.release_agent", herdr.heard[-1]
            assert not herdr.ran.exists(), "a process was started for it"
            raw = bytes(term.raw)
            asked = b"\x1b]7501;state=blocked:app=dshblood:msg=" + base64.b64encode(b"Tool approval") + b"\x1b\\"
            assert raw.count(asked) == 1 and b"\x1b]7501;state=idle:app=dshblood\x1b\\" in raw
        # What Herdr runs in a pane it restores.
        with start(words=5, env=herdr.env(), after=live, extra=first["resume_argv"][1:], saved="mock/big", model=None) as back:
            back.term.wait("USE_TOOL ESCALATE", 20)
            until(back.term, lambda: herdr.last().get("agent_session_id") == first["agent_session_id"] and herdr.states()[-1] == idle, "not back")
    # A Herdr that never answers holds up neither the screen nor, for long, quitting. Without dshblood on PATH there is no way back.
    with short() as folder, Herdr(folder, answers=False, found=False) as stuck, start(words=5, env=stuck.env()) as live:
        live.term.send("hello\r")
        until(live.term, lambda: words(live.term) == 5 and "● ready" in live.term.text(), "no reply", 20)
        held = leave(live.term)
        stuck.begin()
        until(live.term, lambda: stuck.heard and stuck.heard[-1]["method"] == "pane.release_agent", "what it had not read is lost")
        assert stuck.states()[-1] == idle and not any("resume_argv" in r["params"] for r in stuck.heard), stuck.heard
    # Outside it, or with half its environment, nothing is said.
    with short() as folder, Herdr(folder) as herdr:
        with start(words=5) as plain, start(words=5, env=herdr.env(HERDR_PANE_ID="")) as half:
            for live in (plain, half):
                live.term.send("hello\r")
                until(live.term, lambda: words(live.term) == 5 and "● ready" in live.term.text(), "no reply", 20)
                free = leave(live.term)
                assert b"]7501" not in live.term.raw, "it spoke outside Herdr"
        assert not herdr.heard and not herdr.ran.exists(), herdr.heard
    assert held < free + 0.8, f"quitting took {held:.2f} s, and {free:.2f} s without Herdr"


def reports_again(start):
    """What a Herdr that starts late has missed gets to it by itself, and so does a state it may have forgotten."""
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="hd") as folder, Herdr(folder, late=True) as herdr:
        with start(words=60, pace=20, jobs=True, env=herdr.env()) as live:
            term = live.term
            term.wait("● ready", 20)
            term.settle()
            herdr.begin()
            until(term, lambda: herdr.states() == [("idle", None)], "not tried again")
            assert bytes(term.raw).count(b"]7501;state=idle") == 1, "the terminal was told twice"
            term.send("go on\r")
            until(term, lambda: words(term) > 3, "no reply")
            count = len(herdr.heard)
            term.send("\x1a")
            term.wait("the shell has it")
            term.send("\r")
            until(term, lambda: len(herdr.heard) > count, "not told again after fg")
            assert herdr.heard[count]["params"]["state"] == "working", herdr.heard[count]


def model_back(start):
    """The way back names the model, wherever it came from, but the session keeps the one chosen in it."""
    def end(term):
        term.send("\x03\x03")
        term.child.expect(r"(dshblood [^\r\n]*--resume \S+)", timeout=8)
        hint = term.child.match.group(1).decode()
        term.child.expect(pexpect.EOF, timeout=8)
        # As a shell reads it.
        return subprocess.run(["sh", "-c", f"printf '%s\\n' {hint}"], capture_output=True, text=True).stdout.splitlines()

    with tempfile.TemporaryDirectory(dir="/tmp", prefix="hd") as folder, Herdr(folder) as herdr:
        with start(words=5, model=None, env=herdr.env(DSHRS_MODEL="mock/big")) as live:
            live.keep = True
            live.term.wait("● ready", 20)
            live.term.send("/model mock/deep/small\r")
            live.term.wait("mock/deep/small ╮")
            live.term.send("hi\r")
            until(live.term, lambda: "<deep/small" in live.term.text() and "● ready" in live.term.text(), "no reply")
            told = herdr.last()["resume_argv"]
            assert told[:3] == ["dshblood", "--model", "mock/big"], told
            assert end(live.term) == told
        with start(words=5, model=None, after=live, extra=told[1:]) as back:
            back.term.wait("mock/deep/small ╮", 20)
            back.term.send("again\r")
            until(back.term, lambda: back.term.text().count("<deep/small") == 2, "another model")
        for saved, named in (("mock/deep/small", ["--model", "mock/deep/small", "--dsh"]), ("nowhere/x", ["--dsh"])):
            with start(words=5, saved=saved, model=None, env=herdr.env()) as live:
                live.term.wait("● ready", 20)
                live.term.send("hi\r")
                # Harness's own model has no key here.
                until(live.term, lambda: (words(live.term) == 5 or "Turn failed" in live.term.text()) and "● ready" in live.term.text(), "no end")
                told = end(live.term)
                assert told[1:1 + len(named)] == named, told


def catalog(start):
    """`/update-catalog` works beside the screen, also without Harness; the next launch has the new model."""
    # Nothing listens at that proxy, so no provider is really asked.
    key = {"OPENAI_API_KEY": "sk-test", "NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": "http://127.0.0.1:9", "NO_PROXY": "127.0.0.1"}

    def begin(**more):
        live = start(words=5, env=key, **more)
        root = live.tmp_path().resolve()
        # npm's registry, whose answer waits for the file `go`. The rest is the real thing.
        (root / "bin/curl").write_text(f"""#!/bin/sh
for a; do [ "$last" = -o ] && out=$a; last=$a; done
echo "$last" >> "{root}/asked"
case "$last" in *.tgz) exec cp "{root}/pi.tgz" "$out";; esac
while [ ! -e "{root}/go" ]; do sleep 0.05; done
cat "{root}/registry.json"
""")
        (root / "bin/curl").chmod(0o755)
        return live, root

    def rows(live):
        return [f for f in live.temp.glob("dshblood-*/catalog.yml")]

    def asked(live, root, n):
        until(live.term, lambda: (root / "asked").exists() and len((root / "asked").read_text().split()) == n, "not asked")

    live, root = begin()
    with live:
        term = live.term
        term.wait("● ready", 20)
        assert not rows(live)
        app = live.dsh.parents[5]
        desktop = app.suffix == ".app"
        node = str(app / "Contents/MacOS/DeepSeek Harness") if desktop else "node"
        anchor = app / "Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js" if desktop else live.dsh.resolve().parents[1] / "package.json"
        code = "import(process.argv[1]).then(m => console.log(JSON.stringify(m.probe(process.argv[2]))))"
        installed = json.loads(subprocess.run([node, "-e", code, (HERE.parent / "src/catalog_plugin.mjs").resolve().as_uri(), str(anchor)],
                                              env=plain_environment(ELECTRON_RUN_AS_NODE="1"), capture_output=True, text=True, check=True).stdout)
        version = f"{installed['catalog'].split('.')[0]}.999.0"
        data = root / "package/dist/providers/data"
        data.mkdir(parents=True)
        (data / ".manifest.json").write_text(json.dumps({"schemaVersion": installed["schema"]}))
        (data / "openai.json").write_text(json.dumps({"responses": {"new": {
            "id": "zz-test", "name": "ZZ Test", "type": "chat", "provider": "openai", "api": "openai-responses", "baseUrl": "https://api.openai.com/v1",
            "contextWindow": 1000, "maxTokens": 100, "cost": {"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0}, "input": ["text"]}}}))
        with tarfile.open(root / "pi.tgz", "w:gz") as tar:
            tar.add(root / "package", arcname="package")
        digest = base64.b64encode(hashlib.sha512((root / "pi.tgz").read_bytes()).digest()).decode()
        (root / "registry.json").write_text(json.dumps({"versions": {version: {"dist": {"tarball": "https://registry.npmjs.org/pi.tgz", "integrity": f"sha512-{digest}"}}}}))

        # Quitting gives it up.
        term.send("/update-catalog\r")
        asked(live, root, 1)
        [worker] = [int(pid) for pid in subprocess.run(["pgrep", "-f", "__catalog .*" + re.escape(str(live.temp))], capture_output=True, text=True).stdout.split()]
        term.send("\x03\x03")
        term.child.expect(pexpect.EOF, timeout=5)
        assert gone(worker) and not links(live), links(live)
        store = root / DATA / "dshblood/catalog"
        assert not list(store.glob("*/generation-*")) and not list(store.glob("*/selection.json"))

        live, _ = begin(after=live)
        with live:
            live.keep = True
            term = live.term
            term.wait("● ready", 20)
            term.send("/update-catalog check\r")
            asked(live, root, 2)
            term.send("/update-catalog\r")
            term.wait("already running")
            term.send("typed meanwhile")
            term.wait("typed meanwhile")
            (root / "go").touch()
            term.wait("New: openai/zz-test. Run")
            assert not list(store.glob("*/selection.json"))
            # The end is seen without a key also when Harness is gone.
            (root / "go").unlink()
            term.send("\x03/update-catalog\r")
            asked(live, root, 4)
            for pid in live.harness():
                if pid != 0 and "__catalog" not in subprocess.run(["ps", "-o", "args=", "-p", str(pid)], capture_output=True, text=True).stdout:
                    os.kill(pid, signal.SIGKILL)
            term.wait("ctrl+c to quit", 10)
            (root / "go").touch()
            term.wait("to use them.", 10)
        patch = root / "home/profiles/sdk/cordis.patch.yml"
        [one] = json.loads(patch.read_text())
        one["config"]["providers"]["openai"] = {"apiKeyEnv": "OPENAI_API_KEY"}
        patch.write_text(json.dumps([one]))
        live, _ = begin(after=live, model="openai/zz-test")
        with live:
            live.keep = True
            live.term.wait("● ready", 20)
            live.term.send("/models\r")
            live.term.wait("ZZ Test")
            [link] = rows(live)
            assert "not applied" not in (link.parent / "log").read_text()


CASES = [conversation, approval, stop, queue, steer, recall, files, clicks, copies, finds, shells, attaches, breaches, reviews, clear_queue, menu, plugin_commands, resume, returns, talks, begins, suspends, moves, crew, work, keeps, settings, providers, custom, layers, mcp, models, thinking, thoughts, modes, saved_model, question, lost, killed, everyday, refused, reports, reports_again, model_back, catalog]


def main():
    binary = os.path.abspath(sys.argv[1])
    dsh = sys.argv[2] if len(sys.argv) > 2 and "/" in sys.argv[2] else DESKTOP
    named = [case for case in CASES if case.__name__ in sys.argv[2:]] or CASES

    def run(case):
        try:
            case(lambda **options: Live(binary, **{"dsh": dsh, **options}))
        except Exception as error:  # each case reports on its own
            return f"FAIL {case.__name__}: {type(error).__name__}: {error}"
        return f"ok   {case.__name__}"

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(run, named))
    print("\n".join(results))
    sys.exit(any(r.startswith("FAIL") for r in results))


if __name__ == "__main__":
    main()
