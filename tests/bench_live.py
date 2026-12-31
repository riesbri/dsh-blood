#!/usr/bin/env python3
"""Times dshrs and dshblood on the same real Harness, home layout and fake model.

Run: bench_live.py DSHBLOOD DSHRS [ROUNDS]
"""
import os
import re
import statistics
import subprocess
import sys
import time

from harness import Live

STAMP = re.compile(rb"@(\d{13}\.\d{3})")


def cpu(pid):
    out = subprocess.run(["ps", "-o", "cputime=,rss=", "-p", str(pid)], capture_output=True, text=True).stdout.split()
    minutes, seconds = out[0].rsplit(":", 1)
    return (float(minutes) * 60 + float(seconds)) * 1000, int(out[1]) / 1024


def pump(term, seen):
    """Reads once and notes when each word first reached the terminal."""
    before = len(term.raw)
    if not term.pump(0.02):
        return
    now = time.time() * 1000
    for found in STAMP.finditer(term.raw, max(0, before - 20)):
        seen.setdefault(found[1], now - float(found[1]))


def run(binary):
    began = time.monotonic()
    with Live(binary, cols=120, rows=36, pace=8, words=400) as live:
        term, pid, seen = live.term, live.term.child.pid, {}
        term.wait("› ", 20)
        prompt = (time.monotonic() - began) * 1000
        term.wait("● ready", 20)
        ready = (time.monotonic() - began) * 1000
        term.pump(1)
        start, _ = cpu(pid)
        time.sleep(2)
        idle = cpu(pid)[0] - start
        term.send("go\r")
        start, _ = cpu(pid)
        # Words that share a frame can be drawn in pieces, so a few may never be seen whole.
        end = time.monotonic() + 20
        while "● ready" not in term.text() or len(seen) < 100:
            assert time.monotonic() < end, f"{len(seen)} words\n{term.text()}"
            pump(term, seen)
        used, memory = cpu(pid)
        late = sorted(seen.values())
        return {"composer on screen ms": prompt, "ready ms": ready, "word to screen p50 ms": late[len(late) // 2],
                "word to screen p95 ms": late[len(late) * 95 // 100], "words seen whole": len(late), "cpu for 400 words ms": used - start,
                "idle cpu in 2 s ms": idle, "memory MB": memory}


def main():
    names = {"dshblood": os.path.abspath(sys.argv[1]), "dshrs": os.path.abspath(sys.argv[2])}
    rounds = int(sys.argv[3]) if len(sys.argv) > 3 else 3
    results = {name: [] for name in names}
    for _ in range(rounds):
        for name, binary in names.items():
            results[name].append(run(binary))
    print(f"{'median of ' + str(rounds):26}" + "".join(f"{n:>12}" for n in names))
    for key in results["dshblood"][0]:
        print(f"{key:26}" + "".join(f"{statistics.median(r[key] for r in results[n]):12.2f}" for n in names))


if __name__ == "__main__":
    main()
