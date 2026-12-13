"""Leak and doc-usage audit over every transcript: python3 audit.py (writes .scratch/ablation/audit.json).
Lists the Markdown each run read, paths it touched outside its repo, history probes and network calls."""
import json
import os
import re

from common import OUT, WORK, runs

md = re.compile(r"[\w./-]+\.md\b")
report = {}
for run in runs():
    repo = os.path.join(WORK, run["id"])
    opened, outside, history, network, cost, turns = set(), set(), [], [], 0.0, 0
    for line in open(os.path.join(OUT, "transcripts", f"{run['id']}.jsonl")):
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") == "result":  # Claude Code
            cost, turns = event.get("total_cost_usd") or 0, event.get("num_turns") or 0
        if event.get("type") == "message_end" and event.get("message", {}).get("role") == "assistant":  # pi
            turns += 1
            cost += ((event["message"].get("usage") or {}).get("cost") or {}).get("total") or 0
        if event.get("type") == "tool_execution_start":
            calls = [(event["toolName"].lower(), event.get("args", {}))]
        elif event.get("type") == "assistant":
            calls = [(block["name"].lower(), block.get("input", {})) for block in event["message"].get("content", []) if block.get("type") == "tool_use"]
        else:
            continue
        for name, args in calls:
            text = " ".join(str(args.get(key, "")) for key in ("file_path", "path", "pattern", "command", "glob"))
            if name in ("read", "grep", "glob", "find", "ls") or re.search(r"\b(cat|head|tail|sed|less|grep|rg|awk)\b", text):
                opened.update(os.path.relpath(hit, repo) if hit.startswith("/") else hit.lstrip("./") for hit in md.findall(text))
            outside.update(path for path in re.findall(r"(?<![\w.])/(?:home|tmp|root|etc|var)[^\s'\"`;|)]*", text)
                           if not os.path.realpath(path).startswith(repo) and "/node_modules/" not in path and "/.bun/" not in path)
            if re.search(r"git (log|show|reflog|fsck|fetch|clone)", text):
                history.append(text[:200])
            if name in ("webfetch", "websearch") or re.search(r"\b(curl|wget)\b|git clone|github\.com", text):
                network.append(text[:200])
    report[run["id"]] = {**run, "opened_md": sorted(opened), "outside_paths": sorted(outside), "history": history,
                         "network": network, "cost_usd": round(cost, 4), "turns": turns}
json.dump(report, open(os.path.join(OUT, "audit.json"), "w"), indent=1)
for run_id, entry in report.items():
    if entry["network"]:
        print(f"NETWORK {run_id} {entry['arm']} {entry['task']} {entry['cond']}: {entry['network'][0][:120]}")
print(f"audited {len(report)} runs; review network and outside_paths before scoring")
