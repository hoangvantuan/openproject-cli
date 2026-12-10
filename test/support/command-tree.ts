import { expect } from "vitest";

import { run } from "../../src/run.js";

// The command tree as `--help` shows it, shared by the tests that sweep
// every command (confirmation tiers, the --fields and stdin sweeps).

export async function helpOf(path: ReadonlyArray<string>): Promise<string> {
  const result = await run([...path, "--help"], {}, {});
  expect(result.exitCode, `${path.join(" ")} --help`).toBe(0);
  return result.stdout;
}

/**
 * Every leaf command path, walked from the root help. `workspace` is an
 * alias of `project` (ADR-0005), so the walk names only `project`.
 */
export async function allCommands(path: ReadonlyArray<string> = []): Promise<Array<string>> {
  const help = await helpOf(path);
  const usage = help.split("\n").find((line) => line.startsWith("Usage:")) ?? "";
  expect(usage, path.join(" ")).toContain(["op-cli", ...path].join(" "));
  // The Commands block ends at the first blank line; examples follow it.
  const section = help.split(/^Commands:$/m)[1]?.split(/\n\s*\n/)[0];
  if (section === undefined) {
    return [path.join(" ")];
  }
  const names = [...section.matchAll(/^ {2}([a-z][a-z-]*)/gm)]
    .map((match) => match[1] ?? "")
    .filter((name) => name !== "help" && !(path.length === 0 && name === "workspace"));
  const leaves: Array<string> = [];
  for (const name of names) {
    leaves.push(...await allCommands([...path, name]));
  }
  return leaves;
}

/** The required positional arguments of a command, from its Usage line. */
export function requiredArguments(help: string): Array<string> {
  const usage = help.split("\n").find((line) => line.startsWith("Usage:")) ?? "";
  return [...usage.matchAll(/<([^>]+)>/g)].map((match) => match[1] ?? "");
}

/** The long option names a command's help declares, without dashes. */
export function optionNames(help: string): Array<string> {
  return [...help.matchAll(/^ {2}(?:-[a-zA-Z], )?--([a-z][a-z-]*)/gm)].map((match) => match[1] ?? "");
}
