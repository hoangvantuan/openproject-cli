import { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import {
  defineCollectionCommand,
  PROJECT_UNUSED_HELP,
  readRecord,
  requireKnownFields,
  withRecordOptions,
  type CollectionColumn,
} from "../core/define.js";
import { OpCliError, UNKNOWN_OUTCOME, writeOnce } from "../core/errors.js";
import {
  CONFIGURATION_PATH,
  featureUnavailable,
  offeredFeatures,
  rewordIfNotOffered,
  type KeyedFeature,
} from "../core/feature.js";
import { filtersQuery } from "../core/filters.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiDeleteRaw, apiPatchRaw, apiPostRaw } from "../core/http.js";
import { collectionTotal } from "../core/paginate.js";
import { joinAnd, plural } from "../core/plural.js";
import {
  PLACEHOLDER_USERS_COLLECTION,
  resolveGroupRef,
  resolvePlaceholderRef,
  type GetPage,
} from "../context/principals.js";
import { isIdForm } from "../context/resolve.js";
import type { GroupRegistrar } from "./runtime.js";

/** Placeholder users are an Enterprise feature (ADR-0008). */
const PLACEHOLDER_USERS: KeyedFeature = {
  name: "Placeholder users",
  edition: "enterprise",
  key: "placeholder_users",
};

const PLACEHOLDER_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "CREATED", field: "createdAt" },
];

const PLACEHOLDER_ARGUMENT_HELP = "placeholder user id or exact name";

/**
 * The fields of a flat placeholder user record (spec PlaceholderUserModel
 * as an admin reads it), checked before `placeholder-user update` reads.
 */
const PLACEHOLDER_FIELDS: ReadonlyArray<string> = [
  "id", "name", "createdAt", "updatedAt", "status", "memberships", "showUser",
];

/** The path of one placeholder user. */
function placeholderPath(id: number | string): string {
  return `${PLACEHOLDER_USERS_COLLECTION}/${String(id)}`;
}

/**
 * A refusal on one placeholder user's path becomes FEATURE_UNAVAILABLE
 * only when the instance does not list `placeholder_users` (ADR-0008).
 */
function guarded<T>(getPage: GetPage, path: string, call: () => Promise<T>): Promise<T> {
  return rewordIfNotOffered(PLACEHOLDER_USERS, getPage, path, call);
}

/** One placeholder user as read: the raw HAL body and its id and name. */
interface PlaceholderRead {
  readonly id: number;
  readonly name: string;
  readonly body: Record<string, unknown>;
}

/**
 * The id a placeholder user name resolves to. The principals walk works
 * on every edition, so a Community instance answers a name with a miss;
 * that miss is FEATURE_UNAVAILABLE when the instance does not list
 * `placeholder_users` (ADR-0008), and stands otherwise.
 */
async function placeholderIdByName(getPage: GetPage, raw: string): Promise<number> {
  try {
    return (await resolvePlaceholderRef(getPage, raw)).id;
  } catch (error) {
    if (!(error instanceof OpCliError) || !["USAGE_ERROR", "NOT_FOUND"].includes(error.code)) {
      throw error;
    }
    const offered = await offeredFeatures(getPage);
    if (offered === undefined || offered.has(PLACEHOLDER_USERS.key)) {
      throw error;
    }
    throw featureUnavailable(
      PLACEHOLDER_USERS,
      CONFIGURATION_PATH,
      undefined,
      `${CONFIGURATION_PATH} does not list ${PLACEHOLDER_USERS.key}`,
    );
  }
}

/**
 * One placeholder user by id or exact name. An id is read directly; a
 * name costs the principals walk first (resolvePlaceholderRef), then the
 * read.
 */
async function readPlaceholder(getPage: GetPage, raw: string): Promise<PlaceholderRead> {
  const id = isIdForm(raw) ? Number(raw) : await placeholderIdByName(getPage, raw);
  const path = placeholderPath(id);
  const body = await guarded(getPage, path, () => readRecord(
    getPage,
    path,
    `placeholder user ${raw} was not found.`,
    "check the id, or pass the placeholder user's exact name; op-cli placeholder-user list shows them.",
  )) as Record<string, unknown>;
  if (typeof body.id !== "number" || typeof body.name !== "string") {
    throw new OpCliError("API_ERROR", `placeholder user ${raw} came back without an id or name.`);
  }
  return { id: body.id, name: body.name, body };
}

/** "placeholder user Akolyth (27)", for previews and messages. */
function placeholderLabel(read: PlaceholderRead): string {
  return `placeholder user ${read.name} (${String(read.id)})`;
}

/**
 * The blast radius of a delete: the project memberships the placeholder
 * user holds and the work packages naming it assignee or accountable,
 * read as totals only; a count the instance will not give is left out.
 * OpenProject's delete job removes the memberships and replaces every
 * reference with "Deleted user" (Principals::DeleteJob, release 18.0).
 */
async function deletePreview(getPage: GetPage, read: PlaceholderRead): Promise<string> {
  const id = String(read.id);
  const count = (path: string, name: string): Promise<number | undefined> =>
    collectionTotal(getPage, `${path}?filters=${filtersQuery([{ name, operator: "=", values: [id] }])}`);
  const memberships = await count("/api/v3/memberships", "principal");
  const assigned = await count("/api/v3/work_packages", "assignee");
  const accountable = await count("/api/v3/work_packages", "responsible");
  const facts = [
    ...(memberships === undefined ? [] : [`holds ${plural(memberships, "project membership", "project memberships")}`]),
    ...(assigned === undefined ? [] : [`is assignee of ${plural(assigned, "work package", "work packages")}`]),
    ...(accountable === undefined ? [] : [`is accountable for ${plural(accountable, "work package", "work packages")}`]),
  ];
  const summary = facts.length === 0 ? "" : `${read.name} ${joinAnd(facts)}. `;
  return `${summary}Deleting it removes its memberships and puts "Deleted user" in its place `
    + "on every work package that names it; it cannot be undone.";
}

/** A placeholder user name: trimmed, and never empty. */
function readPlaceholderName(raw: string, flag: string): string {
  if (raw.trim() === "") {
    throw new OpCliError(
      "USAGE_ERROR",
      "the placeholder user name is empty.",
      `give the placeholder user a non-empty ${flag}.`,
    );
  }
  return raw.trim();
}

type Options = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

/**
 * #111 `op-cli placeholder-user list|get|create|update|delete` (Enterprise
 * only). Placeholder users are instance-wide principals that stand in for
 * people not yet known; they hold project memberships and work packages
 * but never sign in.
 */
export const registerPlaceholderUserGroup: GroupRegistrar = (program, runtime, helpers) => {
  const placeholderUser = new Command("placeholder-user")
    .description("Manage placeholder users: named stand-ins for people not yet known (Enterprise only)");

  placeholderUser.addCommand(defineCollectionCommand({
    name: "list",
    description: "List the placeholder users of the instance (Enterprise only)",
    argument: null,
    path: () => PLACEHOLDER_USERS_COLLECTION,
    options: (command) => command
      .option("--search <text>", "only placeholder users whose name contains the text")
      .option("--group <group>", "only placeholder users in this group (id or exact name)"),
    validate: (options) => {
      if (options.search === "") {
        throw new OpCliError("USAGE_ERROR", "--search is empty.", "give --search some text, or leave the flag out.");
      }
    },
    filters: async (options, getPage) => [
      ...(typeof options.search === "string" ? [{ name: "name", operator: "~", values: [options.search] }] : []),
      // The group filter takes the group's id, as on user list.
      ...(typeof options.group === "string"
        ? [{ name: "group", operator: "=", values: [String((await resolveGroupRef(getPage, options.group)).id)] }]
        : []),
    ],
    feature: { feature: PLACEHOLDER_USERS },
    row: (element) => flattenHalRecord(element),
    columns: PLACEHOLDER_COLUMNS,
  }, helpers.collectionRuntime));

  withRecordOptions(
    placeholderUser
      .command("get")
      .description("Show one placeholder user (Enterprise only)")
      .argument("<placeholder-user>", PLACEHOLDER_ARGUMENT_HELP),
    "emit a flat JSON record",
  ).action(async (reference: string, options: Options) => {
    const { getPage } = await helpers.openConnection(runtime, options);
    const read = await readPlaceholder(getPage, reference);
    helpers.renderRecord(runtime, options, flattenHalRecord(read.body));
  });

  withRecordOptions(
    placeholderUser
      .command("create")
      .description(
        "Create one placeholder user (admin; instance-wide; Enterprise only). "
          + "Give it a place in a project with op-cli project member add.",
      )
      .argument("<name>", "name of the new placeholder user"),
    "emit a flat JSON record",
  ).action(async (name: string, options: Options) => {
    runtime.setJsonMode(options.json === true);
    const trimmed = readPlaceholderName(name, "<name>");
    const { profile, getPage } = await helpers.openConnection(runtime, options);
    const body = await guarded(getPage, PLACEHOLDER_USERS_COLLECTION, () => writeOnce(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, PLACEHOLDER_USERS_COLLECTION, { name: trimmed }),
      {
        action: "create",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli placeholder-user list --search "${trimmed}" before repeating the command, `
          + "so the placeholder user is not created twice.",
      },
    ));
    const created = flattenHalRecord(body);
    helpers.renderRecord(
      runtime,
      options,
      created,
      `placeholder user ${String(created.name ?? trimmed)} (${String(created.id)}) was created`,
    );
  });

  withRecordOptions(
    placeholderUser
      .command("update")
      .description("Rename one placeholder user (admin; instance-wide; Enterprise only)")
      .argument("<placeholder-user>", PLACEHOLDER_ARGUMENT_HELP)
      .option("--name <name>", "new name"),
    "emit a flat JSON record",
  ).action(async (reference: string, options: Options & { readonly name?: string }) => {
    runtime.setJsonMode(options.json === true);
    if (options.name === undefined) {
      throw new OpCliError(
        "USAGE_ERROR",
        "placeholder-user update needs --name.",
        "pass --name with the new name; the name is the only thing a placeholder user has to change.",
      );
    }
    const name = readPlaceholderName(options.name, "--name");
    requireKnownFields(options.fields, PLACEHOLDER_FIELDS);
    const { profile, getPage } = await helpers.openConnection(runtime, options);
    const read = await readPlaceholder(getPage, reference);
    const label = placeholderLabel(read);
    if (name === read.name) {
      if (options.json === true) {
        helpers.renderRecord(runtime, options, flattenHalRecord(read.body));
      } else {
        runtime.write(`${label} already has this name; nothing was written.\n`);
      }
      return;
    }
    const path = placeholderPath(read.id);
    const body = await guarded(getPage, path, () => writeOnce(
      () => apiPatchRaw(profile.instanceUrl, profile.apiKey, path, { name }),
      {
        action: "update",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli placeholder-user get ${String(read.id)} to see the stored name before repeating the command.`,
      },
    ));
    helpers.renderRecord(runtime, options, flattenHalRecord(body), `${label} was updated`);
  });

  confirmationOptions(
    placeholderUser
      .command("delete")
      .description(
        "Delete one placeholder user, after typing its id or name back (admin; instance-wide; Enterprise only). "
          + "Its project memberships go, and its work packages name \"Deleted user\" instead; "
          + "OpenProject finishes the deletion in the background.",
      )
      .argument("<placeholder-user>", PLACEHOLDER_ARGUMENT_HELP),
    "confirm",
  )
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", PROJECT_UNUSED_HELP)
    .action(async (reference: string, options: Options & ConfirmationFlags) => {
      const { profile, getPage } = await helpers.openConnection(runtime, options);
      // Without --confirm the only traffic is the record read and three
      // counts; nothing is written.
      const read = await readPlaceholder(getPage, reference);
      const label = placeholderLabel(read);
      requireConfirmation(options, {
        command: "placeholder-user delete",
        tier: "confirm",
        target: label,
        accepts: [String(read.id), read.name],
        action: "delete",
        preview: await deletePreview(getPage, read),
      });
      const path = placeholderPath(read.id);
      await guarded(getPage, path, () => writeOnce(
        () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, path),
        {
          action: "delete",
          unknown: UNKNOWN_OUTCOME,
          check: `run op-cli placeholder-user get ${String(read.id)} to see whether the placeholder user still exists.`,
        },
      ));
      // 202: the instance marks it deleted and removes it later; no poll.
      runtime.write(`Deletion of ${label} was accepted; OpenProject finishes it in the background.\n`);
    });

  program.addCommand(placeholderUser.copyInheritedSettings(program));
};
