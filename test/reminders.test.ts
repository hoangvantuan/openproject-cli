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
  root = await mkdtemp(join(tmpdir(), "op-cli-reminders-"));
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

// fixture: live-capture 2026-12-10 (list_reminders)
const REMINDER_LIST = {
  _type: "Collection",
  total: 1,
  count: 1,
  pageSize: 30,
  offset: 1,
  _embedded: {
    elements: [{
      _type: "Reminder",
      id: 1,
      remindAt: "2026-12-12T02:30:00.000Z",
      note: "op-cli-test-87",
      _links: {
        self: { href: "/api/v3/reminders/1" },
        creator: { href: "/api/v3/users/5", title: "Alice Example" },
        remindable: { href: "/api/v3/work_packages/3334", title: "test" },
      },
    }],
  },
  _links: {
    self: { href: "/api/v3/reminders?offset=1&pageSize=30" },
    jumpTo: { href: "/api/v3/reminders?offset=%7Boffset%7D&pageSize=30", templated: true },
    changeSize: { href: "/api/v3/reminders?offset=1&pageSize=%7Bsize%7D", templated: true },
  },
};

// fixture: live-capture 2026-12-10 (list_work_package_reminders)
const WP_REMINDER_LIST = {
  ...REMINDER_LIST,
  _links: {
    self: { href: "/api/v3/work_packages/3334/reminders?offset=1&pageSize=30" },
    jumpTo: { href: "/api/v3/work_packages/3334/reminders?offset=%7Boffset%7D&pageSize=30", templated: true },
    changeSize: { href: "/api/v3/work_packages/3334/reminders?offset=1&pageSize=%7Bsize%7D", templated: true },
  },
};

// fixture: live-capture 2026-12-10 (create_work_package_reminder; the
// embedded creator and work package are trimmed, the CLI reads _links)
const CREATED = {
  _type: "Reminder",
  id: 1,
  remindAt: "2026-12-12T02:30:00.000Z",
  note: "op-cli-test-87",
  _links: {
    self: { href: "/api/v3/reminders/1" },
    creator: { href: "/api/v3/users/5", title: "Alice Example" },
    remindable: { href: "/api/v3/work_packages/3334", title: "test" },
  },
};

// fixture: live-capture 2026-12-10 (update_reminder; embedded resources trimmed)
const UPDATED = { ...CREATED, remindAt: "2026-12-14T03:00:00.000Z", note: "op-cli-test-87b" };

// fixture: live-capture 2026-12-10 (create_work_package_reminder, 409)
const CONFLICT_BODY = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:UpdateConflict",
  message: "You can only set one reminder at a time for a work package. Please delete or update the existing reminder.",
};

// fixture: live-capture 2026-12-10 (get_work_package / list_work_package_reminders, 404)
const WP_NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The work package you are looking for cannot be found or has been deleted.",
};

// fixture: live-capture 2026-12-10 (create_work_package_reminder, 422 for a past time)
const PAST_TIME = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:MultipleErrors",
  message: "Multiple field constraints have been violated.",
};

interface Route {
  readonly method: string;
  readonly path: string;
  readonly status?: number;
  readonly body?: unknown;
}

/** Installs the routes and returns every request seen, with its JSON body. */
function installApi(routes: ReadonlyArray<Route>): Array<{ request: string; body?: unknown }> {
  const seen: Array<{ request: string; body?: unknown }> = [];
  const pool = mockAgent.get(INSTANCE_URL);
  for (const route of routes) {
    pool.intercept({ path: route.path, method: route.method }).reply((options) => {
      const raw = typeof options.body === "string" ? options.body : undefined;
      seen.push({
        request: `${route.method} ${route.path}`,
        ...(raw === undefined ? {} : { body: JSON.parse(raw) as unknown }),
      });
      return { statusCode: route.status ?? 200, data: route.body === undefined ? "" : JSON.stringify(route.body) };
    });
  }
  return seen;
}

const requests = (seen: ReadonlyArray<{ request: string }>): Array<string> =>
  seen.map((entry) => entry.request);

describe("reminder list", () => {
  test("lists id, time, note and work package of every active reminder", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/reminders", body: REMINDER_LIST }]);

    const result = await run(["reminder", "list"], env, {});

    expect(result.exitCode).toBe(0);
    for (const cell of ["ID", "REMIND AT", "NOTE", "WORK PACKAGE", "2026-12-12T02:30:00.000Z", "op-cli-test-87", "test"]) {
      expect(result.stdout).toContain(cell);
    }
    expect(requests(seen)).toEqual(["GET /api/v3/reminders"]);
  });

  test("--json emits the flat records; --fields projects them", async () => {
    installApi([{ method: "GET", path: "/api/v3/reminders", body: REMINDER_LIST }]);

    const result = await run(["reminder", "list", "--json", "--fields", "id,remindable"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 1, remindable: { id: 3334, name: "test" } }]);
  });

  test("a 404 on the collection is FEATURE_UNAVAILABLE", async () => {
    installApi([{ method: "GET", path: "/api/v3/reminders", status: 404, body: { _type: "Error", message: "not found" } }]);

    const result = await run(["reminder", "list"], env, {});

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("FEATURE_UNAVAILABLE");
    expect(result.stderr).toContain("Reminders");
  });

  test("warns when the instance reports more reminders than it returned", async () => {
    installApi([{ method: "GET", path: "/api/v3/reminders", body: { ...REMINDER_LIST, total: 31 } }]);

    const result = await run(["reminder", "list"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Showing 1 of 31 reminders");
  });
});

describe("wp reminders", () => {
  test("lists the caller's reminders on one work package", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/work_packages/3334/reminders", body: WP_REMINDER_LIST },
    ]);

    const result = await run(["wp", "reminders", "3334", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{
      id: 1,
      remindAt: "2026-12-12T02:30:00.000Z",
      note: "op-cli-test-87",
      creator: { id: 5, name: "Alice Example" },
      remindable: { id: 3334, name: "test" },
    }]);
    expect(requests(seen)).toEqual(["GET /api/v3/work_packages/3334/reminders"]);
  });

  test("a missing work package stays NOT_FOUND", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/work_packages/99999999/reminders", status: 404, body: WP_NOT_FOUND },
      { method: "GET", path: "/api/v3/work_packages/99999999", status: 404, body: WP_NOT_FOUND },
    ]);

    const result = await run(["wp", "reminders", "99999999"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("NOT_FOUND");
    expect(result.stderr).toContain("work package 99999999 does not exist");
    expect(requests(seen)).toEqual([
      "GET /api/v3/work_packages/99999999/reminders",
      "GET /api/v3/work_packages/99999999",
    ]);
  });

  test("a 404 below an existing work package is FEATURE_UNAVAILABLE", async () => {
    installApi([
      { method: "GET", path: "/api/v3/work_packages/3334/reminders", status: 404, body: WP_NOT_FOUND },
      { method: "GET", path: "/api/v3/work_packages/3334", body: { _type: "WorkPackage", id: 3334, subject: "test" } },
    ]);

    const result = await run(["wp", "reminders", "3334"], env, {});

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("FEATURE_UNAVAILABLE");
  });

  test("an unknown --fields column and a non-numeric id are refused before any traffic", async () => {
    const badField = await run(["wp", "reminders", "3334", "--fields", "nope"], env, {});
    const badId = await run(["wp", "reminders", "abc"], env, {});

    expect(badField.exitCode).toBe(1);
    expect(badField.stderr).toContain('field "nope" is not a column');
    expect(badId.exitCode).toBe(1);
    expect(badId.stderr).toContain('work package "abc" is not an id');
  });
});

describe("wp remind", () => {
  test("posts the time as UTC and the note, then shows the record", async () => {
    const seen = installApi([
      { method: "POST", path: "/api/v3/work_packages/3334/reminders", status: 201, body: CREATED },
    ]);

    const result = await run(
      ["wp", "remind", "3334", "--at", "2026-12-12T09:30+07:00", "--note", "op-cli-test-87"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(seen).toEqual([{
      request: "POST /api/v3/work_packages/3334/reminders",
      body: { remindAt: "2026-12-12T02:30:00Z", note: "op-cli-test-87" },
    }]);
    expect(result.stdout).toMatch(/remindAt\s+2026-12-12T02:30:00.000Z/);
    expect(result.stdout).toMatch(/remindable\s+test/);
  });

  test("a time without an offset is local time; a bare date is 09:00 local time", async () => {
    const seen = installApi([
      { method: "POST", path: "/api/v3/work_packages/3334/reminders", status: 201, body: CREATED },
      { method: "POST", path: "/api/v3/work_packages/3335/reminders", status: 201, body: CREATED },
    ]);

    await run(["wp", "remind", "3334", "--at", "2026-12-12T14:05"], env, {});
    await run(["wp", "remind", "3335", "--at", "2026-12-13"], env, {});

    const utc = (date: Date): string => date.toISOString().replace(/\.000Z$/, "Z");
    expect(seen.map((entry) => entry.body)).toEqual([
      { remindAt: utc(new Date(2026, 11, 12, 14, 5)) },
      { remindAt: utc(new Date(2026, 11, 13, 9, 0)) },
    ]);
  });

  test("a value that is no date-time is refused before any traffic", async () => {
    for (const at of ["tomorrow", "2026-02-30", "2026-12-12T25:00", "12/12/2026"]) {
      const result = await run(["wp", "remind", "3334", "--at", at], env, {});
      expect(result.exitCode, at).toBe(1);
      expect(result.stderr, at).toContain(`--at "${at}" is not a date-time`);
    }
  });

  test("--at is required", async () => {
    const result = await run(["wp", "remind", "3334"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--at");
  });

  test("a second active reminder is a CONFLICT that names the commands to run", async () => {
    installApi([
      { method: "POST", path: "/api/v3/work_packages/3334/reminders", status: 409, body: CONFLICT_BODY },
    ]);

    const result = await run(["wp", "remind", "3334", "--at", "2026-12-13"], env, {});

    expect(result.exitCode).toBe(5);
    expect(result.stderr).toContain("CONFLICT");
    expect(result.stderr).toContain("op-cli wp reminders 3334, then op-cli reminder update <reminder-id>");
  });

  test("a past time is the instance's refusal; a 5xx leaves the outcome unknown", async () => {
    installApi([
      { method: "POST", path: "/api/v3/work_packages/3334/reminders", status: 422, body: PAST_TIME },
      { method: "POST", path: "/api/v3/work_packages/3335/reminders", status: 502, body: {} },
    ]);

    const past = await run(["wp", "remind", "3334", "--at", "2026-12-01"], env, {});
    const broken = await run(["wp", "remind", "3335", "--at", "2026-12-13"], env, {});

    expect(past.exitCode).toBe(2);
    expect(past.stderr).toContain("OpenProject rejected the create");
    expect(broken.exitCode).toBe(6);
    expect(broken.stderr).toContain("whether the reminder was set is unknown");
    expect(broken.stderr).toContain("op-cli wp reminders 3335");
  });

  test("a bad --fields name after the create says the reminder exists", async () => {
    installApi([
      { method: "POST", path: "/api/v3/work_packages/3334/reminders", status: 201, body: CREATED },
    ]);

    const result = await run(["wp", "remind", "3334", "--at", "2026-12-13", "--fields", "nope"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('reminder 1 was created; field "nope" is not a column');
  });
});

describe("reminder update", () => {
  test("patches the time and note and shows the record", async () => {
    const seen = installApi([{ method: "PATCH", path: "/api/v3/reminders/1", body: UPDATED }]);

    const result = await run(
      ["reminder", "update", "1", "--at", "2026-12-14T10:00+07:00", "--note", "op-cli-test-87b", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(seen).toEqual([{
      request: "PATCH /api/v3/reminders/1",
      body: { remindAt: "2026-12-14T03:00:00Z", note: "op-cli-test-87b" },
    }]);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 1, note: "op-cli-test-87b" });
  });

  test('--note "" clears the note', async () => {
    const seen = installApi([{ method: "PATCH", path: "/api/v3/reminders/1", body: { ...UPDATED, note: "" } }]);

    const result = await run(["reminder", "update", "1", "--note", "", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(seen[0]?.body).toEqual({ note: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({ note: null });
  });

  test("nothing to change, a bad --fields name or a non-numeric id is refused before any traffic", async () => {
    const nothing = await run(["reminder", "update", "1"], env, {});
    const badField = await run(["reminder", "update", "1", "--note", "x", "--fields", "nope"], env, {});
    const badId = await run(["reminder", "update", "first", "--note", "x"], env, {});

    expect(nothing.exitCode).toBe(1);
    expect(nothing.stderr).toContain("pass --at, --note, or both");
    expect(badField.exitCode).toBe(1);
    expect(badField.stderr).toContain('field "nope" is not a column');
    expect(badId.exitCode).toBe(1);
    expect(badId.stderr).toContain('reminder "first" is not an id');
  });

  test("another user's or a past reminder is NOT_FOUND", async () => {
    installApi([{ method: "PATCH", path: "/api/v3/reminders/1", status: 404, body: { _type: "Error", message: "gone" } }]);

    const result = await run(["reminder", "update", "1", "--note", "x"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("reminder 1 is not among your active reminders");
  });
});

describe("reminder delete", () => {
  test("without --yes exits 10, previews the reminder and deletes nothing", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/reminders", body: REMINDER_LIST }]);

    const result = await run(["reminder", "delete", "1"], env, {});

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("CONFIRMATION_REQUIRED");
    expect(result.stderr).toContain(
      'Reminds at 2026-12-12T02:30:00.000Z about work package 3334 (test), note "op-cli-test-87".',
    );
    expect(requests(seen)).toEqual(["GET /api/v3/reminders"]);
  });

  test("with --yes deletes the reminder", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/reminders", body: REMINDER_LIST },
      { method: "DELETE", path: "/api/v3/reminders/1", status: 204 },
    ]);

    const result = await run(["reminder", "delete", "1", "--yes"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Deleted reminder 1.\n");
    expect(requests(seen)).toEqual(["GET /api/v3/reminders", "DELETE /api/v3/reminders/1"]);
  });

  test("a reminder that is not among the caller's is NOT_FOUND, with no delete", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/reminders", body: REMINDER_LIST }]);

    const result = await run(["reminder", "delete", "2", "--yes"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("reminder 2 is not among your active reminders");
    expect(requests(seen)).toEqual(["GET /api/v3/reminders"]);
  });

  test("a 5xx on the delete leaves the outcome unknown", async () => {
    installApi([
      { method: "GET", path: "/api/v3/reminders", body: REMINDER_LIST },
      { method: "DELETE", path: "/api/v3/reminders/1", status: 500, body: {} },
    ]);

    const result = await run(["reminder", "delete", "1", "--yes"], env, {});

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("whether the reminder was deleted is unknown");
  });
});
