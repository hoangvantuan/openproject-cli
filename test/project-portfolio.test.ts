import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, expect, test } from "vitest";

import { run } from "../src/run.js";

// Portfolios and programs are not projects (ADR-0005 amendment), yet
// /api/v3/projects returns them too (live 2026-12-10: 21 Project + 1
// Portfolio). Resolution refuses them and `project list` leaves them out.

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "project-portfolio-"));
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

/** Exactly these GETs; any other request fails the run (net connect disabled). */
function installGets(gets: Record<string, unknown>): Array<string> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  cleanups.push(async () => {
    await agent.close();
    setGlobalDispatcher(new Agent());
  });
  const seen: Array<string> = [];
  for (const [path, body] of Object.entries(gets)) {
    agent.get(INSTANCE).intercept({ path, method: "GET" }).reply(() => {
      seen.push(path);
      return { statusCode: 200, data: JSON.stringify(body) };
    }).persist();
  }
  return seen;
}

// fixture: live-capture 2026-12-10 (list_projects), the Portfolio element;
// name, identifier and host scrubbed, member filters shortened.
const PORTFOLIO = {
  favorited: false,
  _type: "Portfolio",
  id: 74,
  identifier: "example-portfolio",
  name: "Example Portfolio",
  active: true,
  public: false,
  description: { format: "markdown", raw: "", html: "" },
  createdAt: "2026-11-11T02:14:28.482Z",
  updatedAt: "2026-11-25T08:42:50.128Z",
  statusExplanation: { format: "markdown", raw: "", html: "" },
  _links: {
    self: { href: "/api/v3/portfolios/74", title: "Example Portfolio" },
    workPackages: { href: "/api/v3/workspaces/74/work_packages" },
    storages: [],
    categories: { href: "/api/v3/workspaces/74/categories" },
    versions: { href: "/api/v3/workspaces/74/versions" },
    memberships: { href: "/api/v3/memberships?filters=%5B%5D" },
    types: { href: "/api/v3/workspaces/74/types" },
    updateImmediately: { href: "/api/v3/projects/74", method: "patch" },
    schema: { href: "/api/v3/workspaces/schema" },
    status: { href: "/api/v3/project_statuses/on_track", title: "On track" },
    ancestors: [],
    parent: { href: null },
  },
};

// fixture: live-capture 2026-12-10 (list_projects), a Project element
// trimmed to the keys resolution and the list read.
const PROJECT = {
  favorited: false,
  _type: "Project",
  id: 21,
  identifier: "demo-project",
  name: "Demo Project",
  active: true,
  public: false,
  _links: { self: { href: "/api/v3/projects/21", title: "Demo Project" } },
};

/** A program, shaped like the portfolio (no program exists on the instance). */
const PROGRAM = { ...PORTFOLIO, _type: "Program", id: 75, identifier: "example-program", name: "Example Program" };

function page(elements: ReadonlyArray<unknown>, total = elements.length): Record<string, unknown> {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    pageSize: 100,
    offset: 1,
    _embedded: { elements },
    _links: { self: { href: "/api/v3/projects" } },
  };
}

const WALK = "/api/v3/projects?pageSize=100";

test("a portfolio id is refused as not a project", async () => {
  installGets({ "/api/v3/projects/74": PORTFOLIO });

  const result = await run(["project", "get", "74"], await makeProfile(), {});

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('[USAGE_ERROR] "74" is a portfolio, not a project.');
  expect(result.stderr).toContain("Hint: use op-cli portfolio get 74 for it, or name a project");
});

test("a portfolio identifier is refused as not a project, also through --project", async () => {
  installGets({ [WALK]: page([PROJECT, PORTFOLIO]) });
  const env = await makeProfile();

  const named = await run(["project", "get", "example-portfolio"], env, {});
  const scoped = await run(["version", "list", "--project", "Example Portfolio"], env, {});

  expect(named.exitCode).toBe(1);
  expect(named.stderr).toContain('"example-portfolio" is a portfolio, not a project.');
  expect(scoped.exitCode).toBe(1);
  expect(scoped.stderr).toContain('"Example Portfolio" is a portfolio, not a project.');
});

test("a program is refused the same way", async () => {
  installGets({ [WALK]: page([PROJECT, PROGRAM]) });

  const result = await run(["project", "get", "example-program"], await makeProfile(), {});

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('"example-program" is a program, not a project.');
  expect(result.stderr).toContain("Hint: use op-cli program get 75 for it, or name a project");
});

test("project list leaves portfolios and programs out and says so", async () => {
  installGets({ [WALK]: page([PROJECT, PORTFOLIO, PROGRAM]) });

  const result = await run(["project", "list", "--json"], await makeProfile(), {});

  expect(result.exitCode).toBe(0);
  expect((JSON.parse(result.stdout) as Array<{ id: number }>).map((row) => row.id)).toEqual([21]);
  expect(result.stderr).toBe(
    "1 portfolio and 1 program not listed: portfolios and programs are not projects; "
      + "op-cli portfolio list and op-cli program list show them.\n",
  );
});

test("the truncation notice subtracts the portfolios the page showed", async () => {
  installGets({
    [WALK]: page([PROJECT, PORTFOLIO], 3),
  });

  const result = await run(["project", "list"], await makeProfile(), {});

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("demo-project");
  expect(result.stdout).not.toContain("example-portfolio");
  expect(result.stderr).toContain("1 portfolio not listed");
  expect(result.stderr).toContain("Showing 1 of 2 projects.");
});
