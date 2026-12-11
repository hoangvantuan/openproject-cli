import { emitRows, rowViewOf, type CollectionColumn } from "../core/define.js";
import { OpCliError } from "../core/errors.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiGet } from "../core/http.js";
import { DEFAULT_PAGE_SIZE, halElements, withPageSize } from "../core/paginate.js";
import { isIdForm } from "../context/resolve.js";
import { PROJECTS_COLLECTION, resolveProjectRef, type ProjectHit } from "../context/projectref.js";
import type { GroupRegistrar } from "./runtime.js";

const CATEGORIES_COLLECTION = "/api/v3/categories";

/** One table for every category listing, `project categories` included. */
export const CATEGORY_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
];

/** The categories a work package in this project may use. */
export function projectCategoriesPath(hit: ProjectHit): string {
  return hit.links?.categories ?? `${PROJECTS_COLLECTION}/${String(hit.id)}/categories`;
}

type Options = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

/**
 * The `category` group. API v3 has no category create, update, or delete
 * (categories are managed in the project settings UI), so the group only
 * reads. `project categories` stays as an alias of `category list`.
 */
export const registerCategoryGroup: GroupRegistrar = (program, runtime, helpers) => {
  const category = program
    .command("category")
    .description("Inspect work package categories (read-only: API v3 has no category writes)");

  category
    .command("list")
    .description("List the categories a work package in the project may use")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "the project whose categories to list (default: the profile project)")
    .action(async (options: Options) => {
      runtime.setJsonMode(options.json === true);
      rowViewOf(CATEGORY_COLUMNS, options);
      const profile = await helpers.openProfile(runtime, options);
      if (profile.project === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "category list needs a project; categories belong to one project.",
          "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
        );
      }
      const getPage = (path: string): Promise<unknown> =>
        apiGet(profile.instanceUrl, profile.apiKey, path);
      const hit = await resolveProjectRef(getPage, String(profile.project));
      const rows: Array<Record<string, unknown>> = [];
      for await (const element of halElements<unknown>(
        getPage,
        withPageSize(projectCategoriesPath(hit), DEFAULT_PAGE_SIZE),
      )) {
        rows.push(flattenHalRecord(element));
      }
      emitRows(helpers.collectionRuntime, CATEGORY_COLUMNS, rows, options);
    });

  category
    .command("get")
    .description("Show one category: its project and default assignee")
    .argument("<id>", "category id")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: Options) => {
      runtime.setJsonMode(options.json === true);
      if (!isIdForm(reference)) {
        throw new OpCliError(
          "USAGE_ERROR",
          `category "${reference}" is not an id.`,
          "categories are addressed by their numeric id; run op-cli category list to see them.",
        );
      }
      const profile = await helpers.openProfile(runtime, options);
      const record = flattenHalRecord(
        await apiGet(profile.instanceUrl, profile.apiKey, `${CATEGORIES_COLLECTION}/${reference}`),
      );
      helpers.renderRecord(runtime, options, record);
    });
};
