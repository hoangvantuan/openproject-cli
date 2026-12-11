# Knowledge Wiki

Historical log of project decisions, workflow conventions, and verified primary-source API findings for `hoangvantuan/openproject-cli`.

## Decisions & Governance

- [2026-11-16 Session Decisions](2026-11-16-session-decisions.md) — Triage of #60/#61, `op-cli query` full lifecycle scope, and engineering governance agreed on 2026-11-16.
- [2026-11-16 Subagent Execution Pitfalls](2026-11-16-subagent-pitfalls.md) — Subagent sandbox/tooling pitfalls (`gh` empty stdout, `skill-consistency` whitespace parsing, Paseo restart recovery) recorded on 2026-11-16; agent-worktree command guard, worktree base and prescribed-helper gaps (FEATURE_UNAVAILABLE lint guard) added on 2026-12-10.
- [2026-11-16 Session Retro](2026-11-16-retro.md) — Process improvements applied during the session and deferred technical debt candidates.
- [2026-12-10 API Coverage Plan](2026-12-10-api-coverage-plan.md) — The issue breakdown (waves W0–W6, 349 endpoints) that #77 delivered; finished, kept as history.
- [2026-12-10 API Coverage Rollout](2026-12-10-api-coverage-rollout.md) — Wave delivery model and W0 coordinator decisions for the full API v3 coverage plan (#77).
- [2026-12-11 Structure Cleanup](2026-12-11-structure-cleanup.md) — Why `wp.ts` became `commands/wp/` plus `commands/runtime.ts`, and what was removed, renamed, kept, or deferred.

## External API References

- [2026-11-16 OpenProject v17.9.6 API Notes](2026-11-16-openproject-v17-api-notes.md) — Primary-source `VersionsAPI` and `QueriesAPI` contracts verified from `opf/openproject@v17.9.6`.
