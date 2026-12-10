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
  root = await mkdtemp(join(tmpdir(), "op-cli-wp-available-"));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      profiles: { default: { url: INSTANCE_URL } },
    }),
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

const pool = (): ReturnType<MockAgent["get"]> => mockAgent.get(INSTANCE_URL);

// fixture: live-capture 2026-12-10 (list_available_assignees_for_work_package),
// trimmed to one user, names and email scrubbed; the Group element follows
// the spec's principal shape (the instance has no group to capture).
const AVAILABLE_ASSIGNEES = {
  _type: "Collection",
  total: 2,
  count: 2,
  _embedded: {
    elements: [
      {
        _type: "User",
        id: 7,
        name: "Alice Example",
        createdAt: "2026-10-19T04:23:19.971Z",
        updatedAt: "2026-11-25T09:23:28.590Z",
        login: "alice",
        admin: false,
        firstName: "Alice",
        lastName: "Example",
        email: "alice@openproject.example",
        avatar: "https://openproject.example/users/7/avatar",
        status: "active",
        identityUrl: null,
        language: "en",
        _links: {
          self: { href: "/api/v3/users/7", title: "Alice Example" },
          memberships: {
            href: "/api/v3/memberships?filters=%5B%7B%22principal%22%3A%7B%22operator%22%3A%22%3D%22%2C%22values%22%3A%5B%227%22%5D%7D%7D%5D",
            title: "Memberships",
          },
          showUser: { href: "/users/7", type: "text/html" },
          updateImmediately: { href: "/api/v3/users/7", title: "Update alice", method: "patch" },
          lock: { href: "/api/v3/users/7/lock", title: "Set lock on alice", method: "post" },
          delete: { href: "/api/v3/users/7", title: "Delete alice", method: "delete" },
        },
      },
      {
        _type: "Group",
        id: 9,
        name: "Developers",
        _links: { self: { href: "/api/v3/groups/9", title: "Developers" } },
      },
    ],
  },
  _links: { self: { href: "/api/v3/principals?filters=%5B%5D" } },
};

describe("wp available-assignees", () => {
  test("lists id, name and principal type", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/available_assignees?pageSize=100", method: "GET" })
      .reply(200, AVAILABLE_ASSIGNEES);

    const result = await run(["wp", "available-assignees", "12"], env, {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    for (const cell of ["ID", "NAME", "TYPE", "Alice Example", "User", "Developers", "Group"]) {
      expect(result.stdout).toContain(cell);
    }
  });

  test("--json keeps the flat record and names the principal type", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/available_assignees?pageSize=100", method: "GET" })
      .reply(200, AVAILABLE_ASSIGNEES);

    const result = await run(["wp", "available-assignees", "12", "--json"], env, {});

    const rows = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(rows).toMatchObject([
      { id: 7, name: "Alice Example", login: "alice", type: "User" },
      { id: 9, name: "Developers", type: "Group" },
    ]);
    // Operations (lock, delete) are not data (ADR-0003).
    expect(rows[0]).not.toHaveProperty("lock");
    expect(rows[0]).not.toHaveProperty("delete");
  });

  test("a work package reference that is not an id is refused before traffic", async () => {
    const result = await run(["wp", "available-assignees", "abc"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not an id");
  });

  test("a missing work package is NOT_FOUND", async () => {
    pool().intercept({ path: "/api/v3/work_packages/99/available_assignees?pageSize=100", method: "GET" })
      .reply(404, { _type: "Error", message: "not found" });

    const result = await run(["wp", "available-assignees", "99", "--json"], env, {});

    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

test("--help says --project does not change the result where the record is addressed by id", async () => {
  for (const command of [
    ["wp", "relation-candidates"],
    ["wp", "available-projects"],
    ["time", "available-projects"],
    ["wp", "relation-get"],
  ]) {
    const help = await run([...command, "--help"], {}, {});
    expect(help.exitCode, command.join(" ")).toBe(0);
    expect(help.stdout.replace(/\s+/g, " "), command.join(" ")).toContain("does not change the result here");
  }
});

describe("wp available-watchers", () => {
  test("lists the users that may watch the work package", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/available_watchers?pageSize=100", method: "GET" })
      .reply(200, {
        ...AVAILABLE_ASSIGNEES,
        total: 1,
        count: 1,
        _embedded: { elements: [AVAILABLE_ASSIGNEES._embedded.elements[0]] },
      });

    const result = await run(["wp", "available-watchers", "12", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject([{ id: 7, name: "Alice Example", type: "User" }]);
  });

  test("--all keeps walking this endpoint, not the users collection its next link names", async () => {
    // fixture: live-capture 2026-12-10 (list_available_watchers, pageSize=1):
    // self and nextByOffset name /api/v3/users.
    const alice = AVAILABLE_ASSIGNEES._embedded.elements[0];
    const bob = { _type: "User", id: 8, name: "Bob Example", _links: { self: { href: "/api/v3/users/8" } } };
    pool().intercept({ path: "/api/v3/", method: "GET" }).reply(200, { maximumAPIV3PageSize: 1 });
    pool().intercept({ path: "/api/v3/work_packages/12/available_watchers?pageSize=1", method: "GET" })
      .reply(200, {
        _type: "Collection",
        total: 2,
        count: 1,
        _embedded: { elements: [alice] },
        _links: {
          self: { href: "/api/v3/users?filters=%5B%5D&offset=1&pageSize=1" },
          nextByOffset: { href: "/api/v3/users?filters=%5B%5D&offset=2&pageSize=1" },
        },
      });
    pool().intercept({ path: "/api/v3/work_packages/12/available_watchers?offset=2&pageSize=1", method: "GET" })
      .reply(200, {
        _type: "Collection",
        total: 2,
        count: 1,
        _embedded: { elements: [bob] },
        _links: { self: { href: "/api/v3/users?filters=%5B%5D&offset=2&pageSize=1" } },
      });

    const result = await run(["wp", "available-watchers", "12", "--all", "--json"], env, {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const ids = result.stdout.trim().split("\n").map((line) => (JSON.parse(line) as { id: number }).id);
    expect(ids).toEqual([7, 8]);
  });
});

// fixture: live-capture 2026-12-10 (list_available_projects_for_work_package),
// trimmed to the sandbox project.
const AVAILABLE_PROJECTS = {
  _type: "Collection",
  total: 1,
  count: 1,
  pageSize: 100,
  offset: 1,
  _embedded: {
    elements: [
      {
        favorited: false,
        _type: "Project",
        id: 12,
        identifier: "test-project",
        name: "Test Project",
        active: true,
        public: false,
        description: { format: "markdown", raw: "", html: "" },
        createdAt: "2025-12-30T04:39:24.983Z",
        updatedAt: "2026-11-25T08:42:50.128Z",
        statusExplanation: { format: "markdown", raw: "", html: "" },
        _links: {
          self: { href: "/api/v3/projects/12", title: "Test Project" },
          createWorkPackage: { href: "/api/v3/workspaces/12/work_packages/form", method: "post" },
          workPackages: { href: "/api/v3/workspaces/12/work_packages" },
        },
      },
    ],
  },
  _links: {
    self: { href: "/api/v3/work_packages/12/available_projects?filters=%5B%5D&offset=1&pageSize=100" },
  },
};

describe("wp available-projects", () => {
  test("lists id, identifier and name of the projects it can move to", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/available_projects?pageSize=100", method: "GET" })
      .reply(200, AVAILABLE_PROJECTS);

    const result = await run(["wp", "available-projects", "12"], env, {});

    expect(result.exitCode).toBe(0);
    for (const cell of ["ID", "IDENTIFIER", "NAME", "test-project", "Test Project"]) {
      expect(result.stdout).toContain(cell);
    }
  });

  test("--fields projects the declared columns", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/available_projects?pageSize=100", method: "GET" })
      .reply(200, AVAILABLE_PROJECTS);

    const result = await run(
      ["wp", "available-projects", "12", "--json", "--fields", "id,identifier"],
      env,
      {},
    );

    expect(JSON.parse(result.stdout)).toEqual([{ id: 12, identifier: "test-project" }]);
  });
});

// fixture: live-capture 2026-12-10 (list_available_relation_candidates),
// trimmed to one candidate, subject and project scrubbed.
const CANDIDATES = {
  _type: "Collection",
  total: 1,
  count: 1,
  pageSize: 10,
  offset: 1,
  _embedded: {
    elements: [
      {
        _type: "WorkPackage",
        id: 13,
        displayId: "13",
        lockVersion: 1,
        subject: "Write the release notes",
        description: { format: "markdown", raw: "", html: "" },
        scheduleManually: true,
        startDate: null,
        dueDate: null,
        percentageDone: null,
        createdAt: "2026-05-07T02:10:00.000Z",
        updatedAt: "2026-05-20T09:00:00.000Z",
        readonly: true,
        _links: {
          self: { href: "/api/v3/work_packages/13", title: "Write the release notes" },
          update: { href: "/api/v3/work_packages/13/form", method: "post" },
          delete: { href: "/api/v3/work_packages/13", method: "delete" },
          exportPdf: { href: "/api/v3/work_packages/13/pdf", type: "application/pdf", title: "Export as PDF" },
          type: { href: "/api/v3/types/1", title: "Task" },
          status: { href: "/api/v3/statuses/12", title: "Closed" },
          project: { href: "/api/v3/projects/12", title: "Test Project" },
        },
      },
    ],
  },
};

describe("wp relation-candidates", () => {
  test("asks for relates candidates by default and lists them", async () => {
    pool().intercept({
      path: "/api/v3/work_packages/12/available_relation_candidates?type=relates",
      method: "GET",
    }).reply(200, CANDIDATES);

    const result = await run(["wp", "relation-candidates", "12"], env, {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    for (const cell of ["ID", "SUBJECT", "TYPE", "STATUS", "PROJECT",
      "Write the release notes", "Task", "Closed", "Test Project"]) {
      expect(result.stdout).toContain(cell);
    }
  });

  test("--type, --search and --limit become the API's type, query and pageSize", async () => {
    pool().intercept({
      path: "/api/v3/work_packages/12/available_relation_candidates?type=follows&query=release+notes&pageSize=5",
      method: "GET",
    }).reply(200, CANDIDATES);

    const result = await run(
      ["wp", "relation-candidates", "12", "--type", "Follows", "--search", "release notes",
        "--limit", "5", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject([
      { id: 13, subject: "Write the release notes", type: { id: 1, name: "Task" } },
    ]);
  });

  test("an unknown relation type is refused before traffic", async () => {
    const result = await run(["wp", "relation-candidates", "12", "--type", "sibling"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("relation type");
    expect(result.stderr).toContain("follows");
  });

  test("a bad --limit is refused before traffic", async () => {
    const result = await run(["wp", "relation-candidates", "12", "--limit", "0"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--limit");
  });

  test("a bad --fields name is refused before traffic", async () => {
    const result = await run(["wp", "relation-candidates", "12", "--fields", "nope"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not a column");
  });

  // The live instance answered total 1048, count 10 for an unfiltered search.
  test("more matches than shown says how to narrow, not --all", async () => {
    pool().intercept({
      path: "/api/v3/work_packages/12/available_relation_candidates?type=relates",
      method: "GET",
    }).reply(200, { ...CANDIDATES, total: 1048 });

    const result = await run(["wp", "relation-candidates", "12"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Showing 1 of 1048 candidates");
    expect(result.stderr).toContain("--search");
    expect(result.stderr).not.toContain("--all");
  });
});
