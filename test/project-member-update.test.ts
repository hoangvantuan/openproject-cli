import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// #100: project member get | update | available-projects.

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const INSTANCE = "https://openproject.example";

async function profileRoom(): Promise<{ configDir: string; cacheDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "member-update-"));
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const configDir = join(root, "config");
  const cacheDir = join(root, "cache");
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
  return { configDir, cacheDir };
}

interface RecordedWrite {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** Exactly the endpoints listed; any other request fails the agent. */
function installApi(options: {
  readonly gets: Record<string, unknown>;
  readonly patches?: ReadonlyArray<{ path: string; status: number; body?: unknown }>;
}): Array<RecordedWrite> {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  const pool = mockAgent.get(INSTANCE);
  const writes: Array<RecordedWrite> = [];
  for (const [path, body] of Object.entries(options.gets)) {
    pool.intercept({ path, method: "GET" }).reply(200, body as object).persist();
  }
  for (const patch of options.patches ?? []) {
    pool.intercept({ path: patch.path, method: "PATCH" }).reply((call) => {
      writes.push({ method: "PATCH", path: patch.path, body: JSON.parse(String(call.body)) });
      return { statusCode: patch.status, data: JSON.stringify(patch.body ?? {}) };
    }).persist();
  }
  return writes;
}

async function op(
  args: ReadonlyArray<string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { configDir, cacheDir } = await profileRoom();
  return run([...args], { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir }, {});
}

function collection(elements: ReadonlyArray<unknown>, extra: Record<string, unknown> = {}): unknown {
  return { _type: "Collection", total: elements.length, count: elements.length, _embedded: { elements }, ...extra };
}

const PROJECT = {
  _type: "Project",
  id: 12,
  identifier: "test-project",
  name: "Test Project",
  _links: { self: { href: "/api/v3/projects/12" } },
};

const PROJECT_PATHS = {
  "/api/v3/projects/12": PROJECT,
  "/api/v3/projects?pageSize=100": collection([PROJECT]),
};

const ME = { _type: "User", id: 5, name: "Alice Example", login: "alice" };

const ROLES = collection([
  { _type: "Role", id: 3, name: "Member", _links: { self: { href: "/api/v3/roles/3" } } },
  { _type: "Role", id: 4, name: "Reader", _links: { self: { href: "/api/v3/roles/4" } } },
  { _type: "Role", id: 5, name: "Project admin", _links: { self: { href: "/api/v3/roles/5" } } },
]);

function membershipFilter(projectId: number, principalId: number): string {
  const filters = encodeURIComponent(JSON.stringify([
    { project: { operator: "=", values: [String(projectId)] } },
    { principal: { operator: "=", values: [String(principalId)] } },
  ]));
  return `/api/v3/memberships?filters=${filters}&pageSize=100`;
}

// fixture: live-capture 2026-12-10 (get_membership): _embedded trimmed,
// names neutral.
function membership(roles: ReadonlyArray<{ id: number; name: string }>): Record<string, unknown> {
  return {
    _type: "Membership",
    id: 241,
    createdAt: "2026-11-19T08:43:23.017Z",
    updatedAt: "2026-11-27T04:34:18.926Z",
    _links: {
      self: { href: "/api/v3/memberships/241", title: "Alice Example" },
      schema: { href: "/api/v3/memberships/schema" },
      update: { href: "/api/v3/memberships/241/form", method: "post" },
      updateImmediately: { href: "/api/v3/memberships/241", method: "patch" },
      project: { href: "/api/v3/projects/12", title: "Test Project" },
      principal: { href: "/api/v3/users/5", title: "Alice Example" },
      roles: roles.map((role) => ({ href: `/api/v3/roles/${String(role.id)}`, title: role.name })),
    },
  };
}

const ADMIN_ONLY = membership([{ id: 5, name: "Project admin" }]);

function memberGets(current = ADMIN_ONLY): Record<string, unknown> {
  return {
    ...PROJECT_PATHS,
    "/api/v3/users/me": ME,
    "/api/v3/roles?pageSize=100": ROLES,
    "/api/v3/roles/3": { _type: "Role", id: 3, name: "Member", _links: { self: { href: "/api/v3/roles/3" } } },
    [membershipFilter(12, 5)]: collection([current]),
    "/api/v3/memberships/241": current,
  };
}

describe("project member get", () => {
  test("finds the membership by project and principal, then reads it", async () => {
    installApi({ gets: memberGets() });
    const result = await op(["project", "member", "get", "12", "me", "--json"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(record.id).toBe(241);
    expect(record.roles).toEqual([{ id: 5, name: "Project admin" }]);
    expect(record.principal).toEqual({ id: 5, name: "Alice Example" });
  });

  test("a principal without a membership is NOT_FOUND", async () => {
    installApi({ gets: { ...memberGets(), [membershipFilter(12, 5)]: collection([]) } });
    const result = await op(["project", "member", "get", "12", "me"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("not a member of project Test Project");
  });

  test("works under the workspace alias", async () => {
    installApi({ gets: memberGets() });
    const result = await op(["workspace", "member", "get", "12", "me", "--fields", "id,roles"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Project admin");
  });
});

describe("project member update", () => {
  test("without --yes it previews the role change and writes nothing", async () => {
    const writes = installApi({
      gets: memberGets(),
      patches: [{ path: "/api/v3/memberships/241", status: 200, body: ADMIN_ONLY }],
    });
    const result = await op([
      "project", "member", "update", "12", "me", "Project admin", "Member",
    ]);
    expect(result.exitCode).toBe(10);
    expect(writes).toEqual([]);
    expect(result.stderr).toContain(
      'project member update refuses to change the roles of membership 241 of "me" '
        + "in project Test Project (12) without confirmation.",
    );
    expect(result.stderr).toContain("Roles: Project admin → Project admin, Member.");
    expect(result.stderr).toContain("--yes");
  });

  test("with --yes it sets the role set exactly and sends no notification", async () => {
    const updated = membership([{ id: 5, name: "Project admin" }, { id: 3, name: "Member" }]);
    const writes = installApi({
      gets: memberGets(),
      patches: [{ path: "/api/v3/memberships/241", status: 200, body: updated }],
    });
    const result = await op([
      "project", "member", "update", "12", "me", "Project admin", "3", "--yes", "--json",
    ]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    // fixture: spec-example (update_membership, request "add roles") shape.
    expect(writes).toEqual([{
      method: "PATCH",
      path: "/api/v3/memberships/241",
      body: {
        _links: { roles: [{ href: "/api/v3/roles/5" }, { href: "/api/v3/roles/3" }] },
        _meta: { sendNotifications: false },
      },
    }]);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(record.roles).toEqual([{ id: 5, name: "Project admin" }, { id: 3, name: "Member" }]);
  });

  test("a role change drops the project's stored vocabulary, so meta members reads it afresh", async () => {
    const { configDir, cacheDir } = await profileRoom();
    await mkdir(join(cacheDir, "default"), { recursive: true });
    await writeFile(join(cacheDir, "default", "metadata.json"), JSON.stringify({
      types: [],
      projectScoped: { "12": { project_id: 12, members: [] }, "13": { project_id: 13, members: [] } },
    }));
    installApi({
      gets: memberGets(),
      patches: [{ path: "/api/v3/memberships/241", status: 200, body: membership([{ id: 3, name: "Member" }]) }],
    });
    const result = await run(
      ["project", "member", "update", "12", "me", "Member", "--yes"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );
    expect(result.exitCode).toBe(0);
    const stored = JSON.parse(await readFile(join(cacheDir, "default", "metadata.json"), "utf8")) as {
      projectScoped: Record<string, unknown>;
    };
    expect(Object.keys(stored.projectScoped)).toEqual(["13"]);
  });

  test("--notify lets OpenProject email the member", async () => {
    const writes = installApi({
      gets: memberGets(),
      patches: [{ path: "/api/v3/memberships/241", status: 200, body: ADMIN_ONLY }],
    });
    const result = await op([
      "project", "member", "update", "12", "me", "Reader", "--notify", "--yes",
    ]);
    expect(result.exitCode).toBe(0);
    expect((writes[0]?.body as { _meta: unknown })._meta).toEqual({ sendNotifications: true });
  });

  test("the same role set, in any order or repeated, writes nothing and needs no --yes", async () => {
    const both = membership([{ id: 5, name: "Project admin" }, { id: 3, name: "Member" }]);
    const writes = installApi({ gets: memberGets(both) });
    const result = await op([
      "project", "member", "update", "12", "me", "Member", "Project admin", "5",
    ]);
    expect(result.exitCode).toBe(0);
    expect(writes).toEqual([]);
    expect(result.stderr).toContain("already has the roles Project admin, Member; nothing changed.");
  });

  test("an unknown role name is refused before the gate", async () => {
    const writes = installApi({ gets: memberGets() });
    const result = await op(["project", "member", "update", "12", "me", "Ghost", "--yes"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Ghost");
    expect(result.stderr).toContain("op-cli role list");
    expect(result.stderr).not.toContain("meta refresh");
    expect(writes).toEqual([]);
  });

  test("a server refusal (422) carries its message", async () => {
    installApi({
      gets: memberGets(),
      patches: [{
        path: "/api/v3/memberships/241",
        status: 422,
        body: {
          _type: "Error",
          errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
          message: "Roles is not a grantable role.",
        },
      }],
    });
    const result = await op(["project", "member", "update", "12", "me", "Reader", "--yes"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Roles is not a grantable role.");
  });

  test("a bad --fields name is refused before any traffic", async () => {
    const writes = installApi({
      gets: {},
      patches: [{ path: "/api/v3/memberships/241", status: 200, body: ADMIN_ONLY }],
    });
    const result = await op([
      "project", "member", "update", "12", "me", "Reader", "--yes", "--fields", "nope",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nope" is not a column');
    expect(result.stderr).toContain("roles");
    expect(writes).toEqual([]);
  });
});

// fixture: live-capture 2026-12-10 (list_available_projects_for_memberships):
// its nextByOffset points at /api/v3/projects, not back at itself.
function availablePage(offset: number, ids: ReadonlyArray<number>, next: boolean): unknown {
  return collection(
    ids.map((id) => ({
      _type: "Project",
      id,
      identifier: `p-${String(id)}`,
      name: `Project ${String(id)}`,
      active: true,
      public: false,
      favorited: false,
      _links: { self: { href: `/api/v3/projects/${String(id)}` } },
    })),
    {
      total: 3,
      offset,
      pageSize: 2,
      _links: next
        ? { nextByOffset: { href: `/api/v3/projects?filters=%5B%5D&offset=${String(offset + 1)}&pageSize=2` } }
        : {},
    },
  );
}

describe("project member available-projects", () => {
  test("one page with a truncation notice", async () => {
    installApi({
      gets: { "/api/v3/memberships/available_projects?pageSize=2": availablePage(1, [1, 2], true) },
    });
    const result = await op(["project", "member", "available-projects", "--limit", "2"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("IDENTIFIER");
    expect(result.stdout).toContain("p-2");
    expect(result.stderr).toContain("Showing 2 of 3");
  });

  test("--all keeps paging available_projects despite the projects next link", async () => {
    installApi({
      gets: {
        "/api/v3/": { maximumAPIV3PageSize: 2 },
        "/api/v3/memberships/available_projects?pageSize=2": availablePage(1, [1, 2], true),
        "/api/v3/memberships/available_projects?offset=2&pageSize=2": availablePage(2, [3], false),
      },
    });
    const result = await op(["project", "member", "available-projects", "--all", "--json"]);
    expect(result.exitCode).toBe(0);
    const ids = result.stdout.trim().split("\n").map((line) => (JSON.parse(line) as { id: number }).id);
    expect(ids).toEqual([1, 2, 3]);
  });
});
