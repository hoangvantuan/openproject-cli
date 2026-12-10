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
  const root = await mkdtemp(join(tmpdir(), "placeholder-users-"));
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

function filtered(path: string, filters: ReadonlyArray<Record<string, unknown>>): string {
  return `${path}?filters=${encodeURIComponent(JSON.stringify(filters))}`;
}

const MEMBERSHIPS_OF = (id: number): string =>
  filtered("/api/v3/memberships", [{ principal: { operator: "=", values: [String(id)] } }]);

/** A placeholder user record as the instance sends it to an admin. */
function placeholder(id: number, name: string): Record<string, unknown> {
  return {
    _type: "PlaceholderUser",
    id,
    name,
    createdAt: "2026-12-10T09:00:00.000Z",
    updatedAt: "2026-12-10T09:00:00.000Z",
    status: "active",
    _links: {
      self: { href: `/api/v3/placeholder_users/${String(id)}`, title: name },
      memberships: { href: MEMBERSHIPS_OF(id), title: "Memberships" },
      updateImmediately: { href: `/api/v3/placeholder_users/${String(id)}`, title: `Update ${name}`, method: "patch" },
      delete: { href: `/api/v3/placeholder_users/${String(id)}`, title: `Delete ${name}`, method: "delete" },
      showUser: { href: `/placeholder_users/${String(id)}`, type: "text/html" },
    },
  };
}

// fixture: spec-example (get_placeholder_user), with the status an admin sees (spec PlaceholderUserModel);
// the flat keys match a live create/get on 2026-12-10 (throwaway record, deleted)
const PLACEHOLDER_27 = placeholder(27, "Akolyth");
// fixture: spec-schema (list_placeholder_users), templated on the spec example
const PLACEHOLDER_28 = placeholder(28, "Designer TBD");

function collection(elements: ReadonlyArray<unknown>, total = elements.length): Record<string, unknown> {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    _embedded: { elements },
    _links: { self: { href: "/api/v3/placeholder_users" } },
  };
}

const LIST_PAGE = "/api/v3/placeholder_users?pageSize=100";
const PRINCIPALS_PAGE = "/api/v3/principals?pageSize=100";

// fixture: spec-schema (list_principals), one user, one group and the two placeholder users
const PRINCIPALS = collection([
  { _type: "User", id: 15, name: "Alice Example", login: "alice", _links: {} },
  { _type: "Group", id: 23, name: "Designers", _links: {} },
  PLACEHOLDER_27,
  PLACEHOLDER_28,
]);

const NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

describe("placeholder-user list", () => {
  test("shows id, name, and creation time of every placeholder user", async () => {
    const calls = installApi([{ path: LIST_PAGE, body: collection([PLACEHOLDER_27, PLACEHOLDER_28]) }]);
    const result = await op(["placeholder-user", "list"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME\s+CREATED$/);
    expect(lines[1]).toMatch(/^27\s+Akolyth\s+2026-12-10T09:00:00.000Z$/);
    expect(lines[2]).toMatch(/^28\s+Designer TBD\s+/);
    expect(calls.map((call) => call.path)).toEqual([LIST_PAGE]);
  });

  test("--search filters by name and --group by the group's id, resolved by name", async () => {
    const page = `${filtered("/api/v3/placeholder_users", [
      { name: { operator: "~", values: ["TBD"] } },
      { group: { operator: "=", values: ["23"] } },
    ])}&pageSize=100`;
    const calls = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: page, body: collection([PLACEHOLDER_28]) },
    ]);
    const result = await op(["placeholder-user", "list", "--search", "TBD", "--group", "Designers", "--json"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect((JSON.parse(result.stdout) as Array<{ id: number }>).map((row) => row.id)).toEqual([28]);
    expect(calls.map((call) => call.path)).toEqual([PRINCIPALS_PAGE, page]);
  });

  test("an empty --search is refused before any request", async () => {
    const calls = installApi([]);
    const result = await op(["placeholder-user", "list", "--search", ""]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--search is empty");
    expect(calls).toHaveLength(0);
  });

  test("a 404 on the collection is FEATURE_UNAVAILABLE naming the Enterprise feature", async () => {
    installApi([{ path: LIST_PAGE, status: 404, body: NOT_FOUND }]);
    const result = await op(["placeholder-user", "list"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE] The instance does not offer Placeholder users");
    expect(result.stderr).toContain("Enterprise only");
  });
});

const CONFIGURATION = "/api/v3/configuration";
// fixture: live-capture 2026-12-10 (get_configuration), availableFeatures trimmed
const OFFERED = { _type: "Configuration", availableFeatures: ["custom_actions", "placeholder_users"] };
// fixture: spec-schema (get_configuration), a Community instance without the key
const NOT_OFFERED = { _type: "Configuration", availableFeatures: ["custom_actions"] };

describe("placeholder-user get", () => {
  test("by id: one read, shown as FIELD / VALUE", async () => {
    const calls = installApi([{ path: "/api/v3/placeholder_users/27", body: PLACEHOLDER_27 }]);
    const result = await op(["placeholder-user", "get", "27"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/name\s+Akolyth/);
    expect(result.stdout).toMatch(/status\s+active/);
    expect(calls.map((call) => call.path)).toEqual(["/api/v3/placeholder_users/27"]);
  });

  test("by exact name: one principals walk, then the record", async () => {
    const calls = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: "/api/v3/placeholder_users/28", body: PLACEHOLDER_28 },
    ]);
    const result = await op(["placeholder-user", "get", "Designer TBD", "--json", "--fields", "id,name"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: 28, name: "Designer TBD" });
    expect(calls.map((call) => call.path)).toEqual([PRINCIPALS_PAGE, "/api/v3/placeholder_users/28"]);
  });

  test("a group's name is not a placeholder user", async () => {
    installApi([{ path: PRINCIPALS_PAGE, body: PRINCIPALS }]);
    const result = await op(["placeholder-user", "get", "Designers"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("op-cli placeholder-user list");
  });

  test("an unknown id on an instance offering the feature stays NOT_FOUND", async () => {
    installApi([
      { path: "/api/v3/placeholder_users/99", status: 404, body: NOT_FOUND },
      { path: CONFIGURATION, body: OFFERED },
    ]);
    const result = await op(["placeholder-user", "get", "99"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("placeholder user 99 was not found");
  });

  // A Community instance has no placeholder user to name: the name miss
  // is the missing feature, for every verb that takes a name.
  test.each([
    [["get", "Akolyth"]],
    [["update", "Akolyth", "--name", "Renamed"]],
    [["delete", "Akolyth", "--confirm", "Akolyth"]],
  ])("a name on an instance without placeholder_users is FEATURE_UNAVAILABLE: %j", async (args) => {
    const calls = installApi([
      { path: PRINCIPALS_PAGE, body: collection([{ _type: "User", id: 15, name: "Alice Example", login: "alice", _links: {} }]) },
      { path: CONFIGURATION, body: NOT_OFFERED },
    ]);
    const result = await op(["placeholder-user", ...args]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain(
      "[FEATURE_UNAVAILABLE] The instance does not offer Placeholder users: /api/v3/configuration does not list placeholder_users.",
    );
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  test("a name miss on an instance offering the feature stays a name miss", async () => {
    installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: CONFIGURATION, body: OFFERED },
    ]);
    const result = await op(["placeholder-user", "get", "Akolith"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('placeholder user "Akolith" not found');
  });

  test("a 404 on an instance without placeholder_users is FEATURE_UNAVAILABLE", async () => {
    installApi([
      { path: "/api/v3/placeholder_users/27", status: 404, body: NOT_FOUND },
      { path: CONFIGURATION, body: NOT_OFFERED },
    ]);
    const result = await op(["placeholder-user", "get", "27"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("The instance does not offer Placeholder users: /api/v3/placeholder_users/27 answered 404.");
  });
});

// fixture: spec-example (create_placeholder_user 422)
const NAME_TAKEN = {
  _embedded: { details: { attribute: "name" } },
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
  message: "Name has already been taken.",
};

describe("placeholder-user create", () => {
  test("POSTs the trimmed name and shows the new record with a done prefix", async () => {
    const calls = installApi([
      { method: "POST", path: "/api/v3/placeholder_users", status: 201, body: PLACEHOLDER_27 },
    ]);
    const result = await op(["placeholder-user", "create", " Akolyth ", "--fields", "id,name"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ name: "Akolyth" });
    expect(result.stdout).toMatch(/id\s+27/);
    expect(result.stdout).not.toContain("status");
  });

  test("an unknown --fields name is reported after the write, naming what was created", async () => {
    installApi([{ method: "POST", path: "/api/v3/placeholder_users", status: 201, body: PLACEHOLDER_27 }]);
    const result = await op(["placeholder-user", "create", "Akolyth", "--fields", "nosuch"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("placeholder user Akolyth (27) was created");
  });

  test("an empty name is refused before any request", async () => {
    const calls = installApi([]);
    const result = await op(["placeholder-user", "create", "  "]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("the placeholder user name is empty");
    expect(calls).toHaveLength(0);
  });

  test("a taken name is the instance's 422 message; the feature is offered, so no rewording", async () => {
    installApi([
      { method: "POST", path: "/api/v3/placeholder_users", status: 422, body: NAME_TAKEN },
      { path: CONFIGURATION, body: OFFERED },
    ]);
    const result = await op(["placeholder-user", "create", "Akolyth"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Name has already been taken.");
    expect(result.stderr).not.toContain("FEATURE_UNAVAILABLE");
  });

  test("a refusal on an instance without placeholder_users is FEATURE_UNAVAILABLE", async () => {
    installApi([
      { method: "POST", path: "/api/v3/placeholder_users", status: 403, body: NOT_FOUND },
      { path: CONFIGURATION, body: NOT_OFFERED },
    ]);
    const result = await op(["placeholder-user", "create", "Akolyth"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("The instance does not offer Placeholder users");
  });
});

describe("placeholder-user update", () => {
  test("--name reads the record, then PATCHes only the name", async () => {
    const calls = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: "/api/v3/placeholder_users/27", body: PLACEHOLDER_27 },
      { method: "PATCH", path: "/api/v3/placeholder_users/27", body: placeholder(27, "Akolyth (2027)") },
    ]);
    const result = await op(["placeholder-user", "update", "Akolyth", "--name", "Akolyth (2027)", "--fields", "id,name"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const patch = calls.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "")).toEqual({ name: "Akolyth (2027)" });
    expect(result.stdout).toMatch(/name\s+Akolyth \(2027\)/);
  });

  test("the same name writes nothing", async () => {
    const calls = installApi([{ path: "/api/v3/placeholder_users/27", body: PLACEHOLDER_27 }]);
    const result = await op(["placeholder-user", "update", "27", "--name", "Akolyth"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("placeholder user Akolyth (27) already has this name; nothing was written.");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  test("without --name it is a usage error before any request", async () => {
    const calls = installApi([]);
    const result = await op(["placeholder-user", "update", "27"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("placeholder-user update needs --name");
    expect(calls).toHaveLength(0);
  });

  test("an unknown --fields name is refused before any request", async () => {
    const calls = installApi([]);
    const result = await op(["placeholder-user", "update", "27", "--name", "X", "--fields", "nosuch"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nosuch" is not a column');
    expect(calls).toHaveLength(0);
  });
});

const MEMBERSHIP_COUNT_27 = `${MEMBERSHIPS_OF(27)}&pageSize=1`;
const ASSIGNED_COUNT_27 = `${filtered("/api/v3/work_packages", [{ assignee: { operator: "=", values: ["27"] } }])}&pageSize=1`;
const ACCOUNTABLE_COUNT_27 = `${filtered("/api/v3/work_packages", [{ responsible: { operator: "=", values: ["27"] } }])}&pageSize=1`;

/** A one-element count page; only `total` is read (spec-schema, Collection). */
function total(count: number): Record<string, unknown> {
  return { _type: "Collection", total: count, count: 0, pageSize: 1, offset: 1, _embedded: { elements: [] } };
}

function deleteRoutes(): Array<{
  method?: "GET" | "DELETE";
  path: string;
  status?: number;
  body?: unknown;
}> {
  return [
    { path: PRINCIPALS_PAGE, body: PRINCIPALS },
    { path: "/api/v3/placeholder_users/27", body: PLACEHOLDER_27 },
    { path: MEMBERSHIP_COUNT_27, body: total(2) },
    { path: ASSIGNED_COUNT_27, body: total(3) },
    { path: ACCOUNTABLE_COUNT_27, body: total(1) },
    { method: "DELETE", path: "/api/v3/placeholder_users/27", status: 202 },
  ];
}

describe("placeholder-user delete", () => {
  test("without --confirm it previews memberships and work packages and writes nothing", async () => {
    const calls = installApi(deleteRoutes());
    const result = await op(["placeholder-user", "delete", "Akolyth"]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain(
      "[CONFIRMATION_REQUIRED] placeholder-user delete refuses to delete placeholder user Akolyth (27)",
    );
    expect(result.stderr).toContain("2 project memberships");
    expect(result.stderr).toContain("assignee of 3 work packages");
    expect(result.stderr).toContain("accountable for 1 work package");
    expect(result.stderr).toContain("Deleted user");
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  test("a wrong --confirm writes nothing", async () => {
    const calls = installApi(deleteRoutes());
    const result = await op(["placeholder-user", "delete", "27", "--confirm", "28"]);
    expect(result.exitCode).toBe(10);
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
  });

  test("--confirm with the id or the name sends the DELETE; 202 is reported as accepted", async () => {
    for (const confirm of ["27", "Akolyth"]) {
      const calls = installApi(deleteRoutes());
      const result = await op(["placeholder-user", "delete", "27", "--confirm", confirm]);
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path))
        .toEqual(["/api/v3/placeholder_users/27"]);
      expect(result.stdout).toBe(
        "Deletion of placeholder user Akolyth (27) was accepted; OpenProject finishes it in the background.\n",
      );
    }
  });
});
