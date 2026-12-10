import { emitRows, rowViewOf, type CollectionColumn } from "../core/define.js";
import { OpCliError, refuseCombined } from "../core/errors.js";
import { requireFeature, type Feature } from "../core/feature.js";
import { filtersQuery, type WpFilter } from "../core/filters.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiGet } from "../core/http.js";
import { halElements } from "../core/paginate.js";
import type { ActiveProfile } from "../context/profile.js";
import type { GroupRegistrar } from "./wp.js";

/**
 * The work schedule: the instance-wide working week days and non-working
 * days that scheduling uses. API v3 only reads it (an administrator sets
 * it in the UI), so every command here is a read and none is dangerous.
 */
export const WORK_SCHEDULE: Feature = { name: "Work schedule", edition: "community" };

const DAYS_ROOT = "/api/v3/days";
const WEEK_ROOT = "/api/v3/days/week";
const NON_WORKING_ROOT = "/api/v3/days/non_working";

const DAY_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "DATE", field: "date" },
  { title: "NAME", field: "name" },
  { title: "WORKING", field: "working" },
];

const WEEK_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "DAY", field: "day" },
  { title: "NAME", field: "name" },
  { title: "WORKING", field: "working" },
];

const NON_WORKING_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "DATE", field: "date" },
  { title: "NAME", field: "name" },
];

/** ISO week day numbers by English name: 1 is Monday, 7 is Sunday. */
const WEEK_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

type ReadOptions = {
  json?: boolean;
  fields?: string;
  profile?: string;
};

type WindowOptions = ReadOptions & {
  from?: string;
  to?: string;
};

type DaysOptions = WindowOptions & {
  working?: boolean;
  nonWorking?: boolean;
};

type NonWorkingOptions = WindowOptions & {
  year?: string;
};

/** The date a YYYY-MM-DD argument names, refused unless it is a real calendar date. */
function calendarDate(raw: string, what: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (match !== null) {
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day) {
      return raw.trim();
    }
  }
  throw new OpCliError(
    "USAGE_ERROR",
    `${what} "${raw}" is not a date.`,
    "dates are written YYYY-MM-DD, for example 2026-12-25.",
  );
}

/**
 * The date clause of a --from/--to window, or none. Both ends or neither:
 * the API's default window differs per endpoint, so a half-open window
 * would read a range the caller did not name.
 */
function windowClause(options: WindowOptions, defaultWindow: string): WpFilter | undefined {
  if (options.from === undefined && options.to === undefined) {
    return undefined;
  }
  if (options.from === undefined || options.to === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${options.from === undefined ? "--to" : "--from"} needs ${options.from === undefined ? "--from" : "--to"} too.`,
      `pass both --from and --to, or neither for the instance's default window (${defaultWindow}).`,
    );
  }
  const from = calendarDate(options.from, "--from");
  const to = calendarDate(options.to, "--to");
  if (from > to) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--from ${from} is after --to ${to}.`,
      "the window runs from --from to --to, both included.",
    );
  }
  return { name: "date", operator: "<>d", values: [from, to] };
}

/** The ISO week day (1-7) a number or an English day name names. */
function weekDayNumber(raw: string): number {
  const token = raw.trim().toLowerCase();
  if (/^[1-7]$/.test(token)) {
    return Number(token);
  }
  const index = WEEK_DAYS.indexOf(token);
  if (index >= 0) {
    return index + 1;
  }
  throw new OpCliError(
    "USAGE_ERROR",
    `"${raw}" is not a week day.`,
    "name a week day as 1 (Monday) to 7 (Sunday) or by its English name, such as friday.",
  );
}

function withFilters(path: string, filters: ReadonlyArray<WpFilter>): string {
  return filters.length === 0 ? path : `${path}?filters=${filtersQuery(filters)}`;
}

/** Every element of a days collection, flat; a missing root is FEATURE_UNAVAILABLE. */
async function readRows(profile: ActiveProfile, path: string): Promise<Array<Record<string, unknown>>> {
  const getPage = (page: string): Promise<unknown> => apiGet(profile.instanceUrl, profile.apiKey, page);
  return requireFeature(WORK_SCHEDULE, path, async () => {
    const rows: Array<Record<string, unknown>> = [];
    for await (const element of halElements<unknown>(getPage, path)) {
      rows.push(flattenHalRecord(element));
    }
    return rows;
  });
}

/**
 * One day resource. A 404 means the day or the whole feature is missing,
 * so the week root is read to tell them apart: missing too →
 * FEATURE_UNAVAILABLE, present → the day itself is NOT_FOUND, worded by
 * the caller. requireFeatureBelow reads the other way round (its parent is
 * a resource, whose presence means the feature is missing), so it does
 * not fit here.
 */
async function readOne(
  profile: ActiveProfile,
  path: string,
  missing: () => OpCliError,
): Promise<Record<string, unknown>> {
  try {
    return flattenHalRecord(await apiGet(profile.instanceUrl, profile.apiKey, path));
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      await requireFeature(WORK_SCHEDULE, WEEK_ROOT, () => apiGet(profile.instanceUrl, profile.apiKey, WEEK_ROOT));
      throw missing();
    }
    throw error;
  }
}

/** The `schedule` group: working days and non-working days, instance-wide. */
export const registerScheduleGroup: GroupRegistrar = (program, runtime, helpers) => {
  const schedule = program
    .command("schedule")
    .description("Inspect the instance-wide work schedule: working week days and non-working days (read-only)");

  schedule
    .command("days")
    .description("List days with their working status (default window: this month and the next)")
    .option("--from <date>", "first day of the window, YYYY-MM-DD (needs --to)")
    .option("--to <date>", "last day of the window, YYYY-MM-DD (needs --from)")
    .option("--working", "only working days")
    .option("--non-working", "only non-working days (weekend days and non-working days)")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (options: DaysOptions) => {
      runtime.setJsonMode(options.json === true);
      rowViewOf(DAY_COLUMNS, options);
      refuseCombined(
        [options.working === true ? "--working" : undefined, options.nonWorking === true ? "--non-working" : undefined],
        "pass one of --working or --non-working, or neither for every day.",
      );
      const filters: Array<WpFilter> = [];
      const window = windowClause(options, "this month and the next");
      if (window !== undefined) {
        filters.push(window);
      }
      if (options.working === true || options.nonWorking === true) {
        filters.push({ name: "working", operator: "=", values: [options.working === true ? "t" : "f"] });
      }
      const profile = await helpers.openProfile(runtime, options);
      emitRows(helpers.collectionRuntime, DAY_COLUMNS, await readRows(profile, withFilters(DAYS_ROOT, filters)), options);
    });

  schedule
    .command("day")
    .description("Show one day: its name, working status, and why it is not a working day")
    .argument("<date>", "the day, YYYY-MM-DD")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (raw: string, options: ReadOptions) => {
      runtime.setJsonMode(options.json === true);
      const date = calendarDate(raw, "day");
      const profile = await helpers.openProfile(runtime, options);
      const record = await readOne(profile, `${DAYS_ROOT}/${date}`, () => new OpCliError(
        "NOT_FOUND",
        `day ${date} was not found.`,
        "run op-cli schedule days --from <date> --to <date> to see the days the instance knows.",
      ));
      helpers.renderRecord(runtime, options, record);
    });

  schedule
    .command("week")
    .description("List the seven week days and which of them are working days")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (options: ReadOptions) => {
      runtime.setJsonMode(options.json === true);
      rowViewOf(WEEK_COLUMNS, options);
      const profile = await helpers.openProfile(runtime, options);
      emitRows(helpers.collectionRuntime, WEEK_COLUMNS, await readRows(profile, WEEK_ROOT), options);
    });

  schedule
    .command("week-day")
    .description("Show one week day and whether it is a working day")
    .argument("<day>", "1 (Monday) to 7 (Sunday), or an English day name such as friday")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (raw: string, options: ReadOptions) => {
      runtime.setJsonMode(options.json === true);
      const day = weekDayNumber(raw);
      const profile = await helpers.openProfile(runtime, options);
      const record = await readOne(profile, `${WEEK_ROOT}/${String(day)}`, () => new OpCliError(
        "NOT_FOUND",
        `week day ${String(day)} was not found.`,
        "run op-cli schedule week to see the week days.",
      ));
      helpers.renderRecord(runtime, options, record);
    });

  schedule
    .command("non-working")
    .description("List the non-working days (holidays) an administrator set (default window: this year)")
    .option("--from <date>", "first day of the window, YYYY-MM-DD (needs --to)")
    .option("--to <date>", "last day of the window, YYYY-MM-DD (needs --from)")
    .option("--year <yyyy>", "the whole calendar year, instead of --from/--to")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (options: NonWorkingOptions) => {
      runtime.setJsonMode(options.json === true);
      rowViewOf(NON_WORKING_COLUMNS, options);
      let window: WpFilter | undefined;
      if (options.year !== undefined) {
        refuseCombined(
          ["--year", options.from !== undefined ? "--from" : options.to !== undefined ? "--to" : undefined],
          "pass --year for a whole year, or --from and --to for another window.",
        );
        if (!/^\d{4}$/.test(options.year.trim())) {
          throw new OpCliError(
            "USAGE_ERROR",
            `--year "${options.year}" is not a year.`,
            "write the year with four digits, for example 2026.",
          );
        }
        const year = options.year.trim();
        window = { name: "date", operator: "<>d", values: [`${year}-01-01`, `${year}-12-31`] };
      } else {
        window = windowClause(options, "this year");
      }
      const profile = await helpers.openProfile(runtime, options);
      const path = withFilters(NON_WORKING_ROOT, window === undefined ? [] : [window]);
      emitRows(helpers.collectionRuntime, NON_WORKING_COLUMNS, await readRows(profile, path), options);
    });

  schedule
    .command("non-working-day")
    .description("Show one non-working day (holiday) by its date")
    .argument("<date>", "the day, YYYY-MM-DD")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated fields to show")
    .option("--profile <name>", "use this profile for this command only")
    .action(async (raw: string, options: ReadOptions) => {
      runtime.setJsonMode(options.json === true);
      const date = calendarDate(raw, "day");
      const profile = await helpers.openProfile(runtime, options);
      const record = await readOne(profile, `${NON_WORKING_ROOT}/${date}`, () => new OpCliError(
        "NOT_FOUND",
        `${date} is not a non-working day.`,
        "run op-cli schedule non-working to list the non-working days; a weekend day is listed by op-cli schedule days.",
      ));
      helpers.renderRecord(runtime, options, record);
    });
};
