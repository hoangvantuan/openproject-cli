/**
 * wp list and wp count: the filter flags (shared with query create and
 * update), their resolution, paging, and the list table.
 */

import { Option, type Command } from "commander";
import { OpCliError } from "../../core/errors.js";
import {
  buildWpFilters,
  filtersQuery,
  parseSort,
  sortByQuery,
  type WpFilter,
  type WpListFlags,
} from "../../core/filters.js";
import { PAGED_JSON_HELP } from "../../core/define.js";
import {
  BASELINE_HELP,
  baselineCell,
  baselineReader,
  baselineRecord,
  parseBaseline,
  withBaseline,
} from "../../core/baseline.js";
import { flattenHalRecord } from "../../core/hal.js";
import { apiGet } from "../../core/http.js";
import { allPageSize, halElements, parsePageSize, withPageSize } from "../../core/paginate.js";
import { isIdForm } from "../../context/resolve.js";
import { parseProjectOverride, type ActiveProfile } from "../../context/profile.js";
import { withMovedRetry } from "../../context/projectref.js";
import { readStoredMetadata } from "../../context/metadata.js";
import { formatCell, renderTable } from "../../output/table.js";
import { collectValue, type WpRuntime } from "../runtime.js";
import type {
  WorkPackagePage} from "./sources.js";
import {
  instanceSource,
  backlogSource,
  resolveValues,
  resolveUserValues,
  searchParentByName,
  versionFieldsByType,
  categorySource,
  versionSource,
} from "./sources.js";

// The list table is fixed: these are the columns an agent scans first.
export const LIST_COLUMNS: ReadonlyArray<{ readonly title: string; readonly field: string }> = [
  { title: "ID", field: "id" },
  { title: "SUBJECT", field: "subject" },
  { title: "TYPE", field: "type" },
  { title: "STATUS", field: "status" },
  { title: "PRIORITY", field: "priority" },
  { title: "ASSIGNEE", field: "assignee" },
  { title: "UPDATED", field: "updatedAt" },
];

export interface FilterFlagOptions {
  readonly status?: Array<string>;
  readonly type?: Array<string>;
  readonly assignee?: Array<string>;
  readonly accountable?: Array<string>;
  readonly author?: Array<string>;
  readonly watcher?: Array<string>;
  readonly version?: Array<string>;
  readonly observedIn?: Array<string>;
  readonly category?: Array<string>;
  readonly sprint?: Array<string>;
  readonly bucket?: Array<string>;
  readonly backlogInbox?: boolean;
  readonly priority?: Array<string>;
  readonly parent?: Array<string>;
  readonly updatedAfter?: string;
  readonly createdAfter?: string;
  readonly dueBefore?: string;
  readonly dueAfter?: string;
  readonly overdue?: boolean;
  readonly search?: string;
  readonly id?: Array<string>;
  readonly includeSubprojects?: boolean;
  readonly open?: boolean;
  readonly closed?: boolean;
  readonly profile?: string;
  readonly project?: string;
}

/**
 * Attach the shared filter surface of `wp list` and `wp count`. Both
 * commands accept exactly the same flags; repeating a value flag ORs.
 */
export function addFilterFlags(command: Command, withScope = true): Command {
  const filters = command
    .option("--status <name>", "status name or id; repeat to OR values", collectValue, [])
    .option("--type <name>", "type name or id; repeat to OR values", collectValue, [])
    .option("--assignee <name>", "user name, id, or me; repeat to OR values", collectValue, [])
    .option(
      "--accountable <name>",
      "Accountable (API field responsible): user name, id, or me; repeat to OR values",
      collectValue,
      [],
    )
    .option("--author <name>", "user name, id, or me; repeat to OR values", collectValue, [])
    .option(
      "--watcher <name>",
      "user name, id, or me, watching the work package; repeat to OR values",
      collectValue,
      [],
    )
    .option("--version <name>", "version name or id; repeat to OR values", collectValue, [])
    .option(
      "--observed-in <name>",
      "observed-in version name or id; repeat to OR values",
      collectValue,
      [],
    )
    .option("--category <name>", "category name or id; repeat to OR values", collectValue, [])
    .option("--sprint <name>", "sprint name or id; repeat to OR values", collectValue, [])
    .option("--bucket <name>", "backlog bucket name or id; repeat to OR values", collectValue, [])
    .option(
      "--backlog-inbox",
      "only work packages in the backlog inbox: in neither a sprint nor a backlog bucket",
    )
    .option("--priority <name>", "priority name or id; repeat to OR values", collectValue, [])
    .option("--parent <reference>", "parent work package id or exact subject", collectValue, [])
    .option(
      "--updated-after <value>",
      "today, yesterday, days back such as 7d, or YYYY-MM-DD",
    )
    .option(
      "--created-after <value>",
      "only work packages created since; same date forms as --updated-after",
    )
    .option(
      "--due-before <date>",
      "due on or before this date: YYYY-MM-DD, today, yesterday, or Nd; "
        + "today/yesterday/Nd count back from today, only YYYY-MM-DD reaches the future",
    )
    .option("--due-after <date>", "due on or after this date; same date forms as --due-before")
    .option("--overdue", "open work packages whose due date is before today")
    .option("--search <text>", "substring matched against work package subjects")
    .option("--id <id>", "work package id; repeat to OR values", collectValue, [])
    .option(
      "--include-subprojects",
      "include subprojects in a --project listing (the default; an instance setting may change what a project clause covers)",
    )
    .option(
      "--no-include-subprojects",
      "only the project's own work packages, not its subprojects' (needs a project)",
    )
    .option("--open", "shorthand for every open status")
    .option("--closed", "shorthand for every closed status");
  return withScope
    ? filters
      .option("--profile <name>", "use this profile for this command only")
      .option("--project <name-or-id>", "override the profile default project")
    : filters;
}

/** Normalise --id values ("12" or "#12") to digit strings. */
function parseIdValues(raw: ReadonlyArray<string>): Array<string> {
  return raw.map((value) => {
    const id = value.trim().replace(/^#/, "");
    if (!/^[1-9]\d*$/.test(id)) {
      throw new OpCliError(
        "USAGE_ERROR",
        `"${value}" is not a work package id.`,
        "--id takes a positive number such as 1234 or #1234.",
      );
    }
    return id;
  });
}

export function rawListFlags(options: FilterFlagOptions): WpListFlags {
  return {
    statuses: options.status,
    types: options.type,
    assignees: options.assignee,
    accountables: options.accountable,
    authors: options.author,
    watchers: options.watcher,
    versions: options.version,
    observedIn: options.observedIn,
    categories: options.category,
    sprints: options.sprint,
    buckets: options.bucket,
    backlogInbox: options.backlogInbox,
    priorities: options.priority,
    parents: options.parent,
    updatedAfter: options.updatedAfter,
    createdAfter: options.createdAfter,
    dueBefore: options.dueBefore,
    dueAfter: options.dueAfter,
    overdue: options.overdue,
    search: options.search,
    ids: parseIdValues(options.id ?? []),
    open: options.open,
    closed: options.closed,
  };
}

async function resolveParents(
  profile: ActiveProfile,
  raws: ReadonlyArray<string>,
): Promise<Array<string>> {
  const ids: Array<string> = [];
  for (const raw of raws) {
    if (ids.includes(raw)) {
      continue;
    }
    ids.push(isIdForm(raw) ? raw : String(await searchParentByName(profile, raw)));
  }
  return ids;
}

export async function resolveListFlags(
  runtime: WpRuntime,
  profile: ActiveProfile,
  options: FilterFlagOptions,
): Promise<WpListFlags> {
  const flags: {
    project?: string;
    statuses?: Array<string>;
    types?: Array<string>;
    assignees?: Array<string>;
    accountables?: Array<string>;
    authors?: Array<string>;
    watchers?: Array<string>;
    versions?: Array<string>;
    observedIn?: Array<string>;
    categories?: Array<string>;
    sprints?: Array<string>;
    buckets?: Array<string>;
    priorities?: Array<string>;
    parents?: Array<string>;
    updatedAfter?: string;
    createdAfter?: string;
    dueBefore?: string;
    dueAfter?: string;
    search?: string;
  } = {};
  // The project in context scopes the listing itself, not just the
  // vocabularies resolved below; without it every listing is
  // instance-wide (#19).
  if (profile.project !== undefined) {
    flags.project = String(profile.project);
  }
  const status = options.status ?? [];
  if (status.length > 0) {
    flags.statuses = await resolveValues(
      status,
      instanceSource(runtime, profile, "status", (metadata) =>
        metadata.statuses.map((entry) => ({
          name: entry.name,
          owner: "Status",
          value: entry.id,
        })),
      ),
    );
  }
  const type = options.type ?? [];
  if (type.length > 0) {
    flags.types = await resolveValues(
      type,
      instanceSource(runtime, profile, "type", (metadata) =>
        metadata.types.map((entry) => ({
          name: entry.name,
          owner: "Type",
          value: entry.id,
        })),
      ),
    );
  }
  const assignee = options.assignee ?? [];
  if (assignee.length > 0) {
    flags.assignees = await resolveUserValues(runtime, profile, "assignee", assignee);
  }
  const accountable = options.accountable ?? [];
  if (accountable.length > 0) {
    flags.accountables = await resolveUserValues(runtime, profile, "accountable", accountable);
  }
  const author = options.author ?? [];
  if (author.length > 0) {
    flags.authors = await resolveUserValues(runtime, profile, "author", author);
  }
  const watcher = options.watcher ?? [];
  if (watcher.length > 0) {
    flags.watchers = await resolveUserValues(runtime, profile, "watcher", watcher);
  }
  const version = options.version ?? [];
  if (version.length > 0) {
    flags.versions = await resolveValues(
      version,
      versionSource(runtime, profile, "version"),
    );
  }
  const observedIn = options.observedIn ?? [];
  if (observedIn.length > 0) {
    if (profile.project !== undefined) {
      // A filter spans the whole project: the field is there when any type has it.
      const byType = await versionFieldsByType(runtime, profile, undefined, undefined, undefined);
      if (!Object.values(byType).some((fields) => fields.observedInVersions !== undefined)) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--observed-in is not available in this project.",
          "its work package schema has no observedInVersions field.",
        );
      }
    }
    flags.observedIn = await resolveValues(
      observedIn,
      versionSource(runtime, profile, "observed-in"),
    );
  }
  const category = options.category ?? [];
  if (category.length > 0) {
    flags.categories = await resolveValues(
      category,
      categorySource(runtime, profile),
    );
  }
  const sprint = options.sprint ?? [];
  if (sprint.length > 0) {
    flags.sprints = await resolveValues(sprint, backlogSource(runtime, profile, "sprint"));
  }
  const bucket = options.bucket ?? [];
  if (bucket.length > 0) {
    flags.buckets = await resolveValues(bucket, backlogSource(runtime, profile, "bucket"));
  }
  const priority = options.priority ?? [];
  if (priority.length > 0) {
    flags.priorities = await resolveValues(
      priority,
      instanceSource(runtime, profile, "priority", (metadata) =>
        metadata.priorities.map((entry) => ({
          name: entry.name,
          owner: "Priority",
          value: entry.id,
        })),
      ),
    );
  }
  const parent = options.parent ?? [];
  if (parent.length > 0) {
    flags.parents = await resolveParents(profile, parent);
  }
  if (options.updatedAfter !== undefined && options.updatedAfter !== "") {
    flags.updatedAfter = options.updatedAfter;
  }
  if (options.createdAfter !== undefined && options.createdAfter !== "") {
    flags.createdAfter = options.createdAfter;
  }
  if (options.dueBefore !== undefined && options.dueBefore !== "") {
    flags.dueBefore = options.dueBefore;
  }
  if (options.dueAfter !== undefined && options.dueAfter !== "") {
    flags.dueAfter = options.dueAfter;
  }
  if (options.search !== undefined && options.search !== "") {
    flags.search = options.search;
  }
  return {
    ...flags,
    ids: parseIdValues(options.id ?? []),
    includeSubprojects: options.includeSubprojects,
    open: options.open,
    closed: options.closed,
    overdue: options.overdue,
    backlogInbox: options.backlogInbox,
  };
}

/**
 * `subprojectId` is only valid on the project's own collection: the global
 * endpoint answers 500, so --no-include-subprojects reads from there.
 * `ownCollection` is that collection's path, see ownCollectionOf.
 */
export function workPackagesPath(
  filters: ReadonlyArray<WpFilter>,
  sort: ReadonlyArray<[string, string]> = [],
  ownCollection?: string,
  baseline?: string,
): string {
  const sortBy = sort.length > 0 ? `&sortBy=${sortByQuery(sort)}` : "";
  const collection = ownCollection ?? "/api/v3/work_packages";
  const path = `${collection}?filters=${filtersQuery(filters)}${sortBy}`;
  return baseline === undefined ? path : withBaseline(path, baseline);
}

/** The project's own work package collection: where to read, and where to fall back. */
interface OwnCollection {
  readonly path: string;
  /** Set when `path` came from a stored link, which may have gone stale. */
  readonly fallback?: string;
}

/**
 * The project's own work package collection, when subprojects are
 * excluded: the stored `workPackages` link of that project (#57), else the
 * projects path. Reads the local store only; no request is made to find a
 * link. A stored link can go stale, so it carries the projects path as the
 * fallback for readOwnPages.
 */
async function ownCollectionOf(
  runtime: WpRuntime,
  profile: ActiveProfile,
  flags: WpListFlags,
): Promise<OwnCollection | undefined> {
  if (flags.includeSubprojects !== false || flags.project === undefined) {
    return undefined;
  }
  const stored = await readStoredMetadata(runtime.env, profile);
  const id = Number(flags.project);
  const linked = stored?.projectScoped?.[flags.project]?.links?.work_packages
    ?? (stored?.project?.id === id ? stored.project.links?.work_packages : undefined);
  const projectsPath = `/api/v3/projects/${encodeURIComponent(flags.project)}/work_packages`;
  // The collection takes the filters as its query, so a link that already
  // carries one cannot be extended.
  return linked !== undefined && !linked.includes("?")
    ? { path: linked, fallback: projectsPath }
    : { path: projectsPath };
}

/**
 * A page reader for a listing that starts on a stored link: when that
 * first page answers NOT_FOUND the link is stale, and the same listing is
 * read once from the projects path instead. Later pages follow whichever
 * collection answered.
 */
function readOwnPages(
  getPage: (path: string) => Promise<unknown>,
  startPath: string,
  fallbackStartPath: string | undefined,
): (path: string) => Promise<unknown> {
  if (fallbackStartPath === undefined) {
    return getPage;
  }
  return (path) =>
    path === startPath
      ? withMovedRetry(() => getPage(path), () => getPage(fallbackStartPath))
      : getPage(path);
}

/** The list table; a baseline listing adds a BASELINE column (#114). */
function renderWorkPackages(
  records: ReadonlyArray<Record<string, unknown>>,
  withBaselineColumn = false,
): string {
  const baseline = withBaselineColumn ? ["BASELINE"] : [];
  return renderTable(
    [...LIST_COLUMNS.map((column) => column.title), ...baseline],
    records.map((record) => [
      ...LIST_COLUMNS.map((column) => formatCell(record[column.field])),
      ...(withBaselineColumn ? [baselineCell(record)] : []),
    ]),
  );
}

/** wp list, wp count */
export function registerWpListCommands(wp: Command, runtime: WpRuntime): void {
  addFilterFlags(
    wp.command("list")
      .description("List work packages by name-resolved filters")
      .option("--json", PAGED_JSON_HELP)
      .option(
        "--sort <field[:asc|desc]>",
        "sort by updatedAt, createdAt, dueDate, startDate, priority, status, id or subject; "
          + "repeat for tie-breakers; the direction defaults to asc",
        collectValue,
        [],
      )
      .option("--limit <n>", "maximum number of results to show")
      .option("--all", "fetch every page instead of one limited page")
      .option("--baseline <when>", BASELINE_HELP),
  ).action(async (
    options: FilterFlagOptions & {
      json?: boolean;
      limit?: string;
      all?: boolean;
      sort?: Array<string>;
      baseline?: string;
    },
  ) => {
    runtime.setJsonMode(options.json === true);
    // Refuse impossible flag combinations before any traffic or resolution.
    buildWpFilters(rawListFlags(options), new Date());
    const sort = parseSort(options.sort ?? []);
    const baseline = parseBaseline(options.baseline, new Date());
    const toRecord = baseline === undefined ? flattenHalRecord : baselineRecord;
    const profile = await runtime.resolve({
      profile: options.profile,
      project: parseProjectOverride(options.project),
    });
    const now = new Date();
    const limit = parsePageSize(options.limit);
    const resolved = await resolveListFlags(runtime, profile, options);
    const filters = buildWpFilters(resolved, now);
    const getPage = (path: string): Promise<unknown> =>
      apiGet(profile.instanceUrl, profile.apiKey, path);
    // --all sizes pages by the instance's advertised maximum; --limit
    // only ever sizes the single non-all page.
    const own = await ownCollectionOf(runtime, profile, resolved);
    const pageSize = options.all === true ? await allPageSize(getPage) : limit;
    const startPath = withPageSize(workPackagesPath(filters, sort, own?.path, baseline), pageSize);
    const ownPages = readOwnPages(
      getPage,
      startPath,
      own?.fallback === undefined
        ? undefined
        : withPageSize(workPackagesPath(filters, sort, own.fallback, baseline), pageSize),
    );
    // Outermost, so a stale stored link still falls back before a refusal
    // is worded as a missing feature.
    const readPage = baseline === undefined ? ownPages : baselineReader(ownPages, getPage);
    const baselineColumn = baseline !== undefined;

    if (options.all === true) {
      const rows: Array<Record<string, unknown>> = [];
      for await (const element of halElements<unknown>(readPage, startPath)) {
        const record = toRecord(element);
        if (options.json === true) {
          runtime.write(`${JSON.stringify(record)}\n`);
        } else {
          rows.push(record);
        }
      }
      if (options.json !== true) {
        runtime.write(renderWorkPackages(rows, baselineColumn));
      }
      return;
    }

    const page = (await readPage(startPath)) as WorkPackagePage;
    const records = (page._embedded?.elements ?? []).map((element) => toRecord(element));
    if (options.json === true) {
      runtime.write(`${JSON.stringify(records)}\n`);
    } else {
      runtime.write(renderWorkPackages(records, baselineColumn));
    }
    const total = typeof page.total === "number" ? page.total : records.length;
    if (total > records.length) {
      runtime.writeErr(
        `Showing ${records.length} of ${total} work packages. `
          + "Pass --all to fetch every result.\n",
      );
    }
  });

  addFilterFlags(
    wp.command("count")
      .description("Count work packages matching the filters")
      .addOption(new Option("--sort <field>").hideHelp()),
  ).action(
    async (options: FilterFlagOptions & { sort?: string }) => {
      if (options.sort !== undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "wp count does not take --sort.",
          "a count has no order; use wp list --sort <field> instead.",
        );
      }
      buildWpFilters(rawListFlags(options), new Date());
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      const resolved = await resolveListFlags(runtime, profile, options);
      const filters = buildWpFilters(resolved, new Date());
      const own = await ownCollectionOf(runtime, profile, resolved);
      const countPath = `${workPackagesPath(filters, [], own?.path)}&pageSize=1`;
      const body = (await readOwnPages(
        (path) => apiGet(profile.instanceUrl, profile.apiKey, path),
        countPath,
        own?.fallback === undefined
          ? undefined
          : `${workPackagesPath(filters, [], own.fallback)}&pageSize=1`,
      )(countPath)) as WorkPackagePage;
      if (typeof body.total !== "number") {
        throw new OpCliError(
          "API_ERROR",
          "the response carried no total.",
          "check the instance version with op-cli doctor.",
        );
      }
      runtime.write(`${String(body.total)}\n`);
    },
  );
}
