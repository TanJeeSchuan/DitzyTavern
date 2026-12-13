"""Scorecard and prune decision: python3 score.py [--exclude id,id].
Total per run = probes (0-6) + gates (0-4) + judge (0-10). Per arm, a text set is kept only if the
median of the conditions that include it beats the next smaller condition by at least MARGIN; a set
kept in any arm stays. Exclude runs the audit caught reaching hidden material."""
import json
import os
import statistics
import sys

from common import OUT, runs

MARGIN = 2
excluded = set(sys.argv[sys.argv.index("--exclude") + 1].split(",")) if "--exclude" in sys.argv else set()
judged = json.load(open(os.path.join(OUT, "judged.json")))
scores = {}
for run in runs():
    path = os.path.join(OUT, "grades", f"{run['id']}.json")
    if run["id"] in excluded or not os.path.exists(path) or run["id"] not in judged:
        continue
    grade = json.load(open(path))
    scores.setdefault(run["arm"], {}).setdefault(run["cond"], []).append(round(grade["probe_score"] + grade["gate_score"] + judged[run["id"]]["judge_score"], 1))

kept = {"domain": False, "process": False}
print("| arm | A | B | C | B-C | A-C | A-B |\n|---|---|---|---|---|---|---|")
for arm, conds in scores.items():
    median = {cond: statistics.median(values) for cond, values in conds.items()}
    domain = median["B"] - median["C"] >= MARGIN
    process = median["A"] - (median["B"] if domain else median["C"]) >= MARGIN
    kept["domain"] |= domain
    kept["process"] |= process
    print(f"| {arm} (n={'/'.join(str(len(conds[c])) for c in 'ABC')}) | {median['A']} | {median['B']} | {median['C']} | "
          f"{median['B'] - median['C']:+} | {median['A'] - median['C']:+} | {median['A'] - median['B']:+} |")
print(f"\nkeep domain set: {kept['domain']}; keep process set: {kept['process']}")
