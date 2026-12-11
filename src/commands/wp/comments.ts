/**
 * Activity rows and the discussion commands: wp comments, history,
 * watchers, comment, comment-edit. Attachments and relations register
 * from here so --help keeps its order.
 */

import { type Command } from "commander";
import { OpCliError, unknownIfUnfinished, writeFailure } from "../../core/errors.js";
import { defineCollectionCommand } from "../../core/define.js";
import {
  CONFIGURATION_PATH,
  featureUnavailable,
  offeredFeatures,
  type KeyedFeature,
} from "../../core/feature.js";
import { flattenHalRecord } from "../../core/hal.js";
import { validateMentionSyntax } from "../../core/mentions.js";
import { apiGet, apiPatchRaw, apiPostRaw } from "../../core/http.js";
import { isIdForm } from "../../context/resolve.js";
import { registerAttachmentCommands } from "../attachments.js";
import { registerRelationCommands } from "../relations.js";
import type { WpHelpers, WpRuntime } from "../runtime.js";
import {
  selectedFields,
  requireWpId,
  renderRecord,
  openProfile,
  authorResolver,
} from "../runtime.js";
import { resolveWpMentions, projectIdOfWorkPackage, projectIdOfActivity } from "./sources.js";
import { COMMENT_WRITE, COMMENT_EDIT_WRITE } from "./writes.js";
import { recordOptions } from "./read.js";

// The activity's text is called `comment` by the API, by these columns,
// and by --fields on every command that renders one. It had two names
// before, so --fields refused the name the table itself was using.
export const COMMENT_COLUMNS = [
  { title: "ID", field: "id" },
  { title: "AUTHOR", field: "user" },
  { title: "COMMENT", field: "comment" },
  { title: "INTERNAL", field: "internal" },
  { title: "CREATED", field: "createdAt" },
] as const;

export const HISTORY_COLUMNS = [
  { title: "ID", field: "id" },
  { title: "KIND", field: "kind" },
  { title: "AUTHOR", field: "user" },
  { title: "COMMENT", field: "comment" },
  { title: "DETAILS", field: "details" },
  { title: "CREATED", field: "createdAt" },
] as const;

export const WATCHER_COLUMNS = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
] as const;

/**
 * One flat row per activity; the raw _type becomes the KIND column and
 * survives flattening because flattenHalRecord drops _type from records.
 * The formattable `comment` collapses to its raw text so the one name
 * means one thing wherever an activity is rendered.
 *
 * `details` carries the audit half the comment never could: the changes
 * behind a system activity, one instance-spelled sentence per attribute
 * ("Status changed from New to In progress"). A comment activity changed
 * nothing, so its details render empty rather than absent.
 *
 * `internal` is the visibility flag of a comment: true when only users with
 * the internal-comment permission may read it. An activity the instance
 * does not flag reads as false.
 */
export function activityRow(element: unknown): Record<string, unknown> {
  const resource = element as { readonly _type?: unknown };
  const kind = typeof resource._type === "string"
    ? resource._type.replace(/^Activity::/, "")
    : "";
  const record = flattenHalRecord(element);
  const comment = record.comment as { raw?: unknown } | null | undefined;
  return {
    id: record.id,
    kind,
    user: record.user,
    comment: typeof comment?.raw === "string" ? comment.raw : "",
    internal: record.internal === true,
    details: activityDetails(record.details),
    createdAt: record.createdAt,
  };
}

/**
 * The changes of one activity as a single line: each detail arrives as the
 * instance already spells it, so joining the raw texts keeps the summary
 * honest in every locale instead of re-deriving it from values the API
 * does not hand back. Details without raw text contribute nothing.
 */
function activityDetails(details: unknown): string {
  if (!Array.isArray(details)) {
    return "";
  }
  return details
    .map((detail) => {
      const raw = (detail as { raw?: unknown } | null)?.raw;
      return typeof raw === "string" ? raw : "";
    })
    .filter((text) => text !== "")
    .join("; ");
}

/**
 * The key set of an activityRow output, so `wp comment` can refuse a bad
 * --fields before it writes. Taken FROM the row builder rather than
 * restated beside it: a declaration that drifts from the record it
 * describes is the bug this ticket is about.
 */
const ACTIVITY_ROW_SHAPE: Record<string, unknown> = activityRow({});

/** Comments are the Comment-kind slice of the same activity stream. */
export function commentRow(element: unknown): Record<string, unknown> | undefined {
  const row = activityRow(element);
  return row.kind === "Comment" ? row : undefined;
}

/** A watcher is a plain user resource; the whole flat record, `--fields` projects it. */
export function watcherRow(element: unknown): Record<string, unknown> {
  return flattenHalRecord(element);
}

const INTERNAL_COMMENTS: KeyedFeature = {
  name: "Internal comments",
  edition: "enterprise",
  key: "internal_comments",
};

/**
 * Refuses `wp comment --internal` before anything is written when the
 * instance's `availableFeatures` lacks `internal_comments` (#114): such an
 * instance ignores the key and stores a public comment. A configuration
 * that cannot be read cannot tell, so the comment goes out as before and
 * the after-write warning still catches a public one (ADR-0008: the list
 * words an error, it never hides a command).
 */
async function requireInternalComments(
  getPage: (path: string) => Promise<unknown>,
): Promise<void> {
  const offered = await offeredFeatures(getPage);
  if (offered === undefined || offered.has(INTERNAL_COMMENTS.key)) {
    return;
  }
  throw featureUnavailable(
    INTERNAL_COMMENTS,
    CONFIGURATION_PATH,
    undefined,
    `${CONFIGURATION_PATH} does not list ${INTERNAL_COMMENTS.key}; nothing was posted`,
  );
}

/** wp comments, history, attachments, relations, watchers, comment, comment-edit */
export function registerWpDiscussionCommands(wp: Command, runtime: WpRuntime, helpers: WpHelpers): void {
  // ---------------------------------------------------------------------------
  // Discussion, history, schema (relations: ./relations.ts)

  const collectionRuntime = helpers.collectionRuntime;

  wp.addCommand(defineCollectionCommand(
    {
      name: "comments",
      description: "List comments of one work package (API v3 has no comment delete)",
      path: (id) => `/api/v3/work_packages/${id}/activities`,
      row: commentRow,
      columns: COMMENT_COLUMNS,
      resolve: authorResolver,
    },
    collectionRuntime,
  ));

  wp.addCommand(defineCollectionCommand(
    {
      name: "history",
      description: "Show the activity history of one work package",
      path: (id) => `/api/v3/work_packages/${id}/activities`,
      row: activityRow,
      columns: HISTORY_COLUMNS,
      resolve: authorResolver,
    },
    collectionRuntime,
  ));

  registerAttachmentCommands(wp, runtime, helpers);
  registerRelationCommands(wp, runtime, helpers);

  wp.addCommand(defineCollectionCommand(
    {
      name: "watchers",
      description: "List the watchers of one work package",
      path: (id) => `/api/v3/work_packages/${id}/watchers`,
      row: watcherRow,
      columns: WATCHER_COLUMNS,
    },
    collectionRuntime,
  ));

  wp.command("comment")
    .description("Add a comment to one work package")
    .argument("<id>")
    .argument(
      "<text>",
      "markdown body of the comment; use @{<name|id|me>} to mention a user or group (bare @word stays plain text)",
    )
    .option("--internal", "post an internal comment, visible only to users who may see internal comments (Enterprise only)")
    .option(recordOptions.json, "emit a flat JSON record")
    .option(recordOptions.fields, "comma-separated columns to show")
    .option(recordOptions.profile, "use this profile for this command only")
    .option(recordOptions.project, "override the profile default project")
    .action(async (reference: string, text: string, options: {
      internal?: boolean;
      json?: boolean;
      fields?: string;
      profile?: string;
      project?: string;
    }) => {
      requireWpId(reference);
      validateMentionSyntax(text);
      // Writing: --fields misuse is refused before the comment exists, so
      // a caller who fixes the flag and retries cannot post it twice.
      selectedFields(options.fields, ACTIVITY_ROW_SHAPE);
      const profile = await openProfile(runtime, options);
      if (options.internal === true) {
        await requireInternalComments(
          (path) => apiGet(profile.instanceUrl, profile.apiKey, path),
        );
      }
      const resolvedText = await resolveWpMentions(runtime, profile, text, {
        inferProject: () => projectIdOfWorkPackage(profile, reference),
      });
      // The key is sent only with the flag: an instance without the
      // internal_comments feature then sees exactly the public request.
      const body = options.internal === true
        ? { comment: { raw: resolvedText }, internal: true }
        : { comment: { raw: resolvedText } };
      const response = await unknownIfUnfinished(
        () => apiPostRaw(
          profile.instanceUrl,
          profile.apiKey,
          `/api/v3/work_packages/${reference}/activities`,
          body,
        ),
        COMMENT_WRITE(reference),
      );
      // The instance explains its own refusals (an internal comment with
      // the feature off is a 422, not a 403), so the status goes through
      // the shared write mapping instead of a bare API_ERROR.
      if (response.status < 200 || response.status >= 300) {
        throw writeFailure(response.status, response.body, COMMENT_WRITE(reference));
      }
      const created = activityRow(response.body);
      // An instance without internal comments ignores the key and stores a
      // public comment without any error. The POST itself succeeded, so
      // this stays a warning (exit 0): a failing exit would break the
      // outcome contract and read as "nothing was posted".
      if (options.internal === true && created.internal !== true) {
        runtime.writeErr(
          "warning: the instance stored the comment as public; it may not support internal comments.\n",
        );
      }
      const named = await authorResolver(
        (path) => apiGet(profile.instanceUrl, profile.apiKey, path),
      )(created);
      renderRecord(runtime, options, named);
    });

  // A separate command rather than `wp comment --edit`: the target is an
  // activity id, not a work package id, so the `<id>` of `wp comment`
  // would mean two different things. The API has no activity delete, so
  // there is deliberately no `comment-delete`.
  wp.command("comment-edit")
    .description(
      "Edit an existing comment by activity id (see `wp comments`); API v3 has no comment delete",
    )
    .argument("<activity-id>", "id of the comment, as listed by `wp comments`")
    .argument(
      "<text>",
      "new markdown body of the comment; use @{<name|id|me>} to mention a user or group (bare @word stays plain text)",
    )
    .option(recordOptions.json, "emit a flat JSON record")
    .option(recordOptions.fields, "comma-separated columns to show")
    .option(recordOptions.profile, "use this profile for this command only")
    .option(
      recordOptions.project,
      "override the profile default project when resolving @{...} mentions",
    )
    .action(async (activityId: string, text: string, options: {
      json?: boolean;
      fields?: string;
      profile?: string;
      project?: string;
    }) => {
      if (!isIdForm(activityId)) {
        throw new OpCliError(
          "USAGE_ERROR",
          `activity "${activityId}" is not an id.`,
          "comments are addressed by the numeric id `wp comments` lists.",
        );
      }
      if (text.trim() === "") {
        throw new OpCliError(
          "USAGE_ERROR",
          "the new comment text is empty.",
          "an edit cannot blank a comment; the API has no comment delete either.",
        );
      }
      validateMentionSyntax(text);
      // Writing: --fields misuse is refused before the comment changes.
      selectedFields(options.fields, ACTIVITY_ROW_SHAPE);
      const profile = await openProfile(runtime, options);
      const path = `/api/v3/activities/${activityId}`;
      const rawActivity = await apiGet(profile.instanceUrl, profile.apiKey, path);
      const current = activityRow(rawActivity);
      if (current.kind !== "Comment" || current.comment === "") {
        throw new OpCliError(
          "USAGE_ERROR",
          `activity ${activityId} is a change journal, not a comment.`,
          "only entries listed by `wp comments` can be edited.",
        );
      }
      const resolvedText = await resolveWpMentions(runtime, profile, text, {
        inferProject: () => projectIdOfActivity(profile, rawActivity),
      });
      let updated: Record<string, unknown>;
      try {
        // PATCH takes the comment as a plain string; the {raw} object the
        // POST takes is a 400 here.
        const response = await unknownIfUnfinished(
          () => apiPatchRaw(
            profile.instanceUrl,
            profile.apiKey,
            path,
            { comment: resolvedText },
          ),
          COMMENT_EDIT_WRITE(activityId),
        );
        if (response.status < 200 || response.status >= 300) {
          throw writeFailure(response.status, response.body, COMMENT_EDIT_WRITE(activityId));
        }
        updated = activityRow(response.body);
      } catch (error) {
        // A 401 stays AUTH_FAILED as http.ts raised it; only a 403 is
        // this key lacking the right to edit someone else's comment.
        if (error instanceof OpCliError && error.code === "PERMISSION_DENIED") {
          throw new OpCliError(
            "PERMISSION_DENIED",
            `this key may not edit comment ${activityId}.`,
            "only your own comments, or any comment with the \"Edit notes\" permission, can be edited.",
            error.details,
          );
        }
        throw error;
      }
      const named = await authorResolver(
        (lookup) => apiGet(profile.instanceUrl, profile.apiKey, lookup),
      )(updated);
      renderRecord(runtime, options, named);
    });
}
