import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

const INSTANCE_URL = "https://openproject.example";

let root: string;
let env: Record<string, string>;
let mockAgent: MockAgent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-wp-repository-"));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      profiles: { default: { url: INSTANCE_URL } },
    }),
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

const pool = (): ReturnType<MockAgent["get"]> => mockAgent.get(INSTANCE_URL);

function collection(elements: unknown[], total = elements.length): Record<string, unknown> {
  return { _type: "Collection", total, count: elements.length, _embedded: { elements } };
}

const PROVIDER_AUTHOR = { name: "Alice Example", username: "alice", avatarUrl: "https://git.example/a.png" };

// fixture: spec-example (list_work_package_revisions)
const REVISION = {
  _type: "Revision",
  _links: {
    self: { href: "/api/v3/revisions/13" },
    project: { href: "/api/v3/projects/1", title: "A Test Project" },
    author: { href: "/api/v3/users/1", title: "Alice Example - alice" },
    showRevision: { href: "/projects/identifier/repository/revision/11f4b07" },
  },
  id: 13,
  identifier: "11f4b07dff4f4ce9548a52b7d002daca7cd63ec6",
  formattedIdentifier: "11f4b07",
  authorName: "Alice Example",
  message: {
    format: "plain",
    raw: "This revision provides new features\n\nAn elaborate description",
    html: "<p>This revision provides new features<br/><br/>An elaborate description</p>",
  },
  createdAt: "2015-07-21T13:36:59.201Z",
};

// fixture: spec-example (list_work_package_repository_branches)
const BRANCH = {
  _type: "RepositoryBranch",
  _links: {
    self: { href: "/api/v3/repository_branches/1", title: "bug/1234-crash-when-saving" },
    workPackage: { href: "/api/v3/work_packages/1234", title: "Crash when saving" },
  },
  id: 1,
  name: "bug/1234-crash-when-saving",
  projectName: "my-group/my-project",
  webUrl: "https://git.example/my-group/my-project/-/tree/bug/1234-crash-when-saving",
  author: PROVIDER_AUTHOR,
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
};

// fixture: spec-example (list_work_package_repository_commits)
const COMMIT = {
  _type: "RepositoryCommit",
  _links: { self: { href: "/api/v3/repository_commits/1", title: "Fix crash when saving" } },
  id: 1,
  sha: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
  message: { format: "plain", raw: "Fix crash when saving\n\nOP#1234", html: "<p>Fix crash when saving</p><p>OP#1234</p>" },
  authorName: "Alice Example",
  authoredAt: "2026-10-01T12:00:00.000Z",
  projectName: "my-group/my-project",
  webUrl: "https://git.example/my-group/my-project/-/commit/0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
  author: PROVIDER_AUTHOR,
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
};

// fixture: spec-example (list_work_package_repository_issues)
const ISSUE = {
  _type: "RepositoryIssue",
  _links: { self: { href: "/api/v3/repository_issues/1", title: "Crash when saving" } },
  id: 1,
  displayId: "42",
  title: "Crash when saving",
  description: { format: "markdown", raw: "Steps to reproduce...", html: "<p>Steps to reproduce...</p>" },
  state: "opened",
  labels: [{ title: "bug", color: "#d9534f" }],
  projectName: "my-group/my-project",
  webUrl: "https://git.example/my-group/my-project/-/issues/42",
  author: PROVIDER_AUTHOR,
  externalUpdatedAt: "2026-10-01T12:00:00.000Z",
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
};

// fixture: spec-example (list_work_package_repository_merge_requests)
const MERGE_REQUEST = {
  _type: "RepositoryMergeRequest",
  _links: {
    self: { href: "/api/v3/repository_merge_requests/1", title: "Fix crash when saving" },
    pipelines: { href: "/api/v3/repository_merge_requests/1/repository_pipelines" },
    latestPipeline: { href: "/api/v3/repository_pipelines/99", title: "success" },
  },
  id: 1,
  displayId: "7",
  title: "Fix crash when saving",
  description: { format: "markdown", raw: "Fixes OP#1234", html: "<p>Fixes OP#1234</p>" },
  state: "merged",
  labels: [],
  projectName: "my-group/my-project",
  webUrl: "https://git.example/my-group/my-project/-/merge_requests/7",
  author: PROVIDER_AUTHOR,
  externalUpdatedAt: "2026-10-01T12:00:00.000Z",
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
};

describe("wp revisions", () => {
  test("lists identifier, author, the message's first line and date", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/revisions?pageSize=100", method: "GET" })
      .reply(200, collection([REVISION]));

    const result = await run(["wp", "revisions", "42"], env, {});

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    for (const cell of ["ID", "IDENTIFIER", "AUTHOR", "MESSAGE", "CREATED",
      "11f4b07", "Alice Example", "This revision provides new features"]) {
      expect(result.stdout).toContain(cell);
    }
    expect(result.stdout).not.toContain("An elaborate description");
  });

  test("--json carries the full message as text", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/revisions?pageSize=100", method: "GET" })
      .reply(200, collection([REVISION]));

    const result = await run(["wp", "revisions", "42", "--json"], env, {});

    expect(JSON.parse(result.stdout)).toMatchObject([{
      id: 13,
      formattedIdentifier: "11f4b07",
      message: "This revision provides new features\n\nAn elaborate description",
      summary: "This revision provides new features",
      project: { id: 1, name: "A Test Project" },
    }]);
  });

  // fixture: live-capture 2026-12-10 (list_work_package_revisions): no repository.
  test("an empty list (no repository) is not an error", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/revisions?pageSize=100", method: "GET" })
      .reply(200, {
        _type: "Collection",
        total: 0,
        count: 0,
        _embedded: { elements: [] },
        _links: { self: { href: "/api/v3/work_packages/42/revisions" } },
      });

    const result = await run(["wp", "revisions", "42", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
  });
});

describe("wp repository-*", () => {
  test("repository-branches lists name, project, URL and update time", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/repository_branches?pageSize=100", method: "GET" })
      .reply(200, collection([BRANCH]));

    const result = await run(["wp", "repository-branches", "42"], env, {});

    expect(result.exitCode).toBe(0);
    for (const cell of ["NAME", "PROJECT", "URL", "UPDATED", "bug/1234-crash-when-saving",
      "my-group/my-project"]) {
      expect(result.stdout).toContain(cell);
    }
  });

  test("repository-commits lists sha, first message line, author and time", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/repository_commits?pageSize=100", method: "GET" })
      .reply(200, collection([COMMIT]));

    const result = await run(["wp", "repository-commits", "42"], env, {});

    expect(result.exitCode).toBe(0);
    for (const cell of ["SHA", "MESSAGE", "AUTHOR", "AUTHORED",
      "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", "Fix crash when saving", "Alice Example"]) {
      expect(result.stdout).toContain(cell);
    }
    expect(result.stdout).not.toContain("OP#1234");
  });

  test("repository-issues --json keeps the provider author and the description as text", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/repository_issues?pageSize=100", method: "GET" })
      .reply(200, collection([ISSUE]));

    const result = await run(["wp", "repository-issues", "42", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject([{
      id: 1,
      displayId: "42",
      title: "Crash when saving",
      state: "opened",
      description: "Steps to reproduce...",
      author: { name: "Alice Example", username: "alice" },
    }]);
  });

  test("repository-merge-requests lists display id, title, state, project and URL", async () => {
    pool().intercept({
      path: "/api/v3/work_packages/42/repository_merge_requests?pageSize=100",
      method: "GET",
    }).reply(200, collection([MERGE_REQUEST], 3));

    const result = await run(["wp", "repository-merge-requests", "42"], env, {});

    expect(result.exitCode).toBe(0);
    for (const cell of ["DISPLAY ID", "TITLE", "STATE", "PROJECT", "URL", "7", "merged",
      "Fix crash when saving"]) {
      expect(result.stdout).toContain(cell);
    }
    expect(result.stderr).toContain("Showing 1 of 3 records");
  });

  // fixture: live-capture 2026-12-10 (list_work_package_repository_branches):
  // a work package with nothing linked.
  test("an empty collection prints the header only", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/repository_branches?pageSize=100", method: "GET" })
      .reply(200, {
        _type: "Collection",
        total: 0,
        count: 0,
        pageSize: 100,
        offset: 1,
        _embedded: { elements: [] },
        _links: {
          self: { href: "/api/v3/work_packages/42/repository_branches?filters=%5B%5D&offset=1&pageSize=100" },
        },
      });

    const result = await run(["wp", "repository-branches", "42"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("ID  NAME  PROJECT  URL  UPDATED\n");
  });

  test("a 404 on an existing work package is FEATURE_UNAVAILABLE", async () => {
    pool().intercept({ path: "/api/v3/work_packages/42/repository_commits?pageSize=100", method: "GET" })
      .reply(404, { _type: "Error", message: "not found" });
    pool().intercept({ path: "/api/v3/work_packages/42", method: "GET" })
      .reply(200, { _type: "WorkPackage", id: 42, subject: "x", _links: {} });

    const result = await run(["wp", "repository-commits", "42", "--json"], env, {});

    expect(result.exitCode).toBe(9);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "FEATURE_UNAVAILABLE" },
    });
  });

  test("a 404 on a missing work package stays NOT_FOUND", async () => {
    pool().intercept({ path: "/api/v3/work_packages/99/repository_branches?pageSize=100", method: "GET" })
      .reply(404, { _type: "Error", message: "not found" });
    pool().intercept({ path: "/api/v3/work_packages/99", method: "GET" })
      .reply(404, { _type: "Error", message: "not found" });

    const result = await run(["wp", "repository-branches", "99", "--json"], env, {});

    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
