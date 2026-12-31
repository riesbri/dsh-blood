# Install and troubleshoot

There are two programs: `dshblood` draws the interface, and `dsh` runs DeepSeek Harness. You can [build the interface and replay the demo](../README.md#build-from-source) before installing Harness.

## Build prerequisites

The toolchain installer has pinned archives for **Apple silicon** and **Linux ARM64**. It uses `curl`, `tar` and either `shasum` or `sha256sum`. The build also needs Node.js to embed the Harness plugins, even when you use Desktop.

- **macOS 15 or newer:** run `xcode-select --install` if you don’t have the Command Line Tools.
- **Linux:** use a glibc system with Clang 16 or newer and LLD. For example, on Ubuntu 24.04 ARM64, install `git curl clang lld` with `apt`.

Run the [build commands](../README.md#build-from-source) from a native ARM64 shell. The compiler stays in `.toolchain/`. Its cache defaults to `~/.cache/dsh-blood`; if you set `BLOOD_CACHE_DIR`, choose a directory outside the checkout.

## Connect Harness

**macOS with Desktop:** dsh-blood looks inside `DeepSeek Harness.app` in `/Applications`, then `~/Applications`. If you keep it elsewhere, set `DSHRS_DESKTOP_APP` to the full path of the `.app` bundle.

**CLI on either platform:** use an existing `dsh` on your `PATH`, or install the version used by the integration tests. Its Node.js requirement is `^24.22.3 || >=26.13.1`.

```sh
node --version
npm install -g @deepseek-ai/dsh@0.3.0-rc.5
command -v dsh
```

If both are installed, Desktop wins. To choose the CLI explicitly, run `dshblood --dsh "$(command -v dsh)"`. The full lookup order is `--dsh`, `DSHRS_DSH`, `DSHRS_DESKTOP_APP`, the two Applications folders, then `dsh` on `PATH`.

If that Harness is not the tested version, dsh-blood says so when it starts and goes on. Some features may not work with it.

## Install for your user

To run outside the checkout without keeping the build directory on your `PATH`, copy the executable from the repository root:

```sh
mkdir -p "$HOME/.local/bin"
install -m 755 build/dshblood "$HOME/.local/bin/dshblood"
export PATH="$HOME/.local/bin:$PATH"
dshblood --version
```

Keep the `export` in your shell startup file if that directory isn’t already on `PATH`. Start `dshblood` in your project and use `/providers` and `/model` to [set up a provider](settings.md#providers-and-models).

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `No pinned toolchain` | Run `uname -sm`. Expect `Darwin arm64` or `Linux aarch64`. On Apple silicon, check that the shell isn’t running under Rosetta. |
| `Blood 0.0.26 is missing` | Run `scripts/install-toolchain.sh` from the checkout. The `./blood` wrapper uses the local toolchain, not a global `blood`. |
| `needs a terminal` | Start the program in an interactive terminal, without piping input or redirecting output. |
| Replay works but live startup fails or stays on `Connecting to Harness` | Run `dsh --version`; the tested version is `0.3.0-rc.5`. Check the selected Harness executable and any `DSHRS_DSH` or `DSHRS_DESKTOP_APP` override. The SDK needs `session/query`; Harness `0.2.0-rc.1` is too old. |
| An expected model is missing | Check the home and profile, then open `/providers`. After signing in, reopen `/models` to see the available routes. |
| Text is hard to read | Try `/theme paper` on a light terminal or `/theme contrast` on a dark one. Check `DSHRS_THEME` and `NO_COLOR` if your choice doesn’t stick. |

For all flags, run `dshblood --help`. When reporting a problem, include the versions and a [sanitized reproduction](../CONTRIBUTING.md#report-a-problem).

## Update or uninstall

To update, run `git pull`, rerun both build scripts and replace any installed copy. `/update-catalog` changes [model data](settings.md#model-catalog), not dsh-blood itself.

To uninstall, remove the `dshblood` executable you copied or the build directory entry you added to `PATH`. You can remove the checkout and compiler cache independently. [Local settings and prompt history](settings.md#local-data) remain until you remove them. Leave the Harness home intact to keep your credentials and sessions.
