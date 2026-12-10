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
let requested: Array<string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-schedule-"));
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
  requested = [];
});

afterEach(async () => {
  await mockAgent.close();
  setGlobalDispatcher(new Agent());
  await rm(root, { recursive: true, force: true });
});

function reply(path: string, body: unknown, status = 200): void {
  mockAgent.get(INSTANCE_URL).intercept({ path, method: "GET" }).reply(() => {
    requested.push(path);
    return { statusCode: status, data: JSON.stringify(body), responseOptions: { headers: { "content-type": "application/hal+json" } } };
  });
}

function op(args: ReadonlyArray<string>): ReturnType<typeof run> {
  return run([...args], env, {});
}

function filtered(path: string, clauses: ReadonlyArray<Record<string, unknown>>): string {
  return `${path}?filters=${encodeURIComponent(JSON.stringify(clauses))}`;
}

const NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

// fixture: live-capture 2026-12-10 (list_days), elements trimmed to three
const DAYS = {
  _type: "Collection",
  total: 3,
  count: 3,
  _embedded: {
    elements: [
      {
        _type: "Day", date: "2026-12-04", name: "Friday", working: true,
        _links: {
          self: { href: "/api/v3/days/2026-12-04", title: "Friday" },
          weekday: { href: "/api/v3/days/week/5", title: "Friday" },
        },
      },
      {
        _type: "Day", date: "2026-12-05", name: "Saturday", working: false,
        _links: {
          self: { href: "/api/v3/days/2026-12-05", title: "Saturday" },
          weekday: { href: "/api/v3/days/week/6", title: "Saturday" },
          nonWorkingReasons: [{ title: "Saturday", href: "/api/v3/days/week/6" }],
        },
      },
      {
        _type: "Day", date: "2026-12-06", name: "Sunday", working: false,
        _links: {
          self: { href: "/api/v3/days/2026-12-06", title: "Sunday" },
          weekday: { href: "/api/v3/days/week/7", title: "Sunday" },
          nonWorkingReasons: [{ title: "Sunday", href: "/api/v3/days/week/7" }],
        },
      },
    ],
  },
  _links: { self: { href: "/api/v3/days?filters=%5B%5D" } },
};

// fixture: spec-example (list_days); the sandbox instance has no
// non-working day set, so a holiday reason comes from the spec
const DAYS_WITH_HOLIDAY = {
  _type: "Collection",
  total: 1,
  count: 1,
  _embedded: {
    elements: [{
      _type: "Day", date: "2022-05-01", name: "Sunday (Labor day)", working: false,
      _links: {
        self: { href: "/api/v3/days/2022-05-01" },
        nonWorkingReasons: [
          { href: "/api/v3/days/week/7", title: "Sunday" },
          { href: "/api/v3/days/non_working/2022-05-01", title: "Labor day" },
        ],
        weekday: { href: "/api/v3/days/week/7", title: "Sunday" },
      },
    }],
  },
  _links: { self: { href: "/api/v3/days" } },
};

// fixture: live-capture 2026-12-10 (get_day)
const DAY_2026_12_25 = {
  _type: "Day", date: "2026-12-25", name: "Friday", working: true,
  _links: {
    self: { href: "/api/v3/days/2026-12-25", title: "Friday" },
    weekday: { href: "/api/v3/days/week/5", title: "Friday" },
  },
};

const WEEK_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

function weekDay(day: number): Record<string, unknown> {
  const name = WEEK_NAMES[day - 1];
  return { _type: "WeekDay", day, name, working: day <= 5, _links: { self: { href: `/api/v3/days/week/${String(day)}`, title: name } } };
}

// fixture: live-capture 2026-12-10 (list_week_days)
const WEEK = {
  _type: "Collection",
  total: 7,
  count: 7,
  _embedded: { elements: [1, 2, 3, 4, 5, 6, 7].map(weekDay) },
  _links: { self: { href: "/api/v3/days/week" } },
};

// fixture: live-capture 2026-12-10 (get_week_day)
const FRIDAY = weekDay(5);

// fixture: spec-example (list_non_working_days); the instance has none set
const NON_WORKING = {
  _type: "Collection",
  total: 2,
  count: 2,
  _embedded: {
    elements: [
      {
        _type: "NonWorkingDay", date: "2026-12-24", name: "Christmas Evening",
        _links: { self: { href: "/api/v3/days/non_working/2026-12-24" }, weekday: { href: "/api/v3/days/week/4", title: "Thursday" } },
      },
      {
        _type: "NonWorkingDay", date: "2026-12-25", name: "Christmas",
        _links: { self: { href: "/api/v3/days/non_working/2026-12-25" }, weekday: { href: "/api/v3/days/week/5", title: "Friday" } },
      },
    ],
  },
  _links: { self: { href: "/api/v3/days/non_working" } },
};

// fixture: spec-example (get_non_working_day)
const CHRISTMAS = {
  _type: "NonWorkingDay", date: "2026-12-25", name: "Christmas",
  _links: { self: { href: "/api/v3/days/non_working/2026-12-25", title: "Christmas" } },
};

describe("schedule days", () => {
  test("lists the instance's default window as a DATE / NAME / WORKING table", async () => {
    reply("/api/v3/days", DAYS);
    const result = await op(["schedule", "days"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")[0]).toMatch(/^DATE\s+NAME\s+WORKING$/);
    expect(result.stdout).toMatch(/2026-12-05\s+Saturday\s+false/);
    expect(requested).toEqual(["/api/v3/days"]);
  });

  test("--from/--to and --non-working build the date and working filters", async () => {
    const path = filtered("/api/v3/days", [
      { date: { operator: "<>d", values: ["2022-04-29", "2022-05-03"] } },
      { working: { operator: "=", values: ["f"] } },
    ]);
    reply(path, DAYS_WITH_HOLIDAY);
    const result = await op(["schedule", "days", "--from", "2022-04-29", "--to", "2022-05-03", "--non-working", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{
      date: "2022-05-01",
      name: "Sunday (Labor day)",
      working: false,
      nonWorkingReasons: [{ id: 7, name: "Sunday" }, { id: null, name: "Labor day" }],
      weekday: { id: 7, name: "Sunday" },
    }]);
  });

  test("--working asks for working days only and --fields projects the columns", async () => {
    reply(filtered("/api/v3/days", [{ working: { operator: "=", values: ["t"] } }]), DAYS);
    const result = await op(["schedule", "days", "--working", "--json", "--fields", "date,working"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)[0]).toEqual({ date: "2026-12-04", working: true });
  });

  test.each([
    [["--from", "2026-12-01"], "--from needs --to too"],
    [["--to", "2026-12-01"], "--to needs --from too"],
    [["--from", "2026-12-31", "--to", "2026-12-01"], "--from 2026-12-31 is after --to 2026-12-01"],
    [["--from", "2026-02-30", "--to", "2026-03-01"], '--from "2026-02-30" is not a date'],
    [["--working", "--non-working"], "--working and --non-working cannot be combined"],
    [["--fields", "dat"], 'field "dat" is not a column'],
  ])("refuses %j before any request", async (flags, message) => {
    const result = await op(["schedule", "days", ...flags]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(requested).toEqual([]);
  });

  test("a missing /days root is FEATURE_UNAVAILABLE", async () => {
    reply("/api/v3/days", NOT_FOUND, 404);
    const result = await op(["schedule", "days"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("The instance does not offer Work schedule");
    expect(result.stderr).toContain("upgrade OpenProject");
  });
});

describe("schedule day", () => {
  test("shows one day as a FIELD / VALUE record", async () => {
    reply("/api/v3/days/2026-12-25", DAY_2026_12_25);
    const result = await op(["schedule", "day", "2026-12-25"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/working\s+true/);
    expect(result.stdout).toMatch(/weekday\s+Friday/);
  });

  test("emits the flat record under --json with --fields", async () => {
    reply("/api/v3/days/2026-12-25", DAY_2026_12_25);
    const result = await op(["schedule", "day", "2026-12-25", "--json", "--fields", "date,working"]);
    expect(JSON.parse(result.stdout)).toEqual({ date: "2026-12-25", working: true });
  });

  test("refuses a date that is not YYYY-MM-DD before any request", async () => {
    const result = await op(["schedule", "day", "25/12/2026"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('day "25/12/2026" is not a date');
    expect(requested).toEqual([]);
  });

  test("a 404 with the work schedule present stays NOT_FOUND", async () => {
    reply("/api/v3/days/2026-12-25", NOT_FOUND, 404);
    reply("/api/v3/days/week", WEEK);
    const result = await op(["schedule", "day", "2026-12-25"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("day 2026-12-25 was not found");
  });

  test("a 404 with the work schedule missing is FEATURE_UNAVAILABLE", async () => {
    reply("/api/v3/days/2026-12-25", NOT_FOUND, 404);
    reply("/api/v3/days/week", NOT_FOUND, 404);
    const result = await op(["schedule", "day", "2026-12-25"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("Work schedule");
  });
});

describe("schedule week and week-day", () => {
  test("week lists the seven days as DAY / NAME / WORKING", async () => {
    reply("/api/v3/days/week", WEEK);
    const result = await op(["schedule", "week"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")[0]).toMatch(/^DAY\s+NAME\s+WORKING$/);
    expect(result.stdout).toMatch(/6\s+Saturday\s+false/);
  });

  test.each([["friday"], ["Friday"], ["5"]])("week-day %s reads day 5", async (reference) => {
    reply("/api/v3/days/week/5", FRIDAY);
    const result = await op(["schedule", "week-day", reference, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ day: 5, name: "Friday", working: true });
  });

  test.each([["0"], ["8"], ["fri"]])("week-day %s is refused before any request", async (reference) => {
    const result = await op(["schedule", "week-day", reference]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`"${reference}" is not a week day`);
    expect(requested).toEqual([]);
  });
});

describe("schedule non-working", () => {
  test("lists the instance's default window as DATE / NAME", async () => {
    reply("/api/v3/days/non_working", NON_WORKING);
    const result = await op(["schedule", "non-working"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")[0]).toMatch(/^DATE\s+NAME$/);
    expect(result.stdout).toMatch(/2026-12-25\s+Christmas/);
  });

  test("--year reads the whole calendar year", async () => {
    reply(filtered("/api/v3/days/non_working", [
      { date: { operator: "<>d", values: ["2026-01-01", "2026-12-31"] } },
    ]), NON_WORKING);
    const result = await op(["schedule", "non-working", "--year", "2026", "--json", "--fields", "date,name"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { date: "2026-12-24", name: "Christmas Evening" },
      { date: "2026-12-25", name: "Christmas" },
    ]);
  });

  test("--from/--to read an explicit window", async () => {
    reply(filtered("/api/v3/days/non_working", [
      { date: { operator: "<>d", values: ["2026-12-20", "2026-12-31"] } },
    ]), NON_WORKING);
    const result = await op(["schedule", "non-working", "--from", "2026-12-20", "--to", "2026-12-31"]);
    expect(result.exitCode).toBe(0);
  });

  test.each([
    [["--year", "2026", "--from", "2026-01-01"], "--year and --from cannot be combined"],
    [["--year", "26"], '--year "26" is not a year'],
    [["--to", "2026-12-31"], "--to needs --from too"],
  ])("refuses %j before any request", async (flags, message) => {
    const result = await op(["schedule", "non-working", ...flags]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(requested).toEqual([]);
  });

  test("non-working-day shows one holiday", async () => {
    reply("/api/v3/days/non_working/2026-12-25", CHRISTMAS);
    const result = await op(["schedule", "non-working-day", "2026-12-25", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ date: "2026-12-25", name: "Christmas" });
  });

  // fixture: live-capture 2026-12-10 (get_non_working_day answers 404 for a working day)
  test("non-working-day on a working day is NOT_FOUND, worded as such", async () => {
    reply("/api/v3/days/non_working/2026-12-10", NOT_FOUND, 404);
    reply("/api/v3/days/week", WEEK);
    const result = await op(["schedule", "non-working-day", "2026-12-10"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("2026-12-10 is not a non-working day");
    expect(requested).toEqual(["/api/v3/days/non_working/2026-12-10", "/api/v3/days/week"]);
  });
});

test("the group only reads: no --yes or --confirm anywhere", async () => {
  const help = await run(["schedule", "--help"], {}, {});
  for (const verb of ["days", "day", "week", "week-day", "non-working", "non-working-day"]) {
    expect(help.stdout).toMatch(new RegExp(`^\\s+${verb}\\b`, "m"));
    const verbHelp = await run(["schedule", verb, "--help"], {}, {});
    expect(verbHelp.stdout).not.toMatch(/--yes|--confirm/);
  }
});
