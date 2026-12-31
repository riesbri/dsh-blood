# Contributing to dsh-blood

## Report a problem

Include `dshblood --version`, the Harness version and installation method, your OS and CPU, terminal emulator and window size. Describe the smallest sequence of keys or commands that reproduces the problem and what you expected to see.

For a rendering problem, try the [offline demo](README.md#build-from-source) first. A synthetic replay makes a better test case than a screenshot of a private session. Remove credentials, private paths and conversation text from any output you share. Report vulnerabilities [privately](SECURITY.md).

## Build and test

Start with the [build prerequisites](docs/install.md#build-prerequisites). Run these commands from the repository root:

```sh
scripts/install-toolchain.sh
node scripts/embed.mjs --check
node --test tests/embed.test.mjs tests/test_plugin.mjs tests/catalog_plugin.test.mjs
./blood check
./blood lint
./blood test
scripts/build.sh
python3 tests/test_catalog.py build/dshblood
```

If you edit either JavaScript plugin, run `node scripts/embed.mjs` **before** `--check` and include the regenerated Blood file in your change. The [architecture guide](docs/architecture.md) maps each source to its generated counterpart.

### Terminal tests

These tests need Python 3 and a system that allows pseudo-terminals. The live suite uses temporary homes, a real Harness process and a local fake model. It does not need your provider credentials. Don’t point tests at a personal Harness home.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r tests/requirements.txt
.venv/bin/python tests/test_screens.py build/dshblood
```

Choose **one** live command, depending on your [Harness installation](docs/install.md#connect-harness):

```sh
# macOS: DeepSeek Harness.app in /Applications
.venv/bin/python tests/test_live.py build/dshblood

# CLI: pass the full path to dsh
.venv/bin/python tests/test_live.py build/dshblood "$(command -v dsh)"
```

### Replays and screen references

The [fixture generator](tests/make_fixtures.py) writes scripted JSON Lines sessions. Edit the generator, then run `python3 tests/make_fixtures.py` to refresh them. A checkout already includes the fixtures.

```sh
build/dshblood --replay tests/fixtures/long.jsonl
build/dshblood --replay tests/fixtures/markup.jsonl --stream 20
```

The [screen suite](tests/test_screens.py) compares terminal rows against [reference screens](tests/golden/) at several widths. The references started with [captures from dshrs](tests/capture_dshrs.py), with intentional differences such as the dsh-blood header. Review changed rows rather than blindly replacing the references.

### Performance

Run benchmarks manually for changes to startup, streaming, layout or scrolling. Compare release builds on the same machine and report the versions, measurements and any increase in executable size. See the [dshrs comparison](docs/performance.md) for the workloads and reference results. The side-by-side runs need a local dshrs binary; the live comparison expects Harness Desktop in `/Applications`.

```sh
.venv/bin/python tests/bench_stream.py build/dshblood
.venv/bin/python tests/bench.py build/dshblood /path/to/dshrs
.venv/bin/python tests/bench_live.py build/dshblood /path/to/dshrs
```

## Submit a change

Keep the change focused. Explain what users will notice, include a regression test for behavior changes and list the checks you ran. For terminal or subprocess changes, check interruption, terminal restoration and child-process cleanup. Update the relevant guide and in-app help if a command or shortcut changes.
