"""Paths and run lists shared by the ablation scripts."""
import glob
import json
import os
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = subprocess.run(["git", "-C", HERE, "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=True).stdout.strip()
OUT = os.path.join(ROOT, ".scratch", "ablation")  # transcripts, diffs, grades: never visible to a replicate
WORK = os.path.join(ROOT, ".scratch", "work")  # one repo per replicate
TASKS = sorted(os.listdir(os.path.join(HERE, "tasks")))


def task(name: str) -> dict:
    return json.load(open(os.path.join(HERE, "tasks", name, "task.json")))


def runs() -> list[dict]:
    return [run for path in sorted(glob.glob(os.path.join(OUT, "mapping-*.json"))) for run in json.load(open(path))]
