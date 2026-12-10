import type { Command } from "commander";

import {
  defineCollectionCommand,
  emitRows,
  rowViewOf,
  type CollectionColumn,
} from "../core/define.js";
import { OpCliError } from "../core/errors.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiGet } from "../core/http.js";
import { parsePageSize } from "../core/paginate.js";
import type { WpHelpers, WpRegistrar, WpRuntime } from "./wp.js";

const PRINCIPAL_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "TYPE", field: "type" },
];

const PROJECT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "IDENTIFIER", field: "identifier" },
  { title: "NAME", field: "name" },
];

const CANDIDATE_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "SUBJECT", field: "subject" },
  { title: "TYPE", field: "type" },
  { title: "STATUS", field: "status" },
  { title: "PROJECT", field: "project" },
];

/**
 * The relation types the candidates endpoint accepts. The same list as
 * `wp relate --type`; kept here so this module does not reach into wp.ts
 * while #83 moves the relation code into its own module.
 */
const RELATION_TYPES: ReadonlyArray<string> = [
  "relates", "duplicates", "duplicated", "blocks", "blocked", "precedes",
  "follows", "includes", "partof", "requires", "required",
];

/**
 * An assignable or watching principal: the whole flat record plus its
 * HAL `_type` (User, Group, PlaceholderUser) as `type`, which the
 * flattening drops and the listing needs to tell them apart.
 */
function principalRow(element: unknown): Record<string, unknown> {
  const record = flattenHalRecord(element);
  const kind = (element as { _type?: unknown } | null)?._type;
  return "type" in record || typeof kind !== "string" ? record : { ...record, type: kind };
}

function relationType(raw: string): string {
  const type = raw.trim().toLowerCase();
  if (!RELATION_TYPES.includes(type)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `relation type "${raw}" is not valid.`,
      `valid types: ${RELATION_TYPES.join(", ")}.`,
    );
  }
  return type;
}

type CandidateOptions = {
  type: string;
  search?: string;
  limit?: string;
  json?: boolean;
  fields?: string;
  profile?: string;
  project?: string;
};

/**
 * The top candidates the instance offers for a new relation: a search,
 * not a collection walk, so there is no --all. `--search` is the API's
 * id-or-subject shortcut, never raw filters (ADR-0001).
 */
async function relationCandidates(
  runtime: WpRuntime,
  helpers: WpHelpers,
  reference: string,
  options: CandidateOptions,
): Promise<void> {
  runtime.setJsonMode(options.json === true);
  helpers.requireWpId(reference);
  const type = relationType(options.type);
  rowViewOf(CANDIDATE_COLUMNS, options);
  const query = new URLSearchParams({ type });
  if (options.search !== undefined) {
    query.set("query", options.search);
  }
  if (options.limit !== undefined) {
    query.set("pageSize", String(parsePageSize(options.limit)));
  }
  const profile = await helpers.openProfile(runtime, options);
  const page = await apiGet(
    profile.instanceUrl,
    profile.apiKey,
    `/api/v3/work_packages/${reference}/available_relation_candidates?${query.toString()}`,
  ) as { total?: unknown; _embedded?: { elements?: readonly unknown[] } } | null;
  const rows = (page?._embedded?.elements ?? []).map((element) => flattenHalRecord(element));
  emitRows(runtime, CANDIDATE_COLUMNS, rows, options);
  // A search shows its top matches; the way to more is a narrower search.
  const total = typeof page?.total === "number" ? page.total : rows.length;
  if (total > rows.length) {
    runtime.writeErr(
      `Showing ${String(rows.length)} of ${String(total)} candidates. `
        + "Narrow with --search or raise --limit.\n",
    );
  }
}

/**
 * Who and where a work package can go: the principals it may be assigned
 * to or watched by, the projects it may move to, and the work packages a
 * new relation may point at.
 */
export const registerWpAvailableCommands: WpRegistrar = (
  wp: Command,
  runtime: WpRuntime,
  helpers: WpHelpers,
) => {
  wp.addCommand(defineCollectionCommand(
    {
      name: "available-assignees",
      description: "List the users and groups one work package can be assigned to",
      path: (id) => `/api/v3/work_packages/${id}/available_assignees`,
      row: principalRow,
      columns: PRINCIPAL_COLUMNS,
    },
    helpers.collectionRuntime,
  ));

  wp.addCommand(defineCollectionCommand(
    {
      name: "available-watchers",
      description: "List the users who can be added as watchers of one work package",
      path: (id) => `/api/v3/work_packages/${id}/available_watchers`,
      row: principalRow,
      columns: PRINCIPAL_COLUMNS,
    },
    helpers.collectionRuntime,
  ));

  wp.addCommand(defineCollectionCommand(
    {
      name: "available-projects",
      description: "List the projects one work package can be moved to",
      path: (id) => `/api/v3/work_packages/${id}/available_projects`,
      row: (element) => flattenHalRecord(element),
      columns: PROJECT_COLUMNS,
    },
    helpers.collectionRuntime,
  ));

  wp.command("relation-candidates")
    .description("Search the work packages a new relation from one work package can point at")
    .argument("<id>", "work package id")
    .option("--type <name>", `relation type: ${RELATION_TYPES.join(", ")}`, "relates")
    .option("--search <text>", "match candidates by id or subject")
    .option("--limit <n>", "maximum number of candidates (the instance default is 10)")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action((reference: string, options: CandidateOptions) =>
      relationCandidates(runtime, helpers, reference, options));
};
