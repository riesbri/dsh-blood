#!/usr/bin/env python3
"""CPU time to show a long reply while it arrives, 12 bytes every 4 ms: the median of three rounds.

`sections` is 25,000 bytes of Markdown in many blocks. `one block` is a fence of 8,000 bytes, which is
laid out from its start each time. The time includes the start of the program, and the memory is what
it holds after the reply. Run it by hand, as CI does not: bench_stream.py DSHBLOOD [ANOTHER_BUILD...]
"""
import json
import os
import statistics
import sys
import tempfile

from bench import usage
from term import Term

SECTION = """## Section {n}

Paragraph {n} explains the layout in **enough words** to wrap over a couple of rows, with `code` and a \
[link](https://example.com/{n}) in it, as replies often do.

- item one
- item two with `inline code`
  1. nested
  2. nested

| file | lines |
|------|------:|
| app.rs | {n} |

```rust
fn h(input: &str) -> usize {{
    input.len()
}}
```

"""


def measure(binary, text):
    message = {"role": "assistant", "content": [{"type": "text", "text": text}]}
    with tempfile.TemporaryDirectory() as home:
        fixture = os.path.join(home, "long.jsonl")
        with open(fixture, "w") as file:
            file.write(json.dumps({"prompt": "Go on"}) + "\n")
            file.write(json.dumps({"type": "assistant/message", "data": {"message": message}}) + "\n")
        term = Term([os.path.abspath(binary), "--replay", fixture, "--stream", "4"], 120, 36, {"HOME": home}, home)
        try:
            term.wait("● ready", 60)
            return usage(term.child.pid)
        finally:
            term.child.close(force=True)


def main():
    texts = {
        "sections": "".join(SECTION.format(n=n) for n in range(70)),
        "one block": "```\n" + "".join(f"line {n} of a long fence\n" for n in range(290)) + "```\n",
    }
    for binary in sys.argv[1:]:
        for name, text in texts.items():
            rounds = [measure(binary, text) for _ in range(3)]
            cpu, memory = (statistics.median(values) for values in zip(*rounds))
            print(f"{binary}, {name}: {cpu:.0f} ms CPU, {memory:.2f} MB", flush=True)


if __name__ == "__main__":
    main()
