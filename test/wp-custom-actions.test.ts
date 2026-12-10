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

const INSTANCE = "https://openproject.example";

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "wp-custom-actions-"));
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
  readonly method?: "GET" | "POST";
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

const WP_PATH = "/api/v3/work_packages/42";

/**
 * A work package as the instance sends it, with the custom actions that
 * apply to it. fixture: spec-example (WorkPackageModel `customActions`, the
 * work-package-scoped href form, and CustomActionModel's
 * `/api/v3/custom_actions/{id}/execute` form); a live read on 2026-12-10
 * showed the key present with `[]` on every work package of the test project.
 */
function workPackage(
  customActions: ReadonlyArray<{ href: string; title: string }> | undefined,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const links: Record<string, unknown> = {
    self: { href: WP_PATH, title: "Prepare the release" },
    status: { href: "/api/v3/statuses/1", title: "New" },
  };
  if (customActions !== undefined) {
    links.customActions = customActions.map((link) => ({ ...link, method: "post" }));
  }
  return {
    _type: "WorkPackage",
    id: 42,
    lockVersion: 3,
    subject: "Prepare the release",
    ...overrides,
    _links: { ...links, ...(overrides._links as Record<string, unknown> | undefined) },
  };
}

const TWO_ACTIONS = [
  { href: "/api/v3/work_packages/42/custom_actions/153/execute", title: "Reset" },
  { href: "/api/v3/custom_actions/94/execute", title: "Forward to accounting" },
];

/** fixture: spec-example (get_custom_action, CustomActionModel). */
function customAction(id: number, name: string, description: string): Record<string, unknown> {
  return {
    _type: "CustomAction",
    name,
    description,
    _links: {
      executeImmediately: {
        href: `/api/v3/custom_actions/${String(id)}/execute`,
        title: `Execute ${name}`,
        method: "post",
      },
      self: { href: `/api/v3/custom_actions/${String(id)}`, title: name },
    },
  };
}

const ACTION_ROUTES = [
  { path: "/api/v3/custom_actions/153", body: customAction(153, "Reset", "Back to New, unassigned") },
  { path: "/api/v3/custom_actions/94", body: customAction(94, "Forward to accounting", "Hands the work package to accounting") },
];

describe("wp custom-actions", () => {
  test("lists the custom actions that apply, with their descriptions", async () => {
    const recorded = installApi([{ path: WP_PATH, body: workPackage(TWO_ACTIONS) }, ...ACTION_ROUTES]);
    const result = await op(["wp", "custom-actions", "42"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME\s+DESCRIPTION$/);
    expect(lines[1]).toMatch(/^153\s+Reset\s+Back to New, unassigned$/);
    expect(lines[2]).toMatch(/^94\s+Forward to accounting\s+Hands the work package to accounting$/);
    expect(recorded.map((call) => call.path)).toEqual([
      WP_PATH, "/api/v3/custom_actions/153", "/api/v3/custom_actions/94",
    ]);
  });

  test("--json emits a flat array of id, name and description", async () => {
    installApi([{ path: WP_PATH, body: workPackage(TWO_ACTIONS) }, ...ACTION_ROUTES]);
    const result = await op(["wp", "custom-actions", "42", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: 153, name: "Reset", description: "Back to New, unassigned" },
      { id: 94, name: "Forward to accounting", description: "Hands the work package to accounting" },
    ]);
  });

  test("an empty customActions array is an empty list, not an error", async () => {
    const recorded = installApi([{ path: WP_PATH, body: workPackage([]) }]);
    const result = await op(["wp", "custom-actions", "42", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(recorded).toHaveLength(1);
  });

  test("a work package without the customActions key means the feature is missing", async () => {
    installApi([{ path: WP_PATH, body: workPackage(undefined) }]);
    const result = await op(["wp", "custom-actions", "42", "--json"]);
    expect(result.exitCode).toBe(9);
    const error = JSON.parse(result.stderr) as { error: Record<string, unknown> };
    expect(error.error.code).toBe("FEATURE_UNAVAILABLE");
    expect(String(error.error.message)).toContain("work package 42 carries no customActions link");
    expect(error.error).toMatchObject({ feature: "Custom actions", edition: "enterprise" });
  });

  test("a missing work package is NOT_FOUND worded for the work package", async () => {
    installApi([{ path: WP_PATH, status: 404, body: { _type: "Error", message: "The requested resource could not be found." } }]);
    const result = await op(["wp", "custom-actions", "42"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("work package 42 does not exist or is not visible to you.");
  });

  test("an unknown --fields name is refused before any request", async () => {
    const recorded = installApi([]);
    const result = await op(["wp", "custom-actions", "42", "--fields", "nosuch"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('field "nosuch" is not a column');
    expect(recorded).toHaveLength(0);
  });

  test("a refused custom action read becomes FEATURE_UNAVAILABLE only when the instance lacks the key", async () => {
    installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS.slice(0, 1)) },
      { path: "/api/v3/custom_actions/153", status: 404, body: { _type: "Error", message: "The requested resource could not be found." } },
      { path: "/api/v3/configuration", body: { _type: "Configuration", availableFeatures: ["baseline_comparison"] } },
    ]);
    const result = await op(["wp", "custom-actions", "42"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE] The instance does not offer Custom actions: /api/v3/custom_actions/153 answered 404.");
  });

  test("with the key offered, a missing custom action stays NOT_FOUND", async () => {
    installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS.slice(0, 1)) },
      { path: "/api/v3/custom_actions/153", status: 404, body: { _type: "Error", message: "The requested resource could not be found." } },
      { path: "/api/v3/configuration", body: { _type: "Configuration", availableFeatures: ["custom_actions"] } },
    ]);
    const result = await op(["wp", "custom-actions", "42"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("[NOT_FOUND]");
  });

  test("a work package reference that is not an id is refused before any request", async () => {
    const recorded = installApi([]);
    const result = await op(["wp", "custom-actions", "release"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('work package "release" is not an id.');
    expect(recorded).toHaveLength(0);
  });
});

/** The work package after "Reset" ran: status back to New, lockVersion 4. */
const AFTER_RESET = workPackage(TWO_ACTIONS, {
  lockVersion: 4,
  _links: { status: { href: "/api/v3/statuses/1", title: "New" } },
});

const EXECUTE_153 = "/api/v3/custom_actions/153/execute";

describe("wp custom-action-run", () => {
  test("runs a custom action named among the work package's ones, with its lockVersion", async () => {
    const recorded = installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS) },
      { method: "POST", path: EXECUTE_153, body: AFTER_RESET },
    ]);
    const result = await op(["wp", "custom-action-run", "42", "Reset", "--json", "--fields", "id,lockVersion,status"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ id: 42, lockVersion: 4, status: { id: 1, name: "New" } });
    expect(recorded.map((call) => `${call.method} ${call.path}`)).toEqual([`GET ${WP_PATH}`, `POST ${EXECUTE_153}`]);
    expect(JSON.parse(recorded[1]?.body ?? "")).toEqual({
      lockVersion: 3,
      _links: { workPackage: { href: WP_PATH } },
    });
  });

  test("takes the custom action by id too, in the other href form", async () => {
    const recorded = installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS) },
      { method: "POST", path: "/api/v3/custom_actions/94/execute", body: AFTER_RESET },
    ]);
    const result = await op(["wp", "custom-action-run", "42", "94"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/lockVersion\s+4/);
    expect(recorded.map((call) => call.path)).toEqual([WP_PATH, "/api/v3/custom_actions/94/execute"]);
  });

  // Resolved like every other name (resolveName): a miss is USAGE_ERROR
  // listing the custom actions that apply, closest first.
  test("a name that does not apply to the work package is refused with the ones that do", async () => {
    const recorded = installApi([{ path: WP_PATH, body: workPackage(TWO_ACTIONS) }]);
    const result = await op(["wp", "custom-action-run", "42", "Rset"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('custom action "Rset" not found. Valid values, closest first: Reset, Forward to accounting.');
    expect(result.stderr).toContain("op-cli wp custom-actions 42 lists the custom actions that apply");
    expect(recorded).toHaveLength(1);
  });

  test("an id that does not apply to the work package is refused without a write", async () => {
    const recorded = installApi([{ path: WP_PATH, body: workPackage(TWO_ACTIONS) }]);
    const result = await op(["wp", "custom-action-run", "42", "7"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('custom action "7" not found.');
    expect(recorded).toHaveLength(1);
  });

  test("a work package with no custom action says so", async () => {
    installApi([{ path: WP_PATH, body: workPackage([]) }]);
    const result = await op(["wp", "custom-action-run", "42", "Reset"]);
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("no custom action applies to work package 42.");
  });

  test("two custom actions with one name are ambiguous and list their ids", async () => {
    const recorded = installApi([{
      path: WP_PATH,
      body: workPackage([
        { href: "/api/v3/custom_actions/5/execute", title: "Close" },
        { href: "/api/v3/custom_actions/6/execute", title: "Close" },
      ]),
    }]);
    const result = await op(["wp", "custom-action-run", "42", "Close"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('custom action "Close" is ambiguous. Candidates: 5 (custom action), 6 (custom action).');
    expect(recorded).toHaveLength(1);
  });

  test("a 409 is CONFLICT and is never retried", async () => {
    const recorded = installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS) },
      {
        method: "POST",
        path: EXECUTE_153,
        status: 409,
        // fixture: spec-example (execute_custom_action 409)
        body: {
          _type: "Error",
          errorIdentifier: "urn:openproject-org:api:v3:errors:UpdateConflict",
          message: "Couldn't update the resource because of conflicting modifications.",
        },
      },
    ]);
    const result = await op(["wp", "custom-action-run", "42", "Reset"]);
    expect(result.exitCode).toBe(5);
    expect(result.stderr).toContain("[CONFLICT]");
    expect(result.stderr).toContain("re-run; the work package changed since it was read");
    expect(recorded.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  test("a 422 quotes OpenProject's reason", async () => {
    installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS) },
      {
        method: "POST",
        path: EXECUTE_153,
        status: 422,
        // fixture: spec-example (execute_custom_action 422)
        body: {
          _type: "Error",
          errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
          message: "Lag must be a number greater than or equal to 0",
          _embedded: { details: { attribute: "lag" } },
        },
      },
      { path: "/api/v3/configuration", body: { _type: "Configuration", availableFeatures: ["custom_actions"] } },
    ]);
    const result = await op(["wp", "custom-action-run", "42", "Reset"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Lag must be a number greater than or equal to 0");
  });

  test("a 5xx leaves the outcome unknown", async () => {
    installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS) },
      { method: "POST", path: EXECUTE_153, status: 500, body: { _type: "Error", message: "boom" } },
    ]);
    const result = await op(["wp", "custom-action-run", "42", "Reset"]);
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("whether the custom action ran is unknown");
  });

  test("a refused run becomes FEATURE_UNAVAILABLE when the instance lacks the key", async () => {
    installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS) },
      { method: "POST", path: EXECUTE_153, status: 403, body: { _type: "Error", message: "You are not authorized to access this resource." } },
      { path: "/api/v3/configuration", body: { _type: "Configuration", availableFeatures: [] } },
    ]);
    const result = await op(["wp", "custom-action-run", "42", "Reset"]);
    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("[FEATURE_UNAVAILABLE] The instance does not offer Custom actions");
  });

  test("a bad --fields name after the write says the custom action ran", async () => {
    installApi([
      { path: WP_PATH, body: workPackage(TWO_ACTIONS) },
      { method: "POST", path: EXECUTE_153, body: AFTER_RESET },
    ]);
    const result = await op(["wp", "custom-action-run", "42", "Reset", "--fields", "nosuch"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('custom action Reset ran on work package 42; field "nosuch" is not a column.');
  });

  test("a work package without the customActions key is FEATURE_UNAVAILABLE before any write", async () => {
    const recorded = installApi([{ path: WP_PATH, body: workPackage(undefined) }]);
    const result = await op(["wp", "custom-action-run", "42", "Reset"]);
    expect(result.exitCode).toBe(9);
    expect(recorded).toHaveLength(1);
  });
});
