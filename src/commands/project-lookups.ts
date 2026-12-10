import {
  defineCollectionCommand,
  emitRows,
  rowViewOf,
  type CollectionColumn,
  type CollectionRuntime,
  type ParsedOptions,
} from "../core/define.js";
import { flattenHalRecord } from "../core/hal.js";
import { embeddedElements } from "../core/paginate.js";
import {
  PROJECTS_COLLECTION,
  resolveProjectRef,
  withMovedRetry,
  WORKSPACES_COLLECTION,
} from "../context/projectref.js";
// project.ts imports this module, so only types are read from it.
import type { ProjectRegistrar } from "./project.js";

const AVAILABLE_PARENTS_PATH = `${PROJECTS_COLLECTION}/available_parent_projects`;

const PARENT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "IDENTIFIER", field: "identifier" },
  { title: "NAME", field: "name" },
  { title: "TYPE", field: "type" },
];

const ASSIGNEE_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "LOGIN", field: "login" },
];

type ScopeOptions = ParsedOptions & {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

/**
 * #103 Project lookups: `project assignees` and `project
 * available-parents`.
 */
export const registerProjectLookups: ProjectRegistrar = (project, runtime, helpers) => {
  // ---------------------------------------------------------------------------
  // project assignees: one GET (the instance ignores pageSize, live
  // 2026-12-10); the workspaces route first, the deprecated projects
  // route where an instance predates workspaces.

  project
    .command("assignees")
    .description("List the users a work package in this project may be assigned to")
    .argument("<reference>", "project, by id, identifier, or name")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ScopeOptions) => {
      runtime.setJsonMode(options.json === true);
      // An unknown --fields name is refused before any traffic.
      rowViewOf(ASSIGNEE_COLUMNS, options);
      const { getPage } = await helpers.connect(runtime, options);
      const hit = await resolveProjectRef(getPage, reference);
      const read = (collection: string) => async () => embeddedElements(
        await getPage(`${collection}/${String(hit.id)}/available_assignees`),
      );
      const elements = await withMovedRetry(read(WORKSPACES_COLLECTION), read(PROJECTS_COLLECTION));
      emitRows(runtime, ASSIGNEE_COLUMNS, elements.map((element) => flattenHalRecord(element)), options);
    });

  // ---------------------------------------------------------------------------
  // project available-parents: the listing's nextByOffset points at
  // /api/v3/projects and drops `of` (live 2026-12-10), so --all keeps
  // paging available_parent_projects (reroot). Portfolios and programs
  // stay: they are valid parents, marked by TYPE.

  const collectionRuntime: CollectionRuntime = {
    connect: async (options) => (await helpers.connect(runtime, {
      ...(typeof options.profile === "string" ? { profile: options.profile } : {}),
      ...(typeof options.project === "string" ? { project: options.project } : {}),
      json: options.json === true,
    })).getPage,
    write: runtime.write,
    writeErr: runtime.writeErr,
    setJsonMode: runtime.setJsonMode,
  };
  project.addCommand(defineCollectionCommand({
    name: "available-parents",
    description: "List the projects that may become the parent of a project",
    argument: null,
    projectHelp: "the existing project to find a new parent for; only an explicit flag counts, "
      + "never the profile's default project. Without it: the parents a new project may have",
    options: (command) => {
      command.option("--search <text>", "substring match over name and identifier");
    },
    scope: async (options, getPage) => typeof options.project === "string"
      ? String((await resolveProjectRef(getPage, options.project)).id)
      : "",
    path: (id) => id === "" ? AVAILABLE_PARENTS_PATH : `${AVAILABLE_PARENTS_PATH}?of=${id}`,
    filters: (options) => Promise.resolve(
      typeof options.search === "string" && options.search !== ""
        ? [{ name: "name_and_identifier", operator: "~", values: [options.search] }]
        : [],
    ),
    reroot: true,
    row: (element) => ({
      ...flattenHalRecord(element),
      type: (element as { _type?: unknown })._type ?? null,
    }),
    columns: PARENT_COLUMNS,
  }, collectionRuntime));
};
