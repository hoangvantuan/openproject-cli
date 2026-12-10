# openproject-cli

A command-line client for the OpenProject REST/HAL API, published to npm and paired with a Claude skill. Its reason to exist is not API access (that is `curl`) but **resolution**: turning the names humans and agents use into the ids and HAL hrefs the API demands.

## Language

**Instance**:
A single OpenProject deployment, identified by its base URL. Its configuration (types, statuses, priorities, custom fields) is per-instance, not universal.
_Avoid_: server, host, tenant

**Profile**:
A named triple of instance URL, API key, and default project. The unit of context: every command runs under exactly one profile, and stored metadata is keyed by it. Environment variables alone form an implicit, unnamed profile.
_Avoid_: account, environment, config, context

**Project**:
The container work packages, versions, categories, sprints, and members belong to; the canonical term in this CLI's commands, output, and errors. OpenProject 17 renamed projects to workspaces in API v3, so `--workspace` is accepted wherever `--project` is, and `op-cli workspace` is an alias of `op-cli project` (ADR-0005). Output and JSON keys keep the API's spelling.
_Also accepted_: workspace
_Avoid_: workspace in prose, docs, and error messages (it is an accepted input, not a second concept)

**Portfolio**:
A kind of workspace that groups projects and programs for oversight, managed with `op-cli portfolio`. An Enterprise feature. Not a project: `--project` never resolves to one, even though the API lists portfolios beside projects under workspaces.
_Avoid_: project (for a portfolio), folder

**Program**:
A kind of workspace that groups related projects toward a shared goal, managed with `op-cli program`. An Enterprise feature, and not a project, for the same reason as a portfolio.
_Avoid_: project (for a program), initiative

**Enterprise feature**:
A capability OpenProject offers only with an active Enterprise token, on any paid plan. The CLI covers it and labels it "Enterprise only"; on a Community instance it is unavailable, not missing.
_Avoid_: premium feature, paid feature, EE


**Metadata**:
An instance's configurable vocabulary: types, statuses, priorities, custom fields, versions, categories, activities, sprints, backlog buckets, and members. What resolution reads. Stored on disk per profile as an implementation detail, refreshable and safe to delete, never something the user has to manage. A project's versions, categories, activities, sprints, and backlog buckets are each optional: one the account may not read is stored as **unavailable**, and only resolution that needs it fails.
_Avoid_: cache, schema, config

**Resolution**:
Translating a human-facing name (`"User Story"`, `"Sprint 12"`, `"Hung"`) into the id or HAL href the API requires, using cached instance metadata. The core value of this CLI; the reason a thin REST proxy would not be enough.
_Avoid_: lookup, mapping, translation

**Work package**:
OpenProject's unit of work, of some type (Task, Bug, User Story, or any instance-defined type). Abbreviated `wp` on the command line.
_Avoid_: task, issue, ticket, card

**Backlog inbox**:
The work packages of a project that sit in neither a sprint nor a backlog bucket. A placement state of the backlogs module, listed with `wp list --backlog-inbox`.
_Avoid_: inbox on its own, notification inbox (the unrelated read/unread feed behind `op-cli notification`)

**Watcher**:
A user subscribed to a work package's changes, managed with `wp watch` / `wp unwatch` and listed with `wp watchers`. Plain users: the watcher's id is the user id.
_Avoid_: follower, subscriber

**Mention**:
A reference to a project member (user or group) written inline as `@{<name|id|me>}` inside a work package comment or description, resolved before sending so OpenProject links and notifies them. Bare `@word` stays plain text, and placeholder users cannot be mentioned.
_Avoid_: tag, ping

**Attachment**:
A file stored on a container (a work package, comment, meeting, post, or wiki page), addressed by its own attachment id (not the container's id), as listed by `wp attachments`. The `attachment` group reads, fetches, and deletes one by that id alone (`wp attachment-download` is an alias of `attachment download`). Deleting one is a dangerous command.
_Avoid_: upload, file (for the stored record)

**File link**:
A reference from a work package to a file kept in an external file storage (Nextcloud, OneDrive/SharePoint), addressed by its own file link id, as listed by `wp file-links`. Not an attachment: the file stays on the storage, and deleting the link (a dangerous command) never deletes the file. Needs the project's File storages module.
_Avoid_: attachment (for a linked file), shortcut

**Reminder**:
A personal, dated prompt about one work package, visible only to the user who set it; addressed by its own reminder id. A user has at most one active reminder per work package. Set with `wp remind`, listed with `wp reminders` or `reminder list`, changed with `reminder update`; deleting one is a dangerous command.
_Avoid_: alarm, notification (the instance's in-app message, a separate concept)

**Work schedule**:
The instance-wide working week days and non-working days (holidays) that scheduling uses to compute dates and durations, read with `op-cli schedule`. Set by an administrator; not per project.
_Avoid_: calendar, working hours

**Query**:
A saved work package view stored on the instance: a name, filters, columns, sort order, and grouping, owned by a user, either public or private, and belonging to one project or to none (a global query). Addressed by id, by exact name, or as `default` (the unsaved default view of a project or of the instance); listed with `op-cli query list` and shown with `op-cli query get`. It describes a view; it does not hold work packages.
_Avoid_: filter (one clause inside a query), report, view, saved search

**Dangerous command**:
A command that deletes something, revokes access or changes another person's account, or changes many things at once. It writes nothing until the caller confirms it, either with `--yes` (narrow blast radius) or by naming the exact target with `--confirm` (wide blast radius).
_Avoid_: destructive command, unsafe command

**Escape hatch**:
Any route to an endpoint the CLI does not cover: a raw request command, a printed `curl` line, an exposed auth header. Deliberately absent. Bypassing resolution defeats the CLI's purpose, so the answer to an uncovered endpoint is to cover it with a command.
_Avoid_: passthrough, raw mode, proxy
