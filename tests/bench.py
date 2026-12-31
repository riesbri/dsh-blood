#!/usr/bin/env python3
"""Measures dshblood and dshrs side by side in a 120x36 terminal, one at a time.

Run: bench.py BLOOD_BINARY DSHRS_BINARY [FIXTURE]
Times are from writing a key to reading the first byte of the answer. CPU and memory are the
interface process alone, without the scripted Harness that dshrs talks to.
"""
import json
import os
import select
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from term import Term

HERE = Path(__file__).resolve().parent


def drain(fd, quiet):
    """Bytes read until `quiet` seconds pass without any."""
    size = 0
    while select.select([fd], [], [], quiet)[0]:
        size += len(os.read(fd, 1 << 16))
    return size


def answer(fd, keys, quiet=0.03):
    start = time.perf_counter()
    os.write(fd, keys)
    assert select.select([fd], [], [], 5)[0], f"no answer to {keys!r}"
    took = time.perf_counter() - start
    return took * 1000, drain(fd, quiet)


def usage(pid):
    """CPU milliseconds so far, and resident memory in MB."""
    cpu, rss = subprocess.check_output(["ps", "-o", "cputime=,rss=", "-p", str(pid)], text=True).split()
    minutes, seconds = cpu.split(":")
    return (int(minutes) * 60 + float(seconds)) * 1000, int(rss) / 1024


def measure(argv, env, home, prompt):
    work = Path(home) / "weather"
    work.mkdir()
    began = time.perf_counter()
    term = Term(argv, 120, 36, {"HOME": home, **env}, str(work))
    out = {}
    try:
        if prompt:
            term.wait("Type a message")
            term.settle()
            term.send(prompt + "\r")
            term.settle(1.5, 60)
        term.wait("ready", 60)
        if not prompt:
            out["start to first full screen, ms"] = (time.perf_counter() - began) * 1000
        term.settle(1.5, 60)
        fd, pid = term.child.child_fd, term.child.pid
        out["memory, MB"] = usage(pid)[1]
        typed = [answer(fd, b"a") for _ in range(60)]
        out["key to screen, ms"] = statistics.median(t for t, _ in typed)
        os.write(fd, b"\x15")
        drain(fd, 0.3)
        wheel = [answer(fd, b"\x1b[<64;10;10M") for _ in range(100)]
        out["wheel to screen, ms"] = statistics.median(t for t, _ in wheel)
        out["bytes per scrolled row"] = statistics.median(n for _, n in wheel)
        before = usage(pid)[0]
        for _ in range(600):
            os.write(fd, b"\x1b[<64;10;10M")
            drain(fd, 0.008)
        out["CPU for 600 scrolled rows, ms"] = usage(pid)[0] - before
        drain(fd, 0.5)
        sizes = []
        for cols in (100, 120, 90, 120, 80, 120):
            start = time.perf_counter()
            term.child.setwinsize(36, cols)
            assert select.select([fd], [], [], 20)[0]
            sizes.append((time.perf_counter() - start) * 1000)
            drain(fd, 0.4)
        out["resize to screen, ms"] = statistics.median(sizes)
        before = usage(pid)[0]
        time.sleep(5)
        out["idle CPU over 5 s, ms"] = usage(pid)[0] - before
        out["memory at the end, MB"] = usage(pid)[1]
    finally:
        term.child.close(force=True)
    return out


def main():
    blood, dshrs = (str(Path(p).resolve()) for p in sys.argv[1:3])
    fixture = Path(sys.argv[3] if len(sys.argv) > 3 else HERE / "fixtures" / "long.jsonl").resolve()
    with fixture.open(encoding="utf-8") as lines:
        prompt = json.loads(lines.readline())["prompt"]
    results = []
    for name in ("dshrs", "blood"):
        with tempfile.TemporaryDirectory() as home:
            home = str(Path(home).resolve())
            if name == "blood":
                argv, env, first = [blood, "--replay", str(fixture)], {}, None
            else:
                argv = [dshrs, "--dsh", str(HERE / "replay_sdk.py"), "--profile", "sdk", "--home", home,
                        "--model", "demo/scripted-model"]
                env, first = {"REPLAY": str(fixture), "DSHRS_THEME": "tide"}, prompt
            results.append(measure(argv, env, home, first))
    print(f"{fixture.name:34}{'dshrs':>10}{'blood':>10}")
    for key in results[1]:
        a = results[0].get(key)
        print(f"{key:34}{'-' if a is None else format(a, '.2f'):>10}{results[1][key]:>10.2f}")


if __name__ == "__main__":
    main()
