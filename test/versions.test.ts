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

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "versions-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      active_profile: "default",
      profiles: { default: { url: INSTANCE } },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  return { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: join(root, "cache") };
}

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

/**
 * Installs exactly the listed endpoints; anything else fails the run (net
 * connect disabled), so a green test proves no extra traffic.
 */
function installApi(routes: ReadonlyArray<{
  readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly status?: number;
  readonly body?: unknown;
}>): Array<Recorded> {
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

async function op(args: ReadonlyArray<string>): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  return run([...args], await makeProfile(), {});
}

// fixture: live-capture 2026-12-10 (view_project), links trimmed to the collections
const PROJECT_12 = {
  favorited: false, _type: "Project", id: 12, identifier: "test-project", name: "test project",
  active: true, public: false,
  description: { format: "markdown", raw: "", html: "" },
  createdAt: "2025-12-30T04:39:24.983Z", updatedAt: "2026-11-25T08:42:50.128Z",
  statusExplanation: { format: "markdown", raw: "", html: "" },
  _links: {
    self: { href: "/api/v3/projects/12", title: "test project" },
    workPackages: { href: "/api/v3/workspaces/12/work_packages" },
    categories: { href: "/api/v3/workspaces/12/categories" },
    versions: { href: "/api/v3/workspaces/12/versions" },
    types: { href: "/api/v3/workspaces/12/types" },
    status: { href: null },
    parent: { href: null },
  },
};

// fixture: live-capture 2026-12-10 (list_workspaces_with_version), second project renamed
const PROJECT_13 = {
  ...PROJECT_12, id: 13, identifier: "operations", name: "Operations",
  _links: { self: { href: "/api/v3/projects/13", title: "Operations" } },
};

/** Version links as the instance sends them; only the id and project vary. */
function versionLinks(id: number, name: string): Record<string, unknown> {
  return {
    self: { href: `/api/v3/versions/${String(id)}`, title: name },
    schema: { href: "/api/v3/versions/schema" },
    update: { href: `/api/v3/versions/${String(id)}/form`, method: "post" },
    updateImmediately: { href: `/api/v3/versions/${String(id)}`, method: "patch" },
    delete: { href: `/api/v3/versions/${String(id)}`, method: "delete" },
    availableInProjects: { href: `/api/v3/versions/${String(id)}/workspaces` },
    definingProject: { href: "/api/v3/projects/12", title: "test project" },
  };
}

// fixture: live-capture 2026-12-10 (get_version), _embedded.definingProject dropped
const VERSION_63 = {
  _type: "Version", id: 63, name: "Test Version",
  description: { format: "plain", raw: "", html: "" },
  startDate: null, endDate: null, status: "open", sharing: "none",
  createdAt: "2026-06-25T07:42:10.372Z", updatedAt: "2026-06-25T07:42:10.372Z",
  _links: versionLinks(63, "Test Version"),
};

// fixture: live-capture 2026-12-10 (create_version), description shortened
const VERSION_100_CREATED = {
  _type: "Version", id: 100, name: "W1-Version",
  description: { format: "plain", raw: "Throwaway.", html: "<p>Throwaway.</p>" },
  startDate: null, endDate: "2026-12-31", status: "open", sharing: "none",
  createdAt: "2026-12-10T08:27:20.867Z", updatedAt: "2026-12-10T08:27:20.867Z",
  _links: versionLinks(100, "W1-Version"),
};

// fixture: live-capture 2026-12-10 (update_version)
const VERSION_100_UPDATED = {
  ...VERSION_100_CREATED,
  description: { format: "plain", raw: "", html: "" },
  startDate: "2026-12-01", status: "locked", updatedAt: "2026-12-10T08:27:25.833Z",
};

/** A version shared system-wide from another project (derived from VERSION_63). */
const VERSION_70_SYSTEM = {
  ...VERSION_63, id: 70, name: "Platform 2", sharing: "system",
  _links: {
    ...versionLinks(70, "Platform 2"),
    definingProject: { href: "/api/v3/projects/13", title: "Operations" },
  },
};

function collection(elements: ReadonlyArray<unknown>, self: string): Record<string, unknown> {
  return {
    _type: "Collection",
    total: elements.length,
    count: elements.length,
    _embedded: { elements },
    _links: { self: { href: self } },
  };
}

const VERSIONS_OF_12 = "/api/v3/workspaces/12/versions?pageSize=100";
const ALL_VERSIONS = "/api/v3/versions?pageSize=100";
const USING_100 = `/api/v3/work_packages?filters=${encodeURIComponent(
  JSON.stringify([{ version: { operator: "=", values: ["100"] } }]),
)}&pageSize=1`;

describe("version list", () => {
  test("--project follows the project's versions link and shows sharing, dates, and project", async () => {
    const calls = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: VERSIONS_OF_12, body: collection([VERSION_63, VERSION_70_SYSTEM], VERSIONS_OF_12) },
    ]);
    const result = await op(["version", "list", "--project", "12"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")[0]).toMatch(/^ID\s+NAME\s+STATUS\s+SHARING\s+START\s+END\s+PROJECT$/);
    expect(result.stdout).toContain("Test Version");
    expect(result.stdout).toContain("Operations");
    expect(calls.map((call) => call.path)).toEqual(["/api/v3/projects/12", VERSIONS_OF_12]);
  });

  test("without a project it lists every visible version, as flat JSON", async () => {
    installApi([{ path: ALL_VERSIONS, body: collection([VERSION_63, VERSION_70_SYSTEM], ALL_VERSIONS) }]);
    const result = await op(["version", "list", "--json", "--fields", "id,sharing,definingProject"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 63, sharing: "none", definingProject: { id: 12, name: "test project" } },
      { id: 70, sharing: "system", definingProject: { id: 13, name: "Operations" } },
    ]);
  });

  test("--sharing keeps only versions shared that way", async () => {
    installApi([{ path: ALL_VERSIONS, body: collection([VERSION_63, VERSION_70_SYSTEM], ALL_VERSIONS) }]);
    const result = await op(["version", "list", "--sharing", "system", "--json", "--fields", "id"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 70 }]);
  });

  test.each([
    [["--sharing", "everyone"], "--sharing"],
    [["--fields", "nope"], "nope"],
  ])("misuse %j exits 1 before any request", async (args, mention) => {
    installApi([]);
    const result = await op(["version", "list", ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain(mention);
  });
});

describe("version get", () => {
  test("renders one version as FIELD/VALUE, and --json flat", async () => {
    installApi([{ path: "/api/v3/versions/63", body: VERSION_63 }]);
    const table = await op(["version", "get", "63"]);
    expect(table.exitCode).toBe(0);
    expect(table.stdout).toMatch(/^FIELD\s+VALUE/);
    expect(table.stdout).toContain("definingProject  test project");
    const json = await op(["version", "get", "63", "--json", "--fields", "id,name,status"]);
    expect(JSON.parse(json.stdout)).toEqual({ id: 63, name: "Test Version", status: "open" });
  });

  test("a name instead of an id is refused before any request", async () => {
    installApi([]);
    const result = await op(["version", "get", "Test Version"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('version "Test Version" is not an id');
  });

  test("a missing version is NOT_FOUND", async () => {
    installApi([{ path: "/api/v3/versions/9", status: 404, body: { _type: "Error", message: "Not found" } }]);
    const result = await op(["version", "get", "9"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND]");
  });
});

describe("version create", () => {
  test("posts the name, status open, the attributes, and --project as defining project", async () => {
    const calls = installApi([
      { method: "POST", path: "/api/v3/versions", status: 201, body: VERSION_100_CREATED },
    ]);
    const result = await op([
      "version", "create", "W1-Version", "--project", "12",
      "--description", "Throwaway.", "--end", "2026-12-31",
    ]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("W1-Version");
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      name: "W1-Version",
      status: "open",
      description: { raw: "Throwaway." },
      endDate: "2026-12-31",
      _links: { definingProject: { href: "/api/v3/projects/12" } },
    });
  });

  test("without a project it is refused before any request", async () => {
    installApi([]);
    const result = await op(["version", "create", "W1-Version"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("version create needs a project");
  });

  test.each([
    [["  "], "name"],
    [["1.0", "--status", "done"], "--status"],
    [["1.0", "--start", "2026-12-31", "--end", "2026-12-01"], "--start"],
  ])("misuse %j exits 1 before any request", async (args, mention) => {
    installApi([]);
    const result = await op(["version", "create", ...args, "--project", "12"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain(mention);
  });

  test("a 5xx is an unknown outcome pointing at version list, never retried", async () => {
    const calls = installApi([{ method: "POST", path: "/api/v3/versions", status: 503 }]);
    const result = await op(["version", "create", "1.0", "--project", "12"]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("whether it was applied is unknown");
    expect(result.stderr).toContain("op-cli version list --project 12");
    expect(calls).toHaveLength(1);
  });

  test("a bad --fields after the write says the version was created", async () => {
    installApi([{ method: "POST", path: "/api/v3/versions", status: 201, body: VERSION_100_CREATED }]);
    const result = await op(["version", "create", "W1-Version", "--project", "12", "--fields", "nope"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("version 100 was created");
  });
});

describe("version update", () => {
  test("patches only the given fields; empty description clears it", async () => {
    const calls = installApi([
      { method: "PATCH", path: "/api/v3/versions/100", body: VERSION_100_UPDATED },
    ]);
    const result = await op([
      "version", "update", "100", "--status", "locked", "--start", "2026-12-01", "--description", "",
      "--json", "--fields", "id,status,startDate",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      status: "locked",
      startDate: "2026-12-01",
      description: { raw: "" },
    });
    expect(JSON.parse(result.stdout)).toEqual({ id: 100, status: "locked", startDate: "2026-12-01" });
  });

  test("--name renames; --end \"\" clears the end date", async () => {
    const calls = installApi([
      { method: "PATCH", path: "/api/v3/versions/100", body: VERSION_100_UPDATED },
    ]);
    const result = await op(["version", "update", "100", "--name", " W1-Renamed ", "--end", ""]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ name: "W1-Renamed", endDate: null });
  });

  test.each([
    [[], "at least one change"],
    [["--sharing", "world"], "--sharing"],
    [["--name", ""], "name is empty"],
  ])("misuse %j exits 1 before any request", async (args, mention) => {
    installApi([]);
    const result = await op(["version", "update", "100", ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(mention);
  });

  test("a refusal quotes the instance", async () => {
    installApi([{
      method: "PATCH", path: "/api/v3/versions/100", status: 422,
      body: { _type: "Error", message: "Name has already been taken." },
    }]);
    const result = await op(["version", "update", "100", "--name", "Test Version"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("OpenProject rejected the update: Name has already been taken.");
  });
});

describe("version delete", () => {
  test("without --yes it previews the work packages using it and writes nothing", async () => {
    const calls = installApi([
      { path: "/api/v3/versions/100", body: VERSION_100_CREATED },
      { path: USING_100, body: { ...collection([], USING_100), total: 1 } },
    ]);
    const result = await op(["version", "delete", "100"]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("[CONFIRMATION_REQUIRED]");
    expect(result.stderr).toContain("version W1-Version (100)");
    expect(result.stderr).toContain("set on 1 work package");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  test("with --yes it deletes an unused version", async () => {
    const calls = installApi([
      { path: "/api/v3/versions/100", body: VERSION_100_CREATED },
      { path: USING_100, body: collection([], USING_100) },
      { method: "DELETE", path: "/api/v3/versions/100", status: 204 },
    ]);
    const result = await op(["version", "delete", "100", "--yes"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Deleted version W1-Version (100).\n");
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
  });

  test("a version in use is refused by the instance, with a hint to move its work packages", async () => {
    installApi([
      { path: "/api/v3/versions/100", body: VERSION_100_CREATED },
      { path: USING_100, body: { ...collection([], USING_100), total: 1 } },
      {
        method: "DELETE", path: "/api/v3/versions/100", status: 422,
        // fixture: message seen live 2026-12-10 (delete_version, version in use)
        body: {
          _type: "Error",
          message: "The version cannot be deleted as it has work packages attached to it.",
        },
      },
    ]);
    const result = await op(["version", "delete", "100", "--yes"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("has work packages attached to it");
    expect(result.stderr).toContain("op-cli wp list --version 100");
  });

  test("a missing version is NOT_FOUND before the gate", async () => {
    installApi([{ path: "/api/v3/versions/9", status: 404 }]);
    const result = await op(["version", "delete", "9"]);
    expect(result.exitCode).toBe(4);
  });
});

describe("version projects and available-projects", () => {
  const WORKSPACES = "/api/v3/versions/63/workspaces?pageSize=100";
  const PROJECTS = "/api/v3/versions/63/projects?pageSize=100";

  test("version projects lists the projects the version is available in", async () => {
    installApi([{ path: WORKSPACES, body: collection([PROJECT_12, PROJECT_13], WORKSPACES) }]);
    const result = await op(["version", "projects", "63", "--json"]);
    expect(result.exitCode).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.identifier)).toEqual(["test-project", "operations"]);
  });

  test("an instance without the workspaces path answers on the projects path", async () => {
    installApi([
      { path: WORKSPACES, status: 404 },
      { path: PROJECTS, body: collection([PROJECT_12], PROJECTS) },
    ]);
    const result = await op(["version", "projects", "63"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^ID\s+IDENTIFIER\s+NAME/);
    expect(result.stdout).toContain("test-project");
  });

  test("available-projects lists where versions may be created", async () => {
    const path = "/api/v3/versions/available_projects?pageSize=100";
    installApi([{ path, body: collection([PROJECT_12], path) }]);
    const result = await op(["version", "available-projects", "--fields", "id,name"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("test project");
  });

  test("available-projects keeps walking this endpoint, not the projects collection its next link names", async () => {
    // fixture: live-capture 2026-12-10 (list_available_projects_for_versions,
    // pageSize=1): self and nextByOffset name /api/v3/projects.
    const first = "/api/v3/versions/available_projects?pageSize=100";
    const second = "/api/v3/versions/available_projects?offset=2&pageSize=100";
    const calls = installApi([
      {
        path: first,
        body: {
          ...collection([PROJECT_12], "/api/v3/projects?filters=%5B%5D&offset=1&pageSize=100"),
          total: 2,
          _links: {
            self: { href: "/api/v3/projects?filters=%5B%5D&offset=1&pageSize=100" },
            nextByOffset: { href: "/api/v3/projects?filters=%5B%5D&offset=2&pageSize=100" },
          },
        },
      },
      { path: second, body: { ...collection([PROJECT_13], "/api/v3/projects?filters=%5B%5D&offset=2&pageSize=100"), total: 2 } },
    ]);
    const result = await op(["version", "available-projects", "--json", "--fields", "id"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 12 }, { id: 13 }]);
    expect(calls.map((call) => call.path)).toEqual([first, second]);
  });
});

describe("aliases until 1.0", () => {
  test("project versions is version list --project, with the same columns", async () => {
    installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: VERSIONS_OF_12, body: collection([VERSION_63], VERSIONS_OF_12) },
    ]);
    const alias = await op(["project", "versions", "12"]);
    const canonical = await op(["version", "list", "--project", "12"]);
    expect(alias.exitCode).toBe(0);
    expect(alias.stdout).toBe(canonical.stdout);
  });

  test("project version create posts the same payload as version create", async () => {
    const calls = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { method: "POST", path: "/api/v3/versions", status: 201, body: VERSION_100_CREATED },
    ]);
    await op(["project", "version", "create", "12", "W1-Version", "--end", "2026-12-31"]);
    await op(["version", "create", "W1-Version", "--project", "12", "--end", "2026-12-31"]);
    const posts = calls.filter((call) => call.method === "POST").map((call) => JSON.parse(call.body) as unknown);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toEqual(posts[1]);
  });

  test("help marks the old paths as aliases", async () => {
    const help = await run(["project", "--help"], {}, {});
    expect(help.stdout).toMatch(/versions .*Alias of version list/);
    expect(help.stdout).toMatch(/categories .*Alias of category list/);
    const create = await run(["project", "version", "create", "--help"], {}, {});
    expect(create.stdout).toContain("Alias of version create");
  });
});

// fixture: spec-example (get_category); no category exists in the sandbox project
const CATEGORY_10 = {
  _links: {
    self: { href: "/api/v3/categories/10", title: "Category with assignee" },
    project: { href: "/api/v3/projects/11", title: "Example project" },
    defaultAssignee: { href: "/api/v3/users/42", title: "Alice Example" },
  },
  _type: "Category",
  id: 10,
  name: "Foo",
};

describe("category", () => {
  const CATEGORIES_OF_12 = "/api/v3/workspaces/12/categories?pageSize=100";

  test("category list --project follows the project's categories link", async () => {
    installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: CATEGORIES_OF_12, body: collection([CATEGORY_10], CATEGORIES_OF_12) },
    ]);
    const result = await op(["category", "list", "--project", "12", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{
      id: 10,
      name: "Foo",
      project: { id: 11, name: "Example project" },
      defaultAssignee: { id: 42, name: "Alice Example" },
    }]);
  });

  test("category list without a project is refused before any request", async () => {
    installApi([]);
    const result = await op(["category", "list"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("category list needs a project");
  });

  test("category get shows the project and default assignee", async () => {
    installApi([{ path: "/api/v3/categories/10", body: CATEGORY_10 }]);
    const result = await op(["category", "get", "10"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("defaultAssignee  Alice Example");
    expect(result.stdout).toContain("project          Example project");
  });

  test("category get refuses a name", async () => {
    installApi([]);
    const result = await op(["category", "get", "Foo"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('category "Foo" is not an id');
  });

  test("the group offers no writes: API v3 has none", async () => {
    const help = await run(["category", "--help"], {}, {});
    expect(help.stdout).toContain("list");
    expect(help.stdout).toContain("get");
    expect(help.stdout).not.toMatch(/^\s+(create|update|delete)\b/m);
  });
});
