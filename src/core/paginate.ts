import { OpCliError } from "./errors.js";

export const DEFAULT_PAGE_SIZE = 100;

/** Same contract as the flag of `wp list`: a whole number of 1 or more. */
export function parsePageSize(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_PAGE_SIZE;
  }
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--limit "${raw}" is not a positive integer.`,
      "pass a whole number of 1 or more.",
    );
  }
  return Number(raw);
}

/** Append pageSize to an endpoint path that may or may not carry a query. */
export function withPageSize(path: string, size: number): string {
  return `${path}${path.includes("?") ? "&" : "?"}pageSize=${String(size)}`;
}

/**
 * The page size an --all walk requests: the largest page the instance
 * allows, taken from the maximumAPIV3PageSize the API root advertises,
 * with the collection default as the fallback. One root document read
 * replaces a walk of dozens of --limit-sized pages.
 */
export async function allPageSize(
  getPage: (path: string) => Promise<unknown>,
): Promise<number> {
  const root = (await getPage("/api/v3/")) as {
    readonly maximumAPIV3PageSize?: unknown;
  } | null;
  const advertised = root?.maximumAPIV3PageSize;
  return typeof advertised === "number" && advertised >= 1
    ? advertised
    : DEFAULT_PAGE_SIZE;
}

export interface HalLink {
  readonly href?: string;
}

export interface HalCollection {
  readonly _embedded?: {
    readonly elements?: readonly unknown[];
  };
  readonly _links?: {
    readonly nextByOffset?: HalLink;
  };
}

/**
 * Reduce a nextByOffset href (path or absolute URL) to the path the API
 * client should request next, or undefined when the collection ended.
 */
export function halNextPath(href: string | undefined): string | undefined {
  if (href === undefined || href === "") {
    return undefined;
  }
  const url = new URL(href, "https://op-cli.invalid");
  return `${url.pathname}${url.search}`;
}

/**
 * The path of the page after this one, or undefined when the collection
 * ended. With `root`, only the link's offset and pageSize are kept and
 * re-applied to `root`: some collections (`available_projects` of time
 * entries and versions, `available_watchers`; seen live on core 18.0.2)
 * advertise a nextByOffset on the generic collection they draw from,
 * which lists far more than the endpoint walked.
 */
function nextPath(collection: HalCollection, root: string | undefined): string | undefined {
  const next = halNextPath(collection._links?.nextByOffset?.href);
  if (next === undefined || root === undefined) {
    return next;
  }
  const query = new URL(next, "https://op-cli.invalid").searchParams;
  const paging = new URLSearchParams();
  for (const key of ["offset", "pageSize"]) {
    const value = query.get(key);
    if (value !== null) {
      paging.set(key, value);
    }
  }
  // The root may carry its own query (`?of=12`, `?filters=…`).
  return `${root}${root.includes("?") ? "&" : "?"}${paging.toString()}`;
}

/**
 * Walk a HAL collection page by page, yielding every element in server
 * order. The only pagination contract is `_links.nextByOffset`; pass the
 * collection's `root` path (no query) when its link names another
 * collection.
 */
export async function* halElements<T>(
  getPage: (path: string) => Promise<unknown>,
  startPath: string,
  root?: string,
): AsyncGenerator<T> {
  let path: string | undefined = startPath;
  while (path !== undefined) {
    const collection = (await getPage(path)) as HalCollection;
    for (const element of collection._embedded?.elements ?? []) {
      yield element as T;
    }
    path = nextPath(collection, root);
  }
}

/** The elements of one unpaged HAL collection response; none when it has none. */
export function embeddedElements<T = unknown>(body: unknown): ReadonlyArray<T> {
  const elements = (body as HalCollection | null)?._embedded?.elements;
  return Array.isArray(elements) ? elements as ReadonlyArray<T> : [];
}

/**
 * The `total` of one collection, read with a one-element page; undefined
 * when the instance will not say (a refusal, or no total).
 */
export async function collectionTotal(
  getPage: (path: string) => Promise<unknown>,
  path: string,
): Promise<number | undefined> {
  try {
    const page = (await getPage(withPageSize(path, 1))) as { total?: unknown };
    return typeof page.total === "number" ? page.total : undefined;
  } catch (error) {
    if (error instanceof OpCliError) {
      return undefined;
    }
    throw error;
  }
}
