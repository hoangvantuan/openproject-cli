# Full API coverage means every endpoint is classified in a checked ledger

The goal is to cover the whole OpenProject API v3 (349 operations in 61 tags in the stable spec as of 2026-12-10). A command per operation would contradict the CLI's purpose: endpoints such as `/form`, `/schemas`, the API root, or the OpenAPI spec itself resolve nothing and are plumbing for other commands.

## Decision

**Covered means decided.** A ledger in the repo lists every operation of the spec by `operationId` and gives it exactly one state:

- **command**: the command that calls it;
- **internal**: used under the hood by resolution or another command;
- **excluded**: deliberately not offered, with the reason.

Each operation also carries its danger tier (`none`, `yes`, `confirm`, ADR-0007). A check downloads the latest stable spec at run time (the 1.7 MB spec is not committed) and fails when an operation is missing from the ledger, or when the ledger names one the spec no longer has. Every new OpenProject release therefore shows exactly what is new.

**Enterprise features are out of scope.** Every operation that exists only for a feature of a paid plan, per OpenProject's pricing page, is `excluded: enterprise`: custom actions, placeholder users, portfolios, programs, and the AI text assistant. Enterprise-only options inside Community endpoints (internal comments, baselines older than yesterday, OneDrive/SharePoint storages, hierarchy and weighted-item custom fields) are not offered either. The CLI targets what a Community instance can do.

The stable spec is the target, not the user's instance version. A command whose feature the instance lacks (an older release, or a module disabled in the project) fails with the closed error code `FEATURE_UNAVAILABLE` instead of a version check up front. The code is used only when the 404 hits a collection root (`/api/v3/meetings`); a 404 on one resource (`/api/v3/meetings/5`) stays `NOT_FOUND`.

## Considered options

- **One command per operation** was rejected: it turns the CLI into the thin REST proxy ADR-0001 refuses, with commands that resolve nothing.
- **A hand-kept list in PLAN.md or issues** was rejected: nothing would fail when the spec grows, so "full coverage" would decay silently.
