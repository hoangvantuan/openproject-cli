# openproject-cli

## Agent skills

### Issue tracker

Issues live as GitHub issues in `hoangvantuan/openproject-cli`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage labels, used as-is (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Coding standards

See `CODING_STANDARDS.md`.

### API coverage

Every OpenProject API v3 operation is classified in `docs/api-coverage.yml` (ADR-0008, plan in `docs/api-coverage-plan.md`). Update the ledger with any command change; `npm run coverage:check` (network) compares it with the latest spec.

### Wiki

Historical decisions and API notes live in `docs/wiki/index.md`.

### Release

Ship releases with the `release` skill (`.agents/skills/release/SKILL.md`). Every release updates `CHANGELOG.md`, `README.md`, and `AGENTS.md` in the release commit; `CHANGELOG.md` is the source for GitHub Release notes.
