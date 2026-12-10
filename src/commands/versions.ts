import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { emitRows, rowViewOf, type CollectionColumn } from "../core/define.js";
import {
  OpCliError,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { filtersQuery } from "../core/filters.js";
import { flattenHalRecord, toFormattable } from "../core/hal.js";
import {
  apiDeleteRaw,
  apiGet,
  apiPatchRaw,
  apiPostRaw,
  type RawWriteResponse,
} from "../core/http.js";
import { DEFAULT_PAGE_SIZE, halElements, withPageSize } from "../core/paginate.js";
import { plural } from "../core/plural.js";
import { readDate } from "../core/scalars.js";
import { isIdForm } from "../context/resolve.js";
import type { ActiveProfile } from "../context/profile.js";
import {
  PROJECTS_COLLECTION,
  resolveProjectRef,
  withMovedRetry,
  type ProjectHit,
} from "../context/projectref.js";
import type { GroupRegistrar } from "./wp.js";

export const VERSIONS_COLLECTION = "/api/v3/versions";
const AVAILABLE_PROJECTS = `${VERSIONS_COLLECTION}/available_projects`;
const VERSION_STATUSES = ["open", "locked", "closed"] as const;
const VERSION_SHARINGS = ["none", "descendants", "hierarchy", "tree", "system"] as const;

/** One table for every version listing, `project versions` included. */
export const VERSION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "STATUS", field: "status" },
  { title: "SHARING", field: "sharing" },
  { title: "START", field: "startDate" },
  { title: "END", field: "endDate" },
  { title: "PROJECT", field: "definingProject" },
];

/** The projects a version is used in, or may be created in. */
const VERSION_PROJECT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "IDENTIFIER", field: "identifier" },
  { title: "NAME", field: "name" },
];

/** The versions a work package in this project may use (shared ones included). */
export function projectVersionsPath(hit: ProjectHit): string {
  return hit.links?.versions ?? `${PROJECTS_COLLECTION}/${String(hit.id)}/versions`;
}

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

/** A date flag where "" clears the stored date. */
function readClearableDate(raw: string | undefined, flag: string): string | undefined {
  return raw === undefined || raw === "" ? raw : readDate(raw, flag);
}

/** The attribute flags `version create` and `version update` share. */
export interface VersionAttributeFlags {
  readonly description?: string;
  readonly status?: string;
  readonly sharing?: string;
  readonly start?: string;
  readonly end?: string;
}

/**
 * The write payload of the attribute flags, validated before any traffic:
 * only the flags given travel; "" clears a description or date.
 */
export function versionAttributes(flags: VersionAttributeFlags): Record<string, unknown> {
  const status = readChoice(flags.status, "--status", VERSION_STATUSES);
  const sharing = readChoice(flags.sharing, "--sharing", VERSION_SHARINGS);
  const start = readClearableDate(flags.start, "--start");
  const end = readClearableDate(flags.end, "--end");
  if (start !== undefined && end !== undefined && start !== "" && end !== "" && start > end) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--start ${start} is after --end ${end}.`,
      "give a start date on or before the end date.",
    );
  }
  const payload: Record<string, unknown> = {};
  if (status !== undefined) {
    payload.status = status;
  }
  if (flags.description !== undefined) {
    payload.description = toFormattable(flags.description);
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
  return payload;
}

/** A version name: trimmed, and never empty. */
export function readVersionName(name: string, flag = "<name>"): string {
  if (name.trim() === "") {
    throw new OpCliError(
      "USAGE_ERROR",
      "the version name is empty.",
      `give the version a non-empty ${flag}.`,
    );
  }
  return name.trim();
}

/**
 * The full create payload, validated before any traffic: a name, status
 * open unless given, and the attribute flags. The defining project link
 * joins once the project is known.
 */
export function versionCreatePayload(
  name: string,
  flags: VersionAttributeFlags,
): Record<string, unknown> {
  const trimmed = readVersionName(name);
  return { name: trimmed, status: "open", ...versionAttributes(flags) };
}

function requireVersionId(reference: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `version "${reference}" is not an id.`,
      "versions are addressed by their numeric id; run op-cli version list to see them.",
    );
  }
}

/** A write that never retries: a 5xx or an unfinished request is an unknown outcome. */
async function versionWrite(
  attempt: () => Promise<RawWriteResponse>,
  wording: WriteWording,
): Promise<unknown> {
  const response = await unknownIfUnfinished(attempt, wording);
  if (response.status < 400) {
    return response.body;
  }
  throw writeFailure(response.status, response.body, wording);
}

const UNKNOWN = "whether it was applied is unknown";

/**
 * POST one version and return the created record: the shared tail of
 * `version create` and its alias `project version create`. `check` names
 * the read to run before repeating after an unknown outcome.
 */
export async function postVersion(
  profile: ActiveProfile,
  projectId: number,
  payload: Record<string, unknown>,
  check: string,
): Promise<Record<string, unknown>> {
  const body = await versionWrite(
    () => apiPostRaw(profile.instanceUrl, profile.apiKey, VERSIONS_COLLECTION, {
      ...payload,
      _links: { definingProject: { href: `${PROJECTS_COLLECTION}/${String(projectId)}` } },
    }),
    { action: "create", unknown: UNKNOWN, check },
  );
  return flattenHalRecord(body);
}

/** The `done` prefix of a create: a bad --fields must not invite a second create. */
export function versionCreated(record: Record<string, unknown>): string {
  return `version ${String(record.id)} was created`;
}

type ListOptions = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

type AttributeOptions = VersionAttributeFlags & ListOptions & { readonly name?: string };

const DESCRIPTION_HELP = 'markdown description; "" stores an empty one';
const SHARING_HELP = "none, descendants, hierarchy, tree, or system";

/** Every element of a possibly paged collection, flattened. */
async function flatElements(
  getPage: (path: string) => Promise<unknown>,
  path: string,
  root?: string,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  const start = withPageSize(path, DEFAULT_PAGE_SIZE);
  for await (const element of halElements<unknown>(getPage, start, root)) {
    rows.push(flattenHalRecord(element));
  }
  return rows;
}

/**
 * The `version` group (maintainer decision Q2, 2026-12-10): two-tier
 * commands over API v3 versions. `project versions` and `project version
 * create` stay as aliases until 1.0 and share this module's code.
 */
export const registerVersionGroup: GroupRegistrar = (program, runtime, helpers) => {
  const version = program
    .command("version")
    .description("Inspect and manage the versions work packages are planned for");

  const open = async (options: ListOptions): Promise<{
    profile: ActiveProfile;
    getPage: (path: string) => Promise<unknown>;
  }> => {
    const profile = await helpers.openProfile(runtime, options);
    return {
      profile,
      getPage: (path) => apiGet(profile.instanceUrl, profile.apiKey, path),
    };
  };

  const withScope = (command: Command, projectHelp: string): Command => command
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", projectHelp);

  withScope(
    version
      .command("list")
      .description("List versions: those a project may use, or every version visible")
      .option("--sharing <mode>", `only versions shared this way: ${SHARING_HELP}`),
    "list the versions this project may use (default: the profile project; without one, every visible version)",
  ).action(async (options: ListOptions & { sharing?: string }) => {
    runtime.setJsonMode(options.json === true);
    // Misuse is refused before any traffic.
    rowViewOf(VERSION_COLUMNS, options);
    const sharing = readChoice(options.sharing, "--sharing", VERSION_SHARINGS);
    const { profile, getPage } = await open(options);
    let path = VERSIONS_COLLECTION;
    if (profile.project !== undefined) {
      path = projectVersionsPath(await resolveProjectRef(getPage, String(profile.project)));
    }
    const rows = await flatElements(getPage, path);
    emitRows(
      helpers.collectionRuntime,
      VERSION_COLUMNS,
      sharing === undefined ? rows : rows.filter((row) => row.sharing === sharing),
      options,
    );
  });

  version
    .command("get")
    .description("Show one version")
    .argument("<id>", "version id")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ListOptions) => {
      runtime.setJsonMode(options.json === true);
      requireVersionId(reference);
      const { getPage } = await open(options);
      const record = flattenHalRecord(await getPage(`${VERSIONS_COLLECTION}/${reference}`));
      helpers.renderRecord(runtime, options, record);
    });

  version
    .command("create")
    .description("Create one version in the project named by --project")
    .argument("<name>", "name of the new version")
    .option("--description <text>", DESCRIPTION_HELP)
    .option("--status <status>", "open, locked, or closed (default open)")
    .option("--sharing <mode>", `${SHARING_HELP} (instance default if omitted)`)
    .option("--start <date>", 'start date YYYY-MM-DD; "" leaves it empty')
    .option("--end <date>", 'end date YYYY-MM-DD; "" leaves it empty')
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "the project that defines the version (default: the profile project)")
    .action(async (name: string, options: AttributeOptions) => {
      runtime.setJsonMode(options.json === true);
      const payload = versionCreatePayload(name, options);
      const { profile } = await open(options);
      if (profile.project === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "version create needs a project to define the version in.",
          "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
        );
      }
      const created = await postVersion(
        profile,
        profile.project,
        payload,
        `run op-cli version list --project ${String(profile.project)} before repeating `
          + "the command, so the version is not created twice.",
      );
      helpers.renderRecord(runtime, options, created, versionCreated(created));
    });

  version
    .command("update")
    .description("Change the name, description, status, sharing, or dates of one version")
    .argument("<id>", "version id")
    .option("--name <name>", "new name")
    .option("--description <text>", DESCRIPTION_HELP)
    .option("--status <status>", "open, locked, or closed")
    .option("--sharing <mode>", SHARING_HELP)
    .option("--start <date>", 'start date YYYY-MM-DD; "" clears it')
    .option("--end <date>", 'end date YYYY-MM-DD; "" clears it')
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: AttributeOptions) => {
      runtime.setJsonMode(options.json === true);
      requireVersionId(reference);
      const payload = {
        ...(options.name === undefined ? {} : { name: readVersionName(options.name, "--name") }),
        ...versionAttributes(options),
      };
      if (Object.keys(payload).length === 0) {
        throw new OpCliError(
          "USAGE_ERROR",
          "version update needs at least one change.",
          "pass --name, --description, --status, --sharing, --start, or --end.",
        );
      }
      const { profile } = await open(options);
      // Versions carry no lockVersion: a plain PATCH of the given fields.
      const body = await versionWrite(
        () => apiPatchRaw(
          profile.instanceUrl,
          profile.apiKey,
          `${VERSIONS_COLLECTION}/${reference}`,
          payload,
        ),
        {
          action: "update",
          unknown: UNKNOWN,
          check: `run op-cli version get ${reference} to see the stored values before repeating the command.`,
        },
      );
      helpers.renderRecord(
        runtime,
        options,
        flattenHalRecord(body),
        `version ${reference} was updated`,
      );
    });

  confirmationOptions(
    version
      .command("delete")
      .description("Delete one version no work package uses, after explicit confirmation")
      .argument("<id>", "version id"),
    "yes",
  )
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ConfirmationFlags & ListOptions) => {
      requireVersionId(reference);
      const { profile, getPage } = await open(options);
      // Without --yes the only traffic is the version read and the count
      // of work packages using it (the instance refuses to delete a version
      // in use, whatever the spec says); nothing is written.
      const record = flattenHalRecord(await getPage(`${VERSIONS_COLLECTION}/${reference}`));
      const name = typeof record.name === "string" ? record.name : reference;
      const target = `version ${name} (${reference})`;
      const used = await workPackagesUsing(getPage, reference);
      requireConfirmation(options, {
        command: "version delete",
        tier: "yes",
        target,
        ...(used !== undefined && used > 0
          ? {
            preview: `Version ${name} is set on ${plural(used, "work package", "work packages")}; `
              + "OpenProject refuses to delete a version work packages still use.",
          }
          : {}),
      });
      try {
        await versionWrite(
          () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${VERSIONS_COLLECTION}/${reference}`),
          {
            action: "delete",
            unknown: UNKNOWN,
            check: `run op-cli version get ${reference} to see whether the version still exists.`,
          },
        );
      } catch (error) {
        // A version in use is refused (422); the repair is to move its
        // work packages off it, not to change the delete.
        if (error instanceof OpCliError && error.code === "API_ERROR" && used !== undefined && used > 0) {
          throw new OpCliError(
            "API_ERROR",
            error.message,
            `move the work packages off version ${reference} first `
              + `(op-cli wp list --version ${reference} lists them), then repeat the command.`,
          );
        }
        throw error;
      }
      runtime.write(`Deleted ${target}.\n`);
    });

  const listProjects = async (
    options: ListOptions,
    read: (getPage: (path: string) => Promise<unknown>) => Promise<Array<Record<string, unknown>>>,
  ): Promise<void> => {
    const { getPage } = await open(options);
    emitRows(helpers.collectionRuntime, VERSION_PROJECT_COLUMNS, await read(getPage), options);
  };

  withScope(
    version
      .command("projects")
      .description("List the projects that may use one version (its defining project and those it is shared with)")
      .argument("<id>", "version id"),
    "override the profile default project",
  ).action(async (reference: string, options: ListOptions) => {
    runtime.setJsonMode(options.json === true);
    rowViewOf(VERSION_PROJECT_COLUMNS, options);
    requireVersionId(reference);
    // Instances before the workspace rename answer only the projects path.
    await listProjects(options, (getPage) => withMovedRetry(
      () => flatElements(getPage, `${VERSIONS_COLLECTION}/${reference}/workspaces`),
      () => flatElements(getPage, `${VERSIONS_COLLECTION}/${reference}/projects`),
    ));
  });

  withScope(
    version
      .command("available-projects")
      .description("List the projects you may create versions in (manage versions permission)"),
    "override the profile default project",
  ).action(async (options: ListOptions) => {
    runtime.setJsonMode(options.json === true);
    rowViewOf(VERSION_PROJECT_COLUMNS, options);
    await listProjects(
      options,
      // Its nextByOffset names /api/v3/projects (seen live on core 18.0.2).
      (getPage) => flatElements(getPage, AVAILABLE_PROJECTS, AVAILABLE_PROJECTS),
    );
  });
};

/** How many work packages use the version; undefined when the instance will not say. */
async function workPackagesUsing(
  getPage: (path: string) => Promise<unknown>,
  id: string,
): Promise<number | undefined> {
  const filters = filtersQuery([{ name: "version", operator: "=", values: [id] }]);
  try {
    const page = await getPage(withPageSize(`/api/v3/work_packages?filters=${filters}`, 1)) as {
      total?: unknown;
    };
    return typeof page.total === "number" ? page.total : undefined;
  } catch (error) {
    if (error instanceof OpCliError) {
      return undefined;
    }
    throw error;
  }
}
