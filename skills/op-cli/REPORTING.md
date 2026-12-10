# Reporting `op-cli` issues

Report defects and missing capabilities to `hoangvantuan/openproject-cli` (a
**public** repository). Always present the full redacted draft and obtain
explicit user approval before sending anything to GitHub.

## When to file

File an issue only when the problem belongs to `op-cli`:

- **Coverage gap**: `op-cli` lacks a command or flag for a needed OpenProject
  operation. An escape hatch to raw API endpoints is a deliberate omission,
  never a gap.
- **CLI bug**: persistent `INTERNAL_ERROR`, crash, wrong resolution or output,
  or `API_ERROR` where valid flags produce a malformed payload or an
  OpenProject compatibility failure.

Skip user or environment failures (`USAGE_ERROR`, `PROFILE_NOT_FOUND`,
`AUTH_FAILED`, `PERMISSION_DENIED`, `CONFLICT`, `NETWORK_ERROR`,
`CONFIRMATION_REQUIRED`, and ordinary `NOT_FOUND` for missing records or stale
metadata). `FEATURE_UNAVAILABLE` is neither a bug nor a coverage gap: the
command exists and the instance lacks the feature, so report its hint to the
user instead of filing.

## Redaction checklist (mandatory)

Apply every rule below before showing the draft to the user:

- Replace the OpenProject instance URL with `<instance-url>`.
- Strip API keys, tokens, authorization headers, and `user.login` values.
- Replace internal project names, user names, work package subjects, and
  descriptions with placeholders (`<project>`, `<user>`, `<subject>`).
- From `op-cli --version` and `op-cli doctor --json`, extract only the `op-cli`
  version and OpenProject `api` / `core` version numbers; omit lines or JSON
  fields containing the instance URL or login.

## Workflow

1. **Collect versions (redacted)**: run `op-cli --version` (and
   `op-cli doctor --json` when diagnosing an instance failure) and extract only
   the `op-cli`, `api`, and `core` version values.
2. **Search open issues** (when `gh` is installed and authenticated):
   ```sh
   gh issue list --repo hoangvantuan/openproject-cli --state open --search "<keywords>"
   ```
   If an open issue already describes the same problem, prepare a short comment
   with the new reproduction context instead of opening a duplicate.
3. **Draft and confirm**: write the title and body in English (unless the user
   asks for another language) using the matching template below, check every
   redaction rule, show the full draft to the user, and wait for explicit
   approval.
4. **Submit (or hand off)**:
   - With `gh` authenticated, omit `--label` so users without repository triage
     permission never hit a permission error:
     ```sh
     gh issue create --repo hoangvantuan/openproject-cli --title "<title>" --body "<body-or-heredoc>"
     ```
     For an existing matching issue:
     ```sh
     gh issue comment <number> --repo hoangvantuan/openproject-cli --body "<comment>"
     ```
   - Without `gh` or when `gh` is unauthenticated, output the ready-to-copy
     title, Markdown body, and
     `https://github.com/hoangvantuan/openproject-cli/issues/new` so the user
     can submit it in a browser.

## Templates

### Bug report

Title: `Bug: <short summary>`

```markdown
## Environment
- op-cli: <version>
- OpenProject: api <api-version>, core <core-version-or-hidden>

## Command
`op-cli ...` (redacted)

## Result
- Exit code: <n>
- Error code: `[CODE]`
- Output: <trimmed redacted error or output>

## Expected vs actual
- Expected: <expected behavior>
- Actual: <actual behavior>
```

### Coverage gap

Title: `Feature: <short summary>`

```markdown
## Goal
<OpenProject operation needed>

## Closest command checked
`op-cli <command> --help` — <what is missing>

## Expected behavior
<Proposed command or flag behavior>
```
