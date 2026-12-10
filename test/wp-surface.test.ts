import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";
import { renderTable } from "../src/output/table.js";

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

const INSTANCE = "https://op.example";

interface WriteReply {
  readonly path: string;
  readonly method: "POST" | "DELETE";
  readonly status: number;
  readonly body?: unknown;
}

interface RecordedWrite {
  readonly path: string;
  readonly method: string;
  readonly body: string;
}

/**
 * Installs exactly the endpoints listed. Any other request fails the whole
 * run (net connect disabled), so a green run proves no extra HTTP traffic,
 * including no metadata prefetch behind the scenes.
 */
function installMockApi(options: {
  readonly instanceUrl?: string;
  readonly gets?: Record<string, unknown>;
  readonly writes?: ReadonlyArray<WriteReply>;
}): { agent: MockAgent; writes: Array<RecordedWrite> } {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  const recorded: Array<RecordedWrite> = [];
  const pool = mockAgent.get(options.instanceUrl ?? INSTANCE);
  for (const [path, body] of Object.entries(options.gets ?? {})) {
    pool.intercept({ path, method: "GET" }).reply(200, body).persist();
  }
  for (const write of options.writes ?? []) {
    pool.intercept({ path: write.path, method: write.method }).reply((call) => {
      recorded.push({
        path: write.path,
        method: write.method,
        body: String(call.body ?? ""),
      });
      return { statusCode: write.status, data: write.body ?? {} };
    });
  }
  return { agent: mockAgent, writes: recorded };
}

// A scrubbed work package shaped like a real v3 response: its project and
// type links are what `wp schema` resolves on its own.
function workPackageElement(): Record<string, unknown> {
  return {
    _type: "WorkPackage",
    id: 1520,
    lockVersion: 7,
    subject: "Fix login redirect",
    createdAt: "2026-08-01T09:15:00Z",
    updatedAt: "2026-08-20T14:02:11Z",
    _links: {
      self: { href: "/api/v3/work_packages/1520" },
      project: { href: "/api/v3/projects/13", title: "Operations" },
      type: { href: "/api/v3/types/2", title: "Task" },
      status: { href: "/api/v3/statuses/12", title: "In progress" },
    },
  };
}

function commentActivity(
  id: number,
  raw: string,
  userId: number,
  userName: string,
): Record<string, unknown> {
  return {
    _type: "Activity::Comment",
    id,
    comment: { format: "markdown", raw },
    details: [],
    internal: false,
    createdAt: "2026-08-21T09:30:12Z",
    updatedAt: "2026-08-21T09:30:12Z",
    _links: {
      self: { href: `/api/v3/activities/${String(id)}` },
      workPackage: { href: "/api/v3/work_packages/1520", title: "Fix login redirect" },
      user: { href: `/api/v3/users/${String(userId)}`, title: userName },
    },
  };
}

/**
 * A comment whose author link carries no title, the shape a real
 * OpenProject activities collection returns: only the href is there, so
 * the name has to be resolved.
 */
function authorlessComment(
  id: number,
  raw: string,
  userId: number,
): Record<string, unknown> {
  const activity = commentActivity(id, raw, userId, "unused");
  const links = activity._links as Record<string, unknown>;
  return {
    ...activity,
    _links: { ...links, user: { href: `/api/v3/users/${String(userId)}` } },
  };
}

function principalsPath(ids: ReadonlyArray<number>): string {
  const filters = encodeURIComponent(
    JSON.stringify([{ id: { operator: "=", values: ids.map(String) } }]),
  );
  return `/api/v3/principals?filters=${filters}`;
}

function principal(id: number, name: string): Record<string, unknown> {
  return {
    _type: "User",
    id,
    name,
    _links: { self: { href: `/api/v3/users/${String(id)}` } },
  };
}

function systemActivity(id: number, userName: string): Record<string, unknown> {
  return {
    _type: "Activity",
    id,
    comment: { format: "markdown", raw: "" },
    // The wire shape of an attribute change: the instance pre-spells the
    // sentence, the CLI only joins the raw texts.
    details: [
      {
        format: "custom",
        raw: "Status changed from New to In progress",
        html: "<strong>Status</strong> changed from <i>New</i> to <i>In progress</i>",
      },
      {
        format: "custom",
        raw: "Assignee set to Tuan Ha",
        html: "<strong>Assignee</strong> set to <i>Tuan Ha</i>",
      },
    ],
    internal: false,
    createdAt: "2026-08-20T14:02:11Z",
    updatedAt: "2026-08-20T14:02:11Z",
    _links: {
      self: { href: `/api/v3/activities/${String(id)}` },
      workPackage: { href: "/api/v3/work_packages/1520", title: "Fix login redirect" },
      user: { href: "/api/v3/users/5", title: userName },
    },
  };
}

function relationElement(
  id: number,
  fromId: number,
  fromTitle: string,
  toId: number,
  toTitle: string,
): Record<string, unknown> {
  return {
    _type: "Relation",
    id,
    name: "follows",
    type: "follows",
    reverseType: "precedes",
    lag: 2,
    description: null,
    _links: {
      self: { href: `/api/v3/relations/${String(id)}` },
      from: { href: `/api/v3/work_packages/${String(fromId)}`, title: fromTitle },
      to: { href: `/api/v3/work_packages/${String(toId)}`, title: toTitle },
    },
  };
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

function activitiesPath(extra = ""): string {
  return `/api/v3/work_packages/1520/activities${extra}`;
}

function involvedFilters(id: number): unknown {
  return [{ involved: { operator: "=", values: [id] } }];
}

function relationsPath(id: number, extra = ""): string {
  return (
    `/api/v3/relations?filters=${encodeURIComponent(JSON.stringify(involvedFilters(id)))}${extra}`
  );
}

async function runWp(
  configDir: string,
  cacheDir: string,
  args: ReadonlyArray<string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return run(
    ["wp", ...args],
    { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
    {},
  );
}

describe("wp comments", () => {
  test("renders comment activities as a table and drops other activity kinds", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-table-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(2, [
          systemActivity(1479, "Tuan Ha"),
          commentActivity(1480, "Looks fixed on staging.", 9, "Linh Nguyen"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["comments", "1520"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      renderTable(
        ["ID", "AUTHOR", "COMMENT", "INTERNAL", "CREATED"],
        [
          ["1480", "Linh Nguyen", "Looks fixed on staging.", "false", "2026-08-21T09:30:12Z"],
        ],
      ),
    );
  });

  test("shows an INTERNAL column that marks internal comments", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-internal-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(2, [
          commentActivity(1480, "Looks fixed on staging.", 9, "Linh Nguyen"),
          { ...commentActivity(1481, "Ping the client first.", 9, "Linh Nguyen"), internal: true },
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["comments", "1520"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      renderTable(
        ["ID", "AUTHOR", "COMMENT", "INTERNAL", "CREATED"],
        [
          ["1480", "Linh Nguyen", "Looks fixed on staging.", "false", "2026-08-21T09:30:12Z"],
          ["1481", "Linh Nguyen", "Ping the client first.", "true", "2026-08-21T09:30:12Z"],
        ],
      ),
    );
  });

  test("--json emits a flat array of the derived rows", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-json-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(1, [
          commentActivity(1480, "Looks fixed on staging.", 9, "Linh Nguyen"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["comments", "1520", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      {
        id: 1480,
        kind: "Comment",
        user: { id: 9, name: "Linh Nguyen" },
        comment: "Looks fixed on staging.",
        internal: false,
        details: "",
        createdAt: "2026-08-21T09:30:12Z",
      },
    ]);
  });

  test("a truncated page says so on stderr and keeps exit 0", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-truncated-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(340, [
          commentActivity(1480, "First.", 9, "Linh Nguyen"),
          commentActivity(1481, "Second.", 9, "Linh Nguyen"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["comments", "1520"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      "Showing 2 of 340 records. Pass --all to fetch every result.\n",
    );
  });

  test("--limit sizes the requested page", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-limit-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=5")]: halCollection(340, [
          commentActivity(1480, "First.", 9, "Linh Nguyen"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["comments", "1520", "--limit", "5"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Showing 1 of 340 records.");
  });

  test("--all consumes every page and streams NDJSON under --json", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-all-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        "/api/v3/": {},
        [activitiesPath("?pageSize=100")]: halCollection(
          2,
          [commentActivity(1480, "First.", 9, "Linh Nguyen")],
          activitiesPath("?offset=2&pageSize=100"),
        ),
        [activitiesPath("?offset=2&pageSize=100")]: halCollection(2, [
          commentActivity(1481, "Second.", 9, "Linh Nguyen"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, [
      "comments",
      "1520",
      "--all",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ id: 1480 });
    expect(JSON.parse(lines[1] as string)).toMatchObject({ id: 1481 });
  });

  test("--fields picks the same named columns in both shapes", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-fields-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(1, [
          commentActivity(1480, "Looks fixed on staging.", 9, "Linh Nguyen"),
        ]),
      },
    });

    const table = await runWp(configDir, cacheDir, [
      "comments",
      "1520",
      "--fields",
      "id,comment",
    ]);
    const json = await runWp(configDir, cacheDir, [
      "comments",
      "1520",
      "--fields",
      "id,comment",
      "--json",
    ]);

    expect(table.exitCode).toBe(0);
    expect(table.stdout).toBe(
      renderTable(["ID", "COMMENT"], [["1480", "Looks fixed on staging."]]),
    );
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual([
      { id: 1480, comment: "Looks fixed on staging." },
    ]);
  });

  test("an unknown --fields column exits 1 with a hint", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-badfield-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({ gets: {} });

    const result = await runWp(configDir, cacheDir, [
      "comments",
      "1520",
      "--fields",
      "autho",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "autho" is not a column.');
  });

  test("an author the API only links is resolved to a name", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-author-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(2, [
          authorlessComment(1480, "First.", 9),
          authorlessComment(1481, "Second.", 9),
        ]),
        [principalsPath([9])]: halCollection(1, [principal(9, "Linh Nguyen")]),
      },
    });

    const table = await runWp(configDir, cacheDir, ["comments", "1520"]);

    expect(table.exitCode).toBe(0);
    expect(table.stderr).toBe("");
    expect(table.stdout).toBe(
      renderTable(
        ["ID", "AUTHOR", "COMMENT", "INTERNAL", "CREATED"],
        [
          ["1480", "Linh Nguyen", "First.", "false", "2026-08-21T09:30:12Z"],
          ["1481", "Linh Nguyen", "Second.", "false", "2026-08-21T09:30:12Z"],
        ],
      ),
    );
  });

  test("an author the instance will not name stays its id, not an error", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-author-hidden-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(1, [
          authorlessComment(1480, "First.", 9),
        ]),
        [principalsPath([9])]: halCollection(0, []),
      },
    });

    const result = await runWp(configDir, cacheDir, ["comments", "1520"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      renderTable(
        ["ID", "AUTHOR", "COMMENT", "INTERNAL", "CREATED"],
        [["1480", "9", "First.", "false", "2026-08-21T09:30:12Z"]],
      ),
    );
  });

  test("a reference that is not all digits is refused before any traffic", async () => {
    const root = await makeTempRoom("op-cli-wp-comments-nonnumeric-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({ gets: {} });

    const result = await runWp(configDir, cacheDir, ["comments", "Fix login"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
  });
});

describe("wp history", () => {
  test("lists every activity kind with a KIND column", async () => {
    const root = await makeTempRoom("op-cli-wp-history-table-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(2, [
          systemActivity(1479, "Tuan Ha"),
          commentActivity(1480, "Looks fixed on staging.", 9, "Linh Nguyen"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["history", "1520"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      renderTable(
        ["ID", "KIND", "AUTHOR", "COMMENT", "DETAILS", "CREATED"],
        [
          [
            "1479",
            "Activity",
            "Tuan Ha",
            "",
            "Status changed from New to In progress; Assignee set to Tuan Ha",
            "2026-08-20T14:02:11Z",
          ],
          ["1480", "Comment", "Linh Nguyen", "Looks fixed on staging.", "", "2026-08-21T09:30:12Z"],
        ],
      ),
    );
  });

  test("--fields picks the details column in both shapes", async () => {
    const root = await makeTempRoom("op-cli-wp-history-fields-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(1, [
          systemActivity(1479, "Tuan Ha"),
        ]),
      },
    });

    const table = await runWp(configDir, cacheDir, [
      "history",
      "1520",
      "--fields",
      "id,details",
    ]);
    const json = await runWp(configDir, cacheDir, [
      "history",
      "1520",
      "--fields",
      "id,details",
      "--json",
    ]);

    expect(table.exitCode).toBe(0);
    expect(table.stdout).toBe(
      renderTable([
        "ID", "DETAILS",
      ], [[
        "1479", "Status changed from New to In progress; Assignee set to Tuan Ha",
      ]]),
    );
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual([
      { id: 1479, details: "Status changed from New to In progress; Assignee set to Tuan Ha" },
    ]);
  });

});

describe("wp relations", () => {
  test("lists the relations of one work package via the involved filter", async () => {
    const root = await makeTempRoom("op-cli-wp-relations-table-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [relationsPath(1520, "&pageSize=100")]: halCollection(1, [
          relationElement(650, 1520, "Fix login redirect", 1401, "Ship 0.1"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["relations", "1520"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      renderTable(
        ["ID", "TYPE", "FROM", "TO", "LAG", "DESCRIPTION"],
        [["650", "follows", "Fix login redirect", "Ship 0.1", "2", ""]],
      ),
    );
  });

  test("--json carries the typed relation fields and both ends", async () => {
    const root = await makeTempRoom("op-cli-wp-relations-json-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: {
        [relationsPath(1520, "&pageSize=100")]: halCollection(1, [
          relationElement(650, 1520, "Fix login redirect", 1401, "Ship 0.1"),
        ]),
      },
    });

    const result = await runWp(configDir, cacheDir, ["relations", "1520", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      {
        id: 650,
        type: "follows",
        reverseType: "precedes",
        lag: 2,
        description: null,
        from: { id: 1520, name: "Fix login redirect" },
        to: { id: 1401, name: "Ship 0.1" },
      },
    ]);
  });
});

describe("wp comment", () => {
  test("posts the comment raw text and renders the created activity", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-post-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: commentActivity(1480, "Deployed to staging.", 9, "Linh Nguyen"),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "Deployed to staging.",
    ]);

    expect(result.exitCode).toBe(0);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]?.body ?? "{}")).toEqual({
      comment: { raw: "Deployed to staging." },
    });
    expect(result.stdout).toBe(
      renderTable(
        ["FIELD", "VALUE"],
        [
          ["id", "1480"],
          ["createdAt", "2026-08-21T09:30:12Z"],
          ["kind", "Comment"],
          ["user", "Linh Nguyen"],
          ["comment", "Deployed to staging."],
          ["internal", "false"],
          ["details", ""],
        ],
      ),
    );
  });

  test("--json emits the flat created activity", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-json-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: commentActivity(1480, "Deployed to staging.", 9, "Linh Nguyen"),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "Deployed to staging.",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1480,
      createdAt: "2026-08-21T09:30:12Z",
      kind: "Comment",
      user: { id: 9, name: "Linh Nguyen" },
      comment: "Deployed to staging.",
      internal: false,
      details: "",
    });
  });

  test("an unknown --fields column is refused before the comment is written", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-badfield-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: commentActivity(1480, "Deployed to staging.", 9, "Linh Nguyen"),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "Deployed to staging.",
      "--fields",
      "id,note",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "note" is not a column.');
    // The point of the ticket: a rejected flag must not leave a comment
    // behind, or a caller who fixes the flag and retries posts twice.
    expect(writes).toHaveLength(0);
  });

  test("--fields names the same columns wp comments does", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-fields-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: commentActivity(1480, "Deployed to staging.", 9, "Linh Nguyen"),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "Deployed to staging.",
      "--fields",
      "id,comment",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1480,
      comment: "Deployed to staging.",
    });
  });

  test("the created comment's author is named, not left as an id", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-author-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: { [principalsPath([9])]: halCollection(1, [principal(9, "Linh Nguyen")]) },
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: authorlessComment(1480, "Deployed to staging.", 9),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "Deployed to staging.",
      "--fields",
      "user",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      user: { id: 9, name: "Linh Nguyen" },
    });
  });

  test("a missing work package exits 4", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-missing-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    cleanups.push(async () => {
      await mockAgent.close();
      setGlobalDispatcher(new Agent());
    });
    mockAgent
      .get(INSTANCE)
      .intercept({ path: "/api/v3/work_packages/999999/activities", method: "POST" })
      .reply(404, { _type: "Error", message: "WorkPackage 999999 does not exist." });

    const result = await runWp(configDir, cacheDir, ["comment", "999999", "hello"]);

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toMatch(/^\[NOT_FOUND\]/);
  });

  test("--internal posts the flag alongside the raw text", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-internal-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: { ...commentActivity(1482, "Ping the client first.", 9, "Linh Nguyen"), internal: true },
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "Ping the client first.",
      "--internal",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(writes[0]?.body ?? "{}")).toEqual({
      comment: { raw: "Ping the client first." },
      internal: true,
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 1482, internal: true });
  });

  // #114: an instance that does not offer internal comments is told so
  // before anything is written (it would otherwise store a public one).
  // fixture: live-capture 2026-12-10 (get_configuration), trimmed.
  test("--internal is FEATURE_UNAVAILABLE before writing when the instance lacks internal comments", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-no-internal-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      gets: {
        "/api/v3/configuration": {
          _type: "Configuration",
          availableFeatures: ["baseline_comparison", "work_package_sharing"],
        },
      },
      writes: [{ path: activitiesPath(), method: "POST", status: 201, body: commentActivity(1486, "x", 9, "Linh Nguyen") }],
    });

    const result = await runWp(configDir, cacheDir, ["comment", "1520", "Secret note.", "--internal"]);

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toMatch(
      /^\[FEATURE_UNAVAILABLE\] The instance does not offer Internal comments: \/api\/v3\/configuration does not list internal_comments; nothing was posted\./,
    );
    expect(result.stderr).toContain("Internal comments is Enterprise only");
    expect(writes).toEqual([]);
  });

  test("--internal posts when the instance offers internal comments", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-offered-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      gets: {
        "/api/v3/configuration": { _type: "Configuration", availableFeatures: ["internal_comments"] },
      },
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 201,
          body: { ...commentActivity(1487, "Secret note.", 9, "Linh Nguyen"), internal: true },
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, ["comment", "1520", "Secret note.", "--internal"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(writes).toHaveLength(1);
  });

  // An instance that predates internal comments ignores the key and
  // stores a public comment: say so, but the POST succeeded (exit 0) and
  // the record still reports what was stored (roundup review S2).
  test("--internal warns when the instance stored the comment as public", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-public-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: commentActivity(1484, "Ping the client first.", 9, "Linh Nguyen"),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "Ping the client first.",
      "--internal",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toMatch(/^warning: .*stored the comment as public/);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: 1484, internal: false });
  });

  test("--internal stored as internal prints no warning", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-quiet-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 201,
          body: { ...commentActivity(1485, "Quiet.", 9, "Linh Nguyen"), internal: true },
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, ["comment", "1520", "Quiet.", "--internal"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("without --internal the payload carries no internal key", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-public-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 200,
          body: commentActivity(1483, "Deployed.", 9, "Linh Nguyen"),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, ["comment", "1520", "Deployed."]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(writes[0]?.body ?? "{}")).toEqual({
      comment: { raw: "Deployed." },
    });
  });

  test("a server refusal of an internal comment surfaces its message", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-refused-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 403,
          body: { message: "You are not allowed to add internal comments." },
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "secret",
      "--internal",
    ]);

    expect(result.exitCode).toBe(8);
    expect(result.stderr).toMatch(/^\[PERMISSION_DENIED\]/);
    expect(result.stderr).toMatch(/internal comments/);
  });

  // The server answers 422 (not 403) when the feature is off for the
  // project; its explanation must reach the caller (roundup review S1).
  test("a 422 on an internal comment surfaces the server's message", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-422-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        {
          path: activitiesPath(),
          method: "POST",
          status: 422,
          body: { message: "Internal comments are disabled for this project." },
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "comment",
      "1520",
      "secret",
      "--internal",
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/^\[API_ERROR\]/);
    expect(result.stderr).toContain("Internal comments are disabled for this project.");
  });

  test("a 5xx on a comment is the unknown-state NETWORK_ERROR, never a retry", async () => {
    const root = await makeTempRoom("op-cli-wp-comment-500-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      writes: [
        { path: activitiesPath(), method: "POST", status: 500, body: {} },
      ],
    });

    const result = await runWp(configDir, cacheDir, ["comment", "1520", "hello"]);

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toMatch(/^\[NETWORK_ERROR\]/);
    expect(result.stderr).toContain("unknown");
  });
});

/**
 * The class of bug behind #30: a column declared a `field` the row it
 * renders never carries, so the table read an absent key and `--fields`
 * refused the very name the table used. The declaration is visible from
 * outside (an unknown --fields lists every valid name), so one loop can
 * hold every listing to it.
 */
describe("column declarations match the rows they render", () => {
  function declaredFields(stderr: string): Array<string> {
    const match = /closest first: ([^.]*)\./.exec(stderr);
    expect(match).not.toBeNull();
    return (match?.[1] ?? "").split(",").map((name) => name.trim());
  }

  const listings = [
    {
      name: "comments",
      args: ["comments", "1520"],
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(1, [
          commentActivity(1480, "Looks fixed on staging.", 9, "Linh Nguyen"),
        ]),
      },
    },
    {
      name: "history",
      args: ["history", "1520"],
      gets: {
        [activitiesPath("?pageSize=100")]: halCollection(1, [
          commentActivity(1480, "Looks fixed on staging.", 9, "Linh Nguyen"),
        ]),
      },
    },
    {
      name: "relations",
      args: ["relations", "1520"],
      gets: {
        [relationsPath(1520, "&pageSize=100")]: halCollection(1, [
          relationElement(650, 1520, "Fix login redirect", 1401, "Ship 0.1"),
        ]),
      },
    },
  ] as const;

  for (const listing of listings) {
    test(`every column wp ${listing.name} declares exists on its row`, async () => {
      const root = await makeTempRoom(`op-cli-wp-cols-${listing.name}-`);
      const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
      installMockApi({ gets: listing.gets });

      const refused = await runWp(configDir, cacheDir, [
        ...listing.args,
        "--fields",
        "__no_such_column__",
      ]);
      const listed = await runWp(configDir, cacheDir, [...listing.args, "--json"]);

      expect(refused.exitCode).toBe(1);
      expect(listed.exitCode).toBe(0);
      const rows = JSON.parse(listed.stdout) as Array<Record<string, unknown>>;
      const keys = Object.keys(rows[0] ?? {});
      expect(keys.length).toBeGreaterThan(0);
      for (const field of declaredFields(refused.stderr)) {
        expect(keys).toContain(field);
      }
    });
  }
});

describe("wp relate", () => {
  test("creates a relation by type name and renders it", async () => {
    const root = await makeTempRoom("op-cli-wp-relate-post-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      writes: [
        {
          path: "/api/v3/work_packages/1520/relations",
          method: "POST",
          status: 200,
          body: relationElement(650, 1520, "Fix login redirect", 1401, "Ship 0.1"),
        },
      ],
    });

    const result = await runWp(configDir, cacheDir, [
      "relate",
      "1520",
      "1401",
      "--type",
      "Follows",
    ]);

    expect(result.exitCode).toBe(0);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]?.body ?? "{}")).toEqual({
      type: "follows",
      _links: { to: { href: "/api/v3/work_packages/1401" } },
    });
    expect(result.stdout).toBe(
      renderTable(
        ["FIELD", "VALUE"],
        [
          ["id", "650"],
          ["type", "follows"],
          ["name", "follows"],
          ["reverseType", "precedes"],
          ["lag", "2"],
          ["description", ""],
          ["from", "Fix login redirect"],
          ["to", "Ship 0.1"],
        ],
      ),
    );
  });

  test("an unknown relation type is refused with every valid value", async () => {
    const root = await makeTempRoom("op-cli-wp-relate-badtype-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({ gets: {} });

    const result = await runWp(configDir, cacheDir, [
      "relate",
      "1520",
      "1401",
      "--type",
      "siblings",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
    for (const valid of ["relates", "follows", "blocks", "requires"]) {
      expect(result.stderr).toContain(valid);
    }
  });
});

describe("wp unrelate", () => {
  test("a wrong --fields column refuses before any traffic and deletes nothing", async () => {
    const root = await makeTempRoom("op-cli-wp-unrelate-badfield-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({ gets: {}, writes: [] });

    const result = await runWp(configDir, cacheDir, [
      "unrelate",
      "1520",
      "1401",
      "--fields",
      "typo",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "typo" is not a column.');
    expect(writes).toHaveLength(0);
  });

  test("without --yes exits 10, previews the relations, and deletes nothing", async () => {
    const root = await makeTempRoom("op-cli-wp-unrelate-guard-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      gets: {
        [relationsPath(1520, "&pageSize=100")]: halCollection(2, [
          relationElement(650, 1520, "Fix login redirect", 1401, "Ship 0.1"),
          relationElement(651, 1520, "Fix login redirect", 1500, "Other task"),
        ]),
      },
      writes: [{ path: "/api/v3/relations/650", method: "DELETE", status: 204 }],
    });

    const result = await runWp(configDir, cacheDir, ["unrelate", "1520", "1401"]);

    expect(result.exitCode).toBe(10);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "[CONFIRMATION_REQUIRED] wp unrelate refuses to remove every relation between work"
        + " packages 1520 and 1401 without confirmation. Found 1 relation: 650 (follows)."
        + " Hint: repeat the command with --yes to confirm.\n",
    );
    expect(writes).toHaveLength(0);
  });

  test("with --yes finds the relation between two work packages and deletes it", async () => {
    const root = await makeTempRoom("op-cli-wp-unrelate-delete-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      gets: {
        [relationsPath(1520, "&pageSize=100")]: halCollection(2, [
          relationElement(650, 1520, "Fix login redirect", 1401, "Ship 0.1"),
          relationElement(651, 1520, "Fix login redirect", 1500, "Other task"),
        ]),
      },
      writes: [{ path: "/api/v3/relations/650", method: "DELETE", status: 204 }],
    });

    const result = await runWp(configDir, cacheDir, ["unrelate", "1520", "1401", "--yes"]);

    expect(result.exitCode).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ path: "/api/v3/relations/650", method: "DELETE" });
    expect(result.stdout).toBe(
      renderTable(
        ["FIELD", "VALUE"],
        [
          ["id", "650"],
          ["type", "follows"],
          ["reverseType", "precedes"],
          ["lag", "2"],
          ["description", ""],
          ["from", "Fix login redirect"],
          ["to", "Ship 0.1"],
        ],
      ),
    );
  });

  test("matches regardless of which end each work package sits on", async () => {
    const root = await makeTempRoom("op-cli-wp-unrelate-reverse-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const { writes } = installMockApi({
      gets: {
        [relationsPath(1520, "&pageSize=100")]: halCollection(1, [
          relationElement(650, 1401, "Ship 0.1", 1520, "Fix login redirect"),
        ]),
      },
      writes: [{ path: "/api/v3/relations/650", method: "DELETE", status: 204 }],
    });

    const result = await runWp(configDir, cacheDir, ["unrelate", "1520", "1401", "--yes"]);

    expect(result.exitCode).toBe(0);
    expect(writes).toHaveLength(1);
  });

  test("no relation between the two work packages exits 4", async () => {
    const root = await makeTempRoom("op-cli-wp-unrelate-missing-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    installMockApi({
      gets: { [relationsPath(1520, "&pageSize=100")]: halCollection(0, []) },
    });

    const result = await runWp(configDir, cacheDir, ["unrelate", "1520", "1401"]);

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toMatch(/^\[NOT_FOUND\]/);
    expect(result.stderr).toContain("1401");
  });
});

describe("wp schema", () => {
  function schemaFixture(): Record<string, unknown> {
    return {
      _type: "Schema",
      id: { name: "ID", type: "Integer", required: true, writable: false },
      subject: { name: "Subject", type: "String", required: true, writable: true },
      status: { name: "Status", type: "Status", required: true, writable: true },
      estimatedHours: {
        name: "Estimated hours",
        type: "Float",
        required: false,
        writable: true,
      },
      createdAt: { name: "Created on", type: "DateTime", required: true, writable: false },
      _links: { self: { href: "/api/v3/work_packages/schemas/13-2" } },
    };
  }

  function installSchemaRoom(prefix: string): Promise<{
    configDir: string;
    cacheDir: string;
  }> {
    return (async () => {
      const room = await writeSingleProfile(await makeTempRoom(prefix), INSTANCE);
      installMockApi({
        gets: {
          "/api/v3/work_packages/1520": workPackageElement(),
          "/api/v3/work_packages/schemas/13-2": schemaFixture(),
        },
      });
      return room;
    })();
  }

  test("resolves project and type of the work package on its own", async () => {
    const { configDir, cacheDir } = await installSchemaRoom("op-cli-wp-schema-table-");

    const result = await runWp(configDir, cacheDir, ["schema", "1520"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      renderTable(
        ["FIELD", "NAME", "TYPE", "REQUIRED", "WRITABLE"],
        [
          ["id", "ID", "Integer", "true", "false"],
          ["subject", "Subject", "String", "true", "true"],
          ["status", "Status", "Status", "true", "true"],
          ["estimatedHours", "Estimated hours", "Float", "false", "true"],
          ["createdAt", "Created on", "DateTime", "true", "false"],
        ],
      ),
    );
  });

  test("--json emits one flat record per available field", async () => {
    const { configDir, cacheDir } = await installSchemaRoom("op-cli-wp-schema-json-");

    const result = await runWp(configDir, cacheDir, ["schema", "1520", "--json"]);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(5);
    expect(parsed[0]).toEqual({
      field: "id",
      name: "ID",
      type: "Integer",
      required: true,
      writable: false,
    });
  });


  test("--fields picks the same named columns in the table", async () => {
    const { configDir, cacheDir } = await installSchemaRoom("op-cli-wp-schema-fields-");

    const result = await runWp(configDir, cacheDir, [
      "schema",
      "1520",
      "--fields",
      "field,writable",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      renderTable(
        ["FIELD", "WRITABLE"],
        [
          ["id", "false"],
          ["subject", "true"],
          ["status", "true"],
          ["estimatedHours", "true"],
          ["createdAt", "false"],
        ],
      ),
    );
  });

  test("a schema that does not exist for the resolved pair exits 4", async () => {
    const root = await makeTempRoom("op-cli-wp-schema-missing-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    cleanups.push(async () => {
      await mockAgent.close();
      setGlobalDispatcher(new Agent());
    });
    const pool = mockAgent.get(INSTANCE);
    pool.intercept({ path: "/api/v3/work_packages/1520", method: "GET" })
      .reply(200, workPackageElement());
    pool.intercept({ path: "/api/v3/work_packages/schemas/13-2", method: "GET" })
      .reply(404, { _type: "Error", message: "The specified schema does not exist." });

    const result = await runWp(configDir, cacheDir, ["schema", "1520"]);

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toMatch(/^\[NOT_FOUND\]/);
  });
});

describe("wp surface registration", () => {
  test("all seven commands are registered on the wp group", async () => {
    const root = await makeTempRoom("op-cli-wp-surface-help-");
    const { configDir, cacheDir } = await writeSingleProfile(root, INSTANCE);

    const result = await run(
      ["wp", "--help"],
      { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
      {},
    );

    expect(result.exitCode).toBe(0);
    for (const name of [
      "comment",
      "comments",
      "history",
      "relations",
      "relate",
      "unrelate",
      "schema",
    ]) {
      expect(result.stdout).toContain(name);
    }
  });
});
