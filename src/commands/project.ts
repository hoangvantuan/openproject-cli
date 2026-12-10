import type { Command } from "commander";

import { formatCell, renderTable } from "../output/table.js";

import { OpCliError, writeRefusal } from "../core/errors.js";
import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { plural } from "../core/plural.js";
import { BACKLOGS, requireFeature, type Feature } from "../core/feature.js";
import { filtersQuery, type WpFilter } from "../core/filters.js";
import {
  CUSTOM_FIELD_NAME,
  emitRows,
  PAGED_JSON_HELP,
  requireKnownFields,
  type CollectionColumn,
  type CollectionRuntime,
} from "../core/define.js";
import { flattenHalRecord, toFormattable } from "../core/hal.js";
import {
  apiDelete,
  apiGet,
  apiPatchRaw,
  apiPost,
  apiPostRaw,
  type RawWriteResponse,
} from "../core/http.js";
import {
  DEFAULT_PAGE_SIZE,
  allPageSize,
  halElements,
  parsePageSize,
  withPageSize,
} from "../core/paginate.js";
import { isIdForm, rankByCloseness } from "../context/resolve.js";
import {
  PRINCIPALS_COLLECTION,
  resolvePrincipalId,
  resolveRoleIds,
  ROLES_COLLECTION,
  type GetPage,
} from "../context/principals.js";
import {
  parseProjectOverride,
  type ActiveProfile,
  type ContextOverrides,
} from "../context/profile.js";
import { forgetProjectVocabulary, sprintStatusKey, type HalElement } from "../context/metadata.js";
import type { RunEnvironment } from "../run.js";
import { CATEGORY_COLUMNS, projectCategoriesPath } from "./categories.js";
import { registerMemberCommands } from "./members.js";
import { registerProjectLifecycle } from "./project-lifecycle.js";
import { registerProjectLookups } from "./project-lookups.js";
import {
  postVersion,
  projectVersionsPath,
  VERSION_COLUMNS,
  versionCreated,
  versionCreatePayload,
} from "./versions.js";
import {
  nonProjectKind,
  PROJECTS_COLLECTION,
  projectLabel,
  resolveProjectRef,
  type ProjectHit,
  withMovedRetry,
  WORKSPACES_COLLECTION,
} from "../context/projectref.js";

export interface ProjectRuntime {
  readonly env: RunEnvironment;
  readonly resolve: (overrides?: ContextOverrides) => Promise<ActiveProfile>;
  readonly write: (text: string) => void;
  readonly writeErr: (text: string) => void;
  readonly setJsonMode: (on: boolean) => void;
}

export const LIST_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "IDENTIFIER", field: "identifier" },
  { title: "NAME", field: "name" },
  { title: "PUBLIC", field: "public" },
  { title: "FAVORITED", field: "favorited" },
];

export const SPRINT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "START", field: "startDate" },
  { title: "FINISH", field: "finishDate" },
  { title: "STATUS", field: "status" },
];

export const BUCKET_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
];

export const TYPE_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "MILESTONE", field: "isMilestone" },
];

type OutputOptions = {
  readonly json?: boolean;
  readonly fields?: string;
};

/** The output and profile flags every project verb takes. */
export type ScopeOptions = OutputOptions & {
  readonly profile?: string;
  readonly project?: string;
};

/** The shared opening: JSON mode first, then the profile behind the flags. */
async function connect(
  runtime: ProjectRuntime,
  options: ScopeOptions,
): Promise<{ profile: ActiveProfile; getPage: GetPage }> {
  runtime.setJsonMode(options.json === true);
  const profile = await runtime.resolve({
    profile: options.profile,
    project: parseProjectOverride(options.project),
  });
  return {
    profile,
    getPage: (path) => apiGet(profile.instanceUrl, profile.apiKey, path),
  };
}

/** Connects defineCollectionCommand lists under `project` to the profile and output. */
function collectionRuntime(runtime: ProjectRuntime): CollectionRuntime {
  return {
    connect: async (options) => (await connect(runtime, {
      ...(typeof options.profile === "string" ? { profile: options.profile } : {}),
      ...(typeof options.project === "string" ? { project: options.project } : {}),
      json: options.json === true,
    })).getPage,
    write: runtime.write,
    writeErr: runtime.writeErr,
    setJsonMode: runtime.setJsonMode,
  };
}

/**
 * After a membership write: the project's stored members are stale, so
 * its stored vocabulary is dropped and read afresh on next use.
 */
async function membershipChanged(
  runtime: ProjectRuntime,
  profile: ActiveProfile,
  projectId: number,
): Promise<void> {
  await forgetProjectVocabulary(runtime.env, profile, projectId);
}

function collectValue(value: string, previous: Array<string>): Array<string> {
  return [...previous, value];
}

export const MEMBERSHIPS_COLLECTION = "/api/v3/memberships";

/**
 * The id of the one membership of a principal in a project. The filter
 * pins both ends, so exactly one record is expected: none is NOT_FOUND,
 * several an API_ERROR that refuses to guess. `principal` is the raw
 * reference, for the messages.
 */
async function findMembershipId(
  getPage: GetPage,
  hit: ProjectHit,
  principalId: number,
  principal: string,
): Promise<number> {
  const filters: Array<WpFilter> = [
    { name: "project", operator: "=", values: [String(hit.id)] },
    { name: "principal", operator: "=", values: [String(principalId)] },
  ];
  const page = await getPage(
    withPageSize(
      `${MEMBERSHIPS_COLLECTION}?filters=${filtersQuery(filters)}`,
      DEFAULT_PAGE_SIZE,
    ),
  ) as { _embedded?: { elements?: readonly unknown[] } };
  const ids: Array<number> = [];
  for (const element of page._embedded?.elements ?? []) {
    if (
      typeof element === "object"
      && element !== null
      && typeof (element as Record<string, unknown>).id === "number"
    ) {
      ids.push((element as Record<string, unknown>).id as number);
    }
  }
  if (ids.length === 0) {
    throw new OpCliError(
      "NOT_FOUND",
      `"${principal}" is not a member of project ${projectLabel(hit)}.`,
      "run op-cli meta members to see the current members.",
    );
  }
  if (ids.length > 1) {
    throw new OpCliError(
      "API_ERROR",
      `the instance reports ${String(ids.length)} memberships for `
        + `"${principal}" in this project; refusing to guess.`,
      "report this to the instance administrator.",
    );
  }
  const membershipId = ids[0];
  if (membershipId === undefined) {
    throw new OpCliError("INTERNAL_ERROR");
  }
  return membershipId;
}

/**
 * The shared tail of every single-record command: --fields validated
 * against the actual record, then the FIELD/VALUE table or picked JSON.
 */
function selectedRecordFields(
  raw: string,
  record: Record<string, unknown>,
  /** What a completed write already did; a bad name must not invite a repeat. */
  done?: string,
): Array<string> {
  const requested = [
    ...new Set(
      raw.split(",").map((name) => name.trim()).filter((name) => name !== ""),
    ),
  ];
  const first = requested.find((name) => !(name in record));
  if (first !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${done === undefined ? "" : `${done}; `}`
        + `field "${first}" is not a column. Valid fields, closest first: `
        + `${rankByCloseness(first, Object.keys(record)).join(", ")}.`,
      "run the command without --fields to list every available field.",
    );
  }
  return requested;
}

function renderFieldTable(
  fields: ReadonlyArray<string>,
  record: Record<string, unknown>,
): string {
  return renderTable(
    ["FIELD", "VALUE"],
    fields.map((field) => [field, formatCell(record[field])]),
  );
}

function renderRecord(
  runtime: Pick<ProjectRuntime, "write">,
  options: OutputOptions,
  record: Record<string, unknown>,
  done?: string,
): void {
  const fields = typeof options.fields === "string"
    ? selectedRecordFields(options.fields, record, done)
    : Object.keys(record);
  if (options.json === true) {
    const picked: Record<string, unknown> = {};
    for (const field of fields) {
      picked[field] = record[field];
    }
    runtime.write(`${JSON.stringify(picked)}\n`);
    return;
  }
  runtime.write(renderFieldTable(fields, record));
}

/**
 * A write whose failure to complete leaves the state unknown: timeouts
 * and network errors are never retried, and exit 6 says so instead of
 * inviting a duplicate. A surviving rejection maps through the closed
 * catalogue: 404 stays NOT_FOUND, 5xx becomes the unknown-state
 * NETWORK_ERROR, everything else carries the server's message.
 */
async function projectWrite(
  attempt: () => Promise<RawWriteResponse>,
  verb: string,
  /** What to check before repeating, when "the project exists" is the wrong advice. */
  check?: string,
): Promise<unknown> {
  const hint = check ?? (verb === "update"
    ? "run op-cli project get to see the stored values before repeating the command."
    : "check whether the project exists before repeating the command.");
  let response: RawWriteResponse;
  try {
    response = await attempt();
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NETWORK_ERROR") {
      throw new OpCliError(
        "NETWORK_ERROR",
        `the ${verb} request did not complete; whether it was applied is unknown.`,
        hint,
      );
    }
    throw error;
  }
  if (response.status < 400) {
    return response.body;
  }
  if (response.status === 404) {
    throw new OpCliError("NOT_FOUND");
  }
  if (response.status >= 500) {
    throw new OpCliError(
      "NETWORK_ERROR",
      `the ${verb} failed with HTTP ${String(response.status)}; `
        + "whether it was applied is unknown.",
      hint,
    );
  }
  throw writeRefusal(verb, response.status, response.body);
}

function requireIdentifier(options: { identifier?: string }, verb: string): string {
  if (options.identifier === undefined || options.identifier === "") {
    throw new OpCliError(
      "USAGE_ERROR",
      `project ${verb} needs an explicit identifier.`,
      "pass --identifier <value>; OpenProject requires a machine-readable "
        + "identifier next to the human name.",
    );
  }
  return options.identifier;
}

function optionalBooleanFlag(
  raw: boolean | undefined,
  value: string | undefined,
  flag: string,
): boolean | undefined {
  if (raw !== true) {
    return undefined;
  }
  const lowered = (value ?? "").trim().toLowerCase();
  if (lowered !== "true" && lowered !== "false") {
    throw new OpCliError(
      "USAGE_ERROR",
      `--${flag} accepts true or false, not "${value ?? ""}".`,
      "pass --flag true or --flag false explicitly.",
    );
  }
  return lowered === "true";
}

/**
 * What the `project member` verbs of members.ts (#100) reuse from this
 * file, so they add commands without editing it.
 */
export interface MemberHelpers {
  /** JSON mode first, then the page getter for the profile behind the flags. */
  readonly connect: typeof connect;
  /** FIELD/VALUE table or picked JSON, with --fields checked against the record. */
  readonly renderRecord: typeof renderRecord;
  /** A write whose unknown outcome exits 6 instead of inviting a repeat. */
  readonly projectWrite: typeof projectWrite;
  /** The id of the one membership of a principal in a project. */
  readonly findMembershipId: typeof findMembershipId;
  /** Drops the project's stored vocabulary after a membership write. */
  readonly membershipChanged: typeof membershipChanged;
  /** Connects defineCollectionCommand lists to the profile and output. */
  readonly collectionRuntime: typeof collectionRuntime;
}

const MEMBER_HELPERS: MemberHelpers = {
  connect, renderRecord, projectWrite, findMembershipId, membershipChanged, collectionRuntime,
};

/**
 * What the W4 project modules (project-lifecycle.ts, project-lookups.ts)
 * reuse from this file, so they add verbs without editing it.
 */
export interface ProjectHelpers {
  /** JSON mode first, then the profile and page getter behind the flags. */
  readonly connect: typeof connect;
  /** FIELD/VALUE table or picked JSON, with --fields checked against the record. */
  readonly renderRecord: typeof renderRecord;
  /** A write whose unknown outcome exits 6 instead of inviting a repeat. */
  readonly projectWrite: typeof projectWrite;
  /** The --identifier a create or copy needs; USAGE_ERROR when missing. */
  readonly requireIdentifier: typeof requireIdentifier;
  /** Connects defineCollectionCommand lists to the profile and output. */
  readonly collectionRuntime: typeof collectionRuntime;
}

const PROJECT_HELPERS: ProjectHelpers = {
  connect, renderRecord, projectWrite, requireIdentifier, collectionRuntime,
};

/**
 * A module that adds verbs under `op-cli project` (and its `workspace`
 * alias). Registrars run after `member` and before `delete`, in order.
 */
export type ProjectRegistrar = (
  project: Command,
  runtime: ProjectRuntime,
  helpers: ProjectHelpers,
) => void;

/** The six project status codes (`/api/v3/project_statuses/{code}`), plus "none" to clear. */
const PROJECT_STATUSES = [
  "on_track", "at_risk", "off_track", "not_started", "finished", "discontinued",
] as const;

/** --status of project update: a status code, or "none" to clear the status. */
function projectStatusLink(raw: string): { href: string | null } {
  if (raw === "none") {
    return { href: null };
  }
  if (!(PROJECT_STATUSES as ReadonlyArray<string>).includes(raw)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--status "${raw}" is not a project status.`,
      `pass one of ${PROJECT_STATUSES.join(", ")}, or none to clear the status.`,
    );
  }
  return { href: `/api/v3/project_statuses/${raw}` };
}

/**
 * The fields of a flat project record (live get_project 2026-12-10;
 * spec ProjectModel), besides custom fields: --fields of project update
 * is checked against them before any request.
 */
const PROJECT_FIELDS: ReadonlyArray<string> = [
  "id", "identifier", "name", "active", "public", "description", "createdAt",
  "updatedAt", "statusExplanation", "favorited", "status", "parent",
  "ancestors", "storages",
];

/** "1 portfolio" / "2 portfolios and 1 program", for the list notice. */
function describeDropped(dropped: ReadonlyMap<string, number>): string {
  return [...dropped]
    .map(([kind, count]) => plural(count, kind, `${kind}s`))
    .join(" and ");
}

export function registerProjectCommands(
  project: Command,
  runtime: ProjectRuntime,
): void {
  project.description("Inspect and manage projects");

  // ---------------------------------------------------------------------------
  // project list

  project
    .command("list")
    .description("List visible projects with documented filters")
    .option("--search <text>", "substring match over name and identifier")
    .option("--active", "only projects that are not archived")
    .option("--archived", "only archived projects")
    .option("--favorite", "only projects favourited by the current user")
    .option("--parent <id>", "parent project id; repeat to OR values", collectValue, [])
    .option("--json", PAGED_JSON_HELP)
    .option("--limit <n>", "maximum number of results to show")
    .option("--all", "fetch every page instead of one limited page")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (options: {
      search?: string;
      active?: boolean;
      archived?: boolean;
      favorite?: boolean;
      parent?: Array<string>;
      json?: boolean;
      limit?: string;
      all?: boolean;
      profile?: string;
      project?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      // Flag misuse is refused before any traffic.
      if (options.active === true && options.archived === true) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--active and --archived cannot be combined.",
          "pass only one of the two shorthands.",
        );
      }
      for (const parent of options.parent ?? []) {
        if (!isIdForm(parent)) {
          throw new OpCliError(
            "USAGE_ERROR",
            `--parent "${parent}" is not a project id.`,
            "--parent takes the numeric id of the parent project.",
          );
        }
      }
      const { getPage } = await connect(runtime, options);
      const filters: Array<WpFilter> = [];
      if (options.active === true || options.archived === true) {
        filters.push({
          name: "active",
          operator: "=",
          values: [options.active === true ? "t" : "f"],
        });
      }
      if (options.favorite === true) {
        filters.push({ name: "favorited", operator: "=", values: ["t"] });
      }
      if ((options.parent ?? []).length > 0) {
        filters.push({ name: "parent_id", operator: "=", values: options.parent ?? [] });
      }
      if (options.search !== undefined && options.search !== "") {
        filters.push({
          name: "name_and_identifier",
          operator: "~",
          values: [options.search],
        });
      }
      // No filter means a bare collection path, not an empty filters
      // parameter: the wire stays readable and mockable.
      // --all sizes pages by the instance's advertised maximum; --limit
      // only ever sizes the single non-all page.
      const basePath = filters.length > 0
        ? `${PROJECTS_COLLECTION}?filters=${filtersQuery(filters)}`
        : PROJECTS_COLLECTION;
      const limit = parsePageSize(options.limit);
      const startPath = withPageSize(
        basePath,
        options.all === true ? await allPageSize(getPage) : limit,
      );

      // The collection also returns portfolios and programs, which are
      // not projects (ADR-0005 amendment): they are dropped and counted.
      const dropped = new Map<string, number>();
      const isProject = (element: unknown): boolean => {
        const kind = nonProjectKind(element);
        if (kind !== undefined) {
          dropped.set(kind, (dropped.get(kind) ?? 0) + 1);
        }
        return kind === undefined;
      };
      const noticeDropped = (): void => {
        if (dropped.size > 0) {
          runtime.writeErr(
            `${describeDropped(dropped)} not listed: portfolios and programs are not projects.\n`,
          );
        }
      };

      if (options.all === true) {
        if (options.json === true) {
          for await (const element of halElements<unknown>(getPage, startPath)) {
            if (isProject(element)) {
              runtime.write(`${JSON.stringify(flattenHalRecord(element))}\n`);
            }
          }
          noticeDropped();
          return;
        }
        const rows: Array<Record<string, unknown>> = [];
        for await (const element of halElements<unknown>(getPage, startPath)) {
          if (isProject(element)) {
            rows.push(flattenHalRecord(element));
          }
        }
        runtime.write(renderTable(
          LIST_COLUMNS.map((column) => column.title),
          rows.map((row) =>
            LIST_COLUMNS.map((column) => formatCell(row[column.field]))),
        ));
        noticeDropped();
        return;
      }

      const page = (await getPage(startPath)) as {
        total?: unknown;
        _embedded?: { elements?: readonly unknown[] };
      };
      const elements = page._embedded?.elements ?? [];
      const records = elements.filter(isProject).map((element) => flattenHalRecord(element));
      emitRows(
        { write: runtime.write, writeErr: runtime.writeErr },
        LIST_COLUMNS,
        records,
        { json: options.json },
      );
      noticeDropped();
      // The server total counts portfolios too; only those this page
      // showed can be subtracted without walking every page.
      const total = (typeof page.total === "number" ? page.total : elements.length)
        - (elements.length - records.length);
      if (total > records.length) {
        runtime.writeErr(
          `Showing ${records.length} of ${String(total)} projects. `
            + "Pass --all to fetch every result.\n",
        );
      }
    });

  // ---------------------------------------------------------------------------
  // project get

  project
    .command("get")
    .description("Show one project by id, identifier, or name")
    .argument("<reference>")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ScopeOptions) => {
      const { getPage } = await connect(runtime, options);
      const hit = await resolveProjectRef(getPage, reference);
      const record = flattenHalRecord(
        await getPage(`${PROJECTS_COLLECTION}/${String(hit.id)}`),
      );
      renderRecord(runtime, options, record);
    });

  // ---------------------------------------------------------------------------
  // project create

  project
    .command("create")
    .description("Create one project with an explicit identifier")
    .argument("<name>")
    .option("--identifier <value>", "machine-readable identifier of the new project")
    .option("--description <text>", "markdown description of the project")
    .option("--public", "make the project accessible for everybody")
    .option("--parent <reference>", "parent project, by id, identifier, or name")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (name: string, options: {
      identifier?: string;
      description?: string;
      public?: boolean;
      parent?: string;
    } & ScopeOptions) => {
      const identifier = requireIdentifier(options, "create");
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const payload: Record<string, unknown> = { name, identifier };
      if (options.description !== undefined) {
        payload.description = toFormattable(options.description);
      }
      if (options.public === true) {
        payload.public = true;
      }
      if (options.parent !== undefined) {
        const parent = await resolveProjectRef(getPage, options.parent);
        payload._links = {
          parent: { href: `${PROJECTS_COLLECTION}/${String(parent.id)}` },
        };
      }
      const body = await projectWrite(
        () => apiPostRaw(profile.instanceUrl, profile.apiKey, PROJECTS_COLLECTION, payload),
        "create",
      );
      renderRecord(runtime, options, flattenHalRecord(body));
    });

  // ---------------------------------------------------------------------------
  // project update

  project
    .command("update")
    .description("Update one project by id, identifier, or name")
    .argument("<reference>")
    .option("--name <text>", "new display name")
    .option("--description <text>", "new markdown description")
    .option("--public <bool>", "true or false: accessibility for everybody")
    .option(
      "--status <code>",
      `project status: ${PROJECT_STATUSES.join(", ")}, or none to clear it`,
    )
    .option("--status-explanation <text>", 'markdown text explaining the status; "" clears it')
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: {
      name?: string;
      description?: string;
      public?: string;
      status?: string;
      statusExplanation?: string;
    } & ScopeOptions) => {
      runtime.setJsonMode(options.json === true);
      const isPublic = optionalBooleanFlag(
        options.public !== undefined,
        options.public,
        "public",
      );
      const status = options.status === undefined ? undefined : projectStatusLink(options.status);
      const touchesSomething = options.name !== undefined
        || options.description !== undefined
        || isPublic !== undefined
        || status !== undefined
        || options.statusExplanation !== undefined;
      if (!touchesSomething) {
        throw new OpCliError(
          "USAGE_ERROR",
          "project update needs at least one value to change.",
          "pass --name, --description, --public true|false, --status, or --status-explanation.",
        );
      }
      // Refused before any traffic; a custom field name is checked
      // against the returned record, with the done prefix.
      requireKnownFields(options.fields, PROJECT_FIELDS, CUSTOM_FIELD_NAME);
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const payload: Record<string, unknown> = {};
      if (options.name !== undefined) {
        payload.name = options.name;
      }
      if (options.description !== undefined) {
        payload.description = toFormattable(options.description);
      }
      if (isPublic !== undefined) {
        payload.public = isPublic;
      }
      if (options.statusExplanation !== undefined) {
        payload.statusExplanation = toFormattable(options.statusExplanation);
      }
      if (status !== undefined) {
        payload._links = { status };
      }
      const body = await projectWrite(
        () => apiPatchRaw(
          profile.instanceUrl,
          profile.apiKey,
          `${PROJECTS_COLLECTION}/${String(hit.id)}`,
          payload,
        ),
        "update",
      );
      renderRecord(
        runtime,
        options,
        flattenHalRecord(body),
        `project ${projectLabel(hit)} was updated`,
      );
    });

  // ---------------------------------------------------------------------------
  // project star / unstar

  project
    .command("star")
    .description("Mark one project as favourited for the current user")
    .argument("<reference>")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: { profile?: string; project?: string }) => {
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      await apiPost(
        profile.instanceUrl,
        profile.apiKey,
        `${PROJECTS_COLLECTION}/${String(hit.id)}/favorite`,
        {},
      );
      runtime.write(`Starred project ${projectLabel(hit)}.\n`);
    });

  project
    .command("unstar")
    .description("Remove one project from the current user's favourites")
    .argument("<reference>")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: { profile?: string; project?: string }) => {
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      await apiDelete(
        profile.instanceUrl,
        profile.apiKey,
        `${PROJECTS_COLLECTION}/${String(hit.id)}/favorite`,
      );
      runtime.write(`Unstarred project ${projectLabel(hit)}.\n`);
    });

  // ---------------------------------------------------------------------------
  // project versions / categories / sprints / buckets / types

  const vocabularyRuntime: Omit<CollectionRuntime, "connect"> = {
    write: runtime.write,
    writeErr: runtime.writeErr,
    setJsonMode: runtime.setJsonMode,
  };

  const registerVocabulary = (
    name: string,
    description: string,
    endpoint: (hit: ProjectHit) => string,
    columns: ReadonlyArray<CollectionColumn>,
    extras: {
      /**
       * Table-only cell overrides for one element. JSON keeps the flattened
       * record untouched (ADR-0003); only the rendered table differs.
       */
      readonly tableCells?: (element: unknown) => Record<string, unknown>;
      /**
       * Where the collection may have moved to: tried once when the
       * endpoint answers 404 (#57). Collections the project resource links
       * to need none.
       */
      readonly moved?: (projectId: number) => string;
      /**
       * The feature the collection root belongs to: a 404 on it means the
       * instance lacks the feature, not a wrong id (ADR-0008).
       */
      readonly feature?: Feature;
    } = {},
  ): Command =>
    project
      .command(name)
      .description(description)
      .argument("<reference>", "project, by id, identifier, or name")
      .option("--json", "emit a flat JSON array")
      .option("--fields <list>", "comma-separated columns to show")
      .option("--profile <name>", "use this profile for this command only")
      .option("--project <name-or-id>", "override the profile default project")
      .action(async (reference: string, options: ScopeOptions) => {
        const { tableCells, moved, feature } = extras;
        const { getPage } = await connect(runtime, options);
        const hit = await resolveProjectRef(getPage, reference);
        const collect = async (path: string): Promise<{
          rows: Array<Record<string, unknown>>;
          shown: Array<Record<string, unknown>>;
        }> => {
          const rows: Array<Record<string, unknown>> = [];
          const shown: Array<Record<string, unknown>> = [];
          for await (const element of halElements<unknown>(
            getPage,
            withPageSize(path, DEFAULT_PAGE_SIZE),
          )) {
            const row = flattenHalRecord(element);
            rows.push(row);
            shown.push({ ...row, ...tableCells?.(element) });
          }
          return { rows, shown };
        };
        const path = endpoint(hit);
        const read = (): ReturnType<typeof collect> => moved === undefined
          ? collect(path)
          : withMovedRetry(() => collect(path), () => collect(moved(hit.id)));
        const collected = feature === undefined
          ? await read()
          : await requireFeature(feature, path, read);
        emitRows(
          vocabularyRuntime,
          columns,
          options.json === true ? collected.rows : collected.shown,
          options,
        );
      });

  // Aliases until 1.0 (maintainer decision Q2): same endpoint and columns
  // as the two-tier commands.
  registerVocabulary(
    "versions",
    "Alias of version list --project: list the versions a work package in this project may use",
    projectVersionsPath,
    VERSION_COLUMNS,
  );
  registerVocabulary(
    "categories",
    "Alias of category list --project: list the categories a work package in this project may use",
    projectCategoriesPath,
    CATEGORY_COLUMNS,
  );
  registerVocabulary(
    "sprints",
    "List the sprints a work package in this project may use",
    (hit) => `${PROJECTS_COLLECTION}/${String(hit.id)}/sprints`,
    SPRINT_COLUMNS,
    {
      // The link's title is localized; the table shows the urn tail, like
      // `meta sprints`.
      tableCells: (element) => {
        const status = sprintStatusKey(element as HalElement);
        return status === "" ? {} : { status };
      },
      moved: (projectId) => `${WORKSPACES_COLLECTION}/${String(projectId)}/sprints`,
      feature: BACKLOGS,
    },
  );
  registerVocabulary(
    "buckets",
    "List the backlog buckets a work package in this project may use",
    (hit) => `${PROJECTS_COLLECTION}/${String(hit.id)}/backlog_buckets`,
    BUCKET_COLUMNS,
    {
      moved: (projectId) => `${WORKSPACES_COLLECTION}/${String(projectId)}/backlog_buckets`,
      feature: BACKLOGS,
    },
  );
  registerVocabulary(
    "types",
    "List the work package types usable in this project",
    (hit) => hit.links?.types ?? `${PROJECTS_COLLECTION}/${String(hit.id)}/types`,
    TYPE_COLUMNS,
  );

  // ---------------------------------------------------------------------------
  // project version create: alias of version create until 1.0 (Q2)

  project
    .command("version")
    .description("Alias group of version: create one version in a project")
    .command("create")
    .description("Alias of version create --project: create one version in a project")
    .argument("<reference>", "project, by id, identifier, or name")
    .argument("<name>", "name of the new version")
    .option("--description <text>", 'markdown description; "" stores an empty one')
    .option("--status <status>", "open, locked, or closed (default open)")
    .option(
      "--sharing <mode>",
      "none, descendants, hierarchy, tree, or system (instance default if omitted)",
    )
    .option("--start <date>", 'start date YYYY-MM-DD; "" leaves it empty')
    .option("--end <date>", 'end date YYYY-MM-DD; "" leaves it empty')
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, name: string, options: {
      description?: string;
      status?: string;
      sharing?: string;
      start?: string;
      end?: string;
    } & ScopeOptions) => {
      // Misuse is refused before any traffic, JSON mode included.
      runtime.setJsonMode(options.json === true);
      const payload = versionCreatePayload(name, options);
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const created = await postVersion(
        profile,
        hit.id,
        payload,
        `run op-cli project versions ${reference} before repeating the command, `
          + "so the version is not created twice.",
      );
      renderRecord(runtime, options, created, versionCreated(created));
    });

  // ---------------------------------------------------------------------------
  // project member add / remove

  const member = project
    .command("member")
    .description("Manage the members of one project");

  member
    .command("add")
    .description("Grant one principal a membership with one or more roles")
    .argument("<reference>", "project, by id, identifier, or name")
    .argument("<principal>", "user or group, by name, id, or me")
    .argument("<role...>", "role or roles, by name or id")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (
      reference: string,
      principal: string,
      roles: Array<string>,
      options: ScopeOptions,
    ) => {
      const { profile, getPage } = await connect(runtime, options);
      const hit = await resolveProjectRef(getPage, reference);
      const principalId = await resolvePrincipalId(getPage, principal);
      const roleIds = await resolveRoleIds(getPage, roles);
      const payload = {
        _links: {
          project: { href: `${PROJECTS_COLLECTION}/${String(hit.id)}` },
          principal: { href: `${PRINCIPALS_COLLECTION}/${String(principalId)}` },
          roles: roleIds.map((roleId) => ({
            href: `${ROLES_COLLECTION}/${String(roleId)}`,
          })),
        },
      };
      const body = await projectWrite(
        () => apiPostRaw(
          profile.instanceUrl,
          profile.apiKey,
          MEMBERSHIPS_COLLECTION,
          payload,
        ),
        "member add",
      );
      await membershipChanged(runtime, profile, hit.id);
      renderRecord(runtime, options, flattenHalRecord(body));
    });

  confirmationOptions(member
    .command("remove")
    .description("Remove one principal's membership from the project after explicit confirmation")
    .argument("<reference>", "project, by id, identifier, or name")
    .argument("<principal>", "user or group, by name, id, or me"), "yes")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, principal: string, options: ConfirmationFlags & {
      profile?: string;
      project?: string;
    }) => {
      const { profile, getPage } = await connect(runtime, options);
      const hit = await resolveProjectRef(getPage, reference);
      const principalId = await resolvePrincipalId(getPage, principal);
      const membershipId = await findMembershipId(getPage, hit, principalId, principal);
      // The reads above find the one membership; nothing is written
      // without --yes, terminal or not.
      requireConfirmation(options, {
        command: "project member remove",
        tier: "yes",
        target: `membership ${String(membershipId)} of ${JSON.stringify(principal)} `
          + `in project ${projectLabel(hit)}`,
      });
      await apiDelete(
        profile.instanceUrl,
        profile.apiKey,
        `${MEMBERSHIPS_COLLECTION}/${String(membershipId)}`,
      );
      await membershipChanged(runtime, profile, hit.id);
      runtime.write(
        `Removed membership ${String(membershipId)} from project `
          + `${hit.name} (${String(hit.id)}).\n`,
      );
    });

  // #100 adds project member get|update|available-projects in members.ts.
  registerMemberCommands(member, runtime, MEMBER_HELPERS);

  // W4 (#103) adds its project verbs here, after member and before delete.
  // Listed here, not at module level: the modules may import this one,
  // so their exports may not exist yet while it loads.
  const registrars: ReadonlyArray<ProjectRegistrar> = [
    registerProjectLifecycle, // #103 project copy|archive|unarchive
    registerProjectLookups, // #103 project assignees|available-parents
  ];
  for (const register of registrars) {
    register(project, runtime, PROJECT_HELPERS);
  }

  // ---------------------------------------------------------------------------
  // project delete

  /**
   * The total of a collection, read with one one-element page. Undefined
   * when the instance will not say: a preview read that fails must not
   * hide the refusal, and it only words the blast radius.
   */
  const totalOf = async (profile: ActiveProfile, path: string): Promise<number | undefined> => {
    try {
      const page = await apiGet(profile.instanceUrl, profile.apiKey, withPageSize(path, 1)) as {
        total?: unknown;
      };
      return typeof page.total === "number" ? page.total : undefined;
    } catch (error) {
      if (error instanceof OpCliError) {
        return undefined;
      }
      throw error;
    }
  };

  /** "has 2 subprojects and 40 work packages; they are deleted with it." */
  const projectBlastRadius = async (
    profile: ActiveProfile,
    hit: ProjectHit,
  ): Promise<string | undefined> => {
    const ancestor: Array<WpFilter> = [
      { name: "ancestor", operator: "=", values: [String(hit.id)] },
    ];
    const [subprojects, workPackages] = await Promise.all([
      totalOf(profile, `${PROJECTS_COLLECTION}?filters=${filtersQuery(ancestor)}`),
      totalOf(profile, `${PROJECTS_COLLECTION}/${String(hit.id)}/work_packages`),
    ]);
    const parts = [
      subprojects === undefined || subprojects === 0
        ? undefined
        : plural(subprojects, "subproject", "subprojects"),
      workPackages === undefined || workPackages === 0
        ? undefined
        : plural(workPackages, "work package", "work packages"),
    ].filter((part): part is string => part !== undefined);
    return parts.length === 0
      ? undefined
      : `Project ${hit.name} (${String(hit.id)}) has ${parts.join(" and ")}; they are deleted with it.`;
  };

  confirmationOptions(project
    .command("delete")
    .description("Delete one project after typing its id or name back with --confirm")
    .argument("<reference>", "project, by id, identifier, or name"), "confirm")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ConfirmationFlags & {
      profile?: string;
      project?: string;
    }) => {
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      // Resolution and the preview are the only traffic before the gate:
      // --confirm is compared with the resolved project, so a wrong
      // reference fails instead of destroying the wrong project.
      const hit = await resolveProjectRef(getPage, reference);
      const preview = await projectBlastRadius(profile, hit);
      requireConfirmation(options, {
        command: "project delete",
        tier: "confirm",
        target: `project ${hit.name} (${String(hit.id)})`,
        accepts: [String(hit.id), hit.identifier, hit.name],
        ...(preview === undefined ? {} : { preview }),
      });
      await apiDelete(
        profile.instanceUrl,
        profile.apiKey,
        `${PROJECTS_COLLECTION}/${String(hit.id)}`,
      );
      runtime.write(`Deleted project ${hit.name} (${String(hit.id)}).\n`);
    });
}
