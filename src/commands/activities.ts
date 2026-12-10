import type { Command } from "commander";

import { emitRows, rowViewOf, type CollectionColumn, type ParsedOptions } from "../core/define.js";
import {
  OpCliError,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { requireFeatureBelow, type Feature } from "../core/feature.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiGet, apiPatchRaw, authenticate } from "../core/http.js";
import { isIdForm } from "../context/resolve.js";
import type { ActiveProfile } from "../context/profile.js";
import {
  ATTACHMENT_COLUMNS,
  attachmentRow,
  uploadAttachment,
  type UploadOptions,
} from "./attachments.js";
import type { WpHelpers, WpRegistrar, WpRuntime } from "./wp.js";

/**
 * Emoji reactions on comments (OpenProject 15.x and later). A per-comment
 * or per-work-package reactions collection that answers 404 under a
 * parent that exists means the instance has no reactions.
 */
export const EMOJI_REACTIONS: Feature = { name: "Emoji reactions", edition: "community" };

/** The reactions the API accepts, in the order its spec lists them. */
export const REACTIONS = [
  "thumbs_up",
  "thumbs_down",
  "grinning_face_with_smiling_eyes",
  "confused_face",
  "heart",
  "party_popper",
  "rocket",
  "eyes",
] as const;

const REACTION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "REACTION", field: "reaction" },
  { title: "EMOJI", field: "emoji" },
  { title: "COUNT", field: "reactionsCount" },
  { title: "FIRST", field: "firstReactionAt" },
];

const WP_REACTION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ACTIVITY", field: "activity" },
  ...REACTION_COLUMNS,
];

/**
 * One emoji reaction as a flat row: the comment it belongs to as a bare
 * activity id (the column `wp comment-react` takes), and every user who
 * reacted as an id and name. The composite `id` ("1-thumbs_up") names
 * nothing a command accepts, so it is left out.
 */
function reactionRow(element: unknown): Record<string, unknown> {
  const flat = flattenHalRecord(element);
  const reactable = flat.reactable as { id?: unknown } | undefined;
  return {
    activity: typeof reactable?.id === "number" ? reactable.id : null,
    reaction: flat.reaction ?? null,
    emoji: flat.emoji ?? null,
    reactionsCount: flat.reactionsCount ?? null,
    firstReactionAt: flat.firstReactionAt ?? null,
    users: Array.isArray(flat.reactingUsers) ? flat.reactingUsers : [],
  };
}

function elementsOf(collection: unknown): ReadonlyArray<unknown> {
  const embedded = (collection as { _embedded?: { elements?: unknown } } | null)?._embedded;
  return Array.isArray(embedded?.elements) ? embedded.elements : [];
}

function requireActivityId(reference: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `activity "${reference}" is not an id.`,
      "comments are addressed by the numeric id `wp comments` lists.",
    );
  }
}

function reactionOf(raw: string): (typeof REACTIONS)[number] {
  const match = REACTIONS.find((reaction) => reaction === raw.trim().toLowerCase());
  if (match === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `"${raw}" is not a reaction. Valid reactions: ${REACTIONS.join(", ")}.`,
      "pass one of the reaction names, e.g. thumbs_up.",
    );
  }
  return match;
}

/** The reactions of one comment; a parent that exists turns a 404 into FEATURE_UNAVAILABLE. */
async function activityReactions(
  profile: ActiveProfile,
  activityId: string,
): Promise<ReadonlyArray<Record<string, unknown>>> {
  const path = `/api/v3/activities/${activityId}/emoji_reactions`;
  const collection = await requireFeatureBelow(
    EMOJI_REACTIONS,
    path,
    () => apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/activities/${activityId}`),
    () => apiGet(profile.instanceUrl, profile.apiKey, path),
  );
  return elementsOf(collection).map(reactionRow);
}

/** The flags of a list command: --json, --fields, --profile, --project. */
type ListOptions = ParsedOptions & {
  json?: boolean;
  fields?: string;
  profile?: string;
  project?: string;
};

/** The record flags every command here shares. */
function recordFlags(command: Command, json: string): Command {
  return command
    .option("--json", json)
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project");
}

/** What a reaction toggle says when its outcome cannot be known. */
const REACT_WRITE = (activityId: string): WriteWording => ({
  action: "reaction change",
  unknown: "whether the reaction changed is unknown",
  check: `run op-cli wp comment-reactions ${activityId} before repeating the command.`,
});

interface ReactOptions {
  remove?: boolean;
  json?: boolean;
  profile?: string;
  project?: string;
}

function reportReaction(
  runtime: Pick<WpRuntime, "write">,
  options: ReactOptions,
  activityId: string,
  reaction: string,
  reacted: boolean,
  changed: boolean,
): void {
  if (options.json === true) {
    runtime.write(`${JSON.stringify({
      activityId: Number(activityId),
      reaction,
      reacted,
      changed,
    })}\n`);
    return;
  }
  const verdict = reacted
    ? (changed ? "You now react with" : "You already react with")
    : (changed ? "You no longer react with" : "You had not reacted with");
  runtime.write(`${verdict} ${reaction} to comment ${activityId}.\n`);
}

/**
 * Comment attachments and emoji reactions (#84). The commands take an
 * activity id, as `wp comments` lists it, except `wp reactions`, which
 * takes a work package id. API v3 has no comment delete, so nothing here
 * deletes a comment; removing your own reaction is your own reversible
 * state and needs no confirmation (ADR-0007).
 */
export const registerActivityCommands: WpRegistrar = (wp, runtime, helpers) => {
  registerCommentAttachments(wp, runtime, helpers);
  registerReactions(wp, runtime, helpers);
};

function registerCommentAttachments(wp: Command, runtime: WpRuntime, helpers: WpHelpers): void {
  recordFlags(
    wp.command("comment-attachments")
      .description("List the attachments of one comment by activity id (see `wp comments`)")
      .argument("<activity-id>", "id of the comment, as listed by `wp comments`"),
    "emit a JSON array",
  ).action(async (activityId: string, options: ListOptions) => {
    runtime.setJsonMode(options.json === true);
    requireActivityId(activityId);
    // A typo in --fields is refused before any traffic.
    rowViewOf(ATTACHMENT_COLUMNS, options);
    const profile = await helpers.openProfile(runtime, options);
    const getPage = (path: string): Promise<unknown> =>
      apiGet(profile.instanceUrl, profile.apiKey, path);
    const collection = await getPage(`/api/v3/activities/${activityId}/attachments`);
    const named = helpers.authorResolver(getPage, "author");
    const rows: Array<Record<string, unknown>> = [];
    for (const element of elementsOf(collection)) {
      rows.push(await named(attachmentRow(element)));
    }
    emitRows(runtime, ATTACHMENT_COLUMNS, rows, options);
  });

  recordFlags(
    wp.command("comment-attach")
      .description("Upload a file as an attachment of one comment by activity id (see `wp comments`)")
      .argument("<activity-id>", "id of the comment, as listed by `wp comments`")
      .argument("<path>", "file to upload")
      .option("--description <text>", "description stored with the attachment")
      .option("--name <fileName>", "file name to store instead of the file's own"),
    "emit a flat JSON record",
  ).action((activityId: string, path: string, options: UploadOptions) => {
    requireActivityId(activityId);
    return uploadAttachment(runtime, helpers, {
      path: `/api/v3/activities/${activityId}/attachments`,
      listCommand: `op-cli wp comment-attachments ${activityId}`,
    }, path, options);
  });
}

function registerReactions(wp: Command, runtime: WpRuntime, helpers: WpHelpers): void {
  recordFlags(
    wp.command("comment-reactions")
      .description("List the emoji reactions of one comment by activity id (see `wp comments`)")
      .argument("<activity-id>", "id of the comment, as listed by `wp comments`"),
    "emit a JSON array",
  ).action(async (activityId: string, options: ListOptions) => {
    runtime.setJsonMode(options.json === true);
    requireActivityId(activityId);
    rowViewOf(REACTION_COLUMNS, options);
    const profile = await helpers.openProfile(runtime, options);
    emitRows(runtime, REACTION_COLUMNS, await activityReactions(profile, activityId), options);
  });

  recordFlags(
    wp.command("reactions")
      .description("List the emoji reactions on every comment of one work package")
      .argument("<id>", "work package id"),
    "emit a JSON array",
  ).action(async (reference: string, options: ListOptions) => {
    runtime.setJsonMode(options.json === true);
    helpers.requireWpId(reference);
    rowViewOf(WP_REACTION_COLUMNS, options);
    const profile = await helpers.openProfile(runtime, options);
    const path = `/api/v3/work_packages/${reference}/activities_emoji_reactions`;
    const collection = await requireFeatureBelow(
      EMOJI_REACTIONS,
      path,
      () => apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/work_packages/${reference}`),
      () => apiGet(profile.instanceUrl, profile.apiKey, path),
    );
    emitRows(runtime, WP_REACTION_COLUMNS, elementsOf(collection).map(reactionRow), options);
  });

  // The API toggles: the same PATCH adds a reaction and takes it away, so
  // a blind repeat undoes the first call. The command reads the current
  // reactions first and writes only when your reaction is not already in
  // the requested state (the `wp watch` contract: `changed` says which).
  wp.command("comment-react")
    .description("Add your emoji reaction to one comment by activity id, or take it away with --remove")
    .argument("<activity-id>", "id of the comment, as listed by `wp comments`")
    .argument("<reaction>", `one of: ${REACTIONS.join(", ")}`)
    .option("--remove", "take your reaction away instead of adding it")
    .option("--json", "emit a flat JSON record")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (activityId: string, rawReaction: string, options: ReactOptions) => {
      runtime.setJsonMode(options.json === true);
      requireActivityId(activityId);
      const reaction = reactionOf(rawReaction);
      const wanted = options.remove !== true;
      const profile = await helpers.openProfile(runtime, options);
      const me = (await authenticate(profile.instanceUrl, profile.apiKey)).id;
      const current = (await activityReactions(profile, activityId))
        .find((row) => row.reaction === reaction);
      const users = (current?.users ?? []) as ReadonlyArray<{ id?: unknown }>;
      const reacted = users.some((user) => user.id === me);
      if (reacted === wanted) {
        reportReaction(runtime, options, activityId, reaction, reacted, false);
        return;
      }
      const response = await unknownIfUnfinished(
        () => apiPatchRaw(
          profile.instanceUrl,
          profile.apiKey,
          `/api/v3/activities/${activityId}/emoji_reactions`,
          { reaction },
        ),
        REACT_WRITE(activityId),
      );
      if (response.status < 200 || response.status >= 300) {
        throw writeFailure(response.status, response.body, REACT_WRITE(activityId));
      }
      reportReaction(runtime, options, activityId, reaction, wanted, true);
    });
}
