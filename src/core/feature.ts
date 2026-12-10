import { OpCliError } from "./errors.js";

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
}

export const BACKLOGS: Feature = { name: "Backlogs", edition: "community", module: true };

/**
 * True when the path names a collection, not one resource: its last
 * segment is not an id. `/api/v3/meetings` and
 * `/api/v3/projects/5/meetings` are roots; `/api/v3/meetings/5` is not.
 */
export function isCollectionRoot(path: string): boolean {
  const last = withoutQuery(path).replace(/\/+$/, "").split("/").pop() ?? "";
  return last !== "" && !/^\d+$/.test(last);
}

/** The path without its query string. */
function withoutQuery(path: string): string {
  return path.split("?")[0] ?? path;
}

function hintFor(feature: Feature): string {
  if (feature.edition === "enterprise") {
    return `${feature.name} is Enterprise only; it needs an active OpenProject Enterprise token.`;
  }
  return feature.module === true
    ? `enable the ${feature.name} module in the project settings, or upgrade OpenProject.`
    : `upgrade OpenProject to a release that offers ${feature.name}.`;
}

/** The FEATURE_UNAVAILABLE error for a 404 on this feature's collection root. */
export function featureUnavailable(feature: Feature, path: string): OpCliError {
  const bare = withoutQuery(path);
  return new OpCliError(
    "FEATURE_UNAVAILABLE",
    `The instance does not offer ${feature.name}: ${bare} answered 404.`,
    hintFor(feature),
    { status: 404, feature: feature.name, edition: feature.edition, path: bare },
  );
}

/**
 * Runs a read of `path`, a collection root that belongs to `feature`, and
 * turns its NOT_FOUND into FEATURE_UNAVAILABLE. Wrap only the collection
 * read: a 404 from resolving a project or one resource must stay
 * NOT_FOUND, and a path that is not a collection root never maps.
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
      throw featureUnavailable(feature, path);
    }
    throw error;
  }
}
