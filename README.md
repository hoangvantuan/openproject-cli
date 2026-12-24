# op-cli

> **Not affiliated with OpenProject GmbH.** op-cli is an independent,
> community-developed command-line tool. It is not affiliated with, endorsed
> by, or connected to OpenProject GmbH in any way, and it makes no use of
> OpenProject branding or logos. "OpenProject" is a trademark of OpenProject
> GmbH; this tool only speaks the REST API of the OpenProject application you
> already run. See the NOTICE file for the full statement.
>
> **Early release.** This is an early 0.x release of a young tool. The
> command surface may still change between releases; pin your version
> if that matters to you.

A resolving CLI for OpenProject: every flag accepts a human name or an id,
and the tool turns names into ids itself. Errors carry stable `[CODE]`
markers so both humans and agents can react to them programmatically.

## Requirements

- Node.js 20 or newer.
- An OpenProject instance running v13 or later (API v3).

## From install to first useful command

The npm package is [@tuanhv/op-cli](https://www.npmjs.com/package/@tuanhv/op-cli):

```sh
npm install -g @tuanhv/op-cli
op-cli auth login        # prompts for URL and API key; needs an interactive terminal
op-cli wp list --open    # list open work packages of your instance
```

Prefer environment variables over a stored profile? Export
`OPENPROJECT_URL` and `OPENPROJECT_API_KEY` instead of running
`op-cli auth login`; every command picks them up automatically.

Several instances or accounts? Each `auth login --profile <name>` stores
one profile:

```sh
op-cli auth list               # every profile; STATUS says ok or not logged in
op-cli auth use work           # switch the active profile
op-cli auth logout             # drop the stored API key; the profile stays listed
op-cli auth remove old         # delete the profile itself; the active one needs --yes while others remain
```

Run any command with `--help` for its full reference. Useful starting
points beyond the quickstart:

```sh
op-cli wp create "Fix login bug" --type Bug --priority High
op-cli wp create "Quiet task" --no-watch   # also unsubscribe yourself (creators are auto-watchers)
op-cli wp update 123 --start 2026-09-01 --due 2026-09-30 --estimate 4h --done 40 --story-points 5
op-cli wp list --search login          # server-side subject search
op-cli wp list --sort updatedAt:desc   # repeatable; position is the backlog order; also --id <id>, --no-include-subprojects
op-cli wp update 123 --sprint "Sprint 14"   # or --bucket <name>, never both
op-cli wp list --backlog-inbox          # in neither a sprint nor a backlog bucket
op-cli wp list --baseline last-week     # new / left / changed since then; also `query run <q> --baseline`; older than yesterday is Enterprise only
op-cli wp watchers <id>                # list watchers; also `wp watch` / `wp unwatch`, `wp list --watcher me`
op-cli wp attach 42 ./trace.log        # upload; `wp attachments 42` lists, `wp attachment-download <id>` fetches
op-cli wp pdf 42 --template contract   # export a PDF; refuses to overwrite without --force, `--output -` streams
op-cli wp relate 42 43 --type precedes --lag 2   # also `wp relations`, `wp relation-get|relation-update <relation-id>`, `wp unrelate --yes`
op-cli wp available-assignees 42       # also available-watchers, available-projects, relation-candidates --search <text>
op-cli wp repository-commits 42        # linked GitHub/GitLab code; also repository-branches|issues|merge-requests, revisions
op-cli attachment get 1350             # any attachment by id; also `attachment download`, `attachment delete <id> --yes`
op-cli wp file-links 42 --storage Nextcloud   # files linked in external storages; `wp file-link-get|file-link-url|file-link-delete <id>`
op-cli wp remind 42 --at 2026-12-11T09:00 --note "Check CI"   # personal reminder; `wp reminders 42`, `reminder list|update|delete`
op-cli wp comment 42 "Handed to @{Jane Doe}"   # @{<name|id|me>} resolves real mentions; bare @word stays plain text
op-cli wp comment 42 "Ask first" --internal   # internal comment (Enterprise only)
op-cli wp custom-action-run 42 Reset   # custom action (Enterprise only); `wp custom-actions 42` lists the ones that apply
op-cli wp comment-react 1480 thumbs_up # your emoji reaction on comment (activity) 1480; --remove takes it away
op-cli wp comment-attach 1480 ./log.txt   # attach to a comment; also `wp comment-attachments`, `wp comment-reactions`, `wp reactions 42`
op-cli time log 42 --hours 1h30m --activity Development
op-cli time report --from 2026-08-01 --to 2026-08-31   # closed period
op-cli time available-projects         # projects you may log time in; `time activity-get <id>` shows one activity
op-cli project member add web alice Manager   # join members so assignment works
op-cli project member update web alice Manager Reader --yes   # replace the role set; also `project member get`, `available-projects`
op-cli role list --grantable           # roles a membership may grant; `role get <name-or-id>`
op-cli capability list --user me --project web   # who may do what where; also --global, --action; `action list|get`
op-cli project list --search web
op-cli project copy web Web2 --identifier web-2 --only members,versions   # OpenProject's copy, in the background
op-cli project assignees web           # who a work package may be assigned to; also `available-parents`
op-cli portfolio list                  # portfolios (Enterprise only); also get, update, delete --confirm; same verbs for `program`
op-cli phase-definition list           # life cycle phases; `phase-definition get <id-or-name>`, `phase get <id>`
op-cli query list --starred            # saved work package views; `query get <id-or-name>` shows one
op-cli query create Roadmap --open --assignee me --sort dueDate:desc --public   # filter flags as in wp list
op-cli query update Roadmap --name Plan --clear-filters   # change only the flags you pass
op-cli wp move 42 archive              # move a work package to another project
op-cli version list --project web     # versions; also get, create, update, delete <id> --yes
op-cli category list --project web    # read-only; `category get <id>`
op-cli group update Developers --add-member alice --yes   # groups (admin); also list, get, create, delete --confirm
op-cli placeholder-user create "Designer TBD"   # placeholder users (admin, Enterprise only); also list, get, update --name, delete --confirm
op-cli sprint list --project web      # sprints the project defines; `sprint get <id>` shows one
op-cli user list --status locked       # admin: users; also get, create (invites), update, lock, unlock, delete
op-cli user preferences-update --time-zone Europe/Paris   # your own settings; `user preferences` shows them
op-cli user rates me                  # hourly rates; also rate-get, rate-add (--project or --default), rate-update, rate-delete
op-cli user working-hours-add me --from 2027-01-01 --hours 8,8,8,8,6,0,0   # also working-hours, -get, -update, -delete
op-cli user non-working-add me --from 2027-03-01 --to 2027-03-05   # personal days off; also non-working --year, -get, -update, -delete
op-cli type get Bug                   # one type, status, or priority by name or id; `meta types|statuses|priorities` list them
op-cli custom-field get Severity --project web   # one custom field by id, customFieldN, or name; also option-get, items (Enterprise)
op-cli ai run Proofread --text "teh quick fox"   # AI text action (Enterprise only); also `ai actions`, `ai run-get|run-cancel <run>`
op-cli help-text list                 # admin help texts; `help-text get customField10`
op-cli label list --project web       # work package labels; `label get <id-or-name>`, `label create <name>`
op-cli schedule days --from 2026-12-01 --to 2026-12-31 --non-working   # instance-wide work schedule, read-only; also week, non-working --year 2026
op-cli doctor            # diagnose connectivity, credentials, versions
op-cli update            # self-update; prints the right command for Volta/Homebrew
```

## Things worth knowing

- **Errors are a closed set.** Every failure prints a stable code on stderr,
  such as `[CONFLICT]` or `[PROFILE_NOT_FOUND]`, with exit codes 0 through 10.
  Run `op-cli doctor` when something does not work.
- **A refusal names every violated constraint.** When OpenProject refuses a
  request for several reasons at once, the message lists each one after
  OpenProject's summary, prefixed with the field it names, and the JSON error
  carries them as `errors`: `[{ "attribute": "remindAt", "message": "…" }]`
  (`attribute` is null when the instance names no field).
- **A missing feature is not a missing record.** When the instance lacks a
  feature (a module disabled in the project, an older OpenProject release,
  or an Enterprise feature without a token), the command exits 9 with
  `[FEATURE_UNAVAILABLE]` and the hint names the module or the Enterprise
  requirement; a 404 on one record stays `[NOT_FOUND]` (exit 4).
- **A project in context narrows listings.** `--project`, or a profile's
  default project, scopes `wp list`, `wp count`, `time list`, and
  `time report` to that project and its subprojects. Without one, those
  four commands report instance-wide.
- **Versions and categories have their own groups.** `version
  list|get|create|update|delete|projects|available-projects` and `category
  list|get` take the project from `--project`; `version list` without a
  project lists every version you can see. `project versions`,
  `project categories`, and `project version create` are aliases until
  1.0. Categories are read-only: the OpenProject API has no category
  writes. OpenProject refuses to delete a version that work packages still
  use; `version delete` shows how many before asking for `--yes`.
- **The instance vocabulary has its own groups.** `type get`, `status get`,
  and `priority get` take a name or id (the lists stay `meta types|statuses|priorities`).
  `custom-field get|items|item-get|item-branch|option-get` read custom
  fields: API v3 has no custom field list, so `meta fields` lists a
  project's fields and a field name needs a project (an id or
  `customField10` does not). Hierarchy items (`items`, `item-get`,
  `item-branch`) are Enterprise only. `help-text list|get` reads the help
  texts administrators attach to attributes. `label list|get|create`
  handles work package labels; `label list` follows a `--project` typed on
  the command, never the profile default. Labels are instance-wide and API
  v3 cannot delete one: `label create` of an existing name (case ignored)
  returns that label and says nothing was created.
- **Groups are instance-wide.** `group list|get|create|update|delete`
  take a group's id or exact name, and members as `me`, an id, an exact
  login, or an exact name. The API replaces a group's whole member list, so
  `group update --add-member/--remove-member` reads the current members and
  sends them with your changes; groups have no lock version, so a member
  change someone else saves in between is lost. A change that is already
  true writes nothing. `group delete` is accepted by OpenProject and
  finished in the background.
- **Managing users is admin territory.** `user create` invites by email
  by default; `--password-stdin` instead creates an active user from a
  password read on stdin, never from a flag. Create never grants admin:
  `user update --admin` does, behind `--confirm`. A user is `me`, an id,
  an exact login, or an exact name. `user delete` is answered as accepted:
  OpenProject removes the user in the background.
- **Workspace is another word for project.** OpenProject 17 renamed projects
  to workspaces in its API. `--workspace` is accepted wherever `--project` is
  (both may name the same project; different projects are refused), and
  `op-cli workspace <subcommand>` is `op-cli project <subcommand>`. Output
  keeps saying project.
- **Portfolios and programs are not projects.** OpenProject lists them
  among the projects; `project list` leaves them out and says on stderr how
  many, and naming one where a project is expected exits 1 with
  `[USAGE_ERROR]`. `project update --status` sets the project status
  (`on_track`, `at_risk`, `off_track`, `not_started`, `finished`,
  `discontinued`, or `none`), `--status-explanation` its explanation.
<!-- #103 -->
- **Copying a project uses OpenProject's copy.** `project copy <project>
  <name> --identifier <id>` copies members, versions, work packages, wiki
  and the rest in the background: it prints that the copy was accepted, and
  `project get <id>` finds the copy once it is done. `--only
  members,versions` copies only those parts (the names come from the
  instance; a wrong one is refused with the list), and nobody is emailed
  unless you pass `--notify`. `project archive` (needs `--confirm`) takes a
  project's members' access away until `project unarchive` restores it;
  nothing is deleted. Only administrators see archived projects. `project
  assignees` lists who a work package in the project may be assigned to,
  `project available-parents [--project <p>]` the projects that may become
  its parent (portfolios and programs included, marked by `TYPE`). `phase
  get <id>` shows one project phase (no endpoint lists a project's phases)
  and `phase-definition list|get` the instance's phase definitions.
<!-- #104 -->
- **What a query can use.** `query filters` lists the filters of the
  project in context (or `--global`) with the operators each takes;
  `query filter-get <filter>` adds its name and the value type of each
  operator. `query column-get`, `query operator-get` (`=`, `!*`, `~` …),
  and `query sort-by-get status:desc` show one column, operator, or sort
  order by id, and `query available-projects` lists the projects and
  portfolios a query can belong to.
<!-- #105 -->
- **Views and grids.** `view list` shows the views you can see (`--project`
  as typed, never the default project; `--global`; `--type table`,
  `team-planner`, `calendar`, `gantt`, or `bim`), `view get <id-or-name>`
  one of them, and `view create <query>` publishes a saved query as a view
  (`--type table`, `team-planner` (Enterprise only), or `calendar`). API v3
  has no view update or delete; deleting the query removes its views.
  `grid list` (`--my-page`, or `--project <p>` with `--boards`) and
  `grid get <id>` show the widget layouts of My page, project overviews and
  boards; grids are read-only.
- **Custom actions (Enterprise only).** An administrator defines them in
  the web UI; API v3 has no list, so they are found through a work
  package. `wp custom-actions <id>` lists the ones that apply to it (id,
  name, description). `wp custom-action-run <id> <custom-action>` runs
  one, by id or exact name among those, and prints the updated work
  package. A custom action may change any field, so a work package changed
  since the read gives `[CONFLICT]` (exit 5) and is never retried: re-run
  it. An instance without them answers `[FEATURE_UNAVAILABLE]` (exit 9).
<!-- #110 -->
- **Placeholder users stand in for people not yet known (Enterprise only).**
  `placeholder-user list` (`--search`, `--group`), `get`, `create <name>`,
  `update --name` and `delete` manage these instance-wide principals (admin);
  give one a place in a project with `project member add`. `delete` needs
  `--confirm`: its preview counts the memberships and the work packages
  that name the placeholder user, which OpenProject replaces with
  "Deleted user" in the background.
<!-- #111 -->
- **Portfolios and programs (Enterprise only).** They group projects but are
  not projects, so `--project` never names one. `portfolio list` and
  `program list` take the `project list` filters (`--search`, `--active` or
  `--archived`, `--favorite`); `get`, `update` and `delete` take an id,
  identifier, or exact name. `update` changes `--name`, `--description`,
  `--public`, `--status` and `--status-explanation` only. `delete` needs
  `--confirm`, previews the programs, projects, work packages and members
  it takes with it, and OpenProject finishes it in the background. API v3
  cannot create either kind; create them in the web UI. A Community
  instance answers `[FEATURE_UNAVAILABLE]` (exit 9).
<!-- #112 -->
- **AI text assistant (Enterprise only).** `ai actions` lists the AI text
  actions the instance offers (Proofread, Summarize, …), everywhere, for one
  work package (`--wp`), or for a new work package (`--project` with
  `--type`). `ai run <action> --text <text>` (or `--stdin`, or `--wp` alone
  to use the work package's description) sends the text to the instance's
  LLM provider, which may cost money, waits for the result (`--timeout`,
  default 120 s; `--no-wait` returns at once) and prints it. A run writes
  nothing to OpenProject: apply the text with `wp update --description`.
  `ai run-get <run>` reads one of your runs, `ai run-cancel <run>` asks
  OpenProject to stop it.
<!-- #113 -->
- **Baselines.** `wp list --baseline <when>` and `query run --baseline
  <when>` compare the listed work packages with an earlier moment:
  `yesterday`, `last-working-day`, `last-week`, `last-month` (local
  midnight), a date (`YYYY-MM-DD`) or a date-time with a zone. A `BASELINE`
  column says `new` (did not exist or match then), `left` (no longer
  matches) or `changed: <attributes>`; `--json` adds `baseline` with
  `state`, `existed`, `matched` and the earlier values under `changed`.
  A baseline older than yesterday is Enterprise only. `wp comment
  --internal` (Enterprise only) refuses with `FEATURE_UNAVAILABLE` before
  posting when the instance does not offer internal comments.
<!-- #114 -->
- **Finding things needs no id.** `wp list --search <text>` matches
  subjects server-side, `--created-after` / `--updated-after` bound by
  date, `--due-before` / `--due-after` / `--overdue` bound by due date
  (`7d` counts back from today; only `YYYY-MM-DD` reaches the future), and
  `time list` / `time report` take `--from` and an inclusive `--to`. Every name flag also accepts the human name or the id.
- **Tables respect the terminal.** Read from a terminal, a table is
  bounded to its width and long cells are cut with an ellipsis; `--json`
  output is never truncated.
- **Dangerous commands write nothing without confirmation.** `wp delete`,
  `time delete`, `query delete`, `wp unrelate`, `attachment delete`,
  `project member remove`, `project member update`, `reminder delete`,
  `version delete`, `user unlock`, `wp file-link-delete`, `group update`,
  `user rate-update`, `user rate-delete`, `user working-hours-delete`,
  `user non-working-delete`, and `wp unwatch --user` naming another user
  need `--yes`; `group delete`, `placeholder-user delete`, `portfolio delete`,
  `program delete`, `project archive`, `project delete`, `user delete`, `user lock`,
  and `user update` need `--confirm` followed by the
  target's exact id or name (a project's
  identifier, a user's login), so a wrong id fails instead of changing the
  wrong record. Without the flag the command prints what it would remove
  and exits 10 with `[CONFIRMATION_REQUIRED]`, with or without a terminal.
- **JSON records follow the API, `--fields` narrows them.** `--json` emits
  the flattened OpenProject record, so an instance's own custom fields show
  up without a CLI release; pass `--fields id,subject,status` on any
  record-returning command to keep only what you read. With `--all` a
  listing streams NDJSON, one record per line, not an array.
- **Profiles beat the environment only when named.** An explicit
  `--profile <name>` uses that profile's own instance URL and API key, even
  when `OPENPROJECT_URL` / `OPENPROJECT_API_KEY` are exported; without the
  flag the environment wins over the active profile. A command served by the
  environment reports itself as the profile `env`.
- **Update notices are interactive-only.** Commands run from a terminal
  check npm for a newer release at most once a day and print one stderr
  line; scripted use (stderr not a TTY) never checks, `--version` stays
  offline, and `OP_CLI_NO_UPDATE_CHECK=1` disables the check entirely.
- **No escape hatch by design.** If a command is missing there is no raw
  HTTP passthrough; report the gap instead of working around the tool.

## Notification inbox for agents

```sh
op-cli notification list --json                         # unread, across the profile
op-cli notification list --status all --project web --json
op-cli notification list --reason mentioned,assigned --wp 42 --json
op-cli notification list --all --json                   # all pages, NDJSON
op-cli notification get 123 --json
op-cli notification read 123 124 --json                  # explicit IDs
op-cli notification unread 123 --json
op-cli notification read --all --wp 42 --json            # every match, one write
```

`notification list` defaults to 20 records, page 1, sorted by notification ID
descending. `--status unread|read|all` selects read states; `--all` selects all
pages from `--page`. `--limit` controls page size, including with `--all`.
`--project` accepts a name, identifier, or ID and applies only when explicitly
passed: stored project defaults and `OP_CLI_PROJECT` are ignored. `--wp` and
`--reason` accept repeated flags or comma-separated values (OR within each
filter, AND between filters). Notifications are not grouped by work package.

Reads never mark notifications or open a browser. No inbox state is stored
locally, and no work-package history is fetched automatically. `list` and
`get` accept `--fields`; JSON keeps API fields and flat resource links, plus
`resourceType`, `resourceHref`, and `activityHref` for follow-up commands.
Notification-owned embedded details are retained, not embedded work packages.
When no embedded resource type exists, `resourceType` is `WorkPackage` for
work-package links, otherwise the linked API collection name, or null.

For JSON lists, stdout is an array (one page) or NDJSON (`--all`). **Stderr
also carries JSON:** one `{ "type": "pagination", "offset": 1,
"pageSize": 20, "count": 20, "total": 35, "hasMore": true,
"nextOffset": 2 }` record per page. `total` may be null; `nextOffset` is null
at the end. Parse stderr line by line, distinguishing pagination from
`{"error": ...}` records; do not treat nonempty stderr alone as failure.
Later-page failures preserve earlier NDJSON output and exit nonzero.
Concurrent inbox changes can cause omissions or duplicates across pages.

Only mark read/unread when the user requests it or explicitly authorizes that
step in a workflow. Summarizing a notification does not mean its work is done.
Mutations accept one or more space-separated IDs and deduplicate them. Each
result reports `changed`, `already-target` (verified at pre-read), `failed`, or
`unknown`. A write timeout, network failure, 5xx, or unexpected success response
is **unknown**, not proof that nothing changed: fetch the current state before
considering another write. Writes are not retried. Other IDs continue; partial
failures retain the complete result array and exit with the first error's code.
Successful IDs are not rolled back.

`read --all` / `unread --all` mark every notification of yours that matches
`--project`, `--reason`, and `--wp` (same meaning as in `list`) in one write;
without filters they mark the whole inbox. `--all` and IDs are mutually
exclusive, and the filters need `--all`. No `--yes` is needed: it changes only
your own read state. The API returns no count, so the CLI first counts the
matching notifications not yet in the target state and reports it as
`matched` in one record, e.g. `{ "all": true, "readIAN": true, "matched": 3,
"outcome": "changed" }`; with `matched: 0` it writes nothing and reports
`already-target`. Concurrent inbox changes can make `matched` differ from what
the write touched.

This surface requires the instance's in-app notifications API and its
`read_ian`/`unread_ian` actions. Unsupported endpoints fail explicitly; the
explicit-ID path never falls back to a collection-wide write. Compatibility should be
smoke-tested against your deployed version before operational use.

## Companion skill

`skills/op-cli/SKILL.md` packages this CLI's workflows as a coding-agent
skill. It ships in this repository, not in the npm package; to install
it, clone the repo and copy that directory into your agent's skills folder:

```sh
cp -R skills/op-cli ~/.claude/skills/op-cli
```

## The Python predecessor

op-cli is a TypeScript rewrite of an earlier Python-based OpenProject skill.
That archived implementation lives on the `feature/openproject-skill` branch
of [claude-plugin](https://github.com/hoangvantuan/claude-plugin/tree/feature/openproject-skill).
It is kept unmerged as historical documentation of API quirks and field
mappings; do not build on it.

## Development

```sh
npm run build   # compile src/ to dist/
npm test        # unit tests over fixtures from a real instance
npm run lint
npm run coverage:check   # network: compare docs/api-coverage.yml with the latest API spec
scripts/smoke.sh              # REQUIRED gate before publishing
npm publish --access public   # scoped package; public is not the default
```

`scripts/smoke.sh` exercises a real create, update, time log, and delete
lifecycle against a scratch project on a live instance configured through
`OPENPROJECT_URL` and `OPENPROJECT_API_KEY`. To keep writes inside an existing
test project, set `OP_CLI_SMOKE_PROJECT=<numeric-id>`; the gate verifies that
project, creates disposable work packages/time entries only inside it, and
cleans up known created IDs even on failure. Existing-project mode skips
project creation, project description writes, and favourites. A timed-out
creation can leave an unknown ID: inspect the test project before retrying;
cleanup never guesses records by name. It fails loudly at the first
broken step. On the disposable work package it also sets, clears (`""`),
and reads back with `wp get --json` the accountable, dates, estimate and
remaining work, percent complete, story points, version and observed-in,
sprint and bucket (including the clear-then-set move), and edits a comment;
optional steps print a `skip:` line when the project or schema lacks the
field. There are no automated integration tests by design; this
script is the regression net for real write paths before every publish.

Releases after the first can ship from CI: once the package exists and its
npm Trusted Publishers entry points at `.github/workflows/release.yml`,
pushing a `v*` tag has GitHub Actions publish with a short-lived OIDC token
and provenance; no npm token is stored anywhere.

## Changelog

User-facing changes per release are listed in `CHANGELOG.md`. After
upgrading, copy `skills/op-cli/` again if your release changed it.

## License
MIT; see the LICENSE file. See the NOTICE file for the trademark
statement.
