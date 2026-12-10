import { access, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, test } from "vitest";

import { ERROR_CATALOGUE } from "../src/core/errors.js";
import { run } from "../src/run.js";

const SKILL_PATH = join("skills", "op-cli", "SKILL.md");
const REPORTING_PATH = join("skills", "op-cli", "REPORTING.md");

/**
 * One problem found in the skill. The checker never throws: callers get
 * every problem at once so a drifted skill is fixed in one pass.
 */
interface Problem {
  readonly line: string;
  readonly detail: string;
}

/** Split fenced ```sh blocks into their command lines. */
function shellLines(content: string): Array<string> {
  const lines: Array<string> = [];
  let inside = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inside = line.startsWith("```sh");
      continue;
    }
    if (inside && line !== "" && !line.startsWith("#")) {
      lines.push(line.replace(/^\$\s+/, ""));
    }
  }
  return lines;
}

/**
 * Whether `argv --help` shows THIS command's help: an unknown
 * subcommand also exits 0 but prints its parent's help instead. The
 * usage line names the real owner.
 */
async function helpOf(argv: ReadonlyArray<string>): Promise<{
  ok: boolean;
  stdout: string;
}> {
  const result = await run([...argv, "--help"], {}, {});
  const usage = result.stdout.split("\n").find((line) => line.startsWith("Usage:")) ?? "";
  const named = `op-cli ${argv.join(" ")}`;
  return {
    ok: result.exitCode === 0 && result.stderr === "" && usage.includes(named),
    stdout: result.stdout,
  };
}

/** Declared long flags of a help text mapped to whether they take a value. */
function declaredFlags(help: string): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  for (
    const match of help.matchAll(
      /^ {2}(?:-\w, )?(--[a-z][a-z-]*)( +<[^>]+>)?(?:\s|$)/gm,
    )
  ) {
    flags[match[1]] = match[2] !== undefined;
  }
  return flags;
}

/** Positional placeholders (`<id>`, `[subject]`) on the usage line. */
function positionalCount(help: string): number {
  const usage = help.split("\n").find((line) => line.startsWith("Usage:")) ?? "";
  return [...usage.matchAll(/[[<](?!options\b|command\b)[^\]>]+[\]>]/g)].length;
}

/** One op-cli invocation, pipeline stages already split off. */
async function checkCommand(line: string): Promise<Array<Problem>> {
  const tokens = line.split(/\s+/).slice(1);
  // Root-level `--version` is handled directly before subcommand dispatch.
  if (tokens.length === 1 && tokens[0] === "--version") {
    const result = await run(["--version"], {}, {});
    return result.exitCode === 0 && result.stderr === ""
      ? []
      : [{ line, detail: "root --version failed" }];
  }
  // The command path is the longest dash-free prefix that answers
  // --help: a flag would also exit 0 while meaning nothing as a path.
  let depth = 0;
  for (const token of tokens) {
    if (token.startsWith("-")) {
      break;
    }
    if ((await helpOf(tokens.slice(0, depth + 1))).ok) {
      depth += 1;
    } else {
      break;
    }
  }
  if (depth === 0) {
    return [{ line, detail: `unknown command: ${tokens[0]}` }];
  }

  const path = tokens.slice(0, depth);
  const { stdout: help } = await helpOf(path);
  const flags = declaredFlags(help);
  let positionalsLeft = positionalCount(help);
  const problems: Array<Problem> = [];
  let expectsValue = false;
  for (const token of tokens.slice(depth)) {
    if (expectsValue) {
      expectsValue = false;
      continue;
    }
    if (token.startsWith("--")) {
      const takesValue = flags[token];
      if (takesValue === undefined) {
        problems.push({
          line,
          detail: `unknown flag ${token} for ${path.join(" ")}`,
        });
      } else {
        expectsValue = takesValue;
      }
      continue;
    }
    if (positionalsLeft > 0) {
      positionalsLeft -= 1;
      continue;
    }
    problems.push({ line, detail: `unexpected argument ${token} for ${path.join(" ")}` });
  }
  return problems;
}

/** `op-cli ...` stages inside a shell line (other pipeline stages are shell). */
function opCliStages(line: string): Array<string> {
  return line
    .split("|")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("op-cli "));
}

async function checkLine(line: string): Promise<Array<Problem>> {
  if (line.startsWith("export ")) {
    const knownExports = [
      "export OP_CLI_OUTPUT=json",
      "export OP_CLI_NO_UPDATE_CHECK=1",
    ];
    return knownExports.includes(line)
      ? []
      : [{ line, detail: `unknown export: ${line}` }];
  }
  const commands = opCliStages(line);
  if (commands.length === 0) {
    return [{ line, detail: "not an op-cli command" }];
  }
  const problems: Array<Problem> = [];
  for (const command of commands) {
    problems.push(...(await checkCommand(command)));
  }
  return problems;
}

async function checkSkill(content: string): Promise<Array<Problem>> {
  const problems: Array<Problem> = [];
  for (const line of shellLines(content)) {
    problems.push(...(await checkLine(line)));
  }
  return problems;
}

test("every command and flag mentioned in SKILL.md exists", async () => {
  const content = await readFile(SKILL_PATH, "utf8");
  expect(content).toMatch(/^---\nname: op-cli\n/);
  const problems = await checkSkill(content);
  expect(problems).toEqual([]);
  // One --help process per SKILL.md example, run in sequence: with W3 the
  // count outgrew the 5 s default under a parallel full run.
}, 30_000);

test("the checker catches a fabricated command and flag", async () => {
  const content = await readFile(SKILL_PATH, "utf8");
  const mutated =
    `${content}\n\`\`\`sh\n`
    + "op-cli wp lst\n"
    + "op-cli bogus list\n"
    + "op-cli wp list --nonexistent\n"
    + "```\n";
  const details = (await checkSkill(mutated)).map((problem) => problem.detail);
  expect(details).toContain("unexpected argument lst for wp");
  expect(details).toContain("unknown command: bogus");
  expect(details).toContain("unknown flag --nonexistent for wp list");
  // Runs every SKILL.md example's --help too: the same budget as above.
}, 30_000);

test("the SKILL.md error table matches the error catalogue", async () => {
  const content = await readFile(SKILL_PATH, "utf8");
  const rows = new Map<string, number>();
  for (const line of content.split("\n")) {
    const match = /^\| ([A-Z_]+) \| (\d+) \|/.exec(line);
    if (match !== null) {
      rows.set(match[1] as string, Number(match[2]));
    }
  }
  const catalogue = new Map(
    Object.entries(ERROR_CATALOGUE).map(([code, entry]) => [code, entry.exitCode]),
  );
  expect(rows).toEqual(catalogue);
  const highest = Math.max(...catalogue.values());
  expect(content).toContain(`exit codes, 0 through ${String(highest)}.`);
});

/** Relative markdown link targets inside a skill doc (ignoring URLs and anchors). */
function relativeLinks(content: string): Array<string> {
  const targets: Array<string> = [];
  for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const raw = (match[1] as string).trim();
    if (
      raw === ""
      || raw.startsWith("#")
      || /^(?:https?|mailto):/i.test(raw)
    ) {
      continue;
    }
    const target = raw.split("#")[0] ?? "";
    if (target !== "") {
      targets.push(target);
    }
  }
  return targets;
}

async function missingRelativeLinks(
  content: string,
  baseDir: string,
): Promise<Array<string>> {
  const missing: Array<string> = [];
  for (const target of relativeLinks(content)) {
    try {
      await access(join(baseDir, target));
    } catch {
      missing.push(target);
    }
  }
  return missing;
}

test("relative markdown links in SKILL.md point to existing files", async () => {
  const content = await readFile(SKILL_PATH, "utf8");
  const links = relativeLinks(content);
  expect(links).toContain("REPORTING.md");
  expect(await missingRelativeLinks(content, dirname(SKILL_PATH))).toEqual([]);
});

test("the link checker catches a broken relative markdown link", async () => {
  const missing = await missingRelativeLinks(
    "See [Broken](DOES_NOT_EXIST.md#section) for details.",
    dirname(SKILL_PATH),
  );
  expect(missing).toEqual(["DOES_NOT_EXIST.md"]);
});

/**
 * Concrete `op-cli ...` invocations in a companion doc (from ```sh blocks and
 * inline code outside fenced blocks).
 */
function companionOpCliCommands(content: string): Array<string> {
  const found = new Set<string>();
  for (const line of shellLines(content)) {
    for (const stage of opCliStages(line)) {
      found.add(stage);
    }
  }
  let insideFence = false;
  for (const raw of content.split("\n")) {
    if (raw.trim().startsWith("```")) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) {
      continue;
    }
    for (const match of raw.matchAll(/`(op-cli [^`]+)`/g)) {
      const cmd = (match[1] as string).trim();
      const firstArg = cmd.split(/\s+/)[1] ?? "";
      if (firstArg !== "" && !firstArg.startsWith("<") && firstArg !== "...") {
        found.add(cmd);
      }
    }
  }
  return [...found];
}

async function checkCompanionDoc(content: string): Promise<Array<Problem>> {
  const problems: Array<Problem> = [];
  for (const command of companionOpCliCommands(content)) {
    problems.push(...(await checkCommand(command)));
  }
  return problems;
}

test("every op-cli command mentioned in REPORTING.md exists", async () => {
  const content = await readFile(REPORTING_PATH, "utf8");
  const commands = companionOpCliCommands(content);
  expect(commands).toContain("op-cli --version");
  expect(commands).toContain("op-cli doctor --json");
  expect(await checkCompanionDoc(content)).toEqual([]);
  // One --help run per command in REPORTING.md: past 5 s under a full run.
}, 30_000);

test("the companion checker catches a fabricated command and flag", async () => {
  const content = await readFile(REPORTING_PATH, "utf8");
  const mutated =
    `${content}\nRun \`op-cli bogus list\`.\n\`\`\`sh\nop-cli doctor --nonexistent\n\`\`\`\n`;
  const details = (await checkCompanionDoc(mutated)).map((problem) => problem.detail);
  expect(details).toContain("unknown command: bogus");
  expect(details).toContain("unknown flag --nonexistent for doctor");
  // One --help run per command in REPORTING.md: past 5 s under a full run.
}, 30_000);
