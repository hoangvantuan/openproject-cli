import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { defineCollectionCommand } from "../core/define.js";
import {
  OpCliError,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiDelete, apiGet, apiPatchRaw, apiPost } from "../core/http.js";
import { DEFAULT_PAGE_SIZE, halElements, withPageSize } from "../core/paginate.js";
import { plural } from "../core/plural.js";
import { isIdForm } from "../context/resolve.js";
import type { ActiveProfile } from "../context/profile.js";
import type { WpRegistrar } from "./wp.js";

/**
 * Relations between work packages: `wp relations`, `wp relate`,
 * `wp unrelate`, `wp relation-get` and `wp relation-update`. Work
 * packages and relations are addressed by numeric id; relation types by
 * their API name ("follows").
 */

export const RELATION_COLUMNS = [
  { title: "ID", field: "id" },
  { title: "TYPE", field: "type" },
  { title: "FROM", field: "from" },
  { title: "TO", field: "to" },
  { title: "LAG", field: "lag" },
  { title: "DESCRIPTION", field: "description" },
] as const;

// Relations are named by type ("follows"), never by id.
export const DEFAULT_RELATION_TYPE = "relates";

// The API speaks relation type names ("follows"), never ids.
export const RELATION_TYPES: ReadonlyArray<string> = [
  "relates",
  "duplicates",
  "duplicated",
  "blocks",
  "blocked",
  "precedes",
  "follows",
  "includes",
  "partof",
  "requires",
  "required",
];

/** The only types whose lag means something: days between closing `from` and starting `to`. */
const LAG_TYPES: ReadonlyArray<string> = ["precedes", "follows"];

export function normalizeRelationType(raw: string): string {
  const type = raw.trim().toLowerCase();
  if (!RELATION_TYPES.includes(type)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `relation type "${raw}" is not valid.`,
      `valid types: ${RELATION_TYPES.join(", ")}.`,
    );
  }
  return type;
}

/** The relations endpoint filters by involvement, not by work package path. */
export function involvedRelationsPath(id: string): string {
  return `/api/v3/relations?filters=${encodeURIComponent(JSON.stringify([
    { involved: { operator: "=", values: [Number(id)] } },
  ]))}`;
}

/** Only the typed fields and both ends; the action links carry no data. */
export function relationRow(element: unknown): Record<string, unknown> {
  const record = flattenHalRecord(element);
  return {
    id: record.id,
    type: record.type,
    reverseType: record.reverseType,
    lag: record.lag,
    description: record.description,
    from: record.from,
    to: record.to,
  };
}

/**
 * One relation as a record: the relationRow fields, both ends before the
 * details. The instance omits `lag` on types without one ("relates");
 * the record says null so every relation has the same keys.
 */
function relationRecord(element: unknown): Record<string, unknown> {
  const row = relationRow(element);
  return {
    id: row.id,
    type: row.type,
    reverseType: row.reverseType,
    from: row.from,
    to: row.to,
    lag: row.lag ?? null,
    description: row.description ?? null,
  };
}

/**
 * The exact key set of a relationRow output; `wp unrelate` and
 * `wp relation-update` validate --fields against it before any write.
 */
const RELATION_ROW_SHAPE: Record<string, unknown> = {
  id: 0,
  type: "",
  reverseType: "",
  lag: null,
  description: null,
  from: { id: 0, name: "" },
  to: { id: 0, name: "" },
};

function requireRelationId(reference: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `relation "${reference}" is not an id.`,
      "relations are addressed by their numeric id; run op-cli wp relations <id>.",
    );
  }
}

/** A `--lag` value: whole days, 0 or more. "" (clear) is the caller's to handle. */
function parseLag(raw: string): number {
  const token = raw.trim();
  if (!/^\d+$/.test(token)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--lag "${raw}" is not a whole number of days.`,
      "pass --lag as an integer of 0 or more, such as --lag 2.",
    );
  }
  return Number(token);
}

function refuseLagForType(type: string): void {
  if (!LAG_TYPES.includes(type)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--lag applies only to precedes and follows relations, not to "${type}".`,
      "drop --lag, or pass --type precedes or --type follows.",
    );
  }
}

const NOT_FOUND_RELATION = (reference: string): OpCliError => new OpCliError(
  "NOT_FOUND",
  `relation ${reference} does not exist or is not visible to you.`,
  "run op-cli wp relations <id> to see the relations of a work package.",
);

async function readRelation(profile: ActiveProfile, reference: string): Promise<unknown> {
  try {
    return await apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/relations/${reference}`);
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      throw NOT_FOUND_RELATION(reference);
    }
    throw error;
  }
}

interface RecordFlags {
  json?: boolean;
  fields?: string;
  profile?: string;
  project?: string;
}

const RECORD_OPTIONS = (command: Command, json: string): Command => command
  .option("--json", json)
  .option("--fields <list>", "comma-separated columns to show")
  .option("--profile <name>", "use this profile for this command only")
  .option("--project <name-or-id>", "override the profile default project");

/** Registered from `registerWpCommands`, like the attachment commands. */
export const registerRelationCommands: WpRegistrar = (wp, runtime, helpers) => {
  const { openProfile, requireWpId, renderRecord, selectedFields, linkIdOf } = helpers;

  wp.addCommand(defineCollectionCommand(
    {
      name: "relations",
      description: "List the relations of one work package",
      path: involvedRelationsPath,
      row: relationRow,
      columns: RELATION_COLUMNS,
    },
    helpers.collectionRuntime,
  ));

  RECORD_OPTIONS(wp.command("relate")
    .description("Relate one work package to another")
    .argument("<id>")
    .argument("<to>", "work package id this one relates to")
    .option("--type <name>", `relation type: ${RELATION_TYPES.join(", ")}`, DEFAULT_RELATION_TYPE)
    .option("--description <text>", "text describing the relation")
    .option(
      "--lag <days>",
      "days between closing this work package and starting the other; precedes and follows only",
    ), "emit a flat JSON record")
    .action(async (reference: string, toReference: string, options: RecordFlags & {
      type?: string;
      description?: string;
      lag?: string;
    }) => {
      requireWpId(reference);
      requireWpId(toReference);
      const type = normalizeRelationType(options.type ?? DEFAULT_RELATION_TYPE);
      const lag = options.lag === undefined ? undefined : parseLag(options.lag);
      if (lag !== undefined) {
        refuseLagForType(type);
      }
      const profile = await openProfile(runtime, options);
      const created = flattenHalRecord(await apiPost(
        profile.instanceUrl,
        profile.apiKey,
        `/api/v3/work_packages/${reference}/relations`,
        {
          type,
          ...(options.description === undefined ? {} : { description: options.description }),
          ...(lag === undefined ? {} : { lag }),
          _links: { to: { href: `/api/v3/work_packages/${toReference}` } },
        },
      ));
      renderRecord(runtime, options, created);
    });

  confirmationOptions(wp.command("unrelate")
    .description("Remove every relation between two work packages after explicit confirmation")
    .argument("<id>")
    .argument("<other>", "work package id to unlink from"), "yes")
    .option("--json", "emit a flat JSON array")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, other: string, options: ConfirmationFlags & RecordFlags) => {
      requireWpId(reference);
      requireWpId(other);
      // Destructive: --fields misuse is refused before any traffic, so a
      // typo can never delete relations and then exit 1.
      selectedFields(options.fields, RELATION_ROW_SHAPE);
      const profile = await openProfile(runtime, options);
      const pair = [Number(reference), Number(other)];
      const removed: Array<Record<string, unknown>> = [];
      const getPage = (path: string): Promise<unknown> =>
        apiGet(profile.instanceUrl, profile.apiKey, path);
      // Every matching relation is found before the first DELETE: the
      // gate previews them, and no page shifts under a delete.
      for await (const element of halElements(
        getPage,
        withPageSize(involvedRelationsPath(reference), DEFAULT_PAGE_SIZE),
      )) {
        const relation = relationRow(element);
        const from = linkIdOf(relation.from);
        const to = linkIdOf(relation.to);
        if (
          (from === pair[0] && to === pair[1]) || (from === pair[1] && to === pair[0])
        ) {
          removed.push(relation);
        }
      }
      if (removed.length === 0) {
        throw new OpCliError(
          "NOT_FOUND",
          `no relation links work package ${reference} with ${other}.`,
          "run wp relations <id> to see what is related.",
        );
      }
      const listed = removed
        .map((relation) => `${String(relation.id)} (${String(relation.type)})`)
        .join(", ");
      requireConfirmation(options, {
        command: "wp unrelate",
        tier: "yes",
        target: `every relation between work packages ${reference} and ${other}`,
        preview: `Found ${plural(removed.length, "relation", "relations")}: ${listed}.`,
      });
      for (const relation of removed) {
        await apiDelete(
          profile.instanceUrl,
          profile.apiKey,
          `/api/v3/relations/${String(relation.id)}`,
        );
      }
      if (options.json === true) {
        const picked = removed.map((relation) =>
          Object.fromEntries(
            selectedFields(options.fields, relation).map((field) => [
              field,
              relation[field],
            ]),
          ),
        );
        runtime.write(`${JSON.stringify(picked)}\n`);
        return;
      }
      for (const relation of removed) {
        renderRecord(runtime, options, relation);
      }
    });

  RECORD_OPTIONS(wp.command("relation-get")
    .description("Show one relation by id")
    .argument("<relation-id>", "id of the relation, as listed by `wp relations`"), "emit a flat JSON record")
    .action(async (reference: string, options: RecordFlags) => {
      runtime.setJsonMode(options.json === true);
      requireRelationId(reference);
      // --fields misuse is refused before any traffic.
      selectedFields(options.fields, RELATION_ROW_SHAPE);
      const profile = await openProfile(runtime, options);
      renderRecord(runtime, options, relationRecord(await readRelation(profile, reference)));
    });

  RECORD_OPTIONS(wp.command("relation-update")
    .description("Change the type, description or lag of one relation (its ends cannot change)")
    .argument("<relation-id>", "id of the relation, as listed by `wp relations`")
    .option("--type <name>", `new relation type: ${RELATION_TYPES.join(", ")}`)
    .option("--description <text>", 'new description; "" clears it')
    .option("--lag <days>", 'new lag in days, precedes and follows only; "" clears it'),
  "emit a flat JSON record")
    .action(async (reference: string, options: RecordFlags & {
      type?: string;
      description?: string;
      lag?: string;
    }) => {
      runtime.setJsonMode(options.json === true);
      requireRelationId(reference);
      if (options.type === undefined && options.description === undefined && options.lag === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          "wp relation-update needs something to change.",
          "pass --type, --description, --lag, or any combination.",
        );
      }
      const type = options.type === undefined ? undefined : normalizeRelationType(options.type);
      const lag = options.lag === undefined || options.lag.trim() === ""
        ? (options.lag === undefined ? undefined : null)
        : parseLag(options.lag);
      if (typeof lag === "number" && type !== undefined) {
        refuseLagForType(type);
      }
      selectedFields(options.fields, RELATION_ROW_SHAPE);
      const body = {
        ...(type === undefined ? {} : { type }),
        ...(options.description === undefined
          ? {}
          : { description: options.description === "" ? null : options.description }),
        ...(lag === undefined ? {} : { lag }),
      };
      const profile = await openProfile(runtime, options);
      if (typeof lag === "number" && type === undefined) {
        // The instance accepts a lag on any type and silently drops it on
        // the ones without one, so the current type is read and checked.
        refuseLagForType(String(relationRecord(await readRelation(profile, reference)).type));
      }
      const wording: WriteWording = {
        action: "relation update",
        unknown: "whether the relation changed is unknown",
        check: `run op-cli wp relation-get ${reference} before repeating the command.`,
      };
      const response = await unknownIfUnfinished(
        () => apiPatchRaw(profile.instanceUrl, profile.apiKey, `/api/v3/relations/${reference}`, body),
        wording,
      );
      if (response.status === 404) {
        throw NOT_FOUND_RELATION(reference);
      }
      if (response.status < 200 || response.status >= 300) {
        throw writeFailure(response.status, response.body, wording);
      }
      renderRecord(runtime, options, relationRecord(response.body));
    });
};
