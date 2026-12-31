"""A terminal around one child process: feeds its output to a pyte screen."""
import os
import re
import time

import pexpect
import pyte
from wcwidth import wcwidth


# All a test program gets of the user's environment, so that it has none of their accounts, settings or proxies.
KEPT = re.compile(r"PATH|LANG|LC_\w+|USER|LOGNAME|SHELL|TMPDIR")


def plain_environment(**more):
    return {**{name: value for name, value in os.environ.items() if KEPT.fullmatch(name)}, **more}


class Screen(pyte.Screen):
    """pyte lacks SU/SD, which Blood's encoder uses to scroll."""

    def _shift(self, count, up):
        top, bottom = self.margins or (0, self.lines - 1)
        row = self.cursor.y
        for _ in range(count or 1):
            self.cursor.y = bottom if up else top
            (self.index if up else self.reverse_index)()
        self.cursor.y = row

    def scroll_up(self, count=1, **_):
        self._shift(count, True)

    def scroll_down(self, count=1, **_):
        self._shift(count, False)


class Stream(pyte.ByteStream):
    csi = {**pyte.ByteStream.csi, "S": "scroll_up", "T": "scroll_down"}
    events = frozenset([*pyte.ByteStream.events, "scroll_up", "scroll_down"])


# Keyboard-protocol and query sequences pyte would print as text.
PRIVATE = re.compile(rb"\x1b\[[<>=][0-9;:]*[a-zA-Z]|\x1b[P_^].*?\x1b\\", re.DOTALL)


class Term:
    def __init__(self, argv, cols=120, rows=36, extra=None, cwd=None):
        self.screen = Screen(cols, rows)
        self.stream = Stream(self.screen)
        self.raw = bytearray()
        variables = plain_environment(TERM="xterm-256color", COLORTERM="truecolor", **(extra or {}))
        self.child = pexpect.spawn(argv[0], argv[1:], dimensions=(rows, cols), timeout=10,
                                   env=variables, cwd=cwd)

    def pump(self, timeout=0.05):
        try:
            data = self.child.read_nonblocking(1 << 16, timeout=timeout)
        except (pexpect.TIMEOUT, pexpect.EOF):
            return b""
        self.raw += data
        self.stream.feed(PRIVATE.sub(b"", data))
        return data

    def settle(self, quiet=0.3, limit=10):
        end = time.monotonic() + limit
        while self.pump(quiet):
            assert time.monotonic() < end, "output never settled"

    def text(self):
        rows = []
        for y in range(self.screen.lines):
            row = self.screen.buffer[y]
            line = ""
            for x in range(self.screen.columns):
                cell = row[x].data
                # Overwriting a wide character leaves pyte an empty stub; a terminal shows a blank.
                if not cell and not (x and row[x - 1].data and wcwidth(row[x - 1].data[0]) == 2):
                    cell = " "
                line += cell
            rows.append(line.rstrip())
        return "\n".join(rows)

    def colour(self, row, column):
        return self.screen.buffer[row][column].fg

    def wait(self, needle, limit=12):
        end = time.monotonic() + limit
        while needle not in self.text():
            assert time.monotonic() < end, f"no {needle!r} in:\n{self.text()}"
            self.pump()

    def send(self, data):
        self.child.send(data if isinstance(data, bytes) else data.encode())
