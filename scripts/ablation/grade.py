"""Grade replicates: python3 grade.py <run id>... | all (every finished, ungraded run). Saves its diff, then scores
hidden probes (0-6, the share of the task's required tests that pass) and gates
(0-4: build, typecheck, lint, repo checks, the replicate's own unit suite)."""
import json
import os
import re
import shutil
import subprocess
import sys

from common import HERE, OUT, WORK, runs, task

def grade(run: dict) -> None:
    spec, repo = task(run["task"]), os.path.join(WORK, run["id"])
    env = {**os.environ, "TMPDIR": os.path.join(repo, ".tmp")}
    os.makedirs(env["TMPDIR"], exist_ok=True)
    os.makedirs(os.path.join(OUT, "grades"), exist_ok=True)
    sh = lambda cmd: subprocess.run(cmd, shell=True, cwd=repo, env=env, capture_output=True, text=True, timeout=900)
    log = lambda name, out: open(os.path.join(OUT, "grades", f"{run['id']}.{name}.log"), "w").write(out.stdout[-20000:] + out.stderr[-20000:])

    root = sh("git rev-list --max-parents=0 HEAD").stdout.split()[0]
    sh("git add -A")
    open(os.path.join(OUT, "grades", f"{run['id']}.diff"), "w").write(sh(f"git diff --cached {root}").stdout)
    files = sh(f"git diff --cached --name-only {root}").stdout.split()

    gates = {}
    for name, cmd in [
        ("build", "bun run build"),
        ("typecheck", "bun run typecheck"),
        ("lint", "bun run lint && bun run lint:rules"),
        ("repo", "bun x --no-install knip --production && bun x --no-install knip && bun scripts/check-clones.ts && bun scripts/check-stylesheets.ts"),
        ("unit", "bun run test"),
    ]:
        out = sh(cmd)
        gates[name] = out.returncode == 0
        log(name, out)

    for probe in spec["probes"]:
        shutil.copy(os.path.join(HERE, "tasks", run["task"], probe["from"]), os.path.join(repo, probe["to"]))
    out = sh(spec["command"])
    log("probes", out)
    text = out.stdout + out.stderr
    # bun prints only failing test names off a TTY; a test passed when the file ran in full and it did not fail.
    counts = {kind: int(m.group(1)) if (m := re.search(rf"^\s*(\d+) {kind}$", text, re.M)) else 0 for kind in ("pass", "fail")}
    ran = counts["pass"] + counts["fail"] == spec["tests"]
    probes = {name: ran and f"(fail) {name} [" not in text for name in spec["required"]}
    sh("git checkout -- . && git clean -fdq -e .tmp -e node_modules -e dist")

    result = {**run, "files": files, "gates": gates, "probes": probes,
              "probe_score": round(6 * sum(probes.values()) / len(probes), 2), "gate_score": round(0.8 * sum(gates.values()), 2)}
    json.dump(result, open(os.path.join(OUT, "grades", f"{run['id']}.json"), "w"), indent=1)
    print(json.dumps({k: result[k] for k in ("id", "task", "cond", "probe_score", "gate_score")}))

finished = lambda run: os.path.exists(path := os.path.join(OUT, "transcripts", f"{run['id']}.jsonl")) and any(
    '"type":"result"' in line or '"type":"agent_end"' in line for line in open(path))
for run in runs():
    if run["id"] in sys.argv[1:] or (sys.argv[1:] == ["all"] and finished(run) and not os.path.exists(os.path.join(OUT, "grades", f"{run['id']}.json"))):
        grade(run)
