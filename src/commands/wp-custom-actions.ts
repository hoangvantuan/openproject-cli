import type { Command } from "commander";

import {
  emitRows,
  PROJECT_UNUSED_HELP,
  rowViewOf,
  type CollectionColumn,
  type RecordOptions,
} from "../core/define.js";
import {
  OpCliError,
  rewordNotFound,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { rewordIfNotOffered, type Feature } from "../core/feature.js";
import { flattenHalRecord, formattableRaw } from "../core/hal.js";
import { apiPostRaw } from "../core/http.js";
import { closestNames, isIdForm, matchByName } from "../context/resolve.js";
// wp.ts imports this module, so only types are read from it at load time.
import type { WpHelpers, WpRegistrar, WpRuntime } from "./wp.js";

/** Custom actions are Enterprise only (ADR-0008). */
const CUSTOM_ACTIONS: Feature = { name: "Custom actions", edition: "enterprise" };

/** The `availableFeatures` key of /api/v3/configuration for them. */
const FEATURE_KEY = "custom_actions";

const COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "DESCRIPTION", field: "description" },
];

type GetPage = (path: string) => Promise<unknown>;


/** One custom action a work package offers: its id and its name. */
interface OfferedAction {
  readonly id: number;
  readonly name: string;
}

/** The work package as read before a custom action is listed or run. */
interface ReadWorkPackage {
  readonly lockVersion: unknown;
  readonly actions: ReadonlyArray<OfferedAction>;
}

function customActionPath(id: number): string {
  return `/api/v3/custom_actions/${String(id)}`;
}

/**
 * The id in a `customActions` href: the numeric segment before
 * `/execute`, in either form the instance uses
 * (`/api/v3/custom_actions/94/execute` or
 * `/api/v3/work_packages/42/custom_actions/153/execute`).
 */
function actionIdOf(href: unknown): number | undefined {
  const match = typeof href === "string" ? /\/custom_actions\/(\d+)\/execute\/?$/.exec(href) : null;
  return match === null ? undefined : Number(match[1]);
}

/**
 * Reads one work package and the custom actions its `customActions` link
 * names. The link is the only way to find them (API v3 has no list). A
 * work package without the key means the instance does not offer the
 * feature; an empty array means none applies to this work package.
 */
async function readWorkPackage(
  helpers: WpHelpers,
  getPage: GetPage,
  reference: string,
): Promise<ReadWorkPackage> {
  const path = `/api/v3/work_packages/${reference}`;
  const body = await rewordNotFound(
    () => getPage(path),
    () => helpers.wpNotFound(reference),
  ) as { lockVersion?: unknown; _links?: Record<string, unknown> } | null;
  const links = body?._links ?? {};
  if (!("customActions" in links)) {
    throw new OpCliError(
      "FEATURE_UNAVAILABLE",
      `The instance does not offer ${CUSTOM_ACTIONS.name}: work package ${reference} carries no customActions link.`,
      `${CUSTOM_ACTIONS.name} is Enterprise only; it needs an active OpenProject Enterprise token.`,
      { feature: CUSTOM_ACTIONS.name, edition: CUSTOM_ACTIONS.edition, path },
    );
  }
  const raw = links.customActions;
  const actions: Array<OfferedAction> = [];
  for (const link of Array.isArray(raw) ? raw : []) {
    const { href, title } = (link ?? {}) as { href?: unknown; title?: unknown };
    const id = actionIdOf(href);
    if (id !== undefined) {
      actions.push({ id, name: typeof title === "string" ? title : String(id) });
    }
  }
  return { lockVersion: body?.lockVersion, actions };
}

/** One custom action as a row: id, name and description. */
async function actionRow(getPage: GetPage, action: OfferedAction): Promise<Record<string, unknown>> {
  const path = customActionPath(action.id);
  const record = flattenHalRecord(
    await rewordIfNotOffered(CUSTOM_ACTIONS, FEATURE_KEY, getPage, path, () => getPage(path)),
  );
  return {
    id: action.id,
    name: typeof record.name === "string" ? record.name : action.name,
    description: formattableRaw(record.description),
  };
}

async function listCustomActions(
  runtime: WpRuntime,
  helpers: WpHelpers,
  reference: string,
  options: RecordOptions,
): Promise<void> {
  runtime.setJsonMode(options.json === true);
  helpers.requireWpId(reference);
  rowViewOf(COLUMNS, options);
  const { getPage } = await helpers.openConnection(runtime, options);
  const { actions } = await readWorkPackage(helpers, getPage, reference);
  const rows: Array<Record<string, unknown>> = [];
  // A work package offers few custom actions; one read each gives the
  // description the work package link does not carry.
  for (const action of actions) {
    rows.push(await actionRow(getPage, action));
  }
  emitRows(runtime, COLUMNS, rows, options);
}

/**
 * The custom action `raw` names among the ones the work package offers:
 * an id or an exact, case-sensitive name. Finding it there is also the
 * proof that it applies to this work package, so a miss never writes.
 */
function pickAction(
  actions: ReadonlyArray<OfferedAction>,
  raw: string,
  reference: string,
): OfferedAction {
  if (actions.length === 0) {
    throw new OpCliError(
      "NOT_FOUND",
      `no custom action applies to work package ${reference}.`,
      "an administrator defines custom actions and their conditions in the web UI.",
    );
  }
  const byId = isIdForm(raw) ? actions.find((action) => String(action.id) === raw) : undefined;
  if (byId !== undefined) {
    return byId;
  }
  const match = matchByName(
    raw,
    actions.map((action) => ({ name: action.name, owner: "custom action", value: action.id })),
  );
  if (match.kind === "unique") {
    return { id: match.entry.value, name: match.entry.name };
  }
  if (match.kind === "ambiguous") {
    throw new OpCliError(
      "USAGE_ERROR",
      `custom action "${raw}" is ambiguous. Candidates: `
        + `${match.candidates.map((entry) => String(entry.value)).join(", ")}.`,
      "name the custom action by its id; op-cli wp custom-actions lists them.",
    );
  }
  throw new OpCliError(
    "NOT_FOUND",
    `custom action "${raw}" does not apply to work package ${reference}. `
      + `Custom actions that apply, closest first: ${closestNames(raw, actions.map((action) => action.name))}.`,
    `run op-cli wp custom-actions ${reference} to list them with their ids.`,
  );
}

function runWording(reference: string): WriteWording {
  return {
    action: "custom action",
    unknown: "whether the custom action ran is unknown",
    check: `run op-cli wp get ${reference} to see the stored values before repeating the command.`,
  };
}

/**
 * Runs one custom action on one work package, sent once with the
 * lockVersion of the read that found it. A 409 is never retried: the
 * custom action may change any field, so no retry could prove it still
 * does what was asked.
 */
async function runCustomAction(
  runtime: WpRuntime,
  helpers: WpHelpers,
  reference: string,
  raw: string,
  options: RecordOptions,
): Promise<void> {
  runtime.setJsonMode(options.json === true);
  helpers.requireWpId(reference);
  const { profile, getPage } = await helpers.openConnection(runtime, options);
  const { lockVersion, actions } = await readWorkPackage(helpers, getPage, reference);
  const action = pickAction(actions, raw, reference);
  const path = `${customActionPath(action.id)}/execute`;
  const wording = runWording(reference);
  const body = await rewordIfNotOffered(CUSTOM_ACTIONS, FEATURE_KEY, getPage, path, async () => {
    const response = await unknownIfUnfinished(
      () => apiPostRaw(profile.instanceUrl, profile.apiKey, path, {
        lockVersion,
        _links: { workPackage: { href: `/api/v3/work_packages/${reference}` } },
      }),
      wording,
    );
    if (response.status === 409) {
      throw new OpCliError(
        "CONFLICT",
        `work package ${reference} changed after it was read; custom action ${action.name} did not run.`,
        "re-run; the work package changed since it was read.",
      );
    }
    if (response.status >= 400) {
      throw writeFailure(response.status, response.body, wording);
    }
    return response.body;
  });
  helpers.renderRecord(
    runtime,
    options,
    flattenHalRecord(body),
    `custom action ${action.name} ran on work package ${reference}`,
  );
}

/**
 * #110 Custom actions (Enterprise only): `wp custom-actions <wp>` and
 * `wp custom-action-run <wp> <custom-action>`. A custom action is defined
 * by an administrator in the web UI; API v3 reads one by id and runs it on
 * a work package, so both commands hang off `wp`.
 */
export const registerWpCustomActionCommands: WpRegistrar = (
  wp: Command,
  runtime: WpRuntime,
  helpers: WpHelpers,
) => {
  wp.command("custom-actions")
    .description("List the custom actions that apply to one work package (Enterprise only)")
    .argument("<id>", "work package id")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", PROJECT_UNUSED_HELP)
    .action((reference: string, options: RecordOptions) =>
      listCustomActions(runtime, helpers, reference, options));

  wp.command("custom-action-run")
    .description(
      "Run one custom action on one work package; it may change any field (Enterprise only)",
    )
    .argument("<id>", "work package id")
    .argument("<custom-action>", "custom action, by id or exact name among the ones that apply")
    .option("--json", "emit the updated work package as a flat JSON record")
    .option("--fields <list>", "comma-separated fields of the updated work package to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", PROJECT_UNUSED_HELP)
    .action((reference: string, raw: string, options: RecordOptions) =>
      runCustomAction(runtime, helpers, reference, raw, options));
};
