# AGENTS.md
- YAGNI: make the smallest change that solves the task; prefer one-liners.
- Backward compatibility is not a goal. Remove obsolete paths; add no compatibility layers or fallbacks.
- `bun run build && bun run check` must pass before you finish. `bun run test:e2e` runs the Playwright user flows; UI is covered there, not by component tests.
- A bug fix comes with a test that fails before the fix. Every assertion must reject a plausible wrong behaviour.
- Removing a Box SDK export, Box hook, HTTP command or stored-value kind is the owner's call: raise it instead of deleting it.
- The dev database is disposable: clear tables rather than migrate data by hand.
- Read `CODING_STANDARDS.md` before writing or reviewing code. For UI work, follow `DESIGN.md`. Name domain concepts as `GLOSSARY.md` defines them.
- Never write to `/tmp`: it is a small RAM-backed tmpfs shared with the desktop. Put scratch files and temp directories under the repo's gitignored `.scratch/`, and point `TMPDIR` there for tools that need a temp directory.
- After using dev or e2e servers, free ports 3000 and 5173 with `bun run dev:stop`.
