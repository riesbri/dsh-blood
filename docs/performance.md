# Performance compared with dshrs

These measurements compare two **terminal clients**, not Blood and Rust in isolation. Both clients use DeepSeek Harness. The implementation, dependencies and packaging differ, and neither client controls how fast a model generates tokens.

## Test setup

- Apple M4 Pro, 48 GiB RAM, macOS 27.3.1, 120 × 36 pseudo-terminal.
- dsh-blood 0.1.0, a build from shortly before the first public commit, Blood 0.0.26, release build optimized for size with full LTO.
- [dshrs `b5d5c00`](https://github.com/riesbri/dshrs/commit/b5d5c008e46c5a38d2834724ffef0553ae3f95e7), Rust 1.100.0, locked release build with the `voice` feature.
- Harness Desktop 0.3.0-rc.5, Node.js 26.15.1 for the local model, Python 3.15.3 for the test driver.

CPU and resident memory (RSS) refer to the **client process only**. They exclude Harness, the model and the terminal emulator. The scripts label memory as MB but divide the `ps` RSS value in KiB by 1,024; the tables use MiB.

## Live streaming

[The live benchmark](../tests/bench_live.py) starts each client with a fresh home and the same installed Harness. A [local model](../tests/fake_model.mjs) sends 400 timestamped words at a target interval of 8 ms. Each of five rounds runs dsh-blood first, then dshrs. The results are medians across rounds.

| Measurement | dshrs | dsh-blood |
| --- | ---: | ---: |
| Time to first prompt | 165 ms | 175 ms |
| Time to ready | 635 ms | 681 ms |
| Word latency, median | 0.84 ms | 1.04 ms |
| Word latency, 95th percentile | 7.38 ms | 1.87 ms |
| Intact timestamps out of 400 | 368 | 400 |
| Client CPU time for the reply | 190 ms | 110 ms |
| Client RSS after the reply | 9.56 MiB | 4.03 MiB |

Client CPU time ranged from 170 to 270 ms for dshrs and 100 to 120 ms for dsh-blood. The Blood client used less CPU time and resident memory in all five rounds. CPU time measures processor work, not how long you wait for a reply.

Word latency runs from the model’s timestamp to the test driver reading it from the pseudo-terminal. It includes Harness and the driver, but not a display repaint. The driver counts only timestamps it can read intact. The startup timer includes test setup; fresh homes prevent reuse of a warm Harness.

## Long transcript

[The replay benchmark](../tests/bench.py) loads the same [400-step conversation](../tests/fixtures/long.jsonl) in each client, then measures typing, scrolling and resizing. dshrs receives events from a scripted SDK server; dsh-blood reads the file directly. Startup times for these paths aren’t comparable.

Each of three runs tests dshrs first. Input latency ends when the terminal has output available, not when a frame is visible. The script samples 60 keystrokes, 100 wheel events and six resizes, then reports their medians. A separate 600-row scroll measures CPU time.

| Measurement | dshrs | dsh-blood |
| --- | ---: | ---: |
| Client RSS after loading | 11.58 MiB | 5.53 MiB |
| Keystroke to first output | 0.92 ms | 0.28 ms |
| Wheel event to first output | 1.11 ms | 0.35 ms |
| Terminal output per scrolled row | 4,529 bytes | 186 bytes |
| Client CPU time to scroll 600 rows | 510 ms | 130 ms |
| Resize to first output | 10.63 ms | 10.62 ms |
| Client RSS at the end | 12.70 MiB | 6.25 MiB |

The biggest difference was in how much data the client wrote to the terminal. In all three runs, dsh-blood sent 96% fewer bytes per scrolled row. That measures terminal traffic, not network traffic to a model provider.

## Executable size

The release binaries measured 5,656,768 bytes for dshrs (5.39 MiB) and 1,784,325 bytes for dsh-blood (1.70 MiB), a 68% reduction. The files don’t contain exactly the same components. For example, dshrs embeds its welcome artwork; dsh-blood reads it from Harness at runtime. Neither size includes the toolchain or Harness installation.

## Reproduce the comparison

Check out the dshrs revision above next to dsh-blood. The measured dsh-blood build predates this repository, so your numbers may differ slightly. From the dsh-blood root, follow the [build instructions](../README.md#build-from-source) and install the [terminal test dependencies](../CONTRIBUTING.md#terminal-tests). The live benchmark expects Harness Desktop in `/Applications`.

```sh
cargo build --manifest-path ../dshrs/Cargo.toml --locked --release --features voice
rust=../dshrs/target/release/dshrs
wc -c build/dshblood "$rust"
.venv/bin/python tests/bench_live.py build/dshblood "$rust" 5
for run in 1 2 3; do
  .venv/bin/python tests/bench.py build/dshblood "$rust"
done
```

Use the middle value for each row across the three replay runs. For percentage reductions, divide the difference between medians by the dshrs median.
