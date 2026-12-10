import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// #100: the role, action and capability groups.

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const INSTANCE = "https://openproject.example";

async function op(
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const root = await mkdtemp(join(tmpdir(), "access-"));
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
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
  return run([...args], { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: join(root, "cache"), ...env }, {});
}

/** Exactly these GETs (200, or the given status); anything else fails. */
function installGets(gets: Record<string, unknown>, failures: Record<string, number> = {}): void {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  const pool = mockAgent.get(INSTANCE);
  for (const [path, body] of Object.entries(gets)) {
    pool.intercept({ path, method: "GET" }).reply(200, body as object).persist();
  }
  for (const [path, status] of Object.entries(failures)) {
    pool.intercept({ path, method: "GET" }).reply(status, {
      _type: "Error",
      errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
      message: "The requested resource could not be found.",
    }).persist();
  }
}

function collection(elements: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}): unknown {
  return { _type: "Collection", total: elements.length, count: elements.length, _embedded: { elements }, ...extra };
}

function filters(wire: ReadonlyArray<Record<string, unknown>>): string {
  return encodeURIComponent(JSON.stringify(wire));
}

// fixture: live-capture 2026-12-10 (list_roles): one unpaged collection,
// elements carry `name`, never `title`.
function role(id: number, name: string): Record<string, unknown> {
  return { _type: "Role", id, name, _links: { self: { href: `/api/v3/roles/${String(id)}`, title: name } } };
}
const ROLES = collection([role(5, "Project admin"), role(3, "Member"), role(2, "Anonymous")], {
  _links: { self: { href: "/api/v3/roles" } },
});

describe("role", () => {
  test("role list shows every role in one GET", async () => {
    installGets({ "/api/v3/roles": ROLES });
    const result = await op(["role", "list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/ID\s+NAME/);
    expect(result.stdout).toContain("Anonymous");
  });

  test("role list --grantable filters on the server", async () => {
    const path = `/api/v3/roles?filters=${filters([{ grantable: { operator: "=", values: ["t"] } }])}`;
    installGets({ [path]: collection([role(5, "Project admin")]) });
    const result = await op(["role", "list", "--grantable", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 5, name: "Project admin" }]);
  });

  test("role get by id reads the role", async () => {
    // fixture: live-capture 2026-12-10 (get_role)
    installGets({ "/api/v3/roles/5": role(5, "Project admin") });
    const result = await op(["role", "get", "5", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: 5, name: "Project admin" });
  });

  test("role get by exact name walks the roles once", async () => {
    installGets({
      "/api/v3/roles?pageSize=100": ROLES,
      "/api/v3/roles/3": role(3, "Member"),
    });
    const result = await op(["role", "get", "Member", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: 3, name: "Member" });
  });

  test("a missing role id is NOT_FOUND naming the role", async () => {
    installGets({}, { "/api/v3/roles/99": 404 });
    const result = await op(["role", "get", "99"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("role 99 was not found");
  });
});

// fixture: live-capture 2026-12-10 (list_actions): ids `<resource>/<verb>`;
// nextByOffset stays on /api/v3/actions.
function action(id: string): Record<string, unknown> {
  return { id, _type: "Action", _links: { self: { href: `/api/v3/actions/${id}` } } };
}

describe("action", () => {
  test("action list is paged and shows the ids", async () => {
    installGets({
      "/api/v3/actions?pageSize=2": collection([action("activities/read"), action("bcfs/create")], {
        total: 89,
        _links: { nextByOffset: { href: "/api/v3/actions?filters=%5B%5D&offset=2&pageSize=2" } },
      }),
    });
    const result = await op(["action", "list", "--limit", "2"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("bcfs/create");
    expect(result.stderr).toContain("Showing 2 of 89");
  });

  test("action get reads one action by its id", async () => {
    // fixture: live-capture 2026-12-10 (get_action)
    installGets({ "/api/v3/actions/work_packages/create": action("work_packages/create") });
    const result = await op(["action", "get", "work_packages/create", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: "work_packages/create" });
  });

  test("a malformed action id is refused before any traffic", async () => {
    installGets({});
    const result = await op(["action", "get", "../users"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("is not an action id");
  });

  test("an unknown action is NOT_FOUND", async () => {
    installGets({}, { "/api/v3/actions/nope/nope": 404 });
    const result = await op(["action", "get", "nope/nope"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain('action "nope/nope" was not found');
  });
});

// fixture: live-capture 2026-12-10 (list_capabilities, get_capabilities):
// the action link has no title and no numeric id; the global context
// links to /capabilities/contexts/global with title "Global".
function capability(id: string, context: { href: string; title: string }): Record<string, unknown> {
  const actionId = id.split("/").slice(0, 2).join("/");
  return {
    id,
    _type: "Capability",
    _links: {
      self: { href: `/api/v3/capabilities/${id}` },
      action: { href: `/api/v3/actions/${actionId}` },
      context,
      principal: { href: "/api/v3/users/5", title: "Alice Example" },
    },
  };
}
const IN_PROJECT = { href: "/api/v3/projects/12", title: "Test Project" };
const GLOBAL = { href: "/api/v3/capabilities/contexts/global", title: "Global" };
const PROJECT = {
  _type: "Project",
  id: 12,
  identifier: "test-project",
  name: "Test Project",
  _links: { self: { href: "/api/v3/projects/12" } },
};

describe("capability", () => {
  test("capability list --user me --project sends principal and w<id> context", async () => {
    const path = `/api/v3/capabilities?filters=${filters([
      { principal: { operator: "=", values: ["5"] } },
      { context: { operator: "=", values: ["w12"] } },
    ])}&pageSize=100`;
    installGets({
      "/api/v3/users/me": { _type: "User", id: 5, name: "Alice Example", login: "alice" },
      "/api/v3/projects?pageSize=100": collection([PROJECT]),
      [path]: collection([capability("boards/create/w12-5", IN_PROJECT)]),
    });
    const result = await op(["capability", "list", "--user", "me", "--project", "test-project"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/ID\s+ACTION\s+CONTEXT\s+PRINCIPAL/);
    expect(result.stdout).toContain("boards/create/w12-5");
    expect(result.stdout).toContain("Test Project");
    expect(result.stdout).toContain("Alice Example");
  });

  test("--global and --action filter by g and the action id", async () => {
    const path = `/api/v3/capabilities?filters=${filters([
      { context: { operator: "=", values: ["g"] } },
      { action: { operator: "=", values: ["default_hourly_rates/create"] } },
    ])}&pageSize=100`;
    installGets({
      [path]: collection([capability("default_hourly_rates/create/g-5", GLOBAL)]),
    });
    const result = await op([
      "capability", "list", "--global", "--action", "default_hourly_rates/create", "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{
      id: "default_hourly_rates/create/g-5",
      action: "default_hourly_rates/create",
      context: { id: null, name: "Global" },
      principal: { id: 5, name: "Alice Example" },
    }]);
  });

  test("without --user, --project or --global it is refused before traffic", async () => {
    installGets({});
    const result = await op(["capability", "list", "--action", "work_packages/create"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--user");
  });

  test("--project and --global together are refused", async () => {
    installGets({});
    const result = await op(["capability", "list", "--project", "12", "--global"]);
    expect(result.exitCode).toBe(1);
  });

  test("the profile's default project does not count as a context", async () => {
    installGets({});
    const result = await op(["capability", "list"], { OP_CLI_PROJECT: "test-project" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--project");
  });

  test("capability get reads one composite id", async () => {
    installGets({
      "/api/v3/capabilities/boards/create/w12-5": capability("boards/create/w12-5", IN_PROJECT),
    });
    const result = await op(["capability", "get", "boards/create/w12-5", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: "boards/create/w12-5",
      action: "boards/create",
      context: { id: 12, name: "Test Project" },
      principal: { id: 5, name: "Alice Example" },
    });
  });

  test("a malformed capability id is refused before traffic", async () => {
    installGets({});
    const result = await op(["capability", "get", "boards/create"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("is not a capability id");
  });
});
