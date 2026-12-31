#!/usr/bin/env python3
"""Writes the scripted sessions that both dshrs and dsh-blood replay.

The first line holds the prompt that starts the turn. Every other line is one
Harness `session.event` payload ({type, data}).
"""
import json
import sys
from pathlib import Path

OUT = Path(__file__).with_name("fixtures")
OLD = '''def parse_temperature(value):
    """Turn a reading such as "21.5C" into degrees Celsius."""
    number = float(value[:-1])
    return number'''
NEW = '''def parse_temperature(value):
    """Turn a reading such as "21.5C" into degrees Celsius."""
    number = float(value[:-1])
    if value.endswith("F"):
        return (number - 32) * 5 / 9
    return number'''
WORDS = ("the reading parser keeps each unit next to its value "
         "so later steps can convert it without guessing").split()


class Script:
    def __init__(self, prompt):
        self.lines = [{"prompt": prompt}]
        self.calls = 0

    def event(self, kind, data):
        self.lines.append({"type": kind, "data": data})

    def say(self, text, usage=(1200, 60)):
        self.event("assistant/message", {
            "message": {"role": "assistant", "content": [{"type": "text", "text": text}]},
            "usage": {"inputTokens": usage[0], "outputTokens": usage[1]}})

    def tool(self, name, arguments, output, meta=None, failed=False):
        self.calls += 1
        call = f"call-{self.calls}"
        self.event("tool/call", {"callId": call, "name": name, "arguments": json.dumps(arguments)})
        result = {"message": {"toolCallId": call, "isError": failed,
                              "content": [{"type": "text", "text": output}]}}
        if meta:
            result["meta"] = meta
        self.event("tool/result", result)

    def edit(self, path, old, new):
        self.tool("edit", {"file_path": path}, f"Edited {path}",
                  {"operation": "update", "diffs": [{"path": path, "oldText": old, "newText": new}]})

    def save(self, name):
        OUT.mkdir(exist_ok=True)
        text = "".join(json.dumps(line, ensure_ascii=False) + "\n" for line in self.lines)
        (OUT / name).write_text(text)


def weather():
    s = Script("The Fahrenheit test fails. Can you fix it?")
    s.say("The failing test passes a Fahrenheit reading. I'll check how readings are parsed.")
    s.tool("read_file", {"path": "forecast.py"}, OLD)
    s.say("The unit is dropped, so Fahrenheit is treated as Celsius.")
    s.edit("forecast.py", OLD, NEW)
    s.tool("bash", {"command": "pytest -q"}, "3 passed in 0.02s")
    s.say("Fixed. `parse_temperature` ignored the unit, so `212F` was read as 212 °C. "
          "It now converts Fahrenheit, and **all three tests pass**.")
    s.save("weather.jsonl")


def pulse():
    """The README demo: an inline diff and a shell step with a description."""
    old = """pub fn bpm(interval_ms: u64) -> u64 {
    if interval_ms == 0 { return 0 }
    60 / interval_ms
}"""
    s = Script("An 800 ms heartbeat reads 0 bpm. Fix it and run the tests.")
    s.tool("read_file", {"path": "src/pulse.blood"}, old)
    s.say("`bpm` divides seconds by milliseconds. Integer division rounds `60 / 800` down to zero.")
    s.edit("src/pulse.blood", old, old.replace("60 /", "60_000 /"))
    s.tool("bash", {"description": "Run the heart rate tests", "command": "./blood test"}, "3 passed")
    s.say("An `800 ms` interval now reads `75 bpm`. **All three tests pass.**")
    s.save("pulse.jsonl")


MARKUP = """# Heading one
Some *emphasis*, **strong**, ~~struck~~ and `inline code` in a paragraph that is long enough to wrap at every width the tests use, with a [link](https://example.com/a/rather/long/path) inside it.
A second source line of the same paragraph.

### Heading three

1. First item
2. Second item, whose text is long enough that it has to continue on another row below its number
   - nested bullet
   - another with `code` and 日本語テキストが続く
     1. deeper
3. Third item

- [x] done task
- [ ] open task

> A quote with **bold** text that is long enough to wrap onto a second row in a narrow terminal.
>
> - quoted bullet

| Name | Count | Note |
|:-----|------:|:----:|
| alpha | 1 | ok |
| a longer name | 12345 | `x` |

---

```rust
// A comment
fn main() -> Result<(), Error> { let s = "text"; println!("{s} {}", 42); } // a trailing comment that makes this line too long
let quoted = 'a';

```

```
no language
```

    indented code

averyveryverylongunbrokenwordthatcannotfitonanyrowofanarrowterminalandmustbesplitbetweengraphemes🎉end

Hard break\\
next line, *nested **both** styles*, <https://example.com>, 3 < 4 &amp; done."""


def markup():
    """Every Markdown construct, and the tool runs the other fixtures lack."""
    s = Script("Show me everything.\nOn two lines, the second of which is long enough to wrap in a narrow terminal.")
    s.say(MARKUP)
    s.tool("grep", {"pattern": "unit"}, "a.py:1\nb.py:2")
    s.tool("list_files", {"path": "src"}, "a.py\nb.py")
    s.tool("mystery", {}, "")
    s.say("Two reads of one file count once.")
    s.tool("read_file", {"path": "a.py"}, OLD)
    s.tool("read_file", {"path": "a.py"}, OLD)
    s.say("A failure stays visible.")
    s.tool("bash", {"command": "pytest -q\necho second line"}, "\nE   assert 1 == 2\n1 failed in 0.02s", failed=True)
    s.tool("bash", {"command": "true"}, "", failed=True)
    s.say("Edits: removals, two hunks of one file, several files, and one too long to show.")
    s.edit("back.py", NEW, OLD.replace("number", "value"))
    hunks = [("one.py", "a\nb\nc", "a\nB\nc"), ("one.py", "x\ny", "x\ny\nz"), ("two.py", "", "new\n\tfile")]
    s.tool("apply_patch", {"patch": "..."}, "Done", {"operation": "update", "diffs": [
        {"path": p, "oldText": o, "newText": n} for p, o, n in hunks]})
    s.edit("big.py", "start\nend", "start\n" + "\n".join(
        f"line_{n} = '{'wide ' * (n % 9 * 4)}'" for n in range(30)) + "\nend")
    s.save("markup.jsonl")


def long(name, steps):
    """One turn with many steps: prose, lists, code, reads and edits."""
    s = Script("Walk through the whole parser.")
    for n in range(steps):
        words = [WORDS[(n * 3 + k * (n % 4 + 1)) % len(WORDS)] for k in range(18 + n % 30)]
        s.say(f"Step {n + 1}. " + " ".join(words) + f" and `field_{n}` stays **unchanged**.")
        if n % 3 == 0:
            s.tool("read_file", {"path": f"src/part_{n}.py"}, OLD)
        if n % 5 == 0:
            s.say(f"- keep `unit_{n}` with its value\n- convert once, at the edge\n"
                  "- 日本語 and 🎉 stay aligned")
        if n % 7 == 0:
            s.edit(f"src/part_{n}.py", OLD, NEW)
        if n % 11 == 0:
            s.say("```python\n" + NEW + "\n```")
    s.save(name)


if __name__ == "__main__":
    weather()
    pulse()
    markup()
    long("long.jsonl", 400)
    if len(sys.argv) > 1:
        long("huge.jsonl", int(sys.argv[1]))
