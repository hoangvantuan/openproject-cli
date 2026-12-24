import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";
import { renderTable } from "../src/output/table.js";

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

interface InstallOptions {
  readonly instanceUrl: string;
  readonly types?: unknown[];
  readonly nextPage?: { readonly path: string; readonly elements: unknown[] };
  readonly statuses?: unknown[];
  readonly priorities?: unknown[];
  /** Every visible project, for --project values given by name (#34). */
  readonly projectsCollection?: unknown[];
  readonly project?: Record<string, unknown>;
  readonly members?: Record<number, unknown[]>;
  readonly versions?: Record<number, unknown[]>;
  readonly categories?: Record<number, unknown[]>;
  /**
   * Sprints and backlog buckets per project (#46). Every project with
   * members answers both, empty unless listed here.
   */
  readonly sprints?: Record<number, unknown[]>;
  readonly buckets?: Record<number, unknown[]>;
  readonly activities?: Record<number, { readonly allowedValues: unknown[] }>;
  readonly projectTypes?: Record<number, unknown[]>;
  readonly schemas?: Record<string, Record<string, unknown>>;
  /**
   * Create-form schemas keyed "<projectId>-<typeId>": the only endpoint
   * that fills a list field's allowed values.
   */
  readonly forms?: Record<string, Record<string, unknown>>;
  /** Projects the instance no longer has: every vocabulary read answers 404. */
  readonly goneProjects?: ReadonlyArray<number>;
}
function membership(
  membershipId: number,
  principal: { readonly kind: string; readonly segment: string; readonly id: number; readonly name: string },
  roles: ReadonlyArray<{ readonly id: number; readonly title: string }>,
): Record<string, unknown> {
  return {
    _type: "Membership",
    id: membershipId,
    _embedded: {
      principal: { _type: principal.kind, id: principal.id, name: principal.name },
    },
    _links: {
      project: { href: "/api/v3/projects/13", title: "Operations" },
      principal: {
        href: `/api/v3/${principal.segment}/${String(principal.id)}`,
        title: principal.name,
      },
      roles: roles.map((role) => ({
        href: `/api/v3/roles/${String(role.id)}`,
        title: role.title,
      })),
    },
  };
}

function projectFilters(projectId: number): string {
  return encodeURIComponent(
    JSON.stringify([{ project: { operator: "=", values: [String(projectId)] } }]),
  );
}


function halCollection(elements: unknown[], nextHref?: string): Record<string, unknown> {
  return {
    _type: "Collection",
    total: elements.length,
    count: elements.length,
    _embedded: { elements },
    _links: {
      self: { href: "/self" },
      ...(nextHref === undefined
        ? {}
        : { nextByOffset: { href: nextHref } }),
    },
  };
}

function installMockApi(options: InstallOptions): MockAgent {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  const pool = mockAgent.get(options.instanceUrl);
  if (options.types !== undefined) {
    pool
      .intercept({ path: "/api/v3/types", method: "GET" })
      .reply(200, halCollection(options.types, options.nextPage?.path))
      .persist();
  }
  if (options.nextPage !== undefined) {
    pool
      .intercept({ path: options.nextPage.path, method: "GET" })
      .reply(200, halCollection(options.nextPage.elements))
      .persist();
  }
  if (options.statuses !== undefined) {
    pool
      .intercept({ path: "/api/v3/statuses", method: "GET" })
      .reply(200, halCollection(options.statuses))
      .persist();
  }
  if (options.priorities !== undefined) {
    pool
      .intercept({ path: "/api/v3/priorities", method: "GET" })
      .reply(200, halCollection(options.priorities))
      .persist();
  }
  pool.intercept({ path: "/api/v3/", method: "GET" }).reply(
    200,
    options.root ?? { _type: "API", apiVersion: "v3", coreVersion: "13.4" },
  ).persist();
  if (options.project !== undefined) {
    pool
      .intercept({ path: `/api/v3/projects/${String(options.project.id)}`, method: "GET" })
      .reply(200, options.project)
      .persist();
  }
  if (options.projectsCollection !== undefined) {
    pool
      .intercept({ path: "/api/v3/projects?pageSize=100", method: "GET" })
      .reply(200, halCollection(options.projectsCollection))
      .persist();
  }
  for (const [projectId, elements] of Object.entries(options.members ?? {})) {
    pool
      .intercept({
        path: `/api/v3/memberships?filters=${projectFilters(Number(projectId))}`,
        method: "GET",
      })
      .reply(200, halCollection(elements))
      .persist();
    for (const [segment, byProject] of [
      ["sprints", options.sprints],
      ["backlog_buckets", options.buckets],
    ] as const) {
      pool
        .intercept({ path: `/api/v3/projects/${projectId}/${segment}`, method: "GET" })
        .reply(200, halCollection(byProject?.[Number(projectId)] ?? []))
        .persist();
    }
  }
  for (const [projectId, elements] of Object.entries(options.versions ?? {})) {
    pool
      .intercept({
        path: `/api/v3/projects/${projectId}/versions`,
        method: "GET",
      })
      .reply(200, halCollection(elements))
      .persist();
  }
  for (const [projectId, elements] of Object.entries(options.categories ?? {})) {
    pool
      .intercept({
        path: `/api/v3/projects/${projectId}/categories`,
        method: "GET",
      })
      .reply(200, halCollection(elements))
      .persist();
  }
  for (const [projectId, form] of Object.entries(options.activities ?? {})) {
    pool
      .intercept({
        path: "/api/v3/time_entries/form",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: (raw: unknown) => {
          try {
            const payload = JSON.parse(String(raw)) as {
              _links?: { project?: { href?: string } };
            };
            return (
              payload._links?.project?.href === `/api/v3/projects/${projectId}`
            );
          } catch {
            return false;
          }
        },
      })
      .reply(200, {
        _type: "Form",
        _links: {
          self: { href: "/api/v3/time_entries/form", method: "post" },
          validate: { href: "/api/v3/time_entries/form", method: "post" },
          commit: { href: "/api/v3/time_entries", method: "post" },
        },
        _embedded: {
          payload: {
            _links: { project: { href: `/api/v3/projects/${projectId}` } },
          },
          schema: {
            _type: "Schema",
            activity: {
              type: "TimeEntriesActivity",
              name: "Time entry activity",
              required: false,
              hasDefault: true,
              writable: true,
              _embedded: { allowedValues: form.allowedValues },
              _links: {
                allowedValues: (
                  form.allowedValues as ReadonlyArray<{
                    id: number;
                    name: string;
                  }>
                ).map((option) => ({
                  href: `/api/v3/time_entries/activities/${String(option.id)}`,
                  title: option.name,
                })),
              },
            },
          },
        },
        validation_errors: {},
      })
      .persist();
  }
  for (const [projectId, elements] of Object.entries(options.projectTypes ?? {})) {
    pool
      .intercept({
        path: `/api/v3/projects/${projectId}/types`,
        method: "GET",
      })
      .reply(200, halCollection(elements))
      .persist();
  }
  for (const projectId of options.goneProjects ?? []) {
    // A deleted project answers 404 on every read of its vocabulary. The
    // memberships read comes first, so that alone decides the outcome; the
    // rest are here so a reordered fetch still fails as a deletion.
    for (const path of [
      `/api/v3/memberships?filters=${projectFilters(projectId)}`,
      `/api/v3/projects/${String(projectId)}/versions`,
      `/api/v3/projects/${String(projectId)}/categories`,
      `/api/v3/projects/${String(projectId)}/types`,
    ]) {
      pool.intercept({ path, method: "GET" }).reply(404, { _type: "Error" }).persist();
    }
  }
  for (const [key, schema] of Object.entries(options.schemas ?? {})) {
    pool
      .intercept({
        path: `/api/v3/work_packages/schemas/${key}`,
        method: "GET",
      })
      .reply(200, schema)
      .persist();
  }
  for (const [key, schema] of Object.entries(options.forms ?? {})) {
    const [projectId, typeId] = key.split("-");
    pool
      .intercept({
        path: `/api/v3/projects/${String(projectId)}/work_packages/form`,
        method: "POST",
        body: (raw: unknown) => {
          try {
            const payload = JSON.parse(String(raw)) as {
              _links?: { type?: { href?: string } };
            };
            return payload._links?.type?.href === `/api/v3/types/${String(typeId)}`;
          } catch {
            return false;
          }
        },
      })
      .reply(200, { _type: "Form", _embedded: { schema } })
      .persist();
  }
  return mockAgent;
}

function taskType(): Record<string, unknown> {
  return {
    _type: "Type",
    id: 2,
    name: "Task",
    color: "#0b8043",
    position: 1,
    isMilestone: false,
    isDefault: true,
  };
}

function milestoneType(): Record<string, unknown> {
  return {
    _type: "Type",
    id: 5,
    name: "Milestone",
    color: null,
    position: 2,
    isMilestone: true,
    isDefault: false,
  };
}

const standardStatuses: Array<Record<string, unknown>> = [
  {
    _type: "Status",
    id: 12,
    name: "In progress",
    color: "#1d78c9",
    position: 1,
    isClosed: false,
    isDefault: true,
  },
  {
    _type: "Status",
    id: 77,
    name: "Rejected",
    color: "#c23b22",
    position: 4,
    isClosed: true,
    isDefault: false,
  },
];

const standardPriorities: Array<Record<string, unknown>> = [
  {
    _type: "Priority",
    id: 8,
    name: "Low",
    color: "#aaaaaa",
    position: 3,
    isDefault: false,
  },
  {
    _type: "Priority",
    id: 3,
    name: "High",
    color: "#cc0000",
    position: 1,
    isDefault: true,
  },
];

function baseInstall(instanceUrl: string): InstallOptions {
  return {
    instanceUrl,
    types: [taskType(), milestoneType()],
    statuses: standardStatuses,
    priorities: standardPriorities,
  };
}

async function readStore(cacheDir: string, leaf: string): Promise<Record<string, unknown>> {
  return JSON.parse(
    await readFile(join(cacheDir, leaf, "metadata.json"), "utf8"),
  ) as Record<string, unknown>;
}

describe("meta vocabulary lookups", () => {
  test("a lookup on an empty store fetches, renders and persists", async () => {
    const root = await makeTempRoom("op-cli-meta-lazy-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    installMockApi(baseInstall("https://op.example"));

    const result = await run(
      ["meta", "types"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result).toEqual({
      stdout:
        "ID  NAME       MILESTONE\n" +
        "5   Milestone  *\n" +
        "2   Task\n",
      stderr: "",
      exitCode: 0,
    });
    const stored = await readStore(cacheDir, "default");
    expect(stored.types).toEqual([
      { id: 5, name: "Milestone", is_milestone: true },
      { id: 2, name: "Task", is_milestone: false },
    ]);
    const raw = await readFile(join(cacheDir, "default", "metadata.json"), "utf8");
    expect(raw).not.toMatch(/position|color|isDefault/);
  });

  test("a second lookup reuses the persisted copy without touching the network", async () => {
    const root = await makeTempRoom("op-cli-meta-reuse-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    const mockAgent = installMockApi(baseInstall("https://op.example"));

    const first = await run(
      ["meta", "types"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );
    const second = await run(
      ["meta", "priorities"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(first.exitCode).toBe(0);
    expect(second).toEqual({
      stdout: "ID  NAME  DEFAULT\n3   High  *\n8   Low\n",
      stderr: "",
      exitCode: 0,
    });
    mockAgent.assertNoPendingInterceptors();
  });

  test("paginated collections are consumed fully via nextByOffset", async () => {
    const root = await makeTempRoom("op-cli-meta-pages-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    installMockApi({
      instanceUrl: "https://op.example",
      types: [taskType()],
      nextPage: {
        path: "/api/v3/types?offset=2",
        elements: [milestoneType(), { ...taskType(), id: 1, name: "Bug", isMilestone: false }],
      },
      statuses: [],
      priorities: [],
    });

    const result = await run(
      ["meta", "types", "--json"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 1, name: "Bug", is_milestone: false },
      { id: 5, name: "Milestone", is_milestone: true },
      { id: 2, name: "Task", is_milestone: false },
    ]);
    const stored = await readStore(cacheDir, "default");
    expect(stored.instance).toEqual({
      url: "https://op.example",
      api_version: "v3",
      core_version: "13.4",
      fetched_at: expect.any(String),
    });
  });

  test("env-only context stores under env-<sha1(url)>", async () => {
    const root = await makeTempRoom("op-cli-meta-env-");
    const cacheDir = join(root, "cache");
    installMockApi({ ...baseInstall("https://ci.example"), instanceUrl: "https://ci.example" });

    const result = await run(
      ["meta", "statuses", "--json"],
      {
        OPENPROJECT_URL: "https://ci.example",
        OPENPROJECT_API_KEY: "ci-key",
        OP_CLI_CACHE_DIR: cacheDir,
      },
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 12, name: "In progress", is_closed: false, is_default: true },
      { id: 77, name: "Rejected", is_closed: true, is_default: false },
    ]);
    const key = `env-${createHash("sha1").update("https://ci.example").digest("hex")}`;
    const stored = await readStore(cacheDir, key);
    expect(stored.statuses).toEqual([
      { id: 12, name: "In progress", is_closed: false, is_default: true },
      { id: 77, name: "Rejected", is_closed: true, is_default: false },
    ]);
  });

  test("--open and --closed filter by the stored closed marker", async () => {
    const root = await makeTempRoom("op-cli-meta-filter-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    installMockApi(baseInstall("https://op.example"));
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const warmup = await run(["meta", "statuses"], env, {});
    const open = await run(["meta", "statuses", "--open", "--json"], env, {});
    const closed = await run(["meta", "statuses", "--closed", "--json"], env, {});

    expect(warmup.exitCode).toBe(0);
    expect(JSON.parse(open.stdout)).toEqual([
      { id: 12, name: "In progress", is_closed: false, is_default: true },
    ]);
    expect(JSON.parse(closed.stdout)).toEqual([
      { id: 77, name: "Rejected", is_closed: true, is_default: false },
    ]);
  });

  test("combining --open and --closed is a usage error", async () => {
    const root = await makeTempRoom("op-cli-meta-filter-bad-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");

    const result = await run(
      ["meta", "statuses", "--open", "--closed"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.exitCode).toBe(1);
  });

  test("the profile project is fetched into the store without extra fields", async () => {
    const root = await makeTempRoom("op-cli-meta-project-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    installMockApi({
      ...baseInstall("https://op.example"),
      project: {
        _type: "Project",
        id: 13,
        identifier: "ops",
        name: "Operations",
        description: "internal tooling",
        active: true,
        public: false,
      },
    });

    await run(
      ["meta", "types"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );
    const result = await run(
      ["meta", "show", "--json"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.exitCode).toBe(0);
    const shown = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(shown.project).toEqual({ id: 13, identifier: "ops", name: "Operations" });
    const raw = await readFile(join(cacheDir, "default", "metadata.json"), "utf8");
    expect(raw).not.toMatch(/description|"public"|active/);
  });
});

describe("meta store management", () => {
  test("meta show on an empty store explains how to fill it", async () => {
    const root = await makeTempRoom("op-cli-meta-show-empty-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");

    const result = await run(
      ["meta", "show"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result).toEqual({
      stdout: "No metadata stored yet.\nRun op-cli meta types to load it.\n",
      stderr: "",
      exitCode: 0,
    });
  });

  test("meta show summarises the stored copy and --json dumps it", async () => {
    const root = await makeTempRoom("op-cli-meta-show-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    installMockApi(baseInstall("https://op.example"));
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    await run(["meta", "types"], env, {});
    const table = await run(["meta", "show"], env, {});
    const json = await run(["meta", "show", "--json"], env, {});

    expect(table.exitCode).toBe(0);
    expect(table.stdout).toContain("instance      https://op.example");
    expect(table.stdout).toMatch(/types\s+2/);
    const shown = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(shown.types).toEqual([
      { id: 5, name: "Milestone", is_milestone: true },
      { id: 2, name: "Task", is_milestone: false },
    ]);
    expect(shown.instance).toEqual({
      url: "https://op.example",
      api_version: "v3",
      core_version: "13.4",
      fetched_at: expect.any(String),
    });
  });

  test("meta show and meta types accept --profile to read another profile's store", async () => {
    const root = await makeTempRoom("op-cli-meta-profile-");
    const configDir = join(root, "config");
    const cacheDir = join(root, "cache");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.json"),
      JSON.stringify({
        default_profile: "default",
        active_profile: "default",
        profiles: {
          default: { url: "https://op.example" },
          staging: { url: "https://staging.example" },
        },
      }),
    );
    await writeFile(
      join(configDir, "credentials.json"),
      JSON.stringify({
        default: { api_key: "secret-key" },
        staging: { api_key: "staging-key" },
      }),
      { mode: 0o600 },
    );
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    // The staging store is filled through the very flag under test.
    installMockApi(baseInstall("https://staging.example"));
    const fetched = await run(
      ["meta", "types", "--json", "--profile", "staging"],
      env,
      {},
    );
    expect(fetched.exitCode).toBe(0);
    expect(JSON.parse(fetched.stdout)).toHaveLength(2);

    const shown = await run(["meta", "show", "--profile", "staging"], env, {});
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toMatch(/profile\s+staging/);
    expect(shown.stdout).toMatch(/instance\s+https:\/\/staging\.example/);

    // The active profile's store stays empty: the flag redirected every read.
    const active = await run(["meta", "show"], env, {});
    expect(active.stdout).toContain("No metadata stored yet.");

    const missing = await run(["meta", "show", "--profile", "ghost"], env, {});
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("[PROFILE_NOT_FOUND]");
  });
  test("deleting the store while idle leaves the CLI fully functional", async () => {
    const root = await makeTempRoom("op-cli-meta-clear-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    const mockAgent = installMockApi(baseInstall("https://op.example"));
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    await run(["meta", "types"], env, {});
    const cleared = await run(["meta", "clear"], env, {});
    installMockApi(baseInstall("https://op.example"));
    await expect(
      stat(join(cacheDir, "default", "metadata.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const emptied = await run(["meta", "show"], env, {});
    const refetched = await run(["meta", "types", "--json"], env, {});

    expect(cleared.stdout).toBe("Cleared stored metadata for profile default.\n");
    expect(emptied.stdout).toContain("No metadata stored yet.");
    expect(refetched.exitCode).toBe(0);
    expect(JSON.parse(refetched.stdout)).toHaveLength(2);
    mockAgent.assertNoPendingInterceptors();
  });

  test("meta refresh prints exactly what changed and saves", async () => {
    const root = await makeTempRoom("op-cli-meta-refresh-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    installMockApi(baseInstall("https://op.example"));
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    await run(["meta", "types"], env, {});
    installMockApi({
      instanceUrl: "https://op.example",
      types: [{ ...taskType(), name: "Ticket" }],
      statuses: [],
      priorities: [...standardPriorities, {
        _type: "Priority",
        id: 9,
        name: "Urgent",
        color: "#000000",
        position: 0,
        isDefault: false,
      }],
      root: { _type: "API", apiVersion: "v3", coreVersion: "13.5" },
    });
    const refresh = await run(["meta", "refresh"], env, {});
    installMockApi({
      instanceUrl: "https://op.example",
      types: [{ ...taskType(), name: "Ticket" }],
      statuses: [],
      priorities: [...standardPriorities, {
        _type: "Priority",
        id: 9,
        name: "Urgent",
        color: "#000000",
        position: 0,
        isDefault: false,
      }],
      root: { _type: "API", apiVersion: "v3", coreVersion: "13.5" },
    });
    const repeat = await run(["meta", "refresh"], env, {});

    expect(refresh.exitCode).toBe(0);
    expect(refresh.stdout).toContain(
      "Refreshing metadata for profile default at https://op.example.",
    );
    expect(refresh.stdout).toContain("types: name: Task -> Ticket (2)");
    expect(refresh.stdout).toContain("statuses: removed In progress (12); removed Rejected (77)");
    expect(refresh.stdout).toContain("priorities: added Urgent (9)");
    expect(refresh.stdout).toContain("instance: core_version: 13.4 -> 13.5");
    expect(refresh.stdout).toContain("Metadata updated.");
    const stored = await readStore(cacheDir, "default");
    expect(stored.priorities).toEqual([
      { id: 3, name: "High", is_default: true },
      { id: 8, name: "Low", is_default: false },
      { id: 9, name: "Urgent", is_default: false },
    ]);
    expect(repeat.stdout).toContain("No changes.");
  });
});

describe("meta failure modes and surface", () => {
  test("an unreachable instance maps to the network exit code", async () => {
    const root = await makeTempRoom("op-cli-meta-network-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://unreachable.example");
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    cleanups.push(async () => {
      await mockAgent.close();
      setGlobalDispatcher(new Agent());
    });
    mockAgent
      .get("https://unreachable.example")
      .intercept({ path: "/api/v3/types", method: "GET" })
      .replyWithError(new Error("connect ECONNREFUSED"));

    const result = await run(
      ["meta", "types"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.stderr).toBe(
      "[NETWORK_ERROR] Could not reach the instance. Hint: check the instance URL and try again.\n",
    );
    expect(result.exitCode).toBe(6);
  });

  test("a failing API answer maps to the catalogued API error", async () => {
    const root = await makeTempRoom("op-cli-meta-api-error-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    cleanups.push(async () => {
      await mockAgent.close();
      setGlobalDispatcher(new Agent());
    });
    // A GET burns its single allowed read retry before the failure lands.
    mockAgent
      .get("https://op.example")
      .intercept({ path: "/api/v3/types", method: "GET" })
      .reply(500, { _type: "Error" });
    mockAgent
      .get("https://op.example")
      .intercept({ path: "/api/v3/types", method: "GET" })
      .reply(500, { _type: "Error" });

    const result = await run(
      ["meta", "types"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.stderr).toBe("[API_ERROR] OpenProject request failed. Hint: try again later.\n");
    expect(result.exitCode).toBe(2);
  });

  test("all eight lookups are declared on the meta group", async () => {
    const root = await makeTempRoom("op-cli-meta-help-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");

    const result = await run(
      ["meta", "--help"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.exitCode).toBe(0);
    for (const name of [
      "types",
      "statuses",
      "priorities",
      "members",
      "versions",
      "categories",
      "fields",
      "activities",
    ]) {
      expect(result.stdout).toContain(name);
    }
  });

});

describe("meta project vocabulary", () => {
  const ada = { kind: "User", segment: "users", id: 5, name: "Ada" };
  const backend = { kind: "Group", segment: "groups", id: 9, name: "Backend" };
  const ghost = {
    kind: "PlaceholderUser",
    segment: "placeholder_users",
    id: 12,
    name: "Ghost Dev",
  };

  function projectRef(): Record<string, unknown> {
    return { _type: "Project", id: 13, identifier: "ops", name: "Operations" };
  }

  test("members carry a discriminator and their roles as id and title", async () => {
    const root = await makeTempRoom("op-cli-meta-members-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: {
        13: [
          membership(1, backend, [{ id: 11, title: "Developer" }]),
          membership(2, ada, [
            { id: 4, title: "Manager" },
            { id: 7, title: "Member" },
          ]),
          membership(3, ghost, [{ id: 7, title: "Member" }]),
        ],
      },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [activityOption(18, "Management", false)] } },
      projectTypes: { 13: [] },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const result = await run(["meta", "members"], env, {});
    const json = await run(["meta", "members", "--json"], env, {});
    expect(result).toEqual({
      stdout:
        "ID  NAME       TYPE         ROLES\n" +
        "5   Ada        User         Manager, Member\n" +
        "9   Backend    Group        Developer\n" +
        "12  Ghost Dev  Placeholder  Member\n",
      stderr: "",
      exitCode: 0,
    });
    expect(JSON.parse(json.stdout)).toEqual([
      {
        membership_id: 2,
        user_id: 5,
        name: "Ada",
        type: "User",
        roles: [
          { id: 4, title: "Manager" },
          { id: 7, title: "Member" },
        ],
      },
      {
        membership_id: 1,
        user_id: 9,
        name: "Backend",
        type: "Group",
        roles: [{ id: 11, title: "Developer" }],
      },
      {
        membership_id: 3,
        user_id: 12,
        name: "Ghost Dev",
        type: "Placeholder",
        roles: [{ id: 7, title: "Member" }],
      },
    ]);
    const raw = await readFile(join(cacheDir, "default", "metadata.json"), "utf8");
    expect(raw).not.toMatch(/href|principal|_links/);
  });

  test("a project-scoped lookup without any project is a usage error", async () => {
    const root = await makeTempRoom("op-cli-meta-noproject-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");

    const result = await run(
      ["meta", "members"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.stderr).toBe(
      "[USAGE_ERROR] the lookup needs a project to read its vocabulary "
        + "from. Hint: pass --project <id> (or --workspace) or set a default project on the "
        + "profile.\n",
    );
    expect(result.exitCode).toBe(1);
  });

  test("--project overrides the lookup context and stores per project", async () => {
    const root = await makeTempRoom("op-cli-meta-perproject-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: {
        13: [membership(1, ada, [{ id: 4, title: "Manager" }])],
        14: [membership(8, backend, [{ id: 11, title: "Developer" }])],
      },
      versions: { 13: [], 14: [] },
      categories: { 13: [], 14: [] },
      activities: { 13: { allowedValues: [] }, 14: { allowedValues: [] } },
      projectTypes: { 13: [], 14: [] },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const first = await run(["meta", "members", "--json", "--project", "13"], env, {});
    const second = await run(["meta", "members", "--json", "--project", "14"], env, {});
    const stored = await readStore(cacheDir, "default");
    const scoped = stored.projectScoped as Record<string, unknown>;

    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(first.stdout)[0].name).toBe("Ada");
    expect(JSON.parse(second.stdout)[0].name).toBe("Backend");
    expect(Object.keys(scoped).sort()).toEqual(["13", "14"]);
  });

  test("--project digit forms validate as ids; names resolve instead", async () => {
    const root = await makeTempRoom("op-cli-meta-projectid-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example");
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    // An id-shaped value that is not a valid id is still usage misuse.
    const zero = await run(["meta", "members", "--project", "0"], env, {});
    expect(zero.stderr).toContain("[USAGE_ERROR]");
    expect(zero.exitCode).toBe(1);

    // Anything else resolves by name: a miss names the project and
    // suggests the close ones instead of a bare usage error (#34).
    installMockApi({
      instanceUrl: "https://op.example",
      projectsCollection: [
        { _type: "Project", id: 13, identifier: "operations", name: "Operations" },
      ],
    });
    const missing = await run(["meta", "members", "--project", "abc"], env, {});
    expect(missing.exitCode).toBe(4);
    expect(missing.stderr).toContain('project "abc" not found');
    expect(missing.stderr).toContain("Operations");
  });

  function versionElement(
    id: number,
    name: string,
    status: string,
  ): Record<string, unknown> {
    return { _type: "Version", id, name, status, sharing: "none" };
  }

  function categoryElement(id: number, name: string): Record<string, unknown> {
    return { _type: "Category", id, name };
  }

  function activityOption(
    id: number,
    name: string,
    isDefault: boolean,
  ): Record<string, unknown> {
    return {
      _type: "TimeEntriesActivity",
      id,
      name,
      position: id,
      default: isDefault,
    };
  }

  // Generated from a schema shape, never a hardcoded customFieldN: the
  // caller decides each field's index and its option list size.
  function schemaWithCustomFields(
    fields: ReadonlyArray<{
      readonly index: number;
      readonly name: string;
      readonly options?: ReadonlyArray<string>;
    }>,
  ): Record<string, unknown> {
    const schema: Record<string, unknown> = {
      _type: "Schema",
      id: { type: "Integer", name: "ID", required: true, writable: false },
      subject: { type: "String", name: "Subject", required: true, writable: true },
    };
    for (const field of fields) {
      const key = `customField${String(field.index)}`;
      schema[key] = {
        type: "CustomField",
        name: field.name,
        required: false,
        hasDefault: false,
        writable: true,
        ...(field.options === undefined
          ? {}
          : {
              _links: {
                allowedValues: field.options.map((title, position) => ({
                  href: `/api/v3/custom_options/${String(position + 1)}`,
                  title,
                })),
              },
            }),
      };
    }
    return schema;
  }

  test("versions carry their status and categories their names", async () => {
    const root = await makeTempRoom("op-cli-meta-vercat-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [] },
      versions: {
        13: [
          versionElement(9, "Sprint 12", "open"),
          versionElement(4, "Sprint 11", "closed"),
          versionElement(2, "Backlog", "locked"),
        ],
      },
      categories: {
        13: [categoryElement(6, "Frontend"), categoryElement(1, "API")],
      },
      activities: {
        13: { allowedValues: [activityOption(18, "Management", false)] },
      },
      projectTypes: { 13: [] },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const versions = await run(["meta", "versions"], env, {});
    const categories = await run(["meta", "categories"], env, {});
    const stored = await readStore(cacheDir, "default");
    const scoped = stored.projectScoped as Record<
      string,
      { versions: unknown[]; categories: unknown[] }
    >;

    expect(versions.stdout).toBe(
      "ID  NAME       STATUS\n" +
        "2   Backlog    locked\n" +
        "4   Sprint 11  closed\n" +
        "9   Sprint 12  open\n",
    );
    expect(categories).toEqual({
      stdout: "ID  NAME\n1   API\n6   Frontend\n",
      stderr: "",
      exitCode: 0,
    });
    expect(scoped["13"]?.versions).toEqual([
      { id: 2, name: "Backlog", status: "locked" },
      { id: 4, name: "Sprint 11", status: "closed" },
      { id: 9, name: "Sprint 12", status: "open" },
    ]);
    expect(scoped["13"]?.categories).toEqual([
      { id: 1, name: "API" },
      { id: 6, name: "Frontend" },
    ]);
  });

  test("activities carry the default marker per project", async () => {
    const root = await makeTempRoom("op-cli-meta-activities-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [], 14: [] },
      versions: { 13: [], 14: [] },
      categories: { 13: [], 14: [] },
      activities: {
        13: {
          allowedValues: [
            activityOption(7, "Development", false),
            activityOption(2, "Meeting", true),
            activityOption(11, "Support", false),
          ],
        },
        14: {
          allowedValues: [activityOption(31, "Consulting", true)],
        },
      },
      projectTypes: { 13: [], 14: [] },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const result = await run(["meta", "activities"], env, {});
    const other = await run(
      ["meta", "activities", "--json", "--project", "14"],
      env,
      {},
    );
    const stored = await readStore(cacheDir, "default");
    const scoped = stored.projectScoped as Record<
      string,
      { activities: unknown[] }
    >;

    expect(result.stdout).toBe(
      "ID  NAME         DEFAULT\n" +
        "7   Development\n" +
        "2   Meeting      *\n" +
        "11  Support\n",
    );
    expect(JSON.parse(other.stdout)).toEqual([
      { id: 31, name: "Consulting", is_default: true },
    ]);
    expect(scoped["14"]?.activities).toEqual([
      { id: 31, name: "Consulting", is_default: true },
    ]);
    expect(scoped["13"]?.activities).toEqual([
      { id: 7, name: "Development", is_default: false },
      { id: 2, name: "Meeting", is_default: true },
      { id: 11, name: "Support", is_default: false },
    ]);
  });

  test("custom fields keep allowed values at most fifty and drop them above", async () => {
    const root = await makeTempRoom("op-cli-meta-fields-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    // Option lists are generated from one schema loop; every assertion
    // reads fields by their generated index, never by a literal number.
    const cases = [
      { index: 21, name: "Text note", options: undefined },
      { index: 8, name: "T-shirt size", options: ["Small", "Medium", "Large"] },
      {
        index: 33,
        name: "Region",
        options: Array.from({ length: 50 }, (_, i) => `region-${String(i + 1)}`),
      },
      {
        index: 5,
        name: "Country",
        options: Array.from({ length: 51 }, (_, i) => `country-${String(i + 1)}`),
      },
    ] as const;
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [{ _type: "Type", id: 6, name: "User Story", isMilestone: false }] },
      schemas: {
        "13-6": schemaWithCustomFields([...cases]),
      },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const table = await run(["meta", "fields"], env, {});
    const json = await run(["meta", "fields", "--json"], env, {});
    const stored = await readStore(cacheDir, "default");
    const scoped = stored.projectScoped as Record<
      string,
      { custom_fields: Record<string, unknown[]> }
    >;
    const rows = JSON.parse(json.stdout) as Array<Record<string, unknown>>;

    expect(table.exitCode).toBe(0);
    for (const testCase of cases) {
      const key = `customField${String(testCase.index)}`;
      const row = rows.find((candidate) => candidate.key === key);
      expect(row?.name).toBe(testCase.name);
      if (testCase.options !== undefined && testCase.options.length <= 50) {
        expect(row?.allowed_values).toEqual(testCase.options);
      } else {
        expect(row?.allowed_values).toBeUndefined();
      }
      expect(scoped["13"]?.custom_fields["6"]).toContainEqual(
        expect.objectContaining({ key }),
      );
    }
    expect(rows).toHaveLength(cases.length);
  });

  test("a list field takes its allowed values from the create form", async () => {
    const root = await makeTempRoom("op-cli-meta-listfield-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    // The bare schema names the field and says where its value lives, but
    // never which values are allowed; only the form carries them.
    const bareSchema: Record<string, unknown> = {
      _type: "Schema",
      customField6: {
        type: "CustomOption",
        name: "Bug Type",
        required: true,
        writable: true,
        location: "_links",
        _links: {},
      },
    };
    const formSchema: Record<string, unknown> = {
      _type: "Schema",
      customField6: {
        type: "CustomOption",
        name: "Bug Type",
        required: true,
        writable: true,
        location: "_links",
        _embedded: {
          allowedValues: [
            {
              _type: "CustomOption",
              id: 4,
              value: "Logic/Code",
              _links: { self: { href: "/api/v3/custom_options/4" } },
            },
            {
              _type: "CustomOption",
              id: 5,
              value: "Lack specs",
              _links: { self: { href: "/api/v3/custom_options/5" } },
            },
          ],
        },
      },
    };
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [taskType()] },
      schemas: { "13-2": bareSchema },
      forms: { "13-2": formSchema },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const table = await run(["meta", "fields"], env, {});
    const json = await run(["meta", "fields", "--json"], env, {});

    expect(table.exitCode).toBe(0);
    expect(table.stdout).toContain("Logic/Code, Lack specs");
    const rows = JSON.parse(json.stdout) as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      {
        key: "customField6",
        id: 6,
        name: "Bug Type",
        is_list: true,
        is_required: true,
        allowed_options: [
          { id: 4, name: "Logic/Code" },
          { id: 5, name: "Lack specs" },
        ],
        types: ["Task"],
      },
    ]);
  });

  test("a form the caller may not open falls back to the bare schema", async () => {
    const root = await makeTempRoom("op-cli-meta-formless-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    // No form endpoint installed: the request fails, and the refresh still
    // records every field it can read from the schema.
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [taskType()] },
      schemas: {
        "13-2": {
          _type: "Schema",
          customField6: {
            type: "CustomOption",
            name: "Bug Type",
            writable: true,
            required: true,
            location: "_links",
            _links: {
              allowedValues: [
                { href: "/api/v3/custom_options/4", title: "Logic/Code" },
              ],
            },
          },
        },
      },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const json = await run(["meta", "fields", "--json"], env, {});
    expect(json.exitCode).toBe(0);
    const rows = JSON.parse(json.stdout) as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      {
        key: "customField6",
        id: 6,
        name: "Bug Type",
        is_list: true,
        is_required: true,
        allowed_options: [{ id: 4, name: "Logic/Code" }],
        types: ["Task"],
      },
    ]);
  });

  test("records Formattable alongside Boolean, User, and CustomOption while leaving other schema types unmarked", async () => {
    const root = await makeTempRoom("op-cli-meta-schema-kinds-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [taskType()] },
      schemas: {
        "13-2": {
          _type: "Schema",
          customField3: {
            type: "Formattable",
            name: "Reason",
            writable: true,
          },
          customField6: {
            type: "CustomOption",
            name: "Bug Type",
            writable: true,
            location: "_links",
            _links: {
              allowedValues: [
                { href: "/api/v3/custom_options/4", title: "Logic/Code" },
              ],
            },
          },
          customField8: {
            type: "String",
            name: "Summary Note",
            writable: true,
          },
          customField9: {
            type: "Boolean",
            name: "Blocked",
            writable: true,
          },
          customField10: {
            type: "User",
            name: "Reviewer",
            writable: true,
          },
          customField11: {
            type: "Integer",
            name: "Estimate",
            writable: true,
          },
        },
      },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const json = await run(["meta", "fields", "--json"], env, {});
    expect(json.exitCode).toBe(0);
    const rows = JSON.parse(json.stdout) as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      {
        key: "customField9",
        id: 9,
        name: "Blocked",
        is_boolean: true,
        types: ["Task"],
      },
      {
        key: "customField6",
        id: 6,
        name: "Bug Type",
        is_list: true,
        allowed_options: [{ id: 4, name: "Logic/Code" }],
        types: ["Task"],
      },
      {
        key: "customField11",
        id: 11,
        name: "Estimate",
        types: ["Task"],
      },
      {
        key: "customField3",
        id: 3,
        name: "Reason",
        is_formattable: true,
        types: ["Task"],
      },
      {
        key: "customField10",
        id: 10,
        name: "Reviewer",
        is_user: true,
        types: ["Task"],
      },
      {
        key: "customField8",
        id: 8,
        name: "Summary Note",
        types: ["Task"],
      },
    ]);
  });

  test("a field carried by several types is one row naming every type", async () => {
    const root = await makeTempRoom("op-cli-meta-fields-shared-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    // The same custom field hangs off both project types, plus one field
    // that only the Task schema carries: the listing must be unique by
    // key while still saying which types expose each field.
    const shared = { index: 7, name: "Bug Point", options: ["1", "2"] } as const;
    const taskOnly = { index: 9, name: "Acceptance", options: undefined } as const;
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [taskType(), milestoneType()] },
      schemas: {
        "13-2": schemaWithCustomFields([shared, taskOnly]),
        "13-5": schemaWithCustomFields([shared]),
      },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };

    const table = await run(["meta", "fields"], env, {});
    const json = await run(["meta", "fields", "--json"], env, {});
    const rows = JSON.parse(json.stdout) as Array<Record<string, unknown>>;

    expect(table.exitCode).toBe(0);
    expect(json.exitCode).toBe(0);
    expect(rows.map((row) => row.key)).toEqual([
      `customField${String(taskOnly.index)}`,
      `customField${String(shared.index)}`,
    ]);
    expect(rows).toHaveLength(2);
    expect(
      rows.find((row) => row.key === `customField${String(shared.index)}`),
    ).toMatchObject({
      name: shared.name,
      allowed_values: [...shared.options],
      types: ["Task", "Milestone"],
    });
    expect(
      rows.find((row) => row.key === `customField${String(taskOnly.index)}`),
    ).toMatchObject({ name: taskOnly.name, types: ["Task"] });
    expect(table.stdout).toBe(
      renderTable(
        ["ID", "NAME", "KEY", "TYPES", "ALLOWED VALUES"],
        [
          [
            String(taskOnly.index),
            taskOnly.name,
            `customField${String(taskOnly.index)}`,
            "Task",
            "",
          ],
          [
            String(shared.index),
            shared.name,
            `customField${String(shared.index)}`,
            "Task, Milestone",
            "1, 2",
          ],
        ],
      ),
    );
  });

  test("env-driven runs keep their project vocabulary under the env key", async () => {
    const root = await makeTempRoom("op-cli-meta-envvocab-");
    const cacheDir = join(root, "cache");
    installMockApi({
      ...baseInstall("https://ci.example"),
      project: {
        _type: "Project",
        id: 13,
        identifier: "ci",
        name: "Continuous",
      },
      members: { 13: [membership(1, ada, [{ id: 4, title: "Manager" }])] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [] },
    });

    const result = await run(
      ["meta", "members", "--json"],
      {
        OPENPROJECT_URL: "https://ci.example",
        OPENPROJECT_API_KEY: "ci-key",
        OP_CLI_PROJECT: "13",
        OP_CLI_CACHE_DIR: cacheDir,
      },
      {},
    );
    const key = `env-${createHash("sha1").update("https://ci.example").digest("hex")}`;
    const stored = await readStore(cacheDir, key);
    const scoped = stored.projectScoped as Record<string, unknown>;

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)[0].name).toBe("Ada");
    expect(Object.keys(scoped)).toEqual(["13"]);
  });

  test("meta refresh re-fetches stored project vocabularies", async () => {
    const root = await makeTempRoom("op-cli-meta-vocabrefresh-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    installMockApi({
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [membership(1, ada, [{ id: 4, title: "Manager" }])] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [] },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };
    await run(["meta", "members", "--json"], env, {});

    installMockApi({
      ...baseInstall("https://op.example"),
      root: { _type: "API", apiVersion: "v3", coreVersion: "13.5" },
      project: projectRef(),
      members: {
        13: [
          membership(1, ada, [{ id: 4, title: "Manager" }]),
          membership(9, backend, [{ id: 11, title: "Developer" }]),
        ],
      },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [] },
    });
    const refreshedOnce = await run(["meta", "refresh"], env, {});
    expect(refreshedOnce.exitCode).toBe(0);
    // The member added between the two fetches surfaces in the refresh
    // report, grouped under the members section.
    expect(refreshedOnce.stdout).toContain("members: added Backend (9)");
    const refreshed = await run(["meta", "members", "--json"], env, {});

    expect(refreshed.exitCode).toBe(0);
    expect(JSON.parse(refreshed.stdout)).toHaveLength(2);
  });

  test("meta refresh reads the default project resource once (#57 review 7)", async () => {
    const root = await makeTempRoom("op-cli-meta-refresh-once-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    const install = (): MockAgent => installMockApi({
      ...baseInstall("https://op.example"),
      project: {
        ...projectRef(),
        _links: { versions: { href: "/api/v3/projects/13/versions" } },
      },
      members: { 13: [membership(1, ada, [{ id: 4, title: "Manager" }])] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [] },
    });
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };
    install();
    await run(["meta", "members", "--json"], env, {});

    const mockAgent = install();
    mockAgent.enableCallHistory();
    const refreshed = await run(["meta", "refresh"], env, {});
    expect(refreshed.exitCode).toBe(0);
    expect(
      mockAgent.getCallHistory()?.filterCalls({ path: "/api/v3/projects/13" }),
    ).toHaveLength(1);
  });

  test("meta refresh survives a stored project the instance no longer has", async () => {
    const root = await makeTempRoom("op-cli-meta-vocabgone-");
    const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
    const alive = {
      ...baseInstall("https://op.example"),
      project: projectRef(),
      members: { 13: [membership(1, ada, [{ id: 4, title: "Manager" }])], 34: [] },
      versions: { 13: [], 34: [] },
      categories: { 13: [], 34: [] },
      activities: { 13: { allowedValues: [] }, 34: { allowedValues: [] } },
      projectTypes: { 13: [], 34: [] },
    };
    installMockApi(alive);
    const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };
    // Two projects end up in the store; only 34 is deleted afterwards.
    await run(["meta", "members", "--json"], env, {});
    await run(["meta", "members", "--project", "34", "--json"], env, {});

    installMockApi({
      ...alive,
      root: { _type: "API", apiVersion: "v3", coreVersion: "13.5" },
      members: { 13: [membership(1, ada, [{ id: 4, title: "Manager" }])] },
      versions: { 13: [] },
      categories: { 13: [] },
      activities: { 13: { allowedValues: [] } },
      projectTypes: { 13: [] },
      goneProjects: [34],
    });
    const refreshed = await run(["meta", "refresh"], env, {});

    expect(refreshed.exitCode).toBe(0);
    expect(refreshed.stderr).toBe("");
    // The deleted project is reported as dropped, and the instance-wide
    // sections still refresh instead of the whole run aborting with it.
    expect(refreshed.stdout).toContain("removed cached vocabulary of project 34");
    expect(refreshed.stdout).toContain("instance: core_version: 13.4 -> 13.5");
    expect(refreshed.stdout).toContain("Metadata updated.");
    const stored = await readStore(cacheDir, "default");
    expect(Object.keys(stored.projectScoped as Record<string, unknown>)).toEqual(["13"]);
  });

  describe("meta refresh change details for list-valued fields (#129)", () => {
    interface ProjectState {
      readonly members?: unknown[];
      readonly customField?: Record<string, unknown>;
    }

    /** Stores `before`, then refreshes against `after`, once per output mode. */
    async function refreshBetween(
      before: ProjectState,
      after: ProjectState,
    ): Promise<{ stdout: string; changes: unknown }> {
      const install = (state: ProjectState): void => {
        const schema = {
          _type: "Schema",
          ...(state.customField === undefined ? {} : { customField6: state.customField }),
        };
        installMockApi({
          ...baseInstall("https://op.example"),
          project: projectRef(),
          members: { 13: state.members ?? [] },
          versions: { 13: [] },
          categories: { 13: [] },
          activities: { 13: { allowedValues: [] } },
          projectTypes: { 13: [taskType()] },
          schemas: { "13-2": schema },
          forms: { "13-2": schema },
        });
      };
      const refresh = async (...flags: string[]): Promise<string> => {
        const root = await makeTempRoom("op-cli-meta-listdiff-");
        const { configDir, cacheDir } = await writeSingleProfile(root, "https://op.example", 13);
        const env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir };
        install(before);
        await run(["meta", "members"], env, {});
        install(after);
        const result = await run(["meta", "refresh", ...flags], env, {});
        expect(result.exitCode).toBe(0);
        return result.stdout;
      };
      const stdout = await refresh();
      const json = JSON.parse(await refresh("--json")) as { changes: unknown };
      return { stdout, changes: json.changes };
    }

    const dev = { id: 11, title: "Dev" };
    const member = { id: 7, title: "Member" };

    test.each([
      { name: "a replaced role", before: [dev], after: [member], detail: "roles: Dev -> Member (1)" },
      { name: "an added role", before: [dev], after: [dev, member], detail: "roles: Dev -> Dev, Member (1)" },
      { name: "a role set that empties", before: [dev, member], after: [], detail: "roles: Dev, Member -> none (1)" },
      { name: "a role set that fills", before: [], after: [dev], detail: "roles: none -> Dev (1)" },
    ])("$name is named before and after", async ({ before, after, detail }) => {
      const { stdout, changes } = await refreshBetween(
        { members: [membership(1, ada, before)] },
        { members: [membership(1, ada, after)] },
      );

      expect(stdout).toContain(`\nmembers: ${detail}\n`);
      expect(changes).toEqual([{ section: "members", kind: "changed", id: 1, detail }]);
    });

    /** A schema property whose allowed values are embedded, as the form returns them. */
    function customField(type: string, allowedValues: unknown[]): Record<string, unknown> {
      return {
        type,
        name: "Platform",
        required: false,
        writable: true,
        location: "_links",
        _embedded: { allowedValues },
        _links: {},
      };
    }
    const option = (id: number, value: string) => ({ _type: "CustomOption", id, value });
    const version = (id: number, name: string) => ({ _type: "Version", id, name });

    test.each([
      {
        name: "a list field's options",
        before: customField("CustomOption", [option(4, "Web")]),
        after: customField("CustomOption", [option(4, "Web"), option(5, "Mobile")]),
        detail: "allowed_options: Web -> Web, Mobile (6)",
      },
      {
        name: "a list field that loses every option",
        before: customField("CustomOption", [option(4, "Web")]),
        after: customField("CustomOption", []),
        detail: "allowed_options: Web -> none (6)",
      },
      {
        name: "another field's allowed values",
        before: customField("Version", [version(1, "v1")]),
        after: customField("Version", [version(1, "v1"), version(2, "v2")]),
        detail: "allowed_values: v1 -> v1, v2 (6)",
      },
      // The store keeps no allowed_values when there are none or more than
      // fifty, so the detail cannot claim the list is empty.
      {
        name: "another field that loses its allowed values",
        before: customField("Version", [version(1, "v1")]),
        after: customField("Version", []),
        detail: "allowed_values: v1 -> not listed (6)",
      },
      {
        name: "another field that gains allowed values",
        before: customField("Version", []),
        after: customField("Version", [version(1, "v1")]),
        detail: "allowed_values: not listed -> v1 (6)",
      },
    ])("$name: values are named before and after", async ({ before, after, detail }) => {
      const { stdout, changes } = await refreshBetween(
        { customField: before },
        { customField: after },
      );

      expect(stdout).toContain(`\nfields: ${detail}\n`);
      expect(changes).toEqual([{ section: "fields", kind: "changed", id: 6, detail }]);
    });
  });
});
