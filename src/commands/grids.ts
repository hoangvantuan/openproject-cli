import { Command } from "commander";

import {
  defineCollectionCommand,
  readRecord,
  withRecordOptions,
  type CollectionColumn,
  type ParsedOptions,
  type RecordOptions,
} from "../core/define.js";
import { OpCliError, refuseCombined } from "../core/errors.js";
import type { WpFilter } from "../core/filters.js";
import { flattenHalRecord } from "../core/hal.js";
import { formatCell, renderTable } from "../output/table.js";
import { resolveProjectRef } from "../context/projectref.js";
import { requireIdForm } from "../context/resolve.js";
import type { GroupRegistrar } from "./wp.js";

const GRIDS_COLLECTION = "/api/v3/grids";

const GRID_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "SCOPE", field: "scope" },
  { title: "WIDGETS", field: "widgetCount" },
];

/**
 * The flat grid: the HAL flattening plus `scope`, the page the grid lays
 * out (`/my/page`, `/projects/<identifier>`, `/projects/<identifier>/boards`),
 * which the flattening drops because it names no API resource, and
 * `widgetCount`.
 */
function flattenGrid(element: unknown): Record<string, unknown> {
  const links = (element as { _links?: { scope?: { href?: unknown } } } | null)?._links;
  const flat = flattenHalRecord(element);
  const scope = links?.scope?.href;
  return {
    id: flat.id,
    name: flat.name ?? null,
    scope: typeof scope === "string" ? scope : null,
    widgetCount: Array.isArray(flat.widgets) ? flat.widgets.length : 0,
    ...flat,
  };
}

/**
 * One widget as a line: its identifier and the cells it covers. The API
 * counts rows and columns from 1 and gives the end as the first cell
 * after the widget, so the line shows the last covered cell instead.
 */
function widgetLine(widget: unknown): string {
  const w = widget as Record<string, unknown>;
  const span = (noun: string, start: unknown, end: unknown): string => {
    if (typeof start !== "number" || typeof end !== "number") {
      return `${noun}s ?`;
    }
    return end - 1 <= start ? `${noun} ${String(start)}` : `${noun}s ${String(start)}-${String(end - 1)}`;
  };
  return `${String(w.identifier)} (${span("row", w.startRow, w.endRow)}, ${span("column", w.startColumn, w.endColumn)})`;
}

/**
 * #105 `op-cli grid list|get`. Read-only by maintainer decision Q3
 * (2026-12-10): grids are page layouts of the web UI, and API v3's
 * create and update replace them for everyone who uses the page.
 */
export const registerGridGroup: GroupRegistrar = (program, runtime, helpers) => {
  const grid = new Command("grid")
    .description("Inspect grids, the widget layouts of My page, project overviews and boards (read-only)");

  // Only a --project typed on this command scopes the list: the filters
  // resolve it, so the profile is opened without it and the profile's
  // default project never counts.
  grid.addCommand(defineCollectionCommand({
    name: "list",
    description: "List the grids you can see: your My page, project overviews and boards",
    argument: null,
    path: () => GRIDS_COLLECTION,
    projectHelp: "only this project's overview grid, or its boards with --boards; "
      + "only an explicit flag counts, the profile default project does not",
    options: (command) => {
      command
        .option("--my-page", "only the grid of your My page")
        .option("--boards", "with --project: the project's boards instead of its overview");
    },
    validate: (options: ParsedOptions) => {
      refuseCombined(
        [
          options.myPage === true ? "--my-page" : undefined,
          typeof options.project === "string" ? "--project" : undefined,
        ],
        "pass --my-page for your My page or --project for one project's grids.",
      );
      if (options.boards === true && typeof options.project !== "string") {
        throw new OpCliError(
          "USAGE_ERROR",
          "--boards needs --project; boards belong to one project.",
          "pass --project <name-or-id> --boards.",
        );
      }
    },
    // The API's documented `page` filter answers 400 on 18.0.2; `scope`
    // works and takes the page path, which names the project by identifier.
    filters: async (options, getPage) => {
      const scopes: Array<WpFilter> = [];
      if (options.myPage === true) {
        scopes.push({ name: "scope", operator: "=", values: ["/my/page"] });
      } else if (typeof options.project === "string") {
        const { identifier } = await resolveProjectRef(getPage, options.project);
        const page = `/projects/${identifier}${options.boards === true ? "/boards" : ""}`;
        scopes.push({ name: "scope", operator: "=", values: [page] });
      }
      return scopes;
    },
    row: flattenGrid,
    columns: GRID_COLUMNS,
  }, {
    ...helpers.collectionRuntime,
    connect: (options) => helpers.collectionRuntime.connect({ ...options, project: undefined }),
  }));

  withRecordOptions(
    grid
      .command("get")
      .description("Show one grid: its page, size and widgets (positions as row and column cells, from 1)")
      .argument("<grid-id>", "grid id; grid names are optional and not unique"),
    "emit a flat JSON record",
  ).action(async (reference: string, options: RecordOptions) => {
    runtime.setJsonMode(options.json === true);
    requireIdForm(reference, "grid", "grids are addressed by their numeric id; run op-cli grid list to see them.");
    const { getPage } = await helpers.openConnection(runtime, options);
    const record = flattenGrid(await readRecord(
      getPage,
      `${GRIDS_COLLECTION}/${reference}`,
      `grid ${reference} does not exist or is not visible to you.`,
      "run op-cli grid list to see the grids you can open.",
    ));
    if (options.json === true) {
      helpers.renderRecord(runtime, options, record);
      return;
    }
    const fields = helpers.selectedFields(options.fields, record);
    const rows = fields.flatMap((field): Array<[string, string]> => {
      if (field !== "widgets" || !Array.isArray(record.widgets) || record.widgets.length === 0) {
        return [[field, formatCell(record[field])]];
      }
      return record.widgets.map((widget, index): [string, string] => [index === 0 ? field : "", widgetLine(widget)]);
    });
    runtime.write(renderTable(["FIELD", "VALUE"], rows));
  });

  if (grid.commands.length > 0) {
    program.addCommand(grid.copyInheritedSettings(program));
  }
};
