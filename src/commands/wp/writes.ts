/**
 * How work package writes are sent and worded: POST/PATCH, failure
 * wording, lockVersion conflicts, and the one proof-carrying retry.
 */

import {
  OpCliError,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../../core/errors.js";
import { apiDeleteRaw, apiPatchRaw, apiPostRaw, type RawWriteResponse } from "../../core/http.js";
import { matchByName } from "../../context/resolve.js";
import { type ActiveProfile } from "../../context/profile.js";
import { refreshStoredMetadata } from "../../context/metadata.js";
import type { WpRuntime } from "../runtime.js";
import type { ResolutionMemo, LinkValue } from "./sources.js";
import type { ResolvedAttribute } from "./attributes.js";

/** DELETE one watcher; any non-2xx answer becomes a write failure. */
export async function deleteWatcher(
  profile: ActiveProfile,
  wpId: number | string,
  userId: number | string,
): Promise<void> {
  const response = await unknownIfUnfinished(
    () => apiDeleteRaw(
      profile.instanceUrl,
      profile.apiKey,
      `/api/v3/work_packages/${String(wpId)}/watchers/${String(userId)}`,
    ),
    WATCH_WRITE(String(wpId)),
  );
  if (response.status < 200 || response.status >= 300) {
    throw writeFailure(response.status, response.body, WATCH_WRITE(String(wpId)));
  }
}

const RETRYABLE_WRITE_STATUSES: ReadonlyArray<number> = [404, 422];

/** The attribute an OpenProject rejection blames, e.g. "status". */
function pointedAttribute(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  const embedded = record._embedded as Record<string, unknown> | undefined;
  const details = embedded?.details ?? record.details ?? record.attribute;
  const name = typeof details === "string"
    ? details
    : typeof details === "object" && details !== null
      ? (details as Record<string, unknown>).attribute
      : undefined;
  if (typeof name !== "string") {
    return undefined;
  }
  // Link rejections sometimes spell the target "links/status".
  return name.replace(/^links[./]/i, "");
}

/** What a work package write says when its outcome cannot be known. */
const WP_WRITES = {
  create: {
    action: "create",
    unknown: "whether the work package was created is unknown",
    check: "check whether the work package exists before repeating the command.",
  },
  update: {
    action: "update",
    unknown: "whether the change was applied is unknown",
    check: "run op-cli wp get to see the stored values before repeating the command.",
  },
  move: {
    action: "move",
    unknown: "whether the change was applied is unknown",
    check: "run op-cli wp get to see the stored values before repeating the command.",
  },
} as const satisfies Record<string, WriteWording>;

/**
 * Catalogue mapping for a write that survived the proof-carrying retry:
 * 409 is the optimistic-locking CONFLICT, everything else is the shared
 * write mapping (404, the unknown-state 5xx, the refusal).
 */
export function writeRejection(
  status: number,
  body: unknown,
  verb: keyof typeof WP_WRITES = "create",
): OpCliError {
  // A 409 is the optimistic-locking catalogue entry: the caller either
  // already handled the retry rule or has nothing safe left to try.
  if (status === 409) {
    return new OpCliError("CONFLICT");
  }
  return writeFailure(status, body, WP_WRITES[verb]);
}

/**
 * A create request whose failure to complete leaves the state unknown:
 * timeouts and network errors are never retried on writes, and exit 6
 * says so instead of inviting a duplicate.
 */
export function postCreate(
  profile: ActiveProfile,
  payload: Record<string, unknown>,
): Promise<RawWriteResponse> {
  return unknownIfUnfinished(
    () => apiPostRaw(
      profile.instanceUrl,
      profile.apiKey,
      "/api/v3/work_packages",
      payload,
    ),
    WP_WRITES.create,
  );
}

/**
 * An update request whose failure to complete leaves the state unknown:
 * like create, timeouts and network errors are never retried on writes.
 */
export function patchWp(
  profile: ActiveProfile,
  id: string,
  payload: Record<string, unknown>,
): Promise<RawWriteResponse> {
  return unknownIfUnfinished(
    () => apiPatchRaw(
      profile.instanceUrl,
      profile.apiKey,
      `/api/v3/work_packages/${id}`,
      payload,
    ),
    WP_WRITES.update,
  );
}

/** What a comment write says when its outcome cannot be known. */
export const COMMENT_WRITE = (reference: string): WriteWording => ({
  action: "comment",
  unknown: "whether the comment was posted is unknown",
  check: `run op-cli wp comments ${reference} before repeating the command.`,
});

/** What a comment edit says when its outcome cannot be known. */
export const COMMENT_EDIT_WRITE = (activityId: string): WriteWording => ({
  action: "comment edit",
  unknown: "whether the comment was changed is unknown",
  check: `run op-cli wp comments to see comment ${activityId} before repeating the command.`,
});

/** What a watch or unwatch says when its outcome cannot be known. */
export const WATCH_WRITE = (reference: string): WriteWording => ({
  action: "watch change",
  unknown: "whether the watcher list changed is unknown",
  check: `run op-cli wp watchers ${reference} before repeating the command.`,
});

/** The lockVersion a stored record carries; without it there is no safe update. */
export function lockVersionOf(record: unknown): number {
  const value = typeof record === "object" && record !== null
    ? (record as Record<string, unknown>).lockVersion
    : undefined;
  if (typeof value !== "number") {
    throw new OpCliError(
      "API_ERROR",
      "the work package response carried no lockVersion.",
      "check the instance version with op-cli doctor.",
    );
  }
  return value;
}

/** JSON-level equality: scalars, arrays, and link hrefs compare by value. */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Fields this update writes that somebody else touched between the two
 * reads. Only fields in the patch matter: a colleague's edit elsewhere
 * is exactly the race the single retry exists to absorb, so it never
 * blocks. Link attributes compare by href, scalar and custom-field keys
 * by JSON value. A multi-valued link attribute holds one link per value,
 * so its hrefs compare element-wise.
 */
export function conflictingFields(
  before: unknown,
  after: unknown,
  payload: Record<string, unknown>,
): Array<string> {
  const beforeRecord = before as Record<string, unknown>;
  const afterRecord = after as Record<string, unknown>;
  const conflicts: Array<string> = [];
  for (const key of Object.keys(payload)) {
    if (key === "_links" || key === "lockVersion") {
      continue;
    }
    if (!sameJson(beforeRecord[key], afterRecord[key])) {
      conflicts.push(key);
    }
  }
  const payloadLinks = payload._links as Record<string, { href?: string }> | undefined;
  if (payloadLinks !== undefined) {
    for (const key of Object.keys(payloadLinks)) {
      if (key === "project") {
        continue;
      }
      const beforeLinks = beforeRecord._links as Record<string, unknown> | undefined;
      const afterLinks = afterRecord._links as Record<string, unknown> | undefined;
      const hrefs = (link: unknown): unknown =>
        Array.isArray(link)
          ? link.map(hrefs)
          : typeof link === "object" && link !== null
            ? (link as Record<string, unknown>).href
            : link;
      if (!sameJson(hrefs(beforeLinks?.[key]), hrefs(afterLinks?.[key]))) {
        conflicts.push(key);
      }
    }
  }
  return conflicts;
}

export function conflictError(fields: ReadonlyArray<string>): OpCliError {
  return new OpCliError(
    "CONFLICT",
    `the work package was modified while this update ran: ${fields.join(", ")}.`,
    "read the current values, merge them with your change, and repeat the command.",
    { conflicting_fields: [...fields] },
  );
}

/**
 * The ADR-0002 resolution retry: after a rejected write, retry once only
 * when all three conditions hold — the status is 404 or 422, OpenProject's
 * body points at an attribute we built from a resolved name, and
 * refreshing metadata really changed that id. Otherwise the original
 * response stands untouched: a refresh that changes nothing means the
 * retry would fail identically, so we keep the honest error and spend no
 * second request.
 */
export async function retryWithFreshIds(
  runtime: WpRuntime,
  profile: ActiveProfile,
  response: RawWriteResponse,
  payload: Record<string, unknown>,
  refs: ReadonlyArray<ResolvedAttribute>,
  resend: () => Promise<RawWriteResponse>,
  memo?: ResolutionMemo,
): Promise<RawWriteResponse> {
  if (!RETRYABLE_WRITE_STATUSES.includes(response.status)) {
    return response;
  }
  const pointed = pointedAttribute(response.body);
  if (pointed === undefined) {
    return response;
  }
  const suspects = refs.filter((ref) => ref.attribute === pointed);
  if (suspects.length === 0) {
    return response;
  }
  await refreshStoredMetadata(runtime.env, profile);
  memo?.invalidate();
  const links = payload._links as Record<string, LinkValue>;
  let changedAny = false;
  for (const suspect of suspects) {
    // After the refresh the cache holds the fresh snapshot; a value that
    // no longer resolves uniquely cannot prove its id moved, so it keeps
    // the original error too.
    const match = matchByName(suspect.raw, await suspect.source.load());
    if (match.kind !== "unique") {
      continue;
    }
    const refreshed = Number(match.entry.value);
    if (refreshed === suspect.idBefore) {
      continue;
    }
    changedAny = true;
    const patched = { href: `${suspect.hrefBase}${String(refreshed)}` };
    if (!suspect.link) {
      payload[suspect.attribute] = patched;
      continue;
    }
    // A multi-valued attribute keeps its other values: only the element
    // built from this very name moves.
    const current = links[suspect.attribute];
    links[suspect.attribute] = Array.isArray(current)
      ? current.map((entry) =>
          entry.href === `${suspect.hrefBase}${String(suspect.idBefore)}`
            ? patched
            : entry)
      : patched;
  }
  if (!changedAny) {
    return response;
  }
  return resend();
}
