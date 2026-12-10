import type { Command } from "commander";

import {
  defineCollectionCommand,
  withRecordOptions,
  type CollectionColumn,
  type ParsedOptions,
  type RecordOptions,
} from "../core/define.js";
import { OpCliError } from "../core/errors.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiGet } from "../core/http.js";
import type { WpFilter } from "../core/filters.js";
import { isIdForm } from "../context/resolve.js";
import { resolvePrincipalId, resolveRoleRef, ROLES_COLLECTION } from "../context/principals.js";
import { resolveProjectRef } from "../context/projectref.js";
import type { GroupRegistrar, GroupRuntime, WpHelpers } from "./wp.js";

const ACTIONS_COLLECTION = "/api/v3/actions";
const CAPABILITIES_COLLECTION = "/api/v3/capabilities";

/** An action id: `<resource>/<verb>`, e.g. `work_packages/create`. */
const ACTION_ID = /^[a-z_]+\/[a-z_]+$/;

/**
 * A capability id: `<action>/<context>-<principal id>`, where the context
 * is `w<id>` (a project; `p<id>` is the deprecated spelling) or `g`.
 */
const CAPABILITY_ID = /^[a-z_]+\/[a-z_]+\/(?:[wp]\d+|g)-\d+$/;

const ROLE_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
];

const ACTION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
];

const CAPABILITY_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "ACTION", field: "action" },
  { title: "CONTEXT", field: "context" },
  { title: "PRINCIPAL", field: "principal" },
];

function requireActionId(raw: string, flag = "action"): void {
  if (!ACTION_ID.test(raw)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${flag === "action" ? "" : `${flag} `}"${raw}" is not an action id.`,
      "action ids look like work_packages/create; run op-cli action list to see them.",
    );
  }
}

/**
 * A capability as a flat record. Its action link has neither a numeric id
 * nor a title, so flattening would drop it; the action id is the href's
 * tail instead.
 */
function capabilityRecord(element: unknown): Record<string, unknown> {
  const flat = flattenHalRecord(element);
  const href = (element as { _links?: { action?: { href?: unknown } } })._links?.action?.href;
  const action = typeof href === "string" && href.startsWith(`${ACTIONS_COLLECTION}/`)
    ? href.slice(ACTIONS_COLLECTION.length + 1)
    : null;
  const { id, ...rest } = flat;
  return { id, action, ...rest };
}

/**
 * One record read by id; a 404 becomes NOT_FOUND worded with the noun and
 * the listing that shows what exists.
 */
async function readRecord(
  getPage: (path: string) => Promise<unknown>,
  path: string,
  missing: string,
  list: string,
): Promise<unknown> {
  try {
    return await getPage(path);
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      throw new OpCliError("NOT_FOUND", `${missing} was not found.`, `run op-cli ${list} to see what exists.`);
    }
    throw error;
  }
}

/** Opens the profile behind the flags and hands back the getter. */
async function getterFor(
  runtime: GroupRuntime,
  helpers: WpHelpers,
  options: RecordOptions,
): Promise<(path: string) => Promise<unknown>> {
  const profile = await helpers.openProfile(runtime, options);
  return (path) => apiGet(profile.instanceUrl, profile.apiKey, path);
}

function registerRoleGroup(program: Command, runtime: GroupRuntime, helpers: WpHelpers): void {
  const role = program
    .command("role")
    .description("Inspect the roles a membership can grant (read-only)");

  role.addCommand(defineCollectionCommand({
    name: "list",
    description: "List every role of the instance, built-in ones included",
    argument: null,
    paged: false,
    path: () => ROLES_COLLECTION,
    options: (command) => {
      command.option("--grantable", "only roles a project membership may grant");
    },
    filters: (options) => Promise.resolve(options.grantable === true
      ? [{ name: "grantable", operator: "=", values: ["t"] }]
      : []),
    row: (element) => flattenHalRecord(element),
    columns: ROLE_COLUMNS,
  }, helpers.collectionRuntime));

  withRecordOptions(
    role
      .command("get")
      .description("Show one role by id or exact name")
      .argument("<role>", "role, by id or exact name"),
    "emit a flat JSON record",
  ).action(async (reference: string, options: RecordOptions) => {
    const getPage = await getterFor(runtime, helpers, options);
    const id = isIdForm(reference) ? reference : String((await resolveRoleRef(getPage, reference)).id);
    const record = await readRecord(getPage, `${ROLES_COLLECTION}/${id}`, `role ${id}`, "role list");
    helpers.renderRecord(runtime, options, flattenHalRecord(record));
  });
}

function registerActionGroup(program: Command, runtime: GroupRuntime, helpers: WpHelpers): void {
  const action = program
    .command("action")
    .description("Inspect the actions permissions are made of (read-only)");

  action.addCommand(defineCollectionCommand({
    name: "list",
    description: "List the actions the instance knows, e.g. work_packages/create",
    argument: null,
    path: () => ACTIONS_COLLECTION,
    row: (element) => flattenHalRecord(element),
    columns: ACTION_COLUMNS,
  }, helpers.collectionRuntime));

  withRecordOptions(
    action
      .command("get")
      .description("Show one action by its id")
      .argument("<action>", "action id, e.g. work_packages/create"),
    "emit a flat JSON record",
  ).action(async (reference: string, options: RecordOptions) => {
    requireActionId(reference);
    const getPage = await getterFor(runtime, helpers, options);
    const record = await readRecord(
      getPage,
      `${ACTIONS_COLLECTION}/${reference}`,
      `action "${reference}"`,
      "action list",
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(record));
  });
}

function registerCapabilityGroup(program: Command, runtime: GroupRuntime, helpers: WpHelpers): void {
  const capability = program
    .command("capability")
    .description("Inspect who may perform which action where (read-only)");

  capability.addCommand(defineCollectionCommand({
    name: "list",
    description: "List capabilities of a user, a project, or the global context",
    argument: null,
    path: () => CAPABILITIES_COLLECTION,
    projectHelp: "only capabilities within this project; only an explicit flag counts, "
      + "never the profile's default project",
    options: (command) => {
      command
        .option("--user <principal>", "only this user's (or group's) capabilities, by name, login, id, or me")
        .option("--global", "only capabilities in the global context (instance-wide permissions)")
        .option("--action <action>", "only capabilities of this action, e.g. work_packages/create");
    },
    validate: (options: ParsedOptions) => {
      if (options.global === true && typeof options.project === "string") {
        throw new OpCliError(
          "USAGE_ERROR",
          "--project and --global cannot be combined.",
          "pass --project for one project's context or --global for the instance-wide one.",
        );
      }
      if (typeof options.user !== "string" && typeof options.project !== "string" && options.global !== true) {
        throw new OpCliError(
          "USAGE_ERROR",
          "capability list needs --user, --project, or --global; OpenProject refuses an unfiltered listing.",
          "pass --user me to see your own capabilities, or --project <name-or-id> for one project.",
        );
      }
      if (typeof options.action === "string") {
        requireActionId(options.action, "--action");
      }
    },
    filters: async (options, getPage) => {
      const filters: Array<WpFilter> = [];
      if (typeof options.user === "string") {
        const principal = await resolvePrincipalId(getPage, options.user);
        filters.push({ name: "principal", operator: "=", values: [String(principal)] });
      }
      if (typeof options.project === "string") {
        const hit = await resolveProjectRef(getPage, options.project);
        filters.push({ name: "context", operator: "=", values: [`w${String(hit.id)}`] });
      }
      if (options.global === true) {
        filters.push({ name: "context", operator: "=", values: ["g"] });
      }
      if (typeof options.action === "string") {
        filters.push({ name: "action", operator: "=", values: [options.action] });
      }
      return filters;
    },
    row: capabilityRecord,
    columns: CAPABILITY_COLUMNS,
  }, helpers.collectionRuntime));

  withRecordOptions(
    capability
      .command("get")
      .description("Show one capability by its id, as capability list prints it")
      .argument("<id>", "capability id, e.g. work_packages/create/w12-5"),
    "emit a flat JSON record",
  ).action(async (reference: string, options: RecordOptions) => {
    if (!CAPABILITY_ID.test(reference)) {
      throw new OpCliError(
        "USAGE_ERROR",
        `"${reference}" is not a capability id.`,
        "capability ids look like work_packages/create/w12-5; run op-cli capability list to see them.",
      );
    }
    const getPage = await getterFor(runtime, helpers, options);
    const record = await readRecord(
      getPage,
      `${CAPABILITIES_COLLECTION}/${reference}`,
      `capability "${reference}"`,
      "capability list --user me",
    );
    helpers.renderRecord(runtime, options, capabilityRecord(record));
  });
}

/**
 * #100 Access records: the `op-cli role`, `action` and `capability`
 * groups, all read-only (role writes do not exist in API v3). Membership
 * commands live in members.ts.
 */
export const registerAccessGroups: GroupRegistrar = (program, runtime, helpers) => {
  registerRoleGroup(program, runtime, helpers);
  registerActionGroup(program, runtime, helpers);
  registerCapabilityGroup(program, runtime, helpers);
};
