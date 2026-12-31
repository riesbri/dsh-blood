#!/usr/bin/env python3
"""Compares the Blood screen with the screens in golden/, first recorded from dshrs, row by row.

Run: test_screens.py BINARY   (needs pexpect, pyte and wcwidth)
"""
import json
import re
import signal
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pexpect

from capture_dshrs import SIZES
from term import Term, plain_environment

HERE = Path(__file__).parent


def start(binary, home, name, cols, rows, *extra):
    work = Path(home) / "weather"
    work.mkdir(exist_ok=True)
    term = Term([binary, "--replay", str(HERE / "fixtures" / f"{name}.jsonl"), *extra],
                cols, rows, {"HOME": home}, str(work))
    term.wait("ready" if not extra else "Writing")
    term.settle()
    return term


def same(term, golden, label):
    want = (HERE / "golden" / f"{golden}.txt").read_text(encoding="utf-8").rstrip("\n")
    want = want.split("\n")
    got = term.text().rstrip("\n").split("\n")
    for row, (a, b) in enumerate(zip(want, got)):
        assert a == b, f"{label} row {row}\n want: {a!r}\n got:  {b!r}"
    assert len(want) == len(got), f"{label}: {len(got)} rows, not {len(want)}"


def parity(binary, home, name, cols, rows):
    size = f"{cols}x{rows}"
    term = start(binary, home, name, cols, rows)
    try:
        same(term, f"{name}-{size}-tail", f"{name} {size} tail")
        term.send("\x1b[5~")
        term.settle()
        same(term, f"{name}-{size}-page-up", f"{name} {size} page up")
        term.send("\x1b")
        term.settle()
        same(term, f"{name}-{size}-tail", f"{name} {size} back at the tail")
    finally:
        term.child.close(force=True)


def resize(binary, home):
    term = start(binary, home, "long", 120, 36)
    try:
        term.screen.resize(30, 80)
        term.child.setwinsize(30, 80)
        term.settle()
        same(term, "long-80x30-tail", "resized to 80x30")
    finally:
        term.child.close(force=True)


def keys(binary, home):
    term = start(binary, home, "weather", 80, 30)
    try:
        term.send("hello wrld\x1b[D\x1b[D\x1b[Do")
        term.settle()
        assert "› hello world" in term.text(), term.text()
        term.send("\x1b[200~ pasted\ntext\x1b[201~")
        term.settle()
        assert "hello wo pastedrld" not in term.text() and "pasted" in term.text(), term.text()
        term.send("\x03")
        term.settle()
        assert "Type a message" in term.text(), term.text()
        term.send("?")
        term.settle()
        assert "Shortcuts" in term.text(), term.text()
        term.send("x")
        term.send("sent 日本\r")
        term.settle()
        assert "› sent 日本" in term.text() and "Shortcuts" not in term.text(), term.text()
        term.send("\x03\x03")
        term.child.expect(pexpect.EOF, timeout=5)
        term.child.close()
        assert term.child.exitstatus == 0, term.child.exitstatus
    finally:
        term.child.close(force=True)


def stopped(binary, home):
    """SIGTERM must leave the alternate screen and show the cursor again."""
    term = start(binary, home, "weather", 80, 30)
    try:
        term.child.kill(signal.SIGTERM)
        tail = term.child.read()
        tail = tail.encode() if isinstance(tail, str) else tail
        assert b"\x1b[?1049l" in tail and b"\x1b[?25h" in tail, tail
    finally:
        term.child.close(force=True)


def streamed(binary, home):
    term = start(binary, home, "weather", 80, 30, "--stream", "3")
    try:
        term.wait("ready")
        term.settle()
        same(term, "weather-80x30-tail", "after streaming")
    finally:
        term.child.close(force=True)


def options(binary, home):
    """`--help` and `--version` answer without a terminal; Harness is started as the options and variables say."""
    def said(*args):
        out = subprocess.run([binary, *args], capture_output=True, text=True, timeout=10, env=plain_environment(HOME=home))
        return out.returncode, out.stdout, out.stderr
    for flag in ("--help", "-h"):
        code, out, err = said(flag)
        assert code == 0 and out.startswith("usage: dshblood") and not err, (code, err)
        assert all(name in out for name in ("DSHRS_DSH", "DSHRS_MODEL", "DSHRS_DESKTOP_APP", "DSHRS_THEME", "NO_COLOR")), out
    version = re.search(r'version: "([^"]+)"', (HERE.parent / "package.blood").read_text()).group(1)
    assert said("--version") == (0, f"dshblood {version}\n", "")
    for wrong in (["--nothing"], ["--model=x"], ["--profile", "--help"], ["--profile="], ["--home", "--", "x"], ["--patch", "--version"], ["-c", "--resume"], ["one", "two"], ["--", "-a", "-c"]):
        code, out, err = said(*wrong)
        assert code == 2 and err.startswith("usage: dshblood") and not out, (wrong, code, out)
    # A prompt may begin with a dash; without a terminal that is as far as it gets.
    assert "needs a terminal" in said("--", "-c")[2]

    def started(name, *args, **env):
        term = Term([binary, *args], 80, 24, {"HOME": home, "TMPDIR": home, **env}, home)
        try:
            term.wait("disconnected")
        finally:
            term.child.close(force=True)
        ran = {path.name: path.read_text() for path in Path(home).glob("ran-*")}
        for path in Path(home).glob("ran-*"):
            path.unlink()
        assert list(ran) == [f"ran-{name}"], (name, ran)
        return ran[f"ran-{name}"]

    def tool(name, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f'#!/bin/sh\necho "$@" > {home}/ran-{name}\nexit 1\n')
        path.chmod(0o755)
        return str(path)
    command = "Contents/Resources/runtime/cli/bin/dsh"
    flag, variable = tool("flag", Path(home) / "one"), tool("variable", Path(home) / "two")
    tool("app", Path(home) / "Other.app" / command)
    app = {"DSHRS_DESKTOP_APP": f"{home}/Other.app"}
    assert started("app", "--profile=lab", **app).startswith("--profile lab --patch ")
    assert started("variable", DSHRS_DSH=variable, **app).startswith("--profile sdk --patch ")
    started("flag", "--dsh", flag, DSHRS_DSH=variable, **app)
    # The user's own folder comes after the common one, which a Mac may have it in.
    if not Path("/Applications/DeepSeek Harness.app").exists():
        tool("home", Path(home) / "Applications/DeepSeek Harness.app" / command)
        started("home")
    term = Term([binary], 80, 24, {"HOME": home, "TMPDIR": home, "DSHRS_DESKTOP_APP": f"{home}/None.app"}, home)
    term.child.expect("no DeepSeek Harness in", timeout=5)
    term.child.close(force=True)


def harmless(binary, home):
    """Control characters in what is shown reach the terminal neither in the transcript nor in a prompt."""
    bad = "AA\x1b[31mBB\x1b]0;TITLE\x07CC\x9b2JDD\rEE\x08FF\u202eGG\x00HH\x1b]52;c;eA==\x07II"
    text = f"r {bad}\n\n```\n{bad}\n```\n"
    lines = [{"prompt": bad}, {"type": "assistant/message", "data": {"message": {"role": "assistant", "content": [{"type": "text", "text": text}]},
                                                                      "usage": {"inputTokens": 1, "outputTokens": 1}}}]
    (Path(home) / "bad.jsonl").write_text("\n".join(json.dumps(line) for line in lines) + "\n")
    term = Term([binary, "--replay", f"{home}/bad.jsonl"], 100, 30, {"HOME": home}, home)
    try:
        term.wait("ready")
        term.settle()
        raw = term.raw.decode(errors="replace")
        assert term.text().count("II") == 3, term.text()
        for hidden in ("\x1b[31m", "\x1b]0;", "\x1b]52;", "\x9b", "\u202e", "\x00"):
            assert hidden not in raw, repr(hidden)
    finally:
        term.child.close(force=True)


def main():
    binary = str(Path(sys.argv[1]).resolve())
    cases = [(f"{n} {c}x{r}", parity, (n, c, r)) for n, sizes in SIZES.items() for c, r in sizes]
    cases += [("resize", resize, ()), ("keys", keys, ()), ("SIGTERM", stopped, ()), ("stream", streamed, ()), ("options", options, ()), ("harmless", harmless, ())]

    def run(case):
        label, check, args = case
        # The resolved path lets the header shorten to `~/weather`.
        with tempfile.TemporaryDirectory() as home:
            try:
                check(binary, str(Path(home).resolve()), *args)
            except Exception as error:  # each case reports on its own
                return f"FAIL {label}: {error}"
        return f"ok   {label}"

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(run, cases))
    print("\n".join(results))
    sys.exit(any(r.startswith("FAIL") for r in results))


if __name__ == "__main__":
    main()
