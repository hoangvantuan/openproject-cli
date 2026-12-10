import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

// #103 project lifecycle: archive (tier confirm), unarchive (tier none),
// and copy through OpenProject's copy endpoint (Q4).

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "project-lifecycle-"));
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

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/**
 * Exactly these requests, keyed "METHOD path"; anything else fails the run
 * (net connect disabled). Returns every non-GET request in order.
 */
function installApi(routes: Record<string, Reply | unknown>): Array<Sent> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  cleanups.push(async () => {
    await agent.close();
    setGlobalDispatcher(new Agent());
  });
  const sent: Array<Sent> = [];
  for (const [key, value] of Object.entries(routes)) {
    const [method = "GET", path = ""] = key.split(" ");
    const reply: Reply = method === "GET" ? { status: 200, body: value } : value as Reply;
    agent.get(INSTANCE).intercept({ path, method }).reply((call) => {
      if (method !== "GET") {
        sent.push({
          method,
          path,
          body: call.body === undefined || call.body === null ? undefined : JSON.parse(String(call.body)),
        });
      }
      return {
        statusCode: reply.status,
        data: reply.body === undefined ? "" : JSON.stringify(reply.body),
        responseOptions: { headers: { "content-type": "application/hal+json", ...reply.headers } },
      };
    }).persist();
  }
  return sent;
}

// fixture: live-capture 2026-12-10 (get_project), host, name and
// identifier scrubbed, links trimmed to the ones the commands read.
function projectRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    favorited: false,
    _type: "Project",
    id: 31,
    identifier: "demo-child",
    name: "Demo Child",
    active: true,
    public: false,
    description: { format: "markdown", raw: "", html: "" },
    createdAt: "2025-12-30T04:39:24.983Z",
    updatedAt: "2026-11-25T08:42:50.128Z",
    statusExplanation: { format: "markdown", raw: "", html: "" },
    _links: {
      self: { href: "/api/v3/projects/31", title: "Demo Child" },
      updateImmediately: { href: "/api/v3/projects/31", method: "patch" },
      status: { href: null },
      ancestors: [{ href: "/api/v3/projects/12", title: "Demo Project" }],
      parent: { href: "/api/v3/projects/12", title: "Demo Project" },
    },
    ...overrides,
  };
}

const SUBPROJECTS = `/api/v3/projects?filters=${
  encodeURIComponent(JSON.stringify([{ ancestor: { operator: "=", values: ["31"] } }]))
}&pageSize=1`;
const MEMBERS = `/api/v3/memberships?filters=${
  encodeURIComponent(JSON.stringify([{ project: { operator: "=", values: ["31"] } }]))
}&pageSize=1`;

function totalPage(total: number): Record<string, unknown> {
  return { _type: "Collection", total, count: 0, _embedded: { elements: [] } };
}

describe("project archive", () => {
  const reads = (record: Record<string, unknown> = projectRecord()) => ({
    "GET /api/v3/projects/31": record,
    [`GET ${SUBPROJECTS}`]: totalPage(2),
    [`GET ${MEMBERS}`]: totalPage(5),
  });

  test("without --confirm writes nothing and previews who loses access", async () => {
    const sent = installApi(reads());

    const result = await run(["project", "archive", "31"], await makeProfile(), {});

    expect(sent).toEqual([]);
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("project Demo Child (31)");
    expect(result.stderr).toContain(
      "Project Demo Child (31) has 5 members and 2 subprojects; they lose access until it is unarchived.",
    );
  });

  test("a mismatched --confirm writes nothing", async () => {
    const sent = installApi(reads());

    const result = await run(
      ["project", "archive", "31", "--confirm", "demo-project"],
      await makeProfile(),
      {},
    );

    expect(sent).toEqual([]);
    expect(result.exitCode).toBe(10);
  });

  test("with the matching --confirm PATCHes active false on the workspace", async () => {
    const sent = installApi({
      ...reads(),
      "PATCH /api/v3/workspaces/31": { status: 200, body: projectRecord({ active: false }) },
    });

    const result = await run(
      ["project", "archive", "31", "--confirm", "demo-child"],
      await makeProfile(),
      {},
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([
      { method: "PATCH", path: "/api/v3/workspaces/31", body: { active: false } },
    ]);
    expect(result.stdout).toBe("Archived project Demo Child (31).\n");
  });

  test("an already archived project is a usage error before the gate", async () => {
    const sent = installApi(reads(projectRecord({ active: false })));

    const result = await run(["project", "archive", "31"], await makeProfile(), {});

    expect(sent).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR] project Demo Child (31) is already archived.");
  });
});

describe("project unarchive", () => {
  test("PATCHes active true without confirmation", async () => {
    const sent = installApi({
      "GET /api/v3/projects/31": projectRecord({ active: false }),
      "PATCH /api/v3/workspaces/31": { status: 200, body: projectRecord() },
    });

    const result = await run(["project", "unarchive", "31"], await makeProfile(), {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([
      { method: "PATCH", path: "/api/v3/workspaces/31", body: { active: true } },
    ]);
    expect(result.stdout).toBe("Unarchived project Demo Child (31).\n");
  });

  test("an active project is a usage error and nothing is written", async () => {
    const sent = installApi({ "GET /api/v3/projects/31": projectRecord() });

    const result = await run(["project", "unarchive", "31"], await makeProfile(), {});

    expect(sent).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("[USAGE_ERROR] project Demo Child (31) is not archived.");
  });

  test("a project it cannot see hints that only administrators see archived ones", async () => {
    installApi({
      "GET /api/v3/projects/31": { status: 404, body: { _type: "Error", message: "not found" } },
    });

    const result = await run(["project", "unarchive", "31"], await makeProfile(), {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("only an administrator can see archived projects");
  });
});

// fixture: spec-schema (validate_project_copy_form): the copy form's
// schema carries one Boolean `copy<Part>` per copyable part, located in
// _meta (OpenProject release/18.0
// lib/api/v3/projects/copy/project_copy_schema_representer.rb); trimmed
// to three parts. Live 2026-12-10 (core 18.0.2) the form offered 18,
// sprints and backlog-buckets (Backlogs module) among them.
const COPY_FORM = {
  _type: "Form",
  _embedded: {
    payload: { name: "Demo Copy", identifier: "demo-copy", _meta: {} },
    schema: {
      _type: "Schema",
      name: { type: "String", name: "Name", required: true, writable: true },
      copyMembers: { type: "Boolean", name: "Members", writable: true, location: "_meta" },
      copyVersions: { type: "Boolean", name: "Versions", writable: true, location: "_meta" },
      copyWorkPackageAttachments: {
        type: "Boolean", name: "Work package attachments", writable: true, location: "_meta",
      },
      sendNotifications: { type: "Boolean", name: "Send notifications", writable: true, location: "_meta" },
    },
    validationErrors: {},
  },
  _links: {},
};

// fixture: spec-schema (create_project_copy): the copy answers with a
// redirect to the job status of the background copy.
const COPY_ACCEPTED: Reply = {
  status: 302,
  headers: { location: "/api/v3/job_statuses/5d4a2c1e-0000-4000-8000-000000000001" },
};

describe("project copy", () => {
  test("copies everything by default without notifying anyone", async () => {
    const sent = installApi({
      "GET /api/v3/projects/31": projectRecord(),
      "POST /api/v3/projects/31/copy": COPY_ACCEPTED,
    });

    const result = await run(
      ["project", "copy", "31", "Demo Copy", "--identifier", "demo-copy"],
      await makeProfile(),
      {},
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([{
      method: "POST",
      path: "/api/v3/projects/31/copy",
      body: { name: "Demo Copy", identifier: "demo-copy", _meta: { sendNotifications: false } },
    }]);
    expect(result.stdout).toBe(
      "Copy of project Demo Child (31) as demo-copy was accepted; OpenProject copies it in the "
        + "background. Run op-cli project get demo-copy later to see it.\n",
    );
  });

  test("--only reads the offered parts and turns every other part off; --notify notifies", async () => {
    const sent = installApi({
      "GET /api/v3/projects/31": projectRecord(),
      "POST /api/v3/projects/31/copy/form": { status: 200, body: COPY_FORM },
      "POST /api/v3/projects/31/copy": COPY_ACCEPTED,
    });

    const result = await run(
      [
        "project", "copy", "31", "Demo Copy", "--identifier", "demo-copy",
        "--only", "members,work_package_attachments", "--notify", "--json",
      ],
      await makeProfile(),
      {},
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(sent[1]).toEqual({
      method: "POST",
      path: "/api/v3/projects/31/copy",
      body: {
        name: "Demo Copy",
        identifier: "demo-copy",
        _meta: {
          copyMembers: true,
          copyVersions: false,
          copyWorkPackageAttachments: true,
          sendNotifications: true,
        },
      },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      source: 31,
      name: "Demo Copy",
      identifier: "demo-copy",
      only: ["members", "work-package-attachments"],
      notify: true,
      jobStatus: "5d4a2c1e-0000-4000-8000-000000000001",
    });
  });

  test("--only with a part the instance does not offer is refused before the copy", async () => {
    const sent = installApi({
      "GET /api/v3/projects/31": projectRecord(),
      "POST /api/v3/projects/31/copy/form": { status: 200, body: COPY_FORM },
    });

    const result = await run(
      ["project", "copy", "31", "Demo Copy", "--identifier", "demo-copy", "--only", "members,wikis"],
      await makeProfile(),
      {},
    );

    expect(sent.map((request) => request.path)).toEqual(["/api/v3/projects/31/copy/form"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      '[USAGE_ERROR] --only "wikis" is not a part this instance copies. '
        + "Parts: members, versions, work-package-attachments.",
    );
  });

  test("an unknown --fields name is refused before any request", async () => {
    installApi({});

    const result = await run(
      ["project", "copy", "31", "Demo Copy", "--identifier", "demo-copy", "--fields", "nosuch"],
      await makeProfile(),
      {},
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nosuch"');
  });

  test("without --identifier exits 1 before any request", async () => {
    installApi({});

    const result = await run(["project", "copy", "31", "Demo Copy"], await makeProfile(), {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("project copy needs an explicit identifier");
  });

  test("a refused copy reports the server's reason", async () => {
    installApi({
      "GET /api/v3/projects/31": projectRecord(),
      "POST /api/v3/projects/31/copy": {
        status: 422,
        body: {
          _type: "Error",
          errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
          message: "Identifier has already been taken.",
          _embedded: { details: { attribute: "identifier" } },
        },
      },
    });

    const result = await run(
      ["project", "copy", "31", "Demo Copy", "--identifier", "demo-child"],
      await makeProfile(),
      {},
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Identifier has already been taken.");
  });
});
