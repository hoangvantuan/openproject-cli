import { OpCliError } from "../core/errors.js";
import { DEFAULT_PAGE_SIZE, halElements, withPageSize } from "../core/paginate.js";
import {
  isIdForm,
  resolveName,
  type LookupSource,
  type NamedEntry,
} from "./resolve.js";

/**
 * Resolution of principals (users, groups, placeholder users) and roles.
 * Unlike types or statuses they are not stored metadata (ADR-0002 keeps
 * identities out of it): every name lookup walks the live collection once
 * per invocation, and a miss walks it once more.
 */

export type GetPage = (path: string) => Promise<unknown>;

export const PRINCIPALS_COLLECTION = "/api/v3/principals";
export const USERS_COLLECTION = "/api/v3/users";
export const GROUPS_COLLECTION = "/api/v3/groups";
export const ROLES_COLLECTION = "/api/v3/roles";
/** Placeholder users (an Enterprise feature, #111). */
export const PLACEHOLDER_USERS_COLLECTION = "/api/v3/placeholder_users";

/** What a principal is, from its HAL `_type`. */
export type PrincipalKind = "user" | "group" | "placeholder";

/** One resolved principal, enough to word a preview or a `--confirm` list. */
export interface PrincipalHit {
  readonly id: number;
  readonly name: string;
  /** Users only, and only when the caller may see it. */
  readonly login?: string;
  readonly kind: PrincipalKind;
}

/** One resolved role. */
export interface RoleHit {
  readonly id: number;
  readonly name: string;
}

/**
 * One live lookup over an uncached collection. Stored metadata has a
 * refresh to re-read the disk store; here refresh simply walks again.
 * `hint` says where the valid names are listed: a miss here is never
 * cured by `meta refresh`.
 */
export function liveSource<V>(
  label: string,
  walk: () => Promise<ReadonlyArray<NamedEntry<V>>>,
  hint: string,
): LookupSource<V> {
  let cache: Promise<ReadonlyArray<NamedEntry<V>>> | undefined;
  return {
    label,
    hint,
    load: () => {
      cache ??= walk();
      return cache;
    },
    refresh: async () => {
      cache = walk();
      await cache;
    },
  };
}

const PRINCIPAL_HINT = "pass the exact name (case counts) or the id; "
  + "op-cli user list and op-cli group list show them.";
const ROLE_HINT = "pass the exact name (case counts) or the id; op-cli role list shows them.";
const KIND_HINTS: Readonly<Record<PrincipalKind, string>> = {
  user: "pass the exact name or login (case counts), me, or the id; op-cli user list shows them.",
  group: "pass the exact name (case counts) or the id; op-cli group list shows them.",
  placeholder: "pass the exact name (case counts) or the id; op-cli placeholder-user list shows them.",
};

/** How messages name each kind: "placeholder user 5 was not found." */
const KIND_NOUNS: Readonly<Record<PrincipalKind, string>> = {
  user: "user",
  group: "group",
  placeholder: "placeholder user",
};

const KINDS: Readonly<Record<string, PrincipalKind>> = {
  User: "user",
  Group: "group",
  PlaceholderUser: "placeholder",
};

/** A principal element as a hit, or undefined when it lacks id or name. */
function principalHit(element: Record<string, unknown>): PrincipalHit | undefined {
  const kind = typeof element._type === "string" ? KINDS[element._type] : undefined;
  if (typeof element.id !== "number" || typeof element.name !== "string" || kind === undefined) {
    return undefined;
  }
  return {
    id: element.id,
    name: element.name,
    ...(typeof element.login === "string" ? { login: element.login } : {}),
    kind,
  };
}

/** Every principal of the instance, locked users included, in server order. */
async function walkPrincipalHits(getPage: GetPage): Promise<ReadonlyArray<PrincipalHit>> {
  const hits: Array<PrincipalHit> = [];
  for await (const element of halElements<Record<string, unknown>>(
    getPage,
    withPageSize(PRINCIPALS_COLLECTION, DEFAULT_PAGE_SIZE),
  )) {
    const hit = principalHit(element);
    if (hit !== undefined) {
      hits.push(hit);
    }
  }
  return hits;
}

/** Every principal as a name entry (any kind), walked page by page. */
export async function walkPrincipals(
  getPage: GetPage,
): Promise<ReadonlyArray<NamedEntry<number>>> {
  const entries: Array<NamedEntry<number>> = [];
  for await (const element of halElements<Record<string, unknown>>(
    getPage,
    withPageSize(PRINCIPALS_COLLECTION, DEFAULT_PAGE_SIZE),
  )) {
    if (typeof element.id === "number" && typeof element.name === "string") {
      entries.push({ name: element.name, owner: "principal", value: element.id });
    }
  }
  return entries;
}

/** Every role of the instance; the API names them `name` (RoleModel). */
export async function walkRoles(
  getPage: GetPage,
): Promise<ReadonlyArray<NamedEntry<number>>> {
  const entries: Array<NamedEntry<number>> = [];
  for await (const element of halElements<Record<string, unknown>>(
    getPage,
    withPageSize(ROLES_COLLECTION, DEFAULT_PAGE_SIZE),
  )) {
    if (typeof element.id === "number" && typeof element.name === "string") {
      entries.push({ name: element.name, owner: "role", value: element.id });
    }
  }
  return entries;
}

/**
 * One membership principal (user or group), by name, id, or me. Ids pass
 * through untouched; only a name costs the principals walk.
 */
export async function resolvePrincipalId(getPage: GetPage, raw: string): Promise<number> {
  if (raw === "me") {
    // The same read as authenticate(): the caller's own user record.
    return ((await getPage(`${USERS_COLLECTION}/me`)) as { id: number }).id;
  }
  if (isIdForm(raw)) {
    return Number(raw);
  }
  return resolveName(raw, liveSource("principal", () => walkPrincipals(getPage), PRINCIPAL_HINT));
}

/** Roles, each by name or id; one walk serves them all. */
export async function resolveRoleIds(
  getPage: GetPage,
  raws: ReadonlyArray<string>,
): Promise<Array<number>> {
  const source = liveSource("role", () => walkRoles(getPage), ROLE_HINT);
  const ids: Array<number> = [];
  for (const raw of raws) {
    ids.push(isIdForm(raw) ? Number(raw) : await resolveName(raw, source));
  }
  return ids;
}

/**
 * One role, by name or id, with its name: an id is read
 * (`/api/v3/roles/{id}`), a name costs the roles walk.
 */
export async function resolveRoleRef(getPage: GetPage, raw: string): Promise<RoleHit> {
  if (isIdForm(raw)) {
    const role = await readOne(getPage, `${ROLES_COLLECTION}/${raw}`, "role", raw);
    if (typeof role.id !== "number" || typeof role.name !== "string") {
      throw new OpCliError("API_ERROR", `role ${raw} came back without an id or name.`);
    }
    return { id: role.id, name: role.name };
  }
  let latest: ReadonlyArray<NamedEntry<number>> = [];
  const id = await resolveName(raw, liveSource("role", async () => {
    latest = await walkRoles(getPage);
    return latest;
  }, ROLE_HINT));
  return { id, name: latest.find((entry) => entry.value === id)?.name ?? raw };
}

/**
 * One user: `me`, a numeric id, an exact login, or an exact name. `me`
 * and ids read the user (`/api/v3/users/{id}`); a login or name walks the
 * principals once (locked users included). Two users with the same name
 * are an ambiguity listing `id (login)`.
 */
export async function resolveUserRef(getPage: GetPage, raw: string): Promise<PrincipalHit> {
  return (await resolveUserRefs(getPage, [raw]))[0] as PrincipalHit;
}

/**
 * Several users, in order, as resolveUserRef resolves one; however many
 * are names or logins, the principals are walked once (once more on a
 * miss), not once per name.
 */
export async function resolveUserRefs(
  getPage: GetPage,
  raws: ReadonlyArray<string>,
): Promise<Array<PrincipalHit>> {
  const byName = kindResolver(getPage, "user");
  const hits: Array<PrincipalHit> = [];
  for (const raw of raws) {
    hits.push(raw === "me" || isIdForm(raw)
      ? await readPrincipal(getPage, `${USERS_COLLECTION}/${raw}`, "user", raw)
      : await byName(raw));
  }
  return hits;
}

/**
 * One group: a numeric id (read from `/api/v3/groups/{id}`) or an exact
 * name (one principals walk).
 */
export async function resolveGroupRef(getPage: GetPage, raw: string): Promise<PrincipalHit> {
  if (isIdForm(raw)) {
    return readPrincipal(getPage, `${GROUPS_COLLECTION}/${raw}`, "group", raw);
  }
  return kindResolver(getPage, "group")(raw);
}

/**
 * One placeholder user (an Enterprise feature): a numeric id (read from
 * `/api/v3/placeholder_users/{id}`) or an exact name (one principals
 * walk, placeholder users only). Two with one name are an ambiguity
 * listing ids. A missing feature is the caller's to word: wrap the call
 * in requireFeature / rewordIfNotOffered (`placeholder_users`).
 */
export async function resolvePlaceholderRef(getPage: GetPage, raw: string): Promise<PrincipalHit> {
  if (isIdForm(raw)) {
    return readPrincipal(getPage, `${PLACEHOLDER_USERS_COLLECTION}/${raw}`, "placeholder", raw);
  }
  return kindResolver(getPage, "placeholder")(raw);
}

/**
 * Name (and, for users, login) resolution over the principals of one
 * kind. The resolver it returns shares one walk across every name.
 */
function kindResolver(
  getPage: GetPage,
  kind: PrincipalKind,
): (raw: string) => Promise<PrincipalHit> {
  let latest: ReadonlyArray<PrincipalHit> = [];
  const source = liveSource<number>(KIND_NOUNS[kind], async () => {
    latest = (await walkPrincipalHits(getPage)).filter((hit) => hit.kind === kind);
    return latest.flatMap((hit) => {
      // The owner words an ambiguity: "7 (alice), 9 (alice2)" for users,
      // "4 (group)" for groups, "31 (placeholder user)" for placeholders.
      const owner = hit.login ?? KIND_NOUNS[hit.kind];
      const byName = { name: hit.name, owner, value: hit.id };
      return hit.login === undefined || hit.login === hit.name
        ? [byName]
        : [byName, { name: hit.login, owner, value: hit.id }];
    });
  }, KIND_HINTS[kind]);
  return async (raw) => {
    const id = await resolveName(raw, source);
    const hit = latest.find((candidate) => candidate.id === id);
    if (hit === undefined) {
      throw new OpCliError("INTERNAL_ERROR");
    }
    return hit;
  };
}

async function readOne(
  getPage: GetPage,
  path: string,
  noun: string,
  raw: string,
): Promise<Record<string, unknown>> {
  try {
    return (await getPage(path)) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      throw new OpCliError(
        "NOT_FOUND",
        `${noun} ${raw} was not found.`,
        `check the id, or pass the ${noun}'s exact name instead.`,
      );
    }
    throw error;
  }
}

async function readPrincipal(
  getPage: GetPage,
  path: string,
  kind: PrincipalKind,
  raw: string,
): Promise<PrincipalHit> {
  const noun = KIND_NOUNS[kind];
  const hit = principalHit(await readOne(getPage, path, noun, raw));
  if (hit === undefined) {
    throw new OpCliError("API_ERROR", `${noun} ${raw} came back without an id or name.`);
  }
  return hit;
}
