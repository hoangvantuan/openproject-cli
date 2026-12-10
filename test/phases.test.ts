import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// #103 `phase get` and `phase-definition list|get`.

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "phases-"));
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
        ? { statusCode: body, data: JSON.stringify({ _type: "Error", message: "The requested resource could not be found." }) }
        : { statusCode: 200, data: JSON.stringify(body) };
    }).persist();
  }
  return seen;
}

// fixture: live-capture 2026-12-10 (list_project_phase_definitions), two of
// the four definitions; one page, no paging.
function definition(
  id: number,
  name: string,
  startGateName: string | null,
  finishGateName: string | null,
): Record<string, unknown> {
  return {
    _type: "ProjectPhaseDefinition",
    id,
    name,
    startGate: startGateName !== null,
    startGateName,
    finishGate: finishGateName !== null,
    finishGateName,
    createdAt: "2025-08-20T07:59:59.903Z",
    updatedAt: "2025-08-20T07:59:59.903Z",
    _links: { self: { href: `/api/v3/project_phase_definitions/${String(id)}`, title: name } },
  };
}

const INITIATING = definition(1, "Initiating", null, null);
const PLANNING = definition(2, "Planning", "Ready for Planning", null);

const DEFINITIONS = {
  _type: "Collection",
  total: 2,
  count: 2,
  pageSize: 50,
  offset: 1,
  _embedded: { elements: [INITIATING, PLANNING] },
  _links: { self: { href: "/api/v3/project_phase_definitions" } },
};

// fixture: live-capture 2026-12-10 (get_project_phase), project title
// scrubbed. No dates, although the spec's text mentions them.
const PHASE = {
  _type: "ProjectPhase",
  id: 11,
  name: "Initiating",
  active: true,
  createdAt: "2026-11-19T04:36:24.896Z",
  updatedAt: "2026-11-19T04:36:24.896Z",
  _links: {
    self: { href: "/api/v3/project_phases/11", title: "Initiating" },
    definition: { href: "/api/v3/project_phase_definitions/1", title: "Initiating" },
    project: { href: "/api/v3/projects/24", title: "Demo Project" },
  },
};

describe("phase get", () => {
  test("shows one project phase with its definition and project", async () => {
    installGets({ "/api/v3/project_phases/11": PHASE });

    const result = await run(["phase", "get", "11", "--json"], await makeProfile(), {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const record = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(record).toMatchObject({ id: 11, name: "Initiating", active: true });
    expect(record.definition).toEqual({ id: 1, name: "Initiating" });
    expect(record.project).toEqual({ id: 24, name: "Demo Project" });
  });

  test("a name is refused before any request: phases have ids only", async () => {
    installGets({});

    const result = await run(["phase", "get", "Initiating"], await makeProfile(), {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
  });

  test("an unknown id is NOT_FOUND, not a missing feature", async () => {
    installGets({ "/api/v3/project_phases/999": 404 });

    const result = await run(["phase", "get", "999"], await makeProfile(), {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("project phase 999 was not found.");
  });
});

describe("phase-definition list", () => {
  test("lists every definition with its gates in one GET", async () => {
    const seen = installGets({ "/api/v3/project_phase_definitions": DEFINITIONS });

    const result = await run(["phase-definition", "list"], await makeProfile(), {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual(["/api/v3/project_phase_definitions"]);
    expect(result.stdout).toMatch(/ID\s+NAME\s+START_GATE\s+FINISH_GATE/);
    expect(result.stdout).toMatch(/2\s+Planning\s+Ready for Planning/);
  });

  test("a missing collection is FEATURE_UNAVAILABLE", async () => {
    installGets({ "/api/v3/project_phase_definitions": 404 });

    const result = await run(["phase-definition", "list"], await makeProfile(), {});

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("FEATURE_UNAVAILABLE");
    expect(result.stderr).toContain("Project phases");
  });
});

describe("phase-definition get", () => {
  test("by id reads the definition", async () => {
    installGets({ "/api/v3/project_phase_definitions/2": PLANNING });

    const result = await run(["phase-definition", "get", "2", "--json"], await makeProfile(), {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 2, name: "Planning", startGateName: "Ready for Planning" });
  });

  test("by exact name picks it from the one-page list", async () => {
    const seen = installGets({ "/api/v3/project_phase_definitions": DEFINITIONS });

    const result = await run(
      ["phase-definition", "get", "Planning", "--fields", "id,name"],
      await makeProfile(),
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(seen).toEqual(["/api/v3/project_phase_definitions"]);
    expect(result.stdout).toMatch(/id\s+2/);
  });

  test("an unknown name lists the known ones", async () => {
    installGets({ "/api/v3/project_phase_definitions": DEFINITIONS });

    const result = await run(["phase-definition", "get", "Closing"], await makeProfile(), {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('phase definition "Closing" not found');
    expect(result.stderr).toContain("Initiating");
  });
});
