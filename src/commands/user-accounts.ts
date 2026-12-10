import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { defineCollectionCommand, type CollectionColumn } from "../core/define.js";
import {
  OpCliError,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { flattenHalRecord } from "../core/hal.js";
import {
  apiDeleteRaw,
  apiGet,
  apiPatchRaw,
  apiPostRaw,
  type RawWriteResponse,
} from "../core/http.js";
import { withPageSize } from "../core/paginate.js";
import { plural } from "../core/plural.js";
import type { ActiveProfile } from "../context/profile.js";
import {
  USERS_COLLECTION,
  resolveGroupRef,
  resolveUserRef,
  type GetPage,
} from "../context/principals.js";
import { isIdForm, rankByCloseness } from "../context/resolve.js";
import type { GroupRuntime } from "./wp.js";
import type { UserRegistrar } from "./users.js";

const MY_PREFERENCES = "/api/v3/my_preferences";
const USER_STATUSES = ["active", "locked", "invited", "registered"] as const;

const USER_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "LOGIN", field: "login" },
  { title: "NAME", field: "name" },
  { title: "STATUS", field: "status" },
  { title: "ADMIN", field: "admin" },
];

/**
 * The fields of a flat user record (live get_user, core 18.0.2), so a
 * gated `user update` refuses a --fields typo before it reads or writes.
 */
const USER_FIELDS: ReadonlyArray<string> = [
  "id", "name", "createdAt", "updatedAt", "login", "admin", "firstName", "lastName",
  "email", "avatar", "status", "identityUrl", "language", "memberships", "showUser",
];

/** The fields of the flat preferences record (live get_my_preferences). */
const PREFERENCE_FIELDS: ReadonlyArray<string> = [
  "timeZone", "dateFormat", "timeFormat", "disableKeyboardShortcuts",
  "requireDoubleClickForInlineEdit", "warnOnLeavingUnsaved", "commentSortDescending",
  "autoHidePopups", "dailyReminders", "immediateReminders", "pauseReminders", "workdays",
  "notifications", "user",
];

/** The runtime, plus stdin where the host hands it over. */
type StdinRuntime = GroupRuntime & { readonly readStdin?: () => Promise<string> };

interface OutputOptions {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
}

/** The attribute flags `user create` and `user update` share. */
interface AccountFlags {
  readonly login?: string;
  readonly email?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly language?: string;
}

const ACCOUNT_ATTRIBUTES: ReadonlyArray<readonly [keyof AccountFlags, string]> = [
  ["login", "--login"],
  ["email", "--email"],
  ["firstName", "--first-name"],
  ["lastName", "--last-name"],
  ["language", "--language"],
];

/** The given attribute flags as API attributes; an empty value is misuse. */
function accountAttributes(flags: AccountFlags): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [key, flag] of ACCOUNT_ATTRIBUTES) {
    const value = flags[key];
    if (value === undefined) {
      continue;
    }
    if (value.trim() === "") {
      throw new OpCliError("USAGE_ERROR", `${flag} is empty.`, `give ${flag} a value, or leave the flag out.`);
    }
    payload[key] = value.trim();
  }
  return payload;
}

/** --fields checked against a known record shape, before any traffic. */
function requireKnownFields(raw: string | undefined, known: ReadonlyArray<string>): void {
  if (raw === undefined) {
    return;
  }
  const unknown = raw.split(",").map((name) => name.trim())
    .find((name) => name !== "" && !known.includes(name));
  if (unknown !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `field "${unknown}" is not a column. Valid fields, closest first: ${rankByCloseness(unknown, known).join(", ")}.`,
      "run the command without --fields to list every available column.",
    );
  }
}

/** A user write that never retries: a 5xx or an unfinished request is an unknown outcome. */
async function userWrite(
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

/** One user read in full, with its raw links (the lock, unlock, and delete offers). */
interface UserRecord {
  readonly id: number;
  readonly name: string;
  readonly login?: string;
  readonly links: Readonly<Record<string, { href?: unknown } | undefined>>;
  readonly flat: Record<string, unknown>;
}

/**
 * One user by `me`, id, exact login, or exact name. `me` and ids cost
 * one read; a login or name walks the principals first.
 */
async function readUser(getPage: GetPage, raw: string): Promise<UserRecord> {
  let path = `${USERS_COLLECTION}/${raw}`;
  if (raw !== "me" && !isIdForm(raw)) {
    path = `${USERS_COLLECTION}/${String((await resolveUserRef(getPage, raw)).id)}`;
  }
  let body: Record<string, unknown>;
  try {
    body = (await getPage(path)) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      throw new OpCliError(
        "NOT_FOUND",
        `user ${raw} was not found.`,
        "check the id, or pass the user's exact login or name; op-cli user list shows them.",
      );
    }
    throw error;
  }
  if (typeof body.id !== "number" || typeof body.name !== "string") {
    throw new OpCliError("API_ERROR", `user ${raw} came back without an id or name.`);
  }
  return {
    id: body.id,
    name: body.name,
    ...(typeof body.login === "string" ? { login: body.login } : {}),
    links: (body._links ?? {}) as UserRecord["links"],
    flat: flattenHalRecord(body),
  };
}

function targetOf(user: UserRecord): string {
  return `user ${user.name} (${String(user.id)})`;
}

/** What `--confirm` accepts for a user: id, login, and exact name; never `me`. */
function acceptsOf(user: UserRecord): Array<string> {
  return [String(user.id), user.name, ...(user.login === undefined ? [] : [user.login])];
}

/** The number of memberships of a user, or undefined when the instance will not say. */
async function membershipCount(getPage: GetPage, user: UserRecord): Promise<number | undefined> {
  const href = user.links.memberships?.href;
  if (typeof href !== "string") {
    return undefined;
  }
  try {
    const page = (await getPage(withPageSize(href, 1))) as { total?: unknown };
    return typeof page.total === "number" ? page.total : undefined;
  } catch (error) {
    if (error instanceof OpCliError) {
      return undefined;
    }
    throw error;
  }
}

function membershipSentence(count: number | undefined, verb: string): string {
  return count === undefined
    ? ""
    : ` They ${verb} ${plural(count, "membership", "memberships")}.`;
}

/** Strips the one line break a pipe or `echo` adds after a password. */
async function readPassword(runtime: StdinRuntime): Promise<string> {
  const readStdin = runtime.readStdin;
  if (readStdin === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "stdin is not readable in this environment.",
      "pipe the password in: op-cli user create ... --password-stdin < password.txt.",
    );
  }
  const password = (await readStdin()).replace(/\r?\n$/, "");
  if (password === "") {
    throw new OpCliError(
      "USAGE_ERROR",
      "--password-stdin read an empty password.",
      "pipe the new user's password on stdin, or leave out --password-stdin to invite by email.",
    );
  }
  return password;
}

/**
 * #98 Users and preferences: `user list|get|create|update|lock|unlock|
 * delete|preferences|preferences-update`. Instance-wide account writes
 * are gated per ADR-0007 (ledger tiers); `create` invites by email unless
 * a password arrives on stdin, and never grants admin (maintainer
 * decision Q4, 2026-12-10).
 */
export const registerUserAccountCommands: UserRegistrar = (user, baseRuntime, helpers) => {
  const runtime = baseRuntime as StdinRuntime;

  const open = async (options: OutputOptions): Promise<{ profile: ActiveProfile; getPage: GetPage }> => {
    const profile = await helpers.openProfile(runtime, options);
    return { profile, getPage: (path) => apiGet(profile.instanceUrl, profile.apiKey, path) };
  };

  const withContext = (command: Command): Command => command
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "accepted like on every command; users are not scoped to a project");

  const withOutput = (command: Command): Command => withContext(
    command
      .option("--json", "emit a flat JSON record")
      .option("--fields <list>", "comma-separated fields to show"),
  );

  user.addCommand(defineCollectionCommand({
    name: "list",
    description: "List the users of the instance (admin or manage users permission)",
    argument: null,
    path: () => USERS_COLLECTION,
    options: (command) => command
      .option("--status <status>", `only users with this status: ${USER_STATUSES.join(", ")}`)
      .option("--name <text>", "only users whose name, login, or email contains the text")
      .option("--group <group>", "only members of this group (id or exact name)"),
    validate: (options) => {
      const status = options.status;
      if (typeof status === "string" && !(USER_STATUSES as ReadonlyArray<string>).includes(status)) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--status "${status}" is not one of ${USER_STATUSES.join(", ")}.`,
          `pass --status with one of: ${USER_STATUSES.join(", ")}.`,
        );
      }
      if (options.name === "") {
        throw new OpCliError("USAGE_ERROR", "--name is empty.", "give --name some text, or leave the flag out.");
      }
    },
    filters: async (options, getPage) => [
      ...(typeof options.status === "string" ? [{ name: "status", operator: "=", values: [options.status] }] : []),
      ...(typeof options.name === "string" ? [{ name: "name", operator: "~", values: [options.name] }] : []),
      // The API takes the group's id; a name is refused (core 18.0.2, despite the spec text).
      ...(typeof options.group === "string"
        ? [{ name: "group", operator: "=", values: [String((await resolveGroupRef(getPage, options.group)).id)] }]
        : []),
    ],
    row: (element) => flattenHalRecord(element),
    columns: USER_COLUMNS,
  }, helpers.collectionRuntime));

  withOutput(
    user
      .command("get")
      .description("Show one user")
      .argument("<user>", "me, id, exact login, or exact name"),
  ).action(async (reference: string, options: OutputOptions) => {
    const { getPage } = await open(options);
    helpers.renderRecord(runtime, options, (await readUser(getPage, reference)).flat);
  });

  withOutput(
    user
      .command("create")
      .description("Invite a new user by email, or create an active account with --password-stdin")
      .option("--email <address>", "email address (required)")
      .option("--login <login>", "login name (an invitation defaults it to the email)")
      .option("--first-name <name>", "first name")
      .option("--last-name <name>", "last name")
      .option("--language <code>", "language code, e.g. en (instance default if omitted)")
      .option("--password-stdin", "read a password from stdin and create an active account instead of inviting"),
  ).action(async (options: OutputOptions & AccountFlags & { passwordStdin?: boolean }) => {
    runtime.setJsonMode(options.json === true);
    const attributes = accountAttributes(options);
    if (attributes.email === undefined) {
      throw new OpCliError(
        "USAGE_ERROR",
        "user create needs --email.",
        "pass --email <address>; OpenProject sends the invitation there.",
      );
    }
    const active = options.passwordStdin === true;
    if (active && (attributes.login === undefined || attributes.firstName === undefined || attributes.lastName === undefined)) {
      throw new OpCliError(
        "USAGE_ERROR",
        "an active account needs --login, --first-name, and --last-name.",
        "pass all three, or leave out --password-stdin to invite by email.",
      );
    }
    const payload: Record<string, unknown> = {
      ...attributes,
      status: active ? "active" : "invited",
      ...(active ? { password: await readPassword(runtime) } : {}),
    };
    const { profile } = await open(options);
    const body = await userWrite(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, USERS_COLLECTION, payload),
      {
        action: "create",
        unknown: UNKNOWN,
        check: `run op-cli user list --name ${String(attributes.email)} before repeating the command, `
          + "so the user is not created twice.",
      },
    );
    const record = flattenHalRecord(body);
    const login = typeof record.login === "string" ? record.login : String(attributes.email);
    helpers.renderRecord(
      runtime,
      options,
      record,
      `user ${login} (${String(record.id)}) was ${active ? "created" : "invited"}`,
    );
  });

  withOutput(
    confirmationOptions(
      user
        .command("update")
        .description("Change another person's account: login, email, names, language, or admin rights")
        .argument("<user>", "me, id, exact login, or exact name")
        .option("--login <login>", "new login name")
        .option("--email <address>", "new email address")
        .option("--first-name <name>", "new first name")
        .option("--last-name <name>", "new last name")
        .option("--language <code>", "new language code, e.g. en")
        .option("--admin", "grant administrator rights")
        .option("--no-admin", "revoke administrator rights"),
      "confirm",
    ),
  ).action(async (
    reference: string,
    options: OutputOptions & AccountFlags & ConfirmationFlags & { admin?: boolean },
  ) => {
    runtime.setJsonMode(options.json === true);
    const wanted: Record<string, unknown> = {
      ...accountAttributes(options),
      ...(options.admin === undefined ? {} : { admin: options.admin }),
    };
    if (Object.keys(wanted).length === 0) {
      throw new OpCliError(
        "USAGE_ERROR",
        "user update needs at least one change.",
        "pass --login, --email, --first-name, --last-name, --language, --admin, or --no-admin.",
      );
    }
    requireKnownFields(options.fields, USER_FIELDS);
    const { profile, getPage } = await open(options);
    const target = await readUser(getPage, reference);
    const changes = Object.entries(wanted).filter(([key, value]) => target.flat[key] !== value);
    if (changes.length === 0) {
      runtime.write(`${targetOf(target)} already has these values; nothing was written.\n`);
      return;
    }
    requireConfirmation(options, {
      command: "user update",
      tier: "confirm",
      target: targetOf(target),
      accepts: acceptsOf(target),
      action: "change",
      preview: `Changes: ${changes
        .map(([key, value]) => `${key}: ${String(target.flat[key])} → ${String(value)}`)
        .join(", ")}.`,
    });
    const body = await userWrite(
      () => apiPatchRaw(
        profile.instanceUrl,
        profile.apiKey,
        `${USERS_COLLECTION}/${String(target.id)}`,
        Object.fromEntries(changes),
      ),
      {
        action: "update",
        unknown: UNKNOWN,
        check: `run op-cli user get ${String(target.id)} to see the stored values before repeating the command.`,
      },
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body), `${targetOf(target)} was updated`);
  });

  withContext(
    confirmationOptions(
      user
        .command("lock")
        .description("Lock a user out of the instance, after explicit confirmation")
        .argument("<user>", "me, id, exact login, or exact name"),
      "confirm",
    ),
  ).action(async (reference: string, options: OutputOptions & ConfirmationFlags) => {
    const { profile, getPage } = await open(options);
    const target = await readUser(getPage, reference);
    if (target.links.lock === undefined) {
      throw new OpCliError(
        "USAGE_ERROR",
        target.flat.status === "locked"
          ? `${targetOf(target)} is already locked.`
          : `${targetOf(target)} cannot be locked by you (status ${String(target.flat.status)}).`,
        `run op-cli user get ${String(target.id)} to see the account's status.`,
      );
    }
    const count = await membershipCount(getPage, target);
    requireConfirmation(options, {
      command: "user lock",
      tier: "confirm",
      target: targetOf(target),
      accepts: acceptsOf(target),
      action: "lock",
      preview: `A locked user cannot sign in or use the API until unlocked.${membershipSentence(count, "keep")}`,
    });
    await userWrite(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, `${USERS_COLLECTION}/${String(target.id)}/lock`, {}),
      {
        action: "lock",
        unknown: UNKNOWN,
        check: `run op-cli user get ${String(target.id)} to see the account's status.`,
      },
    );
    runtime.write(`Locked ${targetOf(target)}.\n`);
  });

  withContext(
    confirmationOptions(
      user
        .command("unlock")
        .description("Unlock a locked user, after explicit confirmation")
        .argument("<user>", "id, exact login, or exact name"),
      "yes",
    ),
  ).action(async (reference: string, options: OutputOptions & ConfirmationFlags) => {
    const { profile, getPage } = await open(options);
    const target = await readUser(getPage, reference);
    if (target.links.unlock === undefined) {
      throw new OpCliError(
        "USAGE_ERROR",
        `${targetOf(target)} is not locked (status ${String(target.flat.status)}).`,
        "only a locked user can be unlocked; op-cli user list --status locked shows them.",
      );
    }
    requireConfirmation(options, {
      command: "user unlock",
      tier: "yes",
      target: targetOf(target),
      action: "unlock",
    });
    await userWrite(
      () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${USERS_COLLECTION}/${String(target.id)}/lock`),
      {
        action: "unlock",
        unknown: UNKNOWN,
        check: `run op-cli user get ${String(target.id)} to see the account's status.`,
      },
    );
    runtime.write(`Unlocked ${targetOf(target)}.\n`);
  });

  withContext(
    confirmationOptions(
      user
        .command("delete")
        .description("Delete a user permanently, after explicit confirmation")
        .argument("<user>", "id, exact login, or exact name"),
      "confirm",
    ),
  ).action(async (reference: string, options: OutputOptions & ConfirmationFlags) => {
    const { profile, getPage } = await open(options);
    const target = await readUser(getPage, reference);
    if (target.links.delete === undefined) {
      throw new OpCliError(
        "PERMISSION_DENIED",
        `${targetOf(target)} cannot be deleted by you; the instance offers no delete for this account.`,
        "an administrator may need to allow user deletion in the instance's user settings, or lock the user instead.",
      );
    }
    const count = await membershipCount(getPage, target);
    requireConfirmation(options, {
      command: "user delete",
      tier: "confirm",
      target: targetOf(target),
      accepts: acceptsOf(target),
      preview: `Deleting a user is irreversible.${membershipSentence(count, "lose")}`,
    });
    await userWrite(
      () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${USERS_COLLECTION}/${String(target.id)}`),
      {
        action: "delete",
        unknown: UNKNOWN,
        check: `run op-cli user get ${String(target.id)} to see whether the user still exists.`,
      },
    );
    // 202: OpenProject deletes the account in a background job.
    runtime.write(
      `Deletion of ${targetOf(target)} was accepted; OpenProject removes it in the background.\n`,
    );
  });

  withOutput(
    user
      .command("preferences")
      .description("Show your own preferences (time zone, formats, reminders, notifications)"),
  ).action(async (options: OutputOptions) => {
    const { getPage } = await open(options);
    helpers.renderRecord(runtime, options, flattenHalRecord(await getPage(MY_PREFERENCES)));
  });

  withOutput(
    user
      .command("preferences-update")
      .description("Change your own time zone, date or time format, or pop-up behaviour")
      .option("--time-zone <zone>", "time zone, e.g. Europe/Paris")
      .option("--date-format <format>", "date format, e.g. %d.%m.%Y")
      .option("--time-format <format>", "time format, e.g. %H:%M")
      .option("--auto-hide-popups", "hide success pop-ups automatically")
      .option("--no-auto-hide-popups", "keep success pop-ups until closed"),
  ).action(async (options: OutputOptions & {
    timeZone?: string;
    dateFormat?: string;
    timeFormat?: string;
    autoHidePopups?: boolean;
  }) => {
    runtime.setJsonMode(options.json === true);
    const payload: Record<string, unknown> = {};
    for (const [key, flag] of [["timeZone", "--time-zone"], ["dateFormat", "--date-format"], ["timeFormat", "--time-format"]] as const) {
      const value = options[key];
      if (value === undefined) {
        continue;
      }
      if (value.trim() === "") {
        throw new OpCliError("USAGE_ERROR", `${flag} is empty.`, `give ${flag} a value, or leave the flag out.`);
      }
      payload[key] = value.trim();
    }
    if (options.autoHidePopups !== undefined) {
      payload.autoHidePopups = options.autoHidePopups;
    }
    if (Object.keys(payload).length === 0) {
      throw new OpCliError(
        "USAGE_ERROR",
        "user preferences-update needs at least one change.",
        "pass --time-zone, --date-format, --time-format, --auto-hide-popups, or --no-auto-hide-popups.",
      );
    }
    requireKnownFields(options.fields, PREFERENCE_FIELDS);
    const { profile } = await open(options);
    const body = await userWrite(
      () => apiPatchRaw(profile.instanceUrl, profile.apiKey, MY_PREFERENCES, payload),
      {
        action: "update",
        unknown: UNKNOWN,
        check: "run op-cli user preferences to see the stored values before repeating the command.",
      },
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body), "your preferences were updated");
  });
};
