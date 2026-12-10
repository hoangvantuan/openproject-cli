import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { defineCollectionCommand, requireKnownFields, type CollectionColumn } from "../core/define.js";
import { OpCliError } from "../core/errors.js";
import type { Feature } from "../core/feature.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiDeleteRaw, apiPatchRaw, apiPostRaw } from "../core/http.js";
import { resolveUserRef, type GetPage, type PrincipalHit } from "../context/principals.js";
import type { UserRegistrar } from "./users.js";
import {
  UNKNOWN_OUTCOME,
  USER_ARGUMENT_HELP,
  openUserConnection,
  readCalendarDate,
  readUserRecord,
  requireRecordId,
  userLabel,
  userRecordWrite,
  type UserOutputOptions,
} from "./user-rates.js";

/**
 * Working hours and personal non-working times hang below a user
 * (ADR-0008): a 404 on either collection of a user that resolved means
 * the instance lacks them.
 */
export const USER_WORKING_TIMES: Feature = { name: "User working times", edition: "community" };

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
const DAY_FIELDS = DAYS.map((day) => `${day}Hours`);

const WORKING_HOURS_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "VALID_FROM", field: "validFrom" },
  { title: "MON", field: "mondayHours" },
  { title: "TUE", field: "tuesdayHours" },
  { title: "WED", field: "wednesdayHours" },
  { title: "THU", field: "thursdayHours" },
  { title: "FRI", field: "fridayHours" },
  { title: "SAT", field: "saturdayHours" },
  { title: "SUN", field: "sundayHours" },
  { title: "AVAILABILITY", field: "availabilityFactor" },
];

/** The fields of a flat working hours record (UserWorkingHoursModel), checked before an update reads. */
const WORKING_HOURS_FIELDS: ReadonlyArray<string> = ["id", "validFrom", ...DAY_FIELDS, "availabilityFactor", "user"];

/** The fields of a flat non-working time (UserNonWorkingTimeModel), checked before an update reads. */
const NON_WORKING_FIELDS: ReadonlyArray<string> = ["id", "startDate", "endDate", "user"];

const NON_WORKING_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "START", field: "startDate" },
  { title: "END", field: "endDate" },
];

/** Seven comma-separated hours, Monday first, each 0 to 24. */
function parseHours(raw: string): Record<string, number> {
  const tokens = raw.split(",").map((token) => token.trim());
  const hours = tokens.map(Number);
  if (
    tokens.length !== DAYS.length
    || tokens.some((token) => !/^\d+(\.\d+)?$/.test(token))
    || hours.some((value) => value > 24)
  ) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--hours "${raw}" is not seven comma-separated hours from 0 to 24.`,
      "give one number per day, Monday to Sunday, e.g. --hours 8,8,8,8,8,0,0.",
    );
  }
  return Object.fromEntries(DAY_FIELDS.map((field, index) => [field, hours[index] ?? 0]));
}

/** A whole percentage from 0 to 100. */
function parseAvailability(raw: string): number {
  const token = raw.trim();
  const value = Number(token);
  if (!/^\d+$/.test(token) || value > 100) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--availability "${raw}" is not a whole percentage from 0 to 100.`,
      "give the share of the working hours the user is available, e.g. --availability 80.",
    );
  }
  return value;
}

/** Today as YYYY-MM-DD in the local time zone. */
function today(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** "8,8,8,8,8,0,0 at 100% availability". */
function weekSummary(record: Record<string, unknown>): string {
  return `${DAY_FIELDS.map((field) => String(record[field])).join(",")} `
    + `at ${String(record.availabilityFactor)}% availability`;
}

function workingHoursPath(userId: number): string {
  return `/api/v3/users/${String(userId)}/working_hours`;
}

function nonWorkingPath(userId: number): string {
  return `/api/v3/users/${String(userId)}/non_working_times`;
}

interface WorkingHoursFlags {
  readonly from?: string;
  readonly hours?: string;
  readonly availability?: string;
}

interface RangeFlags {
  readonly from?: string;
  readonly to?: string;
}

/** Refuses an end before the start, when both are known. */
function requireOrderedRange(start: string | undefined, end: string | undefined): void {
  if (start !== undefined && end !== undefined && end < start) {
    throw new OpCliError(
      "USAGE_ERROR",
      `the last day ${end} is before the first day ${start}.`,
      "give a last day on or after the first day.",
    );
  }
}

/**
 * #102 Working hours and personal non-working times: `user working-hours*`
 * and `user non-working*`. Working hours are dated records of hours per
 * week day; personal non-working times are date ranges the user does not
 * work, on top of the instance-wide work schedule. Deletes are gated
 * (ledger tier `yes`).
 */
export const registerUserWorkingTimeCommands: UserRegistrar = (user, runtime, helpers) => {
  const withContext = (command: Command): Command => command
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "accepted like on every command; users are not scoped to a project");

  const withOutput = (command: Command): Command => withContext(
    command
      .option("--json", "emit a flat JSON record")
      .option("--fields <list>", "comma-separated fields to show"),
  );

  const userArgument = {
    name: "<user>",
    description: USER_ARGUMENT_HELP,
    toId: async (getPage: GetPage, raw: string) => String((await resolveUserRef(getPage, raw)).id),
  };

  /** One record below a user, read before showing or changing it. */
  const readRecord = async (
    getPage: GetPage,
    reference: string,
    id: string,
    kind: { readonly noun: string; readonly path: (userId: number) => string; readonly list: string },
  ): Promise<{ owner: PrincipalHit; record: Record<string, unknown> }> => {
    const owner = await resolveUserRef(getPage, reference);
    const body = await readUserRecord(
      getPage,
      `${kind.path(owner.id)}/${id}`,
      () => new OpCliError(
        "NOT_FOUND",
        `${kind.noun} ${id} of ${userLabel(owner)} was not found.`,
        `run op-cli user ${kind.list} ${String(owner.id)} to list them.`,
      ),
    );
    return { owner, record: flattenHalRecord(body) };
  };

  const WORKING_HOURS = { noun: "working hours record", path: workingHoursPath, list: "working-hours" };
  const NON_WORKING = { noun: "non-working time", path: nonWorkingPath, list: "non-working" };

  // Working hours.

  user.addCommand(defineCollectionCommand({
    name: "working-hours",
    description: "List a user's working hours records (hours per week day, from a date on)",
    argument: userArgument,
    paged: false,
    path: (id) => workingHoursPath(Number(id)),
    feature: { feature: USER_WORKING_TIMES },
    row: (element) => flattenHalRecord(element),
    columns: WORKING_HOURS_COLUMNS,
  }, helpers.collectionRuntime));

  withOutput(
    user
      .command("working-hours-get")
      .description("Show one working hours record of a user")
      .argument("<user>", USER_ARGUMENT_HELP)
      .argument("<id>", "working hours record id"),
  ).action(async (reference: string, id: string, options: UserOutputOptions) => {
    runtime.setJsonMode(options.json === true);
    requireRecordId(id, "working hours record", "op-cli user working-hours <user>");
    const { getPage } = await openUserConnection(runtime, helpers, options);
    helpers.renderRecord(runtime, options, (await readRecord(getPage, reference, id, WORKING_HOURS)).record);
  });

  withOutput(
    user
      .command("working-hours-add")
      .description("Add a working hours record for a user, in effect from a date on")
      .argument("<user>", USER_ARGUMENT_HELP)
      .requiredOption("--from <date>", "first day the record applies, YYYY-MM-DD")
      .requiredOption("--hours <list>", "seven comma-separated hours, Monday to Sunday, e.g. 8,8,8,8,8,0,0")
      .option("--availability <percent>", "share of the hours the user is available, 0 to 100 (default 100)"),
  ).action(async (reference: string, options: UserOutputOptions & WorkingHoursFlags) => {
    runtime.setJsonMode(options.json === true);
    const payload: Record<string, unknown> = {
      validFrom: readCalendarDate(options.from ?? "", "--from"),
      ...parseHours(options.hours ?? ""),
      availabilityFactor: options.availability === undefined ? 100 : parseAvailability(options.availability),
    };
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const owner = await resolveUserRef(getPage, reference);
    const path = workingHoursPath(owner.id);
    const body = await userRecordWrite(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, path, payload),
      {
        action: "create",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user working-hours ${String(owner.id)} before repeating the command, `
          + "so the record is not added twice.",
      },
      { feature: USER_WORKING_TIMES, path },
    );
    const record = flattenHalRecord(body);
    helpers.renderRecord(
      runtime,
      options,
      record,
      `working hours record ${String(record.id)} of ${userLabel(owner)} was added`,
    );
  });

  withOutput(
    user
      .command("working-hours-update")
      .description("Change a working hours record that is not in effect yet (its start date is in the future)")
      .argument("<user>", USER_ARGUMENT_HELP)
      .argument("<id>", "working hours record id")
      .option("--from <date>", "new first day, YYYY-MM-DD")
      .option("--hours <list>", "seven comma-separated hours, Monday to Sunday")
      .option("--availability <percent>", "share of the hours the user is available, 0 to 100"),
  ).action(async (reference: string, id: string, options: UserOutputOptions & WorkingHoursFlags) => {
    runtime.setJsonMode(options.json === true);
    requireRecordId(id, "working hours record", "op-cli user working-hours <user>");
    const wanted: Record<string, unknown> = {
      ...(options.from === undefined ? {} : { validFrom: readCalendarDate(options.from, "--from") }),
      ...(options.hours === undefined ? {} : parseHours(options.hours)),
      ...(options.availability === undefined ? {} : { availabilityFactor: parseAvailability(options.availability) }),
    };
    if (Object.keys(wanted).length === 0) {
      throw new OpCliError(
        "USAGE_ERROR",
        "user working-hours-update needs at least one change.",
        "pass --from, --hours, --availability, or a combination.",
      );
    }
    requireKnownFields(options.fields, WORKING_HOURS_FIELDS);
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const { owner, record } = await readRecord(getPage, reference, id, WORKING_HOURS);
    const target = `working hours record ${id} of ${userLabel(owner)}`;
    if (typeof record.validFrom === "string" && record.validFrom <= today()) {
      throw new OpCliError(
        "USAGE_ERROR",
        `${target} is in effect since ${record.validFrom}; only a record that starts in the future can change.`,
        `add a new record from the day the change applies: op-cli user working-hours-add ${String(owner.id)} --from <date> --hours <list>.`,
      );
    }
    const changes = Object.entries(wanted).filter(([key, value]) => record[key] !== value);
    if (changes.length === 0) {
      runtime.write(`${target} already has these values; nothing was written.\n`);
      return;
    }
    const body = await userRecordWrite(
      () => apiPatchRaw(
        profile.instanceUrl,
        profile.apiKey,
        `${workingHoursPath(owner.id)}/${id}`,
        Object.fromEntries(changes),
      ),
      {
        action: "update",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user working-hours-get ${String(owner.id)} ${id} to see the stored values before repeating the command.`,
      },
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body), `${target} was updated`);
  });

  withContext(
    confirmationOptions(
      user
        .command("working-hours-delete")
        .description("Delete a working hours record, after explicit confirmation")
        .argument("<user>", USER_ARGUMENT_HELP)
        .argument("<id>", "working hours record id"),
      "yes",
    ),
  ).action(async (reference: string, id: string, options: UserOutputOptions & ConfirmationFlags) => {
    requireRecordId(id, "working hours record", "op-cli user working-hours <user>");
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const { owner, record } = await readRecord(getPage, reference, id, WORKING_HOURS);
    const target = `working hours record ${id} of ${userLabel(owner)}`;
    requireConfirmation(options, {
      command: "user working-hours-delete",
      tier: "yes",
      target,
      preview: `It applies from ${String(record.validFrom)}: ${weekSummary(record)}. `
        + "The user's capacity falls back to the record before it.",
    });
    await userRecordWrite(
      () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${workingHoursPath(owner.id)}/${id}`),
      {
        action: "delete",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user working-hours ${String(owner.id)} to see whether the record still exists.`,
      },
    );
    runtime.write(`Deleted ${target}.\n`);
  });

  // Personal non-working times.

  user.addCommand(defineCollectionCommand({
    name: "non-working",
    description: "List a user's personal non-working times (default: this year)",
    argument: userArgument,
    paged: false,
    options: (command) => command.option("--year <yyyy>", "the calendar year to list instead of this year"),
    validate: (options) => {
      const year = options.year;
      if (typeof year === "string" && !/^\d{4}$/.test(year.trim())) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--year "${year}" is not a year.`,
          "write the year with four digits, for example 2026.",
        );
      }
    },
    path: (id, options) => typeof options.year === "string"
      ? `${nonWorkingPath(Number(id))}?year=${options.year.trim()}`
      : nonWorkingPath(Number(id)),
    feature: { feature: USER_WORKING_TIMES },
    row: (element) => flattenHalRecord(element),
    columns: NON_WORKING_COLUMNS,
  }, helpers.collectionRuntime));

  withOutput(
    user
      .command("non-working-get")
      .description("Show one personal non-working time of a user")
      .argument("<user>", USER_ARGUMENT_HELP)
      .argument("<id>", "non-working time id"),
  ).action(async (reference: string, id: string, options: UserOutputOptions) => {
    runtime.setJsonMode(options.json === true);
    requireRecordId(id, "non-working time", "op-cli user non-working <user>");
    const { getPage } = await openUserConnection(runtime, helpers, options);
    helpers.renderRecord(runtime, options, (await readRecord(getPage, reference, id, NON_WORKING)).record);
  });

  withOutput(
    user
      .command("non-working-add")
      .description("Add a personal non-working time (days off) for a user")
      .argument("<user>", USER_ARGUMENT_HELP)
      .requiredOption("--from <date>", "first day off, YYYY-MM-DD")
      .option("--to <date>", "last day off, YYYY-MM-DD (default: --from, a single day)"),
  ).action(async (reference: string, options: UserOutputOptions & RangeFlags) => {
    runtime.setJsonMode(options.json === true);
    const startDate = readCalendarDate(options.from ?? "", "--from");
    const endDate = options.to === undefined ? startDate : readCalendarDate(options.to, "--to");
    requireOrderedRange(startDate, endDate);
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const owner = await resolveUserRef(getPage, reference);
    const path = nonWorkingPath(owner.id);
    const body = await userRecordWrite(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, path, { startDate, endDate }),
      {
        action: "create",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user non-working ${String(owner.id)} --year ${startDate.slice(0, 4)} `
          + "before repeating the command, so the days are not added twice.",
      },
      { feature: USER_WORKING_TIMES, path },
    );
    const record = flattenHalRecord(body);
    helpers.renderRecord(
      runtime,
      options,
      record,
      `non-working time ${String(record.id)} of ${userLabel(owner)} was added`,
    );
  });

  withOutput(
    user
      .command("non-working-update")
      .description("Change the first or last day of a personal non-working time")
      .argument("<user>", USER_ARGUMENT_HELP)
      .argument("<id>", "non-working time id")
      .option("--from <date>", "new first day off, YYYY-MM-DD")
      .option("--to <date>", "new last day off, YYYY-MM-DD"),
  ).action(async (reference: string, id: string, options: UserOutputOptions & RangeFlags) => {
    runtime.setJsonMode(options.json === true);
    requireRecordId(id, "non-working time", "op-cli user non-working <user>");
    const startDate = options.from === undefined ? undefined : readCalendarDate(options.from, "--from");
    const endDate = options.to === undefined ? undefined : readCalendarDate(options.to, "--to");
    if (startDate === undefined && endDate === undefined) {
      throw new OpCliError(
        "USAGE_ERROR",
        "user non-working-update needs at least one change.",
        "pass --from, --to, or both.",
      );
    }
    requireOrderedRange(startDate, endDate);
    requireKnownFields(options.fields, NON_WORKING_FIELDS);
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const { owner, record } = await readRecord(getPage, reference, id, NON_WORKING);
    const target = `non-working time ${id} of ${userLabel(owner)}`;
    // One side changed: check it against the stored other side before writing.
    requireOrderedRange(
      startDate ?? String(record.startDate),
      endDate ?? String(record.endDate),
    );
    const wanted = { startDate, endDate };
    const changes = Object.entries(wanted)
      .filter(([key, value]) => value !== undefined && record[key] !== value);
    if (changes.length === 0) {
      runtime.write(`${target} already has these values; nothing was written.\n`);
      return;
    }
    const body = await userRecordWrite(
      () => apiPatchRaw(
        profile.instanceUrl,
        profile.apiKey,
        `${nonWorkingPath(owner.id)}/${id}`,
        Object.fromEntries(changes),
      ),
      {
        action: "update",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user non-working-get ${String(owner.id)} ${id} to see the stored values before repeating the command.`,
      },
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body), `${target} was updated`);
  });

  withContext(
    confirmationOptions(
      user
        .command("non-working-delete")
        .description("Delete a personal non-working time, after explicit confirmation")
        .argument("<user>", USER_ARGUMENT_HELP)
        .argument("<id>", "non-working time id"),
      "yes",
    ),
  ).action(async (reference: string, id: string, options: UserOutputOptions & ConfirmationFlags) => {
    requireRecordId(id, "non-working time", "op-cli user non-working <user>");
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const { owner, record } = await readRecord(getPage, reference, id, NON_WORKING);
    const target = `non-working time ${id} of ${userLabel(owner)}`;
    requireConfirmation(options, {
      command: "user non-working-delete",
      tier: "yes",
      target,
      preview: `It covers ${String(record.startDate)} to ${String(record.endDate)}; `
        + "the user is available on those days again, as far as the work schedule allows.",
    });
    await userRecordWrite(
      () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${nonWorkingPath(owner.id)}/${id}`),
      {
        action: "delete",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user non-working ${String(owner.id)} to see whether the record still exists.`,
      },
    );
    runtime.write(`Deleted ${target}.\n`);
  });
};
