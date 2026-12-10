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
  const root = await mkdtemp(join(tmpdir(), "user-working-times-"));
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

async function op(
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return run([...args], { ...await makeProfile(), ...env }, {});
}

// fixture: live-capture 2026-12-10 (get_user me), name, login, email neutralised
const ME = {
  _type: "User", id: 5, name: "Carol Admin", login: "carol", admin: true, firstName: "Carol",
  lastName: "Admin", email: "carol@example.test", status: "active", language: "en",
  _links: { self: { href: "/api/v3/users/5", title: "Carol Admin" } },
};

const HOURS = "/api/v3/users/5/working_hours";
const DAYS_OFF = "/api/v3/users/5/non_working_times";

// fixture: live-capture 2026-12-10 (create_user_working_hours on the caller, deleted right after)
const FUTURE_HOURS = {
  _type: "UserWorkingHours", id: 1, validFrom: "2099-01-01", mondayHours: 8, tuesdayHours: 8,
  wednesdayHours: 8, thursdayHours: 8, fridayHours: 6, saturdayHours: 0, sundayHours: 0,
  availabilityFactor: 100,
  _links: {
    self: { href: "/api/v3/users/5/working_hours/1" },
    user: { href: "/api/v3/users/5", title: "Carol Admin" },
  },
};

// fixture: spec-example (get_user_working_hours_record): a record already in effect, user renamed
const CURRENT_HOURS = {
  ...FUTURE_HOURS, id: 2, validFrom: "2024-01-01", fridayHours: 8,
  _links: {
    self: { href: "/api/v3/users/5/working_hours/2" },
    user: { href: "/api/v3/users/5", title: "Carol Admin" },
  },
};

function collection(self: string, elements: ReadonlyArray<unknown>): Record<string, unknown> {
  return {
    _type: "Collection", total: elements.length, count: elements.length,
    _embedded: { elements }, _links: { self: { href: self } },
  };
}

// fixture: live-capture 2026-12-10 (create_user_non_working_time on the caller, deleted right after)
const DAYS_OFF_RECORD = {
  _type: "UserNonWorkingTime", id: 1, startDate: "2027-03-01", endDate: "2027-03-02",
  _links: {
    self: { href: "/api/v3/users/5/non_working_times/1" },
    user: { href: "/api/v3/users/5", title: "Carol Admin" },
  },
};

const NOT_FOUND = {
  _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

describe("user working-hours", () => {
  test("lists the records with one column per week day", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      // fixture: live-capture 2026-12-10 (list_user_working_hours), with the record above
      { path: HOURS, body: collection(HOURS, [FUTURE_HOURS, CURRENT_HOURS]) },
    ]);

    const result = await op(["user", "working-hours", "me"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/users/me", HOURS]);
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toMatch(/^ID\s+VALID_FROM\s+MON\s+TUE\s+WED\s+THU\s+FRI\s+SAT\s+SUN\s+AVAILABILITY$/);
    expect(lines[1]).toMatch(/^1\s+2099-01-01\s+8\s+8\s+8\s+8\s+6\s+0\s+0\s+100$/);
  });

  test("reports FEATURE_UNAVAILABLE when the collection of a known user answers 404", async () => {
    installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: HOURS, status: 404, body: NOT_FOUND },
    ]);

    const result = await op(["user", "working-hours", "me"]);

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE]");
    expect(result.stderr).toContain("User working times");
  });
});

describe("user working-hours-get", () => {
  test("shows one record", async () => {
    installApi([
      { path: "/api/v3/users/5", body: ME },
      { path: `${HOURS}/1`, body: FUTURE_HOURS },
    ]);

    const result = await op(["user", "working-hours-get", "5", "1", "--json", "--fields", "id,validFrom,fridayHours,user"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1, validFrom: "2099-01-01", fridayHours: 6, user: { id: 5, name: "Carol Admin" },
    });
  });

  test("words a missing record with its owner", async () => {
    installApi([
      { path: "/api/v3/users/5", body: ME },
      { path: `${HOURS}/9`, status: 404, body: NOT_FOUND },
    ]);

    const result = await op(["user", "working-hours-get", "5", "9"]);

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("working hours record 9 of user Carol Admin (5) was not found");
  });
});

describe("user working-hours-add", () => {
  test("sends seven day hours and availability 100 by default", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { method: "POST", path: HOURS, status: 201, body: FUTURE_HOURS },
    ]);

    const result = await op(["user", "working-hours-add", "me", "--from", "2099-01-01", "--hours", "8,8,8,8,6,0,0"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({
      validFrom: "2099-01-01", mondayHours: 8, tuesdayHours: 8, wednesdayHours: 8, thursdayHours: 8,
      fridayHours: 6, saturdayHours: 0, sundayHours: 0, availabilityFactor: 100,
    });
    expect(result.stdout).toMatch(/^fridayHours\s+6$/m);
  });

  test("a --fields typo after the write says the record was added", async () => {
    installApi([
      { path: "/api/v3/users/me", body: ME },
      { method: "POST", path: HOURS, status: 201, body: FUTURE_HOURS },
    ]);

    const result = await op(["user", "working-hours-add", "me", "--from", "2099-01-01", "--hours", "8,8,8,8,6,0,0", "--fields", "fryday"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("working hours record 1 of user Carol Admin (5) was added");
  });

  test.each([
    [["--from", "2099-01-01", "--hours", "8,8,8,8,8"], "seven comma-separated hours"],
    [["--from", "2099-01-01", "--hours", "8,8,8,8,8,0,25"], "seven comma-separated hours"],
    [["--from", "2099-01-01", "--hours", "8,8,8,8,8,0,0", "--availability", "120"], "0 to 100"],
    [["--from", "01.01.2099", "--hours", "8,8,8,8,8,0,0"], "not a real YYYY-MM-DD date"],
  ])("refuses %j before any traffic", async (flags, message) => {
    const recorded = installApi([]);

    const result = await op(["user", "working-hours-add", "me", ...flags]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(recorded).toEqual([]);
  });
});

describe("user working-hours-update", () => {
  test("changes a future record, sending only what differs", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${HOURS}/1`, body: FUTURE_HOURS },
      // fixture: live-capture 2026-12-10 (update_user_working_hours_record)
      { method: "PATCH", path: `${HOURS}/1`, body: { ...FUTURE_HOURS, fridayHours: 4, availabilityFactor: 80 } },
    ]);

    const result = await op(["user", "working-hours-update", "me", "1", "--hours", "8,8,8,8,4,0,0", "--availability", "80"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const patch = recorded.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "")).toEqual({ fridayHours: 4, availabilityFactor: 80 });
    expect(result.stdout).toMatch(/^availabilityFactor\s+80$/m);
  });

  test("refuses a record already in effect, before writing", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${HOURS}/2`, body: CURRENT_HOURS },
    ]);

    const result = await op(["user", "working-hours-update", "me", "2", "--availability", "80"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("is in effect since 2024-01-01");
    expect(result.stderr).toContain("op-cli user working-hours-add 5");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("needs a change", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "working-hours-update", "me", "1"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("needs at least one change");
    expect(recorded).toEqual([]);
  });

  test("refuses a bad --fields before any traffic", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "working-hours-update", "me", "1", "--availability", "80", "--fields", "nope"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nope" is not a column');
    expect(recorded).toEqual([]);
  });
});

describe("user working-hours-delete", () => {
  test("refuses without --yes and previews the record", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${HOURS}/1`, body: FUTURE_HOURS },
    ]);

    const result = await op(["user", "working-hours-delete", "me", "1"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("refuses to remove working hours record 1 of user Carol Admin (5)");
    expect(result.stderr).toContain("It applies from 2099-01-01: 8,8,8,8,6,0,0 at 100% availability.");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("deletes with --yes", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${HOURS}/1`, body: FUTURE_HOURS },
      { method: "DELETE", path: `${HOURS}/1`, status: 204 },
    ]);

    const result = await op(["user", "working-hours-delete", "me", "1", "--yes"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Deleted working hours record 1 of user Carol Admin (5).\n");
    expect(recorded.at(-1)).toMatchObject({ method: "DELETE", path: `${HOURS}/1` });
  });
});

describe("user non-working", () => {
  test("lists one year's ranges", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      // fixture: live-capture 2026-12-10 (list_user_non_working_times year=2027), with the record above
      { path: `${DAYS_OFF}?year=2027`, body: collection(DAYS_OFF, [DAYS_OFF_RECORD]) },
    ]);

    const result = await op(["user", "non-working", "me", "--year", "2027"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(recorded.at(-1)?.path).toBe(`${DAYS_OFF}?year=2027`);
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toMatch(/^ID\s+START\s+END$/);
    expect(lines[1]).toMatch(/^1\s+2027-03-01\s+2027-03-02$/);
  });

  test("lists this year without --year, as the API defaults", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      // fixture: live-capture 2026-12-10 (list_user_non_working_times): none exists
      { path: DAYS_OFF, body: collection(DAYS_OFF, []) },
    ]);

    const result = await op(["user", "non-working", "me", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(recorded.at(-1)?.path).toBe(DAYS_OFF);
  });

  test("refuses a --year that is not four digits", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "non-working", "me", "--year", "27"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("is not a year");
    expect(recorded).toEqual([]);
  });
});

describe("user non-working-get", () => {
  test("shows one range", async () => {
    installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${DAYS_OFF}/1`, body: DAYS_OFF_RECORD },
    ]);

    const result = await op(["user", "non-working-get", "me", "1", "--json", "--fields", "startDate,endDate"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ startDate: "2027-03-01", endDate: "2027-03-02" });
  });
});

describe("user non-working-add", () => {
  test("a single day when --to is left out", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { method: "POST", path: DAYS_OFF, status: 201, body: { ...DAYS_OFF_RECORD, endDate: "2027-03-01" } },
    ]);

    const result = await op(["user", "non-working-add", "me", "--from", "2027-03-01"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({ startDate: "2027-03-01", endDate: "2027-03-01" });
  });

  test("quotes the instance's refusal of an overlapping range", async () => {
    installApi([
      { path: "/api/v3/users/me", body: ME },
      {
        method: "POST", path: DAYS_OFF, status: 422,
        // fixture: live-capture 2026-12-10 (create_user_non_working_time overlapping an existing range)
        body: {
          _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
          message: "Start date overlaps with an existing non-working day range.",
          _embedded: { details: { attribute: "startDate" } },
        },
      },
    ]);

    const result = await op(["user", "non-working-add", "me", "--from", "2027-03-02"]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Start date overlaps with an existing non-working day range.");
  });

  test("refuses --to before --from before any traffic", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "non-working-add", "me", "--from", "2027-03-02", "--to", "2027-03-01"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("the last day 2027-03-01 is before the first day 2027-03-02");
    expect(recorded).toEqual([]);
  });
});

describe("user non-working-update", () => {
  test("moves the last day", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${DAYS_OFF}/1`, body: DAYS_OFF_RECORD },
      // fixture: live-capture 2026-12-10 (update_user_non_working_time)
      { method: "PATCH", path: `${DAYS_OFF}/1`, body: { ...DAYS_OFF_RECORD, endDate: "2027-03-03" } },
    ]);

    const result = await op(["user", "non-working-update", "me", "1", "--to", "2027-03-03"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const patch = recorded.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "")).toEqual({ endDate: "2027-03-03" });
    expect(result.stdout).toMatch(/^endDate\s+2027-03-03$/m);
  });

  test("checks a new first day against the stored last day", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${DAYS_OFF}/1`, body: DAYS_OFF_RECORD },
    ]);

    const result = await op(["user", "non-working-update", "me", "1", "--from", "2027-03-05"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("the last day 2027-03-02 is before the first day 2027-03-05");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("refuses a bad --fields before any traffic", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "non-working-update", "me", "1", "--to", "2027-03-04", "--fields", "nope"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nope" is not a column');
    expect(recorded).toEqual([]);
  });
});

describe("user non-working-delete", () => {
  test("refuses without --yes and previews the range", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${DAYS_OFF}/1`, body: DAYS_OFF_RECORD },
    ]);

    const result = await op(["user", "non-working-delete", "me", "1"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("refuses to remove non-working time 1 of user Carol Admin (5)");
    expect(result.stderr).toContain("It covers 2027-03-01 to 2027-03-02");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("deletes with --yes", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${DAYS_OFF}/1`, body: DAYS_OFF_RECORD },
      { method: "DELETE", path: `${DAYS_OFF}/1`, status: 204 },
    ]);

    const result = await op(["user", "non-working-delete", "me", "1", "--yes"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Deleted non-working time 1 of user Carol Admin (5).\n");
    expect(recorded.at(-1)).toMatchObject({ method: "DELETE", path: `${DAYS_OFF}/1` });
  });
});
