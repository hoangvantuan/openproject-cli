# Full API coverage means every endpoint is classified in a checked ledger

The goal is to cover the whole OpenProject API v3 (349 operations in 61 tags in the stable spec as of 2026-12-10). A command per operation would contradict the CLI's purpose: endpoints such as `/form`, `/schemas`, the API root, or the OpenAPI spec itself resolve nothing and are plumbing for other commands.

## Decision

**Covered means decided.** A ledger in the repo lists every operation of the spec by `operationId` and gives it exactly one state:

- **command**: the command that calls it;
- **internal**: used under the hood by resolution or another command;
- **excluded**: deliberately not offered, with the reason.

Amended on 2026-12-10, approved by the maintainer: until 1.0.0 an operation not built yet takes a fourth, temporary state **planned** with `issue: <n>`, the GitHub issue that will build it. 1.0.0 means no operation is left `planned`.

Each operation also carries its danger tier (`none`, `yes`, `confirm`, ADR-0007). Amended on 2026-12-10, approved by the maintainer: a DELETE may carry tier `none` only with an `exempt` field stating why it is not dangerous (ADR-0007's exemption for undoing the caller's own reversible personal state, including any condition under which the command still gates); the check rejects `exempt` on anything else. A check downloads the latest stable spec at run time (the 1.7 MB spec is not committed) and fails when an operation is missing from the ledger, or when the ledger names one the spec no longer has. Every new OpenProject release therefore shows exactly what is new.

**Enterprise features are covered and labelled.** Every operation that exists only for a feature of a paid plan, per OpenProject's pricing page, carries `edition: enterprise` in the ledger: custom actions, placeholder users, portfolios, programs, and the AI text assistant, plus Enterprise-only options inside Community endpoints (internal comments, baselines older than yesterday, OneDrive/SharePoint storages, hierarchy and weighted-item custom fields). Their commands and flags say "Enterprise only" in `--help`, README, and the skill, and are tested against an instance with an active Enterprise token. On a Community instance they fail with `FEATURE_UNAVAILABLE`, whose hint names the Enterprise requirement. The instance announces its Enterprise features in `availableFeatures` of `/api/v3/configuration`; the CLI may read it to word that error, never to hide commands.

The stable spec is the target, not the user's instance version. A command whose feature the instance lacks (an older release, a module disabled in the project, or an Enterprise feature without a token) fails with the closed error code `FEATURE_UNAVAILABLE` instead of a version check up front. The code is used only when the 404 hits a collection root (`/api/v3/meetings`); a 404 on one resource (`/api/v3/meetings/5`) stays `NOT_FOUND`.

## Considered options

- **One command per operation** was rejected: it turns the CLI into the thin REST proxy ADR-0001 refuses, with commands that resolve nothing.
- **Leaving Enterprise features out** was the first decision (2026-12-10) and was reversed the same day: the maintainer's instance has an active Enterprise token, so the features can be built and tested; labelling keeps Community users from being surprised.
- **A hand-kept list in PLAN.md or issues** was rejected: nothing would fail when the spec grows, so "full coverage" would decay silently.
