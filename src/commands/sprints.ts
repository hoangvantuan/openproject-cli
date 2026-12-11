import { emitRows, PAGED_JSON_HELP, rowViewOf, type CollectionColumn } from "../core/define.js";
import { OpCliError } from "../core/errors.js";
import { BACKLOGS, requireFeature } from "../core/feature.js";
import { filtersQuery } from "../core/filters.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiGet } from "../core/http.js";
import { allPageSize, halElements, parsePageSize, withPageSize } from "../core/paginate.js";
import { formatCell, renderTable } from "../output/table.js";
import { sprintStatusKey, type HalElement } from "../context/metadata.js";
import { isIdForm } from "../context/resolve.js";
import { SPRINT_COLUMNS } from "./project.js";
import type { GroupRegistrar } from "./runtime.js";

export const SPRINTS_COLLECTION = "/api/v3/sprints";

/** `project sprints` plus the project that defines each sprint. */
const SPRINT_LIST_COLUMNS: ReadonlyArray<CollectionColumn> = [
  ...SPRINT_COLUMNS,
  { title: "PROJECT", field: "definingWorkspace" },
];

type SprintOptions = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly limit?: string;
  readonly all?: boolean;
  readonly profile?: string;
  readonly project?: string;
};

/** The flat record, and the table row whose status is the urn tail, not the localized title. */
function sprintRows(element: unknown): { row: Record<string, unknown>; shown: Record<string, unknown> } {
  const row = flattenHalRecord(element);
  const status = sprintStatusKey(element as HalElement);
  return { row, shown: status === "" ? row : { ...row, status } };
}

/**
 * The `sprint` group (#90): every sprint the caller can see, or the ones a
 * project defines, and one sprint by id. `project sprints` stays: it lists
 * the sprints a project may use, shared ones included.
 */
export const registerSprintGroup: GroupRegistrar = (program, runtime, helpers) => {
  const sprint = program
    .command("sprint")
    .description("Inspect the sprints of the Backlogs module");

  sprint
    .command("list")
    .description("List visible sprints, or the ones a project defines")
    .option("--json", PAGED_JSON_HELP)
    .option("--fields <list>", "comma-separated columns to show")
    .option("--limit <n>", "maximum number of results to show")
    .option("--all", "fetch every page instead of one limited page")
    .option("--profile <name>", "use this profile for this command only")
    .option(
      "--project <name-or-id>",
      "only sprints defined in this project, not those shared into it "
        + "(default: the profile project; without one, every visible sprint; "
        + "project sprints lists the shared ones too)",
    )
    .action(async (options: SprintOptions) => {
      runtime.setJsonMode(options.json === true);
      // Flag misuse is refused before any traffic.
      const { view, pick } = rowViewOf(SPRINT_LIST_COLUMNS, options);
      const limit = parsePageSize(options.limit);
      const profile = await helpers.openProfile(runtime, options);
      const getPage = (path: string): Promise<unknown> =>
        apiGet(profile.instanceUrl, profile.apiKey, path);
      const basePath = profile.project === undefined
        ? SPRINTS_COLLECTION
        : `${SPRINTS_COLLECTION}?filters=${filtersQuery([
          { name: "definingWorkspace", operator: "=", values: [String(profile.project)] },
        ])}`;
      const read = async (): Promise<void> => {
        const startPath = withPageSize(
          basePath,
          options.all === true ? await allPageSize(getPage) : limit,
        );
        if (options.all === true) {
          const shown: Array<Record<string, unknown>> = [];
          for await (const element of halElements<unknown>(getPage, startPath)) {
            const { row, shown: cells } = sprintRows(element);
            if (options.json === true) {
              runtime.write(`${JSON.stringify(pick(row))}\n`);
            } else {
              shown.push(cells);
            }
          }
          if (options.json !== true) {
            runtime.write(renderTable(
              view.map((column) => column.title),
              shown.map((row) => view.map((column) => formatCell(row[column.field]))),
            ));
          }
          return;
        }
        const page = (await getPage(startPath)) as {
          total?: unknown;
          _embedded?: { elements?: readonly unknown[] };
        };
        const elements = page._embedded?.elements ?? [];
        const pairs = elements.map(sprintRows);
        emitRows(
          helpers.collectionRuntime,
          SPRINT_LIST_COLUMNS,
          pairs.map((pair) => options.json === true ? pair.row : pair.shown),
          options,
        );
        const total = typeof page.total === "number" ? page.total : elements.length;
        if (total > elements.length) {
          runtime.writeErr(
            `Showing ${String(elements.length)} of ${String(total)} sprints. `
              + "Pass --all to fetch every result.\n",
          );
        }
      };
      await requireFeature(BACKLOGS, SPRINTS_COLLECTION, read);
    });

  sprint
    .command("get")
    .description("Show one sprint")
    .argument("<id>", "sprint id")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: SprintOptions) => {
      runtime.setJsonMode(options.json === true);
      if (!isIdForm(reference)) {
        throw new OpCliError(
          "USAGE_ERROR",
          `sprint "${reference}" is not an id.`,
          "sprints are addressed by their numeric id; run op-cli sprint list to see them.",
        );
      }
      const profile = await helpers.openProfile(runtime, options);
      const element = await apiGet(
        profile.instanceUrl,
        profile.apiKey,
        `${SPRINTS_COLLECTION}/${reference}`,
      );
      const { row, shown } = sprintRows(element);
      helpers.renderRecord(runtime, options, options.json === true ? row : shown);
    });
};
