import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const INSTANCE = "https://openproject.example";
const PROJECT = 12;

interface ProfileSetup {
  /** The profile's default project id. */
  readonly project?: number;
  /** Stored metadata to seed the cache with. */
  readonly metadata?: Record<string, unknown>;
}

async function makeProfile(setup: ProfileSetup = {}): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "vocabulary-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, "config");
  const cacheDir = join(root, "cache");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      active_profile: "default",
      profiles: {
        default: {
          url: INSTANCE,
          ...(setup.project === undefined ? {} : { project: setup.project }),
        },
      },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  if (setup.metadata !== undefined) {
    await mkdir(join(cacheDir, "default"), { recursive: true });
    await writeFile(join(cacheDir, "default", "metadata.json"), JSON.stringify(setup.metadata));
  }
  return { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };
}

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

interface Route {
  readonly method?: "GET" | "POST";
  readonly path: string;
  readonly status?: number;
  readonly body?: unknown;
}

/**
 * Installs exactly the listed endpoints; anything else fails the run (net
 * connect disabled), so a green test proves no extra traffic.
 */
function installApi(routes: ReadonlyArray<Route>): Array<Recorded> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  cleanups.push(async () => {
    await agent.close();
    setGlobalDispatcher(new Agent());
  });
  const recorded: Array<Recorded> = [];
  const pool = agent.get(INSTANCE);
  for (const route of routes) {
    const method = route.method ?? "GET";
    pool
      .intercept({ path: route.path, method })
      .reply((call) => {
        recorded.push({ method, path: route.path, body: String(call.body ?? "") });
        return {
          statusCode: route.status ?? 200,
          data: route.body === undefined ? "" : JSON.stringify(route.body),
          responseOptions: { headers: { "content-type": "application/hal+json" } },
        };
      })
      .persist();
  }
  return recorded;
}

async function op(
  args: ReadonlyArray<string>,
  setup: ProfileSetup = {},
  extraEnv: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return run([...args], { ...(await makeProfile(setup)), ...extraEnv }, {});
}

const NOT_FOUND_BODY = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

/** Instance-wide metadata as the cache stores it. */
const METADATA = {
  types: [
    { id: 1, name: "Task", is_milestone: false },
    { id: 6, name: "Bug", is_milestone: false },
  ],
  statuses: [
    { id: 1, name: "New", is_closed: false, is_default: true },
    { id: 5, name: "Closed", is_closed: true, is_default: false },
  ],
  priorities: [
    { id: 7, name: "Low", is_default: false },
    { id: 8, name: "High", is_default: false },
  ],
  instance: {
    url: INSTANCE,
    api_version: "v3",
    core_version: "18.0.2",
    fetched_at: "2026-12-10T00:00:00Z",
  },
};

// fixture: live-capture 2026-12-10 (get_type)
const TYPE_1 = {
  _type: "Type", id: 1, name: "Task", description: null, color: "#00B0F0", position: 1,
  isDefault: true, isMilestone: false,
  createdAt: "2025-08-20T08:00:00.057Z", updatedAt: "2026-07-06T04:01:27.496Z",
  _links: { self: { href: "/api/v3/types/1", title: "Task" } },
};

// fixture: live-capture 2026-12-10 (get_status), id and name changed to the closed status
const STATUS_5 = {
  _type: "Status", id: 5, name: "Closed", category: null, isClosed: true, color: "#1098AD",
  isDefault: false, isReadonly: false, excludedFromTotals: false, defaultDoneRatio: 100,
  position: 5,
  _links: { self: { href: "/api/v3/statuses/5", title: "Closed" } },
};

// fixture: live-capture 2026-12-10 (list_all_priorities element), name and id changed
const PRIORITY_8 = {
  _type: "Priority", id: 8, name: "High", position: 3, color: "#FFF4E6",
  isDefault: false, isActive: true,
  _links: { self: { href: "/api/v3/priorities/8", title: "High" } },
};

describe("type, status, and priority get", () => {
  test("type get reads one type by id", async () => {
    const recorded = installApi([{ path: "/api/v3/types/1", body: TYPE_1 }]);
    const result = await op(["type", "get", "1", "--json", "--fields", "id,name,isMilestone"]);
    expect(result).toEqual({
      exitCode: 0,
      stdout: '{"id":1,"name":"Task","isMilestone":false}\n',
      stderr: "",
    });
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/types/1"]);
  });

  test("type get resolves an exact name through stored metadata", async () => {
    const recorded = installApi([{ path: "/api/v3/types/1", body: TYPE_1 }]);
    const result = await op(["type", "get", "Task"], { metadata: METADATA });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^FIELD\s+VALUE\n/);
    expect(result.stdout).toMatch(/name\s+Task/);
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/types/1"]);
  });

  test("a type id the instance does not know is NOT_FOUND naming the type", async () => {
    installApi([{ path: "/api/v3/types/99", status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["type", "get", "99"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND] type 99 not found.");
    expect(result.stderr).toContain("op-cli meta types");
  });

  test("status get resolves a name and reads the status", async () => {
    const recorded = installApi([{ path: "/api/v3/statuses/5", body: STATUS_5 }]);
    const result = await op(
      ["status", "get", "Closed", "--json", "--fields", "id,isClosed"],
      { metadata: METADATA },
    );
    expect(result.stdout).toBe('{"id":5,"isClosed":true}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/statuses/5"]);
  });

  test("priority get resolves a name and reads the priority", async () => {
    const recorded = installApi([{ path: "/api/v3/priorities/8", body: PRIORITY_8 }]);
    const result = await op(
      ["priority", "get", "High", "--json", "--fields", "id,name,isActive"],
      { metadata: METADATA },
    );
    expect(result.stdout).toBe('{"id":8,"name":"High","isActive":true}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/priorities/8"]);
  });
});

/** Stored metadata with the vocabulary of project 12. */
const METADATA_WITH_FIELDS = {
  ...METADATA,
  projectScoped: {
    [String(PROJECT)]: {
      project_id: PROJECT,
      fetched_at: "2026-12-10T00:00:00Z",
      members: [],
      versions: [],
      categories: [],
      activities: [],
      custom_fields: {
        "1": [{ key: "customField10", id: 10, name: "Effort Points" }],
        "6": [
          { key: "customField10", id: 10, name: "Effort Points" },
          { key: "customField6", id: 6, name: "Bug Type", is_list: true },
        ],
      },
      version_fields: { "1": {}, "6": {} },
    },
  },
};

// fixture: live-capture 2026-12-10 (get_custom_field), name neutralized
const FIELD_10 = {
  id: 10, name: "Effort Points", fieldFormat: "float", isRequired: false, isMultiValue: false,
  createdAt: "2025-09-04T11:11:03.730Z", updatedAt: "2026-06-15T03:02:17.095Z",
  _links: { self: { href: "/api/v3/custom_fields/10", title: "Effort Points" } },
};

// fixture: live-capture 2026-12-10 (get_custom_field)
const FIELD_6 = {
  id: 6, name: "Bug Type", fieldFormat: "list", isRequired: true, isMultiValue: false,
  createdAt: "2025-08-27T10:30:08.219Z", updatedAt: "2026-10-27T06:08:14.444Z",
  _links: { self: { href: "/api/v3/custom_fields/6", title: "Bug Type" } },
};

// fixture: spec-example (get_custom_field): CustomFieldModel example
const FIELD_42 = {
  id: 42, name: "Celestial Body", fieldFormat: "hierarchy", isRequired: false,
  isMultiValue: false, createdAt: "2026-07-20T13:37:00Z", updatedAt: "2026-07-20T20:13:37Z",
  _links: { self: { href: "/api/v3/custom_fields/42", title: "Celestial Body" } },
};

// fixture: spec-example (get_custom_field_items): HierarchyItemCollectionResponse
const ITEMS_42 = {
  _type: "Collection", total: 3, count: 3,
  _embedded: {
    elements: [
      {
        _type: "HierarchyItem", id: 1337, label: null, short: null, weight: null,
        formattedWeight: null, depth: 0,
        _links: {
          self: { href: "/api/v3/custom_field_items/1337" },
          branch: { href: "/api/v3/custom_field_items/1337/branch" },
          children: [
            { href: "/api/v3/custom_field_items/1338", name: "Stormtroopers" },
            { href: "/api/v3/custom_field_items/1339", name: "Dark Troopers" },
          ],
        },
      },
      {
        _type: "HierarchyItem", id: 1338, label: "Stormtroopers", short: "ST", weight: null,
        formattedWeight: null, depth: 1,
        _links: {
          self: { href: "/api/v3/custom_field_items/1338", name: "Stormtroopers" },
          parent: { href: "/api/v3/custom_field_items/1337", name: "Imperial Troopers" },
          branch: { href: "/api/v3/custom_field_items/1338/branch" },
          children: [
            { href: "/api/v3/custom_field_items/1340", name: "ST-377" },
            { href: "/api/v3/custom_field_items/1341", name: "ST-422" },
          ],
        },
      },
      {
        _type: "HierarchyItem", id: 1340, label: "ST-377", short: null, weight: null,
        formattedWeight: null, depth: 2,
        _links: {
          self: { href: "/api/v3/custom_field_items/1340" },
          branch: { href: "/api/v3/custom_field_items/1340/branch" },
          children: [],
        },
      },
    ],
  },
  _links: { self: { href: "/api/v3/custom_field/42/items" } },
};

// fixture: spec-example (get_custom_field_item): HierarchyItemResponse
const ITEM_1338 = {
  _type: "HierarchyItem", id: 1338, label: "Stormtroopers", short: "ST", weight: null,
  formattedWeight: null, depth: 1,
  _links: {
    self: { href: "/api/v3/custom_field_items/1338", name: "Stormtroopers" },
    parent: { href: "/api/v3/custom_field_items/1337", name: null },
    branch: { href: "/api/v3/custom_field_items/1338/branch" },
    children: [
      { href: "/api/v3/custom_field_items/1340", name: "ST-377" },
      { href: "/api/v3/custom_field_items/1341", name: "ST-422" },
    ],
  },
};

// fixture: live-capture 2026-12-10 (get_custom_option), value neutralized
const OPTION_4 = {
  _type: "CustomOption", id: 4, value: "Frontend",
  _links: { self: { href: "/api/v3/custom_options/4", title: "Frontend" } },
};

describe("custom-field", () => {
  test("get reads a field by id", async () => {
    const recorded = installApi([{ path: "/api/v3/custom_fields/10", body: FIELD_10 }]);
    const result = await op([
      "custom-field", "get", "10", "--json", "--fields", "id,name,fieldFormat",
    ]);
    expect(result.stdout).toBe('{"id":10,"name":"Effort Points","fieldFormat":"float"}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/custom_fields/10"]);
  });

  test("get takes the customFieldN key without needing a project", async () => {
    const recorded = installApi([{ path: "/api/v3/custom_fields/6", body: FIELD_6 }]);
    const result = await op(["custom-field", "get", "customField6", "--json", "--fields", "id"]);
    expect(result.stdout).toBe('{"id":6}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/custom_fields/6"]);
  });

  test("get resolves a name in the project's vocabulary, once per field", async () => {
    const recorded = installApi([{ path: "/api/v3/custom_fields/10", body: FIELD_10 }]);
    const result = await op(
      ["custom-field", "get", "Effort Points", "--json", "--fields", "id"],
      { project: PROJECT, metadata: METADATA_WITH_FIELDS },
    );
    expect(result.stdout).toBe('{"id":10}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/custom_fields/10"]);
  });

  test("a field name without a project is refused before any traffic", async () => {
    const recorded = installApi([]);
    const result = await op(["custom-field", "get", "Effort Points"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain("--project");
    expect(recorded).toEqual([]);
  });

  test("an unknown field id is NOT_FOUND naming the field", async () => {
    installApi([{ path: "/api/v3/custom_fields/99", status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["custom-field", "get", "99"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND] custom field 99 not found.");
  });

  test("items lists the hierarchy of a hierarchy field", async () => {
    const recorded = installApi([
      { path: "/api/v3/custom_fields/42", body: FIELD_42 },
      { path: "/api/v3/custom_fields/42/items", body: ITEMS_42 },
    ]);
    const result = await op(["custom-field", "items", "42"]);
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+LABEL\s+SHORT\s+DEPTH$/);
    expect(lines[2]).toMatch(/^1338\s+Stormtroopers\s+ST\s+1$/);
    expect(lines).toHaveLength(4);
    expect(recorded.map((entry) => entry.path)).toEqual([
      "/api/v3/custom_fields/42",
      "/api/v3/custom_fields/42/items",
    ]);
  });

  test("items passes --parent and --depth as query parameters", async () => {
    const recorded = installApi([
      { path: "/api/v3/custom_fields/42", body: FIELD_42 },
      { path: "/api/v3/custom_fields/42/items?parent=1338&depth=1", body: ITEMS_42 },
    ]);
    const result = await op([
      "custom-field", "items", "42", "--parent", "1338", "--depth", "1", "--json", "--fields", "id,label",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)[1]).toEqual({ id: 1338, label: "Stormtroopers" });
    expect(recorded.map((entry) => entry.path)).toEqual([
      "/api/v3/custom_fields/42",
      "/api/v3/custom_fields/42/items?parent=1338&depth=1",
    ]);
  });

  test("items refuses a malformed --depth before any traffic", async () => {
    const recorded = installApi([]);
    const result = await op(["custom-field", "items", "42", "--depth", "deep"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--depth");
    expect(recorded).toEqual([]);
  });

  test("items on a field that is no hierarchy is refused without reading items", async () => {
    const recorded = installApi([{ path: "/api/v3/custom_fields/10", body: FIELD_10 }]);
    const result = await op(["custom-field", "items", "10"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "[USAGE_ERROR] custom field 10 (Effort Points) is a float field; only hierarchy fields have items.",
    );
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/custom_fields/10"]);
  });

  test("a 404 on the items of a hierarchy field is FEATURE_UNAVAILABLE (Enterprise)", async () => {
    installApi([
      { path: "/api/v3/custom_fields/42", body: FIELD_42 },
      { path: "/api/v3/custom_fields/42/items", status: 404, body: NOT_FOUND_BODY },
    ]);
    const result = await op(["custom-field", "items", "42", "--json"]);
    expect(result.exitCode).toBe(9);
    const error = JSON.parse(result.stderr) as { error: Record<string, unknown> };
    expect(error.error).toMatchObject({
      code: "FEATURE_UNAVAILABLE",
      feature: "Hierarchy custom fields",
      edition: "enterprise",
    });
  });

  test("item-get reads one hierarchy item", async () => {
    const recorded = installApi([
      { path: "/api/v3/custom_field_items/1338", body: ITEM_1338 },
    ]);
    const result = await op([
      "custom-field", "item-get", "1338", "--json", "--fields", "id,label,short,parent",
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1338, label: "Stormtroopers", short: "ST", parent: { id: 1337, name: null },
    });
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/custom_field_items/1338"]);
  });

  test("item-branch lists the ancestors from the root to the item", async () => {
    const recorded = installApi([
      { path: "/api/v3/custom_field_items/1340/branch", body: ITEMS_42 },
    ]);
    const result = await op(["custom-field", "item-branch", "1340", "--json", "--fields", "id,depth"]);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 1337, depth: 0 }, { id: 1338, depth: 1 }, { id: 1340, depth: 2 },
    ]);
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/custom_field_items/1340/branch"]);
  });

  // fixture: live-capture 2026-12-10 (get_configuration), availableFeatures trimmed
  const WITH_HIERARCHIES = { _type: "Configuration", availableFeatures: ["baseline_comparison", "custom_field_hierarchies"] };
  const WITHOUT_HIERARCHIES = { _type: "Configuration", availableFeatures: ["baseline_comparison"] };
  // fixture: spec-example (403 Error response)
  const FORBIDDEN_BODY = {
    _type: "Error",
    errorIdentifier: "urn:openproject-org:api:v3:errors:MissingPermission",
    message: "You are not authorized to access this resource.",
  };

  test("item-get: a 404 where the instance lacks hierarchies is FEATURE_UNAVAILABLE", async () => {
    installApi([
      { path: "/api/v3/custom_field_items/9", status: 404, body: NOT_FOUND_BODY },
      { path: "/api/v3/configuration", body: WITHOUT_HIERARCHIES },
    ]);
    const result = await op(["custom-field", "item-get", "9", "--json"]);
    expect(result.exitCode).toBe(9);
    expect((JSON.parse(result.stderr) as { error: Record<string, unknown> }).error).toMatchObject({
      code: "FEATURE_UNAVAILABLE", feature: "Hierarchy custom fields", edition: "enterprise",
    });
  });

  test("item-get: a 404 where the instance offers hierarchies stays NOT_FOUND for the item", async () => {
    installApi([
      { path: "/api/v3/custom_field_items/9", status: 404, body: NOT_FOUND_BODY },
      { path: "/api/v3/configuration", body: WITH_HIERARCHIES },
    ]);
    const result = await op(["custom-field", "item-get", "9"]);
    expect(result.stderr).toContain("[NOT_FOUND] custom field item 9 not found.");
  });

  test("item-branch: a 403 where the instance lacks hierarchies is FEATURE_UNAVAILABLE", async () => {
    installApi([
      { path: "/api/v3/custom_field_items/9/branch", status: 403, body: FORBIDDEN_BODY },
      { path: "/api/v3/configuration", body: WITHOUT_HIERARCHIES },
    ]);
    const result = await op(["custom-field", "item-branch", "9", "--json"]);
    expect(result.exitCode).toBe(9);
    expect((JSON.parse(result.stderr) as { error: Record<string, unknown> }).error).toMatchObject({
      code: "FEATURE_UNAVAILABLE", status: 403,
    });
  });

  test("items: a 403 on a hierarchy field is FEATURE_UNAVAILABLE where the instance lacks hierarchies", async () => {
    installApi([
      { path: "/api/v3/custom_fields/42", body: FIELD_42 },
      { path: "/api/v3/custom_fields/42/items", status: 403, body: FORBIDDEN_BODY },
      { path: "/api/v3/configuration", body: WITHOUT_HIERARCHIES },
    ]);
    const result = await op(["custom-field", "items", "42", "--json"]);
    expect(result.exitCode).toBe(9);
  });

  test("items: a 403 where the instance offers hierarchies stays PERMISSION_DENIED", async () => {
    installApi([
      { path: "/api/v3/custom_fields/42", body: FIELD_42 },
      { path: "/api/v3/custom_fields/42/items", status: 403, body: FORBIDDEN_BODY },
      { path: "/api/v3/configuration", body: WITH_HIERARCHIES },
    ]);
    const result = await op(["custom-field", "items", "42"]);
    expect(result.stderr).toContain("[PERMISSION_DENIED]");
  });

  test("item-get refuses a reference that is not an id", async () => {
    const recorded = installApi([]);
    const result = await op(["custom-field", "item-get", "Stormtroopers"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('custom field item "Stormtroopers" is not an id.');
    expect(recorded).toEqual([]);
  });

  test("option-get reads one option of a list field", async () => {
    const recorded = installApi([{ path: "/api/v3/custom_options/4", body: OPTION_4 }]);
    const result = await op(["custom-field", "option-get", "4", "--json"]);
    expect(result.stdout).toBe('{"id":4,"value":"Frontend"}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/custom_options/4"]);
  });

  test("an unknown option is NOT_FOUND naming the option", async () => {
    installApi([{ path: "/api/v3/custom_options/9", status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["custom-field", "option-get", "9"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND] custom option 9 not found.");
  });
});

/** One help text as the instance sends it; captions and texts neutralized. */
function helpText(id: number, attribute: string, caption: string): Record<string, unknown> {
  return {
    _type: "HelpText", id, attribute, attributeFieldName: caption, caption, scope: "WorkPackage",
    helpText: {
      format: "markdown", raw: `How to fill ${caption}`, html: `<p class="op-uc-p">How to fill ${caption}</p>`,
    },
    _links: {
      attachments: { href: `/api/v3/help_texts/${String(id)}/attachments` },
      addAttachment: { href: `/api/v3/help_texts/${String(id)}/attachments`, method: "post" },
      self: { href: `/api/v3/help_texts/${String(id)}` },
    },
  };
}

// fixture: live-capture 2026-12-10 (list_help_texts), three of six, captions neutralized
const HELP_TEXTS = {
  _type: "Collection", total: 3, count: 3,
  _embedded: {
    elements: [
      helpText(1, "customField10", "Accountable"),
      helpText(2, "customField23", "Accountable"),
      helpText(3, "customField9", "Verifier"),
    ],
  },
  _links: { self: { href: "/api/v3/help_texts" } },
};

describe("help-text", () => {
  test("list shows every help text in one read", async () => {
    const recorded = installApi([{ path: "/api/v3/help_texts", body: HELP_TEXTS }]);
    const result = await op(["help-text", "list"]);
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+ATTRIBUTE\s+CAPTION\s+SCOPE$/);
    expect(lines[3]).toMatch(/^3\s+customField9\s+Verifier\s+WorkPackage$/);
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/help_texts"]);
  });

  test("get reads a help text by id", async () => {
    const recorded = installApi([{ path: "/api/v3/help_texts/3", body: helpText(3, "customField9", "Verifier") }]);
    const result = await op(["help-text", "get", "3", "--json", "--fields", "id,attribute,caption"]);
    expect(result.stdout).toBe('{"id":3,"attribute":"customField9","caption":"Verifier"}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/help_texts/3"]);
  });

  test("get finds a help text by the attribute it explains", async () => {
    const recorded = installApi([{ path: "/api/v3/help_texts", body: HELP_TEXTS }]);
    const result = await op(["help-text", "get", "customField23", "--json", "--fields", "id"]);
    expect(result.stdout).toBe('{"id":2}\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/help_texts"]);
  });

  test("get finds a help text by its exact caption", async () => {
    installApi([{ path: "/api/v3/help_texts", body: HELP_TEXTS }]);
    const result = await op(["help-text", "get", "Verifier", "--json", "--fields", "id"]);
    expect(result.stdout).toBe('{"id":3}\n');
  });

  test("a caption shared by two help texts is ambiguous and lists both", async () => {
    installApi([{ path: "/api/v3/help_texts", body: HELP_TEXTS }]);
    const result = await op(["help-text", "get", "Accountable"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      'help text "Accountable" is ambiguous. Candidates: 1 (customField10), 2 (customField23).',
    );
  });

  test("an unknown reference names the closest captions and attributes", async () => {
    installApi([{ path: "/api/v3/help_texts", body: HELP_TEXTS }]);
    const result = await op(["help-text", "get", "Verifer"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('help text "Verifer" not found. Valid values, closest first: Verifier');
    expect(result.stderr).toContain("op-cli help-text list");
    expect(result.stderr).not.toContain("meta refresh");
  });
});

// fixture: spec-example (get_label)
const LABEL_1 = {
  _links: { self: { href: "/api/v3/labels/1", title: "Bug" } },
  _type: "Label", id: 1, name: "Bug",
  createdAt: "2014-08-29T12:40:53.373Z", updatedAt: "2014-08-29T12:40:53.373Z",
};

// fixture: spec-example (list_all_labels): LabelCollection
const LABELS = {
  _embedded: {
    elements: [
      LABEL_1,
      {
        _links: { self: { href: "/api/v3/labels/2", title: "Frontend" } },
        _type: "Label", id: 2, name: "Frontend",
        createdAt: "2014-08-29T12:41:12.552Z", updatedAt: "2014-08-29T12:41:12.552Z",
      },
      {
        _links: { self: { href: "/api/v3/labels/3", title: "Urgent" } },
        _type: "Label", id: 3, name: "Urgent",
        createdAt: "2014-08-29T12:42:03.128Z", updatedAt: "2014-08-29T12:42:03.128Z",
      },
    ],
  },
  _links: { self: { href: "/api/v3/labels?filters=%5B%5D&offset=1&pageSize=20" } },
  _type: "Collection", count: 3, total: 3, pageSize: 20, offset: 1,
};

// fixture: live-capture 2026-12-10 (list_labels_by_workspace): no label exists
const NO_LABELS = {
  _type: "Collection", total: 0, count: 0, pageSize: 100, offset: 1,
  _embedded: { elements: [] },
  _links: { self: { href: "/api/v3/workspaces/12/labels?filters=%5B%5D&offset=1&pageSize=100" } },
};

/** `name ~ "<text>"`, the contains filter a label name lookup sends. */
function nameContains(text: string): string {
  return `/api/v3/labels?filters=%5B%7B%22name%22%3A%7B%22operator%22%3A%22~%22%2C%22values%22%3A%5B%22${text}%22%5D%7D%7D%5D&pageSize=100`;
}

describe("label", () => {
  test("list reads the instance-wide labels", async () => {
    const recorded = installApi([{ path: "/api/v3/labels?pageSize=100", body: LABELS }]);
    const result = await op(["label", "list"]);
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME$/);
    expect(lines[1]).toMatch(/^1\s+Bug$/);
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/labels?pageSize=100"]);
  });

  test("a profile default project does not scope the list", async () => {
    const recorded = installApi([{ path: "/api/v3/labels?pageSize=100", body: LABELS }]);
    const result = await op(["label", "list", "--json", "--fields", "id"], { project: PROJECT });
    expect(result.stdout).toBe('[{"id":1},{"id":2},{"id":3}]\n');
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/labels?pageSize=100"]);
  });

  test("an explicit --project lists in that project's relevance order", async () => {
    const recorded = installApi([
      { path: "/api/v3/workspaces/12/labels?pageSize=100", body: NO_LABELS },
    ]);
    const result = await op(["label", "list", "--project", "12", "--json"]);
    expect(result).toEqual({ exitCode: 0, stdout: "[]\n", stderr: "" });
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/workspaces/12/labels?pageSize=100"]);
  });

  test("a 404 below an existing --project is FEATURE_UNAVAILABLE", async () => {
    installApi([
      { path: "/api/v3/workspaces/12/labels?pageSize=100", status: 404, body: NOT_FOUND_BODY },
      { path: "/api/v3/projects/12", body: { _type: "Project", id: 12, identifier: "test-project", name: "Test Project" } },
    ]);
    const result = await op(["label", "list", "--project", "12"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE] The instance does not offer Labels");
  });

  test("a 404 below a --project that does not exist stays NOT_FOUND", async () => {
    installApi([
      { path: "/api/v3/workspaces/99/labels?pageSize=100", status: 404, body: NOT_FOUND_BODY },
      { path: "/api/v3/projects/99", status: 404, body: NOT_FOUND_BODY },
    ]);
    const result = await op(["label", "list", "--project", "99"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND]");
  });

  test("--project by identifier resolves the project before listing in its order", async () => {
    const recorded = installApi([
      { path: "/api/v3/projects?pageSize=100", body: { _type: "Collection", total: 1, count: 1, _embedded: { elements: [
        { _type: "Project", id: 12, identifier: "test-project", name: "Test Project", _links: { self: { href: "/api/v3/projects/12" } } },
      ] } } },
      { path: "/api/v3/workspaces/12/labels?pageSize=100", body: NO_LABELS },
    ]);
    const result = await op(["label", "list", "--project", "test-project", "--json"]);
    expect(result).toEqual({ exitCode: 0, stdout: "[]\n", stderr: "" });
    expect(recorded.filter((entry) => entry.path.includes("/labels"))).toHaveLength(1);
  });

  test("an instance without labels is FEATURE_UNAVAILABLE", async () => {
    installApi([{ path: "/api/v3/labels?pageSize=100", status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["label", "list"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE] The instance does not offer Labels");
  });

  test("get reads a label by id", async () => {
    const recorded = installApi([{ path: "/api/v3/labels/1", body: LABEL_1 }]);
    const result = await op(["label", "get", "1", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1, name: "Bug", createdAt: "2014-08-29T12:40:53.373Z", updatedAt: "2014-08-29T12:40:53.373Z",
    });
    expect(recorded.map((entry) => entry.path)).toEqual(["/api/v3/labels/1"]);
  });

  test("get finds a label by its exact name through the name filter", async () => {
    const recorded = installApi([{ path: nameContains("Bug"), body: { ...LABELS, total: 1, count: 1, _embedded: { elements: [LABEL_1] } } }]);
    const result = await op(["label", "get", "Bug", "--json", "--fields", "id"]);
    expect(result.stdout).toBe('{"id":1}\n');
    expect(recorded.map((entry) => entry.path)).toEqual([nameContains("Bug")]);
  });

  test("get matches the name exactly and names the close ones", async () => {
    installApi([{ path: nameContains("bug"), body: { ...LABELS, total: 1, count: 1, _embedded: { elements: [LABEL_1] } } }]);
    const result = await op(["label", "get", "bug"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('label "bug" not found. Valid values, closest first: Bug.');
    expect(result.stderr).toContain("op-cli label list");
    expect(result.stderr).not.toContain("meta refresh");
  });

  test("an unknown label id is NOT_FOUND naming the label", async () => {
    installApi([{ path: "/api/v3/labels/9", status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["label", "get", "9"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND] label 9 not found.");
  });

  test("create posts the name and shows the new label", async () => {
    const recorded = installApi([
      { method: "POST", path: "/api/v3/labels", status: 201, body: LABEL_1 },
    ]);
    const result = await op(["label", "create", "Bug", "--json", "--fields", "id,name"]);
    expect(result).toEqual({ exitCode: 0, stdout: '{"id":1,"name":"Bug"}\n', stderr: "" });
    expect(recorded).toEqual([{ method: "POST", path: "/api/v3/labels", body: '{"name":"Bug"}' }]);
  });

  test("create reports an existing label the instance matched instead of creating one", async () => {
    installApi([{ method: "POST", path: "/api/v3/labels", status: 200, body: LABEL_1 }]);
    const result = await op(["label", "create", "bug", "--json", "--fields", "id"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('{"id":1}\n');
    expect(result.stderr).toBe(
      'label 1 "Bug" already exists and matches "bug" (case ignored); nothing was created.\n',
    );
  });

  test("create refuses a blank name before any traffic", async () => {
    const recorded = installApi([]);
    const result = await op(["label", "create", "  "]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(recorded).toEqual([]);
  });

  test("a bad --fields after a create says the label was created", async () => {
    installApi([{ method: "POST", path: "/api/v3/labels", status: 201, body: LABEL_1 }]);
    const result = await op(["label", "create", "Bug", "--fields", "nope"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("label 1 was created; field \"nope\"");
  });

  test("a create that ends in a 5xx has an unknown outcome and is not retried", async () => {
    const recorded = installApi([{ method: "POST", path: "/api/v3/labels", status: 503 }]);
    const result = await op(["label", "create", "Bug"]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("op-cli label get Bug");
    expect(recorded).toHaveLength(1);
  });
});
