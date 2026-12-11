# 2026-12-11 Structure cleanup for agents

Decisions from the maintainer-approved review that made the source easier for agents to read, find, and change. No behaviour changed: 1742 tests and every `op-cli wp … --help` output stayed identical.

- **`wp.ts` split.** The 4042-line `src/commands/wp.ts` held both the `wp` verbs and the plumbing every group shared, so 26 modules imported it and 9 of them formed import cycles with it. The plumbing now lives in `src/commands/runtime.ts`; the verbs live in `src/commands/wp/`, one file per verb, with one-way layers `sources.ts` → `attributes.ts` → `writes.ts`. `attributes.ts` stays whole (797 lines): splitting version resolution out would create a cycle through `resolveLinkOption`.
- **`version.ts` renamed `cli-version.ts`**, so op-cli's own version no longer reads like project versions (`versions.ts`).
- **Dead code removed:** `apiPatch` (`core/http.ts`) and `walkProjects` (`context/projectref.ts`) had no callers.
- **Finished plans retired:** `PLAN.md` and `PLAN.v0.md` (2026-08 plan) were deleted; git history keeps them. The API coverage plan moved to [2026-12-10-api-coverage-plan.md](2026-12-10-api-coverage-plan.md) after #77 closed.
- **ADR numbering:** the second ADR 0003 (profile flag precedence) became ADR-0009; ADR-0003 means the JSON flattening ADR everywhere.
- **Kept on purpose:** the flat `src/commands/` layout (file prefixes already group nouns) and the ~100 exports used only inside their own file (low value per edit).
- **Deferred:** the stale `TODO(#26)` comment in `test/run.test.ts` (#26 is closed) sits in the `auth login` test, so it waits for #75 to merge.
