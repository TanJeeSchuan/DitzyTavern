"""Blind judging with a model other than the implementers': python3 judge.py.
Each graded diff (Markdown hunks and index lines removed) is scored alone, under a random id and in a
shuffled order, through `codex exec` (JUDGE_MODEL, default gpt-6.3-astra; JUDGE_EFFORT, default high)
from a directory outside the repo so no AGENTS.md loads. Writes .scratch/ablation/judged.json."""
import json
import os
import random
import re
import secrets
import subprocess
from concurrent.futures import ThreadPoolExecutor

from common import HERE, OUT, runs

CWD = os.path.join(os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")), "ditzy-judge")
os.makedirs(CWD, exist_ok=True)
SCHEMA = {"type": "object", "additionalProperties": False, "required": ["correctness", "fit", "tests", "scope", "rationale"], "properties": {
    "correctness": {"type": "integer", "minimum": 0, "maximum": 4},
    "fit": {"type": "integer", "minimum": 0, "maximum": 3},
    "tests": {"type": "integer", "minimum": 0, "maximum": 2},
    "scope": {"type": "integer", "minimum": 0, "maximum": 1},
    "rationale": {"type": "string"}}}


def blind(diff: str) -> str:
    sections = re.split(r"(?m)^(?=diff --git )", diff)
    kept = [section for section in sections if section and not re.match(r"diff --git a/\S+\.md ", section)]
    return re.sub(r"(?m)^index [0-9a-f]+\.\.[0-9a-f]+.*\n", "", "".join(kept))


def judge(item):
    blind_id, run = item
    folder = os.path.join(HERE, "tasks", run["task"])
    candidate = blind(open(os.path.join(OUT, "grades", f"{run['id']}.diff")).read()) or "(empty diff: no changes)"
    prompt = f"""You grade one code change for a TypeScript (Bun, Elysia, React) repository. Grade only from what is shown.

TASK GIVEN TO THE DEVELOPER:
{open(os.path.join(folder, "prompt.md")).read()}

RUBRIC (integers):
- correctness 0-4: does the change do what the task asks, including edge cases, without breaking existing behaviour?
- fit 0-3: does it follow the patterns visible in the surrounding code (layering, reusing existing helpers and SDK, one home per fact, no duplicated logic, no needless abstractions)?
- tests 0-2: does it add or update tests that would fail on the bug or a plausible wrong implementation, with meaningful assertions?
- scope 0-1: is it limited to the task (no unrelated edits, no speculative extras)?

ONE ACCEPTABLE SOLUTION (not the only correct one; do not penalize different but sound approaches):
```diff
{blind(open(os.path.join(folder, "reference.diff")).read())}
```

CHANGE TO GRADE (id {blind_id}):
```diff
{candidate[:120000]}
```

Return the scores and a rationale of at most 80 words."""
    schema, result = os.path.join(CWD, f"{blind_id}.schema.json"), os.path.join(CWD, f"{blind_id}.out.json")
    json.dump(SCHEMA, open(schema, "w"))
    subprocess.run(["codex", "exec", "-m", os.environ.get("JUDGE_MODEL", "gpt-6.3-astra"), "-c", f"model_reasoning_effort={os.environ.get('JUDGE_EFFORT', 'high')}",
                    "-c", "mcp_servers={}", "-s", "read-only", "--ephemeral", "--skip-git-repo-check", "--output-schema", schema, "-o", result, "-"],
                   input=prompt, cwd=CWD, capture_output=True, text=True, timeout=1800, env={**os.environ, "TMPDIR": CWD})
    scores = json.load(open(result))
    return run["id"], {"blind": blind_id, **scores, "judge_score": scores["correctness"] + scores["fit"] + scores["tests"] + scores["scope"]}


items = [("j" + secrets.token_hex(3), run) for run in runs() if os.path.exists(os.path.join(OUT, "grades", f"{run['id']}.json"))]
random.shuffle(items)
with ThreadPoolExecutor(6) as pool:
    judged = dict(pool.map(judge, items))
json.dump(judged, open(os.path.join(OUT, "judged.json"), "w"), indent=1)
print(f"judged {len(judged)}")
