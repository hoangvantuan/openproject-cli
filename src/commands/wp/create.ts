/** wp create, one work package from flags or many from a JSON array on stdin. */

import { type Command } from "commander";
import { OpCliError } from "../../core/errors.js";
import { SCALAR_OPTIONS, validateScalars } from "../../core/scalars.js";
import { flattenHalRecord } from "../../core/hal.js";
import { validateMentionSyntax } from "../../core/mentions.js";
import { authenticate } from "../../core/http.js";
import { parseProjectOverride, type ActiveProfile } from "../../context/profile.js";
import {
  loadProjectVocabulary,
  loadStoredMetadata,
  type ProjectVocabulary,
  type StoredMetadata,
} from "../../context/metadata.js";
import { renderRecord, collectValue, collectOptional, type WpRuntime } from "../runtime.js";
import type { ResolutionMemo, LinkValue } from "./sources.js";
import type {
  CreateValueFlags} from "./value-flags.js";
import {
  VALUE_OPTIONS,
  refuseTwoPlacements,
  refuseEmptyValues,
} from "./value-flags.js";
import type { ResolvedAttribute} from "./attributes.js";
import { resolveNamedValues } from "./attributes.js";
import { deleteWatcher, writeRejection, postCreate, retryWithFreshIds } from "./writes.js";

interface CreateOptions extends CreateValueFlags {
  readonly stdin?: boolean;
  readonly dryRun?: boolean;
  readonly failFast?: boolean;
  /**
   * Commander's negatable flag: `--no-watch` stores `watch: false`, and
   * `watch` is `true` when the flag is absent. There is no `noWatch` key.
   */
  readonly watch?: boolean;
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
}

function newResolutionMemo(
  runtime: WpRuntime,
  profile: ActiveProfile,
): ResolutionMemo {
  let metadata: Promise<StoredMetadata> | undefined;
  let vocabulary: Promise<ProjectVocabulary> | undefined;
  let meUser: Promise<{ readonly id: number; readonly name: string }> | undefined;
  // A rejected load clears its slot so one failing item cannot poison
  // the shared promise for every later item.
  const guarded = async <T>(build: () => Promise<T>, clear: () => void): Promise<T> => {
    try {
      return await build();
    } catch (error) {
      clear();
      throw error;
    }
  };
  const getMeUser = (): Promise<{ readonly id: number; readonly name: string }> => {
    meUser ??= guarded(
      () => authenticate(profile.instanceUrl, profile.apiKey),
      () => {
        meUser = undefined;
      },
    );
    return meUser;
  };
  return {
    metadata: () => {
      metadata ??= guarded(() => loadStoredMetadata(runtime.env, profile), () => {
        metadata = undefined;
      });
      return metadata;
    },
    vocabulary: () => {
      vocabulary ??= guarded(
        () => loadProjectVocabulary(runtime.env, profile),
        () => {
          vocabulary = undefined;
        },
      );
      return vocabulary;
    },
    me: () => getMeUser().then((user) => user.id),
    meUser: getMeUser,
    invalidate: () => {
      metadata = undefined;
      vocabulary = undefined;
      meUser = undefined;
    },
  };
}

// ---------------------------------------------------------------------------
// Bulk creation from stdin

/**
 * Everything the two create paths share up to the wire: values resolved
 * by name into a payload with the subject and project link attached.
 */
async function prepareCreatePayload(
  runtime: WpRuntime,
  profile: ActiveProfile,
  subject: string,
  values: CreateValueFlags,
  memo?: ResolutionMemo,
): Promise<{ payload: Record<string, unknown>; refs: Array<ResolvedAttribute> }> {
  const { payload, refs } = await resolveNamedValues(runtime, profile, values, memo);
  payload.subject = subject;
  const links = payload._links as Record<string, LinkValue>;
  links.project = { href: `/api/v3/projects/${String(profile.project)}` };
  return { payload, refs };
}

/**
 * The send tail both create paths share: one proof-carrying retry of
 * ADR-0002, then the closed catalogue mapping. Returns the raw body so
 * the single path can still flatten and render it.
 */
async function submitCreate(
  runtime: WpRuntime,
  profile: ActiveProfile,
  payload: Record<string, unknown>,
  refs: ReadonlyArray<ResolvedAttribute>,
  memo?: ResolutionMemo,
): Promise<unknown> {
  let response = await postCreate(profile, payload);
  if (response.status >= 400) {
    response = await retryWithFreshIds(
      runtime,
      profile,
      response,
      payload,
      refs,
      () => postCreate(profile, payload),
      memo,
    );
  }
  if (response.status >= 400) {
    throw writeRejection(response.status, response.body);
  }
  return response.body;
}

/**
 * OpenProject subscribes the creator to every work package it creates, and
 * no create flag turns that off. The only lever is removing oneself
 * afterwards. The create already succeeded, so a failure here is a warning
 * and never an error: a non-zero exit would invite a retry that duplicates
 * the work package. Returns false when the watcher is gone and null when
 * that is not known.
 */
async function removeCreatorWatch(
  runtime: WpRuntime,
  profile: ActiveProfile,
  id: unknown,
  memo: ResolutionMemo,
): Promise<false | null> {
  if (typeof id !== "number") {
    runtime.writeErr(
      "warning: work package was created without a numeric id; "
        + "cannot remove you from its watchers.\n",
    );
    return null;
  }
  try {
    const userId = await memo.me();
    await deleteWatcher(profile, id, userId);
    return false;
  } catch (error) {
    const failure = error instanceof OpCliError
      ? error
      : new OpCliError("INTERNAL_ERROR");
    runtime.writeErr(
      `work package ${String(id)} was created, but removing you from its watchers `
        + `failed: ${failure.code}: ${failure.message}`
        + `${failure.hint ? ` (${failure.hint})` : ""}\n`,
    );
    return null;
  }
}

/**
 * Kebab spellings a stdin item may use for a camelCase key, mirroring the
 * flag. Both spell the same attribute; giving both is refused.
 */
const BULK_KEY_ALIASES: Readonly<Record<string, keyof CreateValueFlags>> = {
  "story-points": "storyPoints",
  "observed-in": "observedIn",
};

/** Keys one stdin item may carry; everything else is a loud usage error. */
const BULK_ITEM_KEYS: ReadonlyArray<string> = [
  "subject",
  "watch",
  ...Object.keys(VALUE_OPTIONS),
  ...Object.keys(BULK_KEY_ALIASES),
];

/**
 * One element of the --stdin array. Mirrors the value flags of the
 * single-subject path; every rejection names the offending input by its
 * zero-based index so the NDJSON line and the message agree.
 */
function parseBulkItem(
  raw: unknown,
  index: number,
): { subject: string; values: CreateValueFlags; watch?: boolean } {
  const usage = (message: string, hint?: string): OpCliError =>
    new OpCliError("USAGE_ERROR", `input ${index}: ${message}`, hint);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw usage('every input must be an object with a non-empty "subject".');
  }
  // Normalise into a copy: the caller's parsed object stays as it came in.
  const record: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const [alias, key] of Object.entries(BULK_KEY_ALIASES)) {
    if (record[alias] === undefined) {
      continue;
    }
    if (record[key] !== undefined) {
      throw usage(`"${alias}" and "${key}" are the same key; give one.`);
    }
    record[key] = record[alias];
    delete record[alias];
  }
  const unknownKeys = Object.keys(record)
    .filter((key) => !BULK_ITEM_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw usage(
      `unknown key(s): ${unknownKeys.join(", ")}.`,
      `allowed keys: ${BULK_ITEM_KEYS.join(", ")}.`,
    );
  }
  const subject = record.subject;
  if (typeof subject !== "string" || subject.trim() === "") {
    throw usage('every input needs a non-empty "subject" string.');
  }
  const watch = record.watch;
  if (watch !== undefined && typeof watch !== "boolean") {
    throw usage(
      '"watch" must be true or false.',
      'false removes you from the watchers after the create, e.g. {"subject": "...", "watch": false}.',
    );
  }
  const values: { -readonly [K in keyof CreateValueFlags]?: CreateValueFlags[K] } = {};
  const scalarKeys: ReadonlyArray<
    Exclude<keyof CreateValueFlags, "field" | "version" | "observedIn">
  > = [
    "type",
    "status",
    "priority",
    "assignee",
    "accountable",
    "category",
    "sprint",
    "bucket",
    "parent",
    "description",
  ];
  for (const key of scalarKeys) {
    const rawValue = record[key];
    if (rawValue === undefined) {
      continue;
    }
    if (typeof rawValue !== "string" || rawValue === "") {
      throw usage(`"${key}" must be a non-empty name-or-id string.`);
    }
    values[key] = rawValue;
  }
  try {
    refuseTwoPlacements(values);
  } catch (error) {
    if (error instanceof OpCliError) {
      throw usage(error.message, error.hint);
    }
    throw error;
  }
  // A version key takes one name-or-id string or an array of them.
  for (const key of ["version", "observedIn"] as const) {
    const rawValue = record[key];
    if (rawValue === undefined) {
      continue;
    }
    const list = Array.isArray(rawValue) ? rawValue : [rawValue];
    if (
      list.length === 0
      || list.some((entry) => typeof entry !== "string" || entry === "")
    ) {
      throw usage(
        `"${key}" must be a non-empty name-or-id string or an array of them.`,
      );
    }
    values[key] = list as Array<string>;
  }
  for (const key of SCALAR_OPTIONS) {
    const rawValue = record[key];
    if (rawValue === undefined) {
      continue;
    }
    // Numbers are natural in JSON for done and story points, and hours
    // for the durations; they travel as the text a flag would carry.
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
      values[key] = String(rawValue);
    } else if (typeof rawValue === "string" && rawValue !== "") {
      values[key] = rawValue;
    } else {
      throw usage(`"${key}" must be a non-empty string or number.`);
    }
  }
  try {
    validateScalars(values);
  } catch (error) {
    // Re-raised with the item index; only a usage error is ours to relabel.
    if (error instanceof OpCliError && error.code === "USAGE_ERROR") {
      throw usage(error.message, error.hint);
    }
    throw error;
  }
  const field = record.field;
  if (field !== undefined) {
    if (
      !Array.isArray(field)
      || field.some((entry) => typeof entry !== "string")
    ) {
      throw usage(
        '"field" must be an array of "Name=Value" strings.',
        'e.g. "field": ["Estimate=5"]; "Name=" clears the field.',
      );
    }
    values.field = field as Array<string>;
  }
  return { subject, values, ...(watch === undefined ? {} : { watch }) };
}

/**
 * The --stdin batch: one NDJSON result line per input, in input order,
 * continuing past failures unless --fail-fast. Every item shares one
 * resolution memo; any failure ends the run with that failure's catalogue
 * exit code after the last line is out.
 */
async function runBulkCreate(
  runtime: WpRuntime,
  subjectArg: string | undefined,
  options: CreateOptions,
): Promise<void> {
  if (subjectArg !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "wp create --stdin takes its subjects from the input array.",
      "drop the subject argument, or leave out --stdin to create one.",
    );
  }
  if (options.json === true) {
    throw new OpCliError(
      "USAGE_ERROR",
      "wp create --stdin already reports one NDJSON line per item.",
      "drop --json; each line is machine-readable as it is.",
    );
  }
  if (options.fields !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "wp create --stdin reports a fixed result line per item, not a record.",
      "drop --fields; run op-cli wp get --fields on an id from the output.",
    );
  }
  const readStdin = runtime.readStdin;
  if (readStdin === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "stdin is not readable in this environment.",
      "pipe the JSON array from a file: op-cli wp create --stdin < wps.json.",
    );
  }
  runtime.setJsonMode(false);
  const text = await readStdin();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpCliError(
      "USAGE_ERROR",
      "stdin did not carry valid JSON.",
      "wp create --stdin reads one JSON array of work packages.",
    );
  }
  if (!Array.isArray(parsed)) {
    throw new OpCliError(
      "USAGE_ERROR",
      "wp create --stdin expects a JSON array of work packages.",
      'each element is an object like {"subject": "...", "type": "Task"}.',
    );
  }

  const profile = await runtime.resolve({
    profile: options.profile,
    project: parseProjectOverride(options.project),
  });
  if (profile.project === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "wp create needs a project to create the work package in.",
      "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
    );
  }

  const memo = newResolutionMemo(runtime, profile);
  const dryRun = options.dryRun === true;
  let attempted = 0;
  let failures = 0;
  let firstFailure: OpCliError | undefined;
  for (let index = 0; index < parsed.length; index++) {
    attempted += 1;
    try {
      const item = parseBulkItem(parsed[index], index);
      const { payload, refs } = await prepareCreatePayload(
        runtime,
        profile,
        item.subject,
        item.values,
        memo,
      );
      if (dryRun) {
        runtime.write(`${JSON.stringify({
          index,
          ok: true,
          status: "would-create",
          subject: item.subject,
        })}\n`);
        continue;
      }
      const body = await submitCreate(runtime, profile, payload, refs, memo);
      const id = typeof body === "object" && body !== null
        ? (body as Record<string, unknown>).id
        : undefined;
      // An item's own "watch" wins; otherwise --no-watch (watch === false).
      const unwatchWanted = (item.watch ?? options.watch) === false;
      const watching = unwatchWanted
        ? await removeCreatorWatch(runtime, profile, id, memo)
        : undefined;
      runtime.write(`${JSON.stringify({
        index,
        ok: true,
        status: "created",
        ...(typeof id === "number" ? { id } : {}),
        subject: item.subject,
        ...(watching === undefined ? {} : { watching }),
      })}\n`);
    } catch (error) {
      failures += 1;
      const failure = error instanceof OpCliError
        ? error
        : new OpCliError("INTERNAL_ERROR");
      firstFailure ??= failure;
      runtime.write(`${JSON.stringify({
        ...(failure.details ?? {}),
        index,
        ok: false,
        status: "failed",
        code: failure.code,
        message: failure.message,
        hint: failure.hint,
      })}\n`);
      if (options.failFast === true) {
        break;
      }
    }
  }
  if (firstFailure !== undefined) {
    // The run's exit code comes from the first failure's catalogue code,
    // so scripts matching on codes keep their promise across both paths.
    // The denominator is always the whole batch; an early stop says so
    // explicitly instead of shrinking the total.
    throw new OpCliError(
      firstFailure.code,
      attempted < parsed.length
        ? `${failures} of ${parsed.length} work packages failed; stopped after ${attempted}.`
        : `${failures} of ${parsed.length} work packages failed.`,
      "each failed input carries its own result line above.",
    );
  }
}

/** wp create, including bulk creation from stdin */
export function registerWpCreateCommand(wp: Command, runtime: WpRuntime): void {
  // The clearing convention is a promise about syntax, so it belongs in
  // this help text and not only in the skill.
  wp.command("create")
    .description("Create one work package, or many from a JSON array on stdin")
    .argument("[subject]", "subject of the one work package to create")
    .option(
      "--stdin",
      "read a JSON array of work packages and report one NDJSON line per item",
    )
    .option("--fail-fast", "with --stdin: stop the batch at the first failing item")
    .option(
      "--dry-run",
      "with --stdin: resolve and validate everything, create nothing",
    )
    .option(
      "--no-watch",
      "after the create, remove yourself from the watchers OpenProject added you to; "
        + "with --stdin applies to every item unless an item sets \"watch\": true",
    )
    .option("--type <name-or-id>", "work package type, by name or id")
    .option("--status <name-or-id>", "initial status, by name or id")
    .option("--priority <name-or-id>", "priority, by name or id")
    .option("--assignee <name-or-id>", "assignee, by name, id, or me")
    .option(
      "--accountable <name-or-id>",
      "Accountable (API field responsible), by name, id, or me",
    )
    .option(
      "--version <name-or-id>",
      "version of the project, by name or id; repeat when the schema allows several",
      collectOptional,
    )
    .option(
      "--observed-in <name-or-id>",
      "observed-in version, by name or id; repeat when the schema allows several",
      collectOptional,
    )
    .option("--category <name-or-id>", "category of the project, by name or id")
    .option("--sprint <name-or-id>", "sprint of the project, by name or id; not with --bucket")
    .option(
      "--bucket <name-or-id>",
      "backlog bucket of the project, by name or id; not with --sprint",
    )
    .option("--parent <id-or-subject>", "parent work package, by id or exact subject")
    .option(
      "--description <text>",
      "markdown description of the work package; use @{<name|id|me>} for mentions (bare @word stays plain text)",
    )
    .option("--start <date>", "start date, YYYY-MM-DD")
    .option("--due <date>", "due date, YYYY-MM-DD")
    .option("--estimate <duration>", "estimated time such as 4h, 1h30m, or PT4H")
    .option("--remaining <duration>", "remaining work such as 2h, 1h30m, or PT2H")
    .option("--done <percent>", "percent complete, 0-100")
    .option("--story-points <n>", "story points, a whole number")
    .option(
      "--field <pair>",
      'set a custom field by human name as "Name=Value"; repeat the flag '
        + 'for several values; "Name=" clears the field',
      collectValue,
      [],
    )
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (subject: string | undefined, options: CreateOptions) => {
      if (options.stdin === true) {
        await runBulkCreate(runtime, subject, options);
        return;
      }
      runtime.setJsonMode(options.json === true);
      // --dry-run and --fail-fast are declared on the shared command, so
      // without this guard a single-subject create would silently ignore
      // them and still write for real.
      if (options.dryRun === true || options.failFast === true) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--dry-run and --fail-fast belong to wp create --stdin.",
          "pipe a JSON array with --stdin, or drop both flags to create one.",
        );
      }
      if (subject === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "wp create needs a subject or --stdin with an array of work packages.",
          "give <subject> to create one, or pipe a JSON array with --stdin.",
        );
      }
      refuseTwoPlacements(options);
      refuseEmptyValues(options, "create");
      if (options.description !== undefined) {
        validateMentionSyntax(options.description);
      }
      const profile = await runtime.resolve({
        profile: options.profile,
        project: parseProjectOverride(options.project),
      });
      if (profile.project === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "wp create needs a project to create the work package in.",
          "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
        );
      }
      const { payload, refs } = await prepareCreatePayload(
        runtime,
        profile,
        subject,
        options,
      );
      const body = await submitCreate(runtime, profile, payload, refs);
      const created = flattenHalRecord(body);
      let done = `work package ${String(created.id)} was created`;
      // Commander: --no-watch makes options.watch false; absent it is true.
      if (options.watch === false) {
        const watching = await removeCreatorWatch(
          runtime,
          profile,
          created.id,
          newResolutionMemo(runtime, profile),
        );
        created.watching = watching;
        if (watching === false) {
          done += ", not watching";
        }
      }
      renderRecord(runtime, options, created, done);
    });
}
