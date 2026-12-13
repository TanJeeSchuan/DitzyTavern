#!/usr/bin/env bash
# waves.sh <claude|pi>: run every planned replicate without a finished transcript, one wave at a
# time, all of a wave in parallel. Rerunning resumes; a cut-off replicate is rebuilt from scratch.
set -uo pipefail
arm=$1
HERE=$(cd "$(dirname "$0")" && pwd) ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
OUT=$ROOT/.scratch/ablation
pending() { python3 - "$OUT/mapping-$arm.json" "$OUT/transcripts" "$1" <<'PY'
import json, os, sys
plan, transcripts, wave = json.load(open(sys.argv[1])), sys.argv[2], int(sys.argv[3])
done = lambda run: os.path.exists(f"{transcripts}/{run['id']}.jsonl") and any(
    '"type":"result"' in line or '"type":"agent_end"' in line for line in open(f"{transcripts}/{run['id']}.jsonl"))
for run in plan:
    if run["wave"] == wave and not done(run): print(f"{run['id']}:{run['task']}:{run['cond']}")
PY
}
for wave in $(python3 -c "import json,sys; print(*sorted({r['wave'] for r in json.load(open(sys.argv[1]))}))" "$OUT/mapping-$arm.json"); do
	echo "wave $wave start $(date +%T)"
	for item in $(pending "$wave"); do
		IFS=: read -r id task cond <<< "$item"
		rm -rf "$ROOT/.scratch/work/$id"
		"$HERE/make_repo.sh" "$task" "$cond" "$ROOT/.scratch/work/$id"
		"$HERE/run.sh" "$arm" "$id" "$task" &
	done
	wait
	echo "wave $wave end $(date +%T)"
done
echo "ALL DONE"
