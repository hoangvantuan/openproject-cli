import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, test } from "vitest";

import { run, type RunIo } from "../src/run.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const INSTANCE = "https://openproject.example";

async function makeProfile(project?: string): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "ai-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({
      default_profile: "default",
      active_profile: "default",
      profiles: { default: { url: INSTANCE, ...(project === undefined ? {} : { project }) } },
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
  readonly contentType: string | undefined;
}

interface Route {
  readonly method?: "GET" | "POST";
  readonly path: string;
  readonly status?: number;
  /** One body for every call, or one per call in order (the last repeats). */
  readonly body?: unknown;
  readonly bodies?: ReadonlyArray<unknown>;
}

/**
 * Installs exactly the listed endpoints; anything else fails the run (net
 * connect disabled), so a green test proves no extra traffic.
 */
function installApi(routes: ReadonlyArray<Route>): Array<Recorded> {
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
    let calls = 0;
    pool
      .intercept({ path: route.path, method })
      .reply((call) => {
        const headers = call.headers as Record<string, string | undefined>;
        recorded.push({
          method,
          path: route.path,
          body: String(call.body ?? ""),
          contentType: headers["content-type"],
        });
        const bodies = route.bodies;
        const body = bodies === undefined
          ? route.body
          : bodies[Math.min(calls, bodies.length - 1)];
        calls += 1;
        return {
          statusCode: route.status ?? 200,
          data: body === undefined ? "" : JSON.stringify(body),
          responseOptions: { headers: { "content-type": "application/hal+json" } },
        };
      })
      .persist();
  }
  return recorded;
}

async function op(
  args: ReadonlyArray<string>,
  io: RunIo = {},
  project?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return run([...args], await makeProfile(project), io);
}

function action(id: number, label: string, position: number, injectsTypeTemplate = false): Record<string, unknown> {
  return {
    _type: "AITextAction",
    id,
    label,
    position,
    injectsTypeTemplate,
    _links: { self: { href: `/api/v3/ai_text_actions/${String(id)}`, title: label } },
  };
}

function actionCollection(self: string, elements: ReadonlyArray<unknown>): Record<string, unknown> {
  return {
    _type: "Collection",
    total: elements.length,
    count: elements.length,
    _links: { self: { href: self } },
    _embedded: { elements },
  };
}

// fixture: live-capture 2026-12-10 (list_ai_text_actions), 3 of 9 kept, order shuffled
const GLOBAL_ACTIONS = actionCollection("/api/v3/ai_text_actions", [
  action(7, "Rewrite", 3),
  action(6, "Proofread", 2),
  action(11, "Summarize", 7),
]);

const WP_ACTIONS_PATH = "/api/v3/work_packages/3334/ai_text_actions";
// fixture: live-capture 2026-12-10 (list_ai_text_actions_by_work_package), 3 of 11 kept
const WP_ACTIONS = actionCollection(WP_ACTIONS_PATH, [
  action(5, "Structure", 1, true),
  action(6, "Proofread", 2),
  action(15, "Suggest subject", 11),
]);

const NOT_FOUND_BODY = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

// fixture: spec-schema (view_project), trimmed to what resolution reads
const PROJECT_12 = {
  _type: "Project", id: 12, identifier: "demo-project", name: "Demo project",
  _links: { self: { href: "/api/v3/projects/12", title: "Demo project" } },
};

// fixture: live-capture 2026-12-10 (list_types_available_in_a_project), 2 of 11 kept
const PROJECT_TYPES = {
  _type: "Collection", total: 2, count: 2,
  _embedded: {
    elements: [
      { _type: "Type", id: 1, name: "Task", _links: { self: { href: "/api/v3/types/1", title: "Task" } } },
      { _type: "Type", id: 7, name: "Bug", _links: { self: { href: "/api/v3/types/7", title: "Bug" } } },
    ],
  },
};

describe("ai actions", () => {
  test("lists the instance's AI text actions sorted by position", async () => {
    const recorded = installApi([{ path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS }]);
    const result = await op(["ai", "actions"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toMatch(/^ID\s+LABEL\s+TEMPLATE$/);
    expect(lines.slice(1).map((line) => line.split(/\s{2,}/)[1])).toEqual(["Proofread", "Rewrite", "Summarize"]);
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/ai_text_actions"]);
  });

  test("--json emits the flat action records", async () => {
    installApi([{ path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS }]);
    const result = await op(["ai", "actions", "--json", "--fields", "id,label"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 6, label: "Proofread" },
      { id: 7, label: "Rewrite" },
      { id: 11, label: "Summarize" },
    ]);
  });

  test("--wp lists the work package's actions", async () => {
    const recorded = installApi([{ path: WP_ACTIONS_PATH, body: WP_ACTIONS }]);
    const result = await op(["ai", "actions", "--wp", "3334"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/5\s+Structure\s+true/);
    expect(recorded.map((call) => call.path)).toEqual([WP_ACTIONS_PATH]);
  });

  test("a 404 below an existing work package is the missing feature", async () => {
    installApi([
      { path: WP_ACTIONS_PATH, status: 404, body: NOT_FOUND_BODY },
      { path: "/api/v3/work_packages/3334", body: { _type: "WorkPackage", id: 3334 } },
    ]);
    const result = await op(["ai", "actions", "--wp", "3334"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE] The instance does not offer AI text assistant");
  });

  test("a missing work package stays NOT_FOUND", async () => {
    installApi([
      { path: WP_ACTIONS_PATH, status: 404, body: NOT_FOUND_BODY },
      { path: "/api/v3/work_packages/3334", status: 404, body: NOT_FOUND_BODY },
    ]);
    const result = await op(["ai", "actions", "--wp", "3334"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("work package 3334 does not exist");
  });

  test("--project with --type resolves the type among the project's types", async () => {
    const path = "/api/v3/projects/12/ai_text_actions?typeId=7";
    const recorded = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: "/api/v3/projects/12/types", body: PROJECT_TYPES },
      { path, body: actionCollection(path, [action(6, "Proofread", 2)]) },
    ]);
    const result = await op(["ai", "actions", "--project", "12", "--type", "Bug"]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Proofread");
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/projects/12", "/api/v3/projects/12/types", path]);
  });

  test("a 404 below a project that still exists is the missing feature", async () => {
    const path = "/api/v3/projects/12/ai_text_actions?typeId=7";
    const recorded = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: "/api/v3/projects/12/types", body: PROJECT_TYPES },
      { path, status: 404, body: NOT_FOUND_BODY },
    ]);
    const result = await op(["ai", "actions", "--project", "12", "--type", "Bug"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain(
      "[FEATURE_UNAVAILABLE] The instance does not offer AI text assistant: /api/v3/projects/12/ai_text_actions answered 404.",
    );
    // requireFeatureBelow: the parent is read again only after the 404.
    expect(recorded.map((call) => call.path)).toEqual([
      "/api/v3/projects/12", "/api/v3/projects/12/types", path, "/api/v3/projects/12",
    ]);
  });

  test("a type not enabled in the project is refused before the AI read", async () => {
    const recorded = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: "/api/v3/projects/12/types", body: PROJECT_TYPES },
    ]);
    const result = await op(["ai", "actions", "--project", "12", "--type", "Epic"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain(
      "[NOT_FOUND] type Epic is not enabled in project Demo project. Enabled types, closest first:",
    );
    expect(result.stderr).toContain("op-cli project types 12 shows them");
    expect(recorded.map((call) => call.path)).not.toContain("/api/v3/projects/12/ai_text_actions?typeId=5");
  });

  test("a type id not enabled in the project is NOT_FOUND like a name", async () => {
    const recorded = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: "/api/v3/projects/12/types", body: PROJECT_TYPES },
    ]);
    const result = await op(["ai", "actions", "--project", "12", "--type", "5"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND] type 5 is not enabled in project Demo project.");
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/projects/12", "/api/v3/projects/12/types"]);
  });

  test.each([
    [["--project", "12"], "--project needs --type"],
    [["--type", "Bug"], "--type needs --project"],
    [["--wp", "3334", "--project", "12", "--type", "Bug"], "--wp and --project cannot be combined"],
    [["--wp", "abc"], 'work package "abc" is not an id'],
  ])("%j is refused before any request", async (flags, message) => {
    const recorded = installApi([]);
    const result = await op(["ai", "actions", ...flags]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(recorded).toEqual([]);
  });

  test("the profile's default project does not scope the list", async () => {
    const recorded = installApi([{ path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS }]);
    const result = await op(["ai", "actions"], {}, "test-project");
    expect(result.exitCode).toBe(0);
    expect(recorded.map((call) => call.path)).toEqual(["/api/v3/ai_text_actions"]);
  });

  test("a 404 on the root is the missing feature", async () => {
    installApi([{ path: "/api/v3/ai_text_actions", status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["ai", "actions"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("Enterprise only");
  });

  test("an empty list exits 0 and says why it is empty", async () => {
    installApi([{ path: "/api/v3/ai_text_actions", body: actionCollection("/api/v3/ai_text_actions", []) }]);
    const result = await op(["ai", "actions"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("no LLM connection");
  });
});

const RUN_ID = "6f0f2b3c-5a8e-4b2c-9c3d-1e2f3a4b5c6d";
const RUN_PATH = `/api/v3/ai_text_transform_runs/${RUN_ID}`;

function runBody(status: string, events: ReadonlyArray<unknown>): Record<string, unknown> {
  return {
    _type: "AITextTransformRun",
    id: RUN_ID,
    status,
    events,
    _links: { self: { href: RUN_PATH } },
  };
}

// fixture: spec-example (create_ai_text_transform_run)
const QUEUED = runBody("queued", []);
// fixture: spec-schema (get_ai_text_transform_run), status and text_delta events
const RUNNING = runBody("running", [
  { seq: 1, kind: "status", payload: { status: "running" } },
  { seq: 2, kind: "text_delta", payload: { delta: "The quick brown " } },
]);
// fixture: spec-example (get_ai_text_transform_run), seq renumbered
const SUCCEEDED = runBody("succeeded", [
  { seq: 3, kind: "text_delta", payload: { delta: "fox." } },
  { seq: 4, kind: "completed", payload: { text: "The quick brown fox." } },
]);

describe("ai run", () => {
  function runRoutes(polls: ReadonlyArray<readonly [number, unknown]>): Array<Route> {
    return [
      { path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS },
      { method: "POST", path: "/api/v3/ai_text_transform_runs", status: 202, body: QUEUED },
      ...polls.map(([after, body]) => ({ path: `${RUN_PATH}?after=${String(after)}`, body })),
    ];
  }

  test("starts the run, polls with the spec's intervals and prints the completed text", async () => {
    const recorded = installApi(runRoutes([[0, RUNNING], [2, SUCCEEDED]]));
    const waits: Array<number> = [];
    const result = await op(
      ["ai", "run", "Proofread", "--text", "teh quick brown fox"],
      { sleep: (ms) => { waits.push(ms); return Promise.resolve(); } },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("The quick brown fox.\n");
    expect(waits).toEqual([400, 550]);
    expect(recorded.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /api/v3/ai_text_actions",
      "POST /api/v3/ai_text_transform_runs",
      `GET ${RUN_PATH}?after=0`,
      `GET ${RUN_PATH}?after=2`,
    ]);
    expect(JSON.parse(recorded[1]?.body ?? "")).toEqual({ actionId: 6, content: "teh quick brown fox" });
  });

  test("the interval grows by 150 ms up to 1000 ms", async () => {
    installApi([
      { path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS },
      { method: "POST", path: "/api/v3/ai_text_transform_runs", status: 202, body: QUEUED },
      { path: `${RUN_PATH}?after=0`, bodies: [QUEUED, QUEUED, QUEUED, QUEUED, QUEUED, RUNNING] },
      { path: `${RUN_PATH}?after=2`, body: SUCCEEDED },
    ]);
    const waits: Array<number> = [];
    const result = await op(
      ["ai", "run", "6", "--text", "teh fox"],
      { sleep: (ms) => { waits.push(ms); return Promise.resolve(); } },
    );
    expect(result.exitCode).toBe(0);
    expect(waits).toEqual([400, 550, 700, 850, 1000, 1000, 1000]);
  });

  test("--json prints the flat run record with its text", async () => {
    installApi(runRoutes([[0, SUCCEEDED]]));
    const result = await op(["ai", "run", "Proofread", "--text", "teh fox", "--json"], { sleep: () => Promise.resolve() });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: RUN_ID, status: "succeeded", text: "The quick brown fox.", error: null, reason: null, seq: 4,
    });
  });

  test("--no-wait prints the queued run and never polls", async () => {
    const recorded = installApi(runRoutes([]));
    const waits: Array<number> = [];
    const result = await op(
      ["ai", "run", "Proofread", "--text", "teh fox", "--no-wait"],
      { sleep: (ms) => { waits.push(ms); return Promise.resolve(); } },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`AI run ${RUN_ID} is queued.\n`);
    expect(result.stderr).toContain(`op-cli ai run-get ${RUN_ID}`);
    expect(waits).toEqual([]);
    expect(recorded).toHaveLength(2);
  });

  test("--timeout stops waiting once the requested sleeps would pass it, and exits 0", async () => {
    installApi(runRoutes([[0, RUNNING], [2, RUNNING]]));
    const waits: Array<number> = [];
    const result = await op(
      ["ai", "run", "Proofread", "--text", "teh fox", "--timeout", "1"],
      { sleep: (ms) => { waits.push(ms); return Promise.resolve(); } },
    );
    expect(result.exitCode).toBe(0);
    expect(waits).toEqual([400, 550]);
    expect(result.stdout).toBe(`AI run ${RUN_ID} is running.\n`);
    expect(result.stderr).toContain(`still running after 1 s; op-cli ai run-get ${RUN_ID}`);
  });

  test("an error event fails with its message and keeps the reason", async () => {
    // fixture: spec-schema (get_ai_text_transform_run), error event
    const failed = runBody("failed", [
      { seq: 1, kind: "error", payload: { message: "The AI provider timed out.", reason: "timeout" } },
    ]);
    installApi(runRoutes([[0, failed]]));
    const result = await op(["ai", "run", "Proofread", "--text", "teh fox", "--json"], { sleep: () => Promise.resolve() });
    expect(result.exitCode).toBe(2);
    const error = JSON.parse(result.stderr) as { error: { code: string; message: string; reason: string } };
    expect(error.error.code).toBe("API_ERROR");
    expect(error.error.message).toContain("The AI provider timed out.");
    expect(error.error.reason).toBe("timeout");
  });

  test("an error event with reason not_available is the missing feature", async () => {
    const failed = runBody("failed", [
      { seq: 1, kind: "error", payload: { message: "Not available.", reason: "not_available" } },
    ]);
    installApi(runRoutes([[0, failed]]));
    const result = await op(["ai", "run", "Proofread", "--text", "teh fox"], { sleep: () => Promise.resolve() });
    expect(result.exitCode).toBe(9);
  });

  test("a 422 llm_unavailable is the missing feature", async () => {
    installApi([
      { path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS },
      // fixture: spec-example (create_ai_text_transform_run, 422)
      {
        method: "POST", path: "/api/v3/ai_text_transform_runs", status: 422,
        body: {
          _type: "Error",
          errorIdentifier: "urn:openproject-org:api:v3:errors:UnprocessableContent",
          message: "This action is not available.",
          _embedded: { details: { reason: "llm_unavailable" } },
        },
      },
    ]);
    const result = await op(["ai", "run", "Proofread", "--text", "teh fox"], { sleep: () => Promise.resolve() });
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("llm_unavailable");
  });

  test("another 422 quotes OpenProject and keeps the reason", async () => {
    installApi([
      { path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS },
      {
        method: "POST", path: "/api/v3/ai_text_transform_runs", status: 422,
        body: { _type: "Error", message: "This action is not available.", _embedded: { details: { reason: "action_inactive" } } },
      },
    ]);
    const result = await op(["ai", "run", "Proofread", "--text", "teh fox", "--json"], { sleep: () => Promise.resolve() });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: "API_ERROR", reason: "action_inactive" } });
  });

  test("an unknown label is refused before the run starts", async () => {
    const recorded = installApi([{ path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS }]);
    const result = await op(["ai", "run", "proofread", "--text", "teh fox"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('AI text action "proofread" not found');
    expect(recorded.map((call) => call.method)).toEqual(["GET"]);
  });

  test("an id not offered here is refused before the run starts", async () => {
    installApi([{ path: "/api/v3/ai_text_actions", body: GLOBAL_ACTIONS }]);
    const result = await op(["ai", "run", "5", "--text", "teh fox"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("AI text action 5 is not offered. Offered: 6 (Proofread)");
  });

  test("an empty action list is the missing feature", async () => {
    installApi([{ path: "/api/v3/ai_text_actions", body: actionCollection("/api/v3/ai_text_actions", []) }]);
    const result = await op(["ai", "run", "Proofread", "--text", "teh fox"]);
    expect(result.exitCode).toBe(9);
  });

  test("--wp without text runs on the work package's description", async () => {
    const recorded = installApi([
      { path: WP_ACTIONS_PATH, body: WP_ACTIONS },
      {
        path: "/api/v3/work_packages/3334",
        // fixture: spec-schema (view_work_package), neutral description
        body: { _type: "WorkPackage", id: 3334, description: { format: "markdown", raw: "Teh login page.", html: "" } },
      },
      { method: "POST", path: "/api/v3/ai_text_transform_runs", status: 202, body: QUEUED },
    ]);
    const result = await op(["ai", "run", "Structure", "--wp", "3334", "--no-wait"]);
    expect(result.exitCode).toBe(0);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({ actionId: 5, content: "Teh login page.", workPackageId: 3334 });
  });

  test("--project with --type sends the project and type ids", async () => {
    const path = "/api/v3/projects/12/ai_text_actions?typeId=7";
    const recorded = installApi([
      { path: "/api/v3/projects/12", body: PROJECT_12 },
      { path: "/api/v3/projects/12/types", body: PROJECT_TYPES },
      { path, body: actionCollection(path, [action(6, "Proofread", 2)]) },
      { method: "POST", path: "/api/v3/ai_text_transform_runs", status: 202, body: QUEUED },
    ]);
    const result = await op(["ai", "run", "Proofread", "--project", "12", "--type", "7", "--text", "teh", "--no-wait"]);
    expect(result.exitCode).toBe(0);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toEqual({ actionId: 6, content: "teh", projectId: 12, typeId: 7 });
  });

  test("--stdin reads the text from stdin", async () => {
    const recorded = installApi(runRoutes([]));
    const result = await op(
      ["ai", "run", "Proofread", "--stdin", "--no-wait"],
      { readStdin: () => Promise.resolve("teh fox from stdin\n") },
    );
    expect(result.exitCode).toBe(0);
    const post = recorded.find((call) => call.method === "POST");
    expect(JSON.parse(post?.body ?? "")).toMatchObject({ content: "teh fox from stdin\n" });
  });

  test.each([
    [["--text", "   "], "--text is blank"],
    [["--text", "x".repeat(100_001)], "an AI run takes at most 100000"],
    [[], "ai run needs a text"],
    [["--text", "a", "--stdin"], "--text and --stdin cannot be combined"],
    [["--text", "a", "--timeout", "0"], "--timeout \"0\""],
    [["--text", "a", "--fields", "nosuch"], 'field "nosuch" is not a column'],
  ])("%j is refused before any request", async (flags, message) => {
    const recorded = installApi([]);
    const result = await op(["ai", "run", "Proofread", ...flags], { readStdin: () => Promise.resolve("x") });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(recorded).toEqual([]);
  });
});

describe("ai run-get", () => {
  test("reads the events after --after and prints status and text", async () => {
    const recorded = installApi([{ path: `${RUN_PATH}?after=2`, body: SUCCEEDED }]);
    const result = await op(["ai", "run-get", RUN_ID, "--after", "2"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`AI run ${RUN_ID}: succeeded\nThe quick brown fox.\n`);
    expect(recorded).toHaveLength(1);
  });

  test("--json gives the record with the next cursor", async () => {
    installApi([{ path: RUN_PATH, body: RUNNING }]);
    const result = await op(["ai", "run-get", RUN_ID, "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({
      id: RUN_ID, status: "running", text: null, error: null, reason: null, seq: 2,
    });
  });

  test("a run that is not yours or gone is NOT_FOUND", async () => {
    installApi([{ path: RUN_PATH, status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["ai", "run-get", RUN_ID]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain(`AI run ${RUN_ID} was not found`);
  });

  test.each([
    [[RUN_ID, "--after", "-1"], "--after \"-1\""],
    [[RUN_ID, "--after", "abc"], "--after \"abc\""],
    [["a/b"], 'AI run "a/b" is not a run id'],
  ])("%j is refused before any request", async (args, message) => {
    const recorded = installApi([]);
    const result = await op(["ai", "run-get", ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
    expect(recorded).toEqual([]);
  });
});

describe("ai run-cancel", () => {
  test("posts no body with the JSON content type", async () => {
    const recorded = installApi([{ method: "POST", path: `${RUN_PATH}/cancel`, status: 204 }]);
    const result = await op(["ai", "run-cancel", RUN_ID]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Cancel of AI run ${RUN_ID} was requested`);
    expect(recorded).toEqual([
      { method: "POST", path: `${RUN_PATH}/cancel`, body: "", contentType: "application/json" },
    ]);
  });

  test("an unknown run is NOT_FOUND", async () => {
    installApi([{ method: "POST", path: `${RUN_PATH}/cancel`, status: 404, body: NOT_FOUND_BODY }]);
    const result = await op(["ai", "run-cancel", RUN_ID]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain(`AI run ${RUN_ID} was not found`);
  });
});
