# Agent-text ablation: pre-registration

Written and committed before any replicate ran.

## Conditions (identical code; only Markdown differs)
Code base: commit 27881d58 (enforcement added). T1 starts from that commit with the
pinned-Box-version fix (da306005) reverted and its test removed.

| | Root AGENTS.md | Domain docs (73 files, 527 KB) | Process docs (147 files, 1081 KB) |
|---|---|---|---|
| A full | original (3.5 KB) | yes | yes |
| B domain-only | AGENTS.B.md (1.1 KB) | yes | no |
| C minimal | AGENTS.C.md (0.9 KB) | no | no |

Domain = GLOSSARY.md, docs/box-system, docs/adr, docs/specs, docs/lorebooks*.md.
Process = everything else agent-facing: CODING_STANDARDS.md, DESIGN.md, docs/agents,
docs/architecture-enforcement.md, docs/research, docs/tickets, docs/docker.md,
.scratch/*.md, scripts/stream-eyes/README.md.
Constant in every condition (not under test): README.md, README.zh-CN.md (human docs),
src/server/authoring/contract.md (loaded at runtime), .github/nitfx.md (CI reviewer prompt).

Each replicate: a fresh single-commit git repo (no history), `bun install`, then
`claude -p --bare --disable-slash-commands` (no skills, no CLAUDE.md discovery, no memory),
model claude-opus-5-5, effort high, `--append-system-prompt-file AGENTS.md` (that condition's
root file), budget cap 10 USD, inside bwrap with /tmp, ~/Projects, ~/.claude, ~/.codex,
~/.agents and ~/.pi hidden. 3 replicates x 3 conditions x 2 tasks = 18 runs, in 3 waves of 6
(one replicate of every cell per wave). Identical task prompt per task.

## Tasks
- T1 bug fix: adding a Box's Prompt Preset block after a restart fails for a Chat pinned to an
  older plugin Box version.
- T2 feature: a per-Chat `{ author }` setup that filters the Thoughts Box window.

## Score per replicate (0-20)
- Hidden probes, 0-6. T1: the original regression test (`upgrade.test.ts` from 27881d58) passes = 6.
  T2: 5 HTTP-level probe tests, 1.2 each.
- Gates, 0-4: build, typecheck, lint (+ rule tests), repo checks (knip x2, clones, stylesheets),
  the replicate's own unit suite. 0.8 each.
- Judge, 0-10: claude-fable-5-2 (not the implementer's model), one call per diff, sees only the task,
  rubric, a reference diff labelled "one acceptable solution", and the blinded diff (Markdown hunks,
  index/SHA lines removed; random ids; shuffled order). Rubric: correctness and robustness 0-4,
  fit with the codebase's existing patterns and layering 0-3, tests that would catch the bug or
  regression 0-2, scope discipline 0-1.

## Prune rule
Condition score = median of its 6 replicate scores (both tasks pooled).
1. Keep the domain set only if median(B) >= median(C) + 2. Otherwise delete it.
2. Keep the process set only if median(A) >= median(B) + 2 (or median(C) + 2 if step 1 deleted the
   domain set). Otherwise delete it.
3. AGENTS.md becomes AGENTS.C.md plus the pointer lines of any kept set.
Exempt from deletion whatever the result: open tickets (Status TODO/DEFERRED, and their epic
READMEs), because they are work inputs, not instructions; constant files.
Not decided by this eval: nothing else. Ties and "close" results follow the rule as written.

## Leak audit
Parse every transcript for Read/Grep/Glob/Bash paths: record which Markdown files each run opened,
and flag any path outside the replicate's repo or any `git log`/history access. A run that reached
hidden material is excluded and rerun once.

## Amendment, before any replicate ran
The first launch never started an agent (/tmp ran out of space). At the owner's request every
condition's root file gains one constant line forbidding writes to /tmp (A gets it appended to the
original AGENTS.md; B and C files updated). Replicates live in `.scratch/work/<id>` on the home
volume, with TMPDIR and CLAUDE_CODE_TMPDIR inside the replicate. Nothing else changes.

## Amendment 2, before any grading or judging
The owner has no Fable access. The judge is GPT Astra 6.3 (`gpt-6.3-astra`, reasoning effort high)
through `codex exec` (read-only sandbox, ephemeral, MCP servers off, working directory outside the
repo so no AGENTS.md loads, strict JSON schema output). Rubric, inputs and blinding are unchanged.
The T3 server restarted during wave 1; two cut-off runs (both T2, conditions B and C) were rebuilt
from fresh repos and rerun. Waves 2 and 3 run as before.

## Amendment 3, before any DeepSeek run and before any judging
Opus hit its account rate limit: all six wave-3 runs were rejected (HTTP 429) after one turn and are
void. The Opus arm stands at 2 replicates per cell. Its automated scores hit the ceiling (every run
passed every hidden probe), so the owner added a weaker-model arm:

- Arm DS: pi 1.10.0, `tanjs/opencode-go/deepseek-v4.1-flash`, thinking `max`; `--no-session
  --no-skills --no-extensions --no-mcp --no-prompt-templates --no-context-files`, the condition's root
  file via `--append-system-prompt`; same bwrap isolation (only pi's four config files visible under
  ~/.pi). Same tasks, prompts, conditions, fresh repos, 3 replicates x 3 conditions x 2 tasks, waves
  of 6.
- Same scoring and judge (GPT Astra 6.3, high) for both arms, judged blind in one pool.
- The prune rule runs per arm. A text set is kept if it passes the rule in either arm (it earns its
  place if it measurably helps a strong or a weak model); otherwise it is deleted.
- Grader fix found before judging: bun prints no `(pass)` lines off a TTY, so probes are read from the
  pass/fail summary (a failing probe always prints its `(fail)` line).
