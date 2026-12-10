import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";
import { renderTable } from "../src/output/table.js";

const INSTANCE_URL = "https://openproject.example";

let root: string;
let env: Record<string, string>;
let mockAgent: MockAgent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-relations-"));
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

// fixture: live-capture 2026-12-10 (get_relation; the embedded work
// packages are trimmed, the CLI reads _links). The instance stored
// `wp relate 3336 3337 --type precedes --lag 2` as 3337 follows 3336.
const RELATION = {
  _type: "Relation",
  id: 313,
  name: "follows",
  type: "follows",
  reverseType: "precedes",
  lag: 2,
  description: "cli-relation-test",
  _links: {
    self: { href: "/api/v3/relations/313" },
    updateImmediately: { href: "/api/v3/relations/313", method: "patch" },
    delete: { href: "/api/v3/relations/313", method: "delete", title: "Remove relation" },
    from: { href: "/api/v3/work_packages/3337", title: "CLI test – both" },
    to: { href: "/api/v3/work_packages/3336", title: "CLI test – mention" },
  },
};

// fixture: live-capture 2026-12-10 (create_relation, 201; embedded trimmed)
const CREATED = RELATION;

// fixture: live-capture 2026-12-10 (update_relation with description and lag cleared)
const CLEARED = { ...RELATION, lag: null, description: null };

// fixture: live-capture 2026-12-10 (update_relation to type relates: the
// instance drops `lag` from the response)
const RELATES: Record<string, unknown> = {
  ...RELATION,
  name: "related to",
  type: "relates",
  reverseType: "relates",
  description: null,
};
delete RELATES.lag;

// fixture: live-capture 2026-12-10 (get_relation / update_relation, 404)
const NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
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

const FULL_RECORD = {
  id: 313,
  type: "follows",
  reverseType: "precedes",
  from: { id: 3337, name: "CLI test – both" },
  to: { id: 3336, name: "CLI test – mention" },
  lag: 2,
  description: "cli-relation-test",
};

describe("wp relation-get", () => {
  test("renders one relation as a FIELD/VALUE table, ends before details", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/relations/313", body: RELATION }]);

    const result = await run(["wp", "relation-get", "313"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(renderTable(["FIELD", "VALUE"], [
      ["id", "313"],
      ["type", "follows"],
      ["reverseType", "precedes"],
      ["from", "CLI test – both"],
      ["to", "CLI test – mention"],
      ["lag", "2"],
      ["description", "cli-relation-test"],
    ]));
    expect(requests(seen)).toEqual(["GET /api/v3/relations/313"]);
  });

  test("--json emits the flat record; --fields projects it", async () => {
    installApi([{ method: "GET", path: "/api/v3/relations/313", body: RELATION }]);

    const full = await run(["wp", "relation-get", "313", "--json"], env, {});
    expect(full.exitCode).toBe(0);
    expect(JSON.parse(full.stdout)).toEqual(FULL_RECORD);

    installApi([{ method: "GET", path: "/api/v3/relations/313", body: RELATION }]);
    const picked = await run(["wp", "relation-get", "313", "--json", "--fields", "id,to"], env, {});
    expect(JSON.parse(picked.stdout)).toEqual({ id: 313, to: { id: 3336, name: "CLI test – mention" } });
  });

  test("a type without lag still has a lag field, as null", async () => {
    installApi([{ method: "GET", path: "/api/v3/relations/313", body: RELATES }]);

    const result = await run(["wp", "relation-get", "313", "--json", "--fields", "type,lag"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ type: "relates", lag: null });
  });

  test("a non-numeric id and an unknown --fields name are refused before any traffic", async () => {
    const seen = installApi([]);

    const badId = await run(["wp", "relation-get", "abc"], env, {});
    expect(badId.exitCode).toBe(1);
    expect(badId.stderr).toContain('relation "abc" is not an id');

    const badField = await run(["wp", "relation-get", "313", "--fields", "lagg"], env, {});
    expect(badField.exitCode).toBe(1);
    expect(badField.stderr).toContain('field "lagg" is not a column');
    expect(seen).toEqual([]);
  });

  test("a missing relation is NOT_FOUND naming the relation", async () => {
    installApi([{ method: "GET", path: "/api/v3/relations/99", status: 404, body: NOT_FOUND }]);

    const result = await run(["wp", "relation-get", "99"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND] relation 99 does not exist");
  });
});

describe("wp relation-update", () => {
  test("sends only the flags given and renders the updated record", async () => {
    const seen = installApi([{
      method: "PATCH",
      path: "/api/v3/relations/313",
      body: { ...RELATION, type: "precedes", reverseType: "follows", description: "new" },
    }]);

    const result = await run(
      ["wp", "relation-update", "313", "--type", "Precedes", "--description", "new", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(seen).toEqual([{
      request: "PATCH /api/v3/relations/313",
      body: { type: "precedes", description: "new" },
    }]);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 313, type: "precedes", description: "new" });
  });

  test('"" clears the description and the lag (null)', async () => {
    const seen = installApi([{ method: "PATCH", path: "/api/v3/relations/313", body: CLEARED }]);

    const result = await run(
      ["wp", "relation-update", "313", "--description", "", "--lag", "", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(seen[0]?.body).toEqual({ description: null, lag: null });
    expect(JSON.parse(result.stdout)).toMatchObject({ lag: null, description: null });
  });

  test("--lag with --type follows is sent as whole days", async () => {
    const seen = installApi([{ method: "PATCH", path: "/api/v3/relations/313", body: { ...RELATION, lag: 3 } }]);

    const result = await run(["wp", "relation-update", "313", "--type", "follows", "--lag", "3"], env, {});

    expect(result.exitCode).toBe(0);
    expect(seen[0]?.body).toEqual({ type: "follows", lag: 3 });
  });

  test("--lag alone reads the relation and refuses a type without lag before writing", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/relations/313", body: RELATES }]);

    const result = await run(["wp", "relation-update", "313", "--lag", "2"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('--lag applies only to precedes and follows relations, not to "relates"');
    expect(requests(seen)).toEqual(["GET /api/v3/relations/313"]);
  });

  test("--lag alone on a follows relation reads, then writes the lag", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/relations/313", body: RELATION },
      { method: "PATCH", path: "/api/v3/relations/313", body: { ...RELATION, lag: 5 } },
    ]);

    const result = await run(["wp", "relation-update", "313", "--lag", "5", "--json", "--fields", "lag"], env, {});

    expect(result.exitCode).toBe(0);
    expect(seen.map((entry) => entry.request)).toEqual([
      "GET /api/v3/relations/313",
      "PATCH /api/v3/relations/313",
    ]);
    expect(seen[1]?.body).toEqual({ lag: 5 });
    expect(JSON.parse(result.stdout)).toEqual({ lag: 5 });
  });

  test.each([
    [["313"], "needs something to change"],
    [["313", "--lag", "-1"], '--lag "-1" is not a whole number of days'],
    [["313", "--lag", "1.5"], '--lag "1.5" is not a whole number of days'],
    [["313", "--type", "relates", "--lag", "2"], "--lag applies only to precedes and follows"],
    [["313", "--type", "sibling"], 'relation type "sibling" is not valid'],
    [["313", "--description", "x", "--fields", "nope"], 'field "nope" is not a column'],
    [["abc", "--description", "x"], 'relation "abc" is not an id'],
  ])("%j is refused before any traffic", async (args, message) => {
    const seen = installApi([]);

    const result = await run(["wp", "relation-update", ...args], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(seen).toEqual([]);
  });

  test("a missing relation is NOT_FOUND naming the relation", async () => {
    installApi([{ method: "PATCH", path: "/api/v3/relations/99", status: 404, body: NOT_FOUND }]);

    const result = await run(["wp", "relation-update", "99", "--description", "x"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND] relation 99 does not exist");
  });

  test("a 5xx is NETWORK_ERROR with a hint naming wp relation-get, never retried", async () => {
    const seen = installApi([{ method: "PATCH", path: "/api/v3/relations/313", status: 500, body: {} }]);

    const result = await run(["wp", "relation-update", "313", "--description", "x"], env, {});

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("wp relation-get 313");
    expect(seen).toHaveLength(1);
  });
});

describe("wp relate --description --lag", () => {
  test("sends description and lag with the type", async () => {
    const seen = installApi([
      { method: "POST", path: "/api/v3/work_packages/3336/relations", status: 201, body: CREATED },
    ]);

    const result = await run(
      ["wp", "relate", "3336", "3337", "--type", "precedes", "--lag", "2", "--description", "cli-relation-test", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(seen[0]?.body).toEqual({
      type: "precedes",
      description: "cli-relation-test",
      lag: 2,
      _links: { to: { href: "/api/v3/work_packages/3337" } },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 313, type: "follows", lag: 2 });
  });

  test.each([
    [["--lag", "2"], "--lag applies only to precedes and follows"],
    [["--type", "blocks", "--lag", "2"], 'not to "blocks"'],
    [["--type", "follows", "--lag", "two"], '--lag "two" is not a whole number of days'],
  ])("%j is refused before any traffic", async (flags, message) => {
    const seen = installApi([]);

    const result = await run(["wp", "relate", "3336", "3337", ...flags], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(seen).toEqual([]);
  });
});
