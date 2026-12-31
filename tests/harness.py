"""Runs dshblood on a real Harness with a throwaway home and a local fake model."""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from term import Term, plain_environment

HERE = Path(__file__).parent
DESKTOP = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"


# Where dshblood keeps its data in a home.
DATA = "Library/Application Support" if sys.platform == "darwin" else ".local/share"


class Live:
    def __init__(self, binary, cols=100, rows=30, pace=2, words=60, dsh=DESKTOP, model="mock/big", extra=(), blocks=False, temp=None, after=None, folder=None, saved=None, env=None, jobs=False, inherited=None):
        """`after` is an ended `Live` whose home, and so whose sessions, this one goes on with. With `inherited`, those providers
        and the model's come from a bundle, and the profile adds nothing: what it says of providers would replace them all."""
        self.tmp = after.tmp if after else tempfile.TemporaryDirectory()
        self.keep = False
        self.dsh = Path(dsh)
        root = Path(self.tmp.name).resolve()
        self.work = folder or root / "work"
        profile = root / "home/profiles/sdk"
        self.temp = root / "t"
        for folder in (self.work, profile, self.temp):
            folder.mkdir(parents=True, exist_ok=True)
        assert os.access(binary, os.X_OK), binary
        # With `saved`, the home is found as in everyday use, and dshrs has that model saved.
        if saved:
            state = root / ("Library/Application Support/dshrs/state" if sys.platform == "darwin" else ".local/state/dshrs")
            state.mkdir(parents=True, exist_ok=True)
            (state / "config.json").write_text(json.dumps({"enter": "steer", "model": saved}))
        self.model = subprocess.Popen(["node", str(HERE / "fake_model.mjs"), str(pace), str(words)],
                                      stdout=subprocess.PIPE, text=True, env=plain_environment())
        port = self.model.stdout.readline().strip()
        provider = {"displayName": "Mock", "api": "openai-completions", "apiKeyEnv": "MOCK_KEY",
                    "baseURL": f"http://127.0.0.1:{port}/v1",
                    "models": [{"id": "big", "contextWindow": 1_000_000, "maxTokens": 4096},
                               {"id": "deep/small", "name": "Deep Small", "contextWindow": 100_000, "maxTokens": 4096,
                                "reasoningEfforts": {"low": "low", "high": "high"}}]}
        if blocks:                              # a model that keeps the blocks of a message apart
            provider |= {"api": "anthropic-messages", "baseURL": f"http://127.0.0.1:{port}"}
        patch = profile / "cordis.patch.yml"
        if after:                               # keeps what was changed there; only the model's address is new
            patch.write_text(re.sub(r"http://127\.0\.0\.1:\d+(/v1)?", provider["baseURL"], patch.read_text()))
        elif not inherited:
            patch.write_text(json.dumps([{"id": "llm-pi-ai", "config": {"providers": {"mock": provider}}}]))
        if inherited:
            bundle = profile / "node_modules/inherited-test"
            bundle.mkdir(parents=True)
            (bundle / "package.json").write_text(json.dumps({"name": "inherited-test", "version": "0.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}}}))
            (bundle / "cordis.patch.yml").write_text(json.dumps([{"id": "llm-pi-ai", "config": {"providers": {"mock": provider, **inherited}}}]))
            (profile / "package.json").write_text(json.dumps({"name": "dsh-profile-sdk", "private": True, "dependencies": {}, "dsh": {"profile": {
                "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app", "inherited-test"]}}}))
        # Stand-ins, so that no test touches the user's clipboard or browser.
        tools = root / "bin"
        tools.mkdir(exist_ok=True)
        self.copied, self.browsed = root / "copied", root / "browsed"
        # What is on the clipboard, for a test to write.
        self.clip_image, self.clip_text = root / "clip.png", root / "clip.txt"
        for name, script in (("osascript", f'for to; do :; done; case "$*" in *AVAudioRecorder*) cp "{HERE}/fixtures/voice.wav" "$to"; while [ ! -e "$to.stop" ]; do sleep 0.05; done;; *) cp "{self.clip_image}" "$to";; esac'),
                             ("arecord", f'tail -c 32000 "{HERE}/fixtures/voice.wav"; exec sleep 30'), ("pbpaste", f'cat "{self.clip_text}"'),
                             ("xclip", f'case "$*" in *image*) cat "{self.clip_image}";; *) cat "{self.clip_text}";; esac')):
            (tools / name).write_text(f"#!/bin/sh\n{script}\n")
            (tools / name).chmod(0o755)
        for name, script in (("pbcopy", f"cat > '{self.copied}'"), ("open", f"printf %s \"$1\" > '{self.browsed}'")):
            (tools / name).write_text(f"#!/bin/sh\n{script}\n")
            (tools / name).chmod(0o755)
        local = {"PATH": f"{tools}:{os.environ['PATH']}", "WAYLAND_DISPLAY": "", "DSHRS_WHALE": "off", "SSH_CONNECTION": "", "SSH_TTY": "",
                 # Nothing listens there, so no sound can leave this machine.
                 "DSHBLOOD_VOICE_URL": "ws://127.0.0.1:9/"}
        # With `jobs`, it can be suspended.
        shell = [sys.executable, str(HERE / "jobs.py")] if jobs else []
        self.term = Term([*shell, binary, "--dsh", dsh, *([] if saved else ["--home", str(root / "home")]), *(["--model", model] if model else []), *extra],
                         cols, rows, {"HOME": str(root), **({"DSH_HOME": str(root / "home")} if saved else {}), "MOCK_KEY": "sk-test", "TMPDIR": temp or str(self.temp),
                                      "DSH_TELEMETRY_DISABLED": "1", **local, **(env or {})}, str(self.work))

    def tmp_path(self):
        return Path(self.tmp.name)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.term.child.close(force=True)
        self.model.kill()
        self.model.wait()
        if not self.keep:
            self.tmp.cleanup()

    def harness(self):
        """The process ids of Harness, dshblood's only child."""
        out = subprocess.run(["pgrep", "-P", str(self.term.child.pid)], capture_output=True, text=True)
        return [int(pid) for pid in out.stdout.split()]
