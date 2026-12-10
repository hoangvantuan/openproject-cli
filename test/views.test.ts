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
  const root = await mkdtemp(join(tmpdir(), "views-"));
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
  readonly method?: "GET" | "POST";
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

const filters = (wire: unknown): string => encodeURIComponent(JSON.stringify(wire));

// fixture: live-capture 2026-12-10 (get_view), the probe view created in a
// test project; names renamed, _embedded.query and _embedded.project trimmed
const VIEW = {
  _type: "Views::WorkPackagesTable",
  id: 156,
  public: false,
  starred: false,
  name: "Open bugs",
  createdAt: "2026-12-10T11:47:13.459Z",
  updatedAt: "2026-12-10T11:47:13.459Z",
  _embedded: {
    query: { _type: "Query", id: 809, name: "Open bugs" },
    project: { _type: "Project", id: 12, identifier: "demo-project", name: "Demo project" },
  },
  _links: {
    self: { href: "/api/v3/views/156" },
    query: { href: "/api/v3/queries/809", title: "Open bugs" },
    project: { href: "/api/v3/projects/12", title: "Demo project" },
  },
};

// fixture: live-capture 2026-12-10 (list_views), a global view (no project link) renamed
const GLOBAL_VIEW = {
  _type: "Views::WorkPackagesTable",
  id: 58,
  public: true,
  starred: true,
  name: "Bugs by project",
  createdAt: "2026-01-05T08:00:00.000Z",
  updatedAt: "2026-01-05T08:00:00.000Z",
  _links: {
    self: { href: "/api/v3/views/58" },
    query: { href: "/api/v3/queries/300", title: "Bugs by project" },
    project: { href: null },
  },
};

// fixture: spec-example (get_view), ViewTeamPlanner
const TEAM_PLANNER_VIEW = {
  _type: "Views::TeamPlanner",
  name: "Product team",
  id: 9,
  _links: {
    self: { href: "/api/v3/views/9" },
    query: { href: "/api/v3/queries/18", title: "Product team" },
    project: { href: "/api/v3/project/89", title: "The project" },
  },
};

/** A views page shaped like the live one (list_views, 2026-12-10). */
function viewsPage(elements: ReadonlyArray<unknown>, total = elements.length, next?: string): unknown {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    pageSize: 100,
    offset: 1,
    _embedded: { elements },
    _links: {
      self: { href: "/api/v3/views?filters=%5B%5D&offset=1&pageSize=100" },
      ...(next === undefined ? {} : { nextByOffset: { href: next } }),
    },
  };
}

describe("view list", () => {
  test("lists views with their type name and project", async () => {
    const recorded = installApi([
      { path: "/api/v3/views?pageSize=100", body: viewsPage([VIEW, GLOBAL_VIEW, TEAM_PLANNER_VIEW]) },
    ]);
    const result = await op(["view", "list"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME\s+TYPE\s+PROJECT\s+PUBLIC\s+STARRED$/);
    expect(lines[1]).toMatch(/^156\s+Open bugs\s+table\s+Demo project\s+false\s+false$/);
    expect(lines[2]).toMatch(/^58\s+Bugs by project\s+table\s+true\s+true$/);
    expect(lines[3]).toMatch(/^9\s+Product team\s+team-planner\s+The project/);
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/views?pageSize=100"]);
  });

  test("--json keeps the flat record with type first", async () => {
    installApi([{ path: "/api/v3/views?pageSize=100", body: viewsPage([VIEW]) }]);
    const result = await op(["view", "list", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{
      id: 156,
      name: "Open bugs",
      type: "table",
      public: false,
      starred: false,
      createdAt: "2026-12-10T11:47:13.459Z",
      updatedAt: "2026-12-10T11:47:13.459Z",
      query: { id: 809, name: "Open bugs" },
      project: { id: 12, name: "Demo project" },
    }]);
  });

  test("--project, --global and --type become API filters", async () => {
    const byProject = `/api/v3/views?filters=${filters([{ project: { operator: "=", values: ["12"] } }, { type: { operator: "=", values: ["Views::TeamPlanner"] } }])}&pageSize=100`;
    const global = `/api/v3/views?filters=${filters([{ project: { operator: "!*", values: [] } }])}&pageSize=100`;
    const recorded = installApi([
      { path: byProject, body: viewsPage([]) },
      { path: global, body: viewsPage([GLOBAL_VIEW]) },
    ]);
    expect((await op(["view", "list", "--project", "12", "--type", "team-planner"])).exitCode).toBe(0);
    const result = await op(["view", "list", "--global", "--fields", "id,name"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^58\s+Bugs by project$/m);
    expect(recorded.map((call) => call.path)).toEqual([byProject, global]);
  });

  test("a limited page says how many more exist, and --all --json streams NDJSON", async () => {
    const second = "/api/v3/views?filters=%5B%5D&offset=2&pageSize=1";
    installApi([
      { path: "/api/v3/views?pageSize=1", body: viewsPage([VIEW], 2, second) },
      { path: "/api/v3/", body: { maximumAPIV3PageSize: 1 } },
      { path: second, body: viewsPage([GLOBAL_VIEW], 2) },
    ]);
    const limited = await op(["view", "list", "--limit", "1"]);
    expect(limited.exitCode).toBe(0);
    expect(limited.stderr).toBe("Showing 1 of 2 records. Pass --all to fetch every result.\n");
    const all = await op(["view", "list", "--all", "--json", "--fields", "id"]);
    expect(all.exitCode).toBe(0);
    expect(all.stdout).toBe('{"id":156}\n{"id":58}\n');
  });

  test("flag misuse is refused before any request", async () => {
    const recorded = installApi([]);
    const combined = await op(["view", "list", "--project", "12", "--global"]);
    expect(combined.exitCode).toBe(1);
    expect(combined.stderr).toContain("--project and --global cannot be combined.");
    const type = await op(["view", "list", "--type", "board"]);
    expect(type.exitCode).toBe(1);
    expect(type.stderr).toContain('--type "board" is not a view type. Valid values: table, team-planner, calendar, gantt, bim.');
    const fields = await op(["view", "list", "--fields", "nosuch"]);
    expect(fields.exitCode).toBe(1);
    expect(recorded).toEqual([]);
  });

  test("a 404 on the views root means the instance lacks views", async () => {
    installApi([{ path: "/api/v3/views?pageSize=100", status: 404, body: { _type: "Error" } }]);
    const result = await op(["view", "list", "--json"]);
    expect(result.exitCode).toBe(9);
    expect(JSON.parse(result.stderr).error).toMatchObject({ code: "FEATURE_UNAVAILABLE", feature: "Views" });
  });
});

describe("view get", () => {
  test("by id renders FIELD/VALUE with the type", async () => {
    installApi([{ path: "/api/v3/views/156", body: VIEW }]);
    const result = await op(["view", "get", "156"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^type\s+table$/m);
    expect(result.stdout).toMatch(/^query\s+Open bugs$/m);
  });

  test("by exact name walks the views", async () => {
    const recorded = installApi([
      { path: "/api/v3/views?pageSize=100", body: viewsPage([VIEW, GLOBAL_VIEW]) },
    ]);
    const result = await op(["view", "get", "Bugs by project", "--json", "--fields", "id,type,project"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: 58, type: "table", project: { id: null, name: null } });
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/views?pageSize=100"]);
  });

  test("a name two views share is ambiguous and lists their ids", async () => {
    installApi([
      { path: "/api/v3/views?pageSize=100", body: viewsPage([VIEW, { ...GLOBAL_VIEW, name: "Open bugs" }]) },
    ]);
    const result = await op(["view", "get", "Open bugs"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('view "Open bugs" is ambiguous. Candidates: 156 (project Demo project), 58 (global).');
  });

  test("a missing id is NOT_FOUND, not FEATURE_UNAVAILABLE", async () => {
    installApi([{ path: "/api/v3/views/999", status: 404, body: { _type: "Error" } }]);
    const result = await op(["view", "get", "999"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("view 999 does not exist or is not visible to you.");
  });
});

// fixture: live-capture 2026-12-10 (list_queries), the probe query renamed
const QUERY = {
  _type: "Query",
  id: 809,
  name: "Open bugs",
  _links: {
    self: { href: "/api/v3/queries/809", title: "Open bugs" },
    project: { href: "/api/v3/projects/12", title: "Demo project" },
  },
};

describe("view create", () => {
  test("publishes a query found by name as a table view", async () => {
    const recorded = installApi([
      {
        path: "/api/v3/queries?pageSize=100",
        body: { _type: "Collection", total: 1, count: 1, _embedded: { elements: [QUERY] }, _links: {} },
      },
      // fixture: spec-schema (create_views) 201 body; the live GET of the created view as template
      { method: "POST", path: "/api/v3/views/work_packages_table", status: 201, body: VIEW },
    ]);
    const result = await op(["view", "create", "Open bugs"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^id\s+156$/m);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({ _links: { query: { href: "/api/v3/queries/809" } } });
  });

  test("--type picks the create endpoint", async () => {
    const recorded = installApi([
      { method: "POST", path: "/api/v3/views/team_planner", status: 201, body: TEAM_PLANNER_VIEW },
      { method: "POST", path: "/api/v3/views/work_packages_calendar", status: 201, body: { ...TEAM_PLANNER_VIEW, _type: "Views::WorkPackagesCalendar" } },
    ]);
    const planner = await op(["view", "create", "18", "--type", "team-planner", "--json", "--fields", "id,type"]);
    expect(planner.exitCode).toBe(0);
    expect(JSON.parse(planner.stdout)).toEqual({ id: 9, type: "team-planner" });
    const calendar = await op(["view", "create", "18", "--type", "calendar", "--json", "--fields", "type"]);
    expect(JSON.parse(calendar.stdout)).toEqual({ type: "calendar" });
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/views/team_planner", "/api/v3/views/work_packages_calendar"]);
  });

  test("a bad --fields name after the write says the view was created", async () => {
    installApi([{ method: "POST", path: "/api/v3/views/work_packages_table", status: 201, body: VIEW }]);
    const result = await op(["view", "create", "809", "--fields", "nosuch"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("view 156 of query 809 was created; field \"nosuch\" is not a column.");
  });

  test("a 404 on a view type endpoint is FEATURE_UNAVAILABLE naming the Enterprise feature", async () => {
    installApi([{ method: "POST", path: "/api/v3/views/team_planner", status: 404, body: { _type: "Error" } }]);
    const result = await op(["view", "create", "18", "--type", "team-planner", "--json"]);
    expect(result.exitCode).toBe(9);
    const error = JSON.parse(result.stderr).error;
    expect(error).toMatchObject({ code: "FEATURE_UNAVAILABLE", feature: "Team planner", edition: "enterprise" });
  });

  test("a missing query is the instance's 422 refusal", async () => {
    installApi([{
      method: "POST",
      path: "/api/v3/views/work_packages_table",
      status: 422,
      // fixture: spec-example (create_views) 422
      body: {
        _type: "Error",
        errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
        message: "Query does not exist.",
        _embedded: { details: { attribute: "query" } },
      },
    }]);
    const result = await op(["view", "create", "404404"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Query does not exist.");
  });

  test("misuse is refused before any request", async () => {
    const recorded = installApi([]);
    expect((await op(["view", "create", "18", "--type", "gantt"])).stderr)
      .toContain('--type "gantt" is not a view type. Valid values: table, team-planner, calendar.');
    expect((await op(["view", "create", "default"])).stderr)
      .toContain("the default query is not a saved query");
    expect((await op(["view", "create", "18", "--global", "--all-projects"])).exitCode).toBe(1);
    expect(recorded).toEqual([]);
  });

  test("--help says API v3 has no view delete", async () => {
    installApi([]);
    const result = await op(["view", "create", "--help"]);
    expect(result.stdout).toContain("API v3 has no view update or delete");
  });
});
