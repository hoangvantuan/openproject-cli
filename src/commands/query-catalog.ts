import type { Command } from "commander";

// query.ts imports this module, so only types and functions called at
// action time are read from it.
import {
  connectQuery,
  lastSegment,
  QUERIES_COLLECTION,
  renderQueryRecord,
  type QueryConnection,
  type QueryRegistrar,
  type QueryRuntime,
  type QueryScopeOptions,
} from "./query.js";
import { LIST_COLUMNS } from "./project.js";
import { emitRows, rowViewOf, withRecordOptions, type CollectionColumn } from "../core/define.js";
import { OpCliError, rewordNotFound } from "../core/errors.js";
import { flattenHalRecord } from "../core/hal.js";
import { embeddedElements, halElements } from "../core/paginate.js";
import { rankByCloseness } from "../context/resolve.js";
import {
  nonProjectKind,
  PROJECTS_COLLECTION,
  withMovedRetry,
  WORKSPACES_COLLECTION,
} from "../context/projectref.js";

// Spelled out, not built from QUERIES_COLLECTION: that constant does not
// exist yet while this module loads (see the import note above).
const FILTER_SCHEMAS = "/api/v3/queries/filter_instance_schemas";
const AVAILABLE_PROJECTS = "/api/v3/queries/available_projects";

const FILTER_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "OPERATORS", field: "operators" },
];

const AVAILABLE_PROJECT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  ...LIST_COLUMNS.slice(0, 3),
  { title: "TYPE", field: "type" },
  ...LIST_COLUMNS.slice(3),
];

type CatalogOptions = QueryScopeOptions & { readonly fields?: string };

/**
 * One path segment for a catalog id. Escapes `!*'()` too, which
 * encodeURIComponent leaves alone: the instance links its operators that
 * way (`%21%2A`). Live 18.0.2 also answers the raw form; the escaped one
 * is what the server itself writes. `.` and `..` would climb the path.
 */
function catalogSegment(raw: string, noun: string): string {
  if (raw === "" || raw === "." || raw === "..") {
    throw new OpCliError(
      "USAGE_ERROR",
      `"${raw}" is not a ${noun} id.`,
      "run op-cli query filters to see the filter and operator ids.",
    );
  }
  return encodeURIComponent(raw).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * A filter instance schema as a flat record: the filter id, the operators
 * it takes in the server's order, and the value type of each operator that
 * needs values (`[]User`, `[1]Date`). Core 18.0.2 sends no display name.
 */
function flattenFilterSchema(element: unknown): Record<string, unknown> {
  const schema = element as {
    readonly _dependencies?: ReadonlyArray<{
      readonly on?: unknown;
      readonly dependencies?: Record<string, { readonly values?: { readonly type?: unknown } }>;
    }>;
    readonly _links?: { readonly self?: { readonly href?: unknown } };
  };
  const operators: Array<string> = [];
  const valueTypes: Record<string, string> = {};
  for (const dependency of schema._dependencies ?? []) {
    if (dependency.on !== "operator") {
      continue;
    }
    for (const [href, needs] of Object.entries(dependency.dependencies ?? {})) {
      const operator = lastSegment(href);
      if (operator === undefined) {
        continue;
      }
      operators.push(operator);
      if (typeof needs.values?.type === "string") {
        valueTypes[operator] = needs.values.type;
      }
    }
  }
  return { id: lastSegment(schema._links?.self?.href) ?? null, operators, valueTypes };
}

/** The filter instance schemas of the scope: one GET, never paged by the server. */
async function readFilterSchemas(connection: QueryConnection): Promise<ReadonlyArray<unknown>> {
  const { getPage, scope } = connection;
  if (scope.kind !== "project") {
    return embeddedElements(await getPage(FILTER_SCHEMAS));
  }
  const tail = `${String(scope.id)}/queries/filter_instance_schemas`;
  return embeddedElements(
    await withMovedRetry(
      () => getPage(`${WORKSPACES_COLLECTION}/${tail}`),
      () => getPage(`${PROJECTS_COLLECTION}/${tail}`),
    ),
  );
}

function filterNotFound(reference: string, known?: ReadonlyArray<string>): OpCliError {
  return new OpCliError(
    "NOT_FOUND",
    known === undefined || known.length === 0
      ? `query filter "${reference}" not found.`
      : `query filter "${reference}" not found. Valid values, closest first: `
        + `${rankByCloseness(reference, known).join(", ")}.`,
    "run op-cli query filters to see the filters of the scope.",
  );
}

/** The schema of one filter: the global record, or the one the project lists. */
async function readFilterSchema(connection: QueryConnection, reference: string): Promise<unknown> {
  const segment = catalogSegment(reference, "filter");
  if (connection.scope.kind !== "project") {
    return rewordNotFound(
      () => connection.getPage(`${FILTER_SCHEMAS}/${segment}`),
      () => filterNotFound(reference),
    );
  }
  // No per-project read exists; the project's list is one GET.
  const elements = await readFilterSchemas(connection);
  const rows = elements.map((element) => ({ element, id: flattenFilterSchema(element).id }));
  const hit = rows.find((row) => row.id === reference);
  if (hit === undefined) {
    throw filterNotFound(
      reference,
      rows.map((row) => row.id).filter((id): id is string => typeof id === "string"),
    );
  }
  return hit.element;
}

/** The filter's display name, which the schema lacks; null when the instance will not say. */
async function filterName(connection: QueryConnection, id: string): Promise<string | null> {
  try {
    const filter = (await connection.getPage(
      `${QUERIES_COLLECTION}/filters/${catalogSegment(id, "filter")}`,
    )) as { readonly _links?: { readonly self?: { readonly title?: unknown } } };
    const title = filter._links?.self?.title;
    return typeof title === "string" ? title : null;
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      return null;
    }
    throw error;
  }
}

/** Declares --project / --global with this command's meaning of them. */
function addFilterScopeOptions(command: Command): Command {
  return command
    .option("--json", "emit flat JSON")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "the filters of queries in this project")
    .option("--global", "the filters of global queries, ignoring the default project");
}

function registerFilters(query: Command, runtime: QueryRuntime): void {
  addFilterScopeOptions(
    query
      .command("filters")
      .description("List the filters a query can use, with the operators each takes"),
  ).action(async (options: CatalogOptions) => {
    runtime.setJsonMode(options.json === true);
    rowViewOf(FILTER_COLUMNS, options);
    const connection = await connectQuery(runtime, options);
    const rows = (await readFilterSchemas(connection)).map(flattenFilterSchema);
    emitRows(runtime, FILTER_COLUMNS, rows, options);
  });
}

function registerFilterGet(query: Command, runtime: QueryRuntime): void {
  addFilterScopeOptions(
    query
      .command("filter-get")
      .description("Show one query filter: its name, operators, and the values each operator takes")
      .argument("<filter>", "filter id, such as status, assignee, or customField10"),
  ).action(async (reference: string, options: CatalogOptions) => {
    runtime.setJsonMode(options.json === true);
    catalogSegment(reference, "filter");
    const connection = await connectQuery(runtime, options);
    const flat = flattenFilterSchema(await readFilterSchema(connection, reference));
    const id = typeof flat.id === "string" ? flat.id : reference;
    renderQueryRecord(runtime, options, {
      id,
      name: await filterName(connection, id),
      operators: flat.operators,
      valueTypes: flat.valueTypes,
    });
  });
}

interface CatalogGet {
  readonly verb: string;
  readonly description: string;
  readonly argument: string;
  readonly argumentHelp: string;
  /** The noun in messages: `query <noun> "<id>" not found`. */
  readonly noun: string;
  readonly collection: string;
  readonly hint: string;
  /** The API id the argument names, checked before any request. */
  readonly idOf: (raw: string) => { readonly id: string; readonly shown: string };
  readonly record: (body: unknown) => Record<string, unknown>;
}

function registerCatalogGet(query: Command, runtime: QueryRuntime, spec: CatalogGet): void {
  withRecordOptions(
    query
      .command(spec.verb)
      .description(spec.description)
      .argument(spec.argument, spec.argumentHelp),
    "emit a flat JSON record",
  ).action(async (raw: string, options: CatalogOptions) => {
    runtime.setJsonMode(options.json === true);
    const { id, shown } = spec.idOf(raw);
    const segment = catalogSegment(id, spec.noun);
    const { getPage } = await connectQuery(runtime, options);
    const body = await rewordNotFound(
      () => getPage(`${QUERIES_COLLECTION}/${spec.collection}/${segment}`),
      () => new OpCliError("NOT_FOUND", `query ${spec.noun} "${shown}" not found.`, spec.hint),
    );
    renderQueryRecord(runtime, options, spec.record(body));
  });
}

/**
 * A sort order as `query create --sort` spells it (`status`, `status:desc`)
 * or as the API names it (`status-desc`), to the API id.
 */
function sortById(raw: string): { readonly id: string; readonly shown: string } {
  const trimmed = raw.trim();
  const api = /^(.+)-(asc|desc)$/i.exec(trimmed);
  const [column = "", direction = "asc", ...rest] = api === null
    ? trimmed.split(":")
    : [api[1], api[2]];
  const lowered = direction.toLowerCase();
  if (rest.length > 0 || (lowered !== "asc" && lowered !== "desc")) {
    throw new OpCliError(
      "USAGE_ERROR",
      `"${raw}" is not a sort direction.`,
      "pass <column>:asc or <column>:desc; the direction defaults to asc.",
    );
  }
  return { id: `${column}-${lowered}`, shown: `${column}:${lowered}` };
}

/** A link of the sort order as a flat `{ id, name }`, its id the last segment of the href. */
function catalogLink(link: unknown): { readonly id: string | null; readonly name: string | null } {
  const body = link as { readonly href?: unknown; readonly title?: unknown } | undefined;
  const href = typeof body?.href === "string" ? body.href : undefined;
  const id = href?.startsWith("urn:") === true ? href.split(":").pop() : lastSegment(href);
  return { id: id ?? null, name: typeof body?.title === "string" ? body.title : null };
}

const plainId = (raw: string): { readonly id: string; readonly shown: string } => ({ id: raw, shown: raw });

function registerAvailableProjects(query: Command, runtime: QueryRuntime): void {
  withRecordOptions(
    query
      .command("available-projects")
      .description("List the projects and portfolios a query can belong to"),
    "emit a flat JSON array",
  ).action(async (options: CatalogOptions) => {
    runtime.setJsonMode(options.json === true);
    rowViewOf(AVAILABLE_PROJECT_COLUMNS, options);
    const { getPage } = await connectQuery(runtime, options);
    const rows: Array<Record<string, unknown>> = [];
    // The server ignores pageSize here; one page holds them all.
    for await (const element of halElements<unknown>(getPage, AVAILABLE_PROJECTS)) {
      rows.push({ ...flattenHalRecord(element), type: nonProjectKind(element) ?? "project" });
    }
    emitRows(runtime, AVAILABLE_PROJECT_COLUMNS, rows, options);
  });
}

/**
 * #104 Query catalog: `query filters`, `query filter-get`, `query
 * column-get`, `query operator-get`, `query sort-by-get`, `query
 * available-projects`. No GET lists the allowed columns or sort orders
 * (live 18.0.2), so there is no `query columns`.
 */
export const registerQueryCatalog: QueryRegistrar = (query, runtime) => {
  registerFilters(query, runtime);
  registerFilterGet(query, runtime);
  registerCatalogGet(query, runtime, {
    verb: "column-get",
    description: "Show one query column by id",
    argument: "<column>",
    argumentHelp: "column id, such as subject or customField10",
    noun: "column",
    collection: "columns",
    hint: "pass a column id such as subject or customField10; op-cli query get <query> shows a query's columns.",
    idOf: plainId,
    record: (body) => flattenHalRecord(body),
  });
  registerCatalogGet(query, runtime, {
    verb: "operator-get",
    description: "Show one filter operator by id, such as = or !*",
    argument: "<operator>",
    argumentHelp: "operator id, such as =, !, *, !*, o, or ~",
    noun: "operator",
    collection: "operators",
    hint: "run op-cli query filters to see the operators each filter takes.",
    idOf: plainId,
    record: (body) => flattenHalRecord(body),
  });
  registerCatalogGet(query, runtime, {
    verb: "sort-by-get",
    description: "Show one sort order, spelled like query create --sort",
    argument: "<column[:asc|desc]>",
    argumentHelp: "column id with an optional direction (default asc), such as status:desc",
    noun: "sort order",
    collection: "sort_bys",
    hint: "pass <column>[:asc|desc] with a column id such as status or customField10.",
    idOf: sortById,
    record: (body) => {
      const links = (body as { readonly _links?: Record<string, unknown> })._links ?? {};
      return {
        ...flattenHalRecord(body),
        column: catalogLink(links.column),
        direction: catalogLink(links.direction),
      };
    },
  });
  registerAvailableProjects(query, runtime);
};
