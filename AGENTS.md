# AGENTS.md
Follow YAGNI principles, and prefer one-liner solutions.

Read `CODING_STANDARDS.md` before writing or reviewing code.

Box work (`src/boxes`, `src/box-sdk`, `src/server/box`, `src/client/box-windows`): start at `docs/box-system/README.md`, then follow its table to the files for your work.

Never write to `/tmp`: it is a small RAM-backed tmpfs shared with the desktop. Put scratch files and temp directories under the repo's gitignored `.scratch/`, and point `TMPDIR` there for tools that need a temp directory.

When you finish with the dev or e2e servers, free ports 3000 and 5173 with `bun run dev:stop`.

For UI work, follow DESIGN.md. UI tweaks get no component or snapshot tests; the user-flow e2e below is fine.

When the user asks for rapid UI iteration, keep the playwright-cli session running so screenshots stay fast.

## E2E
- `bun run test:e2e` runs Playwright (`e2e/*.spec.ts` for core flows; `src/boxes/<id>/*.spec.ts` for Box flows) against `e2e/server.ts`: one Bun server per worker, a fresh seeded SQLite database per test, Memory models unconfigured by default.
- Every provider call (chat, Decision Models over /systemone, embeddings, models, memory extraction) hits a scripted fake through the `llm` fixture; an unscripted call fails the test.
- After each test the fixture also fails if any captured Prompt Plan (from generation inspection) doesn't match a request the fake actually received. `llm.restart("crash" | "graceful")` relaunches the server on the same database; graceful shutdown uses an HTTP command because Windows signals force-kill the process.
- `llm.authoring(...replies)` scripts Creator Mode's coding agent: libfx sends real HTTP to the worker's `/__e2e/authoring/chat/completions`, which answers each request with the next reply's tool calls or text and logs it as an `authoring` call; story calls never reach it. Point a Chat Completions profile's request URL at `${llm.url}/__e2e/authoring/`.
- `llm.installBox(id)` copies `e2e/fixtures/boxes/<id>/`, built by the global setup with `box:build`, into the worker's plugin folder; a `llm.restart` loads it, and the next test's reset empties the folder.

## Ticket implementation (if implementing following tickets, ignore if no tickets exist)
- `bun run test:doherty` reruns the suite with every API call delayed 1.5 s and fails a test when a clicked control paints no DOM change within 400 ms or a click or keypress takes over 400 ms to paint (`e2e/doherty.ts`); it also runs `e2e/doherty-*.spec.ts`, a long Chat on a 4x slower CPU, which the normal run skips. Pass spec paths to check only those. Exempt an accepted violation with `test.use({ dohertyExempt: /.../ })`.
- Remember to edit the tickets to tick the TODOs on the way and update statuses during implementing

## Database persistence
- Clearing database tables is cheap, this is a dev environment, you can just not preserve the data if you find it annoying to migrate manually

## Database seeding and teardown
- `bun run db:seed` inserts test data. It is idempotent: it skips when the `character` table already contains rows.
- `bun run db:teardown` removes exactly the rows the seed created. It matches on the seed values (never deletes all rows), so user-created data is left untouched.
- Whenever you add seed data, generate an equivalent teardown script for it. The teardown must:
  - import the same data arrays from the seed module, so the two can never drift apart;
  - match rows by the exact seed values, never by table-wide deletes;
  - delete dependent rows first (junction tables before parent tables);
  - be wired into `package.json` next to the seed script.
- If the seed changes (new tables, fields, or rows), update the teardown in the same change.
