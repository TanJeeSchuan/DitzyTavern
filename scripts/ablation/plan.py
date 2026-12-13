"""Plan one arm: python3 plan.py <claude|pi> [replicates=3]. Writes .scratch/ablation/mapping-<arm>.json.
Each wave holds one replicate of every task x condition cell, so load and outages hit every condition alike."""
import json
import os
import secrets
import sys

from common import OUT, TASKS

arm, replicates = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 3
os.makedirs(OUT, exist_ok=True)
plan = [{"id": "r" + secrets.token_hex(4), "arm": arm, "task": task, "cond": cond, "wave": wave}
        for wave in range(1, replicates + 1) for task in TASKS for cond in "ABC"]
json.dump(plan, open(os.path.join(OUT, f"mapping-{arm}.json"), "w"), indent=1)
print(f"planned {len(plan)} runs")
