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

async function makeTempRoom(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeSingleProfile(
  root: string,
  instanceUrl: string,
): Promise<{ configDir: string; cacheDir: string }> {
  const configDir = join(root, "config");
  const cacheDir = join(root, "cache");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      active_profile: "default",
      profiles: { default: { url: instanceUrl } },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  return { configDir, cacheDir };
}

const INSTANCE = "https://op.example.dev";

interface RecordedWrite {
  readonly path: string;
  readonly method: string;
  readonly body: string;
}

/**
 * Installs exactly the endpoints listed. Any other request fails the whole
 * agent (net connect disabled), so a green run proves no extra HTTP traffic,
 * including no metadata prefetch behind the scenes.
 */
function installMockApi(options: {
  readonly gets?: Record<string, unknown>;
  readonly writes?: ReadonlyArray<{
    readonly path: string;
    readonly method: "POST" | "PATCH" | "DELETE";
    readonly status: number;
    readonly body?: unknown;
  }>;
}): { writes: Array<RecordedWrite> } {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  const recorded: Array<RecordedWrite> = [];
  const pool = mockAgent.get(INSTANCE);
  for (const [path, body] of Object.entries(options.gets ?? {})) {
    pool.intercept({ path, method: "GET" }).reply(200, body).persist();
  }
  for (const write of options.writes ?? []) {
    pool
      .intercept({ path: write.path, method: write.method })
      .reply((call) => {
        recorded.push({
          path: write.path,
          method: write.method,
          body: String(call.body ?? ""),
        });
        return { statusCode: write.status, data: write.body ?? "" };
      })
      .persist();
  }
  return { writes: recorded };
}

/** A mock room where EVERY request fails; used to prove zero traffic. */
function installNoTrafficApi(): void {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
}

function halCollection(
  total: number,
  elements: unknown[],
  nextHref?: string,
): Record<string, unknown> {
  return {
    _type: "Collection",
    total,
    count: elements.length,
    _embedded: { elements },
    _links: {
      self: { href: "/self" },
      ...(nextHref === undefined ? {} : { nextByOffset: { href: nextHref } }),
    },
  };
}

function projectElement(
  id: number,
  identifier: string,
  name: string,
): Record<string, unknown> {
  return {
    _type: "Project",
    id,
    identifier,
    name,
    active: true,
    public: false,
    description: { format: "markdown", raw: `${name} description.` },
    createdAt: "2026-08-01T09:15:00Z",
    updatedAt: "2026-08-20T14:02:11Z",
    favorited: false,
    _links: {
      self: { href: `/api/v3/projects/${String(id)}` },
      ...(id === 13 ? {} : { parent: { href: "/api/v3/projects/13", title: "Operations" } }),
    },
  };
}

const PROJECTS_PAGE = "/api/v3/projects?pageSize=100";

const ALL_PROJECTS = [
  projectElement(13, "operations", "Operations"),
  projectElement(21, "demo-site", "Demo Site"),
];


function listPath(filters: unknown, pageSize: number): string {
  // Same clause order the command builds: active, favorited, parent_id,
  // name_and_identifier.
  return (
    `/api/v3/projects?filters=${encodeURIComponent(JSON.stringify(filters))}` +
    `&pageSize=${String(pageSize)}`
  );
}

async function runProject(
  configDir: string,
  cacheDir: string,
  args: ReadonlyArray<string>,
  io: Record<string, unknown> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return run(
    ["project", ...args],
    { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
    io,
  );
}

describe("project group registration", () => {
  test("the group exposes every command of ticket #12", async () => {
    const root = await makeTempRoom("project-help-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installNoTrafficApi();
    const result = await runProject(configDir, cacheDir, ["--help"]);
    expect(result.exitCode).toBe(0);
    for (const name of [
      "list",
      "get",
      "create",
      "update",
      "copy",
      "star",
      "unstar",
      "versions",
      "version",
      "categories",
      "sprints",
      "buckets",
      "types",
      "delete",
    ]) {
      expect(result.stdout).toContain(name);
    }
  });
});

describe("project get", () => {
  test("resolves an id directly", async () => {
    const root = await makeTempRoom("project-get-id-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({ gets: { "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site") } });
    const result = await runProject(configDir, cacheDir, ["get", "21"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Demo Site");
    expect(result.stdout).toContain("demo-site");
  });

  test.each([
    ["an identifier", "demo-site"],
    ["a name", "Demo Site"],
  ])("resolves %s through the collection", async (_label, reference) => {
    const root = await makeTempRoom(`project-get-ref-${reference}-`);
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
      },
    });
    const result = await runProject(configDir, cacheDir, ["get", reference]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Demo Site");
  });

  test("a value matching two projects by different keys exits 1 instead of guessing", async () => {
    const root = await makeTempRoom("project-get-ambiguous-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, [
          projectElement(13, "shared-key", "Operations"),
          projectElement(21, "demo-site", "shared-key"),
        ]),
      },
    });
    const result = await runProject(configDir, cacheDir, ["get", "shared-key"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("ambiguous");
    expect(result.stderr).toContain("13");
    expect(result.stderr).toContain("21");
  });

  test("a missing project exits 4 suggesting close names", async () => {
    const root = await makeTempRoom("project-get-missing-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: { [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS) },
    });
    const result = await runProject(configDir, cacheDir, ["get", "Demo Sit"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("Demo Site");
  });

  test("--json emits one flat record", async () => {
    const root = await makeTempRoom("project-get-json-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({ gets: { "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site") } });
    const result = await runProject(configDir, cacheDir, ["get", "21", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(parsed["id"]).toBe(21);
    expect(parsed["identifier"]).toBe("demo-site");
  });
});

describe("project list", () => {
  test("lists projects with no truncation notice on a complete page", async () => {
    const root = await makeTempRoom("project-list-basic-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: { [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS) },
    });
    const result = await runProject(configDir, cacheDir, ["list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Operations");
    expect(result.stdout).toContain("demo-site");
    expect(result.stderr).toBe("");
  });

  test("warns on stderr and stays exit 0 when the page was cut", async () => {
    const root = await makeTempRoom("project-list-trunc-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: { [PROJECTS_PAGE]: halCollection(9, [ALL_PROJECTS[0]]) },
    });
    const result = await runProject(configDir, cacheDir, ["list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Showing 1 of 9 projects");
    expect(result.stderr).toContain("--all");
  });

  test("--limit narrows the requested pageSize", async () => {
    const root = await makeTempRoom("project-list-limit-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        "/api/v3/projects?pageSize=25": halCollection(0, []),
      },
    });
    const result = await runProject(configDir, cacheDir, ["list", "--limit", "25"]);
    expect(result.exitCode).toBe(0);
  });

  test("--all walks every page", async () => {
    const root = await makeTempRoom("project-list-all-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(3, [ALL_PROJECTS[0]], "/api/v3/projects?offset=2&pageSize=100"),
        "/api/v3/": {},
        "/api/v3/projects?offset=2&pageSize=100": halCollection(
          3,
          [ALL_PROJECTS[1], projectElement(30, "infra", "Infrastructure")],
        ),
      },
    });
    const result = await runProject(configDir, cacheDir, ["list", "--all"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Operations");
    expect(result.stdout).toContain("Infrastructure");
    expect(result.stderr).toBe("");
  });

  test("documented filters reach the API as one filters query", async () => {
    const root = await makeTempRoom("project-list-filters-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [listPath(
          [
            { active: { operator: "=", values: ["t"] } },
            { favorited: { operator: "=", values: ["t"] } },
            { parent_id: { operator: "=", values: ["13"] } },
            { name_and_identifier: { operator: "~", values: ["demo"] } },
          ],
          100,
        )]: halCollection(0, []),
      },
    });
    const result = await runProject(configDir, cacheDir, [
      "list",
      "--active",
      "--favorite",
      "--parent",
      "13",
      "--search",
      "demo",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("--archived maps to active=false and rejects --active together with it", async () => {
    const root = await makeTempRoom("project-list-archived-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: { [listPath([{ active: { operator: "=", values: ["f"] } }], 100)]: halCollection(0, []) },
    });
    const ok = await runProject(configDir, cacheDir, ["list", "--archived"]);
    expect(ok.exitCode).toBe(0);
    const bad = await runProject(configDir, cacheDir, ["list", "--active", "--archived"]);
    expect(bad.exitCode).toBe(1);
  });

  test("--json emits one flat JSON array", async () => {
    const root = await makeTempRoom("project-list-json-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: { [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS) },
    });
    const result = await runProject(configDir, cacheDir, ["list", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.["identifier"]).toBe("operations");
  });
});

describe("project create", () => {
  test("posts name, identifier, and optional attributes, then renders the record", async () => {
    const root = await makeTempRoom("project-create-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: { [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS) },
      writes: [
        {
          path: "/api/v3/projects",
          method: "POST",
          status: 201,
          body: projectElement(40, "new-project", "New Project"),
        },
      ],
    });
    const result = await runProject(configDir, cacheDir, [
      "create",
      "New Project",
      "--identifier",
      "new-project",
      "--description",
      "Fresh workspace.",
      "--public",
      "--parent",
      "Operations",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("New Project");
    expect(api.writes).toHaveLength(1);
    const sent = JSON.parse(api.writes[0]?.body ?? "{}") as Record<string, unknown>;
    expect(sent["name"]).toBe("New Project");
    expect(sent["identifier"]).toBe("new-project");
    expect(sent["public"]).toBe(true);
    // description is Formattable: the API accepts a bare string, ignores
    // it, and reports success, so the object form is the regression.
    expect(sent["description"]).toEqual({ raw: "Fresh workspace." });
    const links = sent["_links"] as Record<string, { href: string }>;
    expect(links["parent"]?.href).toBe("/api/v3/projects/13");
  });

  test("a rejected create points at the values, not at waiting", async () => {
    const root = await makeTempRoom("project-create-rejected-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: "/api/v3/projects",
          method: "POST",
          status: 422,
          body: { _type: "Error", message: "Identifier has already been taken." },
        },
      ],
    });
    const result = await runProject(configDir, cacheDir, [
      "create",
      "dup",
      "--identifier",
      "op-cli-qa-0824",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "[API_ERROR] OpenProject rejected the create: Identifier has already been taken.",
    );
    // Waiting cannot help a refused write; only different values can.
    expect(result.stderr).not.toContain("try again later");
    expect(result.stderr).toContain("Hint: fix the rejected values and repeat the command.");
  });

  test("a rate-limited create is the one refusal that waiting repairs", async () => {
    const root = await makeTempRoom("project-create-throttled-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: "/api/v3/projects",
          method: "POST",
          status: 429,
          body: { _type: "Error", message: "Too many requests." },
        },
      ],
    });
    const result = await runProject(configDir, cacheDir, [
      "create",
      "dup",
      "--identifier",
      "op-cli-qa-0825",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Too many requests.");
    expect(result.stderr).toContain("Hint: try again later.");
  });

  test("without --identifier exits 1 before any request", async () => {
    const root = await makeTempRoom("project-create-noid-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installNoTrafficApi();
    const result = await runProject(configDir, cacheDir, ["create", "New Project"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("identifier");
  });
});

describe("project update", () => {
  test("patches the resolved project and renders the updated record", async () => {
    const root = await makeTempRoom("project-update-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
      },
      writes: [
        {
          path: "/api/v3/projects/21",
          method: "PATCH",
          status: 200,
          body: projectElement(21, "demo-site", "Demo Site Renamed"),
        },
      ],
    });
    const result = await runProject(configDir, cacheDir, [
      "update",
      "demo-site",
      "--name",
      "Demo Site Renamed",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Demo Site Renamed");
    const sent = JSON.parse(api.writes[0]?.body ?? "{}") as Record<string, unknown>;
    expect(sent["name"]).toBe("Demo Site Renamed");
  });

  test("--description travels as a Formattable object and reads back", async () => {
    const root = await makeTempRoom("project-update-description-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const stored = {
      ...projectElement(21, "demo-site", "Demo Site"),
      description: { format: "markdown", raw: "Mo ta **moi**" },
    };
    const api = installMockApi({
      gets: { "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site") },
      writes: [
        { path: "/api/v3/projects/21", method: "PATCH", status: 200, body: stored },
      ],
    });
    const result = await runProject(configDir, cacheDir, [
      "update",
      "21",
      "--description",
      "Mo ta **moi**",
      "--json",
    ]);
    expect(result.exitCode).toBe(0);
    const sent = JSON.parse(api.writes[0]?.body ?? "{}") as Record<string, unknown>;
    expect(sent["description"]).toEqual({ raw: "Mo ta **moi**" });
    const record = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(record["description"]).toEqual({
      format: "markdown",
      raw: "Mo ta **moi**",
    });
  });

  test("without any change exits 1 before any request", async () => {
    const root = await makeTempRoom("project-update-empty-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installNoTrafficApi();
    const result = await runProject(configDir, cacheDir, ["update", "21"]);
    expect(result.exitCode).toBe(1);
  });

  // W4 preparation slice: the project status is set through update.
  test("--status and --status-explanation travel as a status link and a Formattable", async () => {
    const root = await makeTempRoom("project-update-status-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    // fixture: live-capture 2026-12-10 (get_project) shape, a status linked
    const stored = {
      ...projectElement(21, "demo-site", "Demo Site"),
      statusExplanation: { format: "markdown", raw: "Waiting for the vendor", html: "" },
      _links: {
        self: { href: "/api/v3/projects/21" },
        status: { href: "/api/v3/project_statuses/at_risk", title: "At risk" },
      },
    };
    const api = installMockApi({
      gets: { "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site") },
      writes: [{ path: "/api/v3/projects/21", method: "PATCH", status: 200, body: stored }],
    });
    const result = await runProject(configDir, cacheDir, [
      "update", "21", "--status", "at_risk",
      "--status-explanation", "Waiting for the vendor",
      "--fields", "status,statusExplanation", "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(api.writes[0]?.body ?? "{}")).toEqual({
      statusExplanation: { raw: "Waiting for the vendor" },
      _links: { status: { href: "/api/v3/project_statuses/at_risk" } },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      status: { id: null, name: "At risk" },
      statusExplanation: { format: "markdown", raw: "Waiting for the vendor", html: "" },
    });
  });

  test("--status none clears the status", async () => {
    const root = await makeTempRoom("project-update-status-none-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: { "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site") },
      writes: [{
        path: "/api/v3/projects/21", method: "PATCH", status: 200,
        body: projectElement(21, "demo-site", "Demo Site"),
      }],
    });
    const result = await runProject(configDir, cacheDir, ["update", "21", "--status", "none"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(api.writes[0]?.body ?? "{}")).toEqual({
      _links: { status: { href: null } },
    });
  });

  test("an unknown --status is refused before any request, naming the six codes", async () => {
    const root = await makeTempRoom("project-update-status-bad-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installNoTrafficApi();
    const result = await runProject(configDir, cacheDir, ["update", "21", "--status", "green"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('[USAGE_ERROR] --status "green" is not a project status.');
    expect(result.stderr).toContain(
      "on_track, at_risk, off_track, not_started, finished, discontinued, or none",
    );
  });

  test("an unknown --fields name is refused before any request", async () => {
    const root = await makeTempRoom("project-update-fields-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installNoTrafficApi();
    const result = await runProject(configDir, cacheDir, [
      "update", "demo-site", "--name", "Renamed", "--fields", "id,nmae",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nmae" is not a column');
  });

  test("a custom field --fields name is checked against the updated record", async () => {
    const root = await makeTempRoom("project-update-custom-field-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: { "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site") },
      writes: [{
        path: "/api/v3/projects/21", method: "PATCH", status: 200,
        body: projectElement(21, "demo-site", "Renamed"),
      }],
    });
    const result = await runProject(configDir, cacheDir, [
      "update", "21", "--name", "Renamed", "--fields", "customField3",
    ]);
    expect(api.writes).toHaveLength(1);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      'project Demo Site (21) was updated; field "customField3" is not a column',
    );
  });
});

describe("project copy", () => {
  test("reads the source and creates a new project carrying its attributes", async () => {
    const root = await makeTempRoom("project-copy-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
      },
      writes: [
        {
          path: "/api/v3/projects",
          method: "POST",
          status: 201,
          body: projectElement(41, "demo-copy", "Demo Copy"),
        },
      ],
    });
    const result = await runProject(configDir, cacheDir, [
      "copy",
      "Demo Site",
      "Demo Copy",
      "--identifier",
      "demo-copy",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Demo Copy");
    expect(api.writes).toHaveLength(1);
    const sent = JSON.parse(api.writes[0]?.body ?? "{}") as Record<string, unknown>;
    expect(sent["name"]).toBe("Demo Copy");
    expect(sent["identifier"]).toBe("demo-copy");
    const links = sent["_links"] as Record<string, { href: string }>;
    expect(links["parent"]?.href).toBe("/api/v3/projects/13");
  });

  test("without --identifier exits 1 before any request", async () => {
    const root = await makeTempRoom("project-copy-noid-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installNoTrafficApi();
    const result = await runProject(configDir, cacheDir, ["copy", "21", "Another Name"]);
    expect(result.exitCode).toBe(1);
  });
});

describe("project star and unstar", () => {
  test("star resolves the project then POSTs favorite", async () => {
    const root = await makeTempRoom("project-star-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
      },
      writes: [{ path: "/api/v3/projects/21/favorite", method: "POST", status: 204 }],
    });
    const result = await runProject(configDir, cacheDir, ["star", "demo-site"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Demo Site");
    expect(api.writes[0]?.method).toBe("POST");
    expect(api.writes[0]?.path).toBe("/api/v3/projects/21/favorite");
  });

  test("unstar DELETEs the favorite mark", async () => {
    const root = await makeTempRoom("project-unstar-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: { "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site") },
      writes: [{ path: "/api/v3/projects/21/favorite", method: "DELETE", status: 204 }],
    });
    const result = await runProject(configDir, cacheDir, ["unstar", "21"]);
    expect(result.exitCode).toBe(0);
    expect(api.writes[0]?.method).toBe("DELETE");
    expect(result.stdout).toContain("Unstarred");
  });
});

describe("project vocabulary listings", () => {
  test("versions and types follow the links of the project resource (#57)", async () => {
    const root = await makeTempRoom("project-links-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": {
          ...projectElement(21, "demo-site", "Demo Site"),
          _links: {
            versions: { href: "/api/v3/workspaces/21/versions" },
            types: { href: "/api/v3/workspaces/21/types" },
          },
        },
        "/api/v3/workspaces/21/versions?pageSize=100": halCollection(1, [
          { _type: "Version", id: 5, name: "0.1.0", status: "open" },
        ]),
        "/api/v3/workspaces/21/types?pageSize=100": halCollection(1, [
          { _type: "Type", id: 2, name: "Task" },
        ]),
      },
    });
    const versions = await runProject(configDir, cacheDir, ["versions", "21"]);
    expect(versions.stdout).toContain("0.1.0");
    const types = await runProject(configDir, cacheDir, ["types", "21"]);
    expect(types.stdout).toContain("Task");
  });

  test("links stay requestable on an instance hosted under a subpath (#57 review 1)", async () => {
    const root = await makeTempRoom("project-links-subpath-");
    const { configDir, cacheDir } = await writeSingleProfile(root, `${INSTANCE}/openproject`);
    installMockApi({
      gets: {
        "/openproject/api/v3/projects/21": {
          ...projectElement(21, "demo-site", "Demo Site"),
          _links: {
            versions: { href: "/openproject/api/v3/workspaces/21/versions" },
          },
        },
        "/openproject/api/v3/workspaces/21/versions?pageSize=100": halCollection(1, [
          { _type: "Version", id: 5, name: "0.1.0", status: "open" },
        ]),
      },
    });
    const versions = await runProject(configDir, cacheDir, ["versions", "21"]);
    expect(versions.exitCode).toBe(0);
    expect(versions.stdout).toContain("0.1.0");
  });

  test("sprints retry once under /workspaces/ when the projects path is 404 (#57)", async () => {
    const root = await makeTempRoom("project-sprints-moved-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    cleanups.push(async () => {
      await mockAgent.close();
      setGlobalDispatcher(new Agent());
    });
    const pool = mockAgent.get(INSTANCE);
    pool.intercept({ path: "/api/v3/projects/21", method: "GET" })
      .reply(200, projectElement(21, "demo-site", "Demo Site"));
    pool.intercept({ path: "/api/v3/projects/21/sprints?pageSize=100", method: "GET" })
      .reply(404, { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound", message: "gone" });
    pool.intercept({ path: "/api/v3/workspaces/21/sprints?pageSize=100", method: "GET" })
      .reply(200, halCollection(1, [
        { _type: "Sprint", id: 58, name: "Sprint 14", startDate: "2026-10-26", finishDate: "2026-10-30" },
      ]));
    const result = await runProject(configDir, cacheDir, ["sprints", "21"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Sprint 14");
  });

  test("sprints with both paths 404 report the Backlogs feature as unavailable (#57, ADR-0008)", async () => {
    const root = await makeTempRoom("project-sprints-gone-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    cleanups.push(async () => {
      await mockAgent.close();
      setGlobalDispatcher(new Agent());
    });
    const pool = mockAgent.get(INSTANCE);
    const gone = { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound", message: "gone" };
    pool.intercept({ path: "/api/v3/projects/21", method: "GET" })
      .reply(200, projectElement(21, "demo-site", "Demo Site"));
    pool.intercept({ path: "/api/v3/projects/21/sprints?pageSize=100", method: "GET" }).reply(404, gone);
    pool.intercept({ path: "/api/v3/workspaces/21/sprints?pageSize=100", method: "GET" }).reply(404, gone);
    const result = await runProject(configDir, cacheDir, ["sprints", "21", "--json"]);
    expect(result.exitCode).toBe(9);
    const error = JSON.parse(result.stderr).error;
    expect(error.code).toBe("FEATURE_UNAVAILABLE");
    expect(error.message).toContain("Backlogs");
    expect(error.message).toContain("/api/v3/projects/21/sprints");
    expect(error.hint).toMatch(/Backlogs module/);
    expect(error.hint).not.toMatch(/Enterprise/);
    expect(error).toMatchObject({
      feature: "Backlogs",
      edition: "community",
      path: "/api/v3/projects/21/sprints",
    });
  });

  test("buckets with both paths 404 report the Backlogs feature as unavailable (ADR-0008)", async () => {
    const root = await makeTempRoom("project-buckets-gone-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    cleanups.push(async () => {
      await mockAgent.close();
      setGlobalDispatcher(new Agent());
    });
    const pool = mockAgent.get(INSTANCE);
    const gone = { _type: "Error", errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound", message: "gone" };
    pool.intercept({ path: "/api/v3/projects/21", method: "GET" })
      .reply(200, projectElement(21, "demo-site", "Demo Site"));
    pool.intercept({ path: "/api/v3/projects/21/backlog_buckets?pageSize=100", method: "GET" }).reply(404, gone);
    pool.intercept({ path: "/api/v3/workspaces/21/backlog_buckets?pageSize=100", method: "GET" }).reply(404, gone);
    const result = await runProject(configDir, cacheDir, ["buckets", "21"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toMatch(/^\[FEATURE_UNAVAILABLE\] .*\/api\/v3\/projects\/21\/backlog_buckets/);
  });

  test("a 404 on the project itself stays NOT_FOUND, not FEATURE_UNAVAILABLE (ADR-0008)", async () => {
    const root = await makeTempRoom("project-sprints-no-project-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({ gets: { [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS) } });
    const result = await runProject(configDir, cacheDir, ["sprints", "nowhere"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toMatch(/^\[NOT_FOUND\]/);
  });

  test("versions lists id, name, and status of the project's versions", async () => {
    const root = await makeTempRoom("project-versions-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
        "/api/v3/projects/21/versions?pageSize=100": halCollection(1, [
          { _type: "Version", id: 5, name: "0.1.0", status: "open" },
        ]),
      },
    });
    const result = await runProject(configDir, cacheDir, ["versions", "demo-site"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("0.1.0");
    expect(result.stdout).toContain("open");
  });

  test("categories supports --json and --fields", async () => {
    const root = await makeTempRoom("project-categories-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
        "/api/v3/projects/21/categories?pageSize=100": halCollection(2, [
          { _type: "Category", id: 3, name: "Backend" },
          { _type: "Category", id: 4, name: "Frontend" },
        ]),
      },
    });
    const result = await runProject(configDir, cacheDir, [
      "categories",
      "demo-site",
      "--json",
      "--fields",
      "name",
    ]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as Array<Record<string, unknown>>;
    expect(parsed).toEqual([{ name: "Backend" }, { name: "Frontend" }]);
  });

  test("sprints lists id, name, start, finish, and status (#46)", async () => {
    const root = await makeTempRoom("project-sprints-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
        "/api/v3/projects/21/sprints?pageSize=100": halCollection(1, [
          {
            _type: "Sprint",
            id: 58,
            name: "Sprint 14",
            startDate: "2026-10-26",
            finishDate: "2026-10-30",
            _links: {
              self: { href: "/api/v3/sprints/58", title: "Sprint 14" },
              status: {
                href: "urn:openproject-org:api:v3:sprints:status:in_planning",
                title: "In planning",
              },
              definingWorkspace: { href: "/api/v3/projects/21", title: "Demo Site" },
            },
          },
        ]),
      },
    });
    const result = await runProject(configDir, cacheDir, ["sprints", "demo-site"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/ID\s+NAME\s+START\s+FINISH\s+STATUS/);
    // The table shows the stable urn tail, as `meta sprints` does; the
    // localized title would read differently per instance language.
    expect(result.stdout).toMatch(/58\s+Sprint 14\s+2026-10-26\s+2026-10-30\s+in_planning/);
    expect(result.stdout).not.toContain("In planning");

    // JSON keeps the API's flattening of the link (ADR-0003).
    const json = await runProject(configDir, cacheDir, ["sprints", "demo-site", "--json"]);
    expect(json.exitCode).toBe(0);
    const parsed = JSON.parse(json.stdout.trim()) as Array<Record<string, unknown>>;
    expect(parsed[0]?.status).toEqual({ id: null, name: "In planning" });
  });

  test("buckets lists the backlog buckets as flat records (#46)", async () => {
    const root = await makeTempRoom("project-buckets-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
        "/api/v3/projects/21/backlog_buckets?pageSize=100": halCollection(1, [
          {
            _type: "BacklogBucket",
            id: 2,
            name: "Managements",
            _links: {
              self: { href: "/api/v3/backlog_buckets/2", title: "Managements" },
              definingWorkspace: { href: "/api/v3/projects/21", title: "Demo Site" },
            },
          },
        ]),
      },
    });
    const result = await runProject(configDir, cacheDir, [
      "buckets",
      "demo-site",
      "--json",
    ]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual([
      expect.objectContaining({ id: 2, name: "Managements" }),
    ]);
  });

  test("types lists the work package types usable in the project", async () => {
    const root = await makeTempRoom("project-types-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
        "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
        "/api/v3/projects/21/types?pageSize=100": halCollection(2, [
          { _type: "Type", id: 2, name: "Task", isMilestone: false },
          { _type: "Type", id: 7, name: "Milestone", isMilestone: true },
        ]),
      },
    });
    const result = await runProject(configDir, cacheDir, ["types", "demo-site"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Milestone");
    expect(result.stdout).toContain("Task");
  });
});
function versionElement(id: number, name: string): Record<string, unknown> {
  return {
    _type: "Version",
    id,
    name,
    status: "open",
    sharing: "none",
    startDate: null,
    endDate: null,
    _links: {
      self: { href: `/api/v3/versions/${String(id)}` },
      definingProject: { href: "/api/v3/projects/21", title: "Demo Site" },
    },
  };
}

function installVersionCreateApi(status = 201, body: unknown = versionElement(7, "1.0.0")) {
  return installMockApi({
    gets: {
      [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
      "/api/v3/projects/21": projectElement(21, "demo-site", "Demo Site"),
    },
    writes: [{ path: "/api/v3/versions", method: "POST", status, body }],
  });
}

describe("project version create", () => {
  test("posts name, defining project, and default status open, then renders the record", async () => {
    const root = await makeTempRoom("project-version-create-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installVersionCreateApi();
    const result = await runProject(configDir, cacheDir, [
      "version", "create", "Demo Site", "1.0.0",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("1.0.0");
    expect(api.writes).toHaveLength(1);
    expect(JSON.parse(api.writes[0]?.body ?? "{}")).toEqual({
      name: "1.0.0",
      status: "open",
      _links: { definingProject: { href: "/api/v3/projects/21" } },
    });
  });

  test("optional attributes travel in the shapes the API wants", async () => {
    const root = await makeTempRoom("project-version-create-opts-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installVersionCreateApi();
    const result = await runProject(configDir, cacheDir, [
      "version", "create", "demo-site", "1.0.0",
      "--description", "First release.",
      "--status", "locked",
      "--sharing", "descendants",
      "--start", "2026-12-01",
      "--end", "2026-12-31",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(api.writes[0]?.body ?? "{}")).toEqual({
      name: "1.0.0",
      status: "locked",
      description: { raw: "First release." },
      sharing: "descendants",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      _links: { definingProject: { href: "/api/v3/projects/21" } },
    });
  });

  test("empty description, start, and end are sent as clears", async () => {
    const root = await makeTempRoom("project-version-create-clear-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installVersionCreateApi();
    const result = await runProject(configDir, cacheDir, [
      "version", "create", "21", "1.0.0", "--description", "", "--start", "", "--end", "",
    ]);
    expect(result.exitCode).toBe(0);
    const sent = JSON.parse(api.writes[0]?.body ?? "{}") as Record<string, unknown>;
    expect(sent["description"]).toEqual({ raw: "" });
    expect(sent["startDate"]).toBeNull();
    expect(sent["endDate"]).toBeNull();
  });

  test.each([
    [["  "], "name"],
    [["1.0.0", "--status", "done"], "--status"],
    [["1.0.0", "--status", ""], "--status"],
    [["1.0.0", "--sharing", "everyone"], "--sharing"],
    [["1.0.0", "--sharing", ""], "--sharing"],
    [["1.0.0", "--start", "2026-02-30"], "--start"],
    [["1.0.0", "--end", "tomorrow"], "--end"],
    [["1.0.0", "--start", "2026-12-31", "--end", "2026-12-01"], "--start"],
  ])("misuse %j exits 1 before any request", async (args, mention) => {
    const root = await makeTempRoom("project-version-create-bad-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installNoTrafficApi();
    const result = await runProject(configDir, cacheDir, [
      "version", "create", "21", ...args,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR]");
    expect(result.stderr).toContain(mention);
  });

  test("a rejected create quotes the instance's explanation", async () => {
    const root = await makeTempRoom("project-version-create-422-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installVersionCreateApi(422, { _type: "Error", message: "Name has already been taken." });
    const result = await runProject(configDir, cacheDir, ["version", "create", "21", "1.0.0"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "[API_ERROR] OpenProject rejected the create: Name has already been taken.",
    );
  });

  test("a 5xx is an unknown outcome that points at project versions, and is never retried", async () => {
    const root = await makeTempRoom("project-version-create-500-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installVersionCreateApi(503, "");
    const result = await runProject(configDir, cacheDir, ["version", "create", "21", "1.0.0"]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("[NETWORK_ERROR]");
    expect(result.stderr).toContain("unknown");
    expect(result.stderr).toContain("run op-cli project versions 21 before repeating");
    expect(api.writes).toHaveLength(1);
  });

  test("a bad --fields after the write says the version was created", async () => {
    const root = await makeTempRoom("project-version-create-fields-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installVersionCreateApi();
    const result = await runProject(configDir, cacheDir, [
      "version", "create", "21", "1.0.0", "--fields", "nope",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("version 7 was created");
    expect(api.writes).toHaveLength(1);
  });

  test("--fields and --json pick from the created record", async () => {
    const root = await makeTempRoom("project-version-create-json-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installVersionCreateApi();
    const result = await runProject(configDir, cacheDir, [
      "version", "create", "21", "1.0.0", "--json", "--fields", "id,name",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: 7, name: "1.0.0" });
  });

  test("workspace version create is the same command", async () => {
    const root = await makeTempRoom("project-version-create-ws-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installVersionCreateApi();
    const result = await run(
      ["workspace", "version", "create", "21", "1.0.0"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );
    expect(result.exitCode).toBe(0);
    expect(api.writes).toHaveLength(1);
  });
});

describe("project delete", () => {
  const SUBPROJECTS = `/api/v3/projects?filters=${
    encodeURIComponent(JSON.stringify([{ ancestor: { operator: "=", values: ["21"] } }]))
  }&pageSize=1`;
  const WORK_PACKAGES = "/api/v3/projects/21/work_packages?pageSize=1";
  /** The reads the preview needs: the project, its subprojects, its work packages. */
  const previewGets = {
    [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
    [SUBPROJECTS]: halCollection(2, []),
    [WORK_PACKAGES]: halCollection(40, []),
  };
  const DELETE_21 = { path: "/api/v3/projects/21", method: "DELETE" as const, status: 204 };

  test("without --confirm exits 10, previews the blast radius, and deletes nothing, with or without a TTY", async () => {
    const root = await makeTempRoom("project-delete-guard-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({ gets: previewGets, writes: [DELETE_21] });
    for (const io of [{}, { stdinIsTTY: true }]) {
      const result = await runProject(configDir, cacheDir, ["delete", "demo-site"], io);
      expect(result.exitCode).toBe(10);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "[CONFIRMATION_REQUIRED] project delete refuses to remove project Demo Site (21)"
          + " without confirmation. Project Demo Site (21) has 2 subprojects and 40 work"
          + " packages; they are deleted with it. Hint: repeat the command with --confirm"
          + " followed by the exact id or name of project Demo Site (21).\n",
      );
    }
    expect(api.writes).toEqual([]);
  });

  test("--yes is refused with a hint naming --confirm, and deletes nothing", async () => {
    const root = await makeTempRoom("project-delete-yes-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({ gets: previewGets, writes: [DELETE_21] });
    const result = await runProject(configDir, cacheDir, ["delete", "demo-site", "--yes"]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toMatch(/^\[CONFIRMATION_REQUIRED\] project delete does not accept --yes;/);
    expect(result.stderr).toContain("Hint: repeat the command with --confirm");
    expect(api.writes).toEqual([]);
  });

  test("--confirm naming another project is refused and deletes nothing", async () => {
    const root = await makeTempRoom("project-delete-mismatch-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({ gets: previewGets, writes: [DELETE_21] });
    const result = await runProject(configDir, cacheDir, [
      "delete", "demo-site", "--confirm", "operations",
    ]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toMatch(
      /^\[CONFIRMATION_REQUIRED\] --confirm "operations" does not match project Demo Site \(21\); project delete wrote nothing\./,
    );
    expect(api.writes).toEqual([]);
  });

  test("--confirm compares exactly: a different case does not match", async () => {
    const root = await makeTempRoom("project-delete-case-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({ gets: previewGets, writes: [DELETE_21] });
    const result = await runProject(configDir, cacheDir, [
      "delete", "demo-site", "--confirm", "demo site",
    ]);
    expect(result.exitCode).toBe(10);
    expect(api.writes).toEqual([]);
  });

  test.each(["21", "demo-site", "Demo Site"])(
    "--confirm %s matches the resolved project and sends exactly one DELETE",
    async (typed) => {
      const root = await makeTempRoom("project-delete-");
      const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
      const api = installMockApi({ gets: previewGets, writes: [DELETE_21] });
      const result = await runProject(configDir, cacheDir, [
        "delete", "demo-site", "--confirm", typed,
      ]);
      expect(result.exitCode).toBe(0);
      expect(api.writes).toEqual([
        { path: "/api/v3/projects/21", method: "DELETE", body: "" },
      ]);
      expect(result.stdout).toBe("Deleted project Demo Site (21).\n");
    },
  );

  test("a failed preview read leaves the preview out but still refuses", async () => {
    const root = await makeTempRoom("project-delete-preview-fail-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const api = installMockApi({
      gets: { [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS) },
      writes: [DELETE_21],
    });
    const result = await runProject(configDir, cacheDir, ["delete", "demo-site"]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain(
      "project delete refuses to remove project Demo Site (21) without confirmation. Hint:",
    );
    expect(api.writes).toEqual([]);
  });

  test("a missing project exits 4 without deleting anything", async () => {
    const root = await makeTempRoom("project-delete-missing-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [PROJECTS_PAGE]: halCollection(2, ALL_PROJECTS),
      },
      writes: [],
    });
    const result = await runProject(configDir, cacheDir, [
      "delete", "no-such-project", "--confirm", "no-such-project",
    ]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND]");
  });
});
