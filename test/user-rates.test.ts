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
  const root = await mkdtemp(join(tmpdir(), "user-rates-"));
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

// fixture: live-capture 2026-12-10 (list_principals), trimmed to one user
const PRINCIPALS = {
  _type: "Collection", total: 1, count: 1, pageSize: 100, offset: 1,
  _embedded: { elements: [{ _type: "User", id: 7, name: "Alice Example", login: "alice", _links: {} }] },
  _links: { self: { href: "/api/v3/principals" } },
};

const RATES = "/api/v3/principals/5/hourly_rates";

// fixture: spec-example (list_principal_hourly_rates): HourlyRateCollectionModel, principal renamed
// (the live instance has no hourly rate)
const PROJECT_RATE = {
  _type: "HourlyRate", id: 1, validFrom: "2025-01-01", rate: 50,
  _links: {
    self: { href: "/api/v3/principals/5/hourly_rates/1" },
    principal: { href: "/api/v3/users/5", title: "Carol Admin" },
    project: { href: "/api/v3/projects/7", title: "Customer Portal" },
  },
};
const DEFAULT_RATE = {
  _type: "HourlyRate", id: 2, validFrom: "2024-01-01", rate: 30,
  _links: {
    self: { href: "/api/v3/principals/5/hourly_rates/2" },
    principal: { href: "/api/v3/users/5", title: "Carol Admin" },
  },
};
const RATE_COLLECTION = {
  _type: "Collection", total: 2, count: 2,
  _links: { self: { href: RATES } },
  _embedded: { elements: [PROJECT_RATE, DEFAULT_RATE] },
};

// fixture: live-capture 2026-12-10 (list_principal_hourly_rates): no rate exists
const NO_RATES = {
  _type: "Collection", total: 0, count: 0, _embedded: { elements: [] },
  _links: { self: { href: RATES } },
};

const NOT_FOUND = {
  _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

describe("user rates", () => {
  test("lists project rates and the default rate, whose project is empty", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: RATES, body: RATE_COLLECTION },
    ]);

    const result = await op(["user", "rates", "me"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/users/me", RATES]);
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toMatch(/^ID\s+VALID_FROM\s+RATE\s+PROJECT$/);
    expect(lines[1]).toMatch(/^1\s+2025-01-01\s+50\s+Customer Portal$/);
    expect(lines[2]).toMatch(/^2\s+2024-01-01\s+30$/);
  });

  test("resolves a user by login and prints an empty JSON list", async () => {
    const recorded = installApi([
      { path: "/api/v3/principals?pageSize=100", body: PRINCIPALS },
      { path: "/api/v3/principals/7/hourly_rates", body: { ...NO_RATES, _links: { self: { href: "/api/v3/principals/7/hourly_rates" } } } },
    ]);

    const result = await op(["user", "rates", "alice", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(recorded.at(-1)?.path).toBe("/api/v3/principals/7/hourly_rates");
  });

  test("reports FEATURE_UNAVAILABLE when the rates collection of a known user answers 404", async () => {
    installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: RATES, status: 404, body: NOT_FOUND },
    ]);

    const result = await op(["user", "rates", "me", "--json"]);

    expect(result.exitCode).toBe(9);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "FEATURE_UNAVAILABLE", feature: "Hourly rates", path: RATES },
    });
  });

  test("keeps a missing user NOT_FOUND", async () => {
    installApi([{ path: "/api/v3/users/99", status: 404, body: NOT_FOUND }]);

    const result = await op(["user", "rates", "99"]);

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("user 99 was not found");
  });
});

describe("user rate-get", () => {
  test("shows one rate as a flat record", async () => {
    installApi([
      { path: "/api/v3/users/5", body: ME },
      { path: `${RATES}/1`, body: PROJECT_RATE },
    ]);

    const result = await op(["user", "rate-get", "5", "1", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1, validFrom: "2025-01-01", rate: 50,
      principal: { id: 5, name: "Carol Admin" },
      project: { id: 7, name: "Customer Portal" },
    });
  });

  test("words a missing rate with its owner", async () => {
    installApi([
      { path: "/api/v3/users/5", body: ME },
      { path: `${RATES}/9`, status: 404, body: NOT_FOUND },
    ]);

    const result = await op(["user", "rate-get", "5", "9"]);

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("hourly rate 9 of user Carol Admin (5) was not found");
    expect(result.stderr).toContain("op-cli user rates 5");
  });

  test("refuses a rate id that is not a number before any traffic", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "rate-get", "me", "latest"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(recorded).toEqual([]);
  });
});

describe("user rate-add", () => {
  test("adds the default rate without a project link", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { method: "POST", path: RATES, status: 201, body: DEFAULT_RATE },
    ]);

    const result = await op(["user", "rate-add", "me", "--rate", "30", "--from", "2024-01-01", "--default"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({ validFrom: "2024-01-01", rate: 30 });
    expect(result.stdout).toMatch(/^rate\s+30$/m);
  });

  test("adds a project rate for an explicit --project", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { method: "POST", path: RATES, status: 201, body: PROJECT_RATE },
    ]);

    const result = await op(["user", "rate-add", "me", "--rate", "72.50", "--from", "2025-01-01", "--project", "7", "--json", "--fields", "id,project"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({
      validFrom: "2025-01-01", rate: 72.5, _links: { project: { href: "/api/v3/projects/7" } },
    });
    expect(JSON.parse(result.stdout)).toEqual({ id: 1, project: { id: 7, name: "Customer Portal" } });
  });

  test("the profile's default project never turns a rate into a project rate", async () => {
    const recorded = installApi([]);

    const result = await op(
      ["user", "rate-add", "me", "--rate", "30", "--from", "2024-01-01"],
      { OP_CLI_PROJECT: "7" },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("needs --project or --default");
    expect(recorded).toEqual([]);
  });

  test.each([
    [["--rate", "30", "--from", "2024-01-01", "--default", "--project", "7"], "exclude each other"],
    [["--rate", "0", "--from", "2024-01-01", "--default"], "not a positive amount"],
    [["--rate", "1e3", "--from", "2024-01-01", "--default"], "not a positive amount"],
    [["--rate", "30", "--from", "2024-02-30", "--default"], "not a real YYYY-MM-DD date"],
  ])("refuses %j before any traffic", async (flags, message) => {
    const recorded = installApi([]);

    const result = await op(["user", "rate-add", "me", ...flags]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(recorded).toEqual([]);
  });

  test("quotes the instance's refusal", async () => {
    installApi([
      { path: "/api/v3/users/me", body: ME },
      {
        method: "POST", path: RATES, status: 422,
        body: {
          _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
          message: "Valid from has already been taken.", _embedded: { details: { attribute: "validFrom" } },
        },
      },
    ]);

    const result = await op(["user", "rate-add", "me", "--rate", "30", "--from", "2024-01-01", "--default"]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Valid from has already been taken.");
  });
});

describe("user rate-update", () => {
  test("refuses without --yes and previews the recalculation, writing nothing", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${RATES}/1`, body: PROJECT_RATE },
    ]);

    const result = await op(["user", "rate-update", "me", "1", "--rate", "60"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("user rate-update refuses to change hourly rate 1 of user Carol Admin (5)");
    expect(result.stderr).toContain("the rate in project Customer Portal of 50 from 2025-01-01");
    expect(result.stderr).toContain("rate: 50 → 60");
    expect(result.stderr).toContain("recalculated");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("sends only the changed attributes with --yes", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${RATES}/1`, body: PROJECT_RATE },
      { method: "PATCH", path: `${RATES}/1`, body: { ...PROJECT_RATE, rate: 60 } },
    ]);

    const result = await op(["user", "rate-update", "me", "1", "--rate", "60", "--from", "2025-01-01", "--yes"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const patch = recorded.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "")).toEqual({ rate: 60 });
    expect(result.stdout).toMatch(/^rate\s+60$/m);
  });

  test("writes nothing when the values are already stored", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${RATES}/1`, body: PROJECT_RATE },
    ]);

    const result = await op(["user", "rate-update", "me", "1", "--rate", "50"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("already has these values; nothing was written");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("needs a change", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "rate-update", "me", "1", "--yes"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("needs at least one change");
    expect(recorded).toEqual([]);
  });

  test("refuses a bad --fields before any traffic", async () => {
    const recorded = installApi([]);

    const result = await op(["user", "rate-update", "me", "1", "--rate", "60", "--yes", "--fields", "nope"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nope" is not a column');
    expect(recorded).toEqual([]);
  });
});

describe("user rate-delete", () => {
  test("refuses without --yes and names the period whose costs change", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${RATES}/2`, body: DEFAULT_RATE },
    ]);

    const result = await op(["user", "rate-delete", "me", "2"]);

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("[CONFIRMATION_REQUIRED]");
    expect(result.stderr).toContain("the default rate of 30 from 2024-01-01");
    expect(result.stderr).toContain("Costs booked from 2024-01-01 are recalculated with the rate that takes over.");
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("deletes with --yes", async () => {
    const recorded = installApi([
      { path: "/api/v3/users/me", body: ME },
      { path: `${RATES}/2`, body: DEFAULT_RATE },
      { method: "DELETE", path: `${RATES}/2`, status: 204 },
    ]);

    const result = await op(["user", "rate-delete", "me", "2", "--yes"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Deleted hourly rate 2 of user Carol Admin (5).\n");
    expect(recorded.at(-1)).toMatchObject({ method: "DELETE", path: `${RATES}/2` });
  });
});
