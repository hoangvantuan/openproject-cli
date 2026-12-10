import { readFile } from "node:fs/promises";

import { expect, test } from "vitest";

import { validateLedger } from "../scripts/coverage-ledger.mjs";
import { run } from "../src/run.js";

// ADR-0007 + ADR-0008: the ledger records each operation's confirmation
// tier, and the commands enforce it. Offline: everything is read from
// `--help`, where only the gate declares these flags with this wording.
const GATE_WORDING = "without it nothing is written";

type Tier = "none" | "yes" | "confirm";

interface LedgerEntry {
  readonly operationId: string;
  readonly state: string;
  readonly command?: string;
  readonly tier: Tier;
}

async function helpOf(path: ReadonlyArray<string>): Promise<string> {
  const result = await run([...path, "--help"], {}, {});
  expect(result.exitCode, `${path.join(" ")} --help`).toBe(0);
  return result.stdout;
}

/** Each option entry of a help text, its wrapped lines joined. */
function optionEntries(help: string): Array<string> {
  const entries: Array<string> = [];
  for (const line of help.split("\n")) {
    if (/^ {2}-/.test(line)) {
      entries.push(line.trim().replace(/\s+/g, " "));
    } else if (/^ {3,}\S/.test(line) && entries.length > 0) {
      entries[entries.length - 1] += ` ${line.trim()}`;
    }
  }
  return entries;
}

/** The tier a command's help declares through the gate. */
function declaredTier(help: string): Tier | "both" {
  const entries = optionEntries(help).filter((entry) => entry.includes(GATE_WORDING));
  const yes = entries.some((entry) => entry.startsWith("--yes "));
  const confirm = entries.some((entry) => entry.startsWith("--confirm <target> "));
  if (yes && confirm) {
    return "both";
  }
  return yes ? "yes" : confirm ? "confirm" : "none";
}

/**
 * Every leaf command path, walked from the root help. `workspace` is an
 * alias of `project` (ADR-0005), so the ledger names only `project`.
 */
async function allCommands(path: ReadonlyArray<string> = []): Promise<Array<string>> {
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

async function commandEntries(): Promise<Array<LedgerEntry>> {
  const { entries } = validateLedger(await readFile("docs/api-coverage.yml", "utf8"));
  return (entries as Array<LedgerEntry>).filter((entry) => entry.state === "command");
}

const RANK: Record<Tier, number> = { none: 0, yes: 1, confirm: 2 };

/** Per command, the widest tier among the ledger operations it calls. */
async function ledgerTiers(): Promise<Map<string, Tier>> {
  const tiers = new Map<string, Tier>();
  for (const entry of await commandEntries()) {
    const command = entry.command ?? "";
    const known = tiers.get(command) ?? "none";
    tiers.set(command, RANK[entry.tier] > RANK[known] ? entry.tier : known);
  }
  return tiers;
}

test("every ledger command with tier yes or confirm enforces exactly that tier", async () => {
  const wrong: Array<string> = [];
  for (const [command, tier] of await ledgerTiers()) {
    if (tier === "none") {
      continue;
    }
    const declared = declaredTier(await helpOf(command.split(" ")));
    if (declared !== tier) {
      wrong.push(`${command}: ledger ${tier}, command ${declared}`);
    }
  }

  expect(wrong).toEqual([]);
});

test("no command gates itself against its ledger tier", async () => {
  const tiers = await ledgerTiers();
  const wrong: Array<string> = [];
  for (const command of await allCommands()) {
    const declared = declaredTier(await helpOf(command.split(" ")));
    const ledger = tiers.get(command) ?? "none";
    if (declared !== ledger) {
      wrong.push(`${command}: ledger ${ledger}, command ${declared}`);
    }
  }

  expect(wrong).toEqual([]);
}, 30_000);

test("the gated commands are the ones ADR-0007 names", async () => {
  const gated = [...await ledgerTiers()]
    .filter(([, tier]) => tier !== "none")
    .map(([command, tier]) => `${command}: ${tier}`)
    .sort();

  expect(gated).toEqual([
    "attachment delete: yes",
    "group delete: confirm",
    "group update: yes",
    "project delete: confirm",
    "project member remove: yes",
    "project member update: yes",
    "query delete: yes",
    "reminder delete: yes",
    "time delete: yes",
    "user delete: confirm",
    "user lock: confirm",
    "user non-working-delete: yes",
    "user rate-delete: yes",
    "user rate-update: yes",
    "user unlock: yes",
    "user update: confirm",
    "user working-hours-delete: yes",
    "version delete: yes",
    "wp delete: yes",
    "wp file-link-delete: yes",
    "wp unrelate: yes",
  ]);
});

// ADR-0007's self-only exemption: `wp unwatch` keeps ledger tier `none`
// for the caller's own watch, yet takes a conditional `--yes` for someone
// else's. Its help must not use the gate wording (that would claim tier
// `yes`), and the ledger's `exempt` text must state the condition.
test("wp unwatch gates only another user's watch, and the ledger says so", async () => {
  const entries = optionEntries(await helpOf(["wp", "unwatch"]));
  const { entries: ledger } = validateLedger(await readFile("docs/api-coverage.yml", "utf8"));
  const removeWatcher = (ledger as Array<LedgerEntry & { readonly exempt?: string }>)
    .find((entry) => entry.operationId === "remove_watcher");

  expect(entries.some((entry) => entry.startsWith("--yes ") && entry.includes("another user"))).toBe(true);
  expect(entries.some((entry) => entry.includes(GATE_WORDING))).toBe(false);
  expect(removeWatcher?.tier).toBe("none");
  expect(removeWatcher?.exempt).toMatch(/another user.*--yes/);
});

/** The code spans of `text` between `start` and `end`, minus the flags. */
function commandSpans(text: string, start: string, end: string): Array<string> {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from, `"${start}" not found`).toBeGreaterThanOrEqual(0);
  expect(to, `"${end}" not found after "${start}"`).toBeGreaterThan(from);
  return [...text.slice(from + start.length, to).matchAll(/`([^`]+)`/g)]
    .map((match) => match[1] ?? "")
    .filter((span) => !span.startsWith("--"))
    .sort();
}

/**
 * The prose lists of dangerous commands, per tier, as the ledger implies
 * them. `wp unwatch --user` is the self-only exemption tested above.
 */
async function proseTiers(): Promise<{ yes: Array<string>; confirm: Array<string> }> {
  const tiers = [...await ledgerTiers()];
  return {
    yes: [...tiers.filter(([, tier]) => tier === "yes").map(([command]) => command), "wp unwatch --user"].sort(),
    confirm: tiers.filter(([, tier]) => tier === "confirm").map(([command]) => command).sort(),
  };
}

test("SKILL.md lists exactly the ledger's dangerous commands per tier", async () => {
  const skill = await readFile("skills/op-cli/SKILL.md", "utf8");
  const expected = await proseTiers();

  expect(commandSpans(skill, "- `--yes`:", "- `--confirm <target>`:")).toEqual(expected.yes);
  expect(commandSpans(skill, "- `--confirm <target>`:", ".")).toEqual(expected.confirm);
});

test("README lists exactly the ledger's dangerous commands per tier", async () => {
  const readme = await readFile("README.md", "utf8");
  const expected = await proseTiers();
  const start = "**Dangerous commands write nothing without confirmation.**";

  expect(commandSpans(readme, start, "need `--yes`")).toEqual(expected.yes);
  expect(commandSpans(readme, "need `--yes`;", "needs `--confirm`")).toEqual(expected.confirm);
});
