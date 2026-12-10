import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { defineCollectionCommand, requireKnownFields, type CollectionColumn } from "../core/define.js";
import {
  OpCliError,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { featureUnavailable, type Feature } from "../core/feature.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiDeleteRaw, apiGet, apiPatchRaw, apiPostRaw, type RawWriteResponse } from "../core/http.js";
import { isCalendarDate } from "../core/scalars.js";
import { parseProjectOverride, type ActiveProfile } from "../context/profile.js";
import { resolveUserRef, type GetPage, type PrincipalHit } from "../context/principals.js";
import { isIdForm } from "../context/resolve.js";
import type { GroupRuntime, WpHelpers } from "./wp.js";
import type { UserRegistrar } from "./users.js";

/**
 * Hourly rates hang below a principal (ADR-0008): a 404 on the collection
 * of a user that resolved means the instance lacks them.
 */
export const HOURLY_RATES: Feature = { name: "Hourly rates", edition: "community" };

const RATE_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "VALID_FROM", field: "validFrom" },
  { title: "RATE", field: "rate" },
  { title: "PROJECT", field: "project" },
];

/** The fields of a flat hourly rate record (HourlyRateModel), checked before `rate-update` reads. */
const RATE_FIELDS: ReadonlyArray<string> = ["id", "validFrom", "rate", "principal", "project"];

export const USER_ARGUMENT_HELP = "me, id, exact login, or exact name";

export interface UserOutputOptions {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
}

/** The connection one user sub-resource command works with. */
export interface UserConnection {
  readonly profile: ActiveProfile;
  readonly getPage: GetPage;
}

/** Opens the profile behind the flags; `--project` is resolved but does not scope. */
export async function openUserConnection(
  runtime: GroupRuntime,
  helpers: WpHelpers,
  options: UserOutputOptions,
): Promise<UserConnection> {
  const profile = await helpers.openProfile(runtime, options);
  return { profile, getPage: (path) => apiGet(profile.instanceUrl, profile.apiKey, path) };
}

/** "user Alice Example (7)": how messages and previews name the owner. */
export function userLabel(user: PrincipalHit): string {
  return `user ${user.name} (${String(user.id)})`;
}

/** A numeric record id, refused before any traffic otherwise. */
export function requireRecordId(raw: string, noun: string, listCommand: string): void {
  if (!isIdForm(raw)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${noun} "${raw}" is not an id.`,
      `${noun}s are addressed by their numeric id; ${listCommand} lists them.`,
    );
  }
}

/** One YYYY-MM-DD calendar date, trimmed; USAGE_ERROR naming the flag otherwise. */
export function readCalendarDate(raw: string, flag: string): string {
  const token = raw.trim();
  if (!isCalendarDate(token)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${flag} "${raw}" is not a real YYYY-MM-DD date.`,
      "give a calendar date such as 2026-03-31.",
    );
  }
  return token;
}

/**
 * A write below one user that never retries: a 5xx or an unfinished
 * request is an unknown outcome. A 404 on a collection POST, after the
 * user resolved, means the instance lacks the feature.
 */
export async function userRecordWrite(
  attempt: () => Promise<RawWriteResponse>,
  wording: WriteWording,
  collection?: { readonly feature: Feature; readonly path: string },
): Promise<unknown> {
  const response = await unknownIfUnfinished(attempt, wording);
  if (response.status < 400) {
    return response.body;
  }
  if (response.status === 404 && collection !== undefined) {
    throw featureUnavailable(collection.feature, collection.path);
  }
  throw writeFailure(response.status, response.body, wording);
}

/** Reads one record below a user, with a NOT_FOUND that names it. */
export async function readUserRecord(
  getPage: GetPage,
  path: string,
  missing: () => OpCliError,
): Promise<Record<string, unknown>> {
  try {
    return (await getPage(path)) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      throw missing();
    }
    throw error;
  }
}

export const UNKNOWN_OUTCOME = "whether it was applied is unknown";

/** A positive amount: digits with an optional decimal part. */
function parseRate(raw: string): number {
  const token = raw.trim();
  const amount = Number(token);
  if (!/^\d+(\.\d+)?$/.test(token) || !(amount > 0)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--rate "${raw}" is not a positive amount.`,
      "give the amount per hour as a number, e.g. 95 or 72.50.",
    );
  }
  return amount;
}

function ratesPath(userId: number): string {
  return `/api/v3/principals/${String(userId)}/hourly_rates`;
}

/** "the default rate of 30 from 2024-01-01" or "the rate in Portal of 50 from …". */
function rateSummary(rate: Record<string, unknown>): string {
  const project = rate.project as { name?: unknown; id?: unknown } | undefined;
  const scope = project === undefined
    ? "the default rate"
    : `the rate in project ${String(project.name ?? project.id)}`;
  return `${scope} of ${String(rate.rate)} from ${String(rate.validFrom)}`;
}

interface RateFlags {
  readonly rate?: string;
  readonly from?: string;
}

/**
 * #102 Hourly rates: `user rates|rate-get|rate-add|rate-update|
 * rate-delete`. A rate without a project is the user's default rate.
 * Changing or deleting a rate recalculates booked costs, so both are
 * gated (ledger tier `yes`, coordinator decision Q3, 2026-12-10).
 */
export const registerUserRateCommands: UserRegistrar = (user, runtime, helpers) => {
  const withContext = (command: Command): Command => command
    .option("--profile <name>", "use this profile for this command only");

  const withOutput = (command: Command, project = true): Command => {
    const declared = withContext(
      command
        .option("--json", "emit a flat JSON record")
        .option("--fields <list>", "comma-separated fields to show"),
    );
    return project
      ? declared.option("--project <name-or-id>", "accepted like on every command; it does not scope the rate")
      : declared;
  };

  /** The user and one of their rates, read before a change. */
  const readRateRecord = async (
    getPage: GetPage,
    reference: string,
    rateId: string,
  ): Promise<{ owner: PrincipalHit; rate: Record<string, unknown> }> => {
    const owner = await resolveUserRef(getPage, reference);
    const body = await readUserRecord(
      getPage,
      `${ratesPath(owner.id)}/${rateId}`,
      () => new OpCliError(
        "NOT_FOUND",
        `hourly rate ${rateId} of ${userLabel(owner)} was not found.`,
        `run op-cli user rates ${String(owner.id)} to list the rates.`,
      ),
    );
    return { owner, rate: flattenHalRecord(body) };
  };

  user.addCommand(defineCollectionCommand({
    name: "rates",
    description: "List a user's hourly rates: project rates, and the default rate (no project)",
    argument: {
      name: "<user>",
      description: USER_ARGUMENT_HELP,
      toId: async (getPage, raw) => String((await resolveUserRef(getPage, raw)).id),
    },
    paged: false,
    path: (id) => ratesPath(Number(id)),
    feature: { feature: HOURLY_RATES },
    row: (element) => flattenHalRecord(element),
    columns: RATE_COLUMNS,
  }, helpers.collectionRuntime));

  withOutput(
    user
      .command("rate-get")
      .description("Show one hourly rate of a user")
      .argument("<user>", USER_ARGUMENT_HELP)
      .argument("<rate-id>", "hourly rate id"),
  ).action(async (reference: string, rateId: string, options: UserOutputOptions) => {
    runtime.setJsonMode(options.json === true);
    requireRecordId(rateId, "hourly rate", "op-cli user rates <user>");
    const { getPage } = await openUserConnection(runtime, helpers, options);
    helpers.renderRecord(runtime, options, (await readRateRecord(getPage, reference, rateId)).rate);
  });

  withOutput(
    user
      .command("rate-add")
      .description("Add an hourly rate for a user, in one project or as the default rate")
      .argument("<user>", USER_ARGUMENT_HELP)
      .requiredOption("--rate <amount>", "amount per hour, in the instance's currency")
      .requiredOption("--from <date>", "first day the rate applies, YYYY-MM-DD")
      .option("--project <name-or-id>", "the project the rate applies in; only an explicit flag counts, "
        + "the profile's default project never chooses")
      .option("--default", "add the user's default rate, used wherever no project rate applies"),
    false,
  ).action(async (
    reference: string,
    options: UserOutputOptions & RateFlags & { default?: boolean },
  ) => {
    runtime.setJsonMode(options.json === true);
    if ((options.project === undefined) === (options.default !== true)) {
      throw new OpCliError(
        "USAGE_ERROR",
        options.project === undefined
          ? "user rate-add needs --project or --default."
          : "--project and --default exclude each other.",
        "pass --project <name-or-id> for a project rate, or --default for the user's default rate.",
      );
    }
    const payload: Record<string, unknown> = {
      validFrom: readCalendarDate(options.from ?? "", "--from"),
      rate: parseRate(options.rate ?? ""),
    };
    const profile = await runtime.resolve({
      profile: options.profile,
      project: options.project === undefined ? undefined : parseProjectOverride(options.project),
    });
    const getPage: GetPage = (path) => apiGet(profile.instanceUrl, profile.apiKey, path);
    if (options.project !== undefined && profile.project !== undefined) {
      payload._links = { project: { href: `/api/v3/projects/${String(profile.project)}` } };
    }
    const owner = await resolveUserRef(getPage, reference);
    const path = ratesPath(owner.id);
    const body = await userRecordWrite(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, path, payload),
      {
        action: "create",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user rates ${String(owner.id)} before repeating the command, `
          + "so the rate is not added twice.",
      },
      { feature: HOURLY_RATES, path },
    );
    const record = flattenHalRecord(body);
    helpers.renderRecord(
      runtime,
      options,
      record,
      `hourly rate ${String(record.id)} of ${userLabel(owner)} was added`,
    );
  });

  withOutput(
    confirmationOptions(
      user
        .command("rate-update")
        .description("Change the amount or start date of an hourly rate; booked costs are recalculated")
        .argument("<user>", USER_ARGUMENT_HELP)
        .argument("<rate-id>", "hourly rate id")
        .option("--rate <amount>", "new amount per hour")
        .option("--from <date>", "new first day, YYYY-MM-DD"),
      "yes",
    ),
  ).action(async (
    reference: string,
    rateId: string,
    options: UserOutputOptions & RateFlags & ConfirmationFlags,
  ) => {
    runtime.setJsonMode(options.json === true);
    requireRecordId(rateId, "hourly rate", "op-cli user rates <user>");
    const wanted: Record<string, unknown> = {
      ...(options.rate === undefined ? {} : { rate: parseRate(options.rate) }),
      ...(options.from === undefined ? {} : { validFrom: readCalendarDate(options.from, "--from") }),
    };
    if (Object.keys(wanted).length === 0) {
      throw new OpCliError(
        "USAGE_ERROR",
        "user rate-update needs at least one change.",
        "pass --rate, --from, or both; a rate's project cannot change after it was added.",
      );
    }
    requireKnownFields(options.fields, RATE_FIELDS);
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const { owner, rate } = await readRateRecord(getPage, reference, rateId);
    const changes = Object.entries(wanted).filter(([key, value]) => rate[key] !== value);
    const target = `hourly rate ${rateId} of ${userLabel(owner)}`;
    if (changes.length === 0) {
      runtime.write(`${target} already has these values; nothing was written.\n`);
      return;
    }
    requireConfirmation(options, {
      command: "user rate-update",
      tier: "yes",
      target,
      action: "change",
      preview: `It is ${rateSummary(rate)}. Changes: ${changes
        .map(([key, value]) => `${key}: ${String(rate[key])} → ${String(value)}`)
        .join(", ")}. Costs already booked in the period the rate covers are recalculated.`,
    });
    const body = await userRecordWrite(
      () => apiPatchRaw(
        profile.instanceUrl,
        profile.apiKey,
        `${ratesPath(owner.id)}/${rateId}`,
        Object.fromEntries(changes),
      ),
      {
        action: "update",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user rate-get ${String(owner.id)} ${rateId} to see the stored values before repeating the command.`,
      },
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body), `${target} was updated`);
  });

  withContext(
    confirmationOptions(
      user
        .command("rate-delete")
        .description("Delete an hourly rate, after explicit confirmation; booked costs are recalculated")
        .argument("<user>", USER_ARGUMENT_HELP)
        .argument("<rate-id>", "hourly rate id")
        .option("--project <name-or-id>", "accepted like on every command; it does not scope the rate"),
      "yes",
    ),
  ).action(async (
    reference: string,
    rateId: string,
    options: UserOutputOptions & ConfirmationFlags,
  ) => {
    requireRecordId(rateId, "hourly rate", "op-cli user rates <user>");
    const { profile, getPage } = await openUserConnection(runtime, helpers, options);
    const { owner, rate } = await readRateRecord(getPage, reference, rateId);
    const target = `hourly rate ${rateId} of ${userLabel(owner)}`;
    requireConfirmation(options, {
      command: "user rate-delete",
      tier: "yes",
      target,
      preview: `It is ${rateSummary(rate)}. Costs booked from ${String(rate.validFrom)} `
        + "are recalculated with the rate that takes over.",
    });
    await userRecordWrite(
      () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${ratesPath(owner.id)}/${rateId}`),
      {
        action: "delete",
        unknown: UNKNOWN_OUTCOME,
        check: `run op-cli user rates ${String(owner.id)} to see whether the rate still exists.`,
      },
    );
    runtime.write(`Deleted ${target}.\n`);
  });
};
