import type { Command } from "commander";

import { formatCell, renderTable } from "../output/table.js";

import { OpCliError, writeRefusal } from "../core/errors.js";
import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { plural } from "../core/plural.js";
import { BACKLOGS, requireFeature, type Feature } from "../core/feature.js";
import { filtersQuery, type WpFilter } from "../core/filters.js";
import {
  emitRows,
  PAGED_JSON_HELP,
  type CollectionColumn,
  type CollectionRuntime,
} from "../core/define.js";
import { flattenHalRecord, toFormattable } from "../core/hal.js";
import { readDate } from "../core/scalars.js";
import {
  apiDelete,
  apiGet,
  apiPatchRaw,
  apiPost,
  apiPostRaw,
  authenticate,
  type RawWriteResponse,
} from "../core/http.js";
import {
  DEFAULT_PAGE_SIZE,
  allPageSize,
  halElements,
  parsePageSize,
  withPageSize,
} from "../core/paginate.js";
import {
  isIdForm,
  rankByCloseness,
  resolveName,
  type LookupSource,
  type NamedEntry,
} from "../context/resolve.js";
import {
  parseProjectOverride,
  type ActiveProfile,
  type ContextOverrides,
} from "../context/profile.js";
import { sprintStatusKey, type HalElement } from "../context/metadata.js";
import {
  PROJECTS_COLLECTION,
  resolveProjectRef,
  type ProjectHit,
  withMovedRetry,
  WORKSPACES_COLLECTION,
} from "../context/projectref.js";

export interface ProjectRuntime {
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

export const VERSION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "STATUS", field: "status" },
];

export const CATEGORY_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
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

type ScopeOptions = OutputOptions & {
  readonly profile?: string;
  readonly project?: string;
};

type GetPage = (path: string) => Promise<unknown>;

/** The shared opening: JSON mode first, then the profile behind the flags. */
async function connect(
  runtime: ProjectRuntime,
  options: ScopeOptions,
): Promise<{ getPage: GetPage }> {
  runtime.setJsonMode(options.json === true);
  const profile = await runtime.resolve({
    profile: options.profile,
    project: parseProjectOverride(options.project),
  });
  return {
    getPage: (path) => apiGet(profile.instanceUrl, profile.apiKey, path),
  };
}

function collectValue(value: string, previous: Array<string>): Array<string> {
  return [...previous, value];
}

const VERSIONS_COLLECTION = "/api/v3/versions";
const VERSION_STATUSES = ["open", "locked", "closed"] as const;
const VERSION_SHARINGS = ["none", "descendants", "hierarchy", "tree", "system"] as const;

/** One closed-vocabulary flag: absent stays undefined; empty or unknown is misuse. */
function readChoice(
  raw: string | undefined,
  flag: string,
  choices: ReadonlyArray<string>,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!choices.includes(raw)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${flag} "${raw}" is not one of ${choices.join(", ")}.`,
      `pass ${flag} with one of: ${choices.join(", ")}.`,
    );
  }
  return raw;
}

const PRINCIPALS_COLLECTION = "/api/v3/principals";
const ROLES_COLLECTION = "/api/v3/roles";
const MEMBERSHIPS_COLLECTION = "/api/v3/memberships";


/**
 * One live lookup over an uncached collection. Stored metadata has a
 * refresh to re-read the disk store; here refresh simply walks again.
 */
function liveSource<V>(
  label: string,
  walk: () => Promise<ReadonlyArray<NamedEntry<V>>>,
): LookupSource<V> {
  let cache: Promise<ReadonlyArray<NamedEntry<V>>> | undefined;
  return {
    label,
    load: () => {
      cache ??= walk();
      return cache;
    },
    refresh: async () => {
      cache = walk();
      await cache;
    },
  };
}

/** Every principal of the instance, walked page by page in server order. */
async function walkPrincipals(
  getPage: GetPage,
): Promise<ReadonlyArray<NamedEntry<number>>> {
  const entries: Array<NamedEntry<number>> = [];
  for await (const element of halElements<Record<string, unknown>>(
    getPage,
    withPageSize(PRINCIPALS_COLLECTION, DEFAULT_PAGE_SIZE),
  )) {
    if (typeof element.id === "number" && typeof element.name === "string") {
      entries.push({
        name: element.name,
        owner: "principal",
        value: element.id,
      });
    }
  }
  return entries;
}

/** Every role of the instance; the API names them `title`. */
async function walkRoles(
  getPage: GetPage,
): Promise<ReadonlyArray<NamedEntry<number>>> {
  const entries: Array<NamedEntry<number>> = [];
  for await (const element of halElements<Record<string, unknown>>(
    getPage,
    withPageSize(ROLES_COLLECTION, DEFAULT_PAGE_SIZE),
  )) {
    if (typeof element.id === "number" && typeof element.title === "string") {
      entries.push({ name: element.title, owner: "role", value: element.id });
    }
  }
  return entries;
}

/**
 * One membership principal, by name, id, or me. Ids pass through
 * untouched; only a name costs the principals walk.
 */
async function resolvePrincipalId(
  profile: ActiveProfile,
  raw: string,
): Promise<number> {
  if (raw === "me") {
    return (await authenticate(profile.instanceUrl, profile.apiKey)).id;
  }
  if (isIdForm(raw)) {
    return Number(raw);
  }
  const getPage: GetPage = (path) =>
    apiGet(profile.instanceUrl, profile.apiKey, path);
  return resolveName(
    raw,
    liveSource("principal", () => walkPrincipals(getPage)),
  );
}

/** Membership roles, each by title or id; one walk serves them all. */
async function resolveRoleIds(
  profile: ActiveProfile,
  raws: ReadonlyArray<string>,
): Promise<Array<number>> {
  const getPage: GetPage = (path) =>
    apiGet(profile.instanceUrl, profile.apiKey, path);
  const source = liveSource("role", () => walkRoles(getPage));
  const ids: Array<number> = [];
  for (const raw of raws) {
    ids.push(isIdForm(raw) ? Number(raw) : await resolveName(raw, source));
  }
  return ids;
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

      if (options.all === true) {
        if (options.json === true) {
          for await (const element of halElements<unknown>(getPage, startPath)) {
            runtime.write(`${JSON.stringify(flattenHalRecord(element))}\n`);
          }
          return;
        }
        const rows: Array<Record<string, unknown>> = [];
        for await (const element of halElements<unknown>(getPage, startPath)) {
          rows.push(flattenHalRecord(element));
        }
        runtime.write(renderTable(
          LIST_COLUMNS.map((column) => column.title),
          rows.map((row) =>
            LIST_COLUMNS.map((column) => formatCell(row[column.field]))),
        ));
        return;
      }

      const page = (await getPage(startPath)) as {
        total?: unknown;
        _embedded?: { elements?: readonly unknown[] };
      };
      const elements = page._embedded?.elements ?? [];
      const records = elements.map((element) => flattenHalRecord(element));
      emitRows(
        { write: runtime.write, writeErr: runtime.writeErr },
        LIST_COLUMNS,
        records,
        { json: options.json },
      );
      const total = typeof page.total === "number" ? page.total : elements.length;
      if (total > elements.length) {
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
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: {
      name?: string;
      description?: string;
      public?: string;
    } & ScopeOptions) => {
      const isPublic = optionalBooleanFlag(
        options.public !== undefined,
        options.public,
        "public",
      );
      const touchesSomething = options.name !== undefined
        || options.description !== undefined
        || isPublic !== undefined;
      if (!touchesSomething) {
        throw new OpCliError(
          "USAGE_ERROR",
          "project update needs at least one value to change.",
          "pass --name, --description, or --public true|false.",
        );
      }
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
      const body = await projectWrite(
        () => apiPatchRaw(
          profile.instanceUrl,
          profile.apiKey,
          `${PROJECTS_COLLECTION}/${String(hit.id)}`,
          payload,
        ),
        "update",
      );
      renderRecord(runtime, options, flattenHalRecord(body));
    });

  // ---------------------------------------------------------------------------
  // project copy

  project
    .command("copy")
    .description(
      "Create a new project carrying the source's description, visibility, and parent",
    )
    .argument("<reference>", "source project, by id, identifier, or name")
    .argument("<name>", "display name of the copy")
    .option("--identifier <value>", "machine-readable identifier of the copy")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, name: string, options: {
      identifier?: string;
    } & ScopeOptions) => {
      const identifier = requireIdentifier(options, "copy");
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const source = (await getPage(
        `${PROJECTS_COLLECTION}/${String(hit.id)}`,
      )) as Record<string, unknown>;
      const payload: Record<string, unknown> = { name, identifier };
      for (const attribute of ["description", "public", "active"] as const) {
        if (source[attribute] !== undefined) {
          payload[attribute] = source[attribute];
        }
      }
      const sourceLinks = source._links as
        | Record<string, { href?: string }>
        | undefined;
      const parentHref = sourceLinks?.parent?.href;
      if (parentHref !== undefined) {
        payload._links = { parent: { href: parentHref } };
      }
      const body = await projectWrite(
        () => apiPostRaw(profile.instanceUrl, profile.apiKey, PROJECTS_COLLECTION, payload),
        "copy",
      );
      renderRecord(runtime, options, flattenHalRecord(body));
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
      runtime.write(`Starred project ${hit.name} (${String(hit.id)}).\n`);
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
      runtime.write(`Unstarred project ${hit.name} (${String(hit.id)}).\n`);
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

  registerVocabulary(
    "versions",
    "List the versions a work package in this project may use",
    (hit) => hit.links?.versions ?? `${PROJECTS_COLLECTION}/${String(hit.id)}/versions`,
    VERSION_COLUMNS,
  );
  registerVocabulary(
    "categories",
    "List the categories a work package in this project may use",
    (hit) => hit.links?.categories ?? `${PROJECTS_COLLECTION}/${String(hit.id)}/categories`,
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
  // project version create

  project
    .command("version")
    .description("Manage the versions of one project")
    .command("create")
    .description("Create one version in a project")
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
      if (name.trim() === "") {
        throw new OpCliError(
          "USAGE_ERROR",
          "the version name is empty.",
          "give the new version a non-empty <name>.",
        );
      }
      const status = readChoice(options.status ?? "open", "--status", VERSION_STATUSES);
      const sharing = readChoice(options.sharing, "--sharing", VERSION_SHARINGS);
      const start = options.start === undefined || options.start === ""
        ? options.start
        : readDate(options.start, "--start");
      const end = options.end === undefined || options.end === ""
        ? options.end
        : readDate(options.end, "--end");
      if (start !== undefined && end !== undefined && start !== "" && end !== "" && start > end) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--start ${start} is after --end ${end}.`,
          "give a start date on or before the end date.",
        );
      }
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const payload: Record<string, unknown> = {
        name: name.trim(),
        status,
        _links: { definingProject: { href: `${PROJECTS_COLLECTION}/${String(hit.id)}` } },
      };
      if (options.description !== undefined) {
        payload.description = toFormattable(options.description);
      }
      if (sharing !== undefined) {
        payload.sharing = sharing;
      }
      if (start !== undefined) {
        payload.startDate = start === "" ? null : start;
      }
      if (end !== undefined) {
        payload.endDate = end === "" ? null : end;
      }
      const body = await projectWrite(
        () => apiPostRaw(profile.instanceUrl, profile.apiKey, VERSIONS_COLLECTION, payload),
        "create",
        `run op-cli project versions ${reference} before repeating the command, `
          + "so the version is not created twice.",
      );
      const created = flattenHalRecord(body);
      renderRecord(
        runtime,
        options,
        created,
        `version ${String(created.id)} was created`,
      );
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
    .argument("<role...>", "role or roles, by title or id")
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
      runtime.setJsonMode(options.json === true);
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const principalId = await resolvePrincipalId(profile, principal);
      const roleIds = await resolveRoleIds(profile, roles);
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
      const { getPage } = await connect(runtime, options);
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const hit = await resolveProjectRef(getPage, reference);
      const principalId = await resolvePrincipalId(profile, principal);
      // One membership per (project, principal): filter both ends and
      // expect exactly one record back.
      const filters: Array<WpFilter> = [
        { name: "project", operator: "=", values: [String(hit.id)] },
        { name: "principal", operator: "=", values: [String(principalId)] },
      ];
      const page = await apiGet(
        profile.instanceUrl,
        profile.apiKey,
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
          `"${principal}" is not a member of project ${hit.name} `
            + `(${String(hit.id)}).`,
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
      // The reads above find the one membership; nothing is written
      // without --yes, terminal or not.
      requireConfirmation(options, {
        command: "project member remove",
        tier: "yes",
        target: `membership ${String(membershipId)} of ${JSON.stringify(principal)} `
          + `in project ${hit.name} (${String(hit.id)})`,
      });
      await apiDelete(
        profile.instanceUrl,
        profile.apiKey,
        `${MEMBERSHIPS_COLLECTION}/${String(membershipId)}`,
      );
      runtime.write(
        `Removed membership ${String(membershipId)} from project `
          + `${hit.name} (${String(hit.id)}).\n`,
      );
    });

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
