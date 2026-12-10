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
  const root = await mkdtemp(join(tmpdir(), "sprints-"));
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

/**
 * Installs exactly the listed endpoints; anything else fails the run (net
 * connect disabled), so a green test proves no extra traffic.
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

// fixture: live-capture 2026-12-10 (list_sprints), one element of the collection
const SPRINT_43 = {
  _type: "Sprint", id: 43, name: "Sprint 1",
  startDate: null, finishDate: null, startedAt: null, completedAt: null,
  createdAt: "2026-06-25T07:41:56.710Z", updatedAt: "2026-06-25T07:41:56.710Z",
  _links: {
    self: { href: "/api/v3/sprints/43", title: "Sprint 1" },
    status: { href: "urn:openproject-org:api:v3:sprints:status:in_planning", title: "In planning" },
    definingWorkspace: { href: "/api/v3/projects/12", title: "test project" },
  },
};

// fixture: live-capture 2026-12-10 (list_sprints), names and project renamed
const SPRINT_63 = {
  _type: "Sprint", id: 63, name: "Board",
  startDate: "2026-12-07", finishDate: "2026-12-11", startedAt: null, completedAt: null,
  createdAt: "2026-12-01T06:10:23.126Z", updatedAt: "2026-12-07T06:10:23.126Z",
  _links: {
    self: { href: "/api/v3/sprints/63", title: "Board" },
    status: { href: "urn:openproject-org:api:v3:sprints:status:active", title: "Active" },
    definingWorkspace: { href: "/api/v3/projects/13", title: "Operations" },
  },
};

// fixture: live-capture 2026-12-10 (get_sprint), _embedded.definingWorkspace dropped
const SPRINT_43_RECORD = { ...SPRINT_43 };

// fixture: live-capture 2026-12-10 (get_sprint, unknown id)
const NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

// fixture: live-capture 2026-12-10 (view_project), links trimmed
const PROJECT_12 = {
  _type: "Project", id: 12, identifier: "test-project", name: "test project",
  active: true, public: false,
  _links: { self: { href: "/api/v3/projects/12", title: "test project" } },
};

function collection(
  elements: ReadonlyArray<unknown>,
  self: string,
  extra: { total?: number; next?: string } = {},
): Record<string, unknown> {
  return {
    _type: "Collection",
    total: extra.total ?? elements.length,
    count: elements.length,
    _embedded: { elements },
    _links: {
      self: { href: self },
      ...(extra.next === undefined ? {} : { nextByOffset: { href: extra.next } }),
    },
  };
}

const ALL_SPRINTS = "/api/v3/sprints?pageSize=100";
const DEFINED_IN_12 = `/api/v3/sprints?filters=${encodeURIComponent(
  JSON.stringify([{ definingWorkspace: { operator: "=", values: ["12"] } }]),
)}&pageSize=100`;

describe("sprint list", () => {
  test("lists every visible sprint with its status key and defining project", async () => {
    const requested = installApi([
      { path: ALL_SPRINTS, body: collection([SPRINT_63, SPRINT_43], ALL_SPRINTS) },
    ]);
    const result = await op(["sprint", "list"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME\s+START\s+FINISH\s+STATUS\s+PROJECT$/);
    expect(lines[1]).toMatch(/^63\s+Board\s+2026-12-07\s+2026-12-11\s+active\s+Operations$/);
    expect(lines[2]).toMatch(/^43\s+Sprint 1\s+in_planning\s+test project$/);
    expect(requested).toEqual([ALL_SPRINTS]);
  });

  test("--json keeps the flat record, status title included", async () => {
    installApi([{ path: ALL_SPRINTS, body: collection([SPRINT_43], ALL_SPRINTS) }]);
    const result = await op(["sprint", "list", "--json", "--fields", "id,status,definingWorkspace"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 43, status: { id: null, name: "In planning" }, definingWorkspace: { id: 12, name: "test project" } },
    ]);
  });

  test("--project filters on the defining project", async () => {
    const requested = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: DEFINED_IN_12, body: collection([SPRINT_43], DEFINED_IN_12) },
    ]);
    const result = await op(["sprint", "list", "--project", "12", "--json", "--fields", "id"]);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual([{ id: 43 }]);
    expect(requested).toContain(DEFINED_IN_12);
  });

  test("a limited page says how many more exist", async () => {
    const first = "/api/v3/sprints?pageSize=1";
    installApi([{
      path: first,
      body: collection([SPRINT_63], first, { total: 30, next: "/api/v3/sprints?filters=%5B%5D&offset=2&pageSize=1" }),
    }]);
    const result = await op(["sprint", "list", "--limit", "1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("Showing 1 of 30 sprints. Pass --all to fetch every result.\n");
  });

  test("--all --json walks nextByOffset and emits NDJSON", async () => {
    const first = "/api/v3/sprints?pageSize=1";
    const second = "/api/v3/sprints?filters=%5B%5D&offset=2&pageSize=1";
    installApi([
      { path: "/api/v3/", body: { maximumAPIV3PageSize: 1 } },
      { path: first, body: collection([SPRINT_63], first, { total: 2, next: second }) },
      { path: second, body: collection([SPRINT_43], second, { total: 2 }) },
    ]);
    const result = await op(["sprint", "list", "--all", "--json", "--fields", "id,name"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('{"id":63,"name":"Board"}\n{"id":43,"name":"Sprint 1"}\n');
  });

  test("--all renders one table with status keys", async () => {
    const first = "/api/v3/sprints?pageSize=1";
    const second = "/api/v3/sprints?filters=%5B%5D&offset=2&pageSize=1";
    installApi([
      { path: "/api/v3/", body: { maximumAPIV3PageSize: 1 } },
      { path: first, body: collection([SPRINT_63], first, { total: 2, next: second }) },
      { path: second, body: collection([SPRINT_43], second, { total: 2 }) },
    ]);
    const result = await op(["sprint", "list", "--all", "--fields", "id,status"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      expect.stringMatching(/^ID\s+STATUS$/),
      expect.stringMatching(/^63\s+active$/),
      expect.stringMatching(/^43\s+in_planning$/),
    ]);
  });

  test("a 404 on the sprints root means the instance lacks Backlogs", async () => {
    installApi([{ path: ALL_SPRINTS, status: 404, body: NOT_FOUND }]);
    const result = await op(["sprint", "list", "--json"]);
    expect(result.exitCode).not.toBe(0);
    const error = JSON.parse(result.stderr).error;
    expect(error.code).toBe("FEATURE_UNAVAILABLE");
    expect(error.message).toContain("Backlogs");
  });

  test.each([
    [["--fields", "nope"], "nope"],
    [["--limit", "0"], "--limit"],
  ])("misuse %j exits 1 before any request", async (args, mention) => {
    const requested = installApi([]);
    const result = await op(["sprint", "list", ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain(mention);
    expect(requested).toEqual([]);
  });

  test("--help says --project means the defining project", async () => {
    const help = await run(["sprint", "list", "--help"], {}, {});
    expect(help.stdout.replace(/\s+/g, " ")).toContain("only sprints defined in this project, not those shared into it");
  });
});

describe("sprint get", () => {
  test("renders one sprint as FIELD/VALUE, and --json flat", async () => {
    installApi([{ path: "/api/v3/sprints/43", body: SPRINT_43_RECORD }]);
    const table = await op(["sprint", "get", "43"]);
    expect(table.exitCode).toBe(0);
    expect(table.stdout).toMatch(/^FIELD\s+VALUE/);
    expect(table.stdout).toMatch(/definingWorkspace\s+test project/);
    // The same status key as `sprint list`, not the localized title.
    expect(table.stdout).toMatch(/\nstatus\s+in_planning\n/);
    const json = await op(["sprint", "get", "43", "--json", "--fields", "id,name,definingWorkspace"]);
    expect(JSON.parse(json.stdout)).toEqual({
      id: 43, name: "Sprint 1", definingWorkspace: { id: 12, name: "test project" },
    });
  });

  test("a name instead of an id is refused before any request", async () => {
    const requested = installApi([]);
    const result = await op(["sprint", "get", "Sprint 1"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('sprint "Sprint 1" is not an id');
    expect(requested).toEqual([]);
  });

  test("a missing sprint is NOT_FOUND, not FEATURE_UNAVAILABLE", async () => {
    installApi([{ path: "/api/v3/sprints/999", status: 404, body: NOT_FOUND }]);
    const result = await op(["sprint", "get", "999"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND]");
  });
});
