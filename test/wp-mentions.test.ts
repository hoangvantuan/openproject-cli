import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";
import {
  baseMetadata,
  INSTANCE,
  projectVocabulary,
} from "./fixtures/metadata.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

interface MemberFixture {
  readonly membership_id: number;
  readonly user_id: number;
  readonly name: string;
  readonly type: "User" | "Group" | "Placeholder";
  readonly roles: ReadonlyArray<{ readonly id: number; readonly title: string }>;
}

const DEFAULT_MEMBERS: ReadonlyArray<MemberFixture> = [
  { membership_id: 1, user_id: 15, name: "Jane Doe", type: "User", roles: [] },
  { membership_id: 2, user_id: 22, name: "QA & Ops <Team>", type: "Group", roles: [] },
  { membership_id: 3, user_id: 33, name: "External Dev", type: "Placeholder", roles: [] },
];

async function makeRoom(options: {
  readonly project?: number;
  readonly members?: ReadonlyArray<MemberFixture>;
  readonly projectId?: number;
} = {}): Promise<{ env: Record<string, string>; cacheDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "op-cli-wp-mentions-"));
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const configDir = join(root, "config");
  const cacheDir = join(root, "cache");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      active_profile: "default",
      profiles: {
        default: options.project === undefined
          ? { url: INSTANCE }
          : { url: INSTANCE, project: options.project },
      },
    }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  const projectId = options.projectId ?? options.project ?? 13;
  const vocab = {
    ...projectVocabulary({}),
    project_id: projectId,
    members: options.members ?? DEFAULT_MEMBERS,
  };
  const metaDir = join(cacheDir, "default");
  await mkdir(metaDir, { recursive: true });
  await writeFile(
    join(metaDir, "metadata.json"),
    JSON.stringify({
      ...baseMetadata(),
      projectScoped: { [String(projectId)]: vocab },
    }),
  );
  return {
    env: { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: cacheDir },
    cacheDir,
  };
}

function commentResponse(raw: string): Record<string, unknown> {
  return {
    _type: "Activity::Comment",
    id: 501,
    comment: { format: "markdown", raw },
    details: [],
    createdAt: "2026-12-01T07:00:00Z",
    _links: {
      self: { href: "/api/v3/activities/501" },
      user: { href: "/api/v3/users/1", title: "Tuan" },
    },
  };
}

function mockPool(): {
  readonly pool: ReturnType<MockAgent["get"]>;
} {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  cleanups.push(async () => {
    await mockAgent.close();
    setGlobalDispatcher(new Agent());
  });
  return { pool: mockAgent.get(INSTANCE) };
}

function mockProjectRefresh(
  pool: ReturnType<MockAgent["get"]>,
  projectId: number,
  principals: ReadonlyArray<{ readonly id: number; readonly name: string; readonly type?: string }>,
  options: { readonly persist?: boolean } = {},
): void {
  const reply = <T extends { persist: () => T }>(interceptor: T): void => {
    if (options.persist === true) {
      interceptor.persist();
    }
  };
  reply(
    pool
      .intercept({ path: `/api/v3/projects/${String(projectId)}`, method: "GET" })
      .reply(200, { id: projectId, identifier: "web", name: "Web", _links: {} }),
  );
  reply(
    pool
      .intercept({ path: /^\/api\/v3\/memberships\?/, method: "GET" })
      .reply(200, {
        _embedded: {
          elements: principals.map((principal, index) => ({
            id: index + 1,
            _embedded: {
              principal: {
                _type: principal.type ?? "User",
                id: principal.id,
                name: principal.name,
              },
            },
            _links: { roles: [] },
          })),
        },
      }),
  );
  reply(
    pool
      .intercept({ path: new RegExp(`^/api/v3/projects/${String(projectId)}/versions`), method: "GET" })
      .reply(200, { _embedded: { elements: [] } }),
  );
  reply(
    pool
      .intercept({ path: new RegExp(`^/api/v3/projects/${String(projectId)}/categories`), method: "GET" })
      .reply(200, { _embedded: { elements: [] } }),
  );
  reply(
    pool
      .intercept({ path: "/api/v3/time_entries/form", method: "POST" })
      .reply(200, { _embedded: { schema: { activity: { _embedded: { allowedValues: [] } } } } }),
  );
  for (const collection of ["projects", "workspaces"]) {
    for (const resource of ["sprints", "backlog_buckets"]) {
      reply(
        pool
          .intercept({
            path: new RegExp(`^/api/v3/${collection}/${String(projectId)}/${resource}`),
            method: "GET",
          })
          .reply(404, {}),
      );
    }
  }
  reply(
    pool
      .intercept({ path: `/api/v3/projects/${String(projectId)}/types`, method: "GET" })
      .reply(200, { _embedded: { elements: [] } }),
  );
}

describe("wp comment mention resolution", () => {
  test("resolves @{Display Name} for a User and leaves bare @word untouched", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const result = await run(
      [
        "wp",
        "comment",
        "123",
        "Handed over to @{Jane Doe} for testing; cc @someone and dev@example.com",
        "--json",
      ],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([
      {
        comment: {
          raw: 'Handed over to <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention> for testing; cc @someone and dev@example.com',
        },
      },
    ]);
  });

  test("resolves Group by name with HTML escaping and resolves numeric ids for User and Group", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const result = await run(
      [
        "wp",
        "comment",
        "123",
        "Notify @{QA & Ops <Team>}, @{15}, and @{22}",
        "--json",
      ],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([
      {
        comment: {
          raw:
            'Notify <mention class="mention" data-id="22" data-type="group" data-text="@QA &amp; Ops &lt;Team&gt;">@QA &amp; Ops &lt;Team&gt;</mention>, '
            + '<mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>, '
            + 'and <mention class="mention" data-id="22" data-type="group" data-text="@QA &amp; Ops &lt;Team&gt;">@QA &amp; Ops &lt;Team&gt;</mention>',
        },
      },
    ]);
  });

  test("resolves @{me} (case-insensitive) via /api/v3/users/me without needing a project", async () => {
    const { env } = await makeRoom({ project: undefined });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/users/me", method: "GET" })
      .reply(200, { id: 99, name: "Hoàng Văn Tuấn", login: "tuanhv" });
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const result = await run(
      ["wp", "comment", "123", "Ping @{me} and @{ME}", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([
      {
        comment: {
          raw:
            'Ping <mention class="mention" data-id="99" data-type="user" data-text="@Hoàng Văn Tuấn">@Hoàng Văn Tuấn</mention> '
            + 'and <mention class="mention" data-id="99" data-type="user" data-text="@Hoàng Văn Tuấn">@Hoàng Văn Tuấn</mention>',
        },
      },
    ]);
  });

  test("rejects Placeholder members by name and by id with USAGE_ERROR before posting", async () => {
    const { env } = await makeRoom({ project: 13 });
    mockPool();

    for (const token of ["@{External Dev}", "@{33}"]) {
      const result = await run(["wp", "comment", "123", `Ping ${token}`], env, {});
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
      expect(result.stderr).toMatch(/placeholder/i);
    }
  });

  test("rejects ambiguous display names listing candidate ids and types before posting", async () => {
    const { env } = await makeRoom({
      project: 13,
      members: [
        { membership_id: 1, user_id: 15, name: "Minh", type: "User", roles: [] },
        { membership_id: 2, user_id: 42, name: "Minh", type: "Group", roles: [] },
      ],
    });
    mockPool();

    const result = await run(["wp", "comment", "123", "Ping @{Minh}"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
    expect(result.stderr).toContain("15 (User)");
    expect(result.stderr).toContain("42 (Group)");
  });

  test("rejects empty or whitespace-only @{} with USAGE_ERROR before any request", async () => {
    const { env } = await makeRoom({ project: undefined });
    mockPool();

    for (const text of ["Ping @{}", "Ping @{   }"]) {
      const result = await run(["wp", "comment", "123", text], env, {});
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
    }
  });

  test("refreshes project metadata once on a mention miss and resolves the newly fetched member", async () => {
    const { env } = await makeRoom({ project: 13, members: [] });
    const { pool } = mockPool();
    mockProjectRefresh(pool, 13, [{ id: 77, name: "New Member" }]);

    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const result = await run(
      ["wp", "comment", "123", "Welcome @{New Member} and @{77}", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([
      {
        comment: {
          raw:
            'Welcome <mention class="mention" data-id="77" data-type="user" data-text="@New Member">@New Member</mention> '
            + 'and <mention class="mention" data-id="77" data-type="user" data-text="@New Member">@New Member</mention>',
        },
      },
    ]);
  });

  test("rejects unknown name or id after refreshing once with USAGE_ERROR before posting", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    mockProjectRefresh(pool, 13, [{ id: 15, name: "Jane Doe" }], { persist: true });

    const byName = await run(["wp", "comment", "123", "Ping @{Nobody}"], env, {});
    expect(byName.exitCode).toBe(1);
    expect(byName.stderr).toMatch(/^\[USAGE_ERROR\]/);
    expect(byName.stderr).toContain("Jane Doe");

    const byId = await run(["wp", "comment", "123", "Ping @{9999}"], env, {});
    expect(byId.exitCode).toBe(1);
    expect(byId.stderr).toMatch(/^\[USAGE_ERROR\]/);
    expect(byId.stderr).toContain("9999");
  });

  test("skips @{...} inside inline code spans and fenced code blocks while resolving outside", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const body = [
      "Use `@{Nobody}` or `` `@{}` `` for syntax, and ping @{Jane Doe}.",
      "```sh",
      'op-cli wp comment 123 "Hi @{Nobody} and @{} and \\@{Jane Doe}"',
      "```",
      "~~~md",
      "@{Nobody}",
      "~~~",
      "Then notify @{15}.",
    ].join("\n");

    const result = await run(["wp", "comment", "123", body, "--json"], env, {});

    expect(result.exitCode).toBe(0);
    const expected = [
      'Use `@{Nobody}` or `` `@{}` `` for syntax, and ping <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>.',
      "```sh",
      'op-cli wp comment 123 "Hi @{Nobody} and @{} and \\@{Jane Doe}"',
      "```",
      "~~~md",
      "@{Nobody}",
      "~~~",
      'Then notify <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>.',
    ].join("\n");
    expect(sent).toEqual([{ comment: { raw: expected } }]);
  });

  test("unescapes \\@{...} outside code and leaves unclosed @{ as literal text without needing a project", async () => {
    const { env } = await makeRoom({ project: undefined });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const result = await run(
      ["wp", "comment", "123", "Literal \\@{Jane Doe}, \\@{}, and unclosed @{Jane\nDoe}", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(sent).toEqual([
      { comment: { raw: "Literal @{Jane Doe}, @{}, and unclosed @{Jane\nDoe}" } },
    ]);
  });

  test("does not span inline code across blank lines and handles escaped backticks and backslashes", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const body = [
      "Unclosed `backtick in paragraph 1",
      "",
      "Ping @{Jane Doe}, \\`@{15}\\`, and \\\\@{Jane Doe}",
      "",
      "Another `backtick in paragraph 3",
    ].join("\n");

    const result = await run(["wp", "comment", "123", body, "--json"], env, {});

    expect(result.exitCode).toBe(0);
    const tag = '<mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>';
    expect(sent).toEqual([
      {
        comment: {
          raw: [
            "Unclosed `backtick in paragraph 1",
            "",
            `Ping ${tag}, \\\`${tag}\\\`, and \\\\${tag}`,
            "",
            "Another `backtick in paragraph 3",
          ].join("\n"),
        },
      },
    ]);
  });

  test("wp comment infers the work package project lazily when no default project is set", async () => {
    const { env } = await makeRoom({ project: undefined, projectId: 13 });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    // Plain comment: must NOT fetch the work package.
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const plain = await run(["wp", "comment", "123", "Plain text @Jane", "--json"], env, {});
    expect(plain.exitCode).toBe(0);
    expect(sent).toEqual([{ comment: { raw: "Plain text @Jane" } }]);

    // Mention comment: lazily reads the work package to learn project 13.
    pool
      .intercept({ path: "/api/v3/work_packages/123", method: "GET" })
      .reply(200, {
        id: 123,
        subject: "Task",
        _links: { project: { href: "/api/v3/projects/13", title: "Web" } },
      });
    pool
      .intercept({ path: "/api/v3/work_packages/123/activities", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: { raw: string } };
        sent.push(parsed);
        return { statusCode: 201, data: commentResponse(parsed.comment.raw) };
      });

    const mentioned = await run(
      ["wp", "comment", "123", "Hi @{Jane Doe}", "--json"],
      env,
      {},
    );
    expect(mentioned.exitCode).toBe(0);
    expect(sent[1]).toEqual({
      comment: {
        raw: 'Hi <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>',
      },
    });
  });
});

describe("wp comment-edit mention resolution", () => {
  test("resolves mentions using --project override", async () => {
    const { env } = await makeRoom({ project: undefined, projectId: 13 });
    const { pool } = mockPool();
    const patched: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/activities/1480", method: "GET" })
      .reply(200, {
        _type: "Activity::Comment",
        id: 1480,
        comment: { format: "markdown", raw: "old" },
        details: [],
        createdAt: "2026-12-01T07:00:00Z",
        _links: {
          self: { href: "/api/v3/activities/1480" },
          user: { href: "/api/v3/users/1", title: "Tuan" },
        },
      });
    pool
      .intercept({ path: "/api/v3/activities/1480", method: "PATCH" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: string };
        patched.push(parsed);
        return { statusCode: 200, data: commentResponse(parsed.comment) };
      });

    const result = await run(
      ["wp", "comment-edit", "1480", "Updated for @{Jane Doe}", "--project", "13", "--json"],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(patched).toEqual([
      {
        comment:
          'Updated for <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>',
      },
    ]);
  });

  test("infers project from _embedded.workPackage without an extra GET, or falls back to _links.workPackage", async () => {
    const { env } = await makeRoom({ project: undefined, projectId: 13 });
    const { pool } = mockPool();
    const patched: Array<unknown> = [];

    // Case 1: _embedded.workPackage carries project link -> no work package GET.
    pool
      .intercept({ path: "/api/v3/activities/1480", method: "GET" })
      .reply(200, {
        _type: "Activity::Comment",
        id: 1480,
        comment: { format: "markdown", raw: "old" },
        details: [],
        createdAt: "2026-12-01T07:00:00Z",
        _links: {
          self: { href: "/api/v3/activities/1480" },
          workPackage: { href: "/api/v3/work_packages/123" },
          user: { href: "/api/v3/users/1", title: "Tuan" },
        },
        _embedded: {
          workPackage: {
            id: 123,
            _links: { project: { href: "/api/v3/projects/13" } },
          },
        },
      });
    pool
      .intercept({ path: "/api/v3/activities/1480", method: "PATCH" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: string };
        patched.push(parsed);
        return { statusCode: 200, data: commentResponse(parsed.comment) };
      });

    const embedded = await run(
      ["wp", "comment-edit", "1480", "Check @{Jane Doe}", "--json"],
      env,
      {},
    );
    expect(embedded.exitCode).toBe(0);

    // Case 2: _embedded absent -> falls back to GET /api/v3/work_packages/123.
    pool
      .intercept({ path: "/api/v3/activities/1481", method: "GET" })
      .reply(200, {
        _type: "Activity::Comment",
        id: 1481,
        comment: { format: "markdown", raw: "old" },
        details: [],
        createdAt: "2026-12-01T07:00:00Z",
        _links: {
          self: { href: "/api/v3/activities/1481" },
          workPackage: { href: "/api/v3/work_packages/123" },
          user: { href: "/api/v3/users/1", title: "Tuan" },
        },
      });
    pool
      .intercept({ path: "/api/v3/work_packages/123", method: "GET" })
      .reply(200, {
        id: 123,
        _links: { project: { href: "/api/v3/projects/13" } },
      });
    pool
      .intercept({ path: "/api/v3/activities/1481", method: "PATCH" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as { comment: string };
        patched.push(parsed);
        return { statusCode: 200, data: commentResponse(parsed.comment) };
      });

    const fallback = await run(
      ["wp", "comment-edit", "1481", "Check @{15}", "--json"],
      env,
      {},
    );
    expect(fallback.exitCode).toBe(0);
    expect(patched).toEqual([
      {
        comment:
          'Check <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>',
      },
      {
        comment:
          'Check <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>',
      },
    ]);
  });

  test("fails with USAGE_ERROR before patching when mention target is invalid", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    pool
      .intercept({ path: "/api/v3/activities/1480", method: "GET" })
      .reply(200, {
        _type: "Activity::Comment",
        id: 1480,
        comment: { format: "markdown", raw: "old" },
        details: [],
        createdAt: "2026-12-01T07:00:00Z",
        _links: {
          self: { href: "/api/v3/activities/1480" },
          user: { href: "/api/v3/users/1", title: "Tuan" },
        },
      });

    const result = await run(
      ["wp", "comment-edit", "1480", "Ping @{External Dev}"],
      env,
      {},
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
  });

  test("rejects empty @{} in comment-edit locally before any network request", async () => {
    const { env } = await makeRoom({ project: undefined });
    mockPool();

    const result = await run(["wp", "comment-edit", "1480", "Ping @{}"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^\[USAGE_ERROR\]/);
  });
});

describe("wp create and wp update --description mention resolution", () => {
  test("wp create --description resolves mentions before posting", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/work_packages", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as Record<string, unknown>;
        sent.push(parsed);
        return {
          statusCode: 201,
          data: {
            id: 900,
            subject: parsed.subject,
            description: parsed.description,
            lockVersion: 0,
            _links: {
              project: { href: "/api/v3/projects/13", title: "Web" },
              type: { href: "/api/v3/types/2", title: "Task" },
            },
          },
        };
      });

    const result = await run(
      [
        "wp",
        "create",
        "Ship mentions",
        "--description",
        "Owner: @{Jane Doe}, group: @{QA & Ops <Team>}, literal @word",
        "--json",
      ],
      env,
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(sent).toHaveLength(1);
    expect((sent[0] as { description: { raw: string } }).description).toEqual({
      raw:
        'Owner: <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>, '
        + 'group: <mention class="mention" data-id="22" data-type="group" data-text="@QA &amp; Ops &lt;Team&gt;">@QA &amp; Ops &lt;Team&gt;</mention>, '
        + "literal @word",
    });
  });

  test("wp create --stdin resolves description mentions across items and fails invalid items without posting them", async () => {
    const { env } = await makeRoom({ project: 13 });
    const { pool } = mockPool();
    const sent: Array<unknown> = [];
    pool
      .intercept({ path: "/api/v3/users/me", method: "GET" })
      .reply(200, { id: 99, name: "Hoàng Văn Tuấn", login: "tuanhv" });
    pool
      .intercept({ path: "/api/v3/work_packages", method: "POST" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as Record<string, unknown>;
        sent.push(parsed);
        return {
          statusCode: 201,
          data: {
            id: 900 + sent.length,
            subject: parsed.subject,
            description: parsed.description,
            lockVersion: 0,
            _links: { project: { href: "/api/v3/projects/13", title: "Web" } },
          },
        };
      })
      .times(2);

    const stdinItems = JSON.stringify([
      { subject: "First", description: "Ask @{Jane Doe}" },
      { subject: "Bad", description: "Ask @{External Dev}" },
      { subject: "Third", description: "Ask @{me}" },
    ]);

    const result = await run(
      ["wp", "create", "--stdin"],
      env,
      { readStdin: async () => stdinItems },
    );

    expect(result.exitCode).toBe(1);
    expect(sent).toHaveLength(2);
    expect((sent[0] as { description: { raw: string } }).description).toEqual({
      raw: 'Ask <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>',
    });
    expect((sent[1] as { description: { raw: string } }).description).toEqual({
      raw: 'Ask <mention class="mention" data-id="99" data-type="user" data-text="@Hoàng Văn Tuấn">@Hoàng Văn Tuấn</mention>',
    });
    const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ ok: true, id: 901 });
    expect(lines[1]).toMatchObject({ index: 1, ok: false, code: "USAGE_ERROR" });
    expect(lines[2]).toMatchObject({ ok: true, id: 902 });
  });

  test("wp update --description resolves mentions using the work package's project and rejects invalid mentions before patching", async () => {
    const { env } = await makeRoom({ project: undefined, projectId: 13 });
    const { pool } = mockPool();
    const patched: Array<unknown> = [];
    const wpBody = {
      id: 123,
      subject: "Task",
      lockVersion: 3,
      description: { format: "markdown", raw: "old" },
      _links: {
        project: { href: "/api/v3/projects/13", title: "Web" },
        type: { href: "/api/v3/types/2", title: "Task" },
      },
    };
    pool
      .intercept({ path: "/api/v3/work_packages/123", method: "GET" })
      .reply(200, wpBody);
    pool
      .intercept({ path: "/api/v3/work_packages/123", method: "PATCH" })
      .reply((call) => {
        const parsed = JSON.parse(String(call.body ?? "")) as Record<string, unknown>;
        patched.push(parsed);
        return {
          statusCode: 200,
          data: { ...wpBody, lockVersion: 4, description: parsed.description },
        };
      });

    const ok = await run(
      ["wp", "update", "123", "--description", "Handed off to @{Jane Doe}", "--json"],
      env,
      {},
    );
    expect(ok.exitCode).toBe(0);
    expect(patched).toHaveLength(1);
    expect((patched[0] as { description: { raw: string } }).description).toEqual({
      raw: 'Handed off to <mention class="mention" data-id="15" data-type="user" data-text="@Jane Doe">@Jane Doe</mention>',
    });

    // Empty @{} must fail locally with zero HTTP calls (no second GET mocked).
    const bad = await run(
      ["wp", "update", "123", "--description", "Ping @{}"],
      env,
      {},
    );
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toMatch(/^\[USAGE_ERROR\]/);
    expect(patched).toHaveLength(1);
  });
});

describe("mention syntax help text", () => {
  for (const command of ["comment", "comment-edit", "create", "update"]) {
    test(`wp ${command} --help documents @{...} mentions`, async () => {
      const result = await run(["wp", command, "--help"], {}, {});
      expect(result.exitCode).toBe(0);
      const flat = result.stdout.replace(/\s+/g, " ");
      expect(flat).toContain("@{");
    });
  }
});
