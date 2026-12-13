#!/usr/bin/env bash
# make_repo.sh <task> <A|B|C> <dest>
# A fresh single-commit repo: the task's code (base commit plus setup patch) with the
# condition's Markdown from the current HEAD. A: every text set, B: root + domain, C: root only.
# AGENTS.md lines naming a file the condition removed are dropped.
set -euo pipefail
task=$1 cond=$2 dest=$3
HERE=$(cd "$(dirname "$0")" && pwd) ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
spec=$HERE/tasks/$task/task.json
base=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['base'])" "$spec")
setup=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('setup', ''))" "$spec")
mkdir -p "$dest" && cd "$dest"
git -C "$ROOT" archive "$base" | tar -x
# patch, not git apply: inside this repo's .scratch, git apply would silently skip every path.
[[ -n $setup ]] && patch -p1 -s --no-backup-if-mismatch < "$HERE/tasks/$task/$setup"
# Drop the base's text under test and the harness, then add the condition's text from HEAD.
find . -name '*.md' -not -path './node_modules/*' | sed 's|^\./||' | python3 "$HERE/sets.py" | awk '$1 != "constant" {print $2}' | xargs -r rm -f
rm -rf scripts/ablation
keep=$(case $cond in A) echo "root domain process";; B) echo "root domain";; C) echo "root";; esac)
git -C "$ROOT" ls-files '*.md' | python3 "$HERE/sets.py" | awk -v keep=" $keep " 'index(keep, " " $1 " ") {print $2}' | xargs -r git -C "$ROOT" archive HEAD -- | tar -x
python3 - <<'PY'
import os, re
lines = open("AGENTS.md").read().splitlines(keepends=True)
kept = [line for line in lines if all(os.path.exists(path) for path in re.findall(r"`([\w./-]+\.md)`", line))]
open("AGENTS.md", "w").write("".join(kept))
PY
find . -type d -empty -not -path './.git/*' -delete
git init -q -b main && git add -A
GIT_AUTHOR_DATE="2026-12-01T00:00:00Z" GIT_COMMITTER_DATE="2026-12-01T00:00:00Z" git -c user.name=dev -c user.email=dev@example.com commit -qm "Initial commit"
printf '.tmp/\n' >> .git/info/exclude && mkdir -p .tmp
TMPDIR=$PWD/.tmp bun install --frozen-lockfile >/dev/null 2>&1
