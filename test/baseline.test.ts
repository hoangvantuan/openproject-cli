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

async function makeRoom(project?: number): Promise<{ configDir: string; cacheDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "baseline-"));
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
      profiles: { default: project === undefined ? { url: INSTANCE } : { url: INSTANCE, project } },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  return { configDir, cacheDir: join(root, "cache") };
}

type Reply = unknown | { readonly status: number; readonly body: unknown };

function isStatusReply(value: unknown): value is { status: number; body: unknown } {
  return typeof value === "object" && value !== null && "status" in value && "body" in value;
}

/**
 * Exactly the listed GET paths answer; any other request fails the run
 * (net connect disabled), so a green test also proves the traffic.
 */
function installApi(gets: Record<string, Reply>): Array<string> {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  const seen: Array<string> = [];
  const pool = mockAgent.get(INSTANCE);
  for (const [path, reply] of Object.entries(gets)) {
    pool
      .intercept({ path, method: "GET" })
      .reply(() => {
        seen.push(path);
        return isStatusReply(reply)
          ? { statusCode: reply.status, data: reply.body }
          : { statusCode: 200, data: reply };
      })
      .persist();
  }
  return seen;
}

async function cli(
  room: { configDir: string; cacheDir: string },
  args: ReadonlyArray<string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return run(args, { OP_CLI_CONFIG_DIR: room.configDir, OP_CLI_CACHE_DIR: room.cacheDir }, {});
}

/** The local UTC offset as OpenProject's relative keywords take it, e.g. "+07:00". */
function localOffset(): string {
  const minutes = -new Date().getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
}

// fixture: live-capture 2026-12-10 (list_work_packages with
// timestamps=P-30D,PT0S on test-project): every element carries `_meta`
// for the current moment and `_embedded.attributesByTimestamp`, one entry
// per timestamp; the baseline entry holds only the attributes and links
// that differ (a changed link carries its href without a title), and a
// work package that did not exist then has `exists: false` and no links.
// Subjects and names are neutral; a third element "left" (stopped
// matching) is shaped from the same capture with matchesFilters false.
function baselineElement(
  id: number,
  subject: string,
  then: Record<string, unknown>,
  now: { exists: boolean; matchesFilters: boolean } = { exists: true, matchesFilters: true },
): Record<string, unknown> {
  return {
    _meta: { ...now, timestamp: "PT0S" },
    _type: "WorkPackage",
    id,
    lockVersion: 2,
    subject,
    estimatedTime: null,
    _embedded: {
      attributesByTimestamp: [
        then,
        {
          _meta: { exists: true, timestamp: "PT0S", matchesFilters: true },
          _links: {
            self: { href: `/api/v3/work_packages/${String(id)}`, title: subject },
            schema: { href: "/api/v3/work_packages/schemas/12-1" },
          },
        },
      ],
    },
    _links: {
      self: { href: `/api/v3/work_packages/${String(id)}`, title: subject },
      project: { href: "/api/v3/projects/12", title: "Test project" },
      type: { href: "/api/v3/types/1", title: "Task" },
      status: { href: "/api/v3/statuses/1", title: "New" },
      priority: { href: "/api/v3/priorities/8", title: "Normal" },
      assignee: { href: null },
    },
  };
}

function baselinePage(timestamp: string): Record<string, unknown> {
  const meta = (exists: boolean, matchesFilters: boolean): Record<string, unknown> => ({
    exists,
    timestamp,
    matchesFilters,
  });
  return {
    _type: "WorkPackageCollection",
    total: 4,
    count: 4,
    pageSize: 100,
    offset: 1,
    _embedded: {
      elements: [
        baselineElement(3334, "Unchanged task", {
          _meta: meta(true, true),
          _links: {
            self: { href: "/api/v3/work_packages/3334?timestamps=2026-11-10T12%3A53%3A48Z", title: "Unchanged task" },
            schema: { href: "/api/v3/work_packages/schemas/12-1" },
          },
        }),
        baselineElement(3335, "Changed task", {
          _meta: meta(true, true),
          estimatedTime: "PT2H",
          _links: {
            self: { href: "/api/v3/work_packages/3335?timestamps=2026-11-10T12%3A53%3A48Z", title: "Changed task" },
            schema: { href: "/api/v3/work_packages/schemas/12-1" },
            status: { href: "/api/v3/statuses/7" },
          },
        }),
        baselineElement(3684, "New task", { _meta: meta(false, false) }),
        baselineElement(
          3336,
          "Closed task",
          {
            _meta: meta(true, true),
            _links: {
              self: { href: "/api/v3/work_packages/3336?timestamps=2026-11-10T12%3A53%3A48Z", title: "Closed task" },
              schema: { href: "/api/v3/work_packages/schemas/12-1" },
            },
          },
          { exists: true, matchesFilters: false },
        ),
      ],
    },
    _links: { self: { href: "/api/v3/work_packages" } },
  };
}

function wpListPath(timestamp: string, pageSize = 100): string {
  return `/api/v3/work_packages?filters=${encodeURIComponent("[]")}`
    + `&timestamps=${encodeURIComponent(`${timestamp},PT0S`)}&pageSize=${String(pageSize)}`;
}

describe("wp list --baseline", () => {
  test("last-week sends the oneWeekAgo keyword and marks each row in a BASELINE column", async () => {
    const room = await makeRoom();
    const timestamp = `oneWeekAgo@00:00${localOffset()}`;
    const seen = installApi({ [wpListPath(timestamp)]: baselinePage(timestamp) });

    const result = await cli(room, ["wp", "list", "--baseline", "last-week"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual([wpListPath(timestamp)]);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/BASELINE$/);
    const row = (id: number): string => lines.find((line) => line.startsWith(String(id))) ?? "";
    expect(row(3334)).not.toMatch(/\b(new|left|changed:)/);
    expect(row(3335)).toMatch(/changed: estimatedTime, status$/);
    expect(row(3684)).toMatch(/new$/);
    expect(row(3336)).toMatch(/left$/);
  });

  test("--json adds a baseline object and drops the response's _meta", async () => {
    const room = await makeRoom();
    const timestamp = "2026-11-01";
    installApi({ [wpListPath(timestamp)]: baselinePage(timestamp) });

    const result = await cli(room, ["wp", "list", "--baseline", "2026-11-01", "--json"]);

    expect(result.exitCode).toBe(0);
    const records = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(records.map((record) => record.id)).toEqual([3334, 3335, 3684, 3336]);
    expect(records[0]).not.toHaveProperty("_meta");
    expect(records.map((record) => record.baseline)).toEqual([
      { state: "unchanged", existed: true, matched: true, changed: {} },
      {
        state: "changed",
        existed: true,
        matched: true,
        changed: { estimatedTime: "PT2H", status: { id: 7, name: null } },
      },
      { state: "new", existed: false, matched: false, changed: {} },
      { state: "left", existed: true, matched: true, changed: {} },
    ]);
  });

  test("a date-time with a zone goes to the instance as given", async () => {
    const room = await makeRoom();
    const timestamp = "2026-11-01T08:00:00Z";
    const seen = installApi({ [wpListPath(timestamp)]: baselinePage(timestamp) });

    const result = await cli(room, ["wp", "list", "--baseline", timestamp, "--json"]);

    expect(result.exitCode).toBe(0);
    expect(seen).toEqual([wpListPath(timestamp)]);
  });

  test.each([
    ["an unknown word", "lastweek", /--baseline "lastweek" is not a known moment\./],
    ["a date-time without a zone", "2026-11-01T08:00", /is not a known moment/],
    ["an impossible date", "2026-02-30", /--baseline "2026-02-30" is not a real date\./],
    ["a future date", "2999-01-01", /--baseline "2999-01-01" is in the future/],
  ])("%s is refused before any request", async (_name, value, message) => {
    const room = await makeRoom();
    const seen = installApi({});

    const result = await cli(room, ["wp", "list", "--baseline", value]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
    expect(result.stderr).toMatch(message);
    expect(result.stderr).toContain("yesterday, last-working-day, last-week, last-month");
    expect(seen).toEqual([]);
  });
});

// fixture: live-capture 2026-12-10 (get_configuration), trimmed to the
// feature keys W6 reads.
function configuration(features: ReadonlyArray<string>): Record<string, unknown> {
  return {
    _type: "Configuration",
    availableFeatures: features,
    _links: { self: { href: "/api/v3/configuration" } },
  };
}

// fixture: spec-example (list_work_packages): "Values older than 1 day
// are accepted only with valid Enterprise Token available"; the refusal's
// status is an assumption (400 with an InvalidQuery error).
const OLD_BASELINE_REFUSED = {
  status: 400,
  body: {
    _type: "Error",
    errorIdentifier: "urn:openproject-org:api:v3:errors:InvalidQuery",
    message: "Timestamps contain forbidden values: P-30D",
  },
};

describe("a baseline the instance refuses", () => {
  test("is FEATURE_UNAVAILABLE when the instance does not offer baseline comparison", async () => {
    const room = await makeRoom();
    const seen = installApi({
      [wpListPath("2026-11-01")]: OLD_BASELINE_REFUSED,
      "/api/v3/configuration": configuration(["work_package_sharing"]),
    });

    const result = await cli(room, ["wp", "list", "--baseline", "2026-11-01"]);

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toMatch(/^\[FEATURE_UNAVAILABLE\] The instance does not offer Baseline comparison: \/api\/v3\/work_packages refused the request\./);
    expect(result.stderr).toContain("Baseline comparison is Enterprise only");
    expect(seen).toEqual([wpListPath("2026-11-01"), "/api/v3/configuration"]);
  });

  test("keeps the instance's own error when it offers baseline comparison", async () => {
    const room = await makeRoom();
    installApi({
      [wpListPath("2026-11-01")]: OLD_BASELINE_REFUSED,
      "/api/v3/configuration": configuration(["baseline_comparison"]),
    });

    const result = await cli(room, ["wp", "list", "--baseline", "2026-11-01"]);

    expect(result.exitCode).not.toBe(9);
    expect(result.stderr).toContain("Timestamps contain forbidden values");
  });
});

function savedQuery(results: string, columns: Array<{ href: string; title: string }> = []): Record<string, unknown> {
  return {
    _type: "Query",
    id: 7,
    name: "Roadmap",
    _links: {
      self: { href: "/api/v3/queries/7" },
      results: { href: results },
      columns,
      project: { href: "/api/v3/projects/12", title: "Test project" },
    },
  };
}

describe("query run --baseline", () => {
  const results = "/api/v3/projects/12/work_packages?filters=%5B%5D&offset=1";

  test("adds the baseline to the query's results and a BASELINE column", async () => {
    const room = await makeRoom();
    const timestamp = "2026-11-01";
    const resultsPath = `${results}&timestamps=${encodeURIComponent("2026-11-01,PT0S")}&pageSize=100`;
    const seen = installApi({
      "/api/v3/queries/7": savedQuery(`${results}&pageSize=20`, [
        { href: "/api/v3/queries/columns/id", title: "ID" },
        { href: "/api/v3/queries/columns/subject", title: "Subject" },
      ]),
      [resultsPath]: baselinePage(timestamp),
    });

    const result = await cli(room, ["query", "run", "7", "--baseline", "2026-11-01"]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual(["/api/v3/queries/7", resultsPath]);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]?.trim().split(/\s+/)).toEqual(["ID", "SUBJECT", "BASELINE"]);
    expect(lines.find((line) => line.startsWith("3335"))).toMatch(/changed: estimatedTime, status$/);
  });

  test("replaces a baseline the saved query carries, and --fields can pick baseline", async () => {
    const room = await makeRoom();
    const timestamp = "2026-11-01";
    const resultsPath = `${results}&timestamps=${encodeURIComponent("2026-11-01,PT0S")}&pageSize=100`;
    installApi({
      "/api/v3/queries/7": savedQuery(`${results}&pageSize=20&timestamps=${encodeURIComponent("P-1D,PT0S")}`),
      [resultsPath]: baselinePage(timestamp),
    });

    const result = await cli(room, [
      "query", "run", "7", "--baseline", "2026-11-01", "--json", "--fields", "id,baseline",
    ]);

    expect(result.exitCode).toBe(0);
    const records = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(records[2]).toEqual({
      id: 3684,
      baseline: { state: "new", existed: false, matched: false, changed: {} },
    });
  });

  test("a refused old baseline is FEATURE_UNAVAILABLE without baseline comparison", async () => {
    const room = await makeRoom();
    const resultsPath = `${results}&timestamps=${encodeURIComponent("2026-11-01,PT0S")}&pageSize=100`;
    installApi({
      "/api/v3/queries/7": savedQuery(`${results}&pageSize=20`),
      [resultsPath]: OLD_BASELINE_REFUSED,
      "/api/v3/configuration": configuration([]),
    });

    const result = await cli(room, ["query", "run", "7", "--baseline", "2026-11-01"]);

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toMatch(/^\[FEATURE_UNAVAILABLE\]/);
  });

  test("an unknown value is refused before any request", async () => {
    const room = await makeRoom();
    const seen = installApi({});

    const result = await cli(room, ["query", "run", "7", "--baseline", "someday"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^\[USAGE_ERROR\] --baseline "someday" is not a known moment\./);
    expect(seen).toEqual([]);
  });
});
