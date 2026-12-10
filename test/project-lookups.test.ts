import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// #103 project lookups: `project assignees` and `project available-parents`.

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "project-lookups-"));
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

/** Exactly these GETs (a number answers that status); anything else fails the run. */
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
      return typeof body === "number"
        ? { statusCode: body, data: JSON.stringify({ _type: "Error", message: "not found" }) }
        : { statusCode: 200, data: JSON.stringify(body) };
    }).persist();
  }
  return seen;
}

const PROJECT = {
  _type: "Project",
  id: 12,
  identifier: "demo-project",
  name: "Demo Project",
  active: true,
  public: false,
  _links: { self: { href: "/api/v3/projects/12", title: "Demo Project" } },
};

// fixture: live-capture 2026-12-10 (list_available_assignees_for_workspace),
// two of seven users, people and host scrubbed. The instance ignores
// pageSize here (count = total) and links self to /api/v3/principals.
function user(id: number, first: string, last: string, login: string): Record<string, unknown> {
  return {
    _type: "User",
    id,
    name: `${first} ${last}`,
    createdAt: "2025-12-30T04:39:24.983Z",
    updatedAt: "2026-11-25T08:42:50.128Z",
    login,
    admin: false,
    firstName: first,
    lastName: last,
    email: `${login}@example.org`,
    avatar: "",
    status: "active",
    identityUrl: null,
    language: "en",
    _links: {
      self: { href: `/api/v3/users/${String(id)}`, title: `${first} ${last}` },
      memberships: { href: `/api/v3/memberships?filters=%5B%5D`, title: "Memberships" },
      showUser: { href: `/users/${String(id)}`, type: "text/html" },
    },
  };
}

const ASSIGNEES = {
  _type: "Collection",
  total: 2,
  count: 2,
  _embedded: { elements: [user(5, "Alice", "Example", "alice"), user(6, "Bob", "Example", "bob")] },
  _links: { self: { href: "/api/v3/principals?filters=%5B%5D" } },
};

describe("project assignees", () => {
  test("lists the users a work package in the project may be assigned to, in one GET", async () => {
    const seen = installGets({
      "/api/v3/projects/12": PROJECT,
      "/api/v3/workspaces/12/available_assignees": ASSIGNEES,
    });

    const result = await run(["project", "assignees", "12"], await makeProfile(), {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual(["/api/v3/projects/12", "/api/v3/workspaces/12/available_assignees"]);
    expect(result.stdout).toMatch(/ID\s+NAME\s+LOGIN/);
    expect(result.stdout).toMatch(/5\s+Alice Example\s+alice/);
  });

  test("falls back to the projects route where workspaces are missing", async () => {
    installGets({
      "/api/v3/projects/12": PROJECT,
      "/api/v3/workspaces/12/available_assignees": 404,
      "/api/v3/projects/12/available_assignees": ASSIGNEES,
    });

    const result = await run(
      ["project", "assignees", "12", "--json", "--fields", "id,login"],
      await makeProfile(),
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 5, login: "alice" }, { id: 6, login: "bob" }]);
  });
});

// fixture: live-capture 2026-12-10 (list_available_parent_project_candidates),
// elements trimmed and scrubbed. The nextByOffset points at /api/v3/projects
// and drops `of`; without `of` the candidates include a portfolio.
function parentsPage(
  elements: ReadonlyArray<unknown>,
  total: number,
  offset: number,
  pageSize: number,
  next: boolean,
): Record<string, unknown> {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    pageSize,
    offset,
    _embedded: { elements },
    _links: {
      self: { href: `/api/v3/projects?filters=%5B%5D&offset=${String(offset)}&pageSize=${String(pageSize)}` },
      ...(next
        ? {
          nextByOffset: {
            href: `/api/v3/projects?filters=%5B%5D&offset=${String(offset + 1)}&pageSize=${String(pageSize)}`,
          },
        }
        : {}),
    },
  };
}

function candidate(id: number, type = "Project"): Record<string, unknown> {
  return {
    favorited: false,
    _type: type,
    id,
    identifier: `candidate-${String(id)}`,
    name: `Candidate ${String(id)}`,
    active: true,
    public: false,
    _links: { self: { href: `/api/v3/projects/${String(id)}`, title: `Candidate ${String(id)}` } },
  };
}

const PARENTS = "/api/v3/projects/available_parent_projects";

describe("project available-parents", () => {
  test("without --project lists candidates for a new project, portfolios marked by TYPE", async () => {
    installGets({
      [`${PARENTS}?pageSize=100`]: parentsPage([candidate(3), candidate(74, "Portfolio")], 2, 1, 100, false),
    });

    const result = await run(["project", "available-parents"], await makeProfile(), {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/ID\s+IDENTIFIER\s+NAME\s+TYPE/);
    expect(result.stdout).toMatch(/74\s+candidate-74\s+Candidate 74\s+portfolio/);
    expect(result.stdout).toMatch(/3\s+candidate-3\s+Candidate 3\s+project/);
  });

  // Same kind words as query available-projects: lowercase, never null.
  test("--json gives the kind in lowercase, project when the element has no _type", async () => {
    const untyped = candidate(5);
    delete untyped._type;
    installGets({
      [`${PARENTS}?pageSize=100`]: parentsPage([candidate(74, "Portfolio"), untyped], 2, 1, 100, false),
    });

    const result = await run(
      ["project", "available-parents", "--json", "--fields", "id,type"],
      await makeProfile(),
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 74, type: "portfolio" },
      { id: 5, type: "project" },
    ]);
  });

  test("--project asks for one project's candidates and --all keeps paging with of", async () => {
    const seen = installGets({
      "/api/v3/projects/12": PROJECT,
      "/api/v3/": { maximumAPIV3PageSize: 2 },
      [`${PARENTS}?of=12&pageSize=2`]: parentsPage([candidate(3), candidate(4)], 3, 1, 2, true),
      [`${PARENTS}?of=12&offset=2&pageSize=2`]: parentsPage([candidate(5)], 3, 2, 2, false),
    });

    const result = await run(
      ["project", "available-parents", "--project", "12", "--all", "--json"],
      await makeProfile(),
      {},
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const ids = result.stdout.trim().split("\n").map((line) => (JSON.parse(line) as { id: number }).id);
    expect(ids).toEqual([3, 4, 5]);
    expect(seen).toContain(`${PARENTS}?of=12&offset=2&pageSize=2`);
  });

  test("--search filters by name and identifier", async () => {
    const filters = encodeURIComponent(JSON.stringify([
      { name_and_identifier: { operator: "~", values: ["cand"] } },
    ]));
    installGets({
      [`${PARENTS}?filters=${filters}&pageSize=100`]: parentsPage([candidate(3)], 1, 1, 100, false),
    });

    const result = await run(
      ["project", "available-parents", "--search", "cand"],
      await makeProfile(),
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("candidate-3");
  });
});
