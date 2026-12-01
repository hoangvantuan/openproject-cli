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

## 3. Bump, verify, commit, and tag

```sh
npm version <X.Y.Z> --no-git-tag-version
git diff
npm run lint && npm test
```

- `--no-git-tag-version` updates `package.json` and `package-lock.json` together while leaving `package-lock.json`'s `"name": "op-cli"` intact; confirm `git diff` touches only version fields.
- If write paths changed and a disposable OpenProject test instance is available, run `scripts/smoke.sh` (see `README.md`); otherwise record live smoke tests as skipped.
- Commit and create an annotated tag on `main`:

```sh
git add package.json package-lock.json
git commit -m "chore: release <X.Y.Z>"
git tag -a "v<X.Y.Z>" -m "Release v<X.Y.Z>: <short summary>"
```

**Done when:** `npm run lint && npm test` is green on the bumped version, `chore: release <X.Y.Z>` is at `HEAD` on `main`, and annotated tag `v<X.Y.Z>` points to it.

## 4. Push and watch npm publish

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

## 5. Create GitHub Release

Match the repository's release-note convention (`gh release view <prev-tag>` for reference):
- **Title:** `v<X.Y.Z> — <Concise Theme>`
- **Body:** `## Highlights since \`v<prev>\`` with one `### <Feature> (#<issue> / PR #<pr>)` section per notable change, listing concrete user-facing behavior, commands, and flags.

```sh
gh release create "v<X.Y.Z>" \
  --title "v<X.Y.Z> — <Concise Theme>" \
  --notes-file - <<'EOF'
## Highlights since `v<prev>`

### <Feature> (#<issue> / PR #<pr>)

- ...
EOF
```

**Done when:** `gh release view v<X.Y.Z>` returns the live release URL.

## 6. Post-release verification

Confirm every published surface agrees on `<X.Y.Z>` and check for skill drift:

```sh
npm view @tuanhv/op-cli version dist-tags
gh release view "v<X.Y.Z>" --json tagName,name,url,publishedAt
git diff --stat "<prev-tag>..v<X.Y.Z>" -- skills/op-cli/
```

If `skills/op-cli/` changed since `<prev-tag>`, note that local installs (e.g. `~/.agents/skills/op-cli`) should be synced.

**Done when:** npm `latest` equals `<X.Y.Z>`, GitHub Release is live, and any `skills/op-cli/` sync follow-up is reported.
