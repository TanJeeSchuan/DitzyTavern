# Agent-text ablation

Measures whether the repo's Markdown helps a coding agent. Agents do real tasks in three repos with identical code that differ only in their Markdown:
- **A:** every text set.
- **B:** `AGENTS.md` plus the domain docs (`GLOSSARY.md`, `docs/adr`).
- **C:** `AGENTS.md` alone.

`sets.py` assigns each file to a set. Code comes from each task's pinned base commit, and the Markdown from the current `HEAD`. In B and C, any `AGENTS.md` line naming a removed file is dropped.

Needs `bwrap`, `bun`, `claude` and/or `pi`, and `codex` for the judge. Everything runs from this folder. Output goes to `.scratch/ablation`, and the replicate repos to `.scratch/work`.

1. **Pre-register.** Copy the last `results/<date>/PREREGISTRATION.md` into a new dated folder, update it, and commit it before any run.
2. **Plan and run.** `python3 plan.py claude 3` (or `pi`), then `setsid nohup ./waves.sh claude > ../../.scratch/ablation/waves-claude.log 2>&1 &`. Rerun `waves.sh` to resume after an interruption.
3. **Grade and audit.**
   - Grade with `python3 grade.py all`, then run `python3 audit.py`.
   - Read `audit.json` before scoring. Exclude any run that reached the network or files outside its repo.
4. **Judge and score.**
   - `python3 judge.py`, then `python3 score.py --exclude <ids>`.
   - The scorer prints medians per arm and applies the prune rule: a text set stays only if it beats the next smaller condition by 2 points out of 20.
5. **Record.** Copy `grades/*.json`, `judged.json`, `audit.json` and the mappings into `results/<date>/`, and write `RESULTS.md`.

To add a task, create `tasks/<name>/` containing:
- `task.json`: base commit, optional setup patch, probes, probe command, test count, required tests.
- `prompt.md`.
- `reference.diff`.
- the probe files, named `*.probe` so the repo's own tooling skips them.

Check that the probes pass on the reference solution and fail on the base before you rely on them.
