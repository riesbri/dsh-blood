#!/usr/bin/env python3
"""A scripted Harness for dshrs that replays the fixture named by $REPLAY."""
import json
import os
import sys

seq = 0


def send(frame):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", **frame}) + "\n")
    sys.stdout.flush()


def event(session, kind, data):
    global seq
    seq += 1
    send({"method": "session.event", "params": {
        "sessionId": session, "event": {"type": kind, "seq": seq, "time": 0, "data": data}}})


def status(session, value):
    send({"method": "session.status", "params": {"sessionId": session, "status": value}})


with open(os.environ["REPLAY"], encoding="utf-8") as fixture:
    lines = [json.loads(line) for line in fixture]

for line in sys.stdin:
    request = json.loads(line)
    method, ident, params = request["method"], request["id"], request.get("params") or {}
    result = {}
    if method == "session/query":
        session = params["sessionId"]
        content = [{"type": "text", "text": params["contentBlocks"][0]["text"]}]
        event(session, "agent/inbox/spliced", {"target": "next-turn", "start": 0, "inserted": [{"content": content}]})
        status(session, "running")
        event(session, "turn/start", {"turn": 1})
        event(session, "agent/inbox/spliced", {"target": "next-turn", "start": 0, "removedCount": 1, "inserted": []})
        result = {"kind": "prompt", "messageId": "m1"}
    elif method == "session/wait":
        session = params["sessionId"]
        for entry in lines[1:]:
            event(session, entry["type"], entry["data"])
        event(session, "turn/end", {"turn": 1, "reason": {"kind": "completed"}})
        status(session, "idle")
    send({"id": ident, "result": result})
    if method == "shutdown":
        break
