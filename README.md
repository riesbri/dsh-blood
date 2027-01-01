<p align="center">
  <img src="docs/dsh-blood.svg" width="372" alt="dsh-blood">
</p>

<p align="center">
  A native terminal UI for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a>, based on <a href="https://github.com/riesbri/dshrs">dshrs</a> and written in <a href="https://blood-lang.org">Blood</a>.
</p>

<p align="center">
  <a href="#build-from-source"><strong>Build</strong></a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="docs/guide.md">Guide</a> &nbsp;·&nbsp;
  <a href="docs/keybindings.md">Shortcuts</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/pulse.png">
    <img src="docs/pulse.gif" alt="Scripted dsh-blood session: the agent changes 60 to 60,000 milliseconds per minute. An 800 ms heartbeat now reads 75 bpm and all three tests pass.">
  </picture>
</p>

Read edits as inline diffs, inspect shell commands and send corrections while the agent works. Each command can carry a short explanation from the model. In the demo, open **Run the heart rate tests** to see `./blood test` and its output.

Harness runs the models and tools and manages sessions, credentials and permissions. dsh-blood is an independent community project, not affiliated with DeepSeek.

## Performance

Streaming the same 400-word reply on an Apple M4 Pro, dsh-blood used **42% less CPU time** and **58% less resident memory** than dshrs. CPU and memory figures cover the terminal client only.

| Measurement | dshrs (Rust) | dsh-blood (Blood) |
| --- | ---: | ---: |
| Time to ready on launch | 635 ms | 681 ms |
| CPU time for the reply | 190 ms | 110 ms |
| Memory after the reply | 9.56 MiB | 4.03 MiB |
| CPU time to scroll 600 rows | 510 ms | 130 ms |
| Terminal output per scrolled row | 4,529 bytes | 186 bytes |

dshrs was ready 46 ms sooner and had slightly lower median word latency. The table shows medians from five live runs with a local test model and three long transcript replays. [See the full results and rerun the benchmarks](docs/performance.md).

## Build from source

You need Git, Node.js and the native tools for your platform. The toolchain script downloads [Blood 0.0.26](https://github.com/anomalyco/blood/releases/tag/v0.0.26) into the checkout and verifies its SHA-256 checksum. No system-wide Blood installation is required. The toolchain and compiler cache take about 600 MB, and the first build downloads Blood’s packages.

| Platform | Build tools |
| --- | --- |
| macOS 15+ · Apple silicon | Xcode Command Line Tools |
| Linux · ARM64 | glibc 2.27+, Clang 16+ and LLD |

```sh
git clone https://github.com/riesbri/dsh-blood.git
cd dsh-blood
scripts/install-toolchain.sh
scripts/build.sh
```

**Replay the demo** from the checkout without Harness, a model or an API key:

```sh
build/dshblood --replay tests/fixtures/pulse.jsonl --stream 170
```

After playback, press `Ctrl+T` to inspect the recorded tool calls. Press `Esc` to close the list and `Ctrl+C` twice to quit.

## Quick start

For live sessions, dsh-blood uses [DeepSeek Harness Desktop](https://www.deepseek.com/en/download/) on macOS or `dsh` on your `PATH`. If you have neither, [install the tested CLI](docs/install.md#connect-harness).

Add the build directory to your current shell’s `PATH`, then start **`dshblood`** in the project you want to work on:

```sh
export PATH="$PWD/build:$PATH"
cd /path/to/your/project
dshblood
```

On a light terminal, start with `DSHRS_THEME=paper dshblood`; `/theme` changes the colors for good.

Open `/providers` to sign in or add a key, then choose a model with `/model`. Use `/mcp` to add, test, restart, switch off or remove MCP servers; secrets stay in Harness’s credential store. If you use [dshrs](https://github.com/riesbri/dshrs) with Harness Desktop, both clients share the default Harness home and `sdk` profile, so you can pick up an existing session. [Other dshrs setups](docs/parity.md#pick-up-a-session) may keep theirs elsewhere.

```sh
dshblood "Explain why the heartbeat test fails"  # start with a prompt
dshblood -c                                      # continue in this directory
dshblood --resume                                # choose a saved session
```

### In a session

| Key | Action |
| --- | --- |
| `Enter` | Send a prompt or steer the running turn |
| `Alt+Enter` | Insert a line break |
| `/` | Browse commands and skills |
| `@` | Complete a file path |
| `Ctrl+T` | Inspect a tool call |
| `Esc` | Return to the latest output, or interrupt the turn |
| `?` on an empty prompt | Show shortcuts |
| `Ctrl+C` twice on an empty, idle prompt | Quit |

Use `/work` to [open a subagent’s conversation](docs/guide.md#subagents-and-jobs) or check a background job. Use `/mcp` for MCP servers and `/permissions` to review the agent’s permission preset.

> [!IMPORTANT]
> A prompt starting with `!` runs a [shell command](docs/guide.md#shell-commands) **outside the agent’s sandbox**, without an approval prompt. Harness includes the command and its output with your next message to the model.

## Privacy

- Harness sends prompts and context to the selected model provider. Tools, plugins and MCP servers may make their own network requests; stdio MCP servers run as local programs with your permissions.
- dsh-blood keeps a [local prompt history](docs/settings.md#local-data) per launch directory, including shell commands and the full text of collapsed pastes. Enter provider keys in `/providers` and MCP keys with the masked prompt, not in a prompt.
- [Voice dictation](docs/guide.md#voice) is off by default. When you dictate, audio goes to Deepgram. You can edit the transcript before sending it.

## Documentation

- **Using dsh-blood:** [Guide](docs/guide.md) · [Keyboard and mouse](docs/keybindings.md) · [Models and settings](docs/settings.md)
- **Setup:** [Install and troubleshoot](docs/install.md) · [Coming from dshrs](docs/parity.md)
- **Development:** [Contributing and tests](CONTRIBUTING.md) · [Architecture](docs/architecture.md) · [Benchmarks](docs/performance.md) · [Security policy](SECURITY.md)

## License

[MIT](LICENSE). See [credits](docs/architecture.md#credits) for shared material.
