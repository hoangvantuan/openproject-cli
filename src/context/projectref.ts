import { apiGet } from "../core/http.js";
import { OpCliError } from "../core/errors.js";
import { requireFeature, type Feature } from "../core/feature.js";
import type { WpFilter } from "../core/filters.js";
import { toFormattable } from "../core/hal.js";
import {
  DEFAULT_PAGE_SIZE,
  halElements,
  halNextPath,
  withPageSize,
} from "../core/paginate.js";
import { isIdForm, rankByCloseness } from "./resolve.js";

type GetPage = (path: string) => Promise<unknown>;

/**
 * The collection paths a project resource links to (#57). Instances that
 * renamed projects to workspaces serve them under /api/v3/workspaces/, so
 * the linked path is followed instead of a hardcoded one. A key is absent
 * when the resource did not carry that link; callers then build the path.
 */
export interface ProjectLinks {
  readonly versions?: string;
  readonly categories?: string;
  readonly types?: string;
  readonly work_packages?: string;
  readonly create_work_package?: string;
  readonly memberships?: string;
}

/** Link name on the project resource to the key kept for it. */
const PROJECT_LINK_KEYS: ReadonlyArray<readonly [string, keyof ProjectLinks]> = [
  ["versions", "versions"],
  ["categories", "categories"],
  ["types", "types"],
  ["workPackages", "work_packages"],
  ["createWorkPackage", "create_work_package"],
  ["memberships", "memberships"],
];

const API_ROOT = "/api/v3/";

/**
 * The path of a link relative to the instance URL. A link on an instance
 * hosted under a subpath (https://host/openproject) carries that subpath,
 * which the client prepends again from the instance URL, so everything
 * before the API root is dropped.
 */
export function instancePathOf(href: string): string | undefined {
  const path = halNextPath(href);
  const root = path?.indexOf(API_ROOT) ?? -1;
  return path === undefined || root <= 0 ? path : path.slice(root);
}

/** The collection paths a project resource links to; undefined when it links none. */
export function projectLinksOf(project: unknown): ProjectLinks | undefined {
  const rawLinks = ((project as { readonly _links?: unknown })._links ?? {}) as
    Record<string, { readonly href?: unknown } | undefined>;
  const found: { -readonly [K in keyof ProjectLinks]?: string } = {};
  for (const [name, key] of PROJECT_LINK_KEYS) {
    const href = rawLinks[name]?.href;
    const path = typeof href === "string" ? instancePathOf(href) : undefined;
    if (path !== undefined) {
      found[key] = path;
    }
  }
  return Object.keys(found).length === 0 ? undefined : found;
}

/**
 * One project a reference can resolve to. Every resolution goes through
 * this shape so ambiguity and suggestions speak in ids and names only.
 */
export interface ProjectHit {
  readonly id: number;
  readonly identifier: string;
  readonly name: string;
  /** The collection paths the resource linked, when it linked any. */
  readonly links?: ProjectLinks;
}

function linksField(element: unknown): { links?: ProjectLinks } {
  const links = projectLinksOf(element);
  return links === undefined ? {} : { links };
}

/**
 * The kinds of workspace the projects collection also returns that are
 * not projects (ADR-0005 amendment): `_type` "Portfolio" or "Program".
 * An element without `_type` counts as a project.
 */
export const NON_PROJECT_TYPES: ReadonlyArray<string> = ["Portfolio", "Program"];

/** "portfolio" or "program" for an element that is not a project; else undefined. */
export function nonProjectKind(element: unknown): string | undefined {
  const type = (element as { readonly _type?: unknown } | null | undefined)?._type;
  return typeof type === "string" && NON_PROJECT_TYPES.includes(type)
    ? type.toLowerCase()
    : undefined;
}

/**
 * The kind of any element of the projects collection, as list columns
 * show it: "portfolio", "program", or "project" (also for no `_type`).
 */
export function workspaceKind(element: unknown): string {
  return nonProjectKind(element) ?? "project";
}

/** "Demo (21)": how messages name a resolved project, after "project ". */
export function projectLabel(hit: Pick<ProjectHit, "id" | "name">): string {
  return `${hit.name} (${String(hit.id)})`;
}

/**
 * A project-shaped element, or undefined when a field is missing. It does
 * not check the kind: callers refuse portfolios and programs first.
 */
export function hitOf(element: unknown): ProjectHit | undefined {
  const candidate = element as {
    readonly id?: unknown;
    readonly identifier?: unknown;
    readonly name?: unknown;
  };
  return typeof candidate.id === "number"
    && typeof candidate.identifier === "string"
    && typeof candidate.name === "string"
    ? {
      id: candidate.id,
      identifier: candidate.identifier,
      name: candidate.name,
      ...linksField(element),
    }
    : undefined;
}

export const PROJECTS_COLLECTION = "/api/v3/projects";
/** Where instances that renamed projects to workspaces serve them (#57). */
export const WORKSPACES_COLLECTION = "/api/v3/workspaces";

/**
 * Try `first`; when it answers NOT_FOUND the route may have moved, so
 * `moved` is tried once (#57). Any other failure stands. When both routes
 * are missing the first answer is the one reported.
 */
export async function withMovedRetry<T>(
  first: () => Promise<T>,
  moved: () => Promise<T>,
): Promise<T> {
  try {
    return await first();
  } catch (error) {
    if (!(error instanceof OpCliError && error.code === "NOT_FOUND")) {
      throw error;
    }
    try {
      return await moved();
    } catch (retry) {
      throw retry instanceof OpCliError && retry.code === "NOT_FOUND" ? error : retry;
    }
  }
}

/**
 * Every visible project, page by page in server order. Resolution walks
 * instead of filtering server-side because the exact-match filter set
 * differs between instance versions; the collection endpoint does not.
 */
export async function walkProjects(getPage: GetPage): Promise<Array<ProjectHit>> {
  return (await walkWorkspaces(getPage)).hits;
}

/** A portfolio or program the projects collection returned. */
interface OtherWorkspace {
  readonly kind: string;
  readonly id: unknown;
  readonly identifier: unknown;
  readonly name: unknown;
}

/** One walk of the projects collection: the projects, and what is not one. */
async function walkWorkspaces(getPage: GetPage): Promise<{
  hits: Array<ProjectHit>;
  others: Array<OtherWorkspace>;
}> {
  const hits: Array<ProjectHit> = [];
  const others: Array<OtherWorkspace> = [];
  for await (const element of halElements<unknown>(
    getPage,
    withPageSize(PROJECTS_COLLECTION, DEFAULT_PAGE_SIZE),
  )) {
    const kind = nonProjectKind(element);
    if (kind !== undefined) {
      const { id, identifier, name } = element as Record<string, unknown>;
      others.push({ kind, id, identifier, name });
      continue;
    }
    const hit = hitOf(element);
    if (hit !== undefined) {
      hits.push(hit);
    }
  }
  return { hits, others };
}

/**
 * The refusal of a reference that names a portfolio or program; `id` is
 * that workspace's id when known, so the hint is one runnable command.
 */
function notAProjectError(raw: string, kind: string, id: unknown): OpCliError {
  const reference = typeof id === "number" ? String(id) : raw;
  return new OpCliError(
    "USAGE_ERROR",
    `"${raw}" is a ${kind}, not a project.`,
    `use op-cli ${kind} get ${reference} for it, or name a project (op-cli project list shows them).`,
  );
}

function missingProjectError(raw: string, known: ReadonlyArray<string>): OpCliError {
  return new OpCliError(
    "NOT_FOUND",
    `project "${raw}" not found.`,
    known.length > 0
      ? `known projects, closest first: ${rankByCloseness(raw, known).slice(0, 6).join(", ")}.`
      : "check the spelling or list projects with op-cli project list.",
  );
}

/**
 * Resolve one reference that may be an id, an identifier, or a name.
 * All-digits means an id and is fetched directly. Anything else matches
 * identifier and name exactly across every visible project; one distinct
 * match wins, several distinct projects fail loudly instead of guessing.
 */
export async function resolveProjectRef(
  getPage: GetPage,
  raw: string,
): Promise<ProjectHit> {
  if (isIdForm(raw)) {
    try {
      const element = await getPage(`${PROJECTS_COLLECTION}/${raw}`);
      const kind = nonProjectKind(element);
      if (kind !== undefined) {
        throw notAProjectError(raw, kind, (element as { readonly id?: unknown }).id);
      }
      const hit = hitOf(element);
      if (hit !== undefined) {
        return hit;
      }
      throw new OpCliError(
        "NOT_FOUND",
        `project "${raw}" not found.`,
        "check the id; run op-cli project list to see what is visible.",
      );
    } catch (error) {
      if (error instanceof OpCliError && error.code === "USAGE_ERROR") {
        throw error;
      }
      if (error instanceof OpCliError && error.code === "NOT_FOUND") {
        throw new OpCliError(
          "NOT_FOUND",
          `project "${raw}" not found.`,
          "check the id; run op-cli project list to see what is visible.",
        );
      }
      throw error;
    }
  }
  const { hits: all, others } = await walkWorkspaces(getPage);
  const matches = all.filter((hit) => hit.identifier === raw || hit.name === raw);
  const distinct = [...new Map(matches.map((hit) => [hit.id, hit])).values()];
  if (distinct.length === 1) {
    return distinct[0] as ProjectHit;
  }
  const other = others.find((entry) => entry.identifier === raw || entry.name === raw);
  if (distinct.length === 0 && other !== undefined) {
    throw notAProjectError(raw, other.kind, other.id);
  }
  if (distinct.length > 1) {
    const listed = distinct.map((hit) => `${String(hit.id)} (${hit.name})`).join(", ");
    throw new OpCliError(
      "USAGE_ERROR",
      `project "${raw}" is ambiguous. Candidates: ${listed}.`,
      "repeat the value as the explicit id of one candidate.",
    );
  }
  throw missingProjectError(
    raw,
    all.flatMap((hit) => [hit.identifier, hit.name]),
  );
}

// ---------------------------------------------------------------------------
// Portfolios and programs (W6 #112): workspaces that are not projects,
// each with its own collection. One resolver serves both kinds.

/** A workspace kind with its own group: `op-cli portfolio`, `op-cli program`. */
export type WorkspaceKind = "portfolio" | "program";

export const PORTFOLIOS_COLLECTION = "/api/v3/portfolios";
export const PROGRAMS_COLLECTION = "/api/v3/programs";

/** Enterprise only (ADR-0008); no `availableFeatures` key names them. */
export const PORTFOLIOS: Feature = { name: "Portfolios", edition: "enterprise" };
export const PROGRAMS: Feature = { name: "Programs", edition: "enterprise" };

/** The collection and feature of each kind. */
export const WORKSPACE_KINDS: Readonly<Record<WorkspaceKind, {
  readonly collection: string;
  readonly feature: Feature;
}>> = {
  portfolio: { collection: PORTFOLIOS_COLLECTION, feature: PORTFOLIOS },
  program: { collection: PROGRAMS_COLLECTION, feature: PROGRAMS },
};

/**
 * One portfolio or program, by id, identifier, or exact name. An id reads
 * `/api/v3/{portfolios|programs}/{id}`; when that answers 404, the id is
 * read once more under `/api/v3/workspaces/{id}` to tell a workspace of
 * another kind (USAGE_ERROR naming the command that reads it) from a
 * missing one (NOT_FOUND). A name or identifier walks the kind's own
 * collection, whose 404 is FEATURE_UNAVAILABLE; one distinct match wins,
 * several are an ambiguity listing ids.
 */
export async function resolveWorkspaceRef(
  getPage: GetPage,
  raw: string,
  kind: WorkspaceKind,
): Promise<ProjectHit> {
  const { collection, feature } = WORKSPACE_KINDS[kind];
  if (isIdForm(raw)) {
    try {
      const hit = hitOf(await getPage(`${collection}/${raw}`));
      if (hit !== undefined) {
        return hit;
      }
    } catch (error) {
      if (!(error instanceof OpCliError && error.code === "NOT_FOUND")) {
        throw error;
      }
      await refuseOtherKind(getPage, raw, kind);
    }
    throw new OpCliError(
      "NOT_FOUND",
      `${kind} "${raw}" not found.`,
      `check the id; op-cli ${kind} list shows the visible ${kind}s.`,
    );
  }
  const all: Array<ProjectHit> = [];
  await requireFeature(feature, collection, async () => {
    for await (const element of halElements<unknown>(
      getPage,
      withPageSize(collection, DEFAULT_PAGE_SIZE),
    )) {
      const hit = hitOf(element);
      if (hit !== undefined) {
        all.push(hit);
      }
    }
  });
  const matches = all.filter((hit) => hit.identifier === raw || hit.name === raw);
  const distinct = [...new Map(matches.map((hit) => [hit.id, hit])).values()];
  if (distinct.length === 1) {
    return distinct[0] as ProjectHit;
  }
  if (distinct.length > 1) {
    const listed = distinct.map((hit) => `${String(hit.id)} (${hit.name})`).join(", ");
    throw new OpCliError(
      "USAGE_ERROR",
      `${kind} "${raw}" is ambiguous. Candidates: ${listed}.`,
      "repeat the value as the explicit id of one candidate.",
    );
  }
  const known = all.flatMap((hit) => [hit.identifier, hit.name]);
  throw new OpCliError(
    "NOT_FOUND",
    `${kind} "${raw}" not found.`,
    known.length > 0
      ? `known ${kind}s, closest first: ${rankByCloseness(raw, known).slice(0, 6).join(", ")}.`
      : `check the spelling or list them with op-cli ${kind} list.`,
  );
}

/**
 * After a 404 on `/api/v3/{kind}s/{id}`: when the id is a workspace of
 * another kind, a USAGE_ERROR naming the command that reads it. Returns
 * when nothing (or the same kind) answers, so the caller says NOT_FOUND.
 */
async function refuseOtherKind(getPage: GetPage, id: string, kind: WorkspaceKind): Promise<void> {
  let element: unknown;
  try {
    element = await getPage(`${WORKSPACES_COLLECTION}/${id}`);
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      return;
    }
    throw error;
  }
  const actual = workspaceKind(element);
  if (actual !== kind) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${id} is a ${actual}, not a ${kind}.`,
      `use op-cli ${actual} get ${id}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Values of project-shaped writes, shared by `project update` and the
// portfolio/program groups (#112), so their flags cannot drift.

/** The six project status codes (`/api/v3/project_statuses/{code}`), plus "none" to clear. */
export const PROJECT_STATUSES = [
  "on_track", "at_risk", "off_track", "not_started", "finished", "discontinued",
] as const;

/** --status of an update: a status code, or "none" to clear the status. */
export function projectStatusLink(raw: string): { href: string | null } {
  if (raw === "none") {
    return { href: null };
  }
  if (!(PROJECT_STATUSES as ReadonlyArray<string>).includes(raw)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--status "${raw}" is not a project status.`,
      `pass one of ${PROJECT_STATUSES.join(", ")}, or none to clear the status.`,
    );
  }
  return { href: `/api/v3/project_statuses/${raw}` };
}

/**
 * A true/false flag value (`--public true`); undefined when the flag was
 * not given (`raw` false), USAGE_ERROR naming `--<flag>` otherwise.
 */
export function optionalBooleanFlag(
  raw: boolean | undefined,
  value: string | undefined,
  flag: string,
): boolean | undefined {
  if (raw !== true) {
    return undefined;
  }
  const lowered = (value ?? "").trim().toLowerCase();
  if (lowered !== "true" && lowered !== "false") {
    throw new OpCliError(
      "USAGE_ERROR",
      `--${flag} accepts true or false, not "${value ?? ""}".`,
      "pass --flag true or --flag false explicitly.",
    );
  }
  return lowered === "true";
}

/** The values `project update`, `portfolio update` and `program update` take. */
export interface ProjectUpdateValues {
  readonly name?: string;
  readonly description?: string;
  readonly public?: string;
  readonly status?: string;
  readonly statusExplanation?: string;
}

/**
 * The PATCH body of a project, portfolio or program update, its values
 * checked; USAGE_ERROR naming `<command> update` before any traffic when
 * nothing would change.
 */
export function projectUpdatePayload(
  command: string,
  options: ProjectUpdateValues,
): Record<string, unknown> {
  const isPublic = optionalBooleanFlag(options.public !== undefined, options.public, "public");
  const status = options.status === undefined ? undefined : projectStatusLink(options.status);
  const payload: Record<string, unknown> = {};
  if (options.name !== undefined) {
    payload.name = options.name;
  }
  if (options.description !== undefined) {
    payload.description = toFormattable(options.description);
  }
  if (isPublic !== undefined) {
    payload.public = isPublic;
  }
  if (options.statusExplanation !== undefined) {
    payload.statusExplanation = toFormattable(options.statusExplanation);
  }
  if (status !== undefined) {
    payload._links = { status };
  }
  if (Object.keys(payload).length === 0) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${command} update needs at least one value to change.`,
      "pass --name, --description, --public true|false, --status, or --status-explanation.",
    );
  }
  return payload;
}

/**
 * The `project list` filters, in wire order; `portfolio list` and
 * `program list` share them (without --parent).
 */
export function projectListFilters(options: {
  readonly active?: unknown;
  readonly archived?: unknown;
  readonly favorite?: unknown;
  readonly search?: unknown;
  readonly parent?: ReadonlyArray<string>;
}): Array<WpFilter> {
  const filters: Array<WpFilter> = [];
  if (options.active === true || options.archived === true) {
    filters.push({ name: "active", operator: "=", values: [options.active === true ? "t" : "f"] });
  }
  if (options.favorite === true) {
    filters.push({ name: "favorited", operator: "=", values: ["t"] });
  }
  if ((options.parent ?? []).length > 0) {
    filters.push({ name: "parent_id", operator: "=", values: options.parent ?? [] });
  }
  if (typeof options.search === "string" && options.search !== "") {
    filters.push({ name: "name_and_identifier", operator: "~", values: [options.search] });
  }
  return filters;
}

/**
 * The fields of a flat project record (live get_project 2026-12-10;
 * spec ProjectModel), besides custom fields: --fields of `project update`
 * is checked against them before any request. A portfolio or program
 * record may carry more; #112 checks its own list.
 */
export const PROJECT_FIELDS: ReadonlyArray<string> = [
  "id", "identifier", "name", "active", "public", "description", "createdAt",
  "updatedAt", "statusExplanation", "favorited", "status", "parent",
  "ancestors", "storages",
];

/**
 * The project half of a resolved profile: a numeric id passes through
 * untouched, a name or identifier resolves against the instance (#34).
 * Callers hand this the parsed `--project` value or OP_CLI_PROJECT, so
 * the fast path costs no traffic and only a name pays for the walk.
 */
export async function resolveProjectOverride(
  instanceUrl: string,
  apiKey: string,
  override: number | string,
): Promise<number> {
  if (typeof override === "number") {
    return override;
  }
  const hit = await resolveProjectRef(
    (path) => apiGet(instanceUrl, apiKey, path),
    override,
  );
  return hit.id;
}
