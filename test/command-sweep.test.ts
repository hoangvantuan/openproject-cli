import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, expect, test } from "vitest";

import { run } from "../src/run.js";
import { allCommands, helpOf, optionNames, requiredArguments } from "./support/command-tree.js";

// Command-tree sweeps (W3 retro): rules every command must keep, checked
// over the whole tree so a new command cannot skip them.
//   (a) an `update` / `*-update` refuses an unknown --fields name before
//       any request (CODING_STANDARDS.md "Flat records and --fields");
//   (b) an option named `*stdin` reads the stdin run() is handed, so the
//       flag works outside the tests too.
// A command the sweep cannot drive with placeholder values gets its extra
// arguments in a table below; one it cannot drive at all goes into an
// exception list with the reason.

const INSTANCE = "https://openproject.example";
const cleanups: Array<() => Promise<void>> = [];

async function drain(): Promise<void> {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
}

afterEach(drain);

async function makeProfile(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), "command-sweep-"));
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

/** Every request the command sends, answered 500 so none can succeed. */
function recordRequests(): Array<string> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  cleanups.push(async () => {
    await agent.close();
    setGlobalDispatcher(new Agent());
  });
  const requests: Array<string> = [];
  agent.get(INSTANCE)
    .intercept({ path: () => true, method: () => true })
    .reply((call) => {
      requests.push(`${call.method} ${call.path}`);
      return { statusCode: 500, data: "" };
    })
    .persist();
  return requests;
}

/** The placeholder for every required positional argument: an id. */
const PLACEHOLDER = "1";

/**
 * Extra arguments an update needs before it reaches its --fields check:
 * at least one value to change, in the spelling the command accepts.
 */
const UPDATE_ARGUMENTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "group update": ["--name", "Renamed", "--yes"],
  "placeholder-user update": ["--name", "Renamed"],
  "project member update": ["--yes"],
  "portfolio update": ["--name", "Renamed"],
  "program update": ["--name", "Renamed"],
  "project update": ["--name", "Renamed"],
  "query update": ["--name", "Renamed"],
  "reminder update": ["--note", "Renamed"],
  "time update": ["--comment", "Renamed"],
  "user preferences-update": ["--time-zone", "Etc/UTC"],
  "user rate-update": ["--rate", "10", "--yes"],
  "user update": ["--first-name", "Renamed", "--confirm", "1"],
  "user working-hours-update": ["--hours", "8,8,8,8,8,0,0"],
  "user non-working-update": ["--from", "2026-12-24"],
  "version update": ["--name", "Renamed"],
  "wp relation-update": ["--description", "Renamed"],
  "wp update": ["--subject", "Renamed"],
};

/**
 * Updates the sweep does not drive, each with its reason. Keep this list
 * short: an entry here is a command whose --fields rule nobody checks.
 */
const UPDATE_EXCEPTIONS: Readonly<Record<string, string>> = {
  // The CLI's own installer, not a record update: it has no --fields.
  update: "self-update of the CLI; no record, no --fields",
  // A work package's columns include the custom fields of its type and
  // project, known only from its own read: wp update checks --fields
  // after that GET and before the PATCH (wp-update.test.ts), so a typo
  // still writes nothing.
  "wp update": "columns known only after the work package's read; refused before the PATCH",
};

function isUpdate(command: string): boolean {
  const verb = command.split(" ").at(-1) ?? "";
  return verb === "update" || verb.endsWith("-update");
}

test("every update refuses an unknown --fields name before any request", async () => {
  const updates = (await allCommands()).filter(isUpdate);
  expect(updates.length).toBeGreaterThan(10);
  const wrong: Array<string> = [];
  for (const command of updates) {
    if (command in UPDATE_EXCEPTIONS) {
      continue;
    }
    const path = command.split(" ");
    const help = await helpOf(path);
    const positionals = requiredArguments(help).map(() => PLACEHOLDER);
    const requests = recordRequests();
    const result = await run(
      [...path, ...positionals, ...(UPDATE_ARGUMENTS[command] ?? []), "--fields", "nosuch"],
      await makeProfile(),
      {},
    );
    const refused = result.exitCode === 1
      && result.stderr.startsWith("[USAGE_ERROR]")
      && result.stderr.includes('"nosuch"');
    if (!refused || requests.length > 0) {
      wrong.push(
        `${command}: exit ${String(result.exitCode)}, ${String(requests.length)} request(s) `
          + `[${requests.join(", ")}], stderr ${JSON.stringify(result.stderr.slice(0, 160))}`,
      );
    }
    await drain();
  }

  expect(wrong).toEqual([]);
}, 60_000);

/**
 * Extra arguments a stdin option needs to reach the read, and the text
 * handed to it: the values every other required flag must carry.
 */
const STDIN_ARGUMENTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "user create --password-stdin": [
    "--email", "erin@example.test", "--login", "erin", "--first-name", "Erin", "--last-name", "Example",
  ],
  "wp create --stdin": [],
  // #113: the <action> placeholder is enough; the text is read before any request.
  "ai run --stdin": [],
};

/** Stdin options the sweep does not drive, each with its reason. */
const STDIN_EXCEPTIONS: Readonly<Record<string, string>> = {};

test("every stdin option reads the stdin run() is handed", async () => {
  const found: Array<string> = [];
  const wrong: Array<string> = [];
  for (const command of await allCommands()) {
    const path = command.split(" ");
    const help = await helpOf(path);
    for (const option of optionNames(help).filter((name) => name.endsWith("stdin"))) {
      const key = `${command} --${option}`;
      found.push(key);
      if (key in STDIN_EXCEPTIONS) {
        continue;
      }
      // The positional slot of `wp create` is optional, so only required
      // ones get a placeholder.
      const positionals = requiredArguments(help).map(() => PLACEHOLDER);
      recordRequests();
      let reads = 0;
      const result = await run(
        [...path, ...positionals, ...(STDIN_ARGUMENTS[key] ?? []), `--${option}`],
        await makeProfile(),
        {
          readStdin: () => {
            reads += 1;
            return Promise.resolve("swept\n");
          },
        },
      );
      if (reads !== 1 || /stdin is not readable/.test(result.stderr)) {
        wrong.push(
          `${key}: ${String(reads)} read(s), exit ${String(result.exitCode)}, `
            + `stderr ${JSON.stringify(result.stderr.slice(0, 160))}`,
        );
      }
      await drain();
    }
  }

  // The sweep must keep finding the stdin options it was written for.
  expect(found).toEqual(expect.arrayContaining(Object.keys(STDIN_ARGUMENTS)));
  expect(wrong).toEqual([]);
}, 60_000);
