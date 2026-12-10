import { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import {
  CUSTOM_FIELD_NAME,
  defineCollectionCommand,
  PROJECT_UNUSED_HELP,
  requireKnownFields,
  withRecordOptions,
  type ParsedOptions,
  type RecordOptions,
} from "../core/define.js";
import { OpCliError, UNKNOWN_OUTCOME, writeOnce } from "../core/errors.js";
import { filtersQuery, type WpFilter } from "../core/filters.js";
import { flattenHalRecord, toFormattable } from "../core/hal.js";
import { apiDeleteRaw, apiPatchRaw } from "../core/http.js";
import { collectionTotal } from "../core/paginate.js";
import { joinAnd, plural } from "../core/plural.js";
import type { GetPage } from "../context/principals.js";
import {
  optionalBooleanFlag,
  PROGRAMS_COLLECTION,
  PROJECT_FIELDS,
  PROJECT_STATUSES,
  PROJECTS_COLLECTION,
  projectLabel,
  projectStatusLink,
  resolveWorkspaceRef,
  WORKSPACE_KINDS,
  type ProjectHit,
  type WorkspaceKind,
} from "../context/projectref.js";
import { LIST_COLUMNS, MEMBERSHIPS_COLLECTION } from "./project.js";
import type { GroupRegistrar, GroupRuntime, WpHelpers } from "./wp.js";

/**
 * #112 `op-cli portfolio` and `op-cli program` (Enterprise only):
 * list|get|update|delete. Both groups come from one kind-parameterised
 * builder, as `project`/`workspace` do, so the two cannot drift. API v3
 * has no create for either kind; the web UI creates them.
 */
export const registerPortfolioGroups: GroupRegistrar = (program, runtime, helpers) => {
  for (const kind of ["portfolio", "program"] as const) {
    const group = buildWorkspaceKindGroup(kind, runtime, helpers);
    if (group.commands.length > 0) {
      program.addCommand(group.copyInheritedSettings(program));
    }
  }
};

const DESCRIPTIONS: Readonly<Record<WorkspaceKind, string>> = {
  portfolio: "Inspect and manage portfolios; create them in the web UI (Enterprise only)",
  program: "Inspect and manage programs; create them in the web UI (Enterprise only)",
};

/** One group for one kind; the verbs are the same for both. */
function buildWorkspaceKindGroup(
  kind: WorkspaceKind,
  runtime: GroupRuntime,
  helpers: WpHelpers,
): Command {
  const { collection, feature } = WORKSPACE_KINDS[kind];
  const argumentHelp = `${kind} id, identifier, or exact name`;
  const group = new Command(kind).description(DESCRIPTIONS[kind]);

  group.addCommand(defineCollectionCommand({
    name: "list",
    description: `List visible ${kind}s with documented filters (Enterprise only)`,
    argument: null,
    path: () => collection,
    options: (command) => command
      .option("--search <text>", "substring match over name and identifier")
      .option("--active", `only ${kind}s that are not archived`)
      .option("--archived", `only archived ${kind}s`)
      .option("--favorite", `only ${kind}s favourited by the current user`),
    validate: (options) => {
      if (options.active === true && options.archived === true) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--active and --archived cannot be combined.",
          "pass only one of the two shorthands.",
        );
      }
    },
    filters: (options) => Promise.resolve(listFilters(options)),
    feature: { feature },
    row: (element) => flattenHalRecord(element),
    columns: LIST_COLUMNS,
    // The collection's nextByOffset names /api/v3/projects (live
    // 2026-12-10), which lists projects too.
    reroot: true,
  }, helpers.collectionRuntime));

  withRecordOptions(
    group
      .command("get")
      .description(`Show one ${kind} by id, identifier, or name (Enterprise only)`)
      .argument(`<${kind}>`, argumentHelp),
    "emit a flat JSON record",
  ).action(async (reference: string, options: RecordOptions) => {
    const { getPage } = await helpers.openConnection(runtime, options);
    const hit = await resolveWorkspaceRef(getPage, reference, kind);
    const id = String(hit.id);
    const record = flattenHalRecord(await getPage(`${collection}/${id}`));
    helpers.renderRecord(runtime, options, record);
    if (options.json === true || options.fields !== undefined) {
      return;
    }
    // Human mode only: where its children are, read as one total. The
    // projects collection lists every kind, so programs count too.
    const parent = filtersQuery([{ name: "parent_id", operator: "=", values: [id] }]);
    const children = await collectionTotal(getPage, `${PROJECTS_COLLECTION}?filters=${parent}`);
    if (children !== undefined) {
      runtime.write(
        `\n${plural(children, "project or program", "projects and programs")} directly below it; `
          + `op-cli project list --parent ${id} lists them.\n`,
      );
    }
  });

  // No --active, --parent or --identifier: archiving revokes access and
  // needs its own gated command, moving re-parents a whole subtree.
  withRecordOptions(
    group
      .command("update")
      .description(`Update one ${kind} by id, identifier, or name (Enterprise only)`)
      .argument(`<${kind}>`, argumentHelp)
      .option("--name <text>", "new display name")
      .option("--description <text>", "new markdown description")
      .option("--public <bool>", "true or false: accessibility for everybody")
      .option(
        "--status <code>",
        `status: ${PROJECT_STATUSES.join(", ")}, or none to clear it`,
      )
      .option("--status-explanation <text>", 'markdown text explaining the status; "" clears it'),
    "emit a flat JSON record",
  ).action(async (reference: string, options: UpdateOptions) => {
    runtime.setJsonMode(options.json === true);
    const payload = updatePayload(kind, options);
    // Refused before any traffic; a custom field name is checked
    // against the returned record, with the done prefix.
    requireKnownFields(options.fields, PROJECT_FIELDS, CUSTOM_FIELD_NAME);
    const { profile, getPage } = await helpers.openConnection(runtime, options);
    const hit = await resolveWorkspaceRef(getPage, reference, kind);
    const body = await writeOnce(
      () => apiPatchRaw(profile.instanceUrl, profile.apiKey, `${collection}/${String(hit.id)}`, payload),
      {
        action: "update",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli ${kind} get ${String(hit.id)} to see the stored values before repeating the command.`,
      },
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body), `${kind} ${projectLabel(hit)} was updated`);
  });

  confirmationOptions(
    group
      .command("delete")
      .description(
        `Delete one ${kind} and everything below it, after typing its id, identifier, or name `
          + "back with --confirm; OpenProject archives it at once and deletes it in the background "
          + "(Enterprise only)",
      )
      .argument(`<${kind}>`, argumentHelp),
    "confirm",
  )
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", PROJECT_UNUSED_HELP)
    .action(async (reference: string, options: RecordOptions & ConfirmationFlags) => {
      const { profile, getPage } = await helpers.openConnection(runtime, options);
      // Resolution and the preview are the only traffic before the gate.
      const hit = await resolveWorkspaceRef(getPage, reference, kind);
      const preview = await blastRadius(getPage, kind, hit);
      const target = `${kind} ${projectLabel(hit)}`;
      requireConfirmation(options, {
        command: `${kind} delete`,
        tier: "confirm",
        target,
        accepts: [String(hit.id), hit.identifier, hit.name],
        ...(preview === undefined ? {} : { preview }),
      });
      await writeOnce(
        () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${collection}/${String(hit.id)}`),
        {
          action: "delete",
          unknown: UNKNOWN_OUTCOME,
          check: `run op-cli ${kind} get ${String(hit.id)} to see whether the ${kind} still exists.`,
        },
      );
      // 204: deleted asynchronously (spec delete_portfolio); no poll.
      runtime.write(
        `Deletion of ${target} was accepted; OpenProject archives it at once `
          + "and finishes the deletion in the background.\n",
      );
    });

  return group;
}

/**
 * What a delete takes with it, read before the gate; undefined when there
 * is nothing below it (or the instance will not say). OpenProject deletes
 * a workspace with its descendants, work packages and memberships
 * (Projects::DeleteService, release/18.0), the same as a project.
 */
async function blastRadius(
  getPage: GetPage,
  kind: WorkspaceKind,
  hit: ProjectHit,
): Promise<string | undefined> {
  const id = String(hit.id);
  const ancestor = filtersQuery([{ name: "ancestor", operator: "=", values: [id] }]);
  const memberships = filtersQuery([{ name: "project", operator: "=", values: [id] }]);
  // The projects collection lists every workspace kind below it.
  const [programs, below, members, workPackages] = await Promise.all([
    collectionTotal(getPage, `${PROGRAMS_COLLECTION}?filters=${ancestor}`),
    collectionTotal(getPage, `${PROJECTS_COLLECTION}?filters=${ancestor}`),
    collectionTotal(getPage, `${MEMBERSHIPS_COLLECTION}?filters=${memberships}`),
    collectionTotal(getPage, `${PROJECTS_COLLECTION}/${id}/work_packages`),
  ]);
  const counted = (count: number | undefined, one: string, many: string): Array<string> =>
    count === undefined || count <= 0 ? [] : [plural(count, one, many)];
  const parts = programs === undefined
    ? counted(below, "project or program", "projects and programs")
    : [
      ...counted(programs, "program", "programs"),
      ...counted(below === undefined ? undefined : below - programs, "project", "projects"),
    ];
  parts.push(...counted(workPackages, "work package", "work packages"));
  const sentences: Array<string> = [];
  if (parts.length > 0) {
    sentences.push(
      `${capitalised(kind)} ${projectLabel(hit)} has ${joinAnd(parts)} below it; they are deleted with it.`,
    );
  }
  if (members !== undefined && members > 0) {
    sentences.push(`Its ${plural(members, "member loses", "members lose")} their roles in it.`);
  }
  return sentences.length === 0 ? undefined : sentences.join(" ");
}

function capitalised(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

type UpdateOptions = RecordOptions & {
  readonly name?: string;
  readonly description?: string;
  readonly public?: string;
  readonly status?: string;
  readonly statusExplanation?: string;
};

/**
 * The PATCH body of an update, with the `project update` values and
 * checks; USAGE_ERROR before any traffic when nothing would change.
 */
function updatePayload(kind: WorkspaceKind, options: UpdateOptions): Record<string, unknown> {
  const isPublic = optionalBooleanFlag(options.public !== undefined, options.public, "public");
  const status = options.status === undefined ? undefined : projectStatusLink(options.status);
  const payload: Record<string, unknown> = {};
  if (options.name !== undefined) {
    payload.name = options.name;
  }
  if (options.description !== undefined) {
    payload.description = toFormattable(options.description);
  }
  if (isPublic !== undefined) {
    payload.public = isPublic;
  }
  if (options.statusExplanation !== undefined) {
    payload.statusExplanation = toFormattable(options.statusExplanation);
  }
  if (status !== undefined) {
    payload._links = { status };
  }
  if (Object.keys(payload).length === 0) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${kind} update needs at least one value to change.`,
      "pass --name, --description, --public true|false, --status, or --status-explanation.",
    );
  }
  return payload;
}

/** The `project list` filters, same flags and wire. */
function listFilters(options: ParsedOptions): Array<WpFilter> {
  const filters: Array<WpFilter> = [];
  if (options.active === true || options.archived === true) {
    filters.push({ name: "active", operator: "=", values: [options.active === true ? "t" : "f"] });
  }
  if (options.favorite === true) {
    filters.push({ name: "favorited", operator: "=", values: ["t"] });
  }
  if (typeof options.search === "string" && options.search !== "") {
    filters.push({ name: "name_and_identifier", operator: "~", values: [options.search] });
  }
  return filters;
}
