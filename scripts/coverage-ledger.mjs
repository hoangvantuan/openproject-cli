// The API coverage ledger (ADR-0008) and its check against an OpenAPI spec.
// Pure: no network, no file system. scripts/coverage-check.mjs feeds it.

import { parse } from "yaml";

/** Each state and the one field that must accompany it. */
export const STATE_FIELDS = {
  command: "command",
  internal: "used_by",
  excluded: "reason",
  planned: "issue",
};
const STATES = Object.keys(STATE_FIELDS);
const TIERS = ["none", "yes", "confirm"];
const REQUIRED = ["method", "path", "tag", "state", "tier"];

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/** Every operation of an OpenAPI document, in document order. */
export function specOperations(spec) {
  const operations = [];
  for (const [path, item] of Object.entries(spec?.paths ?? {})) {
    for (const [method, operation] of Object.entries(item ?? {})) {
      if (!HTTP_METHODS.includes(method)) {
        continue;
      }
      operations.push({
        operationId: operation.operationId,
        method: method.toUpperCase(),
        path,
        tag: operation.tags?.[0],
      });
    }
  }
  return operations;
}

function isText(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** The problems of one ledger entry on its own, without the spec. */
function entryProblems(entry) {
  const id = entry.operationId;
  const problems = [];
  for (const field of REQUIRED) {
    if (entry[field] === undefined || entry[field] === null || entry[field] === "") {
      problems.push(`${id}: ${field} is required`);
    }
  }
  const state = entry.state;
  if (state !== undefined && !STATES.includes(state)) {
    problems.push(`${id}: state "${String(state)}" is not one of ${STATES.join(", ")}`);
  }
  for (const [other, field] of Object.entries(STATE_FIELDS)) {
    if (other !== state && STATES.includes(state) && entry[field] !== undefined) {
      problems.push(`${id}: ${field} belongs to state ${other}, not ${state}`);
    }
  }
  if (STATES.includes(state)) {
    const field = STATE_FIELDS[state];
    const value = entry[field];
    if (value === undefined || value === null || value === "") {
      problems.push(`${id}: state ${state} needs ${field}`);
    } else if (state === "planned" && !(Number.isInteger(value) && value > 0)) {
      problems.push(`${id}: issue must be a GitHub issue number`);
    } else if (state !== "planned" && !isText(value)) {
      problems.push(`${id}: ${field} must be text`);
    }
  }
  if (entry.tier !== undefined && !TIERS.includes(entry.tier)) {
    problems.push(`${id}: tier "${String(entry.tier)}" is not one of ${TIERS.join(", ")}`);
  } else if (entry.method === "DELETE" && entry.tier === "none" && !isText(entry.exempt)) {
    problems.push(`${id}: a DELETE needs tier yes or confirm (ADR-0007)`);
  }
  // A DELETE that only undoes the caller's own reversible personal state
  // is not dangerous (ADR-0007, 2026-12-10); it says so in `exempt`.
  if (entry.exempt !== undefined && !(entry.method === "DELETE" && entry.tier === "none")) {
    problems.push(`${id}: exempt belongs to a DELETE with tier none`);
  }
  if (entry.edition !== undefined && entry.edition !== "enterprise") {
    problems.push(`${id}: edition "${String(entry.edition)}" is not enterprise`);
  }
  return problems;
}

/**
 * Validate the ledger text on its own: every entry has exactly one valid
 * state with its field, the required fields, a valid tier, and a unique
 * operationId. Returns the parsed entries and every problem found.
 */
export function validateLedger(ledgerText) {
  const operations = parse(ledgerText)?.operations;
  if (!Array.isArray(operations)) {
    return { entries: [], problems: ["the ledger has no operations list"] };
  }
  const problems = [];
  const entries = [];
  const seen = new Set();
  operations.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || !isText(entry.operationId)) {
      problems.push(`entry ${String(index + 1)}: operationId is required`);
      return;
    }
    if (seen.has(entry.operationId)) {
      problems.push(`${entry.operationId}: listed more than once`);
      return;
    }
    seen.add(entry.operationId);
    entries.push(entry);
    problems.push(...entryProblems(entry));
  });
  return { entries, problems };
}

/**
 * Compare the ledger text with a spec. Never throws on bad input: every
 * problem is listed so a drifted ledger is fixed in one pass.
 */
export function checkCoverage(ledgerText, spec) {
  const { entries, problems } = validateLedger(ledgerText);
  const byId = new Map(entries.map((entry) => [entry.operationId, entry]));
  const operations = specOperations(spec);
  const specIds = new Set(operations.map((operation) => operation.operationId));
  for (const operation of operations) {
    const entry = byId.get(operation.operationId);
    if (entry === undefined) {
      problems.push(`${operation.operationId}: in the spec but missing from the ledger`);
    } else if (entry.method !== operation.method || entry.path !== operation.path) {
      problems.push(
        `${operation.operationId}: the spec has ${operation.method} ${operation.path}, `
        + `the ledger ${String(entry.method)} ${String(entry.path)}`,
      );
    }
  }
  for (const entry of entries) {
    if (!specIds.has(entry.operationId)) {
      problems.push(`${entry.operationId}: in the ledger but no longer in the spec`);
    }
  }
  const counts = Object.fromEntries(STATES.map((state) => [state, 0]));
  for (const entry of entries) {
    if (STATES.includes(entry.state)) {
      counts[entry.state] += 1;
    }
  }
  return { ok: problems.length === 0, problems, counts, total: operations.length };
}
