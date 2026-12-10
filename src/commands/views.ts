import { Command } from "commander";

import {
  defineCollectionCommand,
  readRecord,
  withRecordOptions,
  type CollectionColumn,
  type ParsedOptions,
  type RecordOptions,
} from "../core/define.js";
import { OpCliError, refuseCombined, unknownIfUnfinished, UNKNOWN_OUTCOME, writeFailure } from "../core/errors.js";
import { featureUnavailable, requireFeature, type Feature } from "../core/feature.js";
import type { WpFilter } from "../core/filters.js";
import { flattenHalLink, flattenHalRecord } from "../core/hal.js";
import { apiPostRaw } from "../core/http.js";
import { DEFAULT_PAGE_SIZE, halElements, withPageSize } from "../core/paginate.js";
import { liveSource } from "../context/principals.js";
import { resolveProjectRef } from "../context/projectref.js";
import { isIdForm, resolveName, type NamedEntry } from "../context/resolve.js";
import {
  addQueryScopeOptions,
  connectQuery,
  QUERIES_COLLECTION,
  refuseDefault,
  resolveSavedQuery,
  type QueryScopeOptions,
} from "./query.js";
import type { GroupRegistrar } from "./wp.js";

type GetPage = (path: string) => Promise<unknown>;

const VIEWS_COLLECTION = "/api/v3/views";

/** Views are long-standing Community API; a 404 on the root means an old instance. */
const VIEWS: Feature = { name: "Views", edition: "community" };

/**
 * The view kinds the instance knows, by their CLI name: the `_type` of
 * the record (and the `type` filter value), and the create endpoint for
 * the kinds API v3 can create. Live 2026-12-10 (18.0.2): the `type`
 * filter accepts all five classes and refuses unknown ones with 400.
 */
const VIEW_TYPES: ReadonlyArray<{
  readonly name: string;
  readonly className: string;
  readonly endpoint?: string;
  readonly feature?: Feature;
}> = [
  { name: "table", className: "Views::WorkPackagesTable", endpoint: "work_packages_table" },
  {
    name: "team-planner",
    className: "Views::TeamPlanner",
    endpoint: "team_planner",
    feature: { name: "Team planner", edition: "enterprise" },
  },
  { name: "calendar", className: "Views::WorkPackagesCalendar", endpoint: "work_packages_calendar" },
  { name: "gantt", className: "Views::Gantt" },
  { name: "bim", className: "Views::Bim" },
];

const LIST_TYPES = VIEW_TYPES.map((type) => type.name);
const CREATE_TYPES = VIEW_TYPES.filter((type) => type.endpoint !== undefined).map((type) => type.name);

function viewType(raw: unknown, flag: string, allowed: ReadonlyArray<string>): (typeof VIEW_TYPES)[number] {
  const type = VIEW_TYPES.find((candidate) => candidate.name === raw && allowed.includes(candidate.name));
  if (type === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${flag} "${String(raw)}" is not a view type. Valid values: ${allowed.join(", ")}.`,
      `pass one of ${allowed.join(", ")}.`,
    );
  }
  return type;
}

const VIEW_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "TYPE", field: "type" },
  { title: "PROJECT", field: "project" },
  { title: "PUBLIC", field: "public" },
  { title: "STARRED", field: "starred" },
];

/**
 * The flat view: the HAL flattening plus `type`, the CLI name of its
 * class (the class itself when the CLI does not know it), which the
 * flattening drops with `_type`.
 */
function flattenView(element: unknown): Record<string, unknown> {
  const className = (element as { _type?: unknown } | null)?._type;
  const known = VIEW_TYPES.find((type) => type.className === className);
  const flat = flattenHalRecord(element);
  return { id: flat.id, name: flat.name, type: known?.name ?? className ?? null, ...flat };
}

/** The views collection read: its 404 is the feature, not a record. */
function viewsGetter(getPage: GetPage): GetPage {
  return (path) => requireFeature(VIEWS, path, () => getPage(path));
}

const VIEW_HINT = "pass the exact name (case counts) or the id; op-cli view list shows them.";

/** A view by id, or by exact name over every visible view. */
async function readView(getPage: GetPage, raw: string): Promise<unknown> {
  if (isIdForm(raw)) {
    return readRecord(
      getPage,
      `${VIEWS_COLLECTION}/${raw}`,
      `view ${raw} does not exist or is not visible to you.`,
      "run op-cli view list to see the views you can open.",
    );
  }
  const byId = new Map<number, unknown>();
  const source = liveSource<number>("view", async () => {
    byId.clear();
    const entries: Array<NamedEntry<number>> = [];
    for await (const element of halElements<Record<string, unknown>>(
      viewsGetter(getPage),
      withPageSize(VIEWS_COLLECTION, DEFAULT_PAGE_SIZE),
    )) {
      if (typeof element.id !== "number" || typeof element.name !== "string") {
        continue;
      }
      byId.set(element.id, element);
      const project = flattenHalLink((element._links as Record<string, unknown> | undefined)?.project);
      entries.push({
        name: element.name,
        owner: project.id === null ? "global" : `project ${project.name ?? String(project.id)}`,
        value: element.id,
      });
    }
    return entries;
  }, VIEW_HINT);
  return byId.get(await resolveName(raw, source));
}

type CreateOptions = QueryScopeOptions & { readonly fields?: string; readonly type?: string };

/**
 * #105 `op-cli view list|get|create`. A view publishes a saved query as a
 * work package table, team planner or calendar; API v3 has no view
 * update or delete.
 */
export const registerViewGroup: GroupRegistrar = (program, runtime, helpers) => {
  const view = new Command("view")
    .description("Inspect and publish views: saved queries shown as a table, team planner, or calendar");

  // Only a --project typed on this command scopes the list: the filters
  // resolve it, so the profile is opened without it and the profile's
  // default project never counts.
  view.addCommand(defineCollectionCommand({
    name: "list",
    description: "List the views you can see, optionally of one project or one type",
    argument: null,
    path: () => VIEWS_COLLECTION,
    feature: { feature: VIEWS },
    projectHelp: "only views of this project; only an explicit flag counts, the profile default project does not",
    options: (command) => {
      command
        .option("--global", "only views whose query belongs to no project")
        .option("--type <type>", `only views of this type: ${LIST_TYPES.join(", ")}`);
    },
    validate: (options: ParsedOptions) => {
      refuseCombined(
        [
          typeof options.project === "string" ? "--project" : undefined,
          options.global === true ? "--global" : undefined,
        ],
        "pass --project for one project's views or --global for the views without a project.",
      );
      if (options.type !== undefined) {
        viewType(options.type, "--type", LIST_TYPES);
      }
    },
    filters: async (options, getPage) => {
      const filters: Array<WpFilter> = [];
      if (typeof options.project === "string") {
        const id = isIdForm(options.project)
          ? options.project
          : String((await resolveProjectRef(getPage, options.project)).id);
        filters.push({ name: "project", operator: "=", values: [id] });
      } else if (options.global === true) {
        filters.push({ name: "project", operator: "!*", values: [] });
      }
      if (options.type !== undefined) {
        filters.push({ name: "type", operator: "=", values: [viewType(options.type, "--type", LIST_TYPES).className] });
      }
      return filters;
    },
    row: flattenView,
    columns: VIEW_COLUMNS,
  }, {
    ...helpers.collectionRuntime,
    connect: (options) => helpers.collectionRuntime.connect({ ...options, project: undefined }),
  }));

  withRecordOptions(
    view
      .command("get")
      .description("Show one view: its type, query and project")
      .argument("<view>", "view id or exact name (view names are query names)"),
    "emit a flat JSON record",
  ).action(async (raw: string, options: RecordOptions) => {
    const { getPage } = await helpers.openConnection(runtime, options);
    helpers.renderRecord(runtime, options, flattenView(await readView(getPage, raw)));
  });

  addQueryScopeOptions(
    view
      .command("create")
      .description(
        "Publish one saved query as a view. API v3 has no view update or delete; "
          + "deleting the query removes its views",
      )
      .argument("<query>", "saved query id or exact name")
      .option(
        "--type <type>",
        `view type: ${CREATE_TYPES.join(", ")} (default table; team-planner is Enterprise only)`,
        "table",
      )
      .option("--json", "emit a flat JSON record")
      .option("--fields <list>", "comma-separated fields to show"),
  ).action(async (reference: string, options: CreateOptions) => {
    // JSON mode first so every refusal below is shaped for the caller.
    runtime.setJsonMode(options.json === true);
    const type = viewType(options.type, "--type", CREATE_TYPES);
    refuseDefault(reference);
    const connection = await connectQuery(runtime, options);
    const query = await resolveSavedQuery(connection, reference);
    const path = `${VIEWS_COLLECTION}/${String(type.endpoint)}`;
    const wording = {
      action: "create",
      unknown: UNKNOWN_OUTCOME,
      check: "run op-cli view list before repeating the command, so the view is not created twice.",
    };
    const { instanceUrl, apiKey } = connection.profile;
    const response = await unknownIfUnfinished(
      () => apiPostRaw(instanceUrl, apiKey, path, {
        _links: { query: { href: `${QUERIES_COLLECTION}/${String(query.id)}` } },
      }),
      wording,
    );
    if (response.status === 404) {
      // A missing query answers 422 (spec), so a 404 here is the view type.
      throw featureUnavailable(type.feature ?? VIEWS, path);
    }
    if (response.status >= 400) {
      throw writeFailure(response.status, response.body, wording);
    }
    const created = flattenView(response.body);
    helpers.renderRecord(
      runtime,
      options,
      created,
      `view ${String(created.id)} of query ${query.name ?? String(query.id)} was created`,
    );
  });

  if (view.commands.length > 0) {
    program.addCommand(view.copyInheritedSettings(program));
  }
};
