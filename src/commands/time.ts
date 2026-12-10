import type { Command } from "commander";

import { emitRows, PAGED_JSON_HELP, rowViewOf, type CollectionColumn } from "../core/define.js";
import { isoToHours, parseDuration } from "../core/duration.js";
import { OpCliError, writeRefusal } from "../core/errors.js";
import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import {
  filtersQuery,
  isoDate,
  sinceDate,
  untilDate,
  type WpFilter,
} from "../core/filters.js";
import {
  flattenHalRecord,
  formattableRaw,
  isFlatLink,
  toFormattable,
  type FlatLink,
} from "../core/hal.js";
import {
  apiDelete,
  apiGet,
  apiPatchRaw,
  apiPostRaw,
  authenticate,
  type RawWriteResponse,
} from "../core/http.js";
import {
  allPageSize,
  halElements,
  halNextPath,
  parsePageSize,
  withPageSize,
  type HalCollection,
} from "../core/paginate.js";
import {
  isIdForm,
  rankByCloseness,
  resolveName,
  type LookupSource,
} from "../context/resolve.js";
import {
  parseProjectOverride,
  type ActiveProfile,
  type ContextOverrides,
} from "../context/profile.js";
import {
  loadProjectVocabulary,
  loadProjectVocabularyById,
  refreshStoredMetadata,
  requireVocabulary,
  type StoredMember,
} from "../context/metadata.js";
import type { RunEnvironment } from "../run.js";
import { formatCell, renderTable } from "../output/table.js";

export interface TimeRuntime {
  readonly env: RunEnvironment;
  readonly resolve: (overrides?: ContextOverrides) => Promise<ActiveProfile>;
  readonly write: (text: string) => void;
  readonly writeErr: (text: string) => void;
  readonly setJsonMode: (on: boolean) => void;
}

// One flat row per time entry; the work package sits on every row so a
// multi-wp listing stays a single table instead of a nested grouping.
export const LIST_COLUMNS: ReadonlyArray<{ readonly title: string; readonly field: string }> = [
  { title: "ID", field: "id" },
  { title: "WORK PACKAGE", field: "wp" },
  { title: "HOURS", field: "hours" },
  { title: "SPENT ON", field: "spentOn" },
  { title: "USER", field: "user" },
  { title: "ACTIVITY", field: "activity" },
];

// Canonical field order of a single-record view; hours always reports
// decimal, with the ISO wire form kept beside it under hours_iso.
const RECORD_FIELDS = [
  "id",
  "wp",
  "hours",
  "hours_iso",
  "spentOn",
  "user",
  "activity",
  "project",
  "comment",
] as const;

/**
 * The flat caller-facing record of one HAL time entry. Links shrink to
 * {id, name}, hours becomes a decimal number, and the entity_type /
 * entity_id filter machinery never appears anywhere.
 */
export function timeEntryRecord(element: unknown): Record<string, unknown> {
  const flat = flattenHalRecord(element);
  const iso = typeof flat.hours === "string" ? flat.hours : null;
  return {
    id: typeof flat.id === "number" ? flat.id : null,
    wp: (flat.workPackage as FlatLink | undefined) ?? null,
    hours: iso === null ? null : isoToHours(iso),
    hours_iso: iso,
    spentOn: typeof flat.spentOn === "string" ? flat.spentOn : null,
    user: (flat.user as FlatLink | undefined) ?? null,
    activity: (flat.activity as FlatLink | undefined) ?? null,
    project: (flat.project as FlatLink | undefined) ?? null,
    comment: formattableRaw(flat.comment),
  };
}

function renderTimeEntries(records: ReadonlyArray<Record<string, unknown>>): string {
  return renderTable(
    LIST_COLUMNS.map((column) => column.title),
    records.map((record) =>
      LIST_COLUMNS.map((column) => formatCell(record[column.field])),
    ),
  );
}

/**
 * The shared tail of every single-record command on this surface: --fields
 * validated against the known columns plus the two shapes, a FIELD/VALUE
 * table by default.
 */
function renderRecord(
  runtime: Pick<TimeRuntime, "write">,
  options: { json?: boolean; fields?: string },
  record: Record<string, unknown>,
  /**
   * What already happened when the record is the result of a completed
   * write. A bad --fields name is still misuse, but the message has to
   * say the write landed or it invites a repeat that logs twice.
   */
  done?: string,
  columns: ReadonlyArray<string> = RECORD_FIELDS,
): void {
  const fields = selectedFields(options, columns, done);
  if (options.json === true) {
    const picked: Record<string, unknown> = {};
    for (const field of fields) {
      picked[field] = record[field];
    }
    runtime.write(`${JSON.stringify(picked)}\n`);
    return;
  }
  runtime.write(
    renderTable(
      ["FIELD", "VALUE"],
      fields.map((field) => [field, formatRecordCell(record[field])]),
    ),
  );
}

/**
 * The columns one invocation shows: every declared column, or the
 * --fields subset validated against them. Validating against the declared
 * list (not the record) lets a read refuse a typo before any traffic.
 */
function selectedFields(
  options: { fields?: string },
  columns: ReadonlyArray<string>,
  done?: string,
): Array<string> {
  const fields =
    options.fields === undefined
      ? [...columns]
      : options.fields.split(",").map((name) => name.trim()).filter(
          (name) => name !== "",
        );
  const first = fields.find((name) => !columns.includes(name));
  if (first !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${done === undefined ? "" : `${done}; `}`
        + `field "${first}" is not a column. Valid fields, closest first: `
        + `${rankByCloseness(first, [...columns]).join(", ")}.`,
      "run the command without --fields to list every available column.",
    );
  }
  return fields;
}

/** A list of links reads as their names in a table; JSON keeps the links. */
function formatRecordCell(value: unknown): string {
  if (Array.isArray(value) && value.every((item) => isFlatLink(item))) {
    return value.map((item) => formatCell(item)).join(", ");
  }
  return formatCell(value);
}

// Canonical field order of one time entry activity.
const ACTIVITY_FIELDS = ["id", "name", "position", "default", "projects"] as const;

/**
 * The flat record of one time entry activity: the projects it is active
 * in shrink to {id, name} links like every other link. The projects links
 * address projects by identifier (seen live on core 18.0.2), so their
 * href carries no id; the embedded projects do, and win when present.
 */
export function timeEntryActivityRecord(element: unknown): Record<string, unknown> {
  const flat = flattenHalRecord(element);
  const embedded = (element as { _embedded?: { projects?: unknown } })._embedded?.projects;
  const projects: Array<FlatLink> = Array.isArray(embedded)
    ? embedded.map((project) => {
        const body = project as { id?: unknown; name?: unknown } | null;
        return {
          id: typeof body?.id === "number" ? body.id : null,
          name: typeof body?.name === "string" ? body.name : null,
        };
      })
    : [];
  return {
    id: typeof flat.id === "number" ? flat.id : null,
    name: typeof flat.name === "string" ? flat.name : null,
    position: typeof flat.position === "number" ? flat.position : null,
    default: typeof flat.default === "boolean" ? flat.default : null,
    projects: projects.length > 0
      ? projects
      : Array.isArray(flat.projects) ? flat.projects : [],
  };
}

// Columns of the projects a caller may log time in.
export const AVAILABLE_PROJECT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "IDENTIFIER", field: "identifier" },
  { title: "NAME", field: "name" },
];

const AVAILABLE_PROJECTS_PATH = "/api/v3/time_entries/available_projects";

/**
 * Walk the available-projects collection. Its nextByOffset link points at
 * the generic /api/v3/projects collection (seen live on core 18.0.2), which
 * lists every visible project, not the ones time can be logged in; so only
 * the link's offset and pageSize are kept and re-applied to this endpoint.
 */
async function* availableProjects(
  getPage: (path: string) => Promise<unknown>,
  startPath: string,
): AsyncGenerator<unknown> {
  let path: string | undefined = startPath;
  while (path !== undefined) {
    const collection = (await getPage(path)) as HalCollection;
    for (const element of collection._embedded?.elements ?? []) {
      yield element;
    }
    const next = halNextPath(collection._links?.nextByOffset?.href);
    if (next === undefined) {
      return;
    }
    const query = new URL(next, "https://op-cli.invalid").searchParams;
    const paging = new URLSearchParams();
    for (const key of ["offset", "pageSize"]) {
      const value = query.get(key);
      if (value !== null) {
        paging.set(key, value);
      }
    }
    path = `${AVAILABLE_PROJECTS_PATH}?${paging.toString()}`;
  }
}

/** Work packages and time entries are addressed by numeric id everywhere here. */
function requireId(reference: string, noun: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${noun} "${reference}" is not an id.`,
      `${noun}s are addressed by their numeric id.`,
    );
  }
}

function collectValue(value: string, previous: Array<string>): Array<string> {
  return [...previous, value];
}

/** Accept both repeated flags ("--wp 675 --wp 598") and lists ("675,598"). */
function splitList(raws: ReadonlyArray<string>): Array<string> {
  return [
    ...new Set(
      raws
        .flatMap((raw) => raw.split(","))
        .map((raw) => raw.trim())
        .filter((raw) => raw !== ""),
    ),
  ];
}

/**
 * Build the exact filter JSON the time-entries endpoint expects. The trap
 * the Python predecessor documented lives here and nowhere else: the API
 * scopes by entity type and entity id, and this function is the only
 * place those names exist.
 *
 * `project` leads when a project is in context: there is no
 * project-scoped time-entry collection to address instead, so the clause
 * is the only way `--project` reaches the query at all (#19).
 *
 * `from`/`to` bound `spent_on`, a pure date column: the API's `<>d`
 * includes BOTH bound dates (verified against a live instance on
 * 2026-08-24; the #24 half-open rule is a timestamp-column behaviour,
 * not this one). An open end is spelled "".
 */
function buildTimeFilters(
  project: number | undefined,
  wps: ReadonlyArray<string>,
  users: ReadonlyArray<string>,
  from: string | undefined,
  to: string | undefined,
  now: Date,
): ReadonlyArray<WpFilter> {
  const filters: Array<WpFilter> = [];
  if (project !== undefined) {
    filters.push({ name: "project", operator: "=", values: [String(project)] });
  }
  if (wps.length > 0) {
    filters.push({ name: "entity_type", operator: "=", values: ["WorkPackage"] });
    filters.push({ name: "entity_id", operator: "=", values: [...wps] });
  }
  if (users.length > 0) {
    filters.push({ name: "user_id", operator: "=", values: [...users] });
  }
  if (from !== undefined && to !== undefined) {
    const since = sinceDate(from, now, "--from");
    const until = untilDate(to, now);
    if (until < since) {
      throw new OpCliError(
        "USAGE_ERROR",
        `--to ${until} is before --from ${since}.`,
        "pass the end of the period after its start.",
      );
    }
    filters.push({
      name: "spent_on",
      operator: "<>d",
      values: [since, until],
    });
  } else if (from !== undefined) {
    const since = sinceDate(from, now, "--from");
    filters.push({
      name: "spent_on",
      operator: "<>d",
      // The empty upper bound keeps the window open-ended.
      values: [since, ""],
    });
  } else if (to !== undefined) {
    filters.push({
      name: "spent_on",
      operator: "<>d",
      values: ["", untilDate(to, now)],
    });
  }
  return filters;
}

function membersSource(
  env: RunEnvironment,
  profile: ActiveProfile,
): LookupSource<number> {
  return {
    label: "user",
    load: async () => {
      if (profile.project === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--user needs a project to look member names up in.",
          "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
        );
      }
      const select = (
        vocabulary: { readonly members: ReadonlyArray<StoredMember> },
      ) =>
        vocabulary.members.map((member) => ({
          name: member.name,
          owner: member.type,
          value: member.user_id,
        }));
      return select(await loadProjectVocabulary(env, profile));
    },
    refresh: async () => {
      await refreshStoredMetadata(env, profile);
    },
  };
}

async function resolveUserValues(
  env: RunEnvironment,
  profile: ActiveProfile,
  raws: ReadonlyArray<string>,
): Promise<Array<string>> {
  let authenticatedId: number | undefined;
  const ids: Array<string> = [];
  const push = (id: number | string): void => {
    const key = String(id);
    if (!ids.includes(key)) {
      ids.push(key);
    }
  };
  for (const raw of raws) {
    if (raw.toLowerCase() === "me") {
      authenticatedId ??= (await authenticate(profile.instanceUrl, profile.apiKey)).id;
      push(authenticatedId);
    } else if (isIdForm(raw)) {
      push(raw);
    } else {
      push(await resolveName(raw, membersSource(env, profile)));
    }
  }
  return ids;
}

/**
 * Activities are scoped to the project of the logged work package (#5),
 * sourced from the POST /api/v3/time_entries/form payload.
 */
function activitiesSource(
  env: RunEnvironment,
  profile: ActiveProfile,
  projectId: number,
): LookupSource<number> {
  return {
    label: "activity",
    load: async () =>
      requireVocabulary(
        await loadProjectVocabularyById(env, profile, projectId),
        "activities",
      ).map(
        (activity) => ({ name: activity.name, owner: "activity", value: activity.id }),
      ),
    refresh: async () => {
      await refreshStoredMetadata(env, profile);
    },
  };
}

/**
 * Catalogue mapping for a create that survived without retrying: 404
 * stays NOT_FOUND, 5xx means the state is unknown, everything else is
 * the shared refusal mapping.
 */
function logRejection(status: number, body: unknown): OpCliError {
  if (status === 404) {
    return new OpCliError("NOT_FOUND");
  }
  if (status >= 500) {
    return new OpCliError(
      "NETWORK_ERROR",
      `the request failed with HTTP ${String(status)}; whether the entry was recorded is unknown.`,
      "check op-cli time list before repeating the command.",
    );
  }
  return writeRefusal("entry", status, body);
}

/**
 * A create whose failure leaves the recorded state unknown: timeouts and
 * network errors are never retried on writes, and exit 6 says so instead
 * of inviting a duplicate entry.
 */
async function postEntry(
  profile: ActiveProfile,
  payload: Record<string, unknown>,
): Promise<RawWriteResponse> {
  try {
    return await apiPostRaw(
      profile.instanceUrl,
      profile.apiKey,
      "/api/v3/time_entries",
      payload,
    );
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NETWORK_ERROR") {
      throw new OpCliError(
        "NETWORK_ERROR",
        "the request did not complete; whether the entry was recorded is unknown.",
        "check op-cli time list before repeating the command.",
      );
    }
    throw error;
  }
}

/**
 * Catalogue mapping for an update that survived without retrying: 404
 * stays NOT_FOUND, 5xx means the state is unknown, everything else is
 * the shared refusal mapping.
 */
function updateRejection(status: number, body: unknown): OpCliError {
  if (status === 404) {
    return new OpCliError("NOT_FOUND");
  }
  if (status >= 500) {
    return new OpCliError(
      "NETWORK_ERROR",
      `the request failed with HTTP ${String(status)}; whether the change was applied is unknown.`,
      "check op-cli time get before repeating the command.",
    );
  }
  return writeRefusal("change", status, body);
}

/** A patch whose failure leaves the stored state unknown: never retried. */
async function patchEntry(
  profile: ActiveProfile,
  id: string,
  payload: Record<string, unknown>,
): Promise<RawWriteResponse> {
  try {
    return await apiPatchRaw(
      profile.instanceUrl,
      profile.apiKey,
      `/api/v3/time_entries/${id}`,
      payload,
    );
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NETWORK_ERROR") {
      throw new OpCliError(
        "NETWORK_ERROR",
        "the request did not complete; whether the change was applied is unknown.",
        "check op-cli time get before repeating the command.",
      );
    }
    throw error;
  }
}

/** A delete whose failure leaves the stored state unknown: never retried. */
async function deleteEntry(profile: ActiveProfile, id: string): Promise<void> {
  try {
    await apiDelete(profile.instanceUrl, profile.apiKey, `/api/v3/time_entries/${id}`);
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NETWORK_ERROR") {
      throw new OpCliError(
        "NETWORK_ERROR",
        "the request did not complete; whether the entry was removed is unknown.",
        "check op-cli time list before repeating the command.",
      );
    }
    throw error;
  }
}

/** Strict calendar date for --spent-on: the wire form is YYYY-MM-DD. */
function requireIsoDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--spent-on "${value}" is not a calendar date.`,
      "give YYYY-MM-DD, for example 2026-08-21.",
    );
  }
  return value;
}

/**
 * One shared resolution path for --activity on log and update alike:
 * id form passes through, a name resolves against the vocabulary of the
 * project the work belongs to (#5).
 */
async function resolveActivityHref(
  runtime: TimeRuntime,
  profile: ActiveProfile,
  projectId: number,
  raw: string,
): Promise<string> {
  const activityId = isIdForm(raw)
    ? Number(raw)
    : await resolveName(raw, activitiesSource(runtime.env, profile, projectId));
  return `/api/v3/time_entries/activities/${String(activityId)}`;
}

export function registerTimeCommands(time: Command, runtime: TimeRuntime): void {
  time.description("Track and inspect time entries");

  time.command("log")
    .description("Record time spent on one work package")
    .argument("<id>", "work package id")
    .requiredOption(
      "--hours <value>",
      "decimal hours such as 1.5, a compound form such as 1h30m, "
        + "or an ISO 8601 duration such as PT1H30M",
    )
    .requiredOption("--activity <name-or-id>", "activity of the project, by name or id")
    .option(
      "--spent-on <date>",
      "calendar date the hours were spent, YYYY-MM-DD; defaults to today",
    )
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: {
      hours: string;
      activity: string;
      spentOn?: string;
      json?: boolean;
      fields?: string;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      requireId(reference, "work package");
      const duration = parseDuration(options.hours);
      // OpenProject refuses a time entry without a date, so the wire
      // always carries one: today unless --spent-on says otherwise.
      const spentOn = options.spentOn === undefined
        ? isoDate(new Date())
        : requireIsoDate(options.spentOn);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      // The activity vocabulary hangs off the project the work package
      // belongs to, not off the profile default.
      const flatWp = flattenHalRecord(
        await apiGet(
          profile.instanceUrl,
          profile.apiKey,
          `/api/v3/work_packages/${reference}`,
        ),
      );
      const projectId = (flatWp.project as FlatLink | undefined)?.id ?? null;
      if (projectId === null) {
        throw new OpCliError(
          "API_ERROR",
          `work package ${reference} carries no project link.`,
          "check the work package on the instance.",
        );
      }
      const activityHref = await resolveActivityHref(
        runtime,
        profile,
        projectId,
        options.activity,
      );
      const response = await postEntry(profile, {
        hours: duration.iso,
        spentOn,
        _links: {
          workPackage: { href: `/api/v3/work_packages/${reference}` },
          activity: { href: activityHref },
        },
      });
      if (
        response.status < 200
        || response.status >= 300
        || response.body === undefined
      ) {
        throw logRejection(response.status, response.body);
      }
      const entry = timeEntryRecord(response.body);
      renderRecord(runtime, options, entry, `time entry ${String(entry.id)} was logged`);
    });

  time.command("list")
    .description("List time entries with the work package on every row")
    .option("--wp <id>", "work package id; repeat or comma-separate to OR values", collectValue, [])
    .option("--user <name>", "user name, id, or me; repeat to OR values", collectValue, [])
    .option("--from <date>", "today, yesterday, days back such as 7d, or YYYY-MM-DD")
    .option("--to <date>", "close the period on this day, inclusive; same date forms")
    .option("--json", PAGED_JSON_HELP)
    .option("--limit <n>", "maximum number of results to show")
    .option("--all", "fetch every page instead of one limited page")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (options: {
      wp?: Array<string>;
      user?: Array<string>;
      from?: string;
      to?: string;
      json?: boolean;
      limit?: string;
      all?: boolean;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      // Refuse impossible input before any traffic or resolution.
      const wps = splitList(options.wp ?? []);
      for (const wp of wps) {
        requireId(wp, "work package");
      }
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const users = await resolveUserValues(runtime.env, profile, splitList(options.user ?? []));
      const filters = buildTimeFilters(
        profile.project,
        wps,
        users,
        options.from,
        options.to,
        new Date(),
      );
      const limit = parsePageSize(options.limit);
      const getPage = (path: string): Promise<unknown> =>
        apiGet(profile.instanceUrl, profile.apiKey, path);
      // --all sizes pages by the instance's advertised maximum; --limit
      // only ever sizes the single non-all page.
      const startPath = withPageSize(
        `/api/v3/time_entries?filters=${filtersQuery(filters)}`,
        options.all === true ? await allPageSize(getPage) : limit,
      );

      if (options.all === true) {
        if (options.json === true) {
          for await (const element of halElements<unknown>(getPage, startPath)) {
            runtime.write(`${JSON.stringify(timeEntryRecord(element))}\n`);
          }
          return;
        }
        const rows: Array<Record<string, unknown>> = [];
        for await (const element of halElements<unknown>(getPage, startPath)) {
          rows.push(timeEntryRecord(element));
        }
        runtime.write(renderTimeEntries(rows));
        return;
      }

      const page = (await getPage(startPath)) as {
        total?: unknown;
        _embedded?: { elements?: readonly unknown[] };
      };
      const elements = page._embedded?.elements ?? [];
      const rows = elements.map((element) => timeEntryRecord(element));
      if (options.json === true) {
        runtime.write(`${JSON.stringify(rows)}\n`);
      } else {
        runtime.write(renderTimeEntries(rows));
      }
      const total = typeof page.total === "number" ? page.total : rows.length;
      if (total > rows.length) {
        runtime.writeErr(
          `Showing ${rows.length} of ${total} time entries. `
            + "Pass --all to fetch every result.\n",
        );
      }
    });

  time.command("get")
    .description("Show one time entry")
    .argument("<id>", "time entry id")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: {
      json?: boolean;
      fields?: string;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      requireId(reference, "time entry");
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const record = timeEntryRecord(
        await apiGet(
          profile.instanceUrl,
          profile.apiKey,
          `/api/v3/time_entries/${reference}`,
        ),
      );
      renderRecord(runtime, options, record);
    });

  time.command("activity-get")
    .description("Show one time entry activity and the projects it is active in")
    .argument("<id>", "time entry activity id (see op-cli meta activities)")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: {
      json?: boolean;
      fields?: string;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      requireId(reference, "time entry activity");
      // The columns are known before the read, so a typo costs no traffic.
      selectedFields(options, ACTIVITY_FIELDS);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const record = timeEntryActivityRecord(
        await apiGet(
          profile.instanceUrl,
          profile.apiKey,
          `/api/v3/time_entries/activities/${reference}`,
        ),
      );
      renderRecord(runtime, options, record, undefined, ACTIVITY_FIELDS);
    });

  time.command("available-projects")
    .description("List the projects you may log or move time entries in")
    .option("--json", PAGED_JSON_HELP)
    .option("--fields <list>", "comma-separated columns to show")
    .option("--limit <n>", "maximum number of results to show")
    .option("--all", "fetch every page instead of one limited page")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (options: {
      json?: boolean;
      fields?: string;
      limit?: string;
      all?: boolean;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      // Flag misuse is refused before any traffic.
      const { pick } = rowViewOf(AVAILABLE_PROJECT_COLUMNS, options);
      const limit = parsePageSize(options.limit);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const getPage = (path: string): Promise<unknown> =>
        apiGet(profile.instanceUrl, profile.apiKey, path);
      const startPath = withPageSize(
        AVAILABLE_PROJECTS_PATH,
        options.all === true ? await allPageSize(getPage) : limit,
      );
      if (options.all === true) {
        const rows: Array<Record<string, unknown>> = [];
        for await (const element of availableProjects(getPage, startPath)) {
          const row = flattenHalRecord(element);
          if (options.json === true) {
            runtime.write(`${JSON.stringify(pick(row))}\n`);
          } else {
            rows.push(row);
          }
        }
        if (options.json !== true) {
          emitRows(runtime, AVAILABLE_PROJECT_COLUMNS, rows, options);
        }
        return;
      }
      const page = (await getPage(startPath)) as {
        total?: unknown;
        _embedded?: { elements?: readonly unknown[] };
      };
      const elements = page._embedded?.elements ?? [];
      const rows = elements.map((element) => flattenHalRecord(element));
      emitRows(runtime, AVAILABLE_PROJECT_COLUMNS, rows, options);
      const total = typeof page.total === "number" ? page.total : rows.length;
      if (total > rows.length) {
        runtime.writeErr(
          `Showing ${rows.length} of ${String(total)} projects. `
            + "Pass --all to fetch every result.\n",
        );
      }
    });

  time.command("update")
    .description("Update one time entry")
    .argument("<id>", "time entry id")
    .option(
      "--hours <value>",
      "decimal hours such as 1.5, a compound form such as 1h30m, "
        + "or an ISO 8601 duration such as PT1H30M",
    )
    .option("--activity <name-or-id>", "activity of the project, by name or id")
    .option("--comment <text>", "replace the comment")
    .option("--spent-on <date>", "move the entry to this day, YYYY-MM-DD")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: {
      hours?: string;
      activity?: string;
      comment?: string;
      spentOn?: string;
      json?: boolean;
      fields?: string;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      requireId(reference, "time entry");
      // Refuse impossible input before any traffic or resolution.
      const hours = options.hours === undefined
        ? undefined
        : parseDuration(options.hours);
      const spentOn = options.spentOn === undefined
        ? undefined
        : requireIsoDate(options.spentOn);
      const touchesSomething = hours !== undefined
        || options.activity !== undefined
        || options.comment !== undefined
        || spentOn !== undefined;
      if (!touchesSomething) {
        throw new OpCliError(
          "USAGE_ERROR",
          "time update needs at least one value to change.",
          "pass --hours, --activity, --comment, or --spent-on.",
        );
      }
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const payload: Record<string, unknown> = {};
      if (hours !== undefined) {
        payload.hours = hours.iso;
      }
      if (spentOn !== undefined) {
        payload.spentOn = spentOn;
      }
      if (options.comment !== undefined) {
        payload.comment = toFormattable(options.comment);
      }
      if (options.activity !== undefined) {
        // The activity vocabulary hangs off the project the entry's own
        // work package belongs to, not off the profile default.
        const flat = flattenHalRecord(
          await apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/time_entries/${reference}`),
        );
        const projectId = (flat.project as FlatLink | undefined)?.id ?? null;
        if (projectId === null) {
          throw new OpCliError(
            "API_ERROR",
            `time entry ${reference} carries no project link.`,
            "check the time entry on the instance.",
          );
        }
        payload._links = {
          activity: {
            href: await resolveActivityHref(runtime, profile, projectId, options.activity),
          },
        };
      }
      const response = await patchEntry(profile, reference, payload);
      if (
        response.status < 200
        || response.status >= 300
        || response.body === undefined
      ) {
        throw updateRejection(response.status, response.body);
      }
      renderRecord(runtime, options, timeEntryRecord(response.body));
    });

  confirmationOptions(time.command("delete")
    .description("Delete one time entry after explicit confirmation")
    .argument("<id>", "time entry id"), "yes")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ConfirmationFlags & {
      profile?: string;
      project?: string;
    }) => {
      requireId(reference, "time entry");
      // Nothing describes the blast radius beyond the id, so the gate
      // fires before any resolution or traffic.
      requireConfirmation(options, {
        command: "time delete",
        tier: "yes",
        target: `time entry ${reference}`,
      });
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      await deleteEntry(profile, reference);
      runtime.write(`Deleted time entry ${reference}.\n`);
    });

  time.command("report")
    .description("Sum logged hours over the same filters as time list")
    .option("--wp <id>", "work package id; repeat or comma-separate to OR values", collectValue, [])
    .option("--user <name>", "user name, id, or me; repeat to OR values", collectValue, [])
    .option("--from <date>", "today, yesterday, days back such as 7d, or YYYY-MM-DD")
    .option("--to <date>", "close the period on this day, inclusive; same date forms")
    .option("--json", "emit a flat JSON array of per-work-package groups")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (options: {
      wp?: Array<string>;
      user?: Array<string>;
      from?: string;
      to?: string;
      json?: boolean;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      // Refuse impossible input before any traffic or resolution.
      const wps = splitList(options.wp ?? []);
      for (const wp of wps) {
        requireId(wp, "work package");
      }
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const users = await resolveUserValues(runtime.env, profile, splitList(options.user ?? []));
      const filters = buildTimeFilters(
        profile.project,
        wps,
        users,
        options.from,
        options.to,
        new Date(),
      );
      // A total is only honest over the whole filtered set, so report
      // always walks every page; there is no --limit to half-count by.
      const startPath = withPageSize(
        `/api/v3/time_entries?filters=${filtersQuery(filters)}`,
        parsePageSize(undefined),
      );
      const getPage = (path: string): Promise<unknown> =>
        apiGet(profile.instanceUrl, profile.apiKey, path);
      interface ReportGroup {
        wp: FlatLink | null;
        count: number;
        ms: number;
      }
      const groups = new Map<string, ReportGroup>();
      let totalMs = 0;
      let totalCount = 0;
      for await (const element of halElements<unknown>(getPage, startPath)) {
        const record = timeEntryRecord(element);
        const wp = isFlatLink(record.wp) ? record.wp : null;
        const key = wp === null ? "none" : String(wp.id);
        const group = groups.get(key) ?? { wp, count: 0, ms: 0 };
        group.count += 1;
        // Millisecond integers keep every partial sum exact; only the
        // final render divides into decimal hours.
        const ms = typeof record.hours === "number"
          ? Math.round(record.hours * 3600000)
          : 0;
        group.ms += ms;
        totalMs += ms;
        totalCount += 1;
        groups.set(key, group);
      }
      if (options.json === true) {
        runtime.write(`${JSON.stringify([...groups.values()].map((group) => ({
          wp: group.wp,
          entries: group.count,
          hours: group.ms / 3600000,
        })))}\n`);
        return;
      }
      runtime.write(renderTable(
        ["WORK PACKAGE", "ENTRIES", "HOURS"],
        [
          ...[...groups.values()].map((group) => [
            group.wp === null || group.wp.name === null ? "-" : group.wp.name,
            String(group.count),
            String(group.ms / 3600000),
          ]),
          ["TOTAL", String(totalCount), String(totalMs / 3600000)],
        ],
      ));
    });
}
