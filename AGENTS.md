# openproject-cli

## Code map

- `src/run.ts`: the entry and test seam `run(argv, env, io)`. It wires every command group and holds the `auth` commands (profile login, list, use, logout, remove).
- `src/commands/runtime.ts`: what every group shares (`GroupRuntime`, `WpHelpers`, the registrar types). A new top-level group joins the registrar list in `run.ts`; a new `wp` verb module joins the list in `src/commands/wp/index.ts`.
- `src/commands/`: one file per CLI noun (`time.ts` is `op-cli time`); a prefix groups a noun's extra modules (`wp-*`, `query-*`, `project-*`, `user-*`). `cli-version.ts` is op-cli's own version, `versions.ts` is project versions.
- `src/commands/wp/`: one file per verb; `index.ts` lists them in `--help` order. Shared layers: `sources.ts` → `attributes.ts` → `writes.ts`.
- `src/context/`: resolution (names to ids) and its inputs: profiles, stored metadata, project refs, principals.
- `src/core/`: HTTP, `ERROR_CATALOGUE` (`errors.ts`), HAL flattening, paging, declarative list commands (`define.ts`), confirmation, feature checks.
- `test/`: one file per command area, driven through `run()`; `npm test` builds first.

## Agent skills

### Issue tracker

Issues live as GitHub issues in `hoangvantuan/openproject-cli`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`. Rejected requests and their reasons live in `.out-of-scope/`.

### Triage labels

The five canonical triage labels, used as-is (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Coding standards

See `CODING_STANDARDS.md`.

### API coverage

Every OpenProject API v3 operation is classified in `docs/api-coverage.yml` (ADR-0008). Update the ledger with any command change; `npm run coverage:check` (network) compares it with the latest spec.

### Wiki

Historical decisions and API notes live in `docs/wiki/index.md`.

### Release

Ship releases with the `release` skill (`.agents/skills/release/SKILL.md`). Every release updates `CHANGELOG.md`, `README.md`, and `AGENTS.md` in the release commit; `CHANGELOG.md` is the source for GitHub Release notes.
