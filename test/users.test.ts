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
  const root = await mkdtemp(join(tmpdir(), "users-"));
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

function filters(wire: ReadonlyArray<Record<string, unknown>>): string {
  return encodeURIComponent(JSON.stringify(wire));
}

function membershipsHref(id: number): string {
  return `/api/v3/memberships?filters=${filters([{ principal: { operator: "=", values: [String(id)] } }])}`;
}

// fixture: live-capture 2026-12-10 (get_user), names, login, email, avatar neutralised
const ALICE = {
  _type: "User", id: 7, name: "Alice Example", createdAt: "2026-09-07T09:09:47.347Z",
  updatedAt: "2026-09-18T03:33:42.256Z", login: "alice", admin: false, firstName: "Alice",
  lastName: "Example", email: "alice@example.test", avatar: "", status: "active",
  identityUrl: null, language: "en",
  _links: {
    self: { href: "/api/v3/users/7", title: "Alice Example" },
    memberships: { href: membershipsHref(7), title: "Members" },
    showUser: { href: "/users/7", type: "text/html" },
    updateImmediately: { href: "/api/v3/users/7", title: "Update alice", method: "patch" },
    lock: { href: "/api/v3/users/7/lock", title: "Set lock on alice", method: "post" },
    delete: { href: "/api/v3/users/7", title: "Delete alice", method: "delete" },
  },
};

// fixture: live-capture 2026-12-10 (list_users status=locked), neutralised
const BOB = {
  ...ALICE, id: 9, name: "Bob Example", login: "bob", firstName: "Bob",
  email: "bob@example.test", status: "locked",
  _links: {
    self: { href: "/api/v3/users/9", title: "Bob Example" },
    memberships: { href: membershipsHref(9), title: "Members" },
    updateImmediately: { href: "/api/v3/users/9", title: "Update bob", method: "patch" },
    unlock: { href: "/api/v3/users/9/lock", title: "Remove lock on bob", method: "delete" },
    delete: { href: "/api/v3/users/9", title: "Delete bob", method: "delete" },
  },
};

// fixture: live-capture 2026-12-10 (get_user me): the caller, an admin, has no delete link
const ME = {
  ...ALICE, id: 5, name: "Carol Admin", login: "carol", firstName: "Carol", lastName: "Admin",
  email: "carol@example.test", admin: true,
  _links: {
    self: { href: "/api/v3/users/5", title: "Carol Admin" },
    memberships: { href: membershipsHref(5), title: "Members" },
    showUser: { href: "/users/5", type: "text/html" },
    updateImmediately: { href: "/api/v3/users/5", title: "Update carol", method: "patch" },
    lock: { href: "/api/v3/users/5/lock", title: "Set lock on carol", method: "post" },
  },
};

function collection(elements: ReadonlyArray<unknown>, total = elements.length): Record<string, unknown> {
  return {
    _type: "Collection", total, count: elements.length, pageSize: 100, offset: 1,
    _embedded: { elements },
    _links: { self: { href: "/api/v3/users" } },
  };
}

const PRINCIPALS_PAGE = "/api/v3/principals?pageSize=100";

// fixture: live-capture 2026-12-10 (list_principals), trimmed to two users and one group
const PRINCIPALS = collection([
  { _type: "User", id: 7, name: "Alice Example", login: "alice", _links: {} },
  { _type: "User", id: 9, name: "Bob Example", login: "bob", _links: {} },
  { _type: "Group", id: 30, name: "Developers", _links: {} },
]);

function membershipsTotal(id: number, total: number): { path: string; body: unknown } {
  return { path: `${membershipsHref(id)}&pageSize=1`, body: { _type: "Collection", total, count: 1, _embedded: { elements: [] } } };
}

describe("user list", () => {
  test("lists users as a table with login, name, status, and admin", async () => {
    const recorded = installApi([
      { path: "/api/v3/users?pageSize=100", body: collection([ALICE, BOB]) },
    ]);

    const result = await op(["user", "list"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/users?pageSize=100"]);
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toMatch(/^ID\s+LOGIN\s+NAME\s+STATUS\s+ADMIN$/);
    expect(lines[1]).toMatch(/^7\s+alice\s+Alice Example\s+active\s+false$/);
    expect(lines[2]).toMatch(/^9\s+bob\s+Bob Example\s+locked\s+false$/);
  });

  test("sends status and name filters, and the group's id for --group (live: a name is refused)", async () => {
    const path = "/api/v3/users?filters="
      + filters([
        { status: { operator: "=", values: ["locked"] } },
        { name: { operator: "~", values: ["Example"] } },
        { group: { operator: "=", values: ["30"] } },
      ])
      + "&pageSize=100";
    const recorded = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path, body: collection([BOB]) },
    ]);

    const result = await op(["user", "list", "--status", "locked", "--name", "Example", "--group", "Developers", "--json"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(recorded.at(-1)?.path).toBe(path);
    expect((JSON.parse(result.stdout) as Array<{ login: string }>).map((row) => row.login)).toEqual(["bob"]);
  });

  test("refuses an unknown --status before any traffic", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "list", "--status", "gone"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain("active, locked, invited, registered");
    expect(recorded).toEqual([]);
  });

  test("says when the page is truncated", async () => {
    installApi([{ path: "/api/v3/users?pageSize=1", body: collection([ALICE], 24) }]);

    const result = await op(["user", "list", "--limit", "1"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("Showing 1 of 24 records. Pass --all to fetch every result.\n");
  });
});

describe("user get", () => {
  test("shows a user found by login", async () => {
    const recorded = installApi([
      { path: PRINCIPALS_PAGE, body: PRINCIPALS },
      { path: "/api/v3/users/7", body: ALICE },
    ]);

    const result = await op(["user", "get", "alice", "--json", "--fields", "id,login,status,admin"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: 7, login: "alice", status: "active", admin: false });
    expect(recorded.map((call) => call.path)).toEqual([PRINCIPALS_PAGE, "/api/v3/users/7"]);
  });

  test("reads me with one request", async () => {
    const recorded = installApi([{ path: "/api/v3/users/me", body: ME }]);

    const result = await op(["user", "get", "me"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^login\s+carol$/m);
    expect(recorded).toHaveLength(1);
  });

  test("words a missing id as a missing user", async () => {
    installApi([{ path: "/api/v3/users/99", status: 404, body: { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound", message: "gone" } }]);

    const result = await op(["user", "get", "99"]);

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("user 99 was not found");
  });
});

// fixture: spec-schema (create_user): the created record follows a live get_user capture
const INVITED = {
  ...ALICE, id: 31, name: "Dana Example", login: "dana@example.test", firstName: "Dana",
  email: "dana@example.test", status: "invited",
  _links: { self: { href: "/api/v3/users/31", title: "Dana Example" } },
};

describe("user create", () => {
  test("invites by email by default", async () => {
    const recorded = installApi([
      { method: "POST", path: "/api/v3/users", status: 201, body: INVITED },
    ]);

    const result = await op([
      "user", "create", "--email", "dana@example.test", "--first-name", "Dana",
      "--last-name", "Example", "--fields", "id,status",
    ]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(recorded[0]?.body ?? "")).toEqual({
      email: "dana@example.test", firstName: "Dana", lastName: "Example", admin: false, status: "invited",
    });
    expect(result.stdout).toMatch(/^status\s+invited$/m);
  });

  test("needs --email before any traffic", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "create", "--login", "dana"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--email");
    expect(recorded).toEqual([]);
  });

  test("offers no --admin: admin rights go through user update", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "create", "--email", "dana@example.test", "--admin"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--admin");
    expect(recorded).toEqual([]);
  });

  test("a bad --fields after the write says the user was created", async () => {
    installApi([{ method: "POST", path: "/api/v3/users", status: 201, body: INVITED }]);

    const result = await op(["user", "create", "--email", "dana@example.test", "--fields", "nope"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("user dana@example.test (31) was invited; field \"nope\"");
  });

  test("lists each refused constraint", async () => {
    installApi([{
      method: "POST", path: "/api/v3/users", status: 422,
      body: {
        _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:MultipleErrors",
        message: "Multiple field constraints have been violated.",
        _embedded: {
          errors: [
            { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation", message: "Email has already been taken.", _embedded: { details: { attribute: "email" } } },
            { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation", message: "Username has already been taken.", _embedded: { details: { attribute: "login" } } },
          ],
        },
      },
    }]);

    const result = await op(["user", "create", "--email", "alice@example.test", "--login", "alice"]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Email has already been taken.");
    expect(result.stderr).toContain("Username has already been taken.");
  });
});

describe("user update", () => {
  test("refuses without --confirm and previews the changed attributes", async () => {
    const recorded = installApi([{ path: "/api/v3/users/7", body: ALICE }]);

    const result = await op(["user", "update", "7", "--admin", "--email", "a2@example.test"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("user update refuses to change user Alice Example (7) without confirmation.");
    expect(result.stderr).toContain("admin: false → true");
    expect(result.stderr).toContain("email: alice@example.test → a2@example.test");
    expect(recorded.map((call) => call.method)).toEqual(["GET"]);
  });

  test("patches only the changed attributes once the login is typed back", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/7", body: ALICE },
      { method: "PATCH", path: "/api/v3/users/7", body: { ...ALICE, admin: true } },
    ]);

    const result = await op(["user", "update", "7", "--admin", "--confirm", "alice", "--json", "--fields", "id,admin"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(recorded[1]?.body ?? "")).toEqual({ admin: true });
    expect(JSON.parse(result.stdout)).toEqual({ id: 7, admin: true });
  });

  test("does not take me as the typed-back target", async () => {
    installApi([{ path: "/api/v3/users/me", body: ME }]);

    const result = await op(["user", "update", "me", "--first-name", "Caro", "--confirm", "me"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain('--confirm "me" does not match user Carol Admin (5)');
  });

  test("needs a change, and refuses a bad --fields, before any traffic", async () => {
    const recorded = installApi([]);

    const none = await op(["user", "update", "7", "--confirm", "7"]);
    const fields = await op(["user", "update", "7", "--admin", "--confirm", "7", "--fields", "nope"]);

    expect(none.exitCode).toBe(1);
    expect(none.stderr).toContain("user update needs at least one change");
    expect(fields.exitCode).toBe(1);
    expect(fields.stderr).toContain('field "nope" is not a column');
    expect(recorded).toEqual([]);
  });

  test("writes nothing when every value is already stored", async () => {
    const recorded = installApi([{ path: "/api/v3/users/7", body: ALICE }]);

    const result = await op(["user", "update", "7", "--no-admin", "--login", "alice"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("user Alice Example (7) already has these values; nothing was written.\n");
    expect(recorded).toHaveLength(1);
  });
});

describe("user lock and unlock", () => {
  test.each(["lock", "unlock", "delete"])("user %s help names every accepted user form, me included", async (command) => {
    const result = await run(["user", command, "--help"], {}, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/\n  user\s+me, id, exact login, or exact name\n/);
  });

  test("lock previews the memberships and writes nothing without --confirm", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/7", body: ALICE },
      membershipsTotal(7, 3),
    ]);

    const result = await op(["user", "lock", "7"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("user lock refuses to lock user Alice Example (7) without confirmation.");
    expect(result.stderr).toContain("3 memberships");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("lock posts the lock once the name is typed back", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/7", body: ALICE },
      membershipsTotal(7, 3),
      { method: "POST", path: "/api/v3/users/7/lock", body: { ...ALICE, status: "locked" } },
    ]);

    const result = await op(["user", "lock", "7", "--confirm", "Alice Example"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Locked user Alice Example (7).\n");
    expect(recorded.at(-1)?.method).toBe("POST");
  });

  test("lock refuses a user who is already locked, before the gate", async () => {
    const recorded = installApi([{ path: "/api/v3/users/9", body: BOB }]);

    const result = await op(["user", "lock", "9"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("user Bob Example (9) is already locked");
    expect(recorded).toHaveLength(1);
  });

  test("unlock needs --yes, then deletes the lock", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/9", body: BOB },
      { method: "DELETE", path: "/api/v3/users/9/lock", body: { ...BOB, status: "active" } },
    ]);

    const refused = await op(["user", "unlock", "9"]);
    const done = await op(["user", "unlock", "9", "--yes"]);

    expect(refused.exitCode).toBe(10);
    expect(refused.stderr).toContain("user unlock refuses to unlock user Bob Example (9) without confirmation.");
    expect(done.exitCode).toBe(0);
    expect(done.stdout).toBe("Unlocked user Bob Example (9).\n");
    expect(recorded.filter((call) => call.method === "DELETE")).toHaveLength(1);
  });

  test("unlock refuses a user who is not locked", async () => {
    installApi([{ path: "/api/v3/users/7", body: ALICE }]);

    const result = await op(["user", "unlock", "7", "--yes"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("user Alice Example (7) is not locked");
  });
});

describe("user delete", () => {
  test("previews the irreversible delete and writes nothing without --confirm", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/7", body: ALICE },
      membershipsTotal(7, 1),
    ]);

    const result = await op(["user", "delete", "7", "--yes"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("does not accept --yes");
    expect(result.stderr).toContain("irreversible");
    expect(result.stderr).toContain("1 membership");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("reports the accepted background deletion", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/7", body: ALICE },
      membershipsTotal(7, 1),
      { method: "DELETE", path: "/api/v3/users/7", status: 202 },
    ]);

    const result = await op(["user", "delete", "7", "--confirm", "7"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "Deletion of user Alice Example (7) was accepted; OpenProject removes it in the background.\n",
    );
    expect(recorded.at(-1)?.method).toBe("DELETE");
  });

  test("refuses a user the instance offers no delete for", async () => {
    const recorded = installApi([{ path: "/api/v3/users/me", body: ME }]);

    const result = await op(["user", "delete", "me", "--confirm", "5"]);

    expect(result.exitCode).toBe(8);
    expect(result.stderr).toContain("user Carol Admin (5) cannot be deleted by you");
    expect(recorded).toHaveLength(1);
  });
});

// fixture: live-capture 2026-12-10 (get_my_preferences), user name neutralised
const PREFERENCES = {
  _type: "UserPreferences", timeZone: "Asia/Jakarta", dateFormat: null, timeFormat: null,
  disableKeyboardShortcuts: false, requireDoubleClickForInlineEdit: false, warnOnLeavingUnsaved: true,
  commentSortDescending: true, autoHidePopups: true,
  dailyReminders: { times: ["08:00"], enabled: false },
  immediateReminders: { mentioned: true, personalReminder: true },
  pauseReminders: { enabled: false }, workdays: [],
  notifications: [{ watched: true, assignee: true, mentioned: true, _links: { project: { href: null } } }],
  _links: {
    self: { href: "/api/v3/users/5/preferences" },
    user: { href: "/api/v3/users/5", title: "Carol Admin" },
    updateImmediately: { href: "/api/v3/users/5/preferences", method: "patch" },
  },
};

describe("user preferences", () => {
  test("shows the caller's own preferences", async () => {
    installApi([{ path: "/api/v3/my_preferences", body: PREFERENCES }]);

    const result = await op(["user", "preferences", "--json", "--fields", "timeZone,autoHidePopups,user"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      timeZone: "Asia/Jakarta", autoHidePopups: true, user: { id: 5, name: "Carol Admin" },
    });
  });

  test("preferences-update patches only the given settings", async () => {
    const recorded = installApi([{
      method: "PATCH", path: "/api/v3/my_preferences",
      body: { ...PREFERENCES, timeZone: "Europe/Paris", autoHidePopups: false },
    }]);

    const result = await op([
      "user", "preferences-update", "--time-zone", "Europe/Paris", "--no-auto-hide-popups",
      "--fields", "timeZone,autoHidePopups",
    ]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(recorded[0]?.body ?? "")).toEqual({ timeZone: "Europe/Paris", autoHidePopups: false });
    expect(result.stdout).toMatch(/^timeZone\s+Europe\/Paris$/m);
  });

  test("preferences-update refuses no change and a bad --fields before any traffic", async () => {
    const recorded = installApi([]);

    const none = await op(["user", "preferences-update"]);
    const fields = await op(["user", "preferences-update", "--time-format", "%H:%M", "--fields", "nope"]);

    expect(none.exitCode).toBe(1);
    expect(none.stderr).toContain("--time-zone");
    expect(fields.exitCode).toBe(1);
    expect(fields.stderr).toContain('field "nope" is not a column');
    expect(recorded).toEqual([]);
  });
});
