# 2026-11-16 Subagent Execution Pitfalls

Recorded on 2026-11-16 during Wave-1 execution across `hoangvantuan/openproject-cli` worktrees (`feat/60-project-version-create`, `feat/61-wp-create-no-watch`, `feat/63-query-list-get`).

## Findings & Mitigations

1. **`gh issue view` returning empty stdout inside subagent shells**
   - *Observed*: Both `impl-60` and `impl-63` reported empty output from `gh issue view` in their worktrees, forcing reliance on prompt context alone.
   - *Mitigation*: Always inline the full issue specification and acceptance criteria inside delegated subagent prompts instead of relying solely on `gh issue view` pointers.

2. **`test/skill-consistency.test.ts` splits `sh` fenced lines on whitespace (`\s+`)**
   - *Observed*: During `#63` (`eefb0f9`), documenting `op-cli query get "Open bugs" --fields ...` in `skills/op-cli/SKILL.md` failed `test/skill-consistency.test.ts` because `checkCommand()` splits shell lines with `line.split(/\s+/)`, treating `"Open` and `bugs"` as two positional arguments.
   - *Mitigation*: Always use single-token argument examples without spaces (e.g., `Roadmap`, `Bug`, `Sprint-12`) inside ```` ```sh ```` blocks in `skills/op-cli/SKILL.md`.

3. **Paseo server restarts stop active subagents**
   - *Observed*: A Paseo server restart stopped running/idle subagent callbacks before parent delivery on 2026-11-16.
   - *Mitigation*: Pair parallel Paseo subagent waves with a bounded `paseo heartbeat create` (with `--max-runs` and `--expires-in`) so the coordinator wakes up to inspect `paseo ls --json` and git branches even if a restart drops `notifyOnFinish`.

4. **The agent-worktree guard refuses heredocs and compound `git` commands** (added 2026-12-10)
   - *Observed*: During the W1 review-fix and #83 sessions on 2026-12-10, the command guard in agent worktrees under `.claude/worktrees/` refused heredocs and compound commands such as `git add … && git commit …`; implementers lost about 6–8 calls each to retries.
   - *Mitigation*: Run one `git` command per call; write multi-line scripts or messages to a file with the editor tool, then run that file; call the CLI as `node <worktree>/dist/bin.js` rather than through `npx` or a global install. State these rules in the implementer brief.

5. **Agent worktrees may start from `main`, not the wave branch** (added 2026-12-10)
   - *Observed*: On 2026-12-10, agent worktrees were created from `main` rather than from the branch the work belonged to (the `chore/w1-retro` worktree started at `main@258bcb4`), so an implementer that does not reset first builds on the wrong base.
   - *Mitigation*: Every brief names the base to reset to, as an exact command (for example `git fetch -q origin` then `git checkout -B <branch> origin/<base>`), and asks the implementer to report the base SHA it started from.

6. **A prescribed helper call that cannot word the case, in a file closed to edits** (added 2026-12-10)
   - *Observed*: In W6, the preparation slice prescribed `featureUnavailable()` from the seams file `src/core/feature.ts` for every FEATURE_UNAVAILABLE error, but its fixed wording could not fit some cases, and the brief closed that file to edits. Three parallel implementers each hand-built the error with `new OpCliError("FEATURE_UNAVAILABLE", …)` (5 sites); the W6 review-fix deduplicated them through `featureUnavailable` (`1e41c9d`).
   - *Mitigation*: The preparation slice adds a message test for every call a seams file prescribes. The brief allows an implementer to extend a listed helper with an optional parameter whose default keeps the output byte-identical, reported as a deviation. Since 2026-12-10 an ESLint `no-restricted-syntax` rule in `eslint.config.js` bans hand-built FEATURE_UNAVAILABLE errors outside `src/core/feature.ts`.

## Related Pages

- [2026-11-16 Session Decisions](2026-11-16-session-decisions.md)
- [2026-11-16 OpenProject v17.9.6 API Notes](2026-11-16-openproject-v17-api-notes.md)
