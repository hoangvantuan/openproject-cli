import type { Command } from "commander";

import {
  defineCollectionCommand,
  emitRows,
  rowViewOf,
  withRecordOptions,
  type CollectionColumn,
  type CollectionRuntime,
} from "../core/define.js";
import { OpCliError, rewordNotFound, unknownIfUnfinished, writeFailure } from "../core/errors.js";
import { featureUnavailable, requireFeature, requireFeatureBelow, type Feature } from "../core/feature.js";
import { filtersQuery } from "../core/filters.js";
import { flattenHalRecord } from "../core/hal.js";
import { apiGet, apiPostRaw } from "../core/http.js";
import { DEFAULT_PAGE_SIZE, halElements, withPageSize } from "../core/paginate.js";
import { PROJECTS_COLLECTION } from "../context/projectref.js";
import {
  loadProjectVocabulary,
  loadStoredMetadata,
  refreshProjectVocabulary,
  refreshStoredMetadata,
  type StoredMetadata,
} from "../context/metadata.js";
import { parseProjectOverride, type ActiveProfile } from "../context/profile.js";
import {
  explicitCustomFieldKey,
  isIdForm,
  requireIdForm,
  resolveName,
  type LookupSource,
  type NamedEntry,
} from "../context/resolve.js";
import { liveSource } from "../context/principals.js";
import type { GroupRegistrar, GroupRuntime, WpHelpers } from "./wp.js";

/**
 * #101 Instance vocabulary: the `op-cli type`, `status`, `priority`,
 * `custom-field`, `help-text` and `label` groups. `meta types|statuses|
 * priorities|fields` stay the lists of the stored vocabulary; these groups
 * read one live record (maintainer decision Q2, 2026-12-10).
 */

type RecordOptions = {
  readonly json?: boolean;
  readonly fields?: string;
  readonly profile?: string;
  readonly project?: string;
};

type GetPage = (path: string) => Promise<unknown>;

/** The live getter of an opened profile. */
function getterOf(profile: ActiveProfile): GetPage {
  return (path) => apiGet(profile.instanceUrl, profile.apiKey, path);
}

/** The output and context flags of a single-record read. */
function withGetOptions(command: Command, projectHelp?: string): Command {
  return withRecordOptions(command, "emit a flat JSON record", projectHelp);
}

/** Reads one record and words its 404 with the noun and where ids come from. */
function readRecord(
  getPage: GetPage,
  path: string,
  noun: string,
  reference: string,
  listHint: string,
): Promise<unknown> {
  return rewordNotFound(
    () => getPage(path),
    () => new OpCliError("NOT_FOUND", `${noun} ${reference} not found.`, listHint),
  );
}

/** One instance-wide vocabulary held in stored metadata. */
interface InstanceVocabulary {
  readonly noun: "type" | "status" | "priority";
  readonly collection: string;
  readonly list: string;
  readonly description: string;
  readonly select: (metadata: StoredMetadata) => ReadonlyArray<{ readonly id: number; readonly name: string }>;
}

const INSTANCE_VOCABULARIES: ReadonlyArray<InstanceVocabulary> = [
  {
    noun: "type",
    collection: "/api/v3/types",
    list: "meta types",
    description: "Inspect work package types (the list is op-cli meta types)",
    select: (metadata) => metadata.types,
  },
  {
    noun: "status",
    collection: "/api/v3/statuses",
    list: "meta statuses",
    description: "Inspect work package statuses (the list is op-cli meta statuses)",
    select: (metadata) => metadata.statuses,
  },
  {
    noun: "priority",
    collection: "/api/v3/priorities",
    list: "meta priorities",
    description: "Inspect work package priorities (the list is op-cli meta priorities)",
    select: (metadata) => metadata.priorities,
  },
];

/** A name of the instance vocabulary, resolved over stored metadata. */
function instanceSource(
  runtime: GroupRuntime,
  profile: ActiveProfile,
  vocabulary: InstanceVocabulary,
): LookupSource<number> {
  return {
    label: vocabulary.noun,
    load: async () =>
      vocabulary.select(await loadStoredMetadata(runtime.env, profile)).map((entry) => ({
        name: entry.name,
        owner: vocabulary.noun,
        value: entry.id,
      })),
    refresh: async () => {
      await refreshStoredMetadata(runtime.env, profile);
    },
  };
}

function registerInstanceVocabulary(
  program: Command,
  runtime: GroupRuntime,
  helpers: WpHelpers,
  vocabulary: InstanceVocabulary,
): void {
  const group = program.command(vocabulary.noun).description(vocabulary.description);
  withGetOptions(
    group
      .command("get")
      .description(`Show one ${vocabulary.noun}`)
      .argument(`<${vocabulary.noun}>`, `${vocabulary.noun} id or exact name`),
  ).action(async (reference: string, options: RecordOptions) => {
    const profile = await helpers.openProfile(runtime, options);
    const id = isIdForm(reference)
      ? reference
      : String(await resolveName(reference, instanceSource(runtime, profile, vocabulary)));
    const body = await readRecord(
      getterOf(profile),
      `${vocabulary.collection}/${id}`,
      vocabulary.noun,
      reference,
      `run op-cli ${vocabulary.list} to see them; op-cli meta refresh if the instance changed.`,
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body));
  });
}

const CUSTOM_FIELDS_COLLECTION = "/api/v3/custom_fields";
const CUSTOM_FIELD_ITEMS_COLLECTION = "/api/v3/custom_field_items";
const CUSTOM_OPTIONS_COLLECTION = "/api/v3/custom_options";

/** Hierarchy custom fields and their items (ADR-0008: Enterprise only). */
export const CUSTOM_FIELD_HIERARCHIES: Feature = {
  name: "Hierarchy custom fields",
  edition: "enterprise",
};

/** The availableFeatures key of CUSTOM_FIELD_HIERARCHIES (live get_configuration). */
const HIERARCHIES_KEY = "custom_field_hierarchies";

/** The refusals of a hierarchy read that may mean the feature is missing. */
const HIERARCHY_STATUSES: Readonly<Record<string, number>> = { NOT_FOUND: 404, PERMISSION_DENIED: 403 };

/**
 * Whether the instance offers hierarchy items, by its configuration's
 * availableFeatures. A configuration that cannot be read or does not say
 * counts as offering them, so the original error is kept.
 */
async function offersHierarchies(getPage: GetPage): Promise<boolean> {
  try {
    const features = ((await getPage("/api/v3/configuration")) as { availableFeatures?: unknown } | null)
      ?.availableFeatures;
    return !Array.isArray(features) || features.includes(HIERARCHIES_KEY);
  } catch (error) {
    if (error instanceof OpCliError) {
      return true;
    }
    throw error;
  }
}

/**
 * A hierarchy item read. Its 404 or 403 may be the missing Enterprise
 * token rather than the item or a permission (design: a 404/403 on items
 * is FEATURE_UNAVAILABLE), so the configuration tells them apart; an
 * instance that offers the feature keeps the read's own error.
 */
async function hierarchyRead<T>(getPage: GetPage, path: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const status = error instanceof OpCliError ? HIERARCHY_STATUSES[error.code] : undefined;
    if (status !== undefined && !(await offersHierarchies(getPage))) {
      throw featureUnavailable(CUSTOM_FIELD_HIERARCHIES, path, status);
    }
    throw error;
  }
}

/** The field formats whose values are hierarchy items. */
const HIERARCHY_FORMATS: ReadonlyArray<string> = ["hierarchy", "weighted_item_list"];

const ITEM_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "LABEL", field: "label" },
  { title: "SHORT", field: "short" },
  { title: "DEPTH", field: "depth" },
];

const FIELD_LIST_HINT = "run op-cli meta fields --project <name-or-id> to see the fields of a project.";
const ITEM_HINT = "hierarchy items are addressed by their numeric id; run op-cli custom-field items <field> to see them.";

/**
 * The custom field id behind a reference: an id, the `customFieldN` key,
 * or an exact name in the vocabulary of the project in context. API v3
 * has no custom field list (GET /api/v3/custom_fields answers 404), so a
 * name can only come from the fields a project's types carry.
 */
async function customFieldId(
  runtime: GroupRuntime,
  profile: ActiveProfile,
  reference: string,
): Promise<string> {
  if (isIdForm(reference)) {
    return reference;
  }
  const key = explicitCustomFieldKey(reference);
  if (key !== undefined) {
    return key.replace(/^customField/, "");
  }
  const projectId = profile.project;
  if (projectId === undefined) {
    throw new OpCliError(
      "USAGE_ERROR",
      `custom field "${reference}" is a name, and names are looked up in a project's fields.`,
      "pass --project <name-or-id> (or --workspace), set a default project on the profile, "
        + "or give the id or customFieldN key.",
    );
  }
  const source: LookupSource<number> = {
    label: "custom field",
    load: async () => {
      const vocabulary = await loadProjectVocabulary(runtime.env, profile);
      return Object.values(vocabulary.custom_fields).flat().map((field) => ({
        name: field.name,
        owner: field.key,
        value: field.id,
      }));
    },
    refresh: async () => {
      await refreshProjectVocabulary(runtime.env, profile, projectId);
    },
  };
  return String(await resolveName(reference, source));
}

function readField(getPage: GetPage, id: string, reference: string): Promise<unknown> {
  return readRecord(getPage, `${CUSTOM_FIELDS_COLLECTION}/${id}`, "custom field", reference, FIELD_LIST_HINT);
}

/** A non-negative whole number flag, or undefined when left out. */
function readDepth(raw: string | undefined): string | undefined {
  if (raw !== undefined && !/^\d+$/.test(raw)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `--depth "${raw}" is not a whole number.`,
      "pass 0 for the starting item alone, 1 for its children, and so on.",
    );
  }
  return raw;
}

/** The flat rows of one unpaged collection of hierarchy items. */
function itemRows(body: unknown): Array<Record<string, unknown>> {
  const elements = (body as { _embedded?: { elements?: ReadonlyArray<unknown> } } | null)
    ?._embedded?.elements ?? [];
  return elements.map((element) => flattenHalRecord(element));
}

type ItemsOptions = RecordOptions & { readonly parent?: string; readonly depth?: string };

function registerCustomFieldGroup(
  program: Command,
  runtime: GroupRuntime,
  helpers: WpHelpers,
): void {
  const group = program
    .command("custom-field")
    .description(
      "Inspect custom fields, their list options and hierarchy items (the list is op-cli meta fields)",
    );
  const projectHelp = "the project whose fields a field name is looked up in (default: the profile project)";
  const reference = "custom field id, customFieldN key, or exact name in the project's fields";

  withGetOptions(
    group.command("get").description("Show one custom field").argument("<field>", reference),
    projectHelp,
  ).action(async (raw: string, options: RecordOptions) => {
    const profile = await helpers.openProfile(runtime, options);
    const id = await customFieldId(runtime, profile, raw);
    const body = await readField(getterOf(profile), id, raw);
    helpers.renderRecord(runtime, options, flattenHalRecord(body));
  });

  withRecordOptions(
    group
      .command("items")
      .description("List the items of a hierarchy custom field, depth first (Enterprise only)")
      .argument("<field>", reference)
      .option("--parent <item-id>", "start at this item instead of the root")
      .option("--depth <n>", "levels below the starting item to include (default: all)"),
    "emit a flat JSON array",
    projectHelp,
  ).action(async (raw: string, options: ItemsOptions) => {
    runtime.setJsonMode(options.json === true);
    rowViewOf(ITEM_COLUMNS, options);
    if (options.parent !== undefined) {
      requireIdForm(options.parent, "--parent item", ITEM_HINT);
    }
    const depth = readDepth(options.depth);
    const profile = await helpers.openProfile(runtime, options);
    const getPage = getterOf(profile);
    const id = await customFieldId(runtime, profile, raw);
    const field = flattenHalRecord(await readField(getPage, id, raw));
    const format = String(field.fieldFormat);
    if (!HIERARCHY_FORMATS.includes(format)) {
      throw new OpCliError(
        "USAGE_ERROR",
        `custom field ${id} (${String(field.name)}) is a ${format} field; only hierarchy fields have items.`,
        "run op-cli meta fields --project <name-or-id> to find a hierarchy field.",
      );
    }
    const query = new URLSearchParams({
      ...(options.parent === undefined ? {} : { parent: options.parent }),
      ...(depth === undefined ? {} : { depth }),
    }).toString();
    const path = `${CUSTOM_FIELDS_COLLECTION}/${id}/items${query === "" ? "" : `?${query}`}`;
    // The field was just read, so a 404 here is the Enterprise feature.
    const body = await hierarchyRead(
      getPage, path, () => requireFeature(CUSTOM_FIELD_HIERARCHIES, path, () => getPage(path)),
    );
    emitRows(helpers.collectionRuntime, ITEM_COLUMNS, itemRows(body), options);
  });

  withGetOptions(
    group
      .command("item-get")
      .description("Show one hierarchy item of a custom field (Enterprise only)")
      .argument("<item-id>", "hierarchy item id"),
  ).action(async (raw: string, options: RecordOptions) => {
    runtime.setJsonMode(options.json === true);
    requireIdForm(raw, "custom field item", ITEM_HINT);
    const profile = await helpers.openProfile(runtime, options);
    const getPage = getterOf(profile);
    const path = `${CUSTOM_FIELD_ITEMS_COLLECTION}/${raw}`;
    const body = await hierarchyRead(
      getPage, path, () => readRecord(getPage, path, "custom field item", raw, ITEM_HINT),
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body));
  });

  withRecordOptions(
    group
      .command("item-branch")
      .description("List the ancestors of a hierarchy item, from the root to the item (Enterprise only)")
      .argument("<item-id>", "hierarchy item id"),
    "emit a flat JSON array",
  ).action(async (raw: string, options: RecordOptions) => {
    runtime.setJsonMode(options.json === true);
    rowViewOf(ITEM_COLUMNS, options);
    requireIdForm(raw, "custom field item", ITEM_HINT);
    const profile = await helpers.openProfile(runtime, options);
    const getPage = getterOf(profile);
    const path = `${CUSTOM_FIELD_ITEMS_COLLECTION}/${raw}/branch`;
    const body = await hierarchyRead(
      getPage, path, () => readRecord(getPage, path, "custom field item", raw, ITEM_HINT),
    );
    emitRows(helpers.collectionRuntime, ITEM_COLUMNS, itemRows(body), options);
  });

  withGetOptions(
    group
      .command("option-get")
      .description("Show one option of a list custom field")
      .argument("<option-id>", "custom option id"),
  ).action(async (raw: string, options: RecordOptions) => {
    runtime.setJsonMode(options.json === true);
    const hint = "options are addressed by their numeric id; op-cli meta fields lists the allowed values.";
    requireIdForm(raw, "custom option", hint);
    const profile = await helpers.openProfile(runtime, options);
    const body = await readRecord(
      getterOf(profile), `${CUSTOM_OPTIONS_COLLECTION}/${raw}`, "custom option", raw, hint,
    );
    helpers.renderRecord(runtime, options, flattenHalRecord(body));
  });
}

const HELP_TEXTS_COLLECTION = "/api/v3/help_texts";

const HELP_TEXT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "ATTRIBUTE", field: "attribute" },
  { title: "CAPTION", field: "caption" },
  { title: "SCOPE", field: "scope" },
];

/** The elements of one unpaged collection. */
function elementsOf(body: unknown): ReadonlyArray<Record<string, unknown>> {
  return ((body as { _embedded?: { elements?: ReadonlyArray<Record<string, unknown>> } } | null)
    ?._embedded?.elements) ?? [];
}

function registerHelpTextGroup(
  program: Command,
  runtime: GroupRuntime,
  helpers: WpHelpers,
): void {
  const group = program
    .command("help-text")
    .description("Inspect the help texts administrators attach to attributes");

  group.addCommand(defineCollectionCommand({
    name: "list",
    description: "List every help text: the attribute it explains, its caption, and scope",
    argument: null,
    paged: false,
    path: () => HELP_TEXTS_COLLECTION,
    row: (element) => flattenHalRecord(element),
    columns: HELP_TEXT_COLUMNS,
  }, helpers.collectionRuntime));

  withGetOptions(
    group
      .command("get")
      .description("Show one help text, its markdown text included")
      .argument("<help-text>", "help text id, the attribute it explains (customField10, status), or exact caption"),
  ).action(async (raw: string, options: RecordOptions) => {
    const profile = await helpers.openProfile(runtime, options);
    const getPage = getterOf(profile);
    if (isIdForm(raw)) {
      const body = await readRecord(
        getPage, `${HELP_TEXTS_COLLECTION}/${raw}`, "help text", raw,
        "run op-cli help-text list to see them.",
      );
      helpers.renderRecord(runtime, options, flattenHalRecord(body));
      return;
    }
    // The list carries the whole records, so a name match needs no second read.
    const byId = new Map<number, Record<string, unknown>>();
    const source = liveSource<number>("help text", async () => {
      byId.clear();
      const entries: Array<NamedEntry<number>> = [];
      for (const element of elementsOf(await getPage(HELP_TEXTS_COLLECTION))) {
        const id = element.id;
        if (typeof id !== "number" || typeof element.attribute !== "string") {
          continue;
        }
        byId.set(id, element);
        entries.push({ name: element.attribute, owner: element.attribute, value: id });
        if (typeof element.caption === "string") {
          entries.push({ name: element.caption, owner: element.attribute, value: id });
        }
      }
      return entries;
    }, "pass the exact attribute or caption (case counts), or the id; op-cli help-text list shows them.");
    const id = await resolveName(raw, source);
    helpers.renderRecord(runtime, options, flattenHalRecord(byId.get(id)));
  });
}

const LABELS_COLLECTION = "/api/v3/labels";

/** Work package labels: a 404 on the root means a release without them. */
export const LABELS: Feature = { name: "Labels", edition: "community" };

const LABEL_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
];

const LABEL_NAME_MAX = 255;

/** Every element of a paged collection, read page by page. */
async function allElements(getPage: GetPage, path: string): Promise<Array<Record<string, unknown>>> {
  const elements: Array<Record<string, unknown>> = [];
  for await (const element of halElements<Record<string, unknown>>(getPage, withPageSize(path, DEFAULT_PAGE_SIZE))) {
    elements.push(element);
  }
  return elements;
}

/** The labels collection read: its 404 is the feature, not a record. */
function labelsGetter(getPage: GetPage): GetPage {
  return (path) => requireFeature(LABELS, path, () => getPage(path));
}

function registerLabelGroup(
  program: Command,
  runtime: GroupRuntime,
  helpers: WpHelpers,
): void {
  const group = program
    .command("label")
    .description("Inspect and create work package labels (API v3 has no label update or delete)");

  // Only a --project typed on this command scopes the list (the profile
  // default never does); `path` runs after `connect`, which records it.
  let scope: number | undefined;
  const listRuntime: CollectionRuntime = {
    ...helpers.collectionRuntime,
    connect: async (options) => {
      const explicit = typeof options.project === "string";
      const profile = await runtime.resolve({
        profile: typeof options.profile === "string" ? options.profile : undefined,
        project: explicit ? parseProjectOverride(options.project as string) : undefined,
      });
      scope = explicit ? profile.project : undefined;
      const getPage = getterOf(profile);
      return (path) => {
        if (path.startsWith(LABELS_COLLECTION)) {
          return labelsGetter(getPage)(path);
        }
        if (scope !== undefined && path.startsWith(`/api/v3/workspaces/${String(scope)}/labels`)) {
          // A 404 below a project id nobody read yet: the project or the feature.
          return requireFeatureBelow(
            LABELS, path, () => getPage(`${PROJECTS_COLLECTION}/${String(scope)}`), () => getPage(path),
          );
        }
        return getPage(path);
      };
    },
  };

  group.addCommand(defineCollectionCommand({
    name: "list",
    description: "List labels by name, or with --project in that project's order of use",
    argument: null,
    path: () => scope === undefined ? LABELS_COLLECTION : `/api/v3/workspaces/${String(scope)}/labels`,
    projectHelp: "list in this project's order (labels its work packages use first); "
      + "only an explicit flag counts, the profile default project does not",
    row: (element) => flattenHalRecord(element),
    columns: LABEL_COLUMNS,
  }, listRuntime));

  withGetOptions(
    group.command("get").description("Show one label").argument("<label>", "label id or exact name"),
  ).action(async (raw: string, options: RecordOptions) => {
    const profile = await helpers.openProfile(runtime, options);
    const getPage = getterOf(profile);
    if (isIdForm(raw)) {
      const body = await readRecord(
        getPage, `${LABELS_COLLECTION}/${raw}`, "label", raw, "run op-cli label list to see them.",
      );
      helpers.renderRecord(runtime, options, flattenHalRecord(body));
      return;
    }
    // The server filter narrows to names containing the text (case
    // ignored); the exact, case-sensitive match is the CLI's own.
    const byId = new Map<number, Record<string, unknown>>();
    const path = `${LABELS_COLLECTION}?filters=${filtersQuery([{ name: "name", operator: "~", values: [raw] }])}`;
    const source = liveSource<number>("label", async () => {
      byId.clear();
      const entries: Array<NamedEntry<number>> = [];
      for (const element of await allElements(labelsGetter(getPage), path)) {
        if (typeof element.id === "number" && typeof element.name === "string") {
          byId.set(element.id, element);
          entries.push({ name: element.name, owner: "label", value: element.id });
        }
      }
      return entries;
    }, "pass the exact name (case counts) or the id; op-cli label list shows them.");
    const id = await resolveName(raw, source);
    helpers.renderRecord(runtime, options, flattenHalRecord(byId.get(id)));
  });

  withRecordOptions(
    group
      .command("create")
      .description("Create a label for the whole instance, or show the existing one of that name (case ignored)")
      .argument("<name>", `label name, 1 to ${String(LABEL_NAME_MAX)} characters`),
    "emit a flat JSON record",
  ).action(async (name: string, options: RecordOptions) => {
    runtime.setJsonMode(options.json === true);
    const trimmed = name.trim();
    if (trimmed === "" || trimmed.length > LABEL_NAME_MAX) {
      throw new OpCliError(
        "USAGE_ERROR",
        `label name "${name}" must have 1 to ${String(LABEL_NAME_MAX)} characters.`,
        "pass a non-blank name.",
      );
    }
    const profile = await helpers.openProfile(runtime, options);
    const wording = {
      action: "create",
      unknown: "whether the label was created is unknown",
      check: `run op-cli label get ${name} before repeating; repeating is harmless, the instance returns an existing label of that name.`,
    };
    const response = await requireFeature(LABELS, LABELS_COLLECTION, () =>
      unknownIfUnfinished(
        () => apiPostRaw(profile.instanceUrl, profile.apiKey, LABELS_COLLECTION, { name }),
        wording,
      ).then((answer) => {
        if (answer.status >= 400) {
          throw writeFailure(answer.status, answer.body, wording);
        }
        return answer;
      }));
    const record = flattenHalRecord(response.body);
    if (response.status === 200) {
      // OpenProject answers 200 when an existing name matched (case ignored).
      runtime.writeErr(
        `label ${String(record.id)} "${String(record.name)}" already exists and matches "${name}" `
          + "(case ignored); nothing was created.\n",
      );
      helpers.renderRecord(runtime, options, record);
      return;
    }
    helpers.renderRecord(runtime, options, record, `label ${String(record.id)} was created`);
  });
}

export const registerVocabularyGroups: GroupRegistrar = (program, runtime, helpers) => {
  for (const vocabulary of INSTANCE_VOCABULARIES) {
    registerInstanceVocabulary(program, runtime, helpers, vocabulary);
  }
  registerCustomFieldGroup(program, runtime, helpers);
  registerHelpTextGroup(program, runtime, helpers);
  registerLabelGroup(program, runtime, helpers);
};
