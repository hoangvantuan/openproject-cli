import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// #112 `op-cli portfolio` and `op-cli program` (Enterprise only). Both
// groups come from one builder, so most tests run once per kind.

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const INSTANCE = "https://openproject.example";

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "portfolios-"));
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
  readonly method?: "GET" | "PATCH" | "DELETE";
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

function filters(list: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]>): string {
  return encodeURIComponent(JSON.stringify(
    list.map(([name, operator, values]) => ({ [name]: { operator, values } })),
  ));
}

// fixture: live-capture 2026-12-10 (get_portfolio), name, identifier and
// host scrubbed; the work package, category, version, type and storage
// links trimmed (the CLI reads none of them).
const PORTFOLIO = {
  favorited: false,
  _embedded: {
    status: { _type: "ProjectStatus", id: "on_track", name: "On track", _links: { self: { href: "/api/v3/project_statuses/on_track", title: "On track" } } },
  },
  _type: "Portfolio",
  id: 74,
  identifier: "demo-portfolio",
  name: "Demo portfolio",
  active: true,
  public: false,
  description: { format: "markdown", raw: "", html: "" },
  createdAt: "2026-11-11T02:14:28.482Z",
  updatedAt: "2026-11-25T08:42:50.128Z",
  statusExplanation: { format: "markdown", raw: "", html: "" },
  _links: {
    self: { href: "/api/v3/portfolios/74", title: "Demo portfolio" },
    storages: [],
    memberships: { href: `/api/v3/memberships?filters=${filters([["project", "=", ["74"]]])}` },
    update: { href: "/api/v3/projects/74/form", method: "post" },
    updateImmediately: { href: "/api/v3/projects/74", method: "patch" },
    delete: { href: "/api/v3/projects/74", method: "delete" },
    schema: { href: "/api/v3/workspaces/schema" },
    status: { href: "/api/v3/project_statuses/on_track", title: "On track" },
    ancestors: [],
    parent: { href: null },
  },
};

// fixture: spec-schema (get_program): no program exists on the instance,
// so the live portfolio is copied with `_type: Program`.
const PROGRAM = {
  ...PORTFOLIO,
  _type: "Program",
  id: 75,
  identifier: "demo-program",
  name: "Demo program",
  _links: {
    ...PORTFOLIO._links,
    self: { href: "/api/v3/programs/75", title: "Demo program" },
    updateImmediately: { href: "/api/v3/projects/75", method: "patch" },
    delete: { href: "/api/v3/projects/75", method: "delete" },
  },
};

const KINDS = [
  { kind: "portfolio", record: PORTFOLIO, collection: "/api/v3/portfolios", Kind: "Portfolio" },
  { kind: "program", record: PROGRAM, collection: "/api/v3/programs", Kind: "Program" },
] as const;

/**
 * One page of the kind's collection. The live collection's own links name
 * /api/v3/projects (list_portfolios capture 2026-12-10), which also lists
 * projects, so --all must keep paging the kind's own path.
 */
function page(elements: ReadonlyArray<unknown>, total = elements.length, next = false): Record<string, unknown> {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    pageSize: elements.length,
    offset: 1,
    _embedded: { elements },
    _links: {
      self: { href: "/api/v3/projects?filters=%5B%5D&offset=1&pageSize=1" },
      ...(next ? { nextByOffset: { href: "/api/v3/projects?filters=%5B%5D&offset=2&pageSize=1" } } : {}),
    },
  };
}

describe.each(KINDS)("$kind list", ({ kind, record, collection }) => {
  test("lists one page with the project list columns", async () => {
    const recorded = installApi([{ path: `${collection}?pageSize=100`, body: page([record]) }]);
    const result = await op([kind, "list"]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toMatch(/^ID\s+IDENTIFIER\s+NAME\s+PUBLIC\s+FAVORITED/);
    expect(result.stdout).toContain(record.identifier);
    expect(recorded.map((call) => call.path)).toEqual([`${collection}?pageSize=100`]);
  });

  test("sends the documented filters", async () => {
    const path = `${collection}?filters=${filters([
      ["active", "=", ["t"]],
      ["favorited", "=", ["t"]],
      ["name_and_identifier", "~", ["demo"]],
    ])}&pageSize=5`;
    const recorded = installApi([{ path, body: page([record]) }]);
    const result = await op([kind, "list", "--active", "--favorite", "--search", "demo", "--limit", "5", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([expect.objectContaining({ id: record.id, identifier: record.identifier })]);
    expect(recorded.map((call) => call.path)).toEqual([path]);
  });

  test("--active with --archived is refused before any request", async () => {
    const recorded = installApi([]);
    const result = await op([kind, "list", "--active", "--archived"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--active and --archived cannot be combined");
    expect(recorded).toEqual([]);
  });

  test("--all keeps paging the kind's own collection", async () => {
    const recorded = installApi([
      { path: "/api/v3/", body: { maximumAPIV3PageSize: 1 } },
      { path: `${collection}?pageSize=1`, body: page([record], 2, true) },
      { path: `${collection}?offset=2&pageSize=1`, body: page([{ ...record, id: 99, identifier: "second" }], 2) },
    ]);
    const result = await op([kind, "list", "--all", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim().split("\n").map((line) => (JSON.parse(line) as { id: number }).id)).toEqual([record.id, 99]);
    expect(recorded.every((call) => call.path.startsWith(collection) || call.path === "/api/v3/")).toBe(true);
  });

  test("a 404 on the collection is FEATURE_UNAVAILABLE (Enterprise only)", async () => {
    installApi([{ path: `${collection}?pageSize=100`, status: 404, body: { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound", message: "not found" } }]);
    const result = await op([kind, "list"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE]");
    expect(result.stderr).toContain("Enterprise");
  });
});

// fixture: live-capture 2026-12-10 (get_workspace), a project read under
// /api/v3/workspaces, trimmed to the keys resolution reads.
const PROJECT = {
  _type: "Project",
  id: 21,
  identifier: "demo-project-1",
  name: "Demo project 1",
  _links: { self: { href: "/api/v3/projects/21", title: "Demo project 1" } },
};

describe.each(KINDS)("$kind get", ({ kind, record, collection }) => {
  test("an id shows the flat record", async () => {
    const recorded = installApi([{ path: `${collection}/${String(record.id)}`, body: record }]);
    const result = await op([kind, "get", String(record.id), "--json"]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: record.id,
      identifier: record.identifier,
      status: { id: "on_track", name: "On track" },
      parent: { id: null, name: null },
    });
    expect(new Set(recorded.map((call) => call.path))).toEqual(new Set([`${collection}/${String(record.id)}`]));
  });

  test("human mode adds how many sit directly below it and the command that lists them", async () => {
    const id = String(record.id);
    const children = `/api/v3/projects?filters=${filters([["parent_id", "=", [id]]])}&pageSize=1`;
    const recorded = installApi([
      { path: `${collection}/${id}`, body: record },
      { path: children, body: totalPage(3) },
    ]);
    const result = await op([kind, "get", id]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toMatch(/^FIELD\s+VALUE\n/);
    expect(result.stdout).toContain(
      `\n3 projects and programs directly below it; op-cli project list --parent ${id} lists them.\n`,
    );
    expect(recorded.filter((call) => call.path === children)).toHaveLength(1);
  });

  test("human mode leaves the line out when the total cannot be read", async () => {
    const id = String(record.id);
    installApi([
      { path: `${collection}/${id}`, body: record },
      {
        path: `/api/v3/projects?filters=${filters([["parent_id", "=", [id]]])}&pageSize=1`,
        status: 403,
        body: { _type: "Error", message: "not allowed" },
      },
    ]);
    const result = await op([kind, "get", id]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("directly below it");
  });

  test("an identifier resolves over the kind's collection", async () => {
    installApi([
      { path: `${collection}?pageSize=100`, body: page([record]) },
      { path: `${collection}/${String(record.id)}`, body: record },
    ]);
    const result = await op([kind, "get", record.identifier, "--fields", "id,name"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^FIELD\s+VALUE\nid\s+\d+\nname\s+Demo/);
  });

  test("a project id is refused with the command that reads it", async () => {
    installApi([
      { path: `${collection}/21`, status: 404, body: { _type: "Error", message: "not found" } },
      { path: "/api/v3/workspaces/21", body: PROJECT },
    ]);
    const result = await op([kind, "get", "21"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`21 is a project, not a ${kind}.`);
    expect(result.stderr).toContain("op-cli project get 21");
  });
});

describe.each(KINDS)("$kind update", ({ kind, record, collection }) => {
  const one = `${collection}/${String(record.id)}`;

  test("PATCHes the kind's own path with the project update values", async () => {
    const recorded = installApi([
      { path: one, body: record },
      { method: "PATCH", path: one, body: { ...record, name: "Renamed", public: true } },
    ]);
    const result = await op([
      kind, "update", String(record.id),
      "--name", "Renamed",
      "--description", "New text",
      "--public", "true",
      "--status", "at_risk",
      "--status-explanation", "",
      "--json", "--fields", "id,name,public",
    ]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({ id: record.id, name: "Renamed", public: true });
    const patch = recorded.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({
      name: "Renamed",
      description: { raw: "New text" },
      public: true,
      statusExplanation: { raw: "" },
      _links: { status: { href: "/api/v3/project_statuses/at_risk" } },
    });
  });

  test("--status none clears the status", async () => {
    const recorded = installApi([
      { path: one, body: record },
      { method: "PATCH", path: one, body: record },
    ]);
    const result = await op([kind, "update", String(record.id), "--status", "none"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^FIELD\s+VALUE/);
    const patch = recorded.find((call) => call.method === "PATCH");
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({ _links: { status: { href: null } } });
  });

  test.each([
    [[], "needs at least one value to change"],
    [["--status", "green"], '--status "green" is not a project status'],
    [["--public", "yes"], "--public accepts true or false"],
    [["--name", "X", "--fields", "nosuch"], 'field "nosuch" is not a column'],
  ])("%j is refused before any request", async (flags, message) => {
    const recorded = installApi([]);
    const result = await op([kind, "update", String(record.id), ...flags]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(recorded).toEqual([]);
  });

  test("archiving, moving and re-identifying are not update flags", async () => {
    installApi([]);
    for (const flag of [["--active", "false"], ["--parent", "1"], ["--identifier", "x"]]) {
      const result = await op([kind, "update", String(record.id), ...flag]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("unknown option");
    }
  });

  test("a refusal quotes the instance's explanation", async () => {
    installApi([
      { path: one, body: record },
      {
        method: "PATCH",
        path: one,
        status: 422,
        body: { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation", message: "Name can't be blank." },
      },
    ]);
    const result = await op([kind, "update", String(record.id), "--name", " "]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Name can't be blank.");
  });

  test("a 5xx says the outcome is unknown and how to check", async () => {
    installApi([
      { path: one, body: record },
      { method: "PATCH", path: one, status: 500, body: { _type: "Error", message: "boom" } },
    ]);
    const result = await op([kind, "update", String(record.id), "--name", "Renamed"]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("whether it was applied is unknown");
    expect(result.stderr).toContain(`op-cli ${kind} get ${String(record.id)}`);
  });
});

/** A collection page that only carries the total collectionTotal reads. */
function totalPage(total: number): Record<string, unknown> {
  return { _type: "Collection", total, count: Math.min(total, 1), pageSize: 1, offset: 1, _embedded: { elements: [] } };
}

/**
 * The blast-radius reads of a delete (totals live 2026-12-10 for the
 * portfolio: 20 workspaces below it, none of them programs, 8
 * memberships, 111 work packages).
 */
function previewRoutes(
  id: number,
  totals: { programs: number; below: number; members: number; workPackages: number },
): Array<{ path: string; body: unknown }> {
  const ancestor = filters([["ancestor", "=", [String(id)]]]);
  return [
    { path: `/api/v3/programs?filters=${ancestor}&pageSize=1`, body: totalPage(totals.programs) },
    { path: `/api/v3/projects?filters=${ancestor}&pageSize=1`, body: totalPage(totals.below) },
    {
      path: `/api/v3/memberships?filters=${filters([["project", "=", [String(id)]]])}&pageSize=1`,
      body: totalPage(totals.members),
    },
    { path: `/api/v3/projects/${String(id)}/work_packages?pageSize=1`, body: totalPage(totals.workPackages) },
  ];
}

describe.each(KINDS)("$kind delete", ({ kind, record, collection, Kind }) => {
  const one = `${collection}/${String(record.id)}`;
  const label = `${record.name} (${String(record.id)})`;

  test("without --confirm it previews the blast radius and writes nothing", async () => {
    const recorded = installApi([
      { path: one, body: record },
      ...previewRoutes(record.id, { programs: 2, below: 20, members: 8, workPackages: 111 }),
    ]);
    const result = await op([kind, "delete", String(record.id)]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("[CONFIRMATION_REQUIRED]");
    expect(result.stderr).toContain(
      `${Kind} ${label} has 2 programs, 18 projects and 111 work packages below it; `
        + "they are deleted with it. Its 8 members lose their roles in it.",
    );
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("a --confirm that names another target writes nothing", async () => {
    const recorded = installApi([
      { path: one, body: record },
      ...previewRoutes(record.id, { programs: 0, below: 0, members: 0, workPackages: 0 }),
    ]);
    const result = await op([kind, "delete", String(record.id), "--confirm", "something-else"]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain(`does not match ${kind} ${label}`);
    expect(recorded.every((call) => call.method === "GET")).toBe(true);
  });

  test("--confirm with the identifier deletes; OpenProject finishes in the background", async () => {
    const recorded = installApi([
      { path: one, body: record },
      ...previewRoutes(record.id, { programs: 0, below: 0, members: 0, workPackages: 0 }),
      { method: "DELETE", path: one, status: 204 },
    ]);
    const result = await op([kind, "delete", String(record.id), "--confirm", record.identifier]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toBe(
      `Deletion of ${kind} ${label} was accepted; OpenProject archives it at once `
        + "and finishes the deletion in the background.\n",
    );
    expect(recorded.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([one]);
  });

  test("a refusal quotes the instance's explanation", async () => {
    installApi([
      { path: one, body: record },
      ...previewRoutes(record.id, { programs: 0, below: 0, members: 0, workPackages: 0 }),
      {
        method: "DELETE",
        path: one,
        status: 422,
        body: { _type: "Error", message: "A version of it is still used by work packages in other projects." },
      },
    ]);
    const result = await op([kind, "delete", String(record.id), "--confirm", String(record.id)]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("still used by work packages in other projects");
  });
});
