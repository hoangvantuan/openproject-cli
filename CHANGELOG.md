# Changelog

All notable user-facing changes to `@tuanhv/op-cli` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org/) (0.x: minor
releases may change the command surface).

Each release's GitHub Release notes are taken from its section below.
After upgrading, refresh any separately installed copy of the companion skill
(`skills/op-cli/`); npm upgrades do not update it.

## [Unreleased]

## [0.13.0] - 2026-12-24

### Added

- `query create`, `query update` and `wp list` accept `position` in `--sort`,
  the drag-and-drop order of the backlog, and the `--sort` help of all three
  names the accepted fields (#132, PR #134).

### Fixed

- `project member get`, `project member update` and `project member remove`
  find the membership of a locked user, by id or by exact name. Before, they
  exited 2 with `[API_ERROR] ... Filters User or group filter has invalid
  values.` (#130, PR #135).
- `meta refresh` names the values of a changed list, such as a member's roles
  or a custom field's allowed values (`roles: Dev -> Dev, Member`), instead of
  printing `[object Object]`. An empty list reads as `none`, and allowed values
  the store does not keep (none at all, or more than 50) as `not listed` (#129, PR #136).

## [0.12.0] - 2026-12-11

### Added

- `auth remove <profile> [-y/--yes]` deletes a stored profile: its config
  entry, its credentials and its stored metadata. Removing the active
  profile while other profiles remain needs `--yes`; the output then names
  the profile that is active now (#75, PR #126).

### Changed

- `auth list` gains a `STATUS` column (`ok` / `not logged in`), and
  `auth list --json` a `loggedIn` field per profile (#75, PR #126).
- `auth logout` of the active profile warns on stderr that the profile is
  still active and how to switch (#75, PR #126).
- `AUTH_FAILED` for a profile without stored credentials names the profile
  and hints at `auth use` or `auth login --profile <name>` (#75, PR #126).

## [0.11.0] - 2026-12-10

> **Behaviour change:** `wp comment --internal` now exits 9 with
> `[FEATURE_UNAVAILABLE]` before posting anything when the instance does not
> offer internal comments (Enterprise only). Before, it posted a public
> comment and warned. Scripts that relied on the public fallback must drop
> `--internal` on such instances. See **Changed** below.

Wave W6 of the full API coverage plan (#77): Enterprise features. New
`wp custom-actions` and `wp custom-action-run`, `placeholder-user`,
`portfolio` and `program`, and `ai` groups; `wp list` and `query run` gain
`--baseline` comparison (#110–#114, PR #123).

### Changed

- `wp comment --internal` exits 9 with `[FEATURE_UNAVAILABLE]` before
  posting anything when the instance does not offer internal comments
  (Enterprise only); before, it posted a public comment and warned. An
  instance whose configuration cannot be read keeps the old behaviour
  (#114, PR #123).
- Naming a portfolio or program where a project is expected still exits 1
  with `[USAGE_ERROR]`; the hint now names `op-cli portfolio get <id>` or
  `op-cli program get <id>`, and the `project list` note names `op-cli
  portfolio list` and `op-cli program list` (#112, PR #123).

### Added

- `wp custom-actions <id>` lists the custom actions that apply to one work
  package, and `wp custom-action-run <id> <custom-action>` runs one (by id
  or exact name) with the work package's lockVersion and prints the updated
  work package (Enterprise only). A work package changed since the read
  gives `[CONFLICT]`, never retried; an instance without custom actions
  answers `[FEATURE_UNAVAILABLE]` (#110, PR #123).
- `placeholder-user list|get|create|update|delete` manage placeholder users
  (Enterprise only; admin): `list` filters by `--search` and `--group`,
  `get`/`update`/`delete` take an id or the exact name, `update --name`
  renames, and `delete` needs `--confirm` with the id or name after a
  preview of the memberships and work packages it affects; OpenProject
  finishes the deletion in the background. Without an Enterprise token the
  commands exit 9 with `[FEATURE_UNAVAILABLE]` (#111, PR #123).
- `op-cli portfolio` and `op-cli program` (Enterprise only): `list` (the
  `project list` filters), `get` (its human output also counts the
  projects and programs directly below it and names `op-cli project list
  --parent <id>`), `update` (name, description, visibility,
  status) and `delete` (needs `--confirm`; previews the programs, projects,
  work packages and members it takes with it; OpenProject finishes it in the
  background). API v3 cannot create either kind. A Community instance
  answers `[FEATURE_UNAVAILABLE]` (#112, PR #123).
- `op-cli ai actions|run|run-get|run-cancel` (Enterprise only): list
  the AI text actions offered everywhere, for a work package (`--wp`) or
  for a type in a project (`--project` with `--type`; a type, by id or
  name, that the project does not enable exits 4 with `[NOT_FOUND]`); run one on a text
  (`--text`, `--stdin`, or a work package's description) and print the
  result, polling as the API asks (`--timeout`, `--no-wait`); read or
  cancel one of your runs. A run sends the text to the instance's LLM
  provider and writes nothing to OpenProject (#113, PR #123).
- `wp list --baseline <when>` and `query run --baseline <when>` compare
  work packages with an earlier moment (`yesterday`, `last-working-day`,
  `last-week`, `last-month`, a date or a date-time with a zone): a
  `BASELINE` column marks each one `new`, `left` or `changed: <attributes>`,
  and `--json` adds a `baseline` object with the earlier values. A
  baseline older than yesterday is Enterprise only; an instance that
  refuses one without offering baseline comparison exits 9 with
  `[FEATURE_UNAVAILABLE]` (#114, PR #123).

## [0.10.0] - 2026-12-10

> **Breaking:** `project copy` now runs OpenProject's own copy in the
> background and copies the project's contents (members, versions, work
> packages, wiki, and more) instead of creating an empty project. It prints
> that the copy was accepted; `project get <identifier>` finds the copy once
> it is done. Scripts that expected the new project at once must wait for
> it. See **Changed** below.

Wave W4 of the full API coverage plan (#77): project lifecycle, the query
catalog, and views and grids. Projects gain `archive`, `unarchive`, a real
`copy`, `assignees`, `available-parents`, and a status; new `phase`,
`phase-definition`, `view`, and `grid` groups; `query` gains its catalog of
filters, columns, operators, sort orders, and available projects
(#103–#105, PR #122).

### Changed

- **Breaking:** `project copy` now uses OpenProject's copy: it copies
  members, versions, work packages, wiki and the other parts in the
  background and prints that the copy was accepted (`project get
  <identifier>` finds it once done), instead of creating an empty project
  with the source's description, visibility, and parent. The copy keeps
  the source's parent where you may add subprojects to it. `--only
  <parts>` copies only the named parts; `--notify` emails the copied
  members (default: no email) (#103, PR #122).

### Added

- `project update` sets the project status: `--status` takes `on_track`,
  `at_risk`, `off_track`, `not_started`, `finished`, or `discontinued`
  (`none` clears it), and `--status-explanation` the text that explains it
  (PR #122).
- `project archive <project> --confirm <project>` archives a project: its
  members lose access until `project unarchive <project>` restores it, and
  nothing is deleted. Archive is a dangerous command (`--confirm`); its
  refusal says how many members and subprojects lose access (#103, PR #122).
- `project assignees <project>` lists who a work package in the project may
  be assigned to; `project available-parents [--project <p>] [--search
  <text>]` lists the projects that may become a project's parent,
  portfolios and programs included, marked by TYPE (`project`,
  `portfolio`, or `program`, as in `query available-projects`) (#103, PR #122).
- `phase get <id>` shows one project phase; `phase-definition list|get`
  reads the instance's phase definitions (by id or exact name) (#103, PR #122).
- `query filters` lists the filters a query can use in the project in
  context (or `--global`), with the operators each takes; `query filter-get
  <filter>` shows one with its name and the value type of each operator
  (#104, PR #122).
- `query column-get`, `query operator-get`, and `query sort-by-get
  <column[:asc|desc]>` show one column, operator, or sort order by id
  (#104, PR #122).
- `query available-projects` lists the projects and portfolios a query can
  belong to. There is no `query columns` listing: no read of the API
  returns the allowed columns or sort orders (#104, PR #122).
- `view list|get|create`: list the views you can see (`--project`,
  `--global`, `--type`), show one by id or exact name, and publish a saved
  query as a table, team planner (Enterprise only), or calendar view.
  API v3 has no view update or delete; deleting the query removes its views
  (#105, PR #122).
- `grid list|get`: the widget layouts of My page (`--my-page`), project
  overviews (`--project`) and boards (`--project --boards`), read-only
  (#105, PR #122).

### Fixed

- A portfolio or program no longer resolves as a project: `--project`,
  `project get` and every other project reference refuse it with a usage
  error, and `project list` leaves portfolios and programs out and says on
  stderr how many it left out (PR #122).
- `project update`, `time update`, and `version update` refuse an unknown
  `--fields` name before sending anything; before, the change was written
  first and only the output failed (PR #122).
- The project `status` in JSON records carries its code as the id
  (`{"id": "at_risk", "name": "At risk"}`); before, the id was `null`
  (PR #122).

## [0.9.0] - 2026-12-10

Wave W3 of the full API coverage plan (#77): users, groups, and access. New
`user`, `group`, `role`, `action`, `capability`, `help-text`, and `label`
groups; project memberships gain `get`, `update`, and `available-projects`;
users gain preferences, hourly rates, working hours, and non-working times;
types, statuses, priorities, and custom fields gain `get` (#98–#102, PR #121).

### Added

- `project member get <project> <principal>` shows one membership with its
  roles; `project member update <project> <principal> <role...> --yes`
  replaces its role set (preview `Roles: A → A, B`, no email unless
  `--notify`, the same set writes nothing); `project member
  available-projects` lists the projects you may add members to (#100, PR #121).
- New read-only groups `role list|get` (`--grantable`), `action list|get`,
  and `capability list|get`; `capability list` needs `--user`, an explicit
  `--project`, or `--global`, and takes `--action` (#100, PR #121).
- `type get`, `status get`, and `priority get` show one type, status, or
  priority by exact name or id (#101, PR #121).
- `custom-field get` shows one custom field by id, `customFieldN` key, or
  name in the project's fields; `custom-field option-get` shows one list
  option; `custom-field items`, `item-get`, and `item-branch` read the items
  of a hierarchy custom field (Enterprise only; without it they exit 9 with
  `[FEATURE_UNAVAILABLE]`) (#101, PR #121).
- `help-text list` and `help-text get` read the help texts administrators
  attach to attributes, by id, attribute, or caption (#101, PR #121).
- `label list`, `label get`, and `label create` handle work package labels;
  `label list --project` orders them by use in that project, and creating
  an existing name returns that label instead (#101, PR #121).
- `group list|get|create|update|delete` manage the instance's groups
  (#99, PR #121). `group update --name/--add-member/--remove-member` sends the full
  member list the API expects and needs `--yes`; its refusal previews the
  removed members and how many projects they lose the group's roles in.
  `group delete` needs `--confirm` with the group's id or name and reports
  the deletion as accepted, since OpenProject finishes it in the background.
- `user list|get|create|update|lock|unlock|delete` manage the instance's
  users (admin or the manage users permission; #98, PR #121). A user is `me`, an
  id, an exact login, or an exact name. `user create` invites by email;
  `--password-stdin` creates an active user instead, and create never
  grants admin. `user update`, `user lock`, and `user delete` need
  `--confirm` with the user's id, login, or name; `user unlock` needs
  `--yes`.
- `user preferences` shows your own preferences, and `user
  preferences-update` changes your time zone, date and time formats, or
  pop-up behaviour (#98, PR #121).
- `user rates|rate-get|rate-add|rate-update|rate-delete` manage a user's
  hourly rates (#102, PR #121). `rate-add` needs `--project` (only an explicit flag
  counts) or `--default`; `rate-update` and `rate-delete` need `--yes`,
  since booked costs are recalculated, and preview the rate they change.
- `user working-hours|working-hours-get|working-hours-add|
  working-hours-update|working-hours-delete` manage a user's working hours
  (`--hours 8,8,8,8,8,0,0`, Monday first; `--availability` in percent), and
  `user non-working|non-working-get|non-working-add|non-working-update|
  non-working-delete` their personal non-working times (`--year`, `--from`,
  `--to`) (#102, PR #121). Only a working hours record that starts in the future can
  change; both deletes need `--yes`.

### Fixed

- `project member add <project> <principal> <role>` now resolves a role by
  its name (`Manager`); before, only role ids worked, because the CLI read a
  `title` the roles API does not send (PR #121).
- `project member add` and `project member remove` now drop the project's
  stored member list, so `meta members` and assignee names see the change
  on their next use instead of after `meta refresh` (PR #121).
- A user, group, or role name that is not found now points to the command
  that lists them (`op-cli user list`, `op-cli group list`, `op-cli role
  list`) instead of `meta refresh`, which never lists them (PR #121).

## [0.8.2] - 2026-12-10

### Changed

- Meetings, recurring meetings, documents, news, wiki pages, forums, file
  storages, repositories and revisions, budgets, and OAuth 2 are now explicitly
  out of scope: the coverage ledger marks their 86 operations `excluded`
  (#93–#97, #106–#109, PR #120).

### Fixed

- A refusal with several violated constraints (a 422 "Multiple field
  constraints have been violated.") now lists each constraint's message,
  with its field, instead of the summary alone; the JSON error carries them
  as `errors` (#117, PR #120).

## [0.8.1] - 2026-12-10

### Changed

- The skill states the `--fields` rule (each command's `--help` says whether it
  takes `--fields`) instead of listing every command (PR #119).

### Fixed

- The skill and README list `version delete` among the commands that need
  `--yes`; a test now ties both lists to the ledger (PR #119).

## [0.8.0] - 2026-12-10

Wave W1 of the full API coverage plan (#77): the work-package core. Work
packages gain relations, file links, comment attachments and reactions,
reminders, and repository views; new `attachment`, `version`, `category`,
`reminder`, `sprint`, and `schedule` groups; bulk notification read/unread.

### Added

- `wp available-assignees`, `wp available-watchers`, `wp available-projects`:
  who a work package can be assigned to or watched by, and where it can move (#82, PR #118).
- `wp relation-candidates <id> [--type] [--search] [--limit]`: the work packages a
  new relation can point at (#82, PR #118).
- `wp pdf <id>`: export a work package as PDF with the template options of the API;
  saved like `wp attachment-download` (#82, PR #118).
- `wp revisions` and `wp repository-branches|repository-commits|repository-issues|repository-merge-requests`:
  linked repository revisions and GitHub/GitLab code; `FEATURE_UNAVAILABLE` where the
  instance lacks the integration (#82, PR #118).
- Comment attachments and emoji reactions, by the activity id `wp comments`
  lists: `wp comment-attachments`, `wp comment-attach`, `wp comment-reactions`,
  and `wp comment-react <activity-id> <reaction> [--remove]`; `wp reactions
  <id>` lists the reactions on every comment of a work package.
  `wp comment-react` reads first and never toggles a reaction back: one that
  is already in the asked state reports `changed: false` with exit 0. An
  instance without emoji reactions exits 9 with `FEATURE_UNAVAILABLE` (#84, PR #118).
- `wp relation-get <relation-id>` and `wp relation-update <relation-id>
  [--type] [--description] [--lag]`: read and change one relation; `""`
  clears the description or lag. `wp relate` gains `--description` and
  `--lag <days>`; `--lag` applies only to `precedes` and `follows` (#83, PR #118).
- File links: `wp file-links <id> [--storage <name-or-id>]` lists the files a
  work package links in external file storages, `wp file-link-get <id>` shows
  one, `wp file-link-url <id> [--location|--download]` prints the storage URL
  without following it, and `wp file-link-delete <id>` removes the link (not
  the file) with `--yes`. A project without the File storages module exits 9
  with `FEATURE_UNAVAILABLE` (#86, PR #118).
- `attachment get|download|delete <attachment-id>`: one attachment by id,
  whatever container holds it. `attachment delete` needs `--yes`; without it
  the command exits 10 with `CONFIRMATION_REQUIRED` and previews the file
  name, size, and container. `wp attachment-download` stays as an alias of
  `attachment download` (#85, PR #118).
- Reminders: `wp remind <id> --at <datetime> [--note]` sets a personal
  reminder on a work package, `wp reminders <id>` and `reminder list` list
  yours, `reminder update <reminder-id>` changes its time or note, and
  `reminder delete <reminder-id>` removes it with `--yes`. `--at` takes
  `YYYY-MM-DD` (09:00 local time), `YYYY-MM-DDTHH:MM` in local time, or an
  explicit offset; a second active reminder on one work package exits 5
  with `CONFLICT` (#87, PR #118).
- `version list|get|create|update|delete|projects|available-projects`: a
  two-tier `version` group. `version delete` needs `--yes` and previews how
  many work packages use the version; OpenProject refuses to delete one in
  use (#88, PR #118).
- `category list|get`: read-only, because API v3 has no category writes (#88, PR #118).
- `time activity-get <activity-id>` shows one time entry activity (name,
  position, default, the projects it is active in), and
  `time available-projects` lists the projects you may log or move time
  entries in (#89, PR #118).
- `notification read --all` / `notification unread --all [--project] [--reason] [--wp]`:
  mark every matching notification of yours in one write (the whole inbox
  without filters). No `--yes` needed; `--all` and IDs are mutually exclusive.
  JSON reports `matched`, the number of notifications not yet in the target
  state counted just before the write (#91, PR #118).
- `sprint list [--project] [--limit|--all]` and `sprint get <sprint-id>`:
  every visible sprint, or with `--project` the ones that project defines
  (`project sprints` still lists the sprints a project may use, shared ones
  included); `FEATURE_UNAVAILABLE` where the instance lacks Backlogs (#90, PR #118).
- `schedule days|day|week|week-day|non-working|non-working-day`: the
  instance-wide work schedule, read-only. `schedule days` lists days with
  their working status (`--from`/`--to` together, `--working` or
  `--non-working`), `schedule week` the seven week days (`week-day` takes 1-7
  or an English day name), `schedule non-working` the holidays an
  administrator set (`--year` or `--from`/`--to`). An instance without the
  work schedule exits 9 with `FEATURE_UNAVAILABLE` (#92, PR #118).

### Changed

- `project versions`, `project categories`, and `project version create`
  are now aliases of `version list`, `category list`, and `version create`
  until 1.0; `project versions` shows the wider `version list` table
  (sharing, dates, defining project) (#88, PR #118).

### Fixed

- A link whose href ends in a project identifier with trailing digits, such
  as `/api/v3/projects/proj-26007`, no longer reports those digits as the
  linked record's id; the id is `null` instead (#89, PR #118).
- `time log` and `time update` refuse a `--spent-on` that is not a real
  calendar day, such as `2026-02-30`, with `USAGE_ERROR` before any request;
  before, only the YYYY-MM-DD shape was checked (#89, PR #118).

## [0.7.0] - 2026-12-10

Wave W0 of the full API coverage plan (#77): dangerous commands now refuse
without explicit confirmation, a missing feature has its own error code, and
every OpenProject API v3 operation is tracked in a coverage ledger.

### Changed
- **Breaking:** two new exit codes. `FEATURE_UNAVAILABLE` exits 9 and
  `CONFIRMATION_REQUIRED` exits 10; the closed set now spans exit codes 0
  through 10 (#79, #80, PR #116).
- **Breaking:** `project delete` no longer takes `--yes`. It needs
  `--confirm <id, identifier, or name>`, compared exactly with the resolved
  project; `--yes`, a missing `--confirm`, or a mismatch exits 10 with
  `CONFIRMATION_REQUIRED` and a preview of the subprojects and work packages
  it would delete (#79, PR #116).
- **Breaking:** `wp delete`, `time delete`, and `query delete` without
  `--yes` exit 10 with `CONFIRMATION_REQUIRED` instead of 1 with
  `USAGE_ERROR`, and write nothing (#79, PR #116).
- **Breaking:** `project member remove` and `wp unrelate` without `--yes`
  exit 10 with `CONFIRMATION_REQUIRED` and remove nothing (#79, PR #116).
- **Breaking:** `project sprints` and `project buckets` fail with
  `FEATURE_UNAVAILABLE` (exit 9) instead of `NOT_FOUND` (exit 4) when the
  Backlogs collection answers 404 on both the projects and workspaces paths.
  Scripts matching exit 4 for that case need updating (#80, PR #116).
- **Breaking:** `wp unwatch --user` naming another user needs `--yes`;
  without it the command exits 10 with `CONFIRMATION_REQUIRED`, names the
  user, and removes nothing. Removing your own watch (default, or `--user`
  with your own id or name) still needs no flag (#79, PR #116).
- Companion skill: teaches the two confirmation tiers (preview, user
  approval, then `--yes` or `--confirm` with the exact target) and how to
  report `FEATURE_UNAVAILABLE` to the user instead of filing an issue.
  `project delete --confirm` takes the name or id the refusal shows, not
  the reference typed on the first run (#81, PR #116).

### Added
- New closed error code `CONFIRMATION_REQUIRED` (exit 10): a dangerous
  command (ADR-0007) given no confirmation wrote nothing; the message
  previews what it would remove (descendants, subprojects, work packages,
  relations) and the hint names the flag. JSON errors carry `command`,
  `tier`, `target`, and `preview`. `wp unrelate` previews the relations it
  would remove (#79, PR #116).
- New closed error code `FEATURE_UNAVAILABLE` (exit 9): a 404 on a feature's
  collection root means the instance lacks the feature (a module disabled in
  the project, an older release, or an Enterprise feature without a token).
  The hint names the module or the Enterprise requirement; a 404 on one
  resource stays `NOT_FOUND`. Decision recorded in
  `docs/adr/0008-api-coverage-ledger.md` (#80, PR #116).
- API coverage ledger `docs/api-coverage.yml` (ADR-0008): every operation of
  the stable OpenProject API v3 spec (349 operations) by `operationId`, each
  with one state (`command`, `internal`, `excluded`, or temporary `planned`
  with its issue), its confirmation tier (`none`, `yes`, `confirm`,
  ADR-0007), and `edition: enterprise` for Enterprise features. The Root,
  Configuration, OpenAPI, and Values operations are decided (#78, PR #116).
- `npm run coverage:check` downloads the latest stable spec and fails when
  an operation is missing from the ledger, the ledger names one the spec no
  longer has, or an entry is malformed; it prints the count per state. It
  needs the network and is not part of `npm test`; the comparison and the
  committed ledger are tested offline (#78, PR #116).
- The coverage ledger accepts tier `none` on a DELETE only with an `exempt`
  reason; `project unstar` and `wp unwatch` of your own watch are exempt
  because they only undo reversible personal state. An offline test checks
  every command's confirmation flag against its ledger tier (#79, PR #116).

## [0.6.0] - 2026-12-01

### Added
- Inline mentions: `@{<name|id|me>}` in `wp comment`, `wp comment-edit`,
  `wp create --description` (including `--stdin`), and
  `wp update --description` becomes an OpenProject `<mention>` for a user or
  group, so the mentioned person is notified (#71, PR #73).
- Companion skill: `skills/op-cli/REPORTING.md` tells an agent when and how to
  report an op-cli bug or coverage gap as a GitHub issue, with redaction,
  duplicate search, and explicit user approval before filing (PR #72).

### Changed
- Mention syntax is validated locally before any network call; unknown,
  ambiguous, placeholder, or empty mentions fail with `USAGE_ERROR` before
  writing. Inline code, fenced code blocks, escaped `\@{...}`, and bare
  `@word` stay plain text. Decision recorded in
  `docs/adr/0006-inline-mention-syntax.md`.

## [0.5.0] - 2026-11-16

### Added
- `op-cli query` lifecycle for saved and default work package queries:
  `list`, `get`, `run`, `star`, `unstar`, `create`, `update`, `delete --yes`,
  with project, `--global`, and `--all-projects` resolution by id, exact name,
  or `default` (#62–#66, PR #67).
- `op-cli project version create <reference> <name>` (also under
  `workspace version create`) with `--status`, `--sharing`, `--start`,
  `--end`, `--description` (#60, PR #68).
- `wp create --no-watch` and per-item `"watch"` in `wp create --stdin`
  (#61, PR #69).
- `CODING_STANDARDS.md` and `docs/wiki/` decision logs (PR #70).

### Fixed
- Scalar-array handling in HAL records (`timestamps: ["PT0S"]`) and local
  `--limit` capping when OpenProject ignores `pageSize` on `/api/v3/queries`.

## [0.4.0] - 2026-10-30

### Added
- OpenProject 17 sprints and backlog buckets: `meta sprints`, `meta buckets`,
  `project sprints`, `project buckets`, `--sprint` / `--bucket` on
  `wp create` / `wp update` / `--stdin`, and `wp list --sprint`, `--bucket`,
  `--backlog-inbox` (#46, #47).
- `--observed-in <name|id>`; versions are written through
  `_links.targetVersions` when the schema exposes it (#56).
- `--workspace` wherever `--project` is accepted, and `op-cli workspace` as a
  synonym of `op-cli project` (#57).
- `--accountable` on `wp create`, `wp update`, `--stdin`, and `wp list`;
  scalar flags `--start`, `--due`, `--estimate`, `--remaining`, `--done`,
  `--story-points`; `wp list --due-before`, `--due-after`, `--overdue`
  (#45, #48).
- `wp comment-edit`, `wp comment --internal`, `wp watchers`, `wp watch`,
  `wp unwatch`, `wp list --watcher`, `wp attachments`, `wp attach`,
  `wp attachment-download`, `wp list --sort`, `--id`,
  `--[no-]include-subprojects` (#43, #44, #52–#55).

### Changed
- `wp update` clears optional link fields when passed `""` (#49).
- HTTP 403 maps to `PERMISSION_DENIED` (exit 8) instead of `AUTH_FAILED`.
- Project links are followed under `/api/v3/workspaces/{id}/...` with
  fallback to `/api/v3/projects/{id}/...`.

## [0.3.1] - 2026-10-27

### Fixed
- `wp create` / `wp update --field` write Formattable custom fields as
  `{ raw }`; clearing sends `{ raw: "" }`. A repeated `--field` on the same
  field is `USAGE_ERROR`.

## [0.3.0] - 2026-10-13

### Added
- Notification inbox: `notification list`, `get`, `read`, `unread`, with
  filters by project, reason, read state, and work package; per-ID results
  for read/unread writes.
- Existing-project mode for `scripts/smoke.sh` (`OP_CLI_SMOKE_PROJECT`).

## [0.2.2] - 2026-10-06

### Fixed
- `auth login` aborts cleanly at the API key prompt.

## [0.2.1] - 2026-08-24

### Fixed
- `op-cli update` no longer misroutes npm installs on a Homebrew-built Node.

## [0.2.0] - 2026-08-24

### Added
- `op-cli update` self-update command and an opt-out version notice (#38).
- Subject search, created-after windows, closed `--to` periods, and `wp move`.
- Change details in `wp history` (#40); `meta --profile`.

### Changed
- `--project` accepts a name or an id (#34); `time log` requires
  `--activity` (#35); `wp delete` warns about descendant cascade (#36).

### Fixed
- Quiet exit on `EPIPE` instead of a stack trace (#37).

## [0.1.1] - 2026-08-24

First tagged release (0.1.0 was published to npm without a tag): resolving
CLI for projects, work packages, time entries, and instance metadata, with
stable `[CODE]` error markers. Adds `project member add` / `remove`, and
`--description` and `--parent` on `wp create` / `wp update` (#33).

[Unreleased]: https://github.com/hoangvantuan/openproject-cli/compare/v0.13.0...HEAD
[0.13.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/hoangvantuan/openproject-cli/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/hoangvantuan/openproject-cli/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/hoangvantuan/openproject-cli/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/hoangvantuan/openproject-cli/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/hoangvantuan/openproject-cli/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/hoangvantuan/openproject-cli/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/hoangvantuan/openproject-cli/releases/tag/v0.1.1
