---
name: release
description: Release @tuanhv/op-cli to npm and GitHub, or check release status and readiness on main.
---

# Release `@tuanhv/op-cli`

Ship a verified version of `@tuanhv/op-cli` from `main` via `.github/workflows/release.yml` (npm OIDC Trusted Publishing) and GitHub Releases.

## 1. Preflight

Gather the live release state before editing anything:

```sh
git fetch --tags origin
git status -sb
git log "$(git describe --tags --abbrev=0)..HEAD" --oneline
npm view @tuanhv/op-cli version dist-tags
gh release list --limit 5
gh pr list --state open
gh run list --branch main --limit 3
```

**Done when:**
- Every commit since the latest `v*` tag is accounted for alongside open PRs and the latest `main` CI run.
- Working tree is clean, branch is `main`, `HEAD` matches `origin/main`, and `main` CI is green.

If the user only asked for release status/readiness, or zero unreleased commits exist since the latest tag, report the state and stop here.

## 2. Version and approval gate

Pick the next SemVer version strictly higher than both `package.json` and `npm view @tuanhv/op-cli version` (npm versions are immutable):

- **Minor (`0.(Y+1).0`)** when unreleased commits add `feat:` or new CLI commands, flags, or syntax.
- **Patch (`0.Y.(Z+1)`)** when unreleased commits contain only `fix:`, docs, or maintenance.

Present the release plan and wait for explicit approval on the exact version `vX.Y.Z`:
- Target version and every PR/commit included.
- Blast radius: pushes commit and tag to `main`, publishes `@tuanhv/op-cli@X.Y.Z` publicly to npm, and creates a public GitHub Release.
- Recovery: forward-only (`npm deprecate` on the broken version, then ship a patch).

**Done when:** the user explicitly approves `vX.Y.Z`.

## 3. Update release docs

Every release maintains three files, committed together with the version bump:

- **`CHANGELOG.md`** — move `## [Unreleased]` items into `## [<X.Y.Z>] - <YYYY-MM-DD>`, add any missing user-facing change from the unreleased commits under `Added` / `Changed` / `Fixed` / `Removed` with `(#<issue>, PR #<pr>)`, leave an empty `## [Unreleased]`, and update the compare links at the bottom.
- **`README.md`** — every new or changed command, flag, syntax, requirement, or install step from this release is documented; nothing removed in this release is still described.
- **`AGENTS.md`** — pointers still match the repo: new or moved agent docs (`docs/agents/`, `docs/adr/`, `docs/wiki/`, `CODING_STANDARDS.md`, skills) are listed, and stale pointers are removed.

```sh
git log "v<prev>..HEAD" --oneline
git diff --stat "v<prev>..HEAD" -- src skills docs
```

**Done when:** `CHANGELOG.md` has a dated `<X.Y.Z>` section covering every user-facing commit since `v<prev>`, and `README.md` and `AGENTS.md` have been checked against that list (edited, or confirmed current).

## 4. Bump, verify, commit, and tag

```sh
npm version <X.Y.Z> --no-git-tag-version
git diff
npm run lint && npm test
```

- `--no-git-tag-version` updates `package.json` and `package-lock.json` together while leaving `package-lock.json`'s `"name": "op-cli"` intact; confirm `git diff` touches only version fields plus the step 3 docs.
- If write paths changed and a disposable OpenProject test instance is available, run `scripts/smoke.sh` (see `README.md`); otherwise record live smoke tests as skipped.
- Commit and create an annotated tag on `main`:

```sh
git add package.json package-lock.json CHANGELOG.md README.md AGENTS.md
git commit -m "chore: release <X.Y.Z>"
git tag -a "v<X.Y.Z>" -m "Release v<X.Y.Z>: <short summary>"
```

**Done when:** `npm run lint && npm test` is green on the bumped version, `chore: release <X.Y.Z>` is at `HEAD` on `main`, and annotated tag `v<X.Y.Z>` points to it.

## 5. Push and watch npm publish

```sh
git push origin main
git push origin "v<X.Y.Z>"
```

Pushing `v*` triggers `.github/workflows/release.yml` to publish via npm OIDC Trusted Publishing; let CI publish instead of running `npm publish` locally.

```sh
gh run list --workflow release.yml --limit 3
gh run watch <run-id> --exit-status
```

Create the GitHub Release only after `release.yml` finishes green. On failure, surface `gh run view <run-id> --log-failed` and stop.

**Done when:** `release.yml` reports `success` for tag `v<X.Y.Z>`.

## 6. Create GitHub Release

The release body is the `## [<X.Y.Z>]` section of `CHANGELOG.md` (single source; do not write separate notes).
- **Title:** `v<X.Y.Z> — <Concise Theme>`

```sh
awk '/^## \[<X.Y.Z>\]/{f=1;next} /^## \[/{f=0} f' CHANGELOG.md > /tmp/notes-<X.Y.Z>.md
gh release create "v<X.Y.Z>" --verify-tag \
  --title "v<X.Y.Z> — <Concise Theme>" \
  --notes-file /tmp/notes-<X.Y.Z>.md
rm /tmp/notes-<X.Y.Z>.md
```

**Done when:** `gh release view v<X.Y.Z>` returns the live release URL.

## 7. Post-release verification

Confirm every published surface agrees on `<X.Y.Z>` and check for skill drift:

```sh
npm view @tuanhv/op-cli version dist-tags
gh release view "v<X.Y.Z>" --json tagName,name,url,publishedAt
git diff --stat "<prev-tag>..v<X.Y.Z>" -- skills/op-cli/
```

If `skills/op-cli/` changed since `<prev-tag>`, note that local installs (e.g. `~/.agents/skills/op-cli`) should be synced.

**Done when:** npm `latest` equals `<X.Y.Z>`, GitHub Release is live, and any `skills/op-cli/` sync follow-up is reported.
