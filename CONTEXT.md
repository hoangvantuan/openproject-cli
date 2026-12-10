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
A kind of workspace that groups projects and programs for oversight, managed with `op-cli portfolio`. An Enterprise feature. Not a project: `--project` never resolves to one, even though the API lists portfolios beside projects under workspaces. API v3 cannot create one; it is created in the web UI.
_Avoid_: project (for a portfolio), folder

**Program**:
A kind of workspace that groups related projects toward a shared goal, managed with `op-cli program`. An Enterprise feature, and not a project, for the same reason as a portfolio. API v3 cannot create one; it is created in the web UI.
_Avoid_: project (for a program), initiative

**Project status**:
How a project is doing, one of six fixed codes: `on_track`, `at_risk`, `off_track`, `not_started`, `finished`, `discontinued`, with an optional explanation text. Set with `op-cli project update --status`; a project may have none.
_Avoid_: health, state

**Archived project**:
A project made inactive: its members lose access until it is unarchived, and nothing in it is deleted. The API reports it as `active: false`.
_Avoid_: closed, deleted

**Project phase**:
One stretch of a project's life cycle, made from a phase definition and active or not in that project. Read by id with `op-cli phase`; no endpoint lists a project's phases.
_Avoid_: stage, milestone, gate (a gate is one end of a phase)

**Phase definition**:
The instance-wide template a project phase is made from: a name and its start and finish gates. Read with `op-cli phase-definition`.
_Avoid_: stage, milestone, gate (a gate is one end of a phase)

**Enterprise feature**:
A capability OpenProject offers only with an active Enterprise token, on any paid plan. The CLI covers it and labels it "Enterprise only"; on a Community instance it is unavailable, not missing.
_Avoid_: premium feature, paid feature, EE


**Metadata**:
An instance's configurable vocabulary: types, statuses, priorities, custom fields, versions, categories, activities, sprints, backlog buckets, and members. What resolution reads. Stored on disk per profile as an implementation detail, refreshable and safe to delete, never something the user has to manage. A project's versions, categories, activities, sprints, and backlog buckets are each optional: one the account may not read is stored as **unavailable**, and only resolution that needs it fails.
_Avoid_: cache, schema, config

**Custom field**:
An instance-defined attribute of work packages (or projects, users, time entries), with a format such as text, list, number, date, user, or hierarchy. Addressed by id, `customField<N>`, or, inside a project's vocabulary, by its name; a list field's values are custom options, a hierarchy field's are items (an Enterprise feature). Read with `op-cli custom-field`.
_Avoid_: attribute (on its own), property, extra field

**Help text**:
An administrator's explanation attached to one attribute (`status`, `customField10`, …), shown next to it in the web UI. Read with `op-cli help-text`.
_Avoid_: tooltip, description

**Label**:
An instance-wide name that can be put on work packages. Listed with `op-cli label`; API v3 can create labels but not delete them.
_Avoid_: tag, category (a project's own vocabulary)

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

**Principal**:
Anything that can hold a membership: a user, a group, or a placeholder user. Where an argument says "principal", any of the three is accepted, by exact name or id (`me` for the caller). Placeholder users are managed with `op-cli placeholder-user`.
_Avoid_: member (for someone who is not one), account

**Placeholder user**:
A named stand-in principal for a person not yet known: it holds memberships and work package assignments but has no login. Managed with `op-cli placeholder-user`. An Enterprise feature.
_Avoid_: dummy user, virtual user, placeholder on its own in prose

**User**:
A person's login on the instance, with a login name, a status (active, locked, invited, registered), and an admin flag; addressed as `me`, by id, exact login, or exact name. Managed with `op-cli user`; changing, locking, or deleting another person's user is a dangerous command.
_Avoid_: account, person, profile (the CLI's own stored context)

**Group**:
A named set of users that holds memberships as one principal: each member gets the group's roles in the group's projects. Managed with `op-cli group`.
_Avoid_: team, user group

**Membership**:
One principal's place in one project, carrying one or more roles. A principal has at most one membership per project. Managed with `op-cli project member`.
_Avoid_: assignment, access (for the record itself)

**Role**:
A named set of permissions granted through a membership (project roles) or instance-wide (global roles); addressed by exact name or id. Listed with `op-cli role`.
_Avoid_: permission (one right inside a role), title

**Action**:
One permission-checked operation the API names `<resource>/<verb>`, e.g. `work_packages/create`. Listed with `op-cli action`.
_Avoid_: permission, verb

**Custom action**:
An admin-defined set of changes applied to one work package in one step (for example, set the status and the assignee), offered on the work packages that meet its conditions. Listed with `op-cli wp custom-actions` and run with `op-cli wp custom-action-run`. An Enterprise feature.
_Avoid_: action on its own (see Action), macro, workflow

**Capability**:
That one principal may perform one action in one context (a project or the whole instance), as granted by its roles. Listed with `op-cli capability`.
_Avoid_: permission, right

**Preferences**:
The caller's own settings: time zone, date and time format, reminder and notification settings. Each user reads and changes only their own.
_Avoid_: settings, profile

**Hourly rate**:
The cost per hour of a user's time from a date onward, either the default rate or a rate for one project; it prices booked time entries. Managed with `op-cli user rates` and the `user rate-*` verbs; changing or deleting one recalculates costs already booked.
_Avoid_: wage, cost rate, billing rate

**Working hours**:
One user's own working time per weekday and availability, valid from a date onward; it feeds that user's capacity. Managed with `op-cli user working-hours`. Not the instance's work schedule.
_Avoid_: work schedule, capacity, availability (one field of it)

**Personal non-working time**:
A date range in which one user does not work (leave, absence). Managed with `op-cli user non-working`. Not a non-working day of the work schedule, which applies to everyone.
_Avoid_: holiday, vacation, non-working day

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
The instance-wide working week days and non-working days (holidays) that scheduling uses to compute dates and durations, read with `op-cli schedule`. Set by an administrator; not per project, and not a user's working hours or personal non-working time.
_Avoid_: calendar, working hours (one user's own working time)

**Query**:
A saved definition of a work package list stored on the instance: a name, filters, columns, sort order, and grouping, owned by a user, either public or private, and belonging to one project or to none (a global query). Addressed by id, by exact name, or as `default` (the unsaved default list of a project or of the instance); listed with `op-cli query list` and shown with `op-cli query get`. It describes a list; it does not hold work packages.
_Avoid_: filter (one clause inside a query), report, view (a published page built on a query, see View), saved search

**View**:
A saved query published as a work package page of one kind: a table, a team planner, or a calendar. Its name is the query's name, so several views may share one. Read with `op-cli view`; API v3 cannot delete one.
_Avoid_: query (for the published page), perspective

**Baseline**:
The earlier moment `--baseline` compares work packages with: which work packages were new, which stopped matching, and which attributes changed since then. A baseline older than yesterday is an Enterprise feature.
_Avoid_: snapshot, history

**Grid**:
The widget layout of one web page: My page, a project overview, or a board. Read-only in this CLI (`op-cli grid`); addressed by id, since names are optional and not unique.
_Avoid_: dashboard, board (for the grid record)

**AI text action**:
An instruction the instance's AI assistant offers for a text, such as Proofread or Summarize, configured on the instance. Listed with `op-cli ai actions`. An Enterprise feature; running one sends the text to the instance's LLM provider.
_Avoid_: prompt, AI action on its own

**AI run**:
One execution of an AI text action on one text, private to the user who started it; it is queued, runs, and ends as succeeded, failed, or cancelled. Started with `op-cli ai run`, read with `op-cli ai run-get`. It changes nothing in OpenProject.
_Avoid_: job, completion, prompt

**Dangerous command**:
A command that deletes something, revokes access or changes another person's account, or changes many things at once. It writes nothing until the caller confirms it, either with `--yes` (narrow blast radius) or by naming the exact target with `--confirm` (wide blast radius).
_Avoid_: destructive command, unsafe command

**Escape hatch**:
Any route to an endpoint the CLI does not cover: a raw request command, a printed `curl` line, an exposed auth header. Deliberately absent. Bypassing resolution defeats the CLI's purpose, so the answer to an uncovered endpoint is to cover it with a command.
_Avoid_: passthrough, raw mode, proxy
