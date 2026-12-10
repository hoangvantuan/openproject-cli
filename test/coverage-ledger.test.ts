import { readFile } from "node:fs/promises";

import { expect, test } from "vitest";

import { checkCoverage, validateLedger } from "../scripts/coverage-ledger.mjs";

async function fixtureSpec(): Promise<unknown> {
  return JSON.parse(await readFile("test/fixtures/coverage-spec.json", "utf8"));
}

const LEDGER = `
operations:
  - operationId: get_root
    method: GET
    path: /api/v3
    tag: Root
    state: internal
    used_by: doctor
    tier: none
  - operationId: get_project
    method: GET
    path: /api/v3/projects/{id}
    tag: Projects
    state: command
    command: project get
    tier: none
  - operationId: delete_project
    method: DELETE
    path: /api/v3/projects/{id}
    tag: Projects
    state: command
    command: project delete
    tier: confirm
  - operationId: add_watcher
    method: POST
    path: /api/v3/work_packages/{id}/watchers
    tag: Work packages
    state: planned
    issue: 82
    tier: none
`;

test("a ledger naming exactly the spec's operations passes", async () => {
  const result = checkCoverage(LEDGER, await fixtureSpec());

  expect(result.problems).toEqual([]);
  expect(result.ok).toBe(true);
});

/** The fixture ledger with one entry, located by operationId, cut out. */
function without(operationId: string): string {
  const blocks = LEDGER.split(/(?=\n {2}- operationId: )/);
  return blocks.filter((block) => !block.includes(`operationId: ${operationId}\n`)).join("");
}

test("a spec operation missing from the ledger fails the check", async () => {
  const result = checkCoverage(without("delete_project"), await fixtureSpec());

  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([
    "delete_project: in the spec but missing from the ledger",
  ]);
});

test("a ledger operation the spec no longer has fails the check", async () => {
  const ledger = `${LEDGER}  - operationId: get_gone
    method: GET
    path: /api/v3/gone
    tag: Gone
    state: excluded
    reason: removed upstream
    tier: none
`;
  const result = checkCoverage(ledger, await fixtureSpec());

  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([
    "get_gone: in the ledger but no longer in the spec",
  ]);
});

/** The fixture ledger with one line of one entry replaced. */
function editing(operationId: string, from: string, to: string): string {
  const blocks = LEDGER.split(/(?=\n {2}- operationId: )/);
  return blocks
    .map((block) => block.includes(`operationId: ${operationId}\n`) ? block.replace(from, to) : block)
    .join("");
}

test.each([
  {
    name: "an unknown state",
    ledger: editing("get_root", "state: internal", "state: maybe"),
    problem: 'get_root: state "maybe" is not one of command, internal, excluded, planned',
  },
  {
    name: "a state without its field",
    ledger: editing("get_root", "    used_by: doctor\n", ""),
    problem: "get_root: state internal needs used_by",
  },
  {
    name: "the field of another state",
    ledger: editing("get_root", "used_by: doctor", "used_by: doctor\n    reason: unused"),
    problem: "get_root: reason belongs to state excluded, not internal",
  },
  {
    name: "a planned operation without an issue number",
    ledger: editing("add_watcher", "issue: 82", "issue: soon"),
    problem: "add_watcher: issue must be a GitHub issue number",
  },
  {
    name: "an unknown danger tier",
    ledger: editing("delete_project", "tier: confirm", "tier: maybe"),
    problem: 'delete_project: tier "maybe" is not one of none, yes, confirm',
  },
  {
    name: "a missing required field",
    ledger: editing("get_project", "    tag: Projects\n", ""),
    problem: "get_project: tag is required",
  },
  {
    name: "an unknown edition",
    ledger: editing("get_root", "tier: none", "tier: none\n    edition: premium"),
    problem: 'get_root: edition "premium" is not enterprise',
  },
  {
    name: "a DELETE without a confirmation tier",
    ledger: editing("delete_project", "tier: confirm", "tier: none"),
    problem: "delete_project: a DELETE needs tier yes or confirm (ADR-0007)",
  },
  {
    name: "an exemption on a DELETE that has a tier",
    ledger: editing("delete_project", "tier: confirm", "tier: confirm\n    exempt: own state"),
    problem: "delete_project: exempt belongs to a DELETE with tier none",
  },
  {
    name: "an exemption on an operation that is not a DELETE",
    ledger: editing("get_project", "tier: none", "tier: none\n    exempt: own state"),
    problem: "get_project: exempt belongs to a DELETE with tier none",
  },
  {
    name: "an empty exemption",
    ledger: editing("delete_project", "tier: confirm", "tier: none\n    exempt: \"\""),
    problem: "delete_project: a DELETE needs tier yes or confirm (ADR-0007)",
  },
  {
    name: "a method that disagrees with the spec",
    ledger: editing("get_project", "method: GET", "method: PATCH"),
    problem: "get_project: the spec has GET /api/v3/projects/{id}, the ledger PATCH /api/v3/projects/{id}",
  },
])("the check rejects $name", async ({ ledger, problem }) => {
  const result = checkCoverage(ledger, await fixtureSpec());

  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([problem]);
});

test("a DELETE with tier none passes when it states why it is exempt", async () => {
  const ledger = editing("delete_project", "tier: confirm", "tier: none\n    exempt: undoes only the caller's own star");
  const result = checkCoverage(ledger, await fixtureSpec());

  expect(result.problems).toEqual([]);
});

test("the committed ledger exempts the caller's own unstar (both routes) and unwatch, and nothing else", async () => {
  const { entries } = validateLedger(await readFile("docs/api-coverage.yml", "utf8"));

  const exempt = entries
    .filter((entry) => entry.exempt !== undefined)
    .map((entry) => `${String(entry.operationId)}: ${String(entry.tier)}`);

  expect(exempt).toEqual(["unfavorite_project: none", "remove_watcher: none", "unfavorite_workspace: none"]);
});

test("the check rejects an operationId listed twice", async () => {
  const twice = LEDGER.split(/(?=\n {2}- operationId: )/)[1] ?? "";
  const result = checkCoverage(`${LEDGER}${twice.slice(1)}\n`, await fixtureSpec());

  expect(result.problems).toEqual(["get_root: listed more than once"]);
});

test("the check rejects a ledger without an operations list", async () => {
  const result = checkCoverage("operations: nope\n", await fixtureSpec());

  expect(result.ok).toBe(false);
  expect(result.problems).toContain("the ledger has no operations list");
});

test("the committed ledger is valid on its own", async () => {
  const { entries, problems } = validateLedger(await readFile("docs/api-coverage.yml", "utf8"));

  expect(problems).toEqual([]);
  expect(entries.length).toBeGreaterThan(0);
});

test("the committed ledger labels every operation of an Enterprise feature", async () => {
  const { entries } = validateLedger(await readFile("docs/api-coverage.yml", "utf8"));
  const enterpriseTags = ["Custom actions", "Placeholder users", "Portfolios", "Programs", "AI"];

  const unlabelled = entries
    .filter((entry) => enterpriseTags.includes(entry.tag) && entry.edition !== "enterprise")
    .map((entry) => entry.operationId);

  expect(unlabelled).toEqual([]);
});

test("the committed ledger decides every Root, Configuration, OpenAPI, and Values operation", async () => {
  const { entries } = validateLedger(await readFile("docs/api-coverage.yml", "utf8"));

  const undecided = entries
    .filter((entry) => ["Root", "Configuration", "OpenAPI", "Values"].includes(entry.tag))
    .filter((entry) => entry.state === "planned")
    .map((entry) => entry.operationId);

  expect(undecided).toEqual([]);
});

test("the summary counts operations per state", async () => {
  const result = checkCoverage(LEDGER, await fixtureSpec());

  expect(result.counts).toEqual({ command: 2, internal: 1, excluded: 0, planned: 1 });
});
