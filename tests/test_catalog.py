#!/usr/bin/env python3
"""Checks `/update-catalog`'s worker against npm/desktop and standalone pnpm fixtures.

Run: test_catalog.py BINARY
"""
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

BIN = str(Path(sys.argv[1] if len(sys.argv) > 1 else "build/dshblood").resolve())

PI = "@earendil-works/pi-ai"
REGISTRY = "https://registry.npmjs.org/"

# The overlay fixture: node/curl answer for the catalog worker, checksums and
# archives are the real tools. It mirrors dshrs's src/catalog/overlay_tests.rs.
NODE = r'''#!/bin/sh
set -eu
[ "$1" = -e ] && [ "$3" = -- ] && [ -f "$4" ] && [ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 91
root=$CATALOG_TEST_ROOT
printf 'node %s\n' "$5" >> "$root/calls"
case "$5" in
    probe)
        case "$6" in \"*\") ;; *) printf 'probe input is not an anchor string: %s\n' "$6" >&2; exit 97 ;; esac
        /bin/cat "$root/probe.json" ;;
    overlay)
        case "$6" in \{\"anchor\":*,\"file\":*\}) ;; *) printf 'overlay input is not a config: %s\n' "$6" >&2; exit 98 ;; esac
        [ ! -f "$root/merge-fails" ] || { printf 'fixture merge failed\n' >&2; exit 42; }
        printf '{"added":2,"corrected":1,"skipped":0,"names":["lab/a"]}\n' ;;
    *) exit 92 ;;
esac
'''
CURL = r'''#!/bin/sh
set -eu
root=$CATALOG_TEST_ROOT
case "$*" in "-fsSL --proto =https --tlsv1.2 --retry 2 --connect-timeout 15 "*) ;; *) exit 94 ;; esac
out=
while [ "$#" -gt 0 ]; do
    case "$1" in -o) out=$2; shift ;; esac
    url=$1
    shift
done
printf 'curl %s\n' "$url" >> "$root/calls"
case "$url" in
    https://registry.npmjs.org/@earendil-works/pi-ai) /bin/cat "$root/registry.json" ;;
    https://registry.npmjs.org/pi-*.tgz) /bin/cp "$root/${url##*/}" "$out" ;;
    *) exit 93 ;;
esac
'''
RUNTIME_NODE = r'''#!/bin/sh
set -eu
[ "$#" -eq 3 ] && [ "$1" = -e ] && [ "$CI" = true ] || exit 91
case "$3" in read|verify) ;; *) exit 92 ;; esac
printf 'node %s %s\n' "$3" "$PWD" >> "$CATALOG_TEST_ROOT/calls"
if [ "$3" = verify ]; then
    root=$CATALOG_TEST_ROOT
    selection="$root/runtime.dshblood-catalog/selection.json"
    if [ -f "$root/expected-selection" ]; then
        /usr/bin/cmp "$selection" "$root/expected-selection"
    else
        [ ! -e "$selection" ] || exit 93
    fi
    if [ -f verify-fails ]; then
        printf 'fixture adapter import failed\n' >&2
        exit 42
    fi
fi
IFS= read -r result < probe.json
printf '%s\n' "$result"
'''
PNPM = r'''#!/bin/sh
set -eu
root=$CATALOG_TEST_ROOT
[ "$CI" = true ] || exit 90
case "$PWD" in "$root/runtime.dshblood-catalog/generation-"*|"$root/tmp/dshblood-catalog-check-"*) ;; *) exit 91 ;; esac
printf '%s %s\n' "$*" "$PWD" >> "$root/calls"
case "$1" in
    view)
        [ "$#" -eq 4 ] && [ "$2" = '@earendil-works/pi-ai@^1.9.0' ] &&
            [ "$3" = version ] && [ "$4" = --json ] || exit 92
        IFS= read -r result < "$root/registry.json"
        printf '%s\n' "$result"
        ;;
    install)
        [ "$#" -eq 3 ] && [ "$2" = --no-frozen-lockfile ] && [ "$3" = --ignore-scripts ] || exit 93
        /usr/bin/cmp package.json "$root/runtime/package.json"
        /usr/bin/cmp pnpm-lock.yaml "$root/runtime/pnpm-lock.yaml"
        {
            IFS= read -r _packages
            IFS= read -r _pattern
            IFS= read -r _overrides
            IFS= read -r entry
        } < pnpm-workspace.yaml
        prefix="  '@deepseek-ai/dsh-llm-pi-ai>@earendil-works/pi-ai': '"
        case "$entry" in "$prefix"*"'") ;; *) exit 94 ;; esac
        catalog=${entry#"$prefix"}
        catalog=${catalog%"'"}
        harness=0.2.2-rc.5
        adapter=0.2.2-rc.5
        cli=$harness
        printf 'generated lock with %s\n' "$catalog" > pnpm-lock.yaml
        IFS= read -r scenario < "$root/scenario"
        case "$scenario" in
            ok) ;;
            install) printf 'fixture install failed\n' >&2; exit 41 ;;
            verify) : > verify-fails ;;
            catalog) catalog=1.9.0 ;;
            harness) harness=0.2.2-rc.6 ;;
            adapter) adapter=0.2.2-rc.6 ;;
            cli) cli=0.2.2-rc.6 ;;
            drift) printf 'changed during install\n' > "$root/runtime/pnpm-lock.yaml" ;;
            *) exit 95 ;;
        esac
        /bin/mkdir -p node_modules/.bin
        /bin/cp "$root/runtime/node_modules/.bin/dsh" node_modules/.bin/dsh
        printf '%s\n' "$cli" > cli-version
        printf '{"harness":"%s","adapter":"%s","range":"^1.9.0","catalog":"%s"}\n' \
            "$harness" "$adapter" "$catalog" > probe.json
        ;;
    *) exit 96 ;;
esac
'''
RUNTIME_DSH = r'''#!/bin/sh
set -eu
[ "$#" -eq 1 ] && [ "$1" = --version ] || exit 90
printf 'dsh --version %s\n' "$PWD" >> "$CATALOG_TEST_ROOT/calls"
IFS= read -r version < cli-version
printf '%s\n' "$version"
'''


def executable(path, script):
    path.write_text(script)
    path.chmod(0o700)


class Fixture:
    def __init__(self, root, kind):
        self.root = root
        self.kind = kind
        (root / "bin").mkdir()
        (root / "home").mkdir()
        (root / "tmp").mkdir()
        (root / "calls").write_text("")
        if kind == "overlay":
            executable(root / "bin/node", NODE)
            executable(root / "bin/curl", CURL)
            package = root / "runtime/node_modules/@deepseek-ai/dsh"
            (package / "lib").mkdir(parents=True)
            (package / "lib/bin.js").write_text("")
            (package / "package.json").write_text('{"version":"0.3.0-rc.5"}')
            self.dsh = root / "runtime/node_modules/.bin/dsh"
            self.dsh.parent.mkdir(parents=True)
            os.symlink("../@deepseek-ai/dsh/lib/bin.js", self.dsh)
            self.installed("1.9.0")
        else:
            executable(root / "bin/node", RUNTIME_NODE)
            executable(root / "bin/pnpm", PNPM)
            source = root / "runtime"
            self.dsh = source / "node_modules/.bin/dsh"
            self.dsh.parent.mkdir(parents=True)
            executable(self.dsh, RUNTIME_DSH)
            (source / "package.json").write_text('{"dependencies":{"@deepseek-ai/dsh":"0.2.2-rc.5"},"scripts":{"postinstall":"exit 99"}}')
            (source / "pnpm-lock.yaml").write_text("original pnpm lock fixture\n")
            (source / "cli-version").write_text("0.2.2-rc.5\n")
            (source / "probe.json").write_text(json.dumps({"harness": "0.2.2-rc.5", "adapter": "0.2.2-rc.5", "range": "^1.9.0", "catalog": "1.9.0"}) + "\n")
            (root / "scenario").write_text("ok\n")

    @property
    def store(self):
        if self.kind == "overlay":
            return self.root / "home/data/dshblood/catalog/npm-0.3.0-rc.5"
        return self.root / "runtime.dshblood-catalog"

    def env(self):
        return {
            "HOME": str(self.root / "home"),
            "XDG_DATA_HOME": str(self.root / "home/data"),
            "TMPDIR": str(self.root / "tmp"),
            "PATH": f"{self.root / 'bin'}:/usr/bin:/bin",
            "CATALOG_TEST_ROOT": str(self.root),
        }

    def run(self, rollback=False, check=False):
        if self.kind == "runtime":
            selection = self.store / "selection.json"
            if selection.exists():
                (self.root / "expected-selection").write_bytes(selection.read_bytes())
        result = self.root / "result.json"
        result.unlink(missing_ok=True)
        marker = self.root / "cancel"
        marker.write_text("")
        verb = "check" if check else "rollback" if rollback else "update"
        done = subprocess.run(
            [BIN, "__catalog", str(result), str(marker), str(self.dsh), verb],
            env=self.env(), capture_output=True, text=True, timeout=30,
        )
        assert result.exists(), f"worker exited {done.returncode}: {done.stdout} {done.stderr}"
        answer = json.loads(result.read_text())
        return (True, answer["text"]) if answer["ok"] else (False, answer["text"])

    def selected(self):
        "What the next launch would load, found again from selection.json."
        store = self.store
        if self.kind == "overlay":
            if str(self.dsh).endswith(".app/Contents/Resources/runtime/cli/bin/dsh"):
                plist = Path(str(self.dsh)).parents[4] / "Contents/Info.plist"
                text = plist.read_text() if plist.is_file() else ""
                key = "<key>CFBundleShortVersionString</key>"
                if key not in text:
                    return None
                rest = text.split(key, 1)[1].lstrip()
                if not rest.startswith("<string>") or "</string>" not in rest:
                    return None
                version = rest[8:].split("</string>", 1)[0]
                if not version or any(not (c.isalnum() or c in ".-+") for c in version):
                    return None
                store = self.root / f"home/data/dshblood/catalog/desktop-{version}"
            else:
                manifest = self.root / "runtime/node_modules/@deepseek-ai/dsh/package.json"
                try:
                    version = json.loads(manifest.read_text()).get("version", "")
                except Exception:
                    return None
                if not version or any(not (c.isalnum() or c in ".-+") for c in version):
                    return None
                store = self.root / f"home/data/dshblood/catalog/npm-{version}"
        selection = store / "selection.json"
        if not selection.exists():
            return None
        state = json.loads(selection.read_text())
        active = state.get("active")
        if not active:
            return None
        if self.kind == "overlay":
            file = store / active / "catalog.json"
            return json.loads(file.read_text()) if file.is_file() else None
        store = self.store
        generation = self.store / active
        if not (generation / "node_modules/.bin/dsh").is_file():
            return None
        source = self.root / "runtime"
        for name in ("package.json", "pnpm-lock.yaml"):
            original = source / name
            snapshot = generation / f"source-{name}"
            if not original.is_file() or not snapshot.is_file() or original.read_bytes() != snapshot.read_bytes():
                return None
        return generation

    def generations(self):
        if not self.store.is_dir():
            return []
        return sorted(p for p in self.store.iterdir() if p.name.startswith("generation-"))

    def calls(self):
        return (self.root / "calls").read_text()

    def publish(self, version, schema=6):
        build = self.root / f"build-{version}"
        data = build / "package/dist/providers/data"
        data.mkdir(parents=True, exist_ok=True)
        (data / ".manifest.json").write_text(json.dumps({"schemaVersion": schema}))
        (data / "openai.json").write_text(json.dumps({
            "responses": {
                "chat:new": {"id": "new", "type": "chat"},
                "image:pic": {"id": "pic", "type": "image"},
            },
        }))
        archive = self.root / f"pi-{version}.tgz"
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(build / "package", arcname="package")
        hex_digest = hashlib.sha512(archive.read_bytes()).hexdigest()
        integrity = "sha512-" + base64.b64encode(bytes.fromhex(hex_digest)).decode()
        listing = {"versions": {version: {"dist": {
            "tarball": f"{REGISTRY}pi-{version}.tgz",
            "integrity": integrity,
        }}}}
        (self.root / "registry.json").write_text(json.dumps(listing))

    def installed(self, version):
        (self.root / "probe.json").write_text(json.dumps({
            "adapter": "a", "range": "^1.9.0", "catalog": version, "schema": 6,
        }))


def isolated(kind, test):
    root = Path(tempfile.mkdtemp(prefix=f"catalog-{kind}-")).resolve()
    try:
        fixture = Fixture(root, kind)
        test(fixture)
    finally:
        shutil.rmtree(root, ignore_errors=True)


def overlay_updates_prune_and_roll_back(f):
    assert f.selected() is None
    assert f.run(True) == (True, "No catalog update to roll back.")
    f.publish("1.10.0")
    ok, message = f.run()
    assert ok and "1.9.0 → 1.10.0: 2 added, 1 corrected" in message, message
    # Only chat models are kept, and nothing of the download remains.
    data = f.selected()
    assert data == {"version": "1.10.0", "base": "1.9.0", "providers": {"openai": [{"id": "new", "type": "chat"}]}}, data
    generation = f.store / json.loads((f.store / "selection.json").read_text())["active"]
    assert len(list(generation.iterdir())) == 1, list(generation.iterdir())
    assert "1.10.0 is already up to date" in f.run()[1]
    for version in ("1.11.0", "1.12.0"):
        f.publish(version)
        assert f.run()[0]
    assert len(f.generations()) == 2, f.generations()
    assert "rolled back" in f.run(True)[1]
    assert f.selected()["version"] == "1.11.0"
    assert "rolled back" in f.run(True)[1]
    assert f.selected() is None
    # Pi AI changed under the same Harness version: compare with installed.
    assert f.run()[0]
    f.installed("1.12.0")
    assert "1.12.0 is already up to date" in f.run()[1]


def overlay_failures_keep_selection(f):
    f.publish("1.10.0")
    assert f.run()[0]
    before = f.selected()
    f.publish("1.11.0", schema=7)
    ok, message = f.run()
    assert not ok and "format this Harness does not know" in message, message
    assert f.selected() == before and len(f.generations()) == 1
    f.publish("1.11.0")
    (f.root / "merge-fails").write_text("")
    ok, message = f.run()
    assert not ok and "fixture merge failed" in message, message
    assert f.selected() == before and len(f.generations()) == 1
    (f.root / "merge-fails").unlink()
    archive = f.root / "pi-1.11.0.tgz"
    archive.write_bytes(archive.read_bytes() + b"x")
    ok, message = f.run()
    assert not ok and "failed its checksum" in message, message
    assert f.selected() == before and len(f.generations()) == 1


def overlay_harness_update(f):
    f.publish("1.10.0")
    assert f.run()[0]
    manifest = f.root / "runtime/node_modules/@deepseek-ai/dsh/package.json"
    manifest.write_text('{"version":"0.3.0"}')
    assert f.selected() is None
    manifest.write_text('{"version":"../../x"}')
    assert f.selected() is None


def overlay_check(f):
    f.publish("1.10.0")
    ok, message = f.run(check=True)
    assert ok and "Pi AI models 1.9.0 → 1.10.0 is available: 2 added, 1 corrected compared with this Harness. New: lab/a and 1 more. Run" in message, message
    assert f.selected() is None and not f.store.exists() and not f.generations()
    assert f.run()[0]
    f.publish("1.11.0")
    ok, message = f.run(check=True)
    assert ok and "Pi AI models 1.10.0 → 1.11.0 is available: 2 added, 1 corrected" in message, message
    assert f.selected()["version"] == "1.10.0" and len(f.generations()) == 1
    assert f.run()[0]
    assert f.run(check=True) == (True, "Pi AI 1.11.0 is already up to date for this Harness.")
    # Check leaves no scratch folders behind.
    assert not list((f.root / "tmp").glob("dshblood-catalog-check-*"))


def overlay_desktop(f):
    app = f.root / "DeepSeek Harness.app"
    for name, text in (
        ("Contents/Info.plist", "<key>CFBundleShortVersionString</key><string>0.3.0-rc.5</string>"),
        ("Contents/Resources/runtime/cli/bin/dsh", ""),
        ("Contents/MacOS/DeepSeek Harness", NODE),
    ):
        path = app / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        if name.endswith("DeepSeek Harness"):
            path.chmod(0o700)
    desktop = app / "Contents/Resources/runtime/cli/bin/dsh"
    f.publish("1.10.0")
    f.dsh = desktop
    ok, message = f.run()
    assert ok and "1.9.0 → 1.10.0" in message, message
    store = f.root / "home/data/dshblood/catalog/desktop-0.3.0-rc.5"
    state = json.loads((store / "selection.json").read_text())
    data = json.loads((store / state["active"] / "catalog.json").read_text())
    assert data["version"] == "1.10.0" and "node probe" in f.calls() and "node overlay" in f.calls()
    # A version with path characters is not a desktop install.
    (app / "Contents/Info.plist").write_text("<key>CFBundleShortVersionString</key><string>../../x</string>")
    ok, message = f.run()
    assert not ok and "not a wrapper" in message, message


def overlay_cancel(f):
    # A catalog operation stops when the parent removes its marker.
    f.publish("1.10.0")
    slow = CURL.replace(
        'printf \'curl %s\\n\' "$url" >> "$root/calls"',
        'printf \'curl %s\\n\' "$url" >> "$root/calls"\n'
        'if [ "$url" = "https://registry.npmjs.org/@earendil-works/pi-ai" ]; then : > "$root/curl-started"; sleep 10; fi',
    )
    assert slow != CURL
    (f.root / "bin/curl").write_text(slow)
    (f.root / "bin/curl").chmod(0o700)
    # Refuses anything but one whole group: Linux's `kill` takes `-1234` without `--` for `-1`, everything.
    executable(f.root / "bin/kill", f'#!/bin/sh\necho "$*" >> "{f.root}/kills"\n[ "$1 $2" = "-KILL --" ] && exec /bin/kill "$@"\n')
    result = f.root / "result.json"
    marker = f.root / "cancel"
    marker.write_text("")
    env = f.env()
    done = subprocess.Popen(
        [BIN, "__catalog", str(result), str(marker), str(f.dsh), "update"],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    for _ in range(200):
        if (f.root / "curl-started").exists() or done.poll() is not None:
            break
        time.sleep(0.02)
    assert (f.root / "curl-started").exists() and done.poll() is None
    marker.unlink()
    try:
        done.wait(timeout=5)
    except subprocess.TimeoutExpired:
        done.kill()
        raise
    assert done.returncode == 0, done.returncode
    answer = json.loads(result.read_text())
    assert not answer["ok"] and "canceled" in answer["text"], answer
    kills = (f.root / "kills").read_text().splitlines()
    assert kills and all(re.fullmatch(r"-KILL -- -\d+", line) for line in kills), kills
    assert f.selected() is None and not f.generations()


def overlay_release_validation(f):
    # Unsupported range, deprecated and unverifiable releases.
    (f.root / "probe.json").write_text(json.dumps({"adapter": "a", "range": ">=1.9.0", "catalog": "1.9.0", "schema": 6}))
    (f.root / "registry.json").write_text(json.dumps({"versions": {}}) + "\n")
    ok, message = f.run()
    assert not ok and 'Unsupported Pi AI version range ">=1.9.0".' in message, message
    f.installed("1.9.0")
    good_integrity = "sha512-" + base64.b64encode(b"A" * 64).decode()
    url = REGISTRY + "x.tgz"
    def release(integrity=good_integrity, tarball=url):
        return {"dist": {"integrity": integrity, "tarball": tarball}}
    old = release()
    old["deprecated"] = "broken"
    listing = {"versions": {
        "1.8.0": release(), "1.9.2": release(), "1.10.0": release(),
        "1.11.0": old, "1.12.0-rc.1": release(), "2.0.0": release(),
    }}
    (f.root / "registry.json").write_text(json.dumps(listing) + "\n")
    # Registry says 1.10.0; download fails because pi-1.10.0.tgz does not exist.
    ok, message = f.run()
    assert not ok and "curl failed" in message, message
    for integrity, tarball in (("sha1-AAAA", url), ("sha512-AAAA", url), (good_integrity, "https://example.com/x.tgz")):
        (f.root / "registry.json").write_text(json.dumps({"versions": {"1.9.0": release(integrity, tarball)}}) + "\n")
        # Installed is up to date? The registry version equals installed, so force catalog 1.8.0.
        f.installed("1.8.0")
        ok, message = f.run()
        assert not ok and "no verifiable download for Pi AI 1.9.0" in message, message


def overlay_lock(f):
    f.publish("1.10.0")
    # Another operation holds the store's lock sentinel.
    f.store.mkdir(parents=True, exist_ok=True)
    lock = f.store / ".lock.lock"
    lock.write_text("")
    import fcntl
    fd = os.open(lock, os.O_RDWR)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        ok, message = f.run()
        assert not ok and message == "Another catalog operation is running.", message
    finally:
        os.close(fd)


def runtime_stages_selects_and_rolls_back(f):
    assert f.selected() is None
    f.root.joinpath("registry.json").write_text(json.dumps(["1.10.0", "1.9.9", "1.11.0-rc.1"]) + "\n")
    ok, message = f.run()
    assert ok and "1.9.0 → 1.10.0 verified" in message, message
    first = f.selected()
    assert len(f.generations()) == 1
    source = f.root / "runtime"
    assert first.joinpath("package.json").read_text() == source.joinpath("package.json").read_text()
    assert first.joinpath("pnpm-lock.yaml").read_text() == "generated lock with 1.10.0\n"
    assert first.joinpath("pnpm-workspace.yaml").read_text() == (
        "packages:\n  - '.'\noverrides:\n"
        "  '@deepseek-ai/dsh-llm-pi-ai>@earendil-works/pi-ai': '1.10.0'\n"
    )
    calls = f.calls()
    stage = first
    assert calls.splitlines() == [
        f"node read {source}",
        f"view {PI}@^1.9.0 version --json {stage}",
        f"install --no-frozen-lockfile --ignore-scripts {stage}",
        f"node verify {stage}",
        f"dsh --version {stage}",
    ], calls
    assert "1.10.0 is already up to date" in f.run()[1]
    assert len(f.generations()) == 1
    (f.root / "registry.json").write_text('"1.10.1"\n')
    assert "1.10.0 → 1.10.1 verified" in f.run()[1]
    second = f.selected()
    assert second != first and len(f.generations()) == 2
    state = json.loads((f.store / "selection.json").read_text())
    assert state["active"] == second.name and state["previous"] == first.name
    for name in ("package.json", "pnpm-lock.yaml"):
        original = (source / name).read_text()
        (source / name).write_text("changed since staging\n")
        assert f.selected() is None
        (source / name).write_text(original)
        assert f.selected() == second
    calls = f.calls()
    assert "rolled back" in f.run(True)[1] and f.selected() == first
    assert "rolled back" in f.run(True)[1] and f.selected() is None
    assert json.loads((f.store / "selection.json").read_text()) == {"active": None, "previous": None}
    assert f.run(True) == (True, "No catalog update to roll back.")
    assert len(f.generations()) == 2 and f.calls() == calls
    # Only the one in use and the one before it are kept.
    for version in ("1.10.2", "1.10.3", "1.10.4"):
        (f.root / "registry.json").write_text(f'"{version}"\n')
        assert f.run()[0]
    state = json.loads((f.store / "selection.json").read_text())
    assert [g.name for g in f.generations()] == sorted([state["active"], state["previous"]]), f.generations()


def runtime_check(f):
    (f.root / "registry.json").write_text('"1.10.0"\n')
    ok, message = f.run(check=True)
    assert ok and message == "Pi AI 1.9.0 → 1.10.0 is available for this Harness. Run /update-catalog to stage it for the next launch.", message
    assert not f.store.exists() and not f.generations()
    assert "node read" in f.calls() and "view " in f.calls() and "install " not in f.calls()
    assert f.run()[0]
    first = f.selected()
    (f.root / "registry.json").write_text('"1.10.1"\n')
    before = (f.store / "selection.json").read_bytes()
    calls_before = f.calls()
    ok, message = f.run(check=True)
    assert ok and message == "Pi AI 1.10.0 → 1.10.1 is available for this Harness. Run /update-catalog to stage it for the next launch.", message
    assert f.selected() == first and len(f.generations()) == 1
    assert (f.store / "selection.json").read_bytes() == before
    new_calls = f.calls()[len(calls_before):].splitlines()
    assert all(c.startswith("node read ") or c.startswith("view ") for c in new_calls), new_calls
    (f.root / "registry.json").write_text('"1.10.0"\n')
    assert f.run(check=True) == (True, "Pi AI 1.10.0 is already up to date for this Harness.")
    assert not list((f.root / "tmp").glob("dshblood-catalog-check-*"))


def runtime_failures_keep_selection(f):
    (f.root / "registry.json").write_text('"1.10.0"\n')
    assert f.run()[0]
    first = f.selected()
    before = (f.store / "selection.json").read_bytes()
    (f.root / "registry.json").write_text(json.dumps(["1.10.1-rc.1"]) + "\n")
    ok, message = f.run()
    assert not ok and "no compatible stable" in message, message
    assert f.calls().count("install ") == 1
    assert (f.store / "selection.json").read_bytes() == before and len(f.generations()) == 1
    (f.root / "registry.json").write_text('"1.10.1"\n')
    for scenario, expected in (
        ("install", "fixture install failed"), ("verify", "fixture adapter import failed"),
        ("catalog", "did not load the requested catalog"), ("harness", "did not load the requested catalog"),
        ("adapter", "did not load the requested catalog"), ("cli", "did not load the requested catalog"),
        ("drift", "base Harness changed during the update"),
    ):
        (f.root / "scenario").write_text(scenario + "\n")
        ok, message = f.run()
        assert not ok and expected in message, (scenario, message)
        assert (f.store / "selection.json").read_bytes() == before and len(f.generations()) == 1
        if scenario == "drift":
            assert f.selected() is None
            (f.root / "runtime/pnpm-lock.yaml").write_text("original pnpm lock fixture\n")
        assert f.selected() == first
    (f.root / "scenario").write_text("ok\n")
    assert "1.10.0 → 1.10.1 verified" in f.run()[1]
    assert f.selected() != first and len(f.generations()) == 2


def runtime_refuses_wrappers_and_locked(f):
    wrapper = f.root / "bin/node"
    result = f.root / "result.json"
    done = subprocess.run([BIN, "__catalog", str(result), str(f.root / "cancel"), str(wrapper), "update"], env=f.env(), capture_output=True, timeout=30)
    assert result.exists(), (done.returncode, done.stdout, done.stderr)
    answer = json.loads(result.read_text())
    assert not answer["ok"] and "not a wrapper" in answer["text"], answer
    assert not f.calls() and not f.store.exists()
    (f.root / "registry.json").write_text('"1.10.0"\n')
    for name in (".npmrc", "pnpm-workspace.yaml"):
        config = f.root / "runtime" / name
        config.write_text("# fixture\n")
        ok, message = f.run()
        assert not ok and "without local workspace or npm configuration" in message, message
        assert f.selected() is None and not f.generations()
        assert "install " not in f.calls()
        config.unlink()
    f.store.mkdir(parents=True, exist_ok=True)
    lock = f.store / ".lock.lock"
    lock.write_text("")
    import fcntl
    fd = os.open(lock, os.O_RDWR)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    calls = f.calls()
    try:
        ok, message = f.run()
        assert not ok and message == "Another catalog operation is running.", message
        assert f.calls() == calls and not f.generations()
    finally:
        os.close(fd)
    ok, _ = f.run()
    assert ok and f.selected() is not None


def main():
    tests = [
        ("overlay", "updates", overlay_updates_prune_and_roll_back),
        ("overlay", "failures", overlay_failures_keep_selection),
        ("overlay", "harness", overlay_harness_update),
        ("overlay", "check", overlay_check),
        ("overlay", "desktop", overlay_desktop),
        ("overlay", "cancel", overlay_cancel),
        ("overlay", "release", overlay_release_validation),
        ("overlay", "lock", overlay_lock),
        ("runtime", "stages", runtime_stages_selects_and_rolls_back),
        ("runtime", "check", runtime_check),
        ("runtime", "failures", runtime_failures_keep_selection),
        ("runtime", "wrappers", runtime_refuses_wrappers_and_locked),
    ]
    for kind, name, check in tests:
        print(f"{kind} {name}...", end=" ", flush=True)
        isolated(kind, check)
        print("ok")
    # Desktop detection is checked by its own fixture inside the overlay test.
    print("all catalog tests passed")


if __name__ == "__main__":
    main()
