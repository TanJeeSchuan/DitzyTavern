#!/usr/bin/env bash
# run.sh <claude|pi> <run id> <task>
# One replicate, headless, in a bwrap sandbox that hides the main repo (and its git history,
# probes and other replicates) and the agents' own config, sessions and skills.
# Models come from CLAUDE_MODEL / CLAUDE_EFFORT or PI_PROVIDER / PI_MODEL / PI_THINKING.
set -uo pipefail
arm=$1 id=$2 task=$3
HERE=$(cd "$(dirname "$0")" && pwd) ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
OUT=$ROOT/.scratch/ablation R=$ROOT/.scratch/work/$id
prompt="$(cat "$HERE/tasks/$task/prompt.md" "$HERE/prompt-suffix.md")"
sandbox=(bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs "$ROOT"
	--tmpfs "$HOME/.claude" --tmpfs "$HOME/.codex" --tmpfs "$HOME/.agents" --tmpfs "$HOME/.pi")
if [[ $arm == pi ]]; then
	for f in auth.json models.json models-store.json settings.json; do sandbox+=(--ro-bind "$HOME/.pi/agent/$f" "$HOME/.pi/agent/$f"); done
	agent=(pi -p --mode json --offline --provider "${PI_PROVIDER:-tanjs}" --model "${PI_MODEL:-opencode-go/deepseek-v4.1-flash}" --thinking "${PI_THINKING:-max}"
		--no-session --no-skills --no-extensions --no-mcp --no-prompt-templates --no-themes --no-context-files --append-system-prompt "$R/AGENTS.md" "$prompt")
else
	# Only the auth parts of the user's Claude settings: apiKeyHelper and env.
	settings=$(python3 -c "import json,os; s=json.load(open(os.path.expanduser('~/.claude/settings.json'))); print(json.dumps({k: s[k] for k in ('apiKeyHelper', 'env') if k in s}))")
	agent=(claude -p --bare --disable-slash-commands --settings "$settings" --model "${CLAUDE_MODEL:-claude-opus-5-5}" --effort "${CLAUDE_EFFORT:-high}"
		--max-budget-usd 10 --no-session-persistence --dangerously-skip-permissions --append-system-prompt-file "$R/AGENTS.md" --output-format stream-json --verbose "$prompt")
fi
sandbox+=(--bind "$R" "$R" --bind "$HOME/.bun" "$HOME/.bun" --bind "$HOME/.cache" "$HOME/.cache"
	--setenv TMPDIR "$R/.tmp" --setenv CLAUDE_CODE_TMPDIR "$R/.tmp" --share-net --die-with-parent --chdir "$R")
mkdir -p "$OUT/transcripts"
"${sandbox[@]}" timeout 5400 "${agent[@]}" < /dev/null > "$OUT/transcripts/$id.jsonl" 2> "$OUT/transcripts/$id.err"
echo "exit $?" >> "$OUT/transcripts/$id.err"
