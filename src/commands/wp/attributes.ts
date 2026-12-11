/**
 * Name-to-API-value resolution for work package attributes: links, users,
 * custom fields, versions. resolveNamedValues turns create/update flags
 * into a payload.
 */

import { OpCliError } from "../../core/errors.js";
import { applyScalars } from "../../core/scalars.js";
import { toFormattable } from "../../core/hal.js";
import { validateMentionSyntax } from "../../core/mentions.js";
import { authenticate } from "../../core/http.js";
import {
  explicitCustomFieldKey,
  isIdForm,
  resolveName,
  type LookupSource,
  type NamedEntry,
} from "../../context/resolve.js";
import { type ActiveProfile } from "../../context/profile.js";
import {
  loadProjectVocabulary,
  loadStoredMetadata,
  refreshStoredMetadata,
  type ProjectVocabulary,
  type StoredVersionField,
  type StoredVersionFields,
  type StoredCustomField,
  type StoredMetadata,
} from "../../context/metadata.js";
import type { WpRuntime } from "../runtime.js";
import type {
  ResolutionMemo,
  LinkValue} from "./sources.js";
import {
  instanceSource,
  projectSource,
  backlogSource,
  membersSource,
  resolveWpMentions,
  searchParentByName,
  typeIdOf,
  versionFieldsByType,
  categorySource,
  versionSource,
} from "./sources.js";
import type { CreateValueFlags } from "./value-flags.js";

interface FieldPair {
  readonly name: string;
  readonly value: string;
}

function splitFieldPair(raw: string): FieldPair {
  const at = raw.indexOf("=");
  if (at < 1) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--field "${raw}" is not Name=Value.`,
      'separate the human field name from its value with an equals sign, '
        + 'e.g. --field "Estimate=5"; repeat the flag to add more values.',
    );
  }
  return { name: raw.slice(0, at), value: raw.slice(at + 1) };
}

/**
 * One row per (type, custom field) pair. A field attached to several
 * types appears once per type under the same human name; like
 * flattenFields in commands/meta.ts this list is NOT unique by name, and
 * that duplication is exactly what makes a shared name resolve as
 * ambiguous rather than wrong.
 */
function customFieldRows(
  metadata: StoredMetadata,
  vocabulary: ProjectVocabulary,
): ReadonlyArray<NamedEntry<string>> {
  const typeName = new Map(
    metadata.types.map((entry) => [String(entry.id), entry.name]),
  );
  const rows: Array<NamedEntry<string>> = [];
  for (const [typeId, fields] of Object.entries(vocabulary.custom_fields)) {
    const owner = `Type ${typeName.get(typeId) ?? typeId}`;
    for (const field of fields) {
      rows.push({ name: field.name, owner, value: field.key });
    }
  }
  return rows;
}

async function resolveFieldDefinition(
  runtime: WpRuntime,
  profile: ActiveProfile,
  rawName: string,
  memo?: ResolutionMemo,
): Promise<StoredCustomField> {
  if (profile.project === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      "--field needs a project to look field names up in.",
      "pass --project <name-or-id> (or --workspace) or set a default project on the profile.",
    );
  }
  const metadata = memo === undefined
    ? loadStoredMetadata(runtime.env, profile)
    : memo.metadata();
  const vocabulary = memo === undefined
    ? loadProjectVocabulary(runtime.env, profile)
    : memo.vocabulary();
  const source: LookupSource<string> = {
    label: "field",
    load: async () =>
      customFieldRows(await metadata, await vocabulary),
    refresh: async () => {
      memo?.invalidate();
      await refreshStoredMetadata(runtime.env, profile);
    },
  };
  const explicit = explicitCustomFieldKey(rawName);
  const key = explicit ?? await resolveName(rawName, source);
  const definitions = Object.values((await vocabulary).custom_fields).flat();
  const field = definitions.find((entry) => entry.key === key);
  if (field === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `custom field "${rawName}" is not defined in this project.`,
      `known fields: ${definitions
        .map((entry) => `${entry.key} (${entry.name})`)
        .join(", ")}.`,
    );
  }
  return field;
}

const CUSTOM_OPTIONS_HREF = "/api/v3/custom_options/";

/**
 * One attribute whose payload id was built by resolving a NAME against
 * metadata. Only these can be repaired by the proof-carrying retry of
 * ADR-0002; caller-given ids never depend on cached knowledge.
 */
export interface ResolvedAttribute {
  /** Payload location: a _links key such as "status", or the top-level
   * payload key of a custom field such as "customField10". */
  readonly attribute: string;
  /** The user-typed value, re-resolved verbatim after a refresh. */
  readonly raw: string;
  readonly idBefore: number;
  /** href prefix up to the id, e.g. "/api/v3/statuses/". */
  readonly hrefBase: string;
  readonly source: LookupSource<number>;
  /** True when the href lives under _links; false for a top-level
   * custom-field attribute. Decides where the retry patches the id. */
  readonly link: boolean;
}

/**
 * The clearing convention for a link attribute: an empty value sends the
 * link with a null href. Array links clear by sending an empty array
 * instead (see listFieldValues).
 */
function clearLink(links: Record<string, LinkValue>, attribute: string): void {
  links[attribute] = { href: null };
}

/**
 * Resolve one link-valued option into the payload. An all-digits value is
 * an id and goes straight in; anything else is resolved here and
 * remembered so a rejection that blames this exact attribute can be
 * retried after one real refresh.
 */
async function resolveLinkOption(
  links: Record<string, LinkValue>,
  attribute: string,
  hrefBase: string,
  flag: string,
  raw: string | undefined,
  source: LookupSource<number>,
  refs: Array<ResolvedAttribute>,
): Promise<void> {
  if (raw === undefined) {
    return;
  }
  if (raw === "") {
    clearLink(links, attribute);
    return;
  }
  const id = await resolveOneLinkId(raw, attribute, hrefBase, source, refs);
  links[attribute] = { href: `${hrefBase}${String(id)}` };
}

/**
 * One link value to its id: an id-form value is the caller's own and goes
 * straight through; a name is resolved and remembered in `refs`, so a
 * rejection that blames this attribute can be retried with a fresh id
 * (ADR-0002). Every link-valued flag records its refs here and only here.
 */
async function resolveOneLinkId(
  raw: string,
  attribute: string,
  hrefBase: string,
  source: LookupSource<number>,
  refs: Array<ResolvedAttribute>,
): Promise<number> {
  if (isIdForm(raw)) {
    return Number(raw);
  }
  const id = Number(await resolveName(raw, source));
  refs.push({ attribute, raw, idBefore: id, hrefBase, source, link: true });
  return id;
}

/** Same contract as resolveLinkOption for members: names, ids, and me. */
async function resolveUserOption(
  runtime: WpRuntime,
  profile: ActiveProfile,
  links: Record<string, LinkValue>,
  attribute: string,
  hrefBase: string,
  flag: string,
  raw: string | undefined,
  refs: Array<ResolvedAttribute>,
  memo?: ResolutionMemo,
): Promise<void> {
  if (raw === undefined) {
    return;
  }
  if (raw === "") {
    clearLink(links, attribute);
    return;
  }
  let id: number;
  if (raw.toLowerCase() === "me") {
    id = memo === undefined
      ? (await authenticate(profile.instanceUrl, profile.apiKey)).id
      : await memo.me();
  } else {
    id = await resolveOneLinkId(
      raw,
      attribute,
      hrefBase,
      membersSource(runtime, profile, flag, memo),
      refs,
    );
  }
  links[attribute] = { href: `${hrefBase}${String(id)}` };
}

function booleanFieldValue(field: StoredCustomField, raw: string): boolean {
  const lowered = raw.toLowerCase();
  if (lowered !== "true" && lowered !== "false") {
    throw new OpCliError(
      "USAGE_ERROR",
      `--field "${field.name}=${raw}" is not true or false.`,
      'boolean fields accept only true and false.',
    );
  }
  return lowered === "true";
}

async function userFieldValue(
  runtime: WpRuntime,
  profile: ActiveProfile,
  field: StoredCustomField,
  raw: string,
  payload: Record<string, unknown>,
  refs: Array<ResolvedAttribute>,
  memo?: ResolutionMemo,
): Promise<void> {
  let id: number;
  if (raw.toLowerCase() === "me") {
    id = memo === undefined
      ? (await authenticate(profile.instanceUrl, profile.apiKey)).id
      : await memo.me();
  } else if (isIdForm(raw)) {
    id = Number(raw);
  } else {
    const source = membersSource(runtime, profile, field.name, memo);
    id = Number(await resolveName(raw, source));
    // A user-typed custom field holds its resolved href at the top level
    // of the payload rather than under _links; record it like any
    // name-resolved value so a rejection can be retried with fresh ids.
    refs.push({
      attribute: field.key,
      raw,
      idBefore: id,
      hrefBase: "/api/v3/users/",
      source,
      link: false,
    });
  }
  payload[field.key] = { href: `/api/v3/users/${String(id)}` };
}

/** The options of one list field, as a vocabulary names resolve against. */
function listFieldSource(
  runtime: WpRuntime,
  profile: ActiveProfile,
  field: StoredCustomField,
  memo?: ResolutionMemo,
): LookupSource<number> {
  return projectSource<number>(
    runtime,
    profile,
    "field",
    field.name,
    // Read the options back out of the vocabulary rather than off the
    // captured definition: after a refresh the store holds fresh ids, and
    // a field attached to several types repeats one option list.
    (vocabulary) =>
      Object.values(vocabulary.custom_fields)
        .flat()
        .filter((entry) => entry.key === field.key)
        .flatMap((entry) => entry.allowed_options ?? [])
        .map((option) => ({
          name: option.name,
          owner: field.name,
          value: option.id,
        })),
    memo,
  );
}

/**
 * A list field's value is a CustomOption resource: the payload carries its
 * href under _links, never the option's text, which the API accepts and
 * then ignores. Clearing empties the same place, because a value that
 * lives under _links has no top-level form to null out.
 */
async function listFieldValues(
  runtime: WpRuntime,
  profile: ActiveProfile,
  field: StoredCustomField,
  values: ReadonlyArray<string>,
  links: Record<string, LinkValue>,
  refs: Array<ResolvedAttribute>,
  memo?: ResolutionMemo,
): Promise<void> {
  if (values.length > 1 && field.is_multi !== true) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--field "${field.name}" holds one value.`,
      "a single-valued list field takes one option name or id.",
    );
  }
  const source = listFieldSource(runtime, profile, field, memo);
  const hrefs: Array<{ href: string }> = [];
  for (const value of values) {
    const id = isIdForm(value)
      ? Number(value)
      : Number(await resolveName(value, source));
    if (!isIdForm(value)) {
      refs.push({
        attribute: field.key,
        raw: value,
        idBefore: id,
        hrefBase: CUSTOM_OPTIONS_HREF,
        source,
        link: true,
      });
    }
    const href = `${CUSTOM_OPTIONS_HREF}${String(id)}`;
    if (!hrefs.some((entry) => entry.href === href)) {
      hrefs.push({ href });
    }
  }
  links[field.key] = field.is_multi === true
    ? hrefs
    : hrefs[0] ?? { href: null };
}

/**
 * The version fields the schema of this project and type exposes. A type of
 * unknown identity (a create without --type, whose default type the server
 * picks) is decided only when every type of the project agrees; otherwise
 * guessing would send a field the real type refuses.
 */
async function versionFieldsFor(
  runtime: WpRuntime,
  profile: ActiveProfile,
  typeId: number | undefined,
  memo: ResolutionMemo | undefined,
  projectId: number | undefined,
  /** The fields the caller will write; only these must be agreed on. */
  needs: ReadonlyArray<"targetVersions" | "observedInVersions">,
): Promise<StoredVersionFields> {
  const byType = await versionFieldsByType(runtime, profile, typeId, memo, projectId);
  const own = typeId === undefined ? undefined : byType[String(typeId)];
  if (own !== undefined) {
    return own;
  }
  const fields = Object.values(byType);
  // Only what every type marks deprecated is safe to warn about untyped.
  const deprecated = (fields[0]?.deprecated ?? []).filter((name) =>
    fields.every((entry) => entry.deprecated?.includes(name) === true));
  const agreed = (name: "targetVersions" | "observedInVersions"): StoredVersionFields => {
    const found = fields.map((entry) => entry[name]);
    const present = found.filter((entry): entry is StoredVersionField => entry !== undefined);
    if (present.length === 0) {
      return {};
    }
    const first = present[0];
    if (
      present.length < found.length
      || present.some((entry) => entry.multiple !== first?.multiple)
    ) {
      throw new OpCliError(
        "USAGE_ERROR",
        "the project's types disagree on its version fields, so --version and --observed-in cannot be judged without a type.",
        "pass --type <name-or-id> (or a type in the stdin item) so the schema of that type decides.",
      );
    }
    return { [name]: { multiple: present[0]?.multiple === true } };
  };
  return {
    ...(Object.assign({}, ...needs.map(agreed)) as StoredVersionFields),
    ...(deprecated.length === 0 ? {} : { deprecated }),
  };
}

/**
 * Write one repeatable version flag into an array link: `[{href}]`, or
 * `[]` to clear.
 */
async function resolveVersionList(
  runtime: WpRuntime,
  profile: ActiveProfile,
  links: Record<string, LinkValue>,
  attribute: string,
  flag: string,
  values: ReadonlyArray<string>,
  refs: Array<ResolvedAttribute>,
  memo?: ResolutionMemo,
): Promise<void> {
  if (values.length === 1 && values[0] === "") {
    links[attribute] = [];
    return;
  }
  const source = versionSource(runtime, profile, flag.replace(/^--/, ""), memo);
  const hrefs: Array<{ href: string }> = [];
  for (const value of values) {
    const id = await resolveOneLinkId(value, attribute, "/api/v3/versions/", source, refs);
    const href = `/api/v3/versions/${String(id)}`;
    if (!hrefs.some((entry) => entry.href === href)) {
      hrefs.push({ href });
    }
  }
  links[attribute] = hrefs;
}

/**
 * --version and --observed-in. The schema decides where --version lands:
 * `targetVersions` when the type exposes it, the deprecated `version`
 * otherwise; the server refuses both in one request, so exactly one is
 * ever sent.
 */
async function resolveVersionLinks(
  runtime: WpRuntime,
  profile: ActiveProfile,
  links: Record<string, LinkValue>,
  options: CreateValueFlags,
  typeId: number | undefined,
  refs: Array<ResolvedAttribute>,
  memo?: ResolutionMemo,
  projectId?: number,
): Promise<void> {
  if (options.version === undefined && options.observedIn === undefined) {
    return;
  }
  const fields = await versionFieldsFor(runtime, profile, typeId, memo, projectId, [
    ...(options.version === undefined ? [] : ["targetVersions" as const]),
    ...(options.observedIn === undefined ? [] : ["observedInVersions" as const]),
  ]);
  // The attributes this write actually sets, judged against the schema's
  // own `deprecated` marks once the values resolved.
  const written: Array<string> = [];
  if (options.version !== undefined) {
    const target = fields.targetVersions;
    if (target === undefined) {
      if (options.version.length > 1) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--version holds one value on this work package.",
          "its schema has no targetVersions, only the single version field.",
        );
      }
      written.push("version");
      await resolveLinkOption(
        links,
        "version",
        "/api/v3/versions/",
        "--version",
        options.version[0],
        versionSource(runtime, profile, "version", memo),
        refs,
      );
    } else {
      written.push("targetVersions");
      if (!target.multiple && options.version.length > 1) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--version holds one value for this work package.",
          "the schema's targetVersions takes a single version; pass --version once.",
        );
      }
      await resolveVersionList(
        runtime,
        profile,
        links,
        "targetVersions",
        "--version",
        options.version,
        refs,
        memo,
      );
    }
  }
  if (options.observedIn !== undefined) {
    const observed = fields.observedInVersions;
    if (observed === undefined) {
      throw new OpCliError(
        "USAGE_ERROR",
        "--observed-in is not available for this work package.",
        "its schema has no observedInVersions field; leave the flag out.",
      );
    }
    if (!observed.multiple && options.observedIn.length > 1) {
      throw new OpCliError(
        "USAGE_ERROR",
        "--observed-in holds one value for this work package.",
        "the schema's observedInVersions takes a single version; pass --observed-in once.",
      );
    }
    written.push("observedInVersions");
    await resolveVersionList(
      runtime,
      profile,
      links,
      "observedInVersions",
      "--observed-in",
      options.observedIn,
      refs,
      memo,
    );
  }
  const deprecated = written.filter((name) => fields.deprecated?.includes(name) === true);
  if (deprecated.length > 0) {
    runtime.writeErr(
      deprecated.length === 1
        ? `warning: the ${deprecated[0] ?? ""} attribute is deprecated in this instance's schema; the write still goes through.\n`
        : `warning: the ${deprecated.join(", ")} attributes are deprecated in this instance's schema; the write still goes through.\n`,
    );
  }
}

/**
 * Everything create and update share: every value flag resolved by name
 * into payload entries, with the name-resolved ones remembered so a
 * rejection can be retried with fresh ids (the ADR-0002 refs).
 */
export async function resolveNamedValues(
  runtime: WpRuntime,
  profile: ActiveProfile,
  options: CreateValueFlags,
  memo?: ResolutionMemo,
  /**
   * What an update's work package already has: its type, when --type does
   * not name one, and its project, whose schema decides the version fields.
   */
  existing: {
    readonly typeId?: number | undefined;
    readonly projectId?: number | undefined;
  } = {},
): Promise<{ payload: Record<string, unknown>; refs: Array<ResolvedAttribute> }> {
  if (options.description !== undefined) {
    validateMentionSyntax(options.description);
  }
  const refs: Array<ResolvedAttribute> = [];
  const links: Record<string, LinkValue> = {};
  await resolveLinkOption(
    links,
    "type",
    "/api/v3/types/",
    "--type",
    options.type,
    instanceSource(runtime, profile, "type", (metadata) =>
      metadata.types.map((entry) => ({
        name: entry.name,
        owner: "Type",
        value: entry.id,
      })), memo),
    refs,
  );
  await resolveLinkOption(
    links,
    "status",
    "/api/v3/statuses/",
    "--status",
    options.status,
    instanceSource(runtime, profile, "status", (metadata) =>
      metadata.statuses.map((entry) => ({
        name: entry.name,
        owner: "Status",
        value: entry.id,
      })), memo),
    refs,
  );
  await resolveLinkOption(
    links,
    "priority",
    "/api/v3/priorities/",
    "--priority",
    options.priority,
    instanceSource(runtime, profile, "priority", (metadata) =>
      metadata.priorities.map((entry) => ({
        name: entry.name,
        owner: "Priority",
        value: entry.id,
      })), memo),
    refs,
  );
  await resolveUserOption(
    runtime,
    profile,
    links,
    "assignee",
    "/api/v3/users/",
    "assignee",
    options.assignee,
    refs,
    memo,
  );
  // Accountable is the API's `responsible` link.
  await resolveUserOption(
    runtime,
    profile,
    links,
    "responsible",
    "/api/v3/users/",
    "accountable",
    options.accountable,
    refs,
    memo,
  );
  await resolveVersionLinks(
    runtime,
    profile,
    links,
    options,
    typeIdOf(links.type) ?? existing.typeId,
    refs,
    memo,
    existing.projectId,
  );
  await resolveLinkOption(
    links,
    "category",
    "/api/v3/categories/",
    "--category",
    options.category,
    categorySource(runtime, profile, memo),
    refs,
  );
  await resolveLinkOption(
    links,
    "sprint",
    "/api/v3/sprints/",
    "--sprint",
    options.sprint,
    backlogSource(runtime, profile, "sprint", memo),
    refs,
  );
  await resolveLinkOption(
    links,
    "backlogBucket",
    "/api/v3/backlog_buckets/",
    "--bucket",
    options.bucket,
    backlogSource(runtime, profile, "bucket", memo),
    refs,
  );

  // The parent is a live lookup over work packages, not cached metadata,
  // so it never joins the ADR-0002 refs: an id given here is already the
  // caller's own, and a subject search re-runs against current state.
  if (options.parent === "") {
    clearLink(links, "parent");
  } else if (options.parent !== undefined) {
    const parentId = isIdForm(options.parent)
      ? options.parent
      : String(await searchParentByName(profile, options.parent));
    links.parent = { href: `/api/v3/work_packages/${parentId}` };
  }

  const payload: Record<string, unknown> = { _links: links };

  // Description is a Formattable on the wire: OpenProject drops a plain
  // string silently, so it always travels as its raw property (#22).
  if (options.description !== undefined) {
    payload.description = {
      raw: await resolveWpMentions(runtime, profile, options.description, { memo }),
    };
  }
  applyScalars(payload, options);
  const groups = new Map<string, {
    field: StoredCustomField;
    pairs: Array<FieldPair>;
  }>();
  for (const pair of (options.field ?? []).map(splitFieldPair)) {
    const field = await resolveFieldDefinition(runtime, profile, pair.name, memo);
    const group = groups.get(field.key);
    if (group === undefined) {
      groups.set(field.key, { field, pairs: [pair] });
    } else {
      group.pairs.push(pair);
    }
  }
  for (const { field, pairs } of groups.values()) {
    const cleared = pairs.some((pair) => pair.value === "");
    if (cleared && pairs.length > 1) {
      throw new OpCliError(
        "USAGE_ERROR",
        `--field mixes cleared and set values for "${field.name}".`,
        'either clear with "Name=" or give every occurrence a value.',
      );
    }
    if (cleared) {
      if (field.is_list === true) {
        // Nothing to resolve, but the empty value still belongs where the
        // option would have gone.
        await listFieldValues(runtime, profile, field, [], links, refs, memo);
      } else if (field.is_formattable === true) {
        payload[field.key] = toFormattable("");
      } else {
        payload[field.key] = null;
      }
      continue;
    }
    if (field.is_list === true) {
      await listFieldValues(
        runtime,
        profile,
        field,
        pairs.map((pair) => pair.value),
        links,
        refs,
        memo,
      );
      continue;
    }
    if (field.is_boolean === true) {
      if (pairs.length > 1) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--field "${field.name}" takes a single true or false.`,
          "boolean fields hold one value.",
        );
      }
      payload[field.key] = booleanFieldValue(field, pairs[0]?.value ?? "");
      continue;
    }
    if (field.is_user === true) {
      if (pairs.length > 1) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--field "${field.name}" holds one user.`,
          "user fields take a single name, id, or me.",
        );
      }
      await userFieldValue(
        runtime,
        profile,
        field,
        pairs[0]?.value ?? "",
        payload,
        refs,
        memo,
      );
      continue;
    }
    if (field.is_formattable === true) {
      if (pairs.length > 1) {
        throw new OpCliError(
          "USAGE_ERROR",
          `--field "${field.name}" holds one value.`,
          "long-text fields take a single value.",
        );
      }
      payload[field.key] = toFormattable(pairs[0]?.value ?? "");
      continue;
    }
    const values = pairs.map((pair) => pair.value);

    payload[field.key] = values.length === 1 ? values[0] : values;
  }

  return { payload, refs };
}
