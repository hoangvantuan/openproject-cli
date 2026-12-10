import { Command } from "commander";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, expect, test } from "vitest";

import { OpCliError } from "../src/core/errors.js";
import { registerUserGroup } from "../src/commands/users.js";
import { wpHelpers, type GroupRuntime } from "../src/commands/wp.js";

// `user create --password-stdin` at the user-group seam: run() does not
// yet hand stdin to top-level groups (W3 seam gap, reported), so this
// drives the registrar with a runtime that carries readStdin.

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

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

async function create(args: ReadonlyArray<string>, stdin: string): Promise<string> {
  let stdout = "";
  const runtime: GroupRuntime & { readStdin: () => Promise<string> } = {
    env: {},
    resolve: () => Promise.resolve({ name: "default", instanceUrl: INSTANCE, apiKey: "secret-key", project: undefined }),
    write: (text) => {
      stdout += text;
    },
    writeErr: () => undefined,
    writeBytes: () => undefined,
    setJsonMode: () => undefined,
    readStdin: () => Promise.resolve(stdin),
  };
  const program = new Command().exitOverride();
  registerUserGroup(program, runtime, wpHelpers(runtime));
  await program.parseAsync(["user", "create", ...args], { from: "user" });
  return stdout;
}

const ACCOUNT = ["--email", "erin@example.test", "--login", "erin", "--first-name", "Erin", "--last-name", "Example"];

test("creates an active account with the password read from stdin", async () => {
  const bodies = installCreate();

  const stdout = await create([...ACCOUNT, "--password-stdin", "--fields", "id,status"], "s3cret-pass\n");

  expect(JSON.parse(bodies[0] ?? "")).toEqual({
    email: "erin@example.test", login: "erin", firstName: "Erin", lastName: "Example",
    status: "active", password: "s3cret-pass",
  });
  expect(stdout).toMatch(/^status\s+active$/m);
});

test("refuses an empty password before any traffic", async () => {
  const bodies = installCreate();

  await expect(create([...ACCOUNT, "--password-stdin"], "\n")).rejects.toThrow(OpCliError);
  expect(bodies).toEqual([]);
});

test("an active account needs login and names before stdin is read", async () => {
  const bodies = installCreate();

  await expect(create(["--email", "erin@example.test", "--password-stdin"], "pw")).rejects.toThrow(
    "an active account needs --login, --first-name, and --last-name.",
  );
  expect(bodies).toEqual([]);
});
