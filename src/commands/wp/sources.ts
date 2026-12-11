/**
 * Where work package names resolve from: instance and project metadata
 * sources, user and backlog lookups, and the per-run ResolutionMemo.
 */

import { OpCliError } from "../../core/errors.js";
import { resolveMentions } from "../../core/mentions.js";
import { apiGet, authenticate } from "../../core/http.js";
import {
  isIdForm,
  resolveName,
  type LookupSource,
  type NamedEntry,
} from "../../context/resolve.js";
import { type ActiveProfile } from "../../context/profile.js";
import {
  loadProjectVocabulary,
  loadProjectVocabularyById,
  loadStoredMetadata,
  refreshProjectVocabulary,
  refreshStoredMetadata,
  requireVocabulary,
  type ProjectVocabulary,
  type StoredVersionFields,
  type StoredMetadata,
} from "../../context/metadata.js";
import type { WpRuntime } from "../runtime.js";

export interface WorkPackagePage {
  readonly total?: unknown;
  readonly _embedded?: { readonly elements?: readonly unknown[] };
}

/** Metadata that lives instance-wide: statuses, types, priorities. */
export function instanceSource<V>(
  runtime: WpRuntime,
  profile: ActiveProfile,
  label: string,
  select: (metadata: StoredMetadata) => ReadonlyArray<NamedEntry<V>>,
  memo?: ResolutionMemo,
): LookupSource<V> {
  return {
    label,
    load: async () =>
      select(await (memo === undefined
        ? loadStoredMetadata(runtime.env, profile)
        : memo.metadata())),
    refresh: async () => {
      // Drop the shared snapshots before and while the store is rebuilt:
      // a concurrent item must never read the stale one.
      memo?.invalidate();
      await refreshStoredMetadata(runtime.env, profile);
    },
  };
}

/** Metadata scoped to the profile's project: members, versions, categories. */
export function projectSource<V>(
  runtime: WpRuntime,
  profile: ActiveProfile,
  flag: string,
  label: string,
  select: (vocabulary: ProjectVocabulary) => ReadonlyArray<NamedEntry<V>>,
  memo?: ResolutionMemo,
): LookupSource<V> {
  return {
    label,
    load: async () => {
      if (profile.project === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--${flag} needs a project to look names up in.`,
          "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
        );
      }
      return select(await (memo === undefined
        ? loadProjectVocabulary(runtime.env, profile)
        : memo.vocabulary()));
    },
    refresh: async () => {
      memo?.invalidate();
      await refreshStoredMetadata(runtime.env, profile);
    },
  };
}

/** The two backlog placements a work package link can name (#46). */
const BACKLOG_SOURCES = {
  sprint: { source: "sprints", owner: "Sprint", plural: "sprints" },
  bucket: { source: "buckets", owner: "Bucket", plural: "backlog buckets" },
} as const;

/**
 * The sprints or backlog buckets of the profile's project, on the same
 * footing as the other project sources. A store from before #46 lacks
 * them and an empty list may simply be stale, so an empty read re-reads
 * this project once; a project that still has none fails naming the
 * project instead of matching against nothing. Only this project is
 * refreshed: the failure path would otherwise re-fetch every cached
 * project on each call.
 */
export function backlogSource(
  runtime: WpRuntime,
  profile: ActiveProfile,
  flag: keyof typeof BACKLOG_SOURCES,
  memo?: ResolutionMemo,
): LookupSource<number> {
  const { source, owner, plural } = BACKLOG_SOURCES[flag];
  const project = projectSource<number>(
    runtime,
    profile,
    flag,
    flag,
    (vocabulary) => {
      const entries: ReadonlyArray<{ readonly id: number; readonly name: string }> =
        requireVocabulary(vocabulary, source);
      return entries.map((entry) => ({ name: entry.name, owner, value: entry.id }));
    },
    memo,
  );
  const refresh = async (): Promise<void> => {
    memo?.invalidate();
    await refreshProjectVocabulary(runtime.env, profile, Number(profile.project));
  };
  return {
    label: project.label,
    load: async () => {
      let entries = await project.load();
      if (entries.length === 0) {
        await refresh();
        entries = await project.load();
      }
      if (entries.length === 0) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--${flag}: project ${String(profile.project)} has no ${plural}.`,
          `run op-cli project ${source} ${String(profile.project)} to check, `
            + `or leave --${flag} out.`,
        );
      }
      return entries;
    },
    refresh,
  };
}

export async function resolveValues<V>(
  raws: ReadonlyArray<string>,
  source: LookupSource<V>,
): Promise<Array<string>> {
  const ids: Array<string> = [];
  for (const raw of raws) {
    const value = isIdForm(raw) ? Number(raw) : await resolveName(raw, source);
    const key = String(value);
    if (!ids.includes(key)) {
      ids.push(key);
    }
  }
  return ids;
}

export async function resolveUserValues(
  runtime: WpRuntime,
  profile: ActiveProfile,
  flag: string,
  raws: ReadonlyArray<string>,
): Promise<Array<string>> {
  const source = projectSource<number>(runtime, profile, flag, flag, (vocabulary) =>
    vocabulary.members.map((member) => ({
      name: member.name,
      owner: member.type,
      value: member.user_id,
    })),
  );
  let authenticatedId: number | undefined;
  const ids: Array<string> = [];
  const push = (id: number | string): void => {
    const key = String(id);
    if (!ids.includes(key)) {
      ids.push(key);
    }
  };
  for (const raw of raws) {
    if (raw.toLowerCase() === "me") {
      authenticatedId ??= (await authenticate(profile.instanceUrl, profile.apiKey)).id;
      push(authenticatedId);
    } else if (isIdForm(raw)) {
      push(raw);
    } else {
      push(await resolveName(raw, source));
    }
  }
  return ids;
}

export function membersSource(
  runtime: WpRuntime,
  profile: ActiveProfile,
  flag: string,
  memo?: ResolutionMemo,
): LookupSource<number> {
  return projectSource<number>(runtime, profile, flag, flag, (vocabulary) =>
    vocabulary.members.map((member) => ({
      name: member.name,
      owner: member.type,
      value: member.user_id,
    })),
    memo,
  );
}

/**
 * Resolve inline `@{<name|id|me>}` mentions in a work package comment or
 * description. Project discovery (`inferProject`) runs only if a mention
 * actually needs project members and neither `--project` nor a default
 * project is active.
 */
export async function resolveWpMentions(
  runtime: WpRuntime,
  profile: ActiveProfile,
  text: string,
  options: {
    readonly memo?: ResolutionMemo | undefined;
    readonly inferProject?: (() => Promise<number | undefined>) | undefined;
  } = {},
): Promise<string> {
  let scoped: ActiveProfile | undefined;
  const scopedProfile = async (): Promise<ActiveProfile> => {
    if (scoped !== undefined) {
      return scoped;
    }
    if (profile.project !== undefined) {
      scoped = profile;
      return scoped;
    }
    const inferred = await options.inferProject?.();
    if (inferred === undefined) {
      throw new OpCliError(
        "USAGE_ERROR",
        "mention needs a project to look names up in.",
        "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
      );
    }
    scoped = { ...profile, project: inferred };
    return scoped;
  };

  return resolveMentions(text, {
    resolveMe: () => (options.memo === undefined
      ? authenticate(profile.instanceUrl, profile.apiKey)
      : options.memo.meUser()),
    loadMembers: async () => {
      const target = await scopedProfile();
      const vocabulary = options.memo !== undefined && target.project === profile.project
        ? await options.memo.vocabulary()
        : await loadProjectVocabulary(runtime.env, target);
      return vocabulary.members;
    },
    refreshMembers: async () => {
      const target = await scopedProfile();
      options.memo?.invalidate();
      const vocabulary = await refreshProjectVocabulary(
        runtime.env,
        target,
        Number(target.project),
      );
      return vocabulary.members;
    },
  });
}

export async function projectIdOfWorkPackage(
  profile: ActiveProfile,
  reference: string,
): Promise<number | undefined> {
  const wp = await apiGet(
    profile.instanceUrl,
    profile.apiKey,
    `/api/v3/work_packages/${reference}`,
  );
  const links = (wp as { _links?: Record<string, LinkValue> })._links;
  return typeIdOf(links?.project);
}

export async function projectIdOfActivity(
  profile: ActiveProfile,
  rawActivity: unknown,
): Promise<number | undefined> {
  const activity = rawActivity as {
    readonly _embedded?: {
      readonly workPackage?: { readonly _links?: Record<string, LinkValue> };
    };
    readonly _links?: Record<string, LinkValue>;
  };
  const embeddedProject = typeIdOf(activity._embedded?.workPackage?._links?.project);
  if (embeddedProject !== undefined) {
    return embeddedProject;
  }
  const wpId = typeIdOf(activity._links?.workPackage);
  if (wpId === undefined) {
    return undefined;
  }
  return projectIdOfWorkPackage(profile, String(wpId));
}

/**
 * One bulk run resolves against one profile: vocabulary snapshots and
 * the authenticated user are computed at most once and reused by every
 * item instead of refetched per item. Any metadata refresh drops every
 * memo, so the ADR-0002 retry still sees fresh ids.
 */
export interface ResolutionMemo {
  readonly metadata: () => Promise<StoredMetadata>;
  readonly vocabulary: () => Promise<ProjectVocabulary>;
  readonly me: () => Promise<number>;
  readonly meUser: () => Promise<{ readonly id: number; readonly name: string }>;
  readonly invalidate: () => void;
}

/**
 * One value under `_links`: a single href, or one per value when the
 * attribute holds several. A null href clears the attribute, which is the
 * only way to empty something whose value is a resource.
 */
export type LinkValue =
  | { readonly href: string | null }
  | ReadonlyArray<{ readonly href: string }>;

export async function searchParentByName(
  profile: ActiveProfile,
  raw: string,
): Promise<number> {
  const query = encodeURIComponent(
    JSON.stringify([{ subject: { operator: "=", values: [raw] } }]),
  );
  const collection = (await apiGet(
    profile.instanceUrl,
    profile.apiKey,
    `/api/v3/work_packages?filters=${query}&pageSize=100`,
  )) as WorkPackagePage;
  const hits: Array<{ readonly id: number; readonly subject: string }> = [];
  for (const element of collection._embedded?.elements ?? []) {
    const record = element as { readonly id?: unknown; readonly subject?: unknown };
    if (typeof record.id === "number" && typeof record.subject === "string") {
      hits.push({ id: record.id, subject: record.subject });
    }
  }
  if (hits.length === 0) {
    throw new OpCliError(
      "USAGE_ERROR",
      `no work package has the subject "${raw}".`,
      "--parent accepts a work package id or an exact subject.",
    );
  }
  const distinct = [...new Map(hits.map((hit) => [hit.id, hit])).values()];
  if (distinct.length > 1) {
    const listed = distinct.map((hit) => `${hit.id} (${hit.subject})`).join(", ");
    throw new OpCliError(
      "USAGE_ERROR",
      `parent "${raw}" is ambiguous. Candidates: ${listed}.`,
      "repeat the value as the explicit id of one candidate.",
    );
  }
  const only = distinct[0];
  if (only === undefined) {
    throw new OpCliError("INTERNAL_ERROR");
  }
  return only.id;
}

/** The id at the end of a link's href, such as a type or project link. */
export function typeIdOf(link: LinkValue | undefined): number | undefined {
  if (link === undefined || Array.isArray(link)) {
    return undefined;
  }
  const href = (link as { readonly href: string | null }).href;
  const match = href === null ? null : /(\d+)$/.exec(href);
  return match === null ? undefined : Number(match[1]);
}

/**
 * The version fields of every type of one project, as the cached schema
 * shape has them. A vocabulary stored before these fields were captured, or
 * one that predates the type being asked about, is refreshed once for that
 * project alone, so the decision always comes from the schema (ADR-0002).
 * The project is the work package's own when given, else the profile's.
 */
export async function versionFieldsByType(
  runtime: WpRuntime,
  profile: ActiveProfile,
  typeId: number | undefined,
  memo: ResolutionMemo | undefined,
  projectId: number | undefined,
): Promise<Readonly<Record<string, StoredVersionFields>>> {
  const own = projectId !== undefined && projectId !== profile.project;
  const load = (): Promise<ProjectVocabulary> =>
    own
      ? loadProjectVocabularyById(runtime.env, profile, projectId)
      : memo === undefined
        ? loadProjectVocabulary(runtime.env, profile)
        : memo.vocabulary();
  let vocabulary = await load();
  const known = (candidate: ProjectVocabulary): boolean =>
    candidate.version_fields !== undefined
    && (typeId === undefined || candidate.version_fields[String(typeId)] !== undefined);
  if (!known(vocabulary)) {
    await refreshProjectVocabulary(runtime.env, profile, vocabulary.project_id);
    memo?.invalidate();
    vocabulary = await load();
  }
  return vocabulary.version_fields ?? {};
}

export function categorySource(
  runtime: WpRuntime,
  profile: ActiveProfile,
  memo?: ResolutionMemo,
): LookupSource<number> {
  return projectSource<number>(runtime, profile, "category", "category", (vocabulary) =>
    requireVocabulary(vocabulary, "categories").map((entry) => ({
      name: entry.name,
      owner: "Category",
      value: entry.id,
    })), memo);
}

export function versionSource(
  runtime: WpRuntime,
  profile: ActiveProfile,
  flag: string,
  memo?: ResolutionMemo,
): LookupSource<number> {
  return projectSource<number>(runtime, profile, flag, "version", (vocabulary) =>
    requireVocabulary(vocabulary, "versions").map((entry) => ({
      name: entry.name,
      owner: "Version",
      value: entry.id,
    })), memo);
}
