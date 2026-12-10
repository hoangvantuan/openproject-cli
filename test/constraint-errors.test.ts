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
  root = await mkdtemp(join(tmpdir(), "op-cli-constraint-errors-"));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({ default_profile: "default", profiles: { default: { url: INSTANCE_URL } } }),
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

// fixture: spec-example (MultipleErrors with PropertyConstraintViolation, as in
// validate_grid_update_form); the attributes and messages fit a reminder.
// The second error has no details, the third repeats the top-level message.
const MULTIPLE_ERRORS = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:MultipleErrors",
  message: "Multiple field constraints have been violated.",
  _embedded: {
    errors: [
      {
        _type: "Error",
        errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
        message: "Remind at must be in the future.",
        _embedded: { details: { attribute: "remindAt" } },
      },
      {
        _type: "Error",
        errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
        message: "Note is too long (maximum is 128 characters).",
      },
      {
        _type: "Error",
        errorIdentifier: "urn:openproject-org:api:v3:errors:MultipleErrors",
        message: "Multiple field constraints have been violated.",
      },
    ],
  },
};

const LISTED = [
  { attribute: "remindAt", message: "Remind at must be in the future." },
  { attribute: null, message: "Note is too long (maximum is 128 characters)." },
];

// fixture: spec-example (PropertyConstraintViolation on its own)
const ONE_ERROR = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:PropertyConstraintViolation",
  message: "Remind at must be in the future.",
  _embedded: { details: { attribute: "remindAt" } },
};

describe("a 422 with several violated constraints", () => {
  test("the text refusal lists each embedded message after the top-level one", async () => {
    pool().intercept({ path: "/api/v3/work_packages/3334/reminders", method: "POST" })
      .reply(422, MULTIPLE_ERRORS);

    const result = await run(["wp", "remind", "3334", "--at", "2026-12-01"], env, {});

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "OpenProject rejected the create: Multiple field constraints have been violated."
        + " remindAt: Remind at must be in the future."
        + " Note is too long (maximum is 128 characters).",
    );
    expect(result.stderr.match(/Multiple field constraints/g)).toHaveLength(1);
  });

  test("the JSON error carries the list as errors", async () => {
    pool().intercept({ path: "/api/v3/work_packages/3334/reminders", method: "POST" })
      .reply(422, MULTIPLE_ERRORS);

    const result = await run(["wp", "remind", "3334", "--at", "2026-12-01", "--json"], env, {});

    expect(result.exitCode).toBe(2);
    const { error } = JSON.parse(result.stderr) as { error: Record<string, unknown> };
    expect(error.code).toBe("API_ERROR");
    expect(error.errors).toEqual(LISTED);
  });

  test("a body with one error prints as before and adds no list", async () => {
    pool().intercept({ path: "/api/v3/work_packages/3334/reminders", method: "POST" })
      .reply(422, ONE_ERROR);

    const result = await run(["wp", "remind", "3334", "--at", "2026-12-01", "--json"], env, {});

    const { error } = JSON.parse(result.stderr) as { error: Record<string, unknown> };
    expect(error.message).toBe("OpenProject rejected the create: Remind at must be in the future.");
    expect(error).not.toHaveProperty("errors");
  });

  test("a refused file download keeps the list beside its status", async () => {
    pool().intercept({ path: "/api/v3/work_packages/12/pdf", method: "GET" })
      .reply(422, MULTIPLE_ERRORS);

    const result = await run(["wp", "pdf", "12", "--output", root, "--json"], env, {});

    expect(result.exitCode).toBe(2);
    const { error } = JSON.parse(result.stderr) as { error: Record<string, unknown> };
    expect(error.message).toContain("remindAt: Remind at must be in the future.");
    expect(error.status).toBe(422);
    expect(error.errors).toEqual(LISTED);
  });
});
