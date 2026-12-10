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
  const root = await mkdtemp(join(tmpdir(), "grids-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      active_profile: "default",
      profiles: { default: { url: INSTANCE, project: 7 } },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  return { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: join(root, "cache") };
}

/**
 * Installs exactly the listed GET endpoints; anything else fails the run
 * (net connect disabled), so a green test proves no extra traffic.
 */
function installApi(routes: ReadonlyArray<{
  readonly path: string;
  readonly status?: number;
  readonly body?: unknown;
}>): Array<string> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  cleanups.push(async () => {
    await agent.close();
    setGlobalDispatcher(new Agent());
  });
  const requested: Array<string> = [];
  const pool = agent.get(INSTANCE);
  for (const route of routes) {
    pool
      .intercept({ path: route.path, method: "GET" })
      .reply(() => {
        requested.push(route.path);
        return {
          statusCode: route.status ?? 200,
          data: route.body === undefined ? "" : JSON.stringify(route.body),
          responseOptions: { headers: { "content-type": "application/hal+json" } },
        };
      })
      .persist();
  }
  return requested;
}

async function op(args: ReadonlyArray<string>): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  return run([...args], await makeProfile(), {});
}

const scopeFilter = (page: string): string =>
  encodeURIComponent(JSON.stringify([{ scope: { operator: "=", values: [page] } }]));

// fixture: live-capture 2026-12-10 (get_grid), the caller's My page grid
const MY_PAGE_GRID = {
  _type: "Grid",
  id: 9,
  rowCount: 1,
  columnCount: 1,
  options: {},
  widgets: [{
    _type: "GridWidget",
    id: 35,
    identifier: "work_packages_assigned",
    startRow: 1,
    endRow: 2,
    startColumn: 1,
    endColumn: 2,
    options: { name: "Work packages assigned to me", queryId: "40" },
  }],
  createdAt: "2025-08-20T08:14:01.755Z",
  updatedAt: "2026-10-26T04:48:31.825Z",
  _links: {
    attachments: { href: "/api/v3/grids/9/attachments" },
    addAttachment: { href: "/api/v3/grids/9/attachments", method: "post" },
    scope: { href: "/my/page", type: "text/html" },
    self: { href: "/api/v3/grids/9" },
    updateImmediately: { href: "/api/v3/grids/9", method: "patch" },
    update: { href: "/api/v3/grids/9/form", method: "post" },
  },
};

// fixture: live-capture 2026-12-10 (get_grid), a project overview grid;
// project identifier and title renamed, widget options trimmed
const OVERVIEW_GRID = {
  _type: "Grid",
  id: 32,
  rowCount: 3,
  columnCount: 2,
  options: {},
  widgets: [
    { _type: "GridWidget", id: 101, identifier: "project_description", startRow: 1, endRow: 3, startColumn: 1, endColumn: 2, options: {} },
    { _type: "GridWidget", id: 102, identifier: "project_status", startRow: 1, endRow: 2, startColumn: 2, endColumn: 3, options: {} },
    { _type: "GridWidget", id: 103, identifier: "work_packages_overview", startRow: 3, endRow: 4, startColumn: 1, endColumn: 3, options: {} },
  ],
  createdAt: "2025-12-30T04:39:25.310Z",
  updatedAt: "2025-12-30T04:39:25.310Z",
  _links: {
    attachments: { href: "/api/v3/grids/32/attachments" },
    scope: { href: "/projects/demo-project", type: "text/html" },
    self: { href: "/api/v3/grids/32" },
    updateImmediately: { href: "/api/v3/grids/32", method: "patch" },
    update: { href: "/api/v3/grids/32/form", method: "post" },
    project: { href: "/api/v3/projects/12", title: "Demo project" },
  },
};

// fixture: live-capture 2026-12-10 (list_grids), a board; name and scope renamed, widgets trimmed
const BOARD_GRID = {
  _type: "Grid",
  id: 99,
  name: "Sprint 1",
  rowCount: 1,
  columnCount: 2,
  options: { type: "action", attribute: "status" },
  widgets: [
    { _type: "GridWidget", id: 657, identifier: "work_package_query", startRow: 1, endRow: 2, startColumn: 1, endColumn: 2, options: { queryId: "810" } },
    { _type: "GridWidget", id: 658, identifier: "work_package_query", startRow: 1, endRow: 2, startColumn: 2, endColumn: 3, options: { queryId: "811" } },
  ],
  createdAt: "2026-12-09T09:57:47.632Z",
  updatedAt: "2026-12-09T09:57:47.632Z",
  _links: {
    scope: { href: "/projects/demo-project/boards", type: "text/html" },
    self: { href: "/api/v3/grids/99" },
    delete: { href: "/api/v3/grids/99", method: "delete" },
    project: { href: "/api/v3/projects/12", title: "Demo project" },
  },
};

// fixture: live-capture 2026-12-10 (get_project), trimmed
const PROJECT = {
  _type: "Project",
  id: 12,
  identifier: "demo-project",
  name: "Demo project",
  _links: { self: { href: "/api/v3/projects/12", title: "Demo project" } },
};

function gridsPage(elements: ReadonlyArray<unknown>, total = elements.length): unknown {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    pageSize: 100,
    offset: 1,
    _embedded: { elements },
    _links: { self: { href: "/api/v3/grids?offset=1&pageSize=100" } },
  };
}

describe("grid list", () => {
  test("lists every visible grid with its page and widget count, ignoring the default project", async () => {
    const requested = installApi([
      { path: "/api/v3/grids?pageSize=100", body: gridsPage([BOARD_GRID, OVERVIEW_GRID, MY_PAGE_GRID], 37) },
    ]);
    const result = await op(["grid", "list"]);
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME\s+SCOPE\s+WIDGETS$/);
    expect(lines[1]).toMatch(/^99\s+Sprint 1\s+\/projects\/demo-project\/boards\s+2$/);
    expect(lines[2]).toMatch(/^32\s+\/projects\/demo-project\s+3$/);
    expect(lines[3]).toMatch(/^9\s+\/my\/page\s+1$/);
    expect(result.stderr).toBe("Showing 3 of 37 records. Pass --all to fetch every result.\n");
    expect(requested).toEqual(["/api/v3/grids?pageSize=100"]);
  });

  test("--my-page, and --project with or without --boards, filter on the page scope", async () => {
    const myPage = `/api/v3/grids?filters=${scopeFilter("/my/page")}&pageSize=100`;
    const overview = `/api/v3/grids?filters=${scopeFilter("/projects/demo-project")}&pageSize=100`;
    const boards = `/api/v3/grids?filters=${scopeFilter("/projects/demo-project/boards")}&pageSize=100`;
    const requested = installApi([
      { path: myPage, body: gridsPage([MY_PAGE_GRID]) },
      { path: "/api/v3/projects/12", body: PROJECT },
      { path: overview, body: gridsPage([OVERVIEW_GRID]) },
      { path: boards, body: gridsPage([BOARD_GRID]) },
    ]);
    const mine = await op(["grid", "list", "--my-page", "--json", "--fields", "id,scope"]);
    expect(JSON.parse(mine.stdout)).toEqual([{ id: 9, scope: "/my/page" }]);
    expect((await op(["grid", "list", "--project", "12"])).exitCode).toBe(0);
    const board = await op(["grid", "list", "--project", "12", "--boards", "--json"]);
    expect(JSON.parse(board.stdout)[0]).toMatchObject({
      id: 99,
      name: "Sprint 1",
      scope: "/projects/demo-project/boards",
      widgetCount: 2,
      project: { id: 12, name: "Demo project" },
    });
    expect(requested).toEqual([myPage, "/api/v3/projects/12", overview, "/api/v3/projects/12", boards]);
  });

  test("flag misuse is refused before any request", async () => {
    const requested = installApi([]);
    const combined = await op(["grid", "list", "--my-page", "--project", "12"]);
    expect(combined.exitCode).toBe(1);
    expect(combined.stderr).toContain("--my-page and --project cannot be combined.");
    const boards = await op(["grid", "list", "--boards"]);
    expect(boards.exitCode).toBe(1);
    expect(boards.stderr).toContain("--boards needs --project");
    expect((await op(["grid", "list", "--fields", "nosuch"])).exitCode).toBe(1);
    expect(requested).toEqual([]);
  });
});

describe("grid get", () => {
  test("renders widgets one per line with the cells they cover", async () => {
    installApi([{ path: "/api/v3/grids/32", body: OVERVIEW_GRID }]);
    const result = await op(["grid", "get", "32"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^scope\s+\/projects\/demo-project$/m);
    expect(result.stdout).toMatch(/^widgets\s+project_description \(rows 1-2, column 1\)$/m);
    expect(result.stdout).toMatch(/^\s+project_status \(row 1, column 2\)$/m);
    expect(result.stdout).toMatch(/^\s+work_packages_overview \(row 3, columns 1-2\)$/m);
  });

  test("--json keeps the raw widget array", async () => {
    installApi([{ path: "/api/v3/grids/9", body: MY_PAGE_GRID }]);
    const result = await op(["grid", "get", "9", "--json", "--fields", "id,scope,widgets"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 9,
      scope: "/my/page",
      widgets: [{
        id: 35,
        identifier: "work_packages_assigned",
        startRow: 1,
        endRow: 2,
        startColumn: 1,
        endColumn: 2,
        options: { name: "Work packages assigned to me", queryId: "40" },
      }],
    });
  });

  test("a name is refused before any request, a missing id is NOT_FOUND", async () => {
    const requested = installApi([{ path: "/api/v3/grids/999", status: 404, body: { _type: "Error" } }]);
    const named = await op(["grid", "get", "Sprint 1"]);
    expect(named.exitCode).toBe(1);
    expect(named.stderr).toContain('grid "Sprint 1" is not an id.');
    expect(requested).toEqual([]);
    const missing = await op(["grid", "get", "999"]);
    expect(missing.exitCode).toBe(4);
    expect(missing.stderr).toContain("grid 999 does not exist or is not visible to you.");
  });
});
