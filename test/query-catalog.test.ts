import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// #104: the query catalog. Filters (with their operators), columns,
// operators, sort orders, and the projects a query may belong to.

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeProfile(project?: number): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "query-catalog-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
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
  return { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: join(root, "cache") };
}

/** Exactly these GETs answer (status 200 unless given); any other request fails the run. */
function installGets(gets: Record<string, unknown | { status: number; body: unknown }>): Array<string> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  cleanups.push(async () => {
    await agent.close();
    setGlobalDispatcher(new Agent());
  });
  const seen: Array<string> = [];
  for (const [path, answer] of Object.entries(gets)) {
    const status = typeof answer === "object" && answer !== null && "status" in answer
      ? (answer as { status: number }).status
      : 200;
    const body = status === 200 ? answer : (answer as { body: unknown }).body;
    agent.get(INSTANCE).intercept({ path, method: "GET" }).reply(() => {
      seen.push(path);
      return { statusCode: status, data: JSON.stringify(body) };
    }).persist();
  }
  return seen;
}

function runQuery(env: Record<string, string>, args: ReadonlyArray<string>) {
  return run(["query", ...args], env, {});
}

const NOT_FOUND = {
  status: 404,
  body: {
    _type: "Error",
    errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
    message: "The requested resource could not be found.",
  },
};

function valuesOf(type: string): Record<string, unknown> {
  return {
    values: {
      type,
      name: "Values",
      required: true,
      hasDefault: false,
      writable: true,
      location: "_links",
      _links: {},
    },
  };
}

function filterSchema(id: string, dependencies: Record<string, unknown>): Record<string, unknown> {
  return {
    _type: "QueryFilterInstanceSchema",
    _dependencies: [{ _type: "SchemaDependency", on: "operator", dependencies }],
    name: { type: "String", name: "Name", required: true, hasDefault: true, writable: false, options: {} },
    filter: { type: "QueryFilter", name: "Filter", required: true, hasDefault: false, writable: true, location: "_links", _links: {} },
    operator: { type: "QueryOperator", name: "Operator", required: true, hasDefault: false, writable: true, location: "_links", _links: {} },
    _links: { self: { href: `/api/v3/queries/filter_instance_schemas/${id}` } },
  };
}

// fixture: live-capture 2026-12-10 (get_query_filter_instance_schema status).
// Core 18.0.2 sends no `_links.filter` (the spec example has one), so the
// schema carries no display name.
const STATUS_SCHEMA = filterSchema("status", {
  "/api/v3/queries/operators/o": {},
  "/api/v3/queries/operators/to_do": {},
  "/api/v3/queries/operators/in_progress": {},
  "/api/v3/queries/operators/c": {},
  "/api/v3/queries/operators/%3D": valuesOf("[]Status"),
  "/api/v3/queries/operators/%21": valuesOf("[]Status"),
  "/api/v3/queries/operators/%2A": {},
});

// fixture: live-capture 2026-12-10 (list_query_filter_instance_schemas), element assignee
const ASSIGNEE_SCHEMA = filterSchema("assignee", {
  "/api/v3/queries/operators/%3D": valuesOf("[]User"),
  "/api/v3/queries/operators/%21": valuesOf("[]User"),
  "/api/v3/queries/operators/%2A": {},
  "/api/v3/queries/operators/%21%2A": {},
});

// fixture: live-capture 2026-12-10 (list_query_filter_instance_schemas_for_workspace),
// element customField1, trimmed to three of its operators
const CUSTOM_SCHEMA = filterSchema("customField1", {
  "/api/v3/queries/operators/%3Ct%2B": valuesOf("[1]Integer"),
  "/api/v3/queries/operators/t": {},
  "/api/v3/queries/operators/%3Dd": valuesOf("[1]Date"),
});

function schemaCollection(elements: ReadonlyArray<unknown>, self: string): Record<string, unknown> {
  return {
    _type: "Collection",
    total: elements.length,
    count: elements.length,
    _embedded: { elements },
    _links: { self: { href: self } },
  };
}

const GLOBAL_SCHEMAS = "/api/v3/queries/filter_instance_schemas";
const PROJECT_SCHEMAS = "/api/v3/workspaces/12/queries/filter_instance_schemas";

// fixture: live-capture 2026-12-10 (get_query_filter status)
const STATUS_FILTER = {
  _type: "QueryFilter",
  id: "status",
  _links: { self: { href: "/api/v3/queries/filters/status", title: "Status" } },
};

describe("query filters", () => {
  test("without a project it lists the global filters with their operators", async () => {
    const env = await makeProfile();
    const seen = installGets({
      [GLOBAL_SCHEMAS]: schemaCollection([STATUS_SCHEMA, ASSIGNEE_SCHEMA], GLOBAL_SCHEMAS),
    });
    const result = await runQuery(env, ["filters"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+OPERATORS$/);
    expect(lines[1]).toContain("status");
    expect(lines[1]).toContain('["o","to_do","in_progress","c","=","!","*"]');
    expect(lines[2]).toContain('["=","!","*","!*"]');
    expect(seen).toEqual([GLOBAL_SCHEMAS]);
  });

  test("--json emits one flat record per filter with the value type per operator", async () => {
    const env = await makeProfile();
    installGets({ [GLOBAL_SCHEMAS]: schemaCollection([ASSIGNEE_SCHEMA], GLOBAL_SCHEMAS) });
    const result = await runQuery(env, ["filters", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      {
        id: "assignee",
        operators: ["=", "!", "*", "!*"],
        valueTypes: { "=": "[]User", "!": "[]User" },
      },
    ]);
  });

  test("a project in context reads that project's filters", async () => {
    const env = await makeProfile(12);
    const seen = installGets({
      [PROJECT_SCHEMAS]: schemaCollection([CUSTOM_SCHEMA], PROJECT_SCHEMAS),
    });
    const result = await runQuery(env, ["filters", "--json", "--fields", "id,operators"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: "customField1", operators: ["<t+", "t", "=d"] },
    ]);
    expect(seen).toEqual([PROJECT_SCHEMAS]);
  });

  test("--global ignores the default project", async () => {
    const env = await makeProfile(12);
    const seen = installGets({ [GLOBAL_SCHEMAS]: schemaCollection([], GLOBAL_SCHEMAS) });
    const result = await runQuery(env, ["filters", "--global", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(seen).toEqual([GLOBAL_SCHEMAS]);
  });

  test("falls back to the projects route when the workspaces route is missing", async () => {
    const env = await makeProfile();
    const fallback = "/api/v3/projects/12/queries/filter_instance_schemas";
    const seen = installGets({
      [PROJECT_SCHEMAS]: NOT_FOUND,
      [fallback]: schemaCollection([STATUS_SCHEMA], fallback),
    });
    const result = await runQuery(env, ["filters", "--project", "12", "--json", "--fields", "id"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: "status" }]);
    expect(seen).toEqual([PROJECT_SCHEMAS, fallback]);
  });

  test("--project with --global is refused before any request", async () => {
    const env = await makeProfile();
    const seen = installGets({});
    const result = await runQuery(env, ["filters", "--project", "12", "--global"]);
    expect(result.exitCode).toBe(1);
    expect(seen).toEqual([]);
  });

  test("an unknown --fields column is refused before any request", async () => {
    const env = await makeProfile();
    const seen = installGets({});
    const result = await runQuery(env, ["filters", "--fields", "nosuch"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nosuch" is not a column');
    expect(seen).toEqual([]);
  });
});

describe("query filter-get", () => {
  test("reads one filter's schema and its display name", async () => {
    const env = await makeProfile();
    const seen = installGets({
      [`${GLOBAL_SCHEMAS}/status`]: STATUS_SCHEMA,
      "/api/v3/queries/filters/status": STATUS_FILTER,
    });
    const result = await runQuery(env, ["filter-get", "status", "--json"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: "status",
      name: "Status",
      operators: ["o", "to_do", "in_progress", "c", "=", "!", "*"],
      valueTypes: { "=": "[]Status", "!": "[]Status" },
    });
    expect(seen).toEqual([`${GLOBAL_SCHEMAS}/status`, "/api/v3/queries/filters/status"]);
  });

  test("an unknown filter is NOT_FOUND worded with the noun", async () => {
    const env = await makeProfile();
    installGets({ [`${GLOBAL_SCHEMAS}/nope`]: NOT_FOUND });
    const result = await runQuery(env, ["filter-get", "nope"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain('query filter "nope" not found');
    expect(result.stderr).toContain("op-cli query filters");
  });

  test("with a project it picks the filter from that project's list", async () => {
    const env = await makeProfile();
    const seen = installGets({
      [PROJECT_SCHEMAS]: schemaCollection([STATUS_SCHEMA, CUSTOM_SCHEMA], PROJECT_SCHEMAS),
      "/api/v3/queries/filters/customField1": {
        _type: "QueryFilter",
        id: "customField1",
        _links: { self: { href: "/api/v3/queries/filters/customField1", title: "Story points" } },
      },
    });
    const result = await runQuery(env, ["filter-get", "customField1", "--project", "12", "--fields", "name"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/name\s+Story points/);
    expect(seen).toEqual([PROJECT_SCHEMAS, "/api/v3/queries/filters/customField1"]);
  });

  test("a filter the project does not offer is NOT_FOUND with the closest ids", async () => {
    const env = await makeProfile(12);
    installGets({
      [PROJECT_SCHEMAS]: schemaCollection([STATUS_SCHEMA, ASSIGNEE_SCHEMA], PROJECT_SCHEMAS),
    });
    const result = await runQuery(env, ["filter-get", "statu"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain('query filter "statu" not found');
    expect(result.stderr).toContain("status, assignee");
  });

  // A project offers ~60 filters: the message names the 10 closest only.
  test("a miss among many filters lists the 10 closest and counts the rest", async () => {
    const env = await makeProfile(12);
    const many = Array.from({ length: 14 }, (_, index) => filterSchema(`customField${String(index + 1)}`, {}));
    installGets({
      [PROJECT_SCHEMAS]: schemaCollection([STATUS_SCHEMA, ...many], PROJECT_SCHEMAS),
    });
    const result = await runQuery(env, ["filter-get", "statu"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("closest first: status, customField1, ");
    expect(result.stderr).toContain(" and 5 more.");
    expect(result.stderr).toContain("customField9 and 5 more.");
    expect(result.stderr).not.toContain("customField10");
  });
});

describe("query column-get / operator-get / sort-by-get", () => {
  test("column-get shows one column", async () => {
    const env = await makeProfile();
    // fixture: live-capture 2026-12-10 (get_query_column subject)
    installGets({
      "/api/v3/queries/columns/subject": {
        _type: "QueryColumn::Property",
        id: "subject",
        name: "Subject",
        _links: { self: { href: "/api/v3/queries/columns/subject", title: "Subject" } },
      },
    });
    const result = await runQuery(env, ["column-get", "subject", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: "subject", name: "Subject" });
  });

  test("an unknown column is NOT_FOUND worded with the noun", async () => {
    const env = await makeProfile();
    installGets({ "/api/v3/queries/columns/nope": NOT_FOUND });
    const result = await runQuery(env, ["column-get", "nope"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain('query column "nope" not found');
  });

  test("operator-get escapes ! and * like the instance's own links", async () => {
    const env = await makeProfile();
    // fixture: live-capture 2026-12-10 (get_query_operator !*)
    const seen = installGets({
      "/api/v3/queries/operators/%21%2A": {
        _type: "QueryOperator",
        id: "!*",
        name: "is empty",
        _links: { self: { href: "/api/v3/queries/operators/%21%2A", title: "is empty" } },
      },
    });
    const result = await runQuery(env, ["operator-get", "!*", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: "!*", name: "is empty" });
    expect(seen).toEqual(["/api/v3/queries/operators/%21%2A"]);
  });

  test("an unknown operator is NOT_FOUND worded with the noun", async () => {
    const env = await makeProfile();
    installGets({ "/api/v3/queries/operators/nope": NOT_FOUND });
    const result = await runQuery(env, ["operator-get", "nope"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain('query operator "nope" not found');
  });

  // fixture: live-capture 2026-12-10 (get_query_sort_by status-desc)
  const STATUS_DESC = {
    _type: "QuerySortBy",
    id: "status-desc",
    name: "Status (Descending)",
    displayable: true,
    _links: {
      self: { href: "/api/v3/queries/sort_bys/status-desc", title: "Status (Descending)" },
      column: { href: "/api/v3/queries/columns/status", title: "Status" },
      direction: { href: "urn:openproject-org:api:v3:queries:directions:desc", title: "Descending" },
    },
  };

  test.each([["status:desc"], ["status-desc"], ["status:DESC"]])(
    "sort-by-get %s reads status-desc with its column and direction",
    async (spelling) => {
      const env = await makeProfile();
      const seen = installGets({ "/api/v3/queries/sort_bys/status-desc": STATUS_DESC });
      const result = await runQuery(env, ["sort-by-get", spelling, "--json"]);
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        id: "status-desc",
        name: "Status (Descending)",
        displayable: true,
        column: { id: "status", name: "Status" },
        direction: { id: "desc", name: "Descending" },
      });
      expect(seen).toEqual(["/api/v3/queries/sort_bys/status-desc"]);
    },
  );

  test("a bare column sorts ascending, like query create --sort", async () => {
    const env = await makeProfile();
    const seen = installGets({
      "/api/v3/queries/sort_bys/customField1-asc": { ...STATUS_DESC, id: "customField1-asc" },
    });
    const result = await runQuery(env, ["sort-by-get", "customField1", "--fields", "id"]);
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual(["/api/v3/queries/sort_bys/customField1-asc"]);
  });

  test("a bad direction is refused before any request", async () => {
    const env = await makeProfile();
    const seen = installGets({});
    const result = await runQuery(env, ["sort-by-get", "status:up"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('"status:up" is not a sort direction');
    expect(seen).toEqual([]);
  });

  test("an unknown sort column is NOT_FOUND worded with the noun", async () => {
    const env = await makeProfile();
    installGets({ "/api/v3/queries/sort_bys/nope-asc": NOT_FOUND });
    const result = await runQuery(env, ["sort-by-get", "nope"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain('query sort order "nope:asc" not found');
  });

  test.each([["column-get", ".."], ["operator-get", ""], ["filter-get", "."]])(
    "%s refuses %j before any request",
    async (verb, id) => {
      const env = await makeProfile();
      const seen = installGets({});
      const result = await runQuery(env, [verb, id]);
      expect(result.exitCode).toBe(1);
      expect(seen).toEqual([]);
    },
  );
});

// fixture: live-capture 2026-12-10 (list_available_projects_for_query), trimmed to
// one project and one portfolio, names and identifiers neutralised
function availableProject(id: number, type: string, identifier: string, name: string): Record<string, unknown> {
  return {
    favorited: false,
    _type: type,
    id,
    identifier,
    name,
    active: true,
    public: false,
    description: { format: "markdown", raw: "", html: "" },
    createdAt: "2026-01-05T08:00:00.000Z",
    updatedAt: "2026-11-02T08:00:00.000Z",
    statusExplanation: { format: "markdown", raw: "", html: "" },
    _links: {
      self: { href: `/api/v3/projects/${String(id)}`, title: name },
      parent: { href: null },
    },
  };
}

const AVAILABLE = "/api/v3/queries/available_projects";

describe("query available-projects", () => {
  test("lists the projects and portfolios a query may belong to, with their type", async () => {
    const env = await makeProfile(12);
    const seen = installGets({
      [AVAILABLE]: {
        _type: "Collection",
        total: 2,
        count: 2,
        pageSize: 30,
        offset: 1,
        _embedded: {
          elements: [
            availableProject(12, "Project", "demo-project", "Demo project"),
            availableProject(74, "Portfolio", "demo-portfolio", "Demo portfolio"),
          ],
        },
        _links: { self: { href: `${AVAILABLE}?offset=1&pageSize=30` } },
      },
    });
    const result = await runQuery(env, ["available-projects"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+IDENTIFIER\s+NAME\s+TYPE\s+PUBLIC\s+FAVORITED$/);
    expect(lines[2]).toMatch(/^74\s+demo-portfolio\s+Demo portfolio\s+portfolio\s/);
    expect(seen).toEqual([AVAILABLE]);
  });

  test("--json keeps the flat project record plus its type", async () => {
    const env = await makeProfile();
    installGets({
      [AVAILABLE]: {
        _type: "Collection",
        total: 1,
        count: 1,
        _embedded: { elements: [availableProject(12, "Project", "demo-project", "Demo project")] },
        _links: { self: { href: AVAILABLE } },
      },
    });
    const result = await runQuery(env, ["available-projects", "--json", "--fields", "id,identifier,type"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 12, identifier: "demo-project", type: "project" }]);
  });
});
