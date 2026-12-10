import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { emitRows, rowViewOf, type ParsedOptions } from "../core/define.js";
import {
  OpCliError,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { requireFeature, requireFeatureBelow, type Feature } from "../core/feature.js";
import { flattenHalRecord, isFlatLink } from "../core/hal.js";
import { apiDeleteRaw, apiGet, apiPatchRaw, apiPostRaw } from "../core/http.js";
import { halNextPath } from "../core/paginate.js";
import { isIdForm } from "../context/resolve.js";
import type { ActiveProfile } from "../context/profile.js";
import type { GroupRegistrar, GroupRuntime, WpRegistrar, WpHelpers } from "./wp.js";

/**
 * Reminders: personal, dated prompts about one work package. The API
 * shows each user only their own active reminders, so every command here
 * sees the caller's reminders and nobody else's.
 */
export const REMINDERS: Feature = { name: "Reminders", edition: "community" };

const REMINDERS_ROOT = "/api/v3/reminders";

const REMINDER_COLUMNS = [
  { title: "ID", field: "id" },
  { title: "REMIND AT", field: "remindAt" },
  { title: "NOTE", field: "note" },
  { title: "WORK PACKAGE", field: "remindable" },
] as const;

/** The attributes a reminder record has; --fields is checked against them before a write. */
const REMINDER_RECORD_SHAPE: Record<string, unknown> = Object.fromEntries(
  ["id", "note", "remindAt", "creator", "remindable"].map((field) => [field, null]),
);

/** The time a bare date stands for: 09:00 local time. */
const DEFAULT_HOUR = 9;

const AT_FORMS = "YYYY-MM-DD (09:00 local time), YYYY-MM-DDTHH:MM in local time, "
  + "or either with an offset such as 2026-12-11T09:00+07:00 or Z";

type Runtime = Pick<GroupRuntime, "resolve" | "write" | "writeErr" | "setJsonMode">;

interface CommonOptions {
  json?: boolean;
  fields?: string;
  profile?: string;
}

/** One reminder as a flat record (ADR-0003); a note the API omits reads as null. */
function reminderRow(element: unknown): Record<string, unknown> {
  const record = flattenHalRecord(element);
  return { ...record, note: typeof record.note === "string" && record.note !== "" ? record.note : null };
}

function requireReminderId(reference: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `reminder "${reference}" is not an id.`,
      "reminders are addressed by their numeric id; run op-cli reminder list.",
    );
  }
}

function isRealDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day;
}

/**
 * The instant a `--at` value names, as the UTC ISO date-time the API
 * takes. A bare date is the YYYY-MM-DD form every other date flag
 * accepts, at 09:00 local time; a time without an offset is local time.
 * Whether the instant is in the past is the instance's call (422).
 */
export function parseRemindAt(raw: string, flag = "--at"): string {
  const token = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?)?$/i
    .exec(token);
  const refuse = (): never => {
    throw new OpCliError(
      "USAGE_ERROR",
      `${flag} "${raw}" is not a date-time.`,
      `${flag} accepts ${AT_FORMS}.`,
    );
  };
  if (match === null) {
    return refuse();
  }
  const [year, month, day] = [match[1], match[2], match[3]].map(Number) as [number, number, number];
  const hour = match[4] === undefined ? DEFAULT_HOUR : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const zone = match[7];
  if (!isRealDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    return refuse();
  }
  let instant: Date;
  if (zone === undefined) {
    instant = new Date(year, month - 1, day, hour, minute, second);
  } else {
    let offsetMinutes = 0;
    if (zone.toUpperCase() !== "Z") {
      const digits = zone.slice(1).replace(":", "");
      const offsetHours = Number(digits.slice(0, 2));
      const offsetRest = Number(digits.slice(2));
      if (offsetHours > 23 || offsetRest > 59) {
        return refuse();
      }
      offsetMinutes = (zone.startsWith("-") ? -1 : 1) * (offsetHours * 60 + offsetRest);
    }
    instant = new Date(Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000);
  }
  return instant.toISOString().replace(/\.000Z$/, "Z");
}

/** --note "" clears the note on update; on create an empty note is the same as none. */
function noteBody(note: string | undefined): Record<string, string> {
  return note === undefined ? {} : { note };
}

interface ReminderPage {
  readonly total?: unknown;
  readonly _embedded?: { readonly elements?: ReadonlyArray<unknown> };
  readonly _links?: { readonly nextByOffset?: { readonly href?: string } };
}

/**
 * Every reminder of a collection, as rows. The responses carry paging
 * fields (pageSize 30) though the API documents no parameters and 18.0
 * ignores pageSize, so the walk follows nextByOffset when present and
 * warns when rows are still missing; a user has few active reminders, so
 * there is no --limit/--all. `guard` wraps the first read only: the
 * feature check (ADR-0008).
 */
async function readReminders(
  profile: ActiveProfile,
  path: string,
  guard: (read: () => Promise<unknown>) => Promise<unknown>,
  warn: (text: string) => void,
): Promise<Array<Record<string, unknown>>> {
  const get = (page: string): Promise<unknown> => apiGet(profile.instanceUrl, profile.apiKey, page);
  const rows: Array<Record<string, unknown>> = [];
  let page = await guard(() => get(path)) as ReminderPage | null;
  const total = page?.total;
  for (;;) {
    rows.push(...(page?._embedded?.elements ?? []).map(reminderRow));
    const next = halNextPath(page?._links?.nextByOffset?.href);
    if (next === undefined) {
      if (typeof total === "number" && total > rows.length) {
        warn(`Showing ${String(rows.length)} of ${String(total)} reminders; the instance returned no further page.\n`);
      }
      return rows;
    }
    page = await get(next) as ReminderPage | null;
  }
}

async function remindersOf(
  profile: ActiveProfile,
  warn: (text: string) => void,
): Promise<Array<Record<string, unknown>>> {
  return readReminders(profile, REMINDERS_ROOT, (read) => requireFeature(REMINDERS, REMINDERS_ROOT, read), warn);
}

async function openProfile(
  runtime: Runtime,
  helpers: WpHelpers,
  options: CommonOptions,
): Promise<ActiveProfile> {
  return helpers.openProfile(runtime, options);
}

/** The one reminder of the caller with this id, read from the list (the API has no single read). */
async function findReminder(profile: ActiveProfile, reference: string): Promise<Record<string, unknown>> {
  const found = (await remindersOf(profile, () => undefined)).find((row) => String(row.id) === reference);
  if (found === undefined) {
    throw new OpCliError(
      "NOT_FOUND",
      `reminder ${reference} is not among your active reminders.`,
      "run op-cli reminder list; reminders are personal and a past one is no longer active.",
    );
  }
  return found;
}

function describeTarget(row: Record<string, unknown>): string {
  const wp = row.remindable;
  const wpText = isFlatLink(wp) && wp.id !== null
    ? `work package ${String(wp.id)}${wp.name === null ? "" : ` (${wp.name})`}`
    : "its work package";
  const note = typeof row.note === "string" ? `, note "${row.note}"` : "";
  return `Reminds at ${String(row.remindAt)} about ${wpText}${note}.`;
}

const WP_COMMON = (command: Command, json: string): Command => command
  .option("--json", json)
  .option("--fields <list>", "comma-separated columns to show")
  .option("--profile <name>", "use this profile for this command only")
  .option("--project <name-or-id>", "override the profile default project");

/** `wp reminders <id>` and `wp remind <id> --at <datetime>`. */
export const registerWpReminderCommands: WpRegistrar = (wp, runtime, helpers) => {
  WP_COMMON(wp.command("reminders")
    .description("List your active reminders on one work package (reminders are personal)")
    .argument("<id>", "work package id"), "emit a flat JSON array")
    .action(async (reference: string, options: ParsedOptions) => {
      runtime.setJsonMode(options.json === true);
      // --fields misuse is refused before any traffic.
      rowViewOf(REMINDER_COLUMNS, options);
      helpers.requireWpId(reference);
      const profile = await helpers.openProfile(runtime, options as CommonOptions & { project?: string });
      const path = `/api/v3/work_packages/${reference}/reminders`;
      const rows = await readReminders(profile, path, (read) => requireFeatureBelow(
        REMINDERS,
        path,
        async () => {
          try {
            return await apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/work_packages/${reference}`);
          } catch (error) {
            if (error instanceof OpCliError && error.code === "NOT_FOUND") {
              throw new OpCliError(
                "NOT_FOUND",
                `work package ${reference} does not exist or is not visible to you.`,
                "check the id; run op-cli wp list to find work packages.",
              );
            }
            throw error;
          }
        },
        read,
      ), runtime.writeErr);
      emitRows(runtime, REMINDER_COLUMNS, rows, options);
    });

  WP_COMMON(wp.command("remind")
    .description("Set a personal reminder on one work package (one active reminder per work package)")
    .argument("<id>", "work package id")
    .requiredOption("--at <datetime>", `when to remind: ${AT_FORMS}`)
    .option("--note <text>", "note shown with the reminder"), "emit a flat JSON record")
    .action(async (reference: string, options: CommonOptions & {
      at: string;
      note?: string;
      project?: string;
    }) => {
      helpers.requireWpId(reference);
      const remindAt = parseRemindAt(options.at);
      const profile = await helpers.openProfile(runtime, options);
      const wording: WriteWording = {
        action: "create",
        unknown: "whether the reminder was set is unknown",
        check: `run op-cli wp reminders ${reference} before repeating the command.`,
      };
      const response = await unknownIfUnfinished(
        () => apiPostRaw(
          profile.instanceUrl,
          profile.apiKey,
          `/api/v3/work_packages/${reference}/reminders`,
          { remindAt, ...noteBody(options.note === "" ? undefined : options.note) },
        ),
        wording,
      );
      if (response.status === 409) {
        throw new OpCliError(
          "CONFLICT",
          `you already have an active reminder on work package ${reference}; only one is allowed.`,
          `run op-cli wp reminders ${reference}, then op-cli reminder update <reminder-id>.`,
        );
      }
      if (response.status === 404) {
        throw new OpCliError(
          "NOT_FOUND",
          `work package ${reference} does not exist or is not visible to you.`,
          "check the id; run op-cli wp list to find work packages.",
        );
      }
      if (response.status < 200 || response.status >= 300) {
        throw writeFailure(response.status, response.body, wording);
      }
      const row = reminderRow(response.body);
      helpers.renderRecord(runtime, options, row, `reminder ${String(row.id)} was created`);
    });
};

/** `reminder list|update|delete`. */
export const registerReminderGroup: GroupRegistrar = (program, runtime, helpers) => {
  const reminder = program
    .command("reminder")
    .description("List, change and delete your personal work package reminders");

  reminder.command("list")
    .description("List your active reminders across all work packages")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (options: ParsedOptions) => {
      runtime.setJsonMode(options.json === true);
      rowViewOf(REMINDER_COLUMNS, options);
      const profile = await openProfile(runtime, helpers, options as CommonOptions);
      emitRows(runtime, REMINDER_COLUMNS, await remindersOf(profile, runtime.writeErr), options);
    });

  reminder.command("update")
    .description("Change the time or note of one of your reminders")
    .argument("<reminder-id>", "id of the reminder, as listed by `reminder list`")
    .option("--at <datetime>", `new time: ${AT_FORMS}`)
    .option("--note <text>", 'new note; "" clears it')
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (reference: string, options: CommonOptions & { at?: string; note?: string }) => {
      runtime.setJsonMode(options.json === true);
      requireReminderId(reference);
      if (options.at === undefined && options.note === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "reminder update needs something to change.",
          "pass --at, --note, or both.",
        );
      }
      helpers.selectedFields(options.fields, REMINDER_RECORD_SHAPE);
      const body = {
        ...(options.at === undefined ? {} : { remindAt: parseRemindAt(options.at) }),
        ...noteBody(options.note),
      };
      const profile = await openProfile(runtime, helpers, options);
      const wording: WriteWording = {
        action: "update",
        unknown: "whether the reminder changed is unknown",
        check: "run op-cli reminder list before repeating the command.",
      };
      const response = await unknownIfUnfinished(
        () => apiPatchRaw(profile.instanceUrl, profile.apiKey, `${REMINDERS_ROOT}/${reference}`, body),
        wording,
      );
      if (response.status === 404) {
        throw new OpCliError(
          "NOT_FOUND",
          `reminder ${reference} is not among your active reminders.`,
          "run op-cli reminder list; reminders are personal and a past one is no longer active.",
        );
      }
      if (response.status < 200 || response.status >= 300) {
        throw writeFailure(response.status, response.body, wording);
      }
      helpers.renderRecord(runtime, options, reminderRow(response.body));
    });

  confirmationOptions(reminder.command("delete")
    .description("Delete one of your reminders after explicit confirmation")
    .argument("<reminder-id>", "id of the reminder, as listed by `reminder list`"), "yes")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (reference: string, options: { profile?: string } & ConfirmationFlags) => {
      requireReminderId(reference);
      const profile = await openProfile(runtime, helpers, options);
      const row = await findReminder(profile, reference);
      requireConfirmation(options, {
        command: "reminder delete",
        tier: "yes",
        target: `reminder ${reference}`,
        preview: describeTarget(row),
      });
      const wording: WriteWording = {
        action: "delete",
        unknown: "whether the reminder was deleted is unknown",
        check: "run op-cli reminder list before repeating the command.",
      };
      const response = await unknownIfUnfinished(
        () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${REMINDERS_ROOT}/${reference}`),
        wording,
      );
      if (response.status >= 400) {
        throw writeFailure(response.status, response.body, wording);
      }
      runtime.write(`Deleted reminder ${reference}.\n`);
    });
};
