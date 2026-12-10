import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, expect, test } from "vitest";

import { run, type RunIo } from "../src/run.js";

// `user create --password-stdin` through run(): the stdin run() is handed
// reaches the top-level `user` group, not only `wp`.

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "users-stdin-"));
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

function installCreate(): Array<string> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  cleanups.push(async () => {
    await agent.close();
    setGlobalDispatcher(new Agent());
  });
  const bodies: Array<string> = [];
  agent.get(INSTANCE).intercept({ path: "/api/v3/users", method: "POST" }).reply((call) => {
    bodies.push(String(call.body ?? ""));
    // fixture: spec-schema (create_user), shaped like a live get_user capture
    return {
      statusCode: 201,
      data: JSON.stringify({
        _type: "User", id: 32, name: "Erin Example", login: "erin", admin: false,
        firstName: "Erin", lastName: "Example", email: "erin@example.test", status: "active",
        language: "en", _links: { self: { href: "/api/v3/users/32", title: "Erin Example" } },
      }),
      responseOptions: { headers: { "content-type": "application/hal+json" } },
    };
  }).persist();
  return bodies;
}

async function create(
  args: ReadonlyArray<string>,
  io: RunIo,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return run(["user", "create", ...args], await makeProfile(), io);
}

const NEW_USER = ["--email", "erin@example.test", "--login", "erin", "--first-name", "Erin", "--last-name", "Example"];

test("creates an active user with the password read from stdin", async () => {
  const bodies = installCreate();

  const result = await create(
    [...NEW_USER, "--password-stdin", "--fields", "id,status"],
    { readStdin: () => Promise.resolve("s3cret-pass\n") },
  );

  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(bodies[0] ?? "")).toEqual({
    email: "erin@example.test", login: "erin", firstName: "Erin", lastName: "Example",
    admin: false, status: "active", password: "s3cret-pass",
  });
  expect(result.stdout).toMatch(/^status\s+active$/m);
});

test("refuses an empty password before any traffic", async () => {
  const bodies = installCreate();

  const result = await create([...NEW_USER, "--password-stdin"], { readStdin: () => Promise.resolve("\n") });

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("--password-stdin read an empty password.");
  expect(bodies).toEqual([]);
});

test("an active user needs login and names before stdin is read", async () => {
  const bodies = installCreate();
  let read = false;

  const result = await create(["--email", "erin@example.test", "--password-stdin"], {
    readStdin: () => {
      read = true;
      return Promise.resolve("pw");
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("an active user needs --login, --first-name, and --last-name.");
  expect(read).toBe(false);
  expect(bodies).toEqual([]);
});
