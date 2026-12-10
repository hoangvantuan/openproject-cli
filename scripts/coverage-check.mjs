#!/usr/bin/env node
// Drift check of the API coverage ledger (ADR-0008): download the latest
// stable OpenProject API v3 spec and compare it with docs/api-coverage.yml.
// Run with `npm run coverage:check`. Needs the network, so it is not part
// of `npm test`; the comparison itself is tested offline in
// test/coverage-ledger.test.ts.
//
// Spec source: the "OpenAPI specification" section of
// https://www.openproject.org/docs/api/ links the stable spec as
// https://www.openproject.org/docs/api/v3/spec.json (the same document an
// instance serves at /api/v3/spec.json). Override with OP_SPEC_URL, e.g. to
// check against your own instance.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { checkCoverage } from "./coverage-ledger.mjs";

const STABLE_SPEC_URL = "https://www.openproject.org/docs/api/v3/spec.json";
const LEDGER_PATH = fileURLToPath(new URL("../docs/api-coverage.yml", import.meta.url));

const url = process.env.OP_SPEC_URL || STABLE_SPEC_URL;
const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
if (!response.ok) {
  console.error(`coverage:check: GET ${url} answered ${String(response.status)}.`);
  process.exit(2);
}
const spec = await response.json();
const result = checkCoverage(await readFile(LEDGER_PATH, "utf8"), spec);

console.log(`Spec: ${url} (OpenAPI ${String(spec.openapi)}, ${String(result.total)} operations)`);
for (const [state, count] of Object.entries(result.counts)) {
  console.log(`  ${state.padEnd(9)} ${String(count)}`);
}
if (!result.ok) {
  console.error(`\n${String(result.problems.length)} problem(s) in docs/api-coverage.yml:`);
  for (const problem of result.problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}
console.log("Ledger matches the spec.");
