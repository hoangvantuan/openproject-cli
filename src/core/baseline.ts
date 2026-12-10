import { OpCliError } from "./errors.js";
import { rewordIfNotOffered, type Feature } from "./feature.js";
import { flattenHalRecord } from "./hal.js";

/**
 * A baseline compares work packages with an earlier moment (CONTEXT.md
 * "Baseline"). OpenProject calls the feature baseline comparison; a
 * baseline older than one day needs an Enterprise token (spec,
 * `timestamps` parameter), so a refusal is reworded only when the
 * instance's `availableFeatures` lacks `baseline_comparison`.
 */
export const BASELINE: Feature = { name: "Baseline comparison", edition: "enterprise" };

const BASELINE_KEY = "baseline_comparison";

/** The `--baseline <when>` help text, shared by `wp list` and `query run`. */
export const BASELINE_HELP =
  "compare with an earlier moment: yesterday, last-working-day, last-week, last-month, "
  + "a date (YYYY-MM-DD) or a date-time with a zone (2026-11-01T08:00:00Z); "
  + "older than yesterday is Enterprise only";

/** The keywords, mapped to OpenProject's relative timestamp words. */
const KEYWORDS: Readonly<Record<string, string>> = {
  yesterday: "oneDayAgo",
  "last-working-day": "lastWorkingDay",
  "last-week": "oneWeekAgo",
  "last-month": "oneMonthAgo",
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** A UTC offset in OpenProject's "+HH:MM" form, for the local zone at `at`. */
function offsetOf(at: Date): string {
  const minutes = -at.getTimezoneOffset();
  const absolute = Math.abs(minutes);
  const hours = String(Math.floor(absolute / 60)).padStart(2, "0");
  return `${minutes < 0 ? "-" : "+"}${hours}:${String(absolute % 60).padStart(2, "0")}`;
}

function usage(message: string): OpCliError {
  return new OpCliError(
    "USAGE_ERROR",
    message,
    `pass --baseline ${Object.keys(KEYWORDS).join(", ")}, a date (YYYY-MM-DD) `
      + "or a date-time with a zone (2026-11-01T08:00:00Z).",
  );
}

/**
 * The baseline timestamp OpenProject takes for `--baseline <when>`, or
 * undefined without the flag. Keywords become the relative words at local
 * midnight (`oneWeekAgo@00:00+07:00`), so the moment follows the calendar
 * the way the web UI's baseline does; dates and date-times go as given.
 * Refused before any traffic: an unknown value, an impossible date, a
 * moment in the future.
 */
export function parseBaseline(raw: string | undefined, now: Date): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = raw.trim();
  const keyword = KEYWORDS[value];
  if (keyword !== undefined) {
    return `${keyword}@00:00${offsetOf(now)}`;
  }
  if (!DATE.test(value) && !DATE_TIME.test(value)) {
    throw usage(`--baseline "${raw}" is not a known moment.`);
  }
  // Date rolls 2026-02-30 over to March: a real date reads back unchanged.
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  const at = DATE.test(value) ? day : new Date(value);
  if (Number.isNaN(at.getTime()) || Number.isNaN(day.getTime())
    || day.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw usage(`--baseline "${raw}" is not a real date.`);
  }
  if (at.getTime() > now.getTime()) {
    throw usage(`--baseline "${raw}" is in the future; a baseline is an earlier moment.`);
  }
  return value;
}

/** The path with the baseline and the current moment as its `timestamps`. */
export function withBaseline(path: string, timestamp: string): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}timestamps=${encodeURIComponent(`${timestamp},PT0S`)}`;
}

/**
 * A page reader for a baseline listing: a refusal is reworded to
 * FEATURE_UNAVAILABLE only when the instance does not offer baseline
 * comparison (a Community instance asked for a baseline older than one
 * day); anything else stands.
 */
export function baselineReader(
  read: (path: string) => Promise<unknown>,
  getPage: (path: string) => Promise<unknown>,
): (path: string) => Promise<unknown> {
  return (path) => rewordIfNotOffered(BASELINE, BASELINE_KEY, getPage, path, () => read(path));
}

/** How a work package compares with the baseline. */
export type BaselineState = "new" | "left" | "changed" | "unchanged";

interface Meta {
  readonly exists?: unknown;
  readonly matchesFilters?: unknown;
}

interface BaselineElement {
  readonly _meta?: Meta;
  readonly _embedded?: { readonly attributesByTimestamp?: ReadonlyArray<Record<string, unknown>> };
}

/** The flat record without the response's `_meta` bookkeeping. */
function withoutMeta(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== "_meta"));
}

/**
 * The flat record of one work package of a baseline listing (ADR-0003),
 * with `baseline` added: `state` (new: did not exist or did not match the
 * filters then; left: no longer matches; changed; unchanged), `existed`
 * and `matched` at the baseline, and `changed`, the baseline's values of
 * the attributes that differ (links flattened like the record's own).
 * The response's `_meta` bookkeeping is left out.
 */
export function baselineRecord(element: unknown): Record<string, unknown> {
  const record = withoutMeta(flattenHalRecord(element));
  const hal = element as BaselineElement;
  const then = hal._embedded?.attributesByTimestamp?.[0] ?? {};
  const meta = (then._meta ?? {}) as Meta;
  const changed = withoutMeta(flattenHalRecord(then));
  const existed = meta.exists === true;
  const matched = existed && meta.matchesFilters === true;
  const matchesNow = hal._meta?.exists !== false && hal._meta?.matchesFilters !== false;
  const state: BaselineState = !matched
    ? "new"
    : !matchesNow
      ? "left"
      : Object.keys(changed).length > 0
        ? "changed"
        : "unchanged";
  return { ...record, baseline: { state, existed, matched, changed } };
}

/** The BASELINE cell: "new", "left", "changed: <attributes>", or blank. */
export function baselineCell(record: Record<string, unknown>): string {
  const baseline = record.baseline as
    | { readonly state?: BaselineState; readonly changed?: Record<string, unknown> }
    | undefined;
  switch (baseline?.state) {
    case "new":
    case "left":
      return baseline.state;
    case "changed":
      return `changed: ${Object.keys(baseline.changed ?? {}).join(", ")}`;
    default:
      return "";
  }
}
