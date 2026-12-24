# Project and instance configuration writes

op-cli does not offer commands that change configuration OpenProject keeps to
its web UI: project modules, the types a project uses, instance non-working
days, sprints, deleting boards, custom field definitions, and help texts.

## Why this is out of scope

op-cli covers the operations of the stable API v3 spec (ADR-0008), and it has
no other route to the instance (ADR-0001). On 2026-12-24 the spec had 349
operations and no write for any of these:

| Wanted | What the stable spec offers |
|---|---|
| Enable or disable a project's modules | Nothing; the project schema has no modules field |
| Add or remove a type in a project | `GET /api/v3/projects/{id}/types` only |
| Add an instance non-working day | `GET` on `/api/v3/days/non_working` only |
| Create or rename a sprint | `GET` on `/api/v3/sprints` only |
| Delete a board | `GET` and `PATCH` on `/api/v3/grids/{id}`, no `DELETE` |
| Rename a custom field | `GET /api/v3/custom_fields/{id}` only |
| Edit a help text | `GET` on `/api/v3/help_texts` only |

Grids do have a create and an update operation. They stay excluded by a
separate maintainer decision (#105, recorded in `docs/api-coverage.yml`): a
grid is a page layout others use, and writing one resolves nothing.

## When to reconsider

When the stable spec gains one of these writes. `npm run coverage:check` then
fails on the operation missing from the ledger, and that operation can be
planned on its own.

## Prior requests

- #131: "Feature: project configuration writes needed for a config audit"
