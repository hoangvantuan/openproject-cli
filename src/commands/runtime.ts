/**
 * The plumbing every command group shares: the runtime run() hands each
 * group, the registrar types, and the helpers lent to every module
 * (profile opening, --fields, record rendering, author names).
 */

import { type Command } from "commander";
import { OpCliError } from "../core/errors.js";
import { type CollectionRuntime } from "../core/define.js";
import { isFlatLink } from "../core/hal.js";
import { apiGet } from "../core/http.js";
import { isIdForm, rankByCloseness } from "../context/resolve.js";
import {
  parseProjectOverride,
  type ActiveProfile,
  type ContextOverrides,
} from "../context/profile.js";
import type { RunEnvironment } from "../run.js";
import { formatCell, renderTable } from "../output/table.js";

/** What run() hands every command group it registers. */
export interface GroupRuntime {
  readonly env: RunEnvironment;
  readonly resolve: (overrides?: ContextOverrides) => Promise<ActiveProfile>;
  readonly write: (text: string) => void;
  readonly writeErr: (text: string) => void;
  /** Raw bytes for stdout: a downloaded file is not text. */
  readonly writeBytes: (bytes: Uint8Array) => void;
  readonly setJsonMode: (on: boolean) => void;
  /** Present only when the host can hand over stdin (bin.ts can). */
  readonly readStdin?: () => Promise<string>;
  /**
   * Waits `ms` milliseconds between polls (`ai run`). run() always sets
   * it: RunIo.sleep when given (tests: instant, recording), else a real
   * timer, so a command never calls setTimeout itself. Optional only
   * because derived runtimes (query-write.ts) are built without it.
   */
  readonly sleep?: (ms: number) => Promise<void>;
}

export type WpRuntime = GroupRuntime;

/**
 * The shared tails of a record or list command, lent to every module that
 * registers commands (attachments, and the W1 modules): one
 * spelling of --json, --fields, profile opening and author names.
 */
export interface WpHelpers {
  readonly openProfile: typeof openProfile;
  readonly openConnection: typeof openConnection;
  readonly requireWpId: typeof requireWpId;
  readonly wpNotFound: typeof wpNotFound;
  readonly renderRecord: typeof renderRecord;
  readonly selectedFields: typeof selectedFields;
  /** The author-name resolver; the key names the user link of the row. */
  readonly authorResolver: typeof authorResolver;
  /** Connects defineCollectionCommand lists to the profile and output. */
  readonly collectionRuntime: CollectionRuntime;
  /** The id of a flat HAL link, or null. */
  readonly linkIdOf: typeof linkIdOf;
}

/**
 * A module that adds subcommands under `op-cli wp`. Each W1 module owns
 * one, so W1 issues add commands without editing commands/wp/index.ts.
 */
export type WpRegistrar = (wp: Command, runtime: WpRuntime, helpers: WpHelpers) => void;

/**
 * A module that adds a top-level group (`op-cli reminder`, …). It calls
 * `program.command(<noun>)` itself, only once it has commands, so an
 * unimplemented seam adds nothing to `--help`.
 */
export type GroupRegistrar = (program: Command, runtime: GroupRuntime, helpers: WpHelpers) => void;

/** The helpers for one runtime; run() builds them once for every group. */
export function wpHelpers(runtime: GroupRuntime): WpHelpers {
  return {
    openProfile,
    openConnection,
    requireWpId,
    wpNotFound,
    renderRecord,
    selectedFields,
    authorResolver,
    linkIdOf,
    collectionRuntime: {
      connect: async (options) => {
        const profile = await runtime.resolve({
          profile: typeof options.profile === "string" ? options.profile : undefined,
          project: typeof options.project === "string"
            ? parseProjectOverride(options.project)
            : undefined,
        });
        return (path) => apiGet(profile.instanceUrl, profile.apiKey, path);
      },
      write: runtime.write,
      writeErr: runtime.writeErr,
      setJsonMode: runtime.setJsonMode,
    },
  };
}

// Canonical row order for a single-record table; every other key of the
// flattened record follows in server order.
const PREFERRED_FIELDS = [
  "id",
  "subject",
  "type",
  "status",
  "priority",
  "assignee",
  "author",
  "project",
  "version",
  "targetVersions",
  "observedInVersions",
  "category",
  "startDate",
  "dueDate",
  "estimatedTime",
  "remainingTime",
  "percentageDone",
  "storyPoints",
  "createdAt",
  "updatedAt",
  "lockVersion",
] as const;

function defaultFields(record: Record<string, unknown>): Array<string> {
  const preferred = PREFERRED_FIELDS.filter((field) => field in record);
  const rest = Object.keys(record).filter(
    (key) => !(preferred as ReadonlyArray<string>).includes(key),
  );
  return [...preferred, ...rest];
}

export function selectedFields(
  raw: string | undefined,
  record: Record<string, unknown>,
  /**
   * What already happened, when the record is the result of a completed
   * write. A bad --fields name is still misuse, but the message has to
   * say the write landed or it invites a repeat that writes twice.
   */
  done?: string,
): Array<string> {
  if (raw === undefined) {
    return defaultFields(record);
  }
  const requested = [
    ...new Set(
      raw.split(",").map((name) => name.trim()).filter((name) => name !== ""),
    ),
  ];
  const first = requested.find((name) => !(name in record));
  if (first !== undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${done === undefined ? "" : `${done}; `}`
        + `field "${first}" is not a column. Valid fields, closest first: `
        + `${rankByCloseness(first, Object.keys(record)).join(", ")}.`,
      "run the command without --fields to list every available column.",
    );
  }
  return requested;
}

/** The NOT_FOUND of a work package a command addressed by id. */
function wpNotFound(reference: string): OpCliError {
  return new OpCliError(
    "NOT_FOUND",
    `work package ${reference} does not exist or is not visible to you.`,
    "check the id; run op-cli wp list to find work packages.",
  );
}

/** Work packages are addressed by numeric id everywhere on this surface. */
export function requireWpId(reference: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `work package "${reference}" is not an id.`,
      "work packages are addressed by their numeric id.",
    );
  }
}

/**
 * The one shared tail of every single-record command: --fields plus the
 * two shapes, a FIELD/VALUE table by default.
 */
export function renderRecord(
  runtime: Pick<WpRuntime, "write">,
  options: { json?: boolean; fields?: string },
  record: Record<string, unknown>,
  done?: string,
): void {
  const fields = selectedFields(options.fields, record, done);
  if (options.json === true) {
    const picked: Record<string, unknown> = {};
    for (const field of fields) {
      picked[field] = record[field];
    }
    runtime.write(`${JSON.stringify(picked)}\n`);
    return;
  }
  runtime.write(
    renderTable(
      ["FIELD", "VALUE"],
      fields.map((field) => [field, formatCell(record[field])]),
    ),
  );
}

/**
 * The shared opening of every command on this surface: JSON mode first,
 * then the id check is the caller's, then the profile.
 */
export async function openProfile(
  runtime: Pick<WpRuntime, "write" | "setJsonMode" | "resolve">,
  options: { json?: boolean; fields?: string; profile?: string; project?: string },
): Promise<ActiveProfile> {
  runtime.setJsonMode(options.json === true);
  return runtime.resolve({
    profile: options.profile,
    project: parseProjectOverride(options.project),
  });
}

/** An opened profile and the getter that reads with it. */
export interface Connection {
  readonly profile: ActiveProfile;
  readonly getPage: (path: string) => Promise<unknown>;
}

/** openProfile, plus the getter every read of the command goes through. */
async function openConnection(
  runtime: Pick<WpRuntime, "write" | "setJsonMode" | "resolve">,
  options: { json?: boolean; fields?: string; profile?: string; project?: string },
): Promise<Connection> {
  const profile = await openProfile(runtime, options);
  return { profile, getPage: (path) => apiGet(profile.instanceUrl, profile.apiKey, path) };
}

export function collectValue(value: string, previous: Array<string>): Array<string> {
  return [...previous, value];
}

/** Like collectValue, but a flag left out stays undefined, not empty. */
export function collectOptional(value: string, previous?: Array<string>): Array<string> {
  return [...(previous ?? []), value];
}

export function linkIdOf(link: unknown): number | null {
  return isFlatLink(link) ? link.id : null;
}

/**
 * One principal's name, or null when this instance will not give it. The
 * principals collection is the only one filterable by id, so a single
 * request answers for one author.
 *
 * A name is a nicety: an instance whose key cannot read principals must
 * still be able to list comments, so a refusal degrades to null. Network
 * and server failures are NOT swallowed; turning those into a bare id
 * would hide a broken instance behind a cosmetic fallback.
 */
async function principalName(
  getPage: (path: string) => Promise<unknown>,
  id: number,
): Promise<string | null> {
  const filters = encodeURIComponent(
    JSON.stringify([{ id: { operator: "=", values: [String(id)] } }]),
  );
  try {
    const page = (await getPage(`/api/v3/principals?filters=${filters}`)) as {
      _embedded?: { elements?: ReadonlyArray<{ name?: unknown }> };
    };
    const name = page._embedded?.elements?.[0]?.name;
    return typeof name === "string" ? name : null;
  } catch (error) {
    if (
      error instanceof OpCliError
      && (error.code === "AUTH_FAILED"
        || error.code === "PERMISSION_DENIED"
        || error.code === "NOT_FOUND")
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Fills in the author name an activities collection leaves out: a real
 * instance links the user by href with no title, and this CLI exists to
 * show names rather than the ids the API speaks. Each id is looked up at
 * most once per run, and a row that already carries a name costs nothing.
 */
export function authorResolver(
  getPage: (path: string) => Promise<unknown>,
  /** The key of the row that holds the user link: comments use `user`. */
  key = "user",
): (row: Record<string, unknown>) => Promise<Record<string, unknown>> {
  const named = new Map<number, string | null>();
  return async (row) => {
    const user = row[key];
    if (!isFlatLink(user) || user.id === null || user.name !== null) {
      return row;
    }
    const id = user.id;
    if (!named.has(id)) {
      named.set(id, await principalName(getPage, id));
    }
    const name = named.get(id) ?? null;
    return name === null ? row : { ...row, [key]: { id, name } };
  };
}
