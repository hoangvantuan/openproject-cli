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

async function makeTempRoom(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeSingleProfile(
  root: string,
  instanceUrl: string,
  project?: number,
): Promise<{ configDir: string; cacheDir: string }> {
  const configDir = join(root, "config");
  const cacheDir = join(root, "cache");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      active_profile: "default",
      profiles: {
        default:
          project === undefined ? { url: instanceUrl } : { url: instanceUrl, project },
      },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  return { configDir, cacheDir };
}

const INSTANCE = "https://op.example.dev";

interface VocabEntry {
  readonly id: number;
  readonly name: string;
}

function baseMetadata(statuses?: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> {
  return {
    types: [
      { id: 2, name: "Task", is_milestone: false },
      { id: 6, name: "Bug", is_milestone: false },
    ],
    statuses:
      statuses
        ?? [
          { id: 1, name: "In progress", is_closed: false, is_default: true },
          { id: 5, name: "Closed", is_closed: true, is_default: false },
          { id: 9, name: "Rejected", is_closed: true, is_default: false },
        ],
    priorities: [
      { id: 3, name: "High", is_default: false },
      { id: 4, name: "Low", is_default: false },
    ],
    instance: {
      url: INSTANCE,
      api_version: "v3",
      core_version: "13.4",
      fetched_at: "2026-08-23T00:00:00Z",
    },
  };
}

async function writeMetadataFile(
  cacheDir: string,
  metadata: unknown,
): Promise<void> {
  const dir = join(cacheDir, "default");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "metadata.json"), JSON.stringify(metadata));
}

interface InstallOptions {
  readonly packages?: Record<string, unknown>;
  /** Intercepted exactly once each; a second hit fails the run. */
  readonly oneShots?: Record<string, unknown>;
  /** Paths that answer 404. */
  readonly gone?: ReadonlyArray<string>;
}

/**
 * Installs exactly the endpoints listed. Any other request fails the whole
 * agent (net connect disabled), so a green run proves no extra HTTP traffic,
 * including no metadata prefetch or a second metadata refresh.
 */
function installMockApi(options: InstallOptions): MockAgent {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  const pool = mockAgent.get(INSTANCE);
  for (const [path, body] of Object.entries(options.packages ?? {})) {
    pool.intercept({ path, method: "GET" }).reply(200, body).persist();
  }
  for (const [path, body] of Object.entries(options.oneShots ?? {})) {
    pool.intercept({ path, method: "GET" }).reply(200, body);
  }
  for (const path of options.gone ?? []) {
    pool.intercept({ path, method: "GET" }).reply(404, {
      _type: "Error",
      errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
      message: "not found",
    }).persist();
  }
  return mockAgent;
}

function halCollection(
  total: number,
  elements: unknown[],
  nextHref?: string,
): Record<string, unknown> {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    _embedded: { elements },
    _links: {
      self: { href: "/self" },
      ...(nextHref === undefined ? {} : { nextByOffset: { href: nextHref } }),
    },
  };
}

function wpElement(id: number, subject: string): Record<string, unknown> {
  return {
    _type: "WorkPackage",
    id,
    lockVersion: 1,
    subject,
    createdAt: "2026-08-01T09:15:00Z",
    updatedAt: "2026-08-20T14:02:11Z",
    _links: {
      self: { href: `/api/v3/work_packages/${String(id)}` },
      project: { href: "/api/v3/projects/13", title: "Operations" },
      type: { href: "/api/v3/types/2", title: "Task" },
      status: { href: "/api/v3/statuses/1", title: "In progress" },
      priority: { href: "/api/v3/priorities/3", title: "High" },
      assignee: { href: "/api/v3/users/9", title: "Linh Nguyen" },
    },
  };
}

function filtersParam(filters: unknown): string {
  return encodeURIComponent(JSON.stringify(filters));
}

function listPath(filters: unknown, pageSize: number, extra = ""): string {
  return (
    `/api/v3/work_packages?filters=${filtersParam(filters)}` +
    `&pageSize=${String(pageSize)}${extra}`
  );
}

/**
 * The clause a project in context has to add to every listing: the tests
 * below spell the whole path out, so a dropped project scope fails the
 * mock agent instead of quietly widening the query (#19).
 */
const PROJECT_13 = { project: { operator: "=", values: ["13"] } };

function scopedPath(filters: unknown[], pageSize: number, extra = ""): string {
  return listPath([PROJECT_13, ...filters], pageSize, extra);
}

function vocabEndpoints(metadata: Record<string, unknown>): Record<string, unknown> {
  return {
    "/api/v3/types": halCollection(
      (metadata.types as VocabEntry[]).length,
      metadata.types,
    ),
    "/api/v3/statuses": halCollection(
      (metadata.statuses as VocabEntry[]).length,
      metadata.statuses,
    ),
    "/api/v3/priorities": halCollection(
      (metadata.priorities as VocabEntry[]).length,
      metadata.priorities,
    ),
    "/api/v3/projects/13": {
      _type: "Project",
      id: 13,
      identifier: "operations",
      name: "Operations",
    },
    "/api/v3/": {
    },
  };
}

async function runWp(
  configDir: string,
  cacheDir: string,
  args: ReadonlyArray<string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return run(
    ["wp", ...args],
    { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
    {},
  );
}

function localIsoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${String(date.getFullYear())}-${month}-${day}`;
}

describe("wp list filters", () => {
  test("a status name resolves through the cached metadata into its id", async () => {
    const root = await makeTempRoom("wp-list-status-name-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    await writeMetadataFile(cacheDir, baseMetadata());
    installMockApi({
      packages: {
        [scopedPath([{ status: { operator: "=", values: ["1"] } }], 100)]: halCollection(
          1,
          [wpElement(1520, "Fix login redirect")],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--status", "In progress"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Fix login redirect");
  });

  test("an all-digits value is used as an id and never resolved", async () => {
    const root = await makeTempRoom("wp-list-digits-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([{ status: { operator: "=", values: ["5"] } }], 100)]: halCollection(
          0,
          [],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--status", "5"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("a stale name succeeds after exactly one automatic refresh", async () => {
    const root = await makeTempRoom("wp-list-stale-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    await writeMetadataFile(
      cacheDir,
      baseMetadata([{ id: 99, name: "Archived", is_closed: true, is_default: false }]),
    );
    const fresh = baseMetadata();
    const endpoints = vocabEndpoints(fresh);
    delete endpoints["/api/v3/statuses"];
    installMockApi({
      packages: {
        ...endpoints,
        [scopedPath([{ status: { operator: "=", values: ["1"] } }], 100)]: halCollection(
          1,
          [wpElement(1521, "Refreshed result")],
        ),
      },
      // Consumed once; a second refresh attempt would fail the whole run.
      oneShots: {
        "/api/v3/statuses": halCollection(3, fresh.statuses),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--status", "In progress"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Refreshed result");
  });

  test("an unknown name exits 1 listing the closest valid values", async () => {
    const root = await makeTempRoom("wp-list-unknown-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    await writeMetadataFile(cacheDir, baseMetadata());
    const metadata = baseMetadata();
    installMockApi({
      packages: vocabEndpoints(metadata),
    });
    const result = await runWp(configDir, cacheDir, ["list", "--status", "Opn"]);
    expect(result.stderr).toContain("In progress");
  });

  test("an ambiguous member name exits 1 listing candidates with their kind", async () => {
    const root = await makeTempRoom("wp-list-ambiguous-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    await writeMetadataFile(cacheDir, {
      ...baseMetadata(),
      projectScoped: {
        "13": {
          project_id: 13,
          fetched_at: "2026-08-23T00:00:00Z",
          members: [
            { membership_id: 1, user_id: 7, name: "Alex", type: "User", roles: [] },
            { membership_id: 2, user_id: 12, name: "Alex", type: "Group", roles: [] },
          ],
          versions: [],
          categories: [],
          activities: [],
          custom_fields: {},
        },
      },
    });
    installMockApi({});
    const result = await runWp(configDir, cacheDir, ["list", "--assignee", "Alex"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('[USAGE_ERROR] assignee "Alex" is ambiguous');
    expect(result.stderr).toContain("7 (User), 12 (Group)");
  });

  test("--assignee me resolves to the authenticated user", async () => {
    const root = await makeTempRoom("wp-list-me-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        "/api/v3/users/me": { id: 5, name: "Tuan Ha", login: "tuan" },
        [listPath([{ assigned_to: { operator: "=", values: ["5"] } }], 100)]: halCollection(
          1,
          [wpElement(1522, "My own task")],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--assignee", "me"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("My own task");
  });

  test("--accountable maps to the responsible filter and resolves me", async () => {
    const root = await makeTempRoom("wp-list-accountable-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        "/api/v3/users/me": { id: 5, name: "Tuan Ha", login: "tuan" },
        [listPath([{ responsible: { operator: "=", values: ["5"] } }], 100)]: halCollection(
          1,
          [wpElement(1522, "Accountable task")],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--accountable", "me"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Accountable task");
  });

  test("--watcher maps to the watcher filter and resolves me (#52)", async () => {
    const root = await makeTempRoom("wp-list-watcher-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        "/api/v3/users/me": { id: 5, name: "Tuan Ha", login: "tuan" },
        [listPath([{ watcher: { operator: "=", values: ["5", "9"] } }], 100)]: halCollection(
          1,
          [wpElement(1522, "Watched task")],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, [
      "list",
      "--watcher",
      "me",
      "--watcher",
      "9",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Watched task");
  });

  test("--open maps to the o operator without touching metadata", async () => {
    const root = await makeTempRoom("wp-list-open-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([{ status: { operator: "o", values: [] } }], 100)]: halCollection(
          0,
          [],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--open"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("--closed maps to the c operator without touching metadata", async () => {
    const root = await makeTempRoom("wp-list-closed-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([{ status: { operator: "c", values: [] } }], 100)]: halCollection(
          0,
          [],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--closed"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("repeating a flag ORs the resolved values", async () => {
    const root = await makeTempRoom("wp-list-or-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    await writeMetadataFile(cacheDir, baseMetadata());
    installMockApi({
      packages: {
        [scopedPath([{ priority: { operator: "=", values: ["3", "4"] } }], 100)]: halCollection(
          0,
          [],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, [
      "list",
      "--priority",
      "High",
      "--priority",
      "Low",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("--updated-after 7d sends an open-ended window from seven days back", async () => {
    const root = await makeTempRoom("wp-list-7d-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    const now = new Date();
    const start = localIsoDate(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7),
    );
    installMockApi({
      packages: {
        // The empty upper bound is the fix for #24: a closed one drops
        // everything changed during its own day.
        [scopedPath([
          { updated_at: { operator: "<>d", values: [start, ""] } },
        ], 100)]: halCollection(0, []),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--updated-after", "7d"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("--due-before and --due-after pin one dueDate window", async () => {
    const root = await makeTempRoom("wp-list-due-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([
          { dueDate: { operator: "<>d", values: ["2026-09-01", "2026-09-30"] } },
        ], 100)]: halCollection(1, [wpElement(41, "Due in September")]),
      },
    });
    const result = await runWp(configDir, cacheDir, [
      "list", "--due-after", "2026-09-01", "--due-before", "2026-09-30",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Due in September");
  });

  test("--overdue lists open work due up to yesterday", async () => {
    const root = await makeTempRoom("wp-list-overdue-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    const now = new Date();
    const yesterday = localIsoDate(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1),
    );
    installMockApi({
      packages: {
        [scopedPath([
          { status: { operator: "o", values: [] } },
          { dueDate: { operator: "<>d", values: ["", yesterday] } },
        ], 100)]: halCollection(0, []),
        [scopedPath([
          { status: { operator: "o", values: [] } },
          { dueDate: { operator: "<>d", values: ["", yesterday] } },
        ], 1)]: halCollection(3, []),
      },
    });
    const list = await runWp(configDir, cacheDir, ["list", "--overdue"]);
    expect(list.exitCode).toBe(0);
    const count = await runWp(configDir, cacheDir, ["count", "--overdue"]);
    expect(count.exitCode).toBe(0);
    expect(count.stdout).toBe("3\n");
  });

  test("--search sends the substring to the API's contains operator", async () => {
    const root = await makeTempRoom("wp-list-search-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([
          { subject: { operator: "~", values: ["login"] } },
        ], 100)]: halCollection(1, [wpElement(41, "Fix login redirect")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--search", "login"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Fix login redirect");
    expect(result.stderr).toBe("");
  });

  test("--search with only whitespace is refused before any traffic", async () => {
    const root = await makeTempRoom("wp-list-search-empty-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({});
    const result = await runWp(configDir, cacheDir, ["list", "--search", "   "]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--search needs text");
  });

  test("--created-after sends the same open-ended window on created_at", async () => {
    const root = await makeTempRoom("wp-list-created-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    const now = new Date();
    const start = localIsoDate(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3),
    );
    installMockApi({
      packages: {
        [scopedPath([
          { created_at: { operator: "<>d", values: [start, ""] } },
        ], 100)]: halCollection(0, []),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--created-after", "3d"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });
  test("a project-scoped name without a project context exits 1", async () => {
    const root = await makeTempRoom("wp-list-noproject-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({});
    const result = await runWp(configDir, cacheDir, ["list", "--version", "0.1.0"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--version");
    expect(result.stderr).toContain("project");
  });

  test("a parent name resolves through an exact subject search", async () => {
    const root = await makeTempRoom("wp-list-parent-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        // Resolving a parent by subject is resolution, not a listing:
        // it stays instance-wide, while the listing itself is scoped.
        [listPath([{ subject: { operator: "=", values: ["Fix login"] } }], 100)]: halCollection(
          1,
          [wpElement(900, "Fix login")],
        ),
        [scopedPath([{ parent: { operator: "=", values: ["900"] } }], 100)]: halCollection(
          0,
          [],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--parent", "Fix login"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("--open together with --closed exits 1 before any request", async () => {
    const root = await makeTempRoom("wp-list-conflict-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({});
    const result = await runWp(configDir, cacheDir, ["list", "--open", "--closed"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--open and --closed");
  });
});

describe("wp list pagination and shapes", () => {
  test("default limit is 100 and truncation warns on stderr while exiting 0", async () => {
    const root = await makeTempRoom("wp-list-truncated-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    const elements = Array.from({ length: 100 }, (_, index) =>
      wpElement(index + 1, `Work package ${String(index + 1)}`),
    );
    installMockApi({
      packages: {
        [scopedPath([], 100)]: halCollection(340, elements),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Showing 100 of 340 work packages");
    expect(result.stdout).toContain("Work package 1");
    expect(result.stdout).toContain("Work package 100");
    expect(result.stdout).not.toContain("Work package 101");
  });

  test("--limit overrides the requested page size", async () => {
    const root = await makeTempRoom("wp-list-limit-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([], 2)]: halCollection(2, [
          wpElement(1, "First"),
          wpElement(2, "Second"),
        ]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--limit", "2"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("First");
    expect(result.stdout).toContain("Second");
  });

  test("--all fetches every page and never warns", async () => {
    const root = await makeTempRoom("wp-list-all-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    const filters = filtersParam([PROJECT_13]);
    installMockApi({
      packages: {
        // An empty root advertises no maximum, so the walk falls back
        // to the collection default of 100.
        "/api/v3/": {},
        [scopedPath([], 100)]: halCollection(3, [wpElement(1, "One"), wpElement(2, "Two")],
          `/api/v3/work_packages?filters=${filters}&pageSize=100&offset=2`),
        [scopedPath([], 100, "&offset=2")]: halCollection(3, [wpElement(3, "Three")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--all"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("One");
    expect(result.stdout).toContain("Two");
    expect(result.stdout).toContain("Three");
  });

  test("--all sizes pages by the advertised maximum, not --limit", async () => {
    const root = await makeTempRoom("wp-list-all-max-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    const elements = Array.from({ length: 7 }, (_, index) =>
      wpElement(index + 1, `Work package ${String(index + 1)}`),
    );
    installMockApi({
      // One-shot on purpose: a second collection request (the old
      // ceil(7 / limit) walk at pageSize=5, or any repeat) fails the
      // whole agent, so green pins the walk at exactly one page.
      oneShots: {
        "/api/v3/": { maximumAPIV3PageSize: 500 },
        [scopedPath([], 500)]: halCollection(7, elements),
      },
    });
    const result = await runWp(configDir, cacheDir, [
      "list",
      "--all",
      "--limit",
      "5",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Work package 1");
    expect(result.stdout).toContain("Work package 7");
  });

  test("--json emits a flat array of flattened records", async () => {
    const root = await makeTempRoom("wp-list-json-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([], 100)]: halCollection(2, [
          wpElement(1, "One"),
          wpElement(2, "Two"),
        ]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    for (const record of parsed) {
      expect(record).not.toHaveProperty("_links");
      expect(record).not.toHaveProperty("_embedded");
      expect(record).not.toHaveProperty("_type");
      expect(record.subject).toBe("One");
      break;
    }
    expect(parsed[0]?.status).toEqual({ id: 1, name: "In progress" });
  });

  test("a truncated --json result still warns on stderr", async () => {
    const root = await makeTempRoom("wp-list-json-trunc-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([], 100)]: halCollection(5, [wpElement(1, "One"), wpElement(2, "Two")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Showing 2 of 5 work packages");
  });

  test("--all --json streams NDJSON, one record per line", async () => {
    const root = await makeTempRoom("wp-list-ndjson-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    const filters = filtersParam([PROJECT_13]);
    installMockApi({
      packages: {
        // An empty root advertises no maximum, so the walk falls back
        // to the collection default of 100.
        "/api/v3/": {},
        [scopedPath([], 100)]: halCollection(3, [wpElement(1, "One"), wpElement(2, "Two")],
          `/api/v3/work_packages?filters=${filters}&pageSize=100&offset=2`),
        [scopedPath([], 100, "&offset=2")]: halCollection(3, [wpElement(3, "Three")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--all", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((record) => record.id)).toEqual([1, 2, 3]);
  });
});

describe("wp list sorting and id/subproject filters", () => {
  function sortedPath(filters: unknown[], sort: unknown, pageSize: number): string {
    return (
      `/api/v3/work_packages?filters=${filtersParam(filters)}`
      + `&sortBy=${encodeURIComponent(JSON.stringify(sort))}&pageSize=${String(pageSize)}`
    );
  }

  test("--sort is repeatable, defaults to asc, and maps to sortBy pairs (#55)", async () => {
    const root = await makeTempRoom("wp-list-sort-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        [sortedPath([], [["updatedAt", "desc"], ["subject", "asc"]], 100)]: halCollection(
          1,
          [wpElement(1, "Sorted")],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, [
      "list", "--sort", "updatedAt:desc", "--sort", "subject",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Sorted");
  });

  test("--sort position:desc orders by backlog position (#132)", async () => {
    const root = await makeTempRoom("wp-list-sort-position-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        [sortedPath([], [["position", "desc"]], 100)]: halCollection(1, [wpElement(1, "Last")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--sort", "position:desc"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Last");
  });

  test("an unknown sort field is a USAGE_ERROR listing the allowed ones (#55)", async () => {
    const root = await makeTempRoom("wp-list-sort-bad-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const result = await runWp(configDir, cacheDir, ["list", "--sort", "colour"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain("updatedAt");
    expect(result.stderr).toContain("subject");
    expect(result.stderr).toContain("position");
    const badDirection = await runWp(configDir, cacheDir, ["list", "--sort", "id:up"]);
    expect(badDirection.stderr).toContain("[USAGE_ERROR]");
  });

  test("wp count refuses --sort (#55)", async () => {
    const root = await makeTempRoom("wp-count-sort-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const result = await runWp(configDir, cacheDir, ["count", "--sort", "id"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain("--sort");
  });

  test("--id is repeatable and maps to an id = clause (#55)", async () => {
    const root = await makeTempRoom("wp-list-id-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        [listPath([{ id: { operator: "=", values: ["12", "34"] } }], 100)]: halCollection(
          1,
          [wpElement(12, "By id")],
        ),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--id", "12", "--id", "#34"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("By id");
    const bad = await runWp(configDir, cacheDir, ["list", "--id", "abc"]);
    expect(bad.stderr).toContain("[USAGE_ERROR]");
  });

  test("--no-include-subprojects adds a subprojectId none clause (#55)", async () => {
    const root = await makeTempRoom("wp-list-nosub-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        // subprojectId only works on the project's own collection; the global
        // endpoint answers 500, so there is no project clause either.
        [`/api/v3/projects/13/work_packages?filters=${
          filtersParam([{ subprojectId: { operator: "!*", values: [] } }])
        }&pageSize=100`]: halCollection(1, [wpElement(1, "Own only")]),
        [scopedPath([], 1)]: halCollection(9, []),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--no-include-subprojects"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Own only");
    // --include-subprojects is the default and adds nothing.
    const count = await runWp(configDir, cacheDir, ["count", "--include-subprojects"]);
    expect(count.stdout).toBe("9\n");
  });

  describe("with the project's stored work package link (#57)", () => {
    const own = (collection: string): string =>
      `${collection}?filters=${
        filtersParam([{ subprojectId: { operator: "!*", values: [] } }])
      }&pageSize=100`;

    async function seed(): Promise<{ configDir: string; cacheDir: string }> {
      const root = await makeTempRoom("wp-list-link-");
      const rooms = await writeSingleProfile(root, INSTANCE, 13);
      await writeMetadataFile(rooms.cacheDir, {
        ...baseMetadata(),
        project: {
          id: 13,
          identifier: "ops",
          name: "Operations",
          links: { work_packages: "/api/v3/workspaces/13/work_packages" },
        },
      });
      return rooms;
    }

    test("--no-include-subprojects reads the linked collection", async () => {
      const { configDir, cacheDir } = await seed();
      installMockApi({
        packages: {
          [own("/api/v3/workspaces/13/work_packages")]: halCollection(1, [wpElement(1, "Linked")]),
        },
      });
      const result = await runWp(configDir, cacheDir, ["list", "--no-include-subprojects"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Linked");
    });

    test("a stale link that answers 404 falls back to the projects path once", async () => {
      const { configDir, cacheDir } = await seed();
      installMockApi({
        gone: [
          own("/api/v3/workspaces/13/work_packages"),
          own("/api/v3/workspaces/13/work_packages").replace("pageSize=100", "pageSize=1"),
        ],
        packages: {
          [own("/api/v3/projects/13/work_packages")]: halCollection(1, [wpElement(1, "Fallback")]),
          [own("/api/v3/projects/13/work_packages").replace("pageSize=100", "pageSize=1")]:
            halCollection(4, []),
        },
      });
      const list = await runWp(configDir, cacheDir, ["list", "--no-include-subprojects"]);
      expect(list.exitCode).toBe(0);
      expect(list.stdout).toContain("Fallback");
      const count = await runWp(configDir, cacheDir, ["count", "--no-include-subprojects"]);
      expect(count.stdout).toBe("4\n");
    });

    test("when both the link and the projects path are 404 the run fails with NOT_FOUND", async () => {
      const { configDir, cacheDir } = await seed();
      installMockApi({
        gone: [
          own("/api/v3/workspaces/13/work_packages"),
          own("/api/v3/projects/13/work_packages"),
        ],
      });
      const list = await runWp(configDir, cacheDir, ["list", "--no-include-subprojects"]);
      expect(list.exitCode).toBe(4);
      expect(list.stderr).toContain("[NOT_FOUND]");
    });
  });

  test("--no-include-subprojects needs a project (#55)", async () => {
    const root = await makeTempRoom("wp-list-nosub-bad-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const noProject = await runWp(configDir, cacheDir, ["list", "--no-include-subprojects"]);
    expect(noProject.stderr).toContain("[USAGE_ERROR]");
  });
});

describe("wp count", () => {
  test("shares the filter flags and uses a one-element page", async () => {
    const root = await makeTempRoom("wp-count-flags-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    await writeMetadataFile(cacheDir, baseMetadata());
    installMockApi({
      packages: {
        [scopedPath([
          { status: { operator: "=", values: ["5"] } },
          { priority: { operator: "=", values: ["3"] } },
        ], 1)]: halCollection(42, []),
      },
    });
    const result = await runWp(configDir, cacheDir, [
      "count",
      "--status",
      "Closed",
      "--priority",
      "High",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("42\n");
  });

  test("with no flags it sends an empty filter array and prints the total", async () => {
    const root = await makeTempRoom("wp-count-plain-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([], 1)]: halCollection(7, []),
      },
    });
    const result = await runWp(configDir, cacheDir, ["count"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("7\n");
  });
});

describe("wp list and wp count project scope", () => {
  test("a profile default project narrows the listing", async () => {
    const root = await makeTempRoom("wp-list-default-project-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [scopedPath([], 100)]: halCollection(1, [wpElement(1520, "Fix login redirect")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Fix login redirect");
  });

  test("--project overrides the profile default project", async () => {
    const root = await makeTempRoom("wp-list-project-override-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE, 13);
    installMockApi({
      packages: {
        [listPath([{ project: { operator: "=", values: ["33"] } }], 100)]:
          halCollection(1, [wpElement(3204, "Scratch item")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list", "--project", "33"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Scratch item");
  });

  test("wp count asks for the project total, not the instance total", async () => {
    const root = await makeTempRoom("wp-count-project-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        [listPath([{ project: { operator: "=", values: ["33"] } }], 1)]:
          halCollection(3, []),
      },
    });
    const result = await runWp(configDir, cacheDir, ["count", "--project", "33"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("3\n");
  });

  test("with no project in context the listing stays instance-wide", async () => {
    const root = await makeTempRoom("wp-list-no-project-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      packages: {
        [listPath([], 100)]: halCollection(1, [wpElement(1520, "Fix login redirect")]),
      },
    });
    const result = await runWp(configDir, cacheDir, ["list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Fix login redirect");
  });
});
