# 2026-12-10 API Coverage Rollout

Coordination log for delivering `docs/api-coverage-plan.md` (tracking issue [#77](https://github.com/hoangvantuan/openproject-cli/issues/77)), started on 2026-12-10 at `hoangvantuan/openproject-cli@29d2227`.

## Delivery model

- On 2026-12-10, the coordinator chose one integration branch per wave (`wave/w0`, `wave/w1`, …), one implementer subagent per issue in its own worktree, a merger step into the integration branch, 2-axis `/code-review` on the whole wave, then one PR per wave closing its issues. Merging to `main` and releasing (one minor version per wave, per #77) wait for the maintainer's approval, per [2026-11-16 Session Decisions](2026-11-16-session-decisions.md). **Superseded for merges on 2026-12-10:** the maintainer told the coordinator to merge PRs on its own initiative ("em tự chủ động merge luôn"); the coordinator applies this to PRs that passed 2-axis `/code-review` and green CI. Releases (npm publish, GitHub Release) still ask first. **Superseded on 2026-12-10:** the maintainer also delegated releases ("release cũng tự làm luôn"); the coordinator runs the `release` skill after each wave PR merges, treating this standing approval as the skill's step-2 approval gate, and reports the version shipped.
- On 2026-12-10, W0's task graph was set as: #78 (ledger) and #80 (`FEATURE_UNAVAILABLE`) in parallel; #79 (confirmation tiers) after #78 merges, so the ledger's tier column can be checked against commands and the two error-catalogue edits do not collide; #81 (skill) after #79 and #80.

## W0 decisions taken by the coordinator (approved by the maintainer on 2026-12-10)

- On 2026-12-10, the ledger (`docs/api-coverage.yml`) was given a temporary fourth state `planned` with `issue: <n>` for operations not built yet, alongside ADR-0008's `command` / `internal` / `excluded`. Rationale: #77 defines 1.0.0 as "no unclassified operation", which implies unbuilt operations exist in the ledger until then.
- On 2026-12-10, the drift check was scoped as a separate npm script that downloads the spec at run time and stays out of `npm test` (network); its comparison logic is unit-tested offline with a fixture spec.

## Live testing

- On 2026-12-10, the maintainer allowed implementer subagents to test against a live OpenProject instance through op-cli's `default` profile, writing only inside the sandbox project `test-project`; everything outside it is read-only. The instance URL is kept out of this repo on purpose.

## W0 progress

- On 2026-12-10, #80 was merged into `wave/w0` at `hoangvantuan/openproject-cli@663af07`. As of that commit, the seam is `requireFeature(feature, path, read)` in `src/core/feature.ts`; a collection root is detected by a non-numeric last path segment; the Enterprise hint comes from the command's declared `edition`, not from `availableFeatures`. `project sprints` / `project buckets` moved from exit 4 to exit 9 when Backlogs is missing (breaking, noted in CHANGELOG).
- On 2026-12-10, two frictions were seen: `npx vitest run` in the main checkout also collects tests from `.claude/worktrees/*` (agent worktrees), and `test/smoke-script.test.ts` case "scoped failure cleans owned records: 'time update'" hit the 5 s per-test timeout under concurrent full runs while passing alone (17/17, three times).
- On 2026-12-10, #78 was merged into `wave/w0` at `hoangvantuan/openproject-cli@461cc94`. A live `npm run coverage:check` that day against `https://www.openproject.org/docs/api/v3/spec.json` reported 349 operations: `command` 54, `internal` 10, `excluded` 5, `planned` 280, "Ledger matches the spec". As of that commit the check is plain `.mjs` in `scripts/` and parses YAML with the new dev dependency `yaml`. The CLI also calls two paths absent from the spec (`/attachments/{id}/content`, `backlog_buckets`), which the ledger cannot list.
- On 2026-12-10, the maintainer decided that `project unstar` (`unfavorite_project`) and `wp unwatch` (`remove_watcher`) are exempt from `--yes`: a DELETE that only undoes the caller's own reversible personal state is not dangerous. #79 was briefed to amend ADR-0007 and to let the ledger accept a DELETE with tier `none` only with an explicit reason.
- On 2026-12-10, the two frictions above were fixed on `chore/test-isolation` (`94f5725`, PR [#115](https://github.com/hoangvantuan/openproject-cli/pull/115)): `vitest.config.ts` excludes `.claude/**`, `.gitignore` ignores `.claude/worktrees/`, and the smoke subprocess cases get a 30 s test timeout.

- On 2026-12-10, PR #115 was merged into `main` (`3282a60`) by the coordinator and `main` merged into `wave/w0` (`d42cc47`).
- On 2026-12-10, #79 was merged into `wave/w0` at `hoangvantuan/openproject-cli@16a44df` (48 files / 978 tests passed in the main checkout; `coverage:check` still matched). As of that commit the gate is `confirmationOptions` / `requireConfirmation` in `src/core/confirm.ts`, `CONFIRMATION_REQUIRED` is exit 10, the ledger has an `exempt` field allowed only on DELETE with tier `none`, and `test/confirmation-ledger.test.ts` cross-checks `--help` with ledger tiers both ways. Gated: tier `yes` for `wp delete`, `time delete`, `query delete`, `wp unrelate`, `project member remove`; tier `confirm` for `project delete`.
- Open points carried from #79 to the W0 review-fix stage (2026-12-10): `wp unwatch --user <other>` removes someone else's watch yet sits under the self-only exemption; bulk `wp create --stdin` and `notification read` stay tier `none` on the reading that creation and marking-as-read are not "bulk changes" under ADR-0007.
- On 2026-12-10, #81 was merged into `wave/w0` at `hoangvantuan/openproject-cli@7418419`; all four W0 tickets were then on the integration branch.
- On 2026-12-10, the 2-axis `/code-review` of `wave/w0` against `origin/main@3282a60` found: Standards — ADR-0008 not amended for the `planned` state (hard, docs-level) plus five judgement-call smells; Spec — `wp unwatch --user <other>` ungated, bulk changes undefined, the skill's `--confirm <reference>` example teaching an echo of the argument, membership tier missing from ADR-0007.
- On 2026-12-10, the maintainer decided to amend ADR-0007 to define "bulk change" as modifying or deleting many existing records that belong to others or are hard to undo; creating records and marking one's own notifications read are not bulk changes. All findings went to one review-fix implementer on `fix/w0-review`.

## Related Pages

- [2026-11-16 Session Decisions](2026-11-16-session-decisions.md)
- [2026-11-16 Subagent Execution Pitfalls](2026-11-16-subagent-pitfalls.md)
