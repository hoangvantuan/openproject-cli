import { ERROR_CATALOGUE, OpCliError } from "./errors.js";

/**
 * An OpenProject feature that an instance may lack: an older release, a
 * module disabled in the project, or an Enterprise feature without a
 * token (ADR-0008). A command declares which feature its collection root
 * belongs to; the CLI never checks versions up front.
 */
export interface Feature {
  /** The name OpenProject uses for it, e.g. "Backlogs", "Meetings". */
  readonly name: string;
  /** "enterprise" when only a paid plan offers it (ledger `edition`). */
  readonly edition: "community" | "enterprise";
  /** True when a project can switch it off as a module. */
  readonly module?: boolean;
  /**
   * Its `availableFeatures` key in /api/v3/configuration (e.g.
   * `custom_actions`), when the instance lists one for it.
   */
  readonly key?: string;
  /**
   * What else an Enterprise feature needs besides the token, worded for
   * the hint ("an administrator enables it and connects an LLM provider").
   */
  readonly setup?: string;
}

export const BACKLOGS: Feature = { name: "Backlogs", edition: "community", module: true };

/**
 * True when the path names a collection, not one resource: its last
 * segment is neither an id nor a date. `/api/v3/meetings` and
 * `/api/v3/projects/5/meetings` are roots; `/api/v3/meetings/5` and
 * `/api/v3/days/non_working/2026-12-25` are not.
 */
export function isCollectionRoot(path: string): boolean {
  const last = withoutQuery(path).replace(/\/+$/, "").split("/").pop() ?? "";
  return last !== "" && !/^\d+$/.test(last) && !/^\d{4}-\d{2}-\d{2}$/.test(last);
}

/** The path without its query string. */
function withoutQuery(path: string): string {
  return path.split("?")[0] ?? path;
}

function hintFor(feature: Feature): string {
  if (feature.edition === "enterprise") {
    return `${feature.name} is Enterprise only; `
      + `${feature.setup ?? "it needs an active OpenProject Enterprise token"}.`;
  }
  return feature.module === true
    ? `enable the ${feature.name} module in the project settings, or upgrade OpenProject.`
    : `upgrade OpenProject to a release that offers ${feature.name}.`;
}

/**
 * The FEATURE_UNAVAILABLE error for `path`: "The instance does not offer
 * <feature>: <reason>." The reason defaults to "<path> answered <status>"
 * when the caller knows the status (a 404 on the collection root, or
 * another status it proved means the same), else "<path> refused the
 * request". `details` adds caller facts (a run id, an API reason).
 */
export function featureUnavailable(
  feature: Feature,
  path: string,
  status?: number,
  reason?: string,
  details: Readonly<Record<string, unknown>> = {},
): OpCliError {
  const bare = withoutQuery(path);
  const why = reason
    ?? (status === undefined ? `${bare} refused the request` : `${bare} answered ${String(status)}`);
  return new OpCliError(
    "FEATURE_UNAVAILABLE",
    `The instance does not offer ${feature.name}: ${why}.`,
    hintFor(feature),
    {
      ...(status === undefined ? {} : { status }),
      feature: feature.name,
      edition: feature.edition,
      path: bare,
      ...details,
    },
  );
}

/**
 * Runs a read of `path`, a collection root that belongs to `feature`, and
 * turns its NOT_FOUND into FEATURE_UNAVAILABLE. Wrap only the collection
 * read: a 404 from resolving a project or one resource must stay
 * NOT_FOUND, and a path that is not a collection root never maps.
 *
 * Use it only when nothing above the root can be missing: a top-level
 * root (`/api/v3/meetings`), or a project collection read after the
 * project resolved. A sub-collection of a resource the caller has not
 * read (`/api/v3/work_packages/5/reminders`) needs requireFeatureBelow.
 */
export async function requireFeature<T>(
  feature: Feature,
  path: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND" && isCollectionRoot(path)) {
      throw featureUnavailable(feature, path, 404);
    }
    throw error;
  }
}

/** Where the instance lists the feature keys it offers (`availableFeatures`). */
export const CONFIGURATION_PATH = "/api/v3/configuration";

/** A feature the instance names in its `availableFeatures` list. */
export type KeyedFeature = Feature & { readonly key: string };

/**
 * The feature keys the instance offers (`availableFeatures` of
 * `/api/v3/configuration`, e.g. `placeholder_users`), or undefined when
 * the configuration cannot be read or carries no list. ADR-0008: read it
 * only to word an error, never to hide a command up front.
 */
export async function offeredFeatures(
  getPage: (path: string) => Promise<unknown>,
): Promise<ReadonlySet<string> | undefined> {
  let configuration: unknown;
  try {
    configuration = await getPage(CONFIGURATION_PATH);
  } catch (error) {
    if (error instanceof OpCliError) {
      return undefined;
    }
    throw error;
  }
  const keys = (configuration as { readonly availableFeatures?: unknown } | null)?.availableFeatures;
  return Array.isArray(keys)
    ? new Set(keys.filter((key): key is string => typeof key === "string"))
    : undefined;
}

/**
 * The HTTP status of a refusal that may mean a missing feature: 400, 403,
 * 404 or 422. "unknown" for a client-error refusal whose status the error
 * did not keep (writeRefusal leaves it out); undefined for anything else
 * (an outage, a transport failure, a rejected key), which never rewords.
 */
function refusalStatus(error: OpCliError): number | "unknown" | undefined {
  const status = error.details?.status;
  if (typeof status === "number") {
    return [400, 403, 404, 422].includes(status) ? status : undefined;
  }
  if (error.code === "NOT_FOUND") {
    return 404;
  }
  if (error.code === "PERMISSION_DENIED") {
    return 403;
  }
  // A client error keeps OpenProject's own message and the "fix the
  // rejected values" hint (writeRefusal); an outage, a 5xx or a 429 keeps
  // the catalogue's hint, and must not be reworded.
  return error.code === "API_ERROR"
    && error.message !== ERROR_CATALOGUE.API_ERROR.message
    && error.hint !== ERROR_CATALOGUE.API_ERROR.hint
    ? "unknown"
    : undefined;
}

/**
 * Runs a read or write of `path` (one resource, not a collection root)
 * and turns its 400/403/404/422 into FEATURE_UNAVAILABLE only when the
 * instance's `availableFeatures` lacks the feature's key (ADR-0008, W6
 * design §0.2c). The configuration is read only after such a failure;
 * when it lists the key, or cannot be read, the original error stands.
 */
export async function rewordIfNotOffered<T>(
  feature: KeyedFeature,
  getPage: (path: string) => Promise<unknown>,
  path: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const status = error instanceof OpCliError ? refusalStatus(error) : undefined;
    if (status === undefined) {
      throw error;
    }
    const offered = await offeredFeatures(getPage);
    if (offered === undefined || offered.has(feature.key)) {
      throw error;
    }
    throw featureUnavailable(feature, path, status === "unknown" ? undefined : status);
  }
}

/**
 * Like requireFeature, for a collection below one resource the caller has
 * not read yet (`/api/v3/work_packages/5/reminders`). A 404 there means
 * either the feature or the resource is missing, so the parent is read to
 * tell them apart: it exists → FEATURE_UNAVAILABLE; its own failure (a
 * NOT_FOUND worded by the caller, or any other error) is thrown as is.
 * The parent is read only after a NOT_FOUND, never on success.
 */
export async function requireFeatureBelow<T>(
  feature: Feature,
  path: string,
  readParent: () => Promise<unknown>,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      await readParent();
      throw featureUnavailable(feature, path, 404);
    }
    throw error;
  }
}
