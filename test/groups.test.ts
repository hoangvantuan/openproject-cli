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
  const root = await mkdtemp(join(tmpdir(), "groups-"));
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

const MEMBERSHIPS_OF = (id: number): string =>
  `/api/v3/memberships?filters=${encodeURIComponent(
    JSON.stringify([{ principal: { operator: "=", values: [String(id)] } }]),
  )}`;

/** Group links as the instance sends them to an admin. */
function groupLinks(id: number, name: string, members: ReadonlyArray<readonly [number, string]>): Record<string, unknown> {
  return {
    self: { href: `/api/v3/groups/${String(id)}`, title: name },
    memberships: { href: MEMBERSHIPS_OF(id), title: "Memberships" },
    delete: { href: `/api/v3/groups/${String(id)}`, method: "delete" },
    updateImmediately: { href: `/api/v3/groups/${String(id)}`, method: "patch" },
    members: members.map(([user, title]) => ({ href: `/api/v3/users/${String(user)}`, title })),
  };
}

// fixture: live-capture 2026-12-10 (list_groups), names neutral, two members dropped
const GROUP_23 = {
  _type: "Group", id: 23, name: "Designers",
  createdAt: "2026-06-04T10:26:12.978Z", updatedAt: "2026-11-19T07:10:33.139Z",
  organizationalUnit: false,
  _links: groupLinks(23, "Designers", [[15, "Alice Example"], [24, "Bob Example"]]),
};

// fixture: live-capture 2026-12-10 (list_groups), names neutral, members trimmed
const GROUP_22 = {
  _type: "Group", id: 22, name: "Developers",
  createdAt: "2026-05-02T08:00:00.000Z", updatedAt: "2026-11-02T08:00:00.000Z",
  organizationalUnit: false,
  _links: groupLinks(22, "Developers", [[15, "Alice Example"], [5, "Carol Example"], [18, "Dan Example"]]),
};

/** A user element as /api/v3/users/{id} and the principals walk send it (trimmed). */
function user(id: number, name: string, login: string): Record<string, unknown> {
  return {
    _type: "User", id, name, login, admin: false, status: "active",
    _links: { self: { href: `/api/v3/users/${String(id)}`, title: name } },
  };
}

// fixture: live-capture 2026-12-10 (get_group), names neutral, embedded members trimmed to 2
const GROUP_23_RECORD = {
  _embedded: { members: [user(15, "Alice Example", "alice"), user(24, "Bob Example", "bob")] },
  ...GROUP_23,
};

function collection(elements: ReadonlyArray<unknown>, total = elements.length): Record<string, unknown> {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    _embedded: { elements },
    _links: { self: { href: "/api/v3/groups" } },
  };
}

const GROUPS_PAGE = "/api/v3/groups?pageSize=100";

describe("group list", () => {
  test("shows id, name, and the member count of every group", async () => {
    const calls = installApi([{ path: GROUPS_PAGE, body: collection([GROUP_22, GROUP_23]) }]);
    const result = await op(["group", "list"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME\s+MEMBERS$/);
    expect(lines[1]).toMatch(/^22\s+Developers\s+3$/);
    expect(lines[2]).toMatch(/^23\s+Designers\s+2$/);
    expect(calls.map((call) => call.path)).toEqual([GROUPS_PAGE]);
  });

  test("--json keeps the flat record with its members, and warns when truncated", async () => {
    installApi([{ path: "/api/v3/groups?pageSize=1", body: collection([GROUP_23], 2) }]);
    const result = await op(["group", "list", "--json", "--limit", "1"]);
    expect(result.exitCode).toBe(0);
    const [row] = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(row?.name).toBe("Designers");
    expect(row?.members).toEqual([{ id: 15, name: "Alice Example" }, { id: 24, name: "Bob Example" }]);
    expect(result.stderr).toContain("Showing 1 of 2 records");
  });
});

const PRINCIPALS_PAGE = "/api/v3/principals?pageSize=100";

// fixture: live-capture 2026-12-10 (list_principals), trimmed to three users and the two groups
const PRINCIPALS = collection([
  user(15, "Alice Example", "alice"),
  user(24, "Bob Example", "bob"),
  user(5, "Carol Example", "carol"),
  { _type: "Group", id: 22, name: "Developers", _links: {} },
  { _type: "Group", id: 23, name: "Designers", _links: {} },
]);

const NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

describe("group get", () => {
  test("by name: one principals walk, then the group; members read as name (id)", async () => {
    const calls = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: "/api/v3/groups/23", body: GROUP_23_RECORD },
    ]);
    const result = await op(["group", "get", "Designers"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/members\s+Alice Example \(15\), Bob Example \(24\)/);
    expect(result.stdout).toMatch(/name\s+Designers/);
    expect(calls.map((call) => call.path)).toEqual([PRINCIPALS_PAGE, "/api/v3/groups/23"]);
  });

  test("by id: one read, and --json keeps members as id/name links", async () => {
    const calls = installApi([{ path: "/api/v3/groups/23", body: GROUP_23_RECORD }]);
    const result = await op(["group", "get", "23", "--json", "--fields", "id,members"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 23,
      members: [{ id: 15, name: "Alice Example" }, { id: 24, name: "Bob Example" }],
    });
    expect(calls).toHaveLength(1);
  });

  test("an unknown id is NOT_FOUND worded as a group", async () => {
    installApi([{ path: "/api/v3/groups/99", status: 404, body: NOT_FOUND }]);
    const result = await op(["group", "get", "99"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("group 99 was not found");
  });

  test("a user's name is not a group", async () => {
    installApi([{ path: PRINCIPALS_PAGE, body: PRINCIPALS }]);
    const result = await op(["group", "get", "Alice Example"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('group "Alice Example" not found');
    // Groups are read live, not stored metadata: no "meta refresh" advice.
    expect(result.stderr).toContain("op-cli group list");
    expect(result.stderr).not.toContain("meta refresh");
  });
});

// fixture: spec-schema (create_group), templated on the live get_group capture
const GROUP_40_CREATED = {
  _type: "Group", id: 40, name: "Reviewers",
  createdAt: "2026-12-10T09:00:00.000Z", updatedAt: "2026-12-10T09:00:00.000Z",
  organizationalUnit: false,
  _links: groupLinks(40, "Reviewers", [[15, "Alice Example"], [24, "Bob Example"]]),
};

// fixture: spec-schema (create_group 422), message as the instance words a taken name
const NAME_TAKEN = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
  message: "Name has already been taken.",
  _embedded: { details: { attribute: "name" } },
};

describe("group create", () => {
  test("resolves members by login and id, then POSTs the name and member links", async () => {
    const calls = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: "/api/v3/users/24", body: user(24, "Bob Example", "bob") },
      { method: "POST", path: "/api/v3/groups", status: 201, body: GROUP_40_CREATED },
    ]);
    const result = await op(["group", "create", "Reviewers", "--member", "alice", "--member", "24", "--json"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const post = calls.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({
      name: "Reviewers",
      _links: { members: [{ href: "/api/v3/users/15" }, { href: "/api/v3/users/24" }] },
    });
    expect((JSON.parse(result.stdout) as { id: number }).id).toBe(40);
  });

  test("several members by name or login cost one principals walk", async () => {
    const calls = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { method: "POST", path: "/api/v3/groups", status: 201, body: GROUP_40_CREATED },
    ]);
    const result = await op(["group", "create", "Reviewers", "--member", "alice", "--member", "Bob Example"]);
    expect(result.exitCode).toBe(0);
    expect(calls.filter((call) => call.path === PRINCIPALS_PAGE)).toHaveLength(1);
    const post = calls.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({
      name: "Reviewers",
      _links: { members: [{ href: "/api/v3/users/15" }, { href: "/api/v3/users/24" }] },
    });
  });

  test("without members it sends only the name", async () => {
    const calls = installApi([
      { method: "POST", path: "/api/v3/groups", status: 201, body: { ...GROUP_40_CREATED, _links: groupLinks(40, "Reviewers", []) } },
    ]);
    const result = await op(["group", "create", "Reviewers"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ name: "Reviewers" });
    expect(result.stdout).toMatch(/name\s+Reviewers/);
  });

  test("an empty name is refused before any traffic", async () => {
    const calls = installApi([]);
    const result = await op(["group", "create", "  "]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR] the group name is empty.");
    expect(calls).toHaveLength(0);
  });

  test("a refusal quotes the instance's reason", async () => {
    installApi([{ method: "POST", path: "/api/v3/groups", status: 422, body: NAME_TAKEN }]);
    const result = await op(["group", "create", "Designers"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Name has already been taken.");
  });

  test("a --fields typo after the write still says the group was created", async () => {
    installApi([{ method: "POST", path: "/api/v3/groups", status: 201, body: GROUP_40_CREATED }]);
    const result = await op(["group", "create", "Reviewers", "--fields", "nmae"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("group 40 was created");
  });
});

const MEMBERSHIP_COUNT_23 = `${MEMBERSHIPS_OF(23)}&pageSize=1`;

// fixture: live-capture 2026-12-10 (list_memberships, principal filter), element dropped: only total is read
const ONE_MEMBERSHIP = { _type: "Collection", total: 1, count: 1, pageSize: 1, offset: 1, _embedded: { elements: [] } };

/** The PATCH response for group 23 with the given members (spec-schema update_group, templated on get_group). */
function updated23(name: string, members: ReadonlyArray<readonly [number, string]>): Record<string, unknown> {
  return { ...GROUP_23, name, updatedAt: "2026-12-10T09:30:00.000Z", _links: groupLinks(23, name, members) };
}

describe("group update", () => {
  test("--add-member PATCHes the full member list: the current members plus the new one", async () => {
    const calls = installApi([
      { path: "/api/v3/groups/23", body: GROUP_23_RECORD },
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      {
        method: "PATCH", path: "/api/v3/groups/23",
        body: updated23("Designers", [[15, "Alice Example"], [24, "Bob Example"], [5, "Carol Example"]]),
      },
    ]);
    const result = await op(["group", "update", "23", "--add-member", "carol", "--yes"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const patch = calls.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "")).toEqual({
      _links: {
        members: [{ href: "/api/v3/users/15" }, { href: "/api/v3/users/24" }, { href: "/api/v3/users/5" }],
      },
    });
    expect(result.stdout).toContain("Carol Example (5)");
  });

  test("without --yes a removal previews who loses the group's roles in how many projects, and writes nothing", async () => {
    const calls = installApi([
      { path: "/api/v3/groups/23", body: GROUP_23_RECORD },
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: MEMBERSHIP_COUNT_23, body: ONE_MEMBERSHIP },
    ]);
    const result = await op(["group", "update", "Designers", "--remove-member", "bob"]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("[CONFIRMATION_REQUIRED] group update refuses to change group Designers (23)");
    expect(result.stderr).toContain("remove Bob Example (24)");
    expect(result.stderr).toContain("1 project");
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  test("--remove-member --yes PATCHes the members that remain", async () => {
    const calls = installApi([
      { path: "/api/v3/groups/23", body: GROUP_23_RECORD },
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: MEMBERSHIP_COUNT_23, body: ONE_MEMBERSHIP },
      { method: "PATCH", path: "/api/v3/groups/23", body: updated23("Designers", [[15, "Alice Example"]]) },
    ]);
    const result = await op(["group", "update", "23", "--remove-member", "bob", "--yes", "--json", "--fields", "id,members"]);
    expect(result.exitCode).toBe(0);
    const patch = calls.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "")).toEqual({ _links: { members: [{ href: "/api/v3/users/15" }] } });
    expect(JSON.parse(result.stdout)).toEqual({ id: 23, members: [{ id: 15, name: "Alice Example" }] });
  });

  test("--name alone sends only the name, so the members stay as they are", async () => {
    const calls = installApi([
      { path: "/api/v3/groups/23", body: GROUP_23_RECORD },
      {
        method: "PATCH", path: "/api/v3/groups/23",
        body: updated23("UX", [[15, "Alice Example"], [24, "Bob Example"]]),
      },
    ]);
    const result = await op(["group", "update", "23", "--name", "UX", "--yes"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(calls.find((call) => call.method === "PATCH")?.body ?? "")).toEqual({ name: "UX" });
  });

  test("a change that is already true writes nothing and needs no --yes", async () => {
    const calls = installApi([
      { path: "/api/v3/groups/23", body: GROUP_23_RECORD },
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
    ]);
    const result = await op(["group", "update", "23", "--add-member", "alice", "--remove-member", "carol"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("nothing to change");
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  test("no change flag, or one user both added and removed, is refused before any traffic", async () => {
    const calls = installApi([]);
    const none = await op(["group", "update", "23", "--yes"]);
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toContain("group update needs at least one change");
    const both = await op(["group", "update", "23", "--add-member", "bob", "--remove-member", "bob"]);
    expect(both.exitCode).toBe(1);
    expect(both.stderr).toContain("[USAGE_ERROR]");
    const fields = await op(["group", "update", "23", "--name", "Ops", "--yes", "--fields", "nope"]);
    expect(fields.exitCode).toBe(1);
    expect(fields.stderr).toContain('field "nope" is not a column');
    expect(calls).toHaveLength(0);
  });
});

describe("group delete", () => {
  const READS = [
    { path: PRINCIPALS_PAGE, body: PRINCIPALS },
    { path: "/api/v3/groups/23", body: GROUP_23_RECORD },
    { path: MEMBERSHIP_COUNT_23, body: ONE_MEMBERSHIP },
  ] as const;

  test("without --confirm it previews members and project memberships, and writes nothing", async () => {
    const calls = installApi([...READS]);
    const result = await op(["group", "delete", "Designers"]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("group delete refuses to remove group Designers (23) without confirmation.");
    expect(result.stderr).toContain("2 members");
    expect(result.stderr).toContain("1 project");
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  test("--yes and a wrong --confirm are refused", async () => {
    const calls = installApi([...READS]);
    const yes = await op(["group", "delete", "Designers", "--yes"]);
    expect(yes.exitCode).toBe(10);
    expect(yes.stderr).toContain("does not accept --yes");
    const wrong = await op(["group", "delete", "Designers", "--confirm", "Developers"]);
    expect(wrong.exitCode).toBe(10);
    expect(wrong.stderr).toContain('--confirm "Developers" does not match group Designers (23)');
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  test("the group's exact name or id confirms; a 202 is reported as accepted, not done", async () => {
    const calls = installApi([
      ...READS,
      { method: "DELETE", path: "/api/v3/groups/23", status: 202 },
    ]);
    const byName = await op(["group", "delete", "Designers", "--confirm", "Designers"]);
    expect(byName.stderr).toBe("");
    expect(byName.exitCode).toBe(0);
    expect(byName.stdout).toBe(
      "Deletion of group Designers (23) was accepted; OpenProject removes it in the background.\n",
    );
    const byId = await op(["group", "delete", "23", "--confirm", "23"]);
    expect(byId.exitCode).toBe(0);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(2);
  });
});
