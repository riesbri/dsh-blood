#!/usr/bin/env python3
"""Captures dshrs's own screens for the fixtures: `capture_dshrs.py DSHRS_BINARY`.

Uses a throwaway home and a scripted Harness, never a real session.
"""
import json
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from term import Term

HERE = Path(__file__).resolve().parent
SIZES = {"weather": [(120, 36), (80, 30)], "long": [(120, 36), (80, 30)], "markup": [(100, 150), (44, 230)]}


def capture(binary, name, cols, rows):
    fixture = HERE / "fixtures" / f"{name}.jsonl"
    with fixture.open(encoding="utf-8") as lines:
        prompt = json.loads(lines.readline())["prompt"]
    with tempfile.TemporaryDirectory() as home:
        # The resolved path lets dshrs shorten the header to `~/weather`.
        home = str(Path(home).resolve())
        work = Path(home) / "weather"
        work.mkdir()
        term = Term([binary, "--dsh", str(HERE / "replay_sdk.py"), "--profile", "sdk", "--home", home,
                     "--model", "demo/scripted-model"], cols, rows,
                    {"HOME": home, "REPLAY": str(fixture), "DSHRS_THEME": "tide"}, str(work))
        try:
            term.wait("Type a message")
            term.send(prompt + "\r")
            term.settle(0.6)
            term.wait("● ready")
            term.settle()
            yield "tail", term.text()
            term.send("\x1b[5~")
            term.settle()
            yield "page-up", term.text()
        finally:
            term.child.close(force=True)


def record(case):
    name, cols, rows = case
    for view, text in capture(sys.argv[1], name, cols, rows):
        (HERE / "golden" / f"{name}-{cols}x{rows}-{view}.txt").write_text(text + "\n")


if __name__ == "__main__":
    (HERE / "golden").mkdir(exist_ok=True)
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(record, [(name, *size) for name, sizes in SIZES.items() for size in sizes]))
