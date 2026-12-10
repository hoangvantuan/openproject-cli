import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { requireKnownFields } from "../core/define.js";
import { OpCliError } from "../core/errors.js";
import { filtersQuery, type WpFilter } from "../core/filters.js";
import { apiPatchRaw, apiPost, apiPostLocation } from "../core/http.js";
import { collectionTotal } from "../core/paginate.js";
import { plural } from "../core/plural.js";
import type { ActiveProfile } from "../context/profile.js";
import {
  PROJECTS_COLLECTION,
  resolveProjectRef,
  withMovedRetry,
  WORKSPACES_COLLECTION,
  type ProjectHit,
} from "../context/projectref.js";
// project.ts imports this module: its values are read only inside
// actions, never while the modules load (as in members.ts).
import {
  MEMBERSHIPS_COLLECTION,
  type ProjectHelpers,
  type ProjectRegistrar,
  type ProjectRuntime,
} from "./project.js";

type ScopeOptions = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

type GetPage = (path: string) => Promise<unknown>;

/** The fields of the record `project copy` prints: known before any request. */
const COPY_FIELDS: ReadonlyArray<string> = [
  "source", "name", "identifier", "only", "notify", "jobStatus",
];

/**
 * The project and whether it is archived. The resolution hit carries no
 * `active`, so the project is read once more.
 */
async function readProject(
  getPage: GetPage,
  reference: string,
): Promise<{ hit: ProjectHit; active: boolean }> {
  const hit = await resolveProjectRef(getPage, reference);
  const record = await getPage(`${PROJECTS_COLLECTION}/${String(hit.id)}`) as { active?: unknown };
  return { hit, active: record.active !== false };
}

function describe(hit: ProjectHit): string {
  return `project ${hit.name} (${String(hit.id)})`;
}

/**
 * "Project Demo (21) has 5 members and 2 subprojects; they lose access
 * until it is unarchived." Undefined when neither count is known or both
 * are zero: the preview only words the blast radius.
 */
async function archiveBlastRadius(getPage: GetPage, hit: ProjectHit): Promise<string | undefined> {
  const id = String(hit.id);
  const members: Array<WpFilter> = [{ name: "project", operator: "=", values: [id] }];
  const ancestor: Array<WpFilter> = [{ name: "ancestor", operator: "=", values: [id] }];
  const [memberCount, subprojectCount] = await Promise.all([
    collectionTotal(getPage, `${MEMBERSHIPS_COLLECTION}?filters=${filtersQuery(members)}`),
    collectionTotal(getPage, `${PROJECTS_COLLECTION}?filters=${filtersQuery(ancestor)}`),
  ]);
  const parts = [
    memberCount === undefined || memberCount === 0
      ? undefined
      : plural(memberCount, "member", "members"),
    subprojectCount === undefined || subprojectCount === 0
      ? undefined
      : plural(subprojectCount, "subproject", "subprojects"),
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0
    ? undefined
    : `Project ${hit.name} (${String(hit.id)}) has ${parts.join(" and ")}; `
      + "they lose access until it is unarchived.";
}

/**
 * Archives or unarchives: PATCH `active` on the workspace (the spec's
 * documented archive call, update_workspace), or on the project where an
 * instance predates workspaces (a 404 writes nothing, so one retry is safe).
 */
async function setActive(
  helpers: ProjectHelpers,
  profile: ActiveProfile,
  hit: ProjectHit,
  active: boolean,
): Promise<void> {
  const verb = active ? "unarchive" : "archive";
  const patch = (collection: string) => () => helpers.projectWrite(
    () => apiPatchRaw(
      profile.instanceUrl,
      profile.apiKey,
      `${collection}/${String(hit.id)}`,
      { active },
    ),
    verb,
    `run op-cli project get ${String(hit.id)} and check active before repeating the command.`,
  );
  await withMovedRetry(patch(WORKSPACES_COLLECTION), patch(PROJECTS_COLLECTION));
}

/** "copyWorkPackageAttachments" → "work-package-attachments". */
function partOfKey(key: string): string {
  return key
    .slice("copy".length)
    .replace(/[A-Z]/g, (letter, offset: number) => `${offset === 0 ? "" : "-"}${letter.toLowerCase()}`);
}

/** The parts of --only, spelled with hyphens (underscores are accepted too). */
function parseOnly(raw: string): Array<string> {
  const parts = [...new Set(
    raw.split(",").map((part) => part.trim().toLowerCase().replace(/_/g, "-")),
  )];
  if (parts.some((part) => part === "")) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--only "${raw}" has an empty part.`,
      "pass comma-separated part names, e.g. --only members,versions.",
    );
  }
  return parts;
}

/**
 * The `_meta` switches of a copy limited to `only`: the copy form lists
 * one `copy<Part>` per part the instance copies, and OpenProject copies
 * every part a request leaves out, so each one is sent explicitly.
 */
async function copySwitches(
  profile: ActiveProfile,
  hit: ProjectHit,
  payload: Record<string, unknown>,
  only: ReadonlyArray<string>,
): Promise<Record<string, boolean>> {
  const form = await apiPost(
    profile.instanceUrl,
    profile.apiKey,
    `${PROJECTS_COLLECTION}/${String(hit.id)}/copy/form`,
    payload,
  ) as { _embedded?: { schema?: Record<string, unknown> } };
  const keys = Object.keys(form._embedded?.schema ?? {}).filter((key) => /^copy[A-Z]/.test(key));
  if (keys.length === 0) {
    throw new OpCliError(
      "API_ERROR",
      "the copy form lists no parts to choose from, so --only cannot be honoured.",
      "repeat the command without --only to copy everything.",
    );
  }
  const offered = keys.map(partOfKey);
  const unknown = only.find((part) => !offered.includes(part));
  if (unknown !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--only "${unknown}" is not a part this instance copies. Parts: ${offered.join(", ")}.`,
      "pass comma-separated part names from that list.",
    );
  }
  return Object.fromEntries(keys.map((key) => [key, only.includes(partOfKey(key))]));
}

function registerArchive(
  project: Parameters<ProjectRegistrar>[0],
  runtime: ProjectRuntime,
  helpers: ProjectHelpers,
): void {
  confirmationOptions(project
    .command("archive")
    .description(
      "Archive one project after typing its id or name back with --confirm: "
        + "its members lose access until it is unarchived; nothing is deleted",
    )
    .argument("<reference>", "project, by id, identifier, or name"), "confirm")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ConfirmationFlags & ScopeOptions) => {
      const { profile, getPage } = await helpers.connect(runtime, options);
      // Resolution and the preview are the only traffic before the gate.
      const { hit, active } = await readProject(getPage, reference);
      if (!active) {
        throw new OpCliError(
          "USAGE_ERROR",
          `${describe(hit)} is already archived.`,
          `run op-cli project unarchive ${String(hit.id)} to restore it.`,
        );
      }
      const preview = await archiveBlastRadius(getPage, hit);
      requireConfirmation(options, {
        command: "project archive",
        tier: "confirm",
        target: describe(hit),
        accepts: [String(hit.id), hit.identifier, hit.name],
        action: "archive",
        ...(preview === undefined ? {} : { preview }),
      });
      await setActive(helpers, profile, hit, false);
      runtime.write(`Archived ${describe(hit)}.\n`);
    });
}

function registerUnarchive(
  project: Parameters<ProjectRegistrar>[0],
  runtime: ProjectRuntime,
  helpers: ProjectHelpers,
): void {
  project
    .command("unarchive")
    .description("Restore one archived project: its members regain access")
    .argument("<reference>", "archived project, by id, identifier, or name")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: ScopeOptions) => {
      const { profile, getPage } = await helpers.connect(runtime, options);
      let found: { hit: ProjectHit; active: boolean };
      try {
        found = await readProject(getPage, reference);
      } catch (error) {
        if (error instanceof OpCliError && error.code === "NOT_FOUND") {
          throw new OpCliError(
            "NOT_FOUND",
            error.message,
            "only an administrator can see archived projects; "
              + "run op-cli project list --archived to see the ones you can.",
          );
        }
        throw error;
      }
      const { hit, active } = found;
      if (active) {
        throw new OpCliError(
          "USAGE_ERROR",
          `${describe(hit)} is not archived.`,
          "run op-cli project list --archived to see the archived projects.",
        );
      }
      await setActive(helpers, profile, hit, true);
      runtime.write(`Unarchived ${describe(hit)}.\n`);
    });
}

function registerCopy(
  project: Parameters<ProjectRegistrar>[0],
  runtime: ProjectRuntime,
  helpers: ProjectHelpers,
): void {
  project
    .command("copy")
    .description(
      "Copy one project with OpenProject's copy: members, versions, work packages "
        + "and the rest, finished in the background",
    )
    .argument("<reference>", "source project, by id, identifier, or name")
    .argument("<name>", "display name of the copy")
    .option("--identifier <value>", "machine-readable identifier of the copy")
    .option(
      "--only <parts>",
      "copy only these comma-separated parts, e.g. members,versions,work-packages "
        + "(default: every part); the instance's copy form lists the valid names",
    )
    .option("--notify", "email the copied members about the new project (default: no email)")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, name: string, options: ScopeOptions & {
      identifier?: string;
      only?: string;
      notify?: boolean;
    }) => {
      runtime.setJsonMode(options.json === true);
      // Misuse is refused before any traffic.
      const identifier = helpers.requireIdentifier(options, "copy");
      requireKnownFields(options.fields, COPY_FIELDS);
      const only = options.only === undefined ? undefined : parseOnly(options.only);
      const notify = options.notify === true;
      const { profile, getPage } = await helpers.connect(runtime, options);
      const hit = await resolveProjectRef(getPage, reference);
      const attributes = { name, identifier };
      const switches = only === undefined
        ? {}
        : await copySwitches(profile, hit, attributes, only);
      let location: string | undefined;
      await helpers.projectWrite(
        async () => {
          const response = await apiPostLocation(
            profile.instanceUrl,
            profile.apiKey,
            `${PROJECTS_COLLECTION}/${String(hit.id)}/copy`,
            { ...attributes, _meta: { ...switches, sendNotifications: notify } },
          );
          location = response.location;
          return response;
        },
        "copy",
        `run op-cli project get ${identifier} before repeating the command; `
          + "a copy may still be running in the background.",
      );
      const record = {
        source: hit.id,
        name,
        identifier,
        only: only ?? null,
        notify,
        jobStatus: location === undefined ? null : location.split("/").pop() ?? null,
      };
      if (options.json === true || options.fields !== undefined) {
        helpers.renderRecord(runtime, options, record);
        return;
      }
      runtime.write(
        `Copy of ${describe(hit)} as ${identifier} was accepted; OpenProject copies it in the `
          + `background. Run op-cli project get ${identifier} later to see it.\n`,
      );
    });
}

/**
 * #103 Project lifecycle: `project copy` through OpenProject's copy
 * endpoint (Q4), `project archive` (tier confirm, Q2) and `project
 * unarchive` (tier none).
 */
export const registerProjectLifecycle: ProjectRegistrar = (project, runtime, helpers) => {
  registerCopy(project, runtime, helpers);
  registerArchive(project, runtime, helpers);
  registerUnarchive(project, runtime, helpers);
};
