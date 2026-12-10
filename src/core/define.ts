import { Command } from "commander";

import { OpCliError, rewordNotFound } from "./errors.js";
import { formatCell, renderTable } from "../output/table.js";
import { allPageSize, embeddedElements, halElements, parsePageSize, withPageSize } from "./paginate.js";
import { isIdForm, rankByCloseness } from "../context/resolve.js";
import { requireFeature, requireFeatureBelow, type Feature } from "./feature.js";
import { filtersQuery, type WpFilter } from "./filters.js";

export interface LookupColumn<Row> {
  readonly title: string;
  readonly cell: (row: Row) => string;
}

export interface LookupFilter<Row> {
  readonly flag: string;
  readonly description: string;
  readonly keep: (row: Row) => boolean;
}

export interface LookupOption {
  readonly flag: string;
  readonly description: string;
}

/**
 * Declaration of one read-only lookup command. Adding a lookup to the CLI
 * means writing one of these (under 30 lines) and registering it; no
 * bespoke command code is ever written.
 */
export interface LookupSpec<Row, Data> {
  readonly name: string;
  readonly description: string;
  readonly select: (data: Data) => ReadonlyArray<Row>;
  readonly columns: ReadonlyArray<LookupColumn<Row>>;
  readonly filters?: ReadonlyArray<LookupFilter<Row>>;
  readonly options?: ReadonlyArray<LookupOption>;
}

export type ParsedOptions = Record<string, boolean | string | undefined>;

export interface LookupRuntime<Data> {
  readonly load: (options: ParsedOptions) => Promise<Data>;
  readonly write: (text: string) => void;
  readonly setJsonMode: (on: boolean) => void;
}

// Commander camel-cases option names ("--open-only" -> options.openOnly),
// so the declared flag must go through the same transformation before the
// parsed options object is consulted.
function optionKey(flag: string): string {
  return flag.replace(/^--/, "").replace(/-([a-z])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );
}

export function defineLookupCommand<Row, Data>(
  spec: LookupSpec<Row, Data>,
  runtime: LookupRuntime<Data>,
): Command {
  const command = new Command(spec.name).description(spec.description);
  const filters = spec.filters ?? [];
  for (const filter of filters) {
    command.option(filter.flag, filter.description);
  }
  for (const option of spec.options ?? []) {
    command.option(option.flag, option.description);
  }
  command.option("--json", "emit a JSON array");
  command.action(async (options: ParsedOptions) => {
    runtime.setJsonMode(options.json === true);
    const active = filters.filter(
      (filter) => options[optionKey(filter.flag)] === true,
    );
    if (active.length > 1) {
      throw new OpCliError("USAGE_ERROR");
    }
    let rows = spec.select(await runtime.load(options));
    if (active.length === 1) {
      rows = rows.filter(active[0]?.keep ?? (() => true));
    }
    if (options.json === true) {
      runtime.write(`${JSON.stringify(rows)}\n`);
      return;
    }
    runtime.write(
      renderTable(
        spec.columns.map((column) => column.title),
        rows.map((row) => spec.columns.map((column) => column.cell(row))),
      ),
    );
  });
  return command;
}

/**
 * Help text of --json wherever --all exists. With --all the output is one
 * record per line, not an array (#8), and a caller who reads only --help
 * would otherwise write JSON.parse over the whole body.
 */
export const PAGED_JSON_HELP =
  "emit a flat JSON array, or NDJSON (one record per line) with --all";

/**
 * --project help on a command whose records are addressed by id, so the
 * project never scopes them. The flag stays for a uniform command line,
 * and a project name is still resolved: an unknown one exits 4.
 */
export const PROJECT_UNUSED_HELP =
  "accepted like on every command, but it does not change the result here; a project name must still exist";

/** The flags withRecordOptions declares, as commander parses them. */
export type RecordOptions = ParsedOptions & {
  json?: boolean;
  fields?: string;
  profile?: string;
  project?: string;
};

/**
 * Declare the output and context flags of a record or list command:
 * --json (with its help), --fields, --profile and --project.
 */
export function withRecordOptions(
  command: Command,
  json: string,
  projectHelp = PROJECT_UNUSED_HELP,
): Command {
  return command
    .option("--json", json)
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", projectHelp);
}

export interface CollectionColumn {
  readonly title: string;
  readonly field: string;
}

/**
 * The one positional argument of a collection command: whose collection
 * is listed. The default is a work package id.
 */
export interface CollectionArgument {
  /** Commander spelling, e.g. "<user>". */
  readonly name: string;
  readonly description: string;
  /** Refuses a malformed value before any traffic; throw OpCliError. */
  readonly validate?: (raw: string) => void;
  /**
   * Turns the value into the id `path` receives, after the profile is
   * connected (a name lookup may read). Default: the value itself.
   */
  readonly toId?: (getPage: (path: string) => Promise<unknown>, raw: string) => Promise<string>;
}

/** The default argument: one numeric work package id. */
export const WORK_PACKAGE_ARGUMENT: CollectionArgument = {
  name: "<id>",
  description: "work package id",
  validate: (reference) => {
    if (!isIdForm(reference)) {
      throw new OpCliError(
        "USAGE_ERROR",
        `work package "${reference}" is not an id.`,
        "work packages are addressed by their numeric id.",
      );
    }
  },
};

/**
 * The feature the collection belongs to (ADR-0008): a 404 on the listing
 * becomes FEATURE_UNAVAILABLE. Without `parent` the path must be a
 * top-level root (requireFeature); with it, a 404 first reads the parent
 * (requireFeatureBelow) so a missing parent stays its own NOT_FOUND.
 */
export interface CollectionFeature {
  readonly feature: Feature;
  /**
   * Path of the resource the collection hangs below, for one id;
   * undefined when that id lists a top-level root.
   */
  readonly parent?: (id: string) => string | undefined;
}

export interface CollectionSpec {
  readonly name: string;
  readonly description: string;
  /**
   * The positional argument; omitted = a work package id, null = none
   * (a top-level list such as `user list`; `path` then receives "").
   */
  readonly argument?: CollectionArgument | null;
  /**
   * For a top-level list (argument null) whose endpoint a flag chooses
   * and that flag needs resolving (`label list --project`): the id `path`
   * receives, after the profile is connected. Default "".
   */
  readonly scope?: (
    options: ParsedOptions,
    getPage: (path: string) => Promise<unknown>,
  ) => Promise<string>;
  /**
   * Endpoint of the collection for one id, without pageSize or filters.
   * The parsed options are passed for lists whose endpoint depends on a
   * flag.
   */
  readonly path: (id: string, options: ParsedOptions) => string;
  /**
   * False for a collection the API answers in one response: no --limit
   * or --all, one GET of `path` as is, a plain list. Default true.
   */
  readonly paged?: boolean;
  /**
   * API filters from the parsed options, sent as `filters=`; may read to
   * resolve names. Refuse flag misuse in `validate` instead, before
   * traffic.
   */
  readonly filters?: (
    options: ParsedOptions,
    getPage: (path: string) => Promise<unknown>,
  ) => Promise<ReadonlyArray<WpFilter>>;
  /** Flag misuse refused before any traffic (after --fields). */
  readonly validate?: (options: ParsedOptions) => void;
  /** Declares extra flags on the command (filters, scopes). */
  readonly options?: (command: Command) => void;
  /** Help of --project; default: accepted but unused. */
  readonly projectHelp?: string;
  readonly feature?: CollectionFeature;
  /** One flat output row per element; returning undefined drops it. */
  readonly row: (element: unknown) => Record<string, unknown> | undefined;
  readonly columns: ReadonlyArray<CollectionColumn>;
  /**
   * True when the collection's nextByOffset names another collection (the
   * one it draws from); `--all` then keeps paging `path` (see halElements).
   */
  readonly reroot?: boolean;
  /**
   * Optional second pass over each row, for facts the collection only
   * links to. The factory runs once per invocation so the resolver can
   * memoise across rows; it is handed the same page getter the listing
   * uses, and returning the row untouched costs nothing.
   */
  readonly resolve?: (
    getPage: (path: string) => Promise<unknown>,
  ) => (row: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export interface CollectionRuntime {
  /** Resolve the profile behind the parsed flags and hand back the getter. */
  readonly connect: (options: ParsedOptions) => Promise<(path: string) => Promise<unknown>>;
  readonly write: (text: string) => void;
  readonly writeErr: (text: string) => void;
  readonly setJsonMode: (on: boolean) => void;
}

/**
 * The runtime of a list that only an explicit --project scopes: its
 * filters resolve the flag, so the profile opens without it and the
 * profile's default project never counts.
 */
export function explicitProjectOnly(runtime: CollectionRuntime): CollectionRuntime {
  return { ...runtime, connect: (options) => runtime.connect({ ...options, project: undefined }) };
}

/**
 * The flat name of a custom field value on a record (`customField12`),
 * the API's own pattern for them (spec `CustomFieldProperties`).
 */
export const CUSTOM_FIELD_NAME = /^customField\d+$/;

/**
 * --fields checked against the fields a row or record is known to carry,
 * so a typo is refused before any traffic: the requested names in order,
 * each once, or undefined without --fields. An `update` whose record
 * shape is known up front calls it before its first request.
 *
 * `open` admits names the record may carry beyond `known`, such as the
 * instance's custom fields (CUSTOM_FIELD_NAME): they pass here, and the
 * caller checks them against the returned record with a `done` prefix.
 */
export function requireKnownFields(
  fields: unknown,
  known: ReadonlyArray<string>,
  open?: RegExp,
): ReadonlyArray<string> | undefined {
  if (typeof fields !== "string") {
    return undefined;
  }
  const requested = [
    ...new Set(
      fields.split(",").map((name) => name.trim()).filter((name) => name !== ""),
    ),
  ];
  const missing = requested.find((name) => !known.includes(name) && open?.test(name) !== true);
  if (missing !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `field "${missing}" is not a column. Valid fields, closest first: `
        + `${rankByCloseness(missing, known).join(", ")}.`,
      "run the command without --fields to list every available column.",
    );
  }
  return requested;
}

/**
 * The column view behind one invocation: --fields validated against the
 * declared columns (before any traffic) plus the row picker it implies.
 * Without --fields the table shows every declared column while JSON keeps
 * the whole flat record, matching `wp list`.
 */
export function rowViewOf(
  columns: ReadonlyArray<CollectionColumn>,
  options: ParsedOptions,
): {
  readonly view: ReadonlyArray<CollectionColumn>;
  readonly pick: (row: Record<string, unknown>) => Record<string, unknown>;
} {
  const requested = requireKnownFields(options.fields, columns.map((column) => column.field));
  if (requested === undefined) {
    return { view: columns, pick: (row) => row };
  }
  const view = requested.map((name) => columns.find((column) => column.field === name)!);
  return {
    view,
    pick: (row) => Object.fromEntries(view.map((column) => [column.field, row[column.field]])),
  };
}

function renderRowsTable(
  view: ReadonlyArray<CollectionColumn>,
  rows: ReadonlyArray<Record<string, unknown>>,
): string {
  return renderTable(
    view.map((column) => column.title),
    rows.map((row) => view.map((column) => formatCell(row[column.field]))),
  );
}

/**
 * Render rows as a table or one flat JSON array. Shared by every
 * non-streaming listing so field selection exists exactly once.
 */
export function emitRows(
  io: Pick<CollectionRuntime, "write" | "writeErr">,
  columns: ReadonlyArray<CollectionColumn>,
  rows: ReadonlyArray<Record<string, unknown>>,
  options: ParsedOptions,
): void {
  const { view, pick } = rowViewOf(columns, options);
  if (options.json === true) {
    io.write(`${JSON.stringify(rows.map(pick))}\n`);
    return;
  }
  io.write(renderRowsTable(view, rows));
}

/**
 * Declaration of one listing over a HAL collection: a work package's
 * (the default), another resource's (`argument`), or a top-level root
 * (`argument: null`). Pagination, the truncation notice, both output
 * shapes, field selection, API filters and FEATURE_UNAVAILABLE all come
 * from here; a declaration only names the endpoint, its rows, and its
 * columns.
 */
export function defineCollectionCommand(
  spec: CollectionSpec,
  runtime: CollectionRuntime,
): Command {
  const argument = spec.argument === undefined ? WORK_PACKAGE_ARGUMENT : spec.argument;
  const paged = spec.paged !== false;
  const command = new Command(spec.name).description(spec.description);
  if (argument !== null) {
    command.argument(argument.name, argument.description);
  }
  spec.options?.(command);
  command
    .option("--json", paged ? PAGED_JSON_HELP : "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show");
  if (paged) {
    command
      .option("--limit <n>", "maximum number of results to show")
      .option("--all", "fetch every page instead of one limited page");
  }
  command
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", spec.projectHelp ?? PROJECT_UNUSED_HELP);
  command.action(async (...args: Array<unknown>) => {
    // Commander passes the positional value first only when one exists.
    const reference = argument === null ? "" : String(args[0]);
    const options = (argument === null ? args[0] : args[1]) as ParsedOptions;
    runtime.setJsonMode(options.json === true);
    // Flag misuse is refused before any traffic.
    const { view, pick } = rowViewOf(spec.columns, options);
    argument?.validate?.(reference);
    spec.validate?.(options);
    const getPage = await runtime.connect(options);
    const resolve = spec.resolve?.(getPage) ?? ((row) => Promise.resolve(row));
    const id = argument === null
      ? await spec.scope?.(options, getPage) ?? ""
      : argument.toId === undefined ? reference : await argument.toId(getPage, reference);
    const filters = spec.filters === undefined ? [] : await spec.filters(options, getPage);
    const base = spec.path(id, options);
    const root = filters.length === 0
      ? base
      : `${base}${base.includes("?") ? "&" : "?"}filters=${filtersQuery(filters)}`;
    const listGet = featureGuard(spec.feature, id, getPage);
    if (!paged) {
      const rows = embeddedElements(await listGet(root));
      const resolved: Array<Record<string, unknown>> = [];
      for (const element of rows) {
        const row = spec.row(element);
        if (row !== undefined) {
          resolved.push(await resolve(row));
        }
      }
      emitRows(runtime, spec.columns, resolved, options);
      return;
    }
    const limit = parsePageSize(typeof options.limit === "string" ? options.limit : undefined);
    const startPath = withPageSize(
      root,
      options.all === true ? await allPageSize(getPage) : limit,
    );
    if (options.all === true) {
      if (options.json === true) {
        for await (const element of halElements<unknown>(listGet, startPath, spec.reroot === true ? root : undefined)) {
          const row = spec.row(element);
          if (row !== undefined) {
            runtime.write(`${JSON.stringify(pick(await resolve(row)))}\n`);
          }
        }
        return;
      }
      const rows: Array<Record<string, unknown>> = [];
      for await (const element of halElements<unknown>(listGet, startPath, spec.reroot === true ? root : undefined)) {
        const row = spec.row(element);
        if (row !== undefined) {
          rows.push(await resolve(row));
        }
      }
      runtime.write(renderRowsTable(view, rows));
      return;
    }
    const page = (await listGet(startPath)) as {
      total?: unknown;
      _embedded?: { elements?: readonly unknown[] };
    };
    const elements = page._embedded?.elements ?? [];
    const rows: Array<Record<string, unknown>> = [];
    for (const element of elements) {
      const row = spec.row(element);
      if (row !== undefined) {
        rows.push(await resolve(row));
      }
    }
    emitRows(runtime, spec.columns, rows, options);
    // The notice compares against what the API delivered on the page, not
    // the post-filter count: a comments listing drops other activity kinds
    // even when the page was complete.
    const total = typeof page.total === "number" ? page.total : elements.length;
    if (total > elements.length) {
      runtime.writeErr(
        `Showing ${rows.length} of ${total} records. `
          + "Pass --all to fetch every result.\n",
      );
    }
  });
  return command;
}

/**
 * One record read by path; a 404 becomes NOT_FOUND with `message`, which
 * names the record, and `hint`, which says where to find what exists.
 */
export function readRecord(
  getPage: (path: string) => Promise<unknown>,
  path: string,
  message: string,
  hint: string,
): Promise<unknown> {
  return rewordNotFound(() => getPage(path), () => new OpCliError("NOT_FOUND", message, hint));
}

/**
 * The getter the listing reads its pages with: plain without a feature,
 * otherwise a 404 becomes FEATURE_UNAVAILABLE (see CollectionFeature).
 * Only listing reads go through it; row resolution keeps the plain one.
 */
function featureGuard(
  guard: CollectionFeature | undefined,
  id: string,
  getPage: (path: string) => Promise<unknown>,
): (path: string) => Promise<unknown> {
  if (guard === undefined) {
    return getPage;
  }
  const parent = guard.parent?.(id);
  if (parent === undefined) {
    return (path) => requireFeature(guard.feature, path, () => getPage(path));
  }
  return (path) => requireFeatureBelow(
    guard.feature,
    path,
    () => getPage(parent),
    () => getPage(path),
  );
}
