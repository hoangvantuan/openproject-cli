import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

const INSTANCE_URL = "https://openproject.example";

let root: string;
let env: Record<string, string>;
let mockAgent: MockAgent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-time-activity-"));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({ default_profile: "default", profiles: { default: { url: INSTANCE_URL } } }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: join(root, "cache") };
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

afterEach(async () => {
  await mockAgent.close();
  setGlobalDispatcher(new Agent());
  await rm(root, { recursive: true, force: true });
});

function pool() {
  return mockAgent.get(INSTANCE_URL);
}

// fixture: live-capture 2026-12-10 (get_time_entries_activity; embedded
// projects trimmed to the fields the CLI reads, other projects renamed)
const ACTIVITY = {
  _type: "TimeEntriesActivity",
  id: 1,
  name: "Management",
  position: 3,
  default: true,
  _embedded: {
    projects: [
      { _type: "Project", id: 22, identifier: "proj-26007", name: "Project Alpha" },
      { _type: "Project", id: 12, identifier: "test-project", name: "test project" },
    ],
  },
  _links: {
    self: { href: "/api/v3/time_entries/activities/1", title: "Management" },
    projects: [
      { href: "/api/v3/projects/proj-26007", title: "Project Alpha" },
      { href: "/api/v3/projects/test-project", title: "test project" },
    ],
  },
};

// fixture: spec-example (get_time_entries_activity; no embedded projects,
// identifier hrefs only)
const ACTIVITY_LINKS_ONLY = {
  _type: "TimeEntriesActivity",
  id: 18,
  name: "Management",
  position: 8,
  default: false,
  _embedded: { projects: [] },
  _links: {
    self: { href: "/api/v3/time_entries/activities/18", title: "Management" },
    projects: [
      { href: "/api/v3/projects/death_star_v2", title: "DeathStarV2" },
      { href: "/api/v3/projects/star_killer_base", title: "StarKillerBase" },
    ],
  },
};

function project(id: number, identifier: string, name: string): Record<string, unknown> {
  return {
    _type: "Project",
    id,
    identifier,
    name,
    active: true,
    public: false,
    _links: {
      self: { href: `/api/v3/projects/${String(id)}`, title: name },
      delete: { href: `/api/v3/projects/${String(id)}`, method: "delete" },
    },
  };
}

// fixture: live-capture 2026-12-10 (list_available_projects_for_time_entries;
// projects trimmed and renamed). The nextByOffset link really points at
// the generic projects collection.
const AVAILABLE_PAGE_1 = {
  _type: "Collection",
  total: 3,
  count: 2,
  pageSize: 2,
  offset: 1,
  _embedded: {
    elements: [project(79, "team-lead", "Team Lead"), project(12, "test-project", "test project")],
  },
  _links: {
    self: { href: "/api/v3/projects?filters=%5B%5D&offset=1&pageSize=2" },
    nextByOffset: { href: "/api/v3/projects?filters=%5B%5D&offset=2&pageSize=2" },
  },
};

// fixture: live-capture 2026-12-10 (list_available_projects_for_time_entries, page 2)
const AVAILABLE_PAGE_2 = {
  _type: "Collection",
  total: 3,
  count: 1,
  pageSize: 2,
  offset: 2,
  _embedded: { elements: [project(10, "dept-it", "Department IT")] },
  _links: {
    self: { href: "/api/v3/projects?filters=%5B%5D&offset=2&pageSize=2" },
    previousByOffset: { href: "/api/v3/projects?filters=%5B%5D&offset=1&pageSize=2" },
  },
};

describe("time activity-get", () => {
  test("shows the activity as a FIELD/VALUE table with project names", async () => {
    pool().intercept({ path: "/api/v3/time_entries/activities/1", method: "GET" })
      .reply(200, ACTIVITY);
    const result = await run(["time", "activity-get", "1"], env, {});
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("name      Management");
    expect(result.stdout).toContain("default   true");
    expect(result.stdout).toContain("projects  Project Alpha, test project");
  });

  test("--json emits the flat record with project ids from the embedded projects", async () => {
    pool().intercept({ path: "/api/v3/time_entries/activities/1", method: "GET" })
      .reply(200, ACTIVITY);
    const result = await run(["time", "activity-get", "1", "--json"], env, {});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1,
      name: "Management",
      position: 3,
      default: true,
      projects: [
        { id: 22, name: "Project Alpha" },
        { id: 12, name: "test project" },
      ],
    });
  });

  test("identifier hrefs never turn their trailing digits into an id", async () => {
    pool().intercept({ path: "/api/v3/time_entries/activities/18", method: "GET" })
      .reply(200, {
        ...ACTIVITY_LINKS_ONLY,
        _links: {
          ...ACTIVITY_LINKS_ONLY._links,
          projects: [
            ...ACTIVITY_LINKS_ONLY._links.projects,
            { href: "/api/v3/projects/proj-26007", title: "Project Alpha" },
          ],
        },
      });
    const result = await run(["time", "activity-get", "18", "--fields", "projects", "--json"], env, {});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      projects: [
        { id: null, name: "DeathStarV2" },
        { id: null, name: "StarKillerBase" },
        { id: null, name: "Project Alpha" },
      ],
    });
  });

  test("an unknown --fields name exits 1 before any traffic", async () => {
    const result = await run(["time", "activity-get", "1", "--fields", "nme"], env, {});
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nme" is not a column');
  });

  test("a non-id reference exits 1 without any request", async () => {
    const result = await run(["time", "activity-get", "Management"], env, {});
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('time entry activity "Management" is not an id');
  });

  test("a missing activity exits 4", async () => {
    pool().intercept({ path: "/api/v3/time_entries/activities/999", method: "GET" })
      .reply(404, {
        _type: "Error",
        errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
        message: "The requested resource could not be found.",
      });
    const result = await run(["time", "activity-get", "999"], env, {});
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("NOT_FOUND");
  });
});

describe("time available-projects", () => {
  test("lists ID, IDENTIFIER, NAME and warns when the page is truncated", async () => {
    pool().intercept({ path: "/api/v3/time_entries/available_projects?pageSize=2", method: "GET" })
      .reply(200, AVAILABLE_PAGE_1);
    const result = await run(["time", "available-projects", "--limit", "2"], env, {});
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")[0]).toMatch(/^ID\s+IDENTIFIER\s+NAME$/);
    expect(result.stdout).toContain("test-project");
    expect(result.stderr).toContain("Showing 2 of 3 projects. Pass --all");
  });

  test("--all keeps walking this endpoint, not the projects collection its next link names", async () => {
    pool().intercept({ path: "/api/v3/", method: "GET" })
      .reply(200, { maximumAPIV3PageSize: 2 });
    pool().intercept({ path: "/api/v3/time_entries/available_projects?pageSize=2", method: "GET" })
      .reply(200, AVAILABLE_PAGE_1);
    pool().intercept({
      path: "/api/v3/time_entries/available_projects?offset=2&pageSize=2",
      method: "GET",
    }).reply(200, AVAILABLE_PAGE_2);
    const result = await run(["time", "available-projects", "--all", "--json"], env, {});
    expect(result.exitCode).toBe(0);
    const ids = result.stdout.trim().split("\n").map((line) => (JSON.parse(line) as { id: number }).id);
    expect(ids).toEqual([79, 12, 10]);
  });

  test("--fields narrows the JSON rows", async () => {
    pool().intercept({ path: "/api/v3/time_entries/available_projects?pageSize=100", method: "GET" })
      .reply(200, { ...AVAILABLE_PAGE_2, total: 1 });
    const result = await run(["time", "available-projects", "--json", "--fields", "id,identifier"], env, {});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 10, identifier: "dept-it" }]);
  });

  test("a missing permission exits with PERMISSION_DENIED", async () => {
    pool().intercept({ path: "/api/v3/time_entries/available_projects?pageSize=100", method: "GET" })
      .reply(403, {
        _type: "Error",
        errorIdentifier: "urn:openproject-org:api:v3:errors:MissingPermission",
        message: "You are not authorized to access this resource.",
      });
    const result = await run(["time", "available-projects"], env, {});
    expect(result.stderr).toContain("PERMISSION_DENIED");
    expect(result.exitCode).not.toBe(0);
  });
});

describe("time list activity", () => {
  // fixture: live-capture 2026-12-10 (list_time_entries; an entry of another
  // project whose activity link is genuinely unset on the instance)
  const ENTRY = {
    _type: "TimeEntry",
    id: 3665,
    hours: "PT1H",
    spentOn: "2026-12-09",
    comment: { format: "plain", raw: "", html: "" },
    _links: {
      self: { href: "/api/v3/time_entries/3665" },
      project: { href: "/api/v3/projects/16", title: "Project Beta" },
      workPackage: { href: "/api/v3/work_packages/3500", title: "Some task" },
      user: { href: "/api/v3/users/7", title: "Alice Example" },
      activity: { href: null },
    },
  };

  test("an unset activity link stays an explicit null link, a set one keeps id and name", async () => {
    pool().intercept({
      path: (path) => path.startsWith("/api/v3/time_entries?"),
      method: "GET",
    }).reply(200, {
      _type: "Collection",
      total: 2,
      count: 2,
      _embedded: {
        elements: [
          ENTRY,
          {
            ...ENTRY,
            id: 3669,
            _links: {
              ...ENTRY._links,
              activity: { href: "/api/v3/time_entries/activities/4", title: "Verify" },
            },
          },
        ],
      },
      _links: { self: { href: "/api/v3/time_entries" } },
    });
    const result = await run(["time", "list", "--json"], env, {});
    expect(result.exitCode).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ activity: unknown }>;
    expect(rows.map((row) => row.activity)).toEqual([
      { id: null, name: null },
      { id: 4, name: "Verify" },
    ]);
  });
});
